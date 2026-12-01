-- The sessions of the browser. Sign-in gives the browser a random session
-- token in a cookie. A row keeps only the SHA-256 of that token, so the
-- database cannot open a session. A session of a grant names the grant. A
-- session of the view token has no grant. `secret_mac` is an HMAC of the
-- session token with the tokens that opened it: the owner token, and for the
-- view token also the view token. The Worker checks it on each request, so a
-- change of either token ends the sessions it covers.
--
-- These rows are not records of the Books. Sign-out sets `ended_at`, and
-- sign-in deletes the rows that have expired.
CREATE TABLE browser_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64),
  grant_id TEXT REFERENCES access_grants(id),
  secret_mac TEXT NOT NULL CHECK (length(secret_mac) = 64),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > created_at),
  ended_at TEXT
) STRICT;

CREATE INDEX browser_sessions_expiry ON browser_sessions(expires_at);

-- The one change to a session is its end.
CREATE TRIGGER browser_session_end_only
BEFORE UPDATE ON browser_sessions
WHEN OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL
  OR NEW.token_hash IS NOT OLD.token_hash OR NEW.grant_id IS NOT OLD.grant_id
  OR NEW.secret_mac IS NOT OLD.secret_mac OR NEW.created_at IS NOT OLD.created_at
  OR NEW.expires_at IS NOT OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'browser_session_fixed');
END;

-- The failed sign-ins of the browser, one row for each. `client_hash` is an
-- HMAC of the IP address of the client with the owner token, so a row holds
-- no IP address. The Worker refuses sign-in from a client with 10 failures in
-- the last 15 minutes, and deletes older rows on each sign-in.
CREATE TABLE browser_login_failures (
  client_hash TEXT NOT NULL CHECK (length(client_hash) = 64),
  failed_at TEXT NOT NULL
) STRICT;

CREATE INDEX browser_login_failures_client ON browser_login_failures(client_hash, failed_at);
CREATE INDEX browser_login_failures_time ON browser_login_failures(failed_at);
