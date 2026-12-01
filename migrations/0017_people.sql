-- Browser sign-in of a person. A person signs in with a passkey, or with a
-- code sent by email when the Books can send email, and each session runs as
-- the grant of that person. A grant stays the one identity of attribution and
-- the one role model: these tables say who a grant belongs to and how that
-- person proves it. Agents keep their bearer tokens.
-- See docs/decisions/access-and-attribution.md and src/people.ts.

-- A person who can sign in. The email takes sign-in codes and can change.
-- The name and the rest are fixed.
CREATE TABLE people (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email TEXT UNIQUE CHECK (email IS NULL OR (email = lower(trim(email)) AND email LIKE '_%@_%')),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES access_grants(id)
) STRICT;

CREATE TRIGGER people_keep_update
BEFORE UPDATE ON people
WHEN NEW.id IS NOT OLD.id OR NEW.name IS NOT OLD.name
  OR NEW.created_at IS NOT OLD.created_at OR NEW.created_by IS NOT OLD.created_by
BEGIN
  SELECT RAISE(ABORT, 'person_fixed');
END;

CREATE TRIGGER people_keep_delete
BEFORE DELETE ON people
BEGIN
  SELECT RAISE(ABORT, 'person_fixed');
END;

-- The grant of a person. A person has one grant with access at a time. A
-- role change is a revoke and a new grant, linked again. The owner token of
-- the deployment (root) and the grant of an agent belong to no person.
CREATE TABLE person_grants (
  grant_id TEXT PRIMARY KEY NOT NULL REFERENCES access_grants(id),
  person_id TEXT NOT NULL REFERENCES people(id),
  linked_at TEXT NOT NULL,
  linked_by TEXT NOT NULL REFERENCES access_grants(id)
) STRICT;

CREATE INDEX person_grants_person ON person_grants(person_id);

CREATE TRIGGER person_grant_insert
BEFORE INSERT ON person_grants
BEGIN
  SELECT CASE WHEN NEW.grant_id = 'root' OR NOT EXISTS (
    SELECT 1 FROM access_grants WHERE id = NEW.grant_id AND kind = 'person' AND revoked_at IS NULL
  ) THEN RAISE(ABORT, 'person_grant_invalid') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM person_grants AS link
    JOIN access_grants AS held ON held.id = link.grant_id
    WHERE link.person_id = NEW.person_id AND held.revoked_at IS NULL
  ) THEN RAISE(ABORT, 'person_has_grant') END;
END;

CREATE TRIGGER person_grant_keep_update
BEFORE UPDATE ON person_grants
BEGIN
  SELECT RAISE(ABORT, 'person_grant_fixed');
END;

CREATE TRIGGER person_grant_keep_delete
BEFORE DELETE ON person_grants
BEGIN
  SELECT RAISE(ABORT, 'person_grant_fixed');
END;

-- The passkeys of a person. `id` is the credential ID and `public_key` the
-- COSE public key, both in base64url. A public key opens nothing, so a copy
-- of the database signs no one in. A removed passkey stays as a record.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY NOT NULL,
  person_id TEXT NOT NULL REFERENCES people(id),
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0 CHECK (counter >= 0),
  transports TEXT,
  backed_up INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  removed_at TEXT
) STRICT;

CREATE INDEX passkeys_person ON passkeys(person_id);

-- A passkey keeps its key and its person. Its signature counter never goes
-- down, and a removed passkey does not come back.
CREATE TRIGGER passkey_keep_update
BEFORE UPDATE ON passkeys
WHEN NEW.id IS NOT OLD.id OR NEW.person_id IS NOT OLD.person_id OR NEW.public_key IS NOT OLD.public_key
  OR NEW.created_at IS NOT OLD.created_at OR NEW.counter < OLD.counter
  OR (OLD.removed_at IS NOT NULL AND NEW.removed_at IS NOT OLD.removed_at)
BEGIN
  SELECT RAISE(ABORT, 'passkey_fixed');
END;

CREATE TRIGGER passkey_keep_delete
BEFORE DELETE ON passkeys
BEGIN
  SELECT RAISE(ABORT, 'passkey_fixed');
END;

-- One-time proofs: an invite link, a sign-in code sent by email, and the
-- challenge of a passkey ceremony. The row keeps the SHA-256 of the code, so
-- the database opens none of them.
-- - invite: `grant_id` is the grant that the person signs in to. `person_id`
--   is null for a new person, or the person who registers one more passkey.
-- - sign-in-code: `target` is the email address.
-- - passkey-challenge: `target` names the ceremony.
-- A proof is used once. A revoke of its grant ends an open invite.
CREATE TABLE verifications (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('invite', 'sign-in-code', 'passkey-challenge')),
  target TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE CHECK (length(code_hash) = 64),
  grant_id TEXT REFERENCES access_grants(id),
  person_id TEXT REFERENCES people(id),
  email TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT REFERENCES access_grants(id),
  expires_at TEXT NOT NULL CHECK (expires_at > created_at),
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  used_at TEXT,
  CHECK (type <> 'invite' OR (grant_id IS NOT NULL AND created_by IS NOT NULL))
) STRICT;

