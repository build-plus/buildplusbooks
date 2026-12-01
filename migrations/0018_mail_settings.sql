-- How the Books send email: the provider and the sender address, which an
-- owner sets in Settings. Each save is a new revision, and the latest one
-- counts. With no revision, the Worker reads LEDGER_MAIL_FROM and
-- RESEND_API_KEY as before, and the provider is Cloudflare.
-- See src/mail.ts and docs/guide.md.
CREATE TABLE mail_settings (
  revision INTEGER PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('cloudflare', 'resend', 'off')),
  from_address TEXT CHECK (from_address IS NULL OR from_address LIKE '_%@_%'),
  saved_at TEXT NOT NULL,
  saved_by TEXT NOT NULL REFERENCES access_grants(id)
) STRICT;

-- An owner with access saves a revision, one above the latest.
CREATE TRIGGER mail_settings_insert
BEFORE INSERT ON mail_settings
BEGIN
  SELECT CASE WHEN NEW.revision IS NOT (SELECT COALESCE(MAX(revision), 0) + 1 FROM mail_settings)
    THEN RAISE(ABORT, 'mail_settings_revision') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants WHERE id = NEW.saved_by AND role = 'owner' AND revoked_at IS NULL
  ) THEN RAISE(ABORT, 'mail_settings_actor_invalid') END;
END;

CREATE TRIGGER mail_settings_keep_update
BEFORE UPDATE ON mail_settings
BEGIN
  SELECT RAISE(ABORT, 'mail_settings_fixed');
END;

CREATE TRIGGER mail_settings_keep_delete
BEFORE DELETE ON mail_settings
BEGIN
  SELECT RAISE(ABORT, 'mail_settings_fixed');
END;

-- The API key of Resend, encrypted with a key that the Worker derives from
-- the owner token, so a copy of the database sends no email. It is one row
-- that a new key replaces, not a record: an old key should not stay. After a
-- change of the owner token the Worker cannot read it, and the owner enters
-- the key again.
CREATE TABLE mail_secret (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  resend_key TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  saved_by TEXT NOT NULL REFERENCES access_grants(id)
) STRICT;

CREATE TRIGGER mail_secret_insert
BEFORE INSERT ON mail_secret
WHEN NOT EXISTS (SELECT 1 FROM access_grants WHERE id = NEW.saved_by AND role = 'owner' AND revoked_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'mail_secret_actor_invalid');
END;