CREATE INDEX verifications_target ON verifications(type, target, created_at);
CREATE INDEX verifications_grant ON verifications(grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX verifications_expiry ON verifications(expires_at);

-- The changes to a proof are its use, once, and a count of wrong tries. A
-- second use aborts the batch that makes it, so two requests with one proof
-- cannot both pass.
CREATE TRIGGER verification_keep_update
BEFORE UPDATE ON verifications
BEGIN
  SELECT CASE WHEN OLD.used_at IS NOT NULL THEN RAISE(ABORT, 'verification_used') END;
  SELECT CASE WHEN NEW.id IS NOT OLD.id OR NEW.type IS NOT OLD.type OR NEW.target IS NOT OLD.target
    OR NEW.code_hash IS NOT OLD.code_hash OR NEW.grant_id IS NOT OLD.grant_id
    OR NEW.person_id IS NOT OLD.person_id OR NEW.email IS NOT OLD.email
    OR NEW.created_at IS NOT OLD.created_at OR NEW.created_by IS NOT OLD.created_by
    OR NEW.expires_at IS NOT OLD.expires_at OR NEW.failed_attempts < OLD.failed_attempts
    THEN RAISE(ABORT, 'verification_fixed') END;
END;

-- An invite is a record of access and stays. The Worker deletes the codes
-- and the challenges that have expired.
CREATE TRIGGER verification_keep_delete
BEFORE DELETE ON verifications
WHEN OLD.type = 'invite'
BEGIN
  SELECT RAISE(ABORT, 'verification_fixed');
END;

-- The sessions of the browser, made again for sign-in of a person. Each open
-- session ends with this migration: its cookie held a token of the earlier
-- sign-in with a pasted token.
--
-- The browser holds a random session token in a cookie, and a row keeps only
-- its SHA-256. A session names the person and the grant that its writes run
-- as. It ends at sign-out, 7 days after sign-in, 12 hours after its last
-- request, or when its grant is revoked. `passkey_at` is the time of the
-- passkey check that opened it, or null for a sign-in with an emailed code:
-- a change of access needs a recent passkey check.
--
-- These rows are not records of the Books. Sign-in deletes the rows that
-- have expired.
DROP TABLE browser_sessions;

CREATE TABLE browser_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64),
  grant_id TEXT NOT NULL REFERENCES access_grants(id),
  person_id TEXT NOT NULL REFERENCES people(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > created_at),
  last_seen_at TEXT NOT NULL,
  passkey_at TEXT,
  ended_at TEXT
) STRICT;

CREATE INDEX browser_sessions_expiry ON browser_sessions(expires_at);
CREATE INDEX browser_sessions_person ON browser_sessions(person_id, created_at);
CREATE INDEX browser_sessions_grant ON browser_sessions(grant_id);

-- A session opens for a person and the grant of that person, with access.
CREATE TRIGGER browser_session_insert
BEFORE INSERT ON browser_sessions
WHEN NEW.ended_at IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM person_grants AS link
  JOIN access_grants AS held ON held.id = link.grant_id
  WHERE link.grant_id = NEW.grant_id AND link.person_id = NEW.person_id AND held.revoked_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'browser_session_invalid');
END;

-- The changes to a session are the time of its last request and its end.
CREATE TRIGGER browser_session_end_only
BEFORE UPDATE ON browser_sessions
WHEN OLD.ended_at IS NOT NULL
  OR NEW.token_hash IS NOT OLD.token_hash OR NEW.grant_id IS NOT OLD.grant_id
  OR NEW.person_id IS NOT OLD.person_id OR NEW.created_at IS NOT OLD.created_at
  OR NEW.expires_at IS NOT OLD.expires_at OR NEW.passkey_at IS NOT OLD.passkey_at
  OR NEW.last_seen_at < OLD.last_seen_at
BEGIN
  SELECT RAISE(ABORT, 'browser_session_fixed');
END;

-- The mail of a test run. The Worker writes here in place of a send only on
-- a local address with LEDGER_TEST_MAIL set, and `npm run deploy:book`
-- refuses that variable.
CREATE TABLE test_mail (
  id INTEGER PRIMARY KEY,
  sent_at TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
