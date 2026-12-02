CREATE TABLE mcp_oauth_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
) STRICT;

INSERT INTO mcp_oauth_settings (id, enabled) VALUES (1, 1);

CREATE TABLE mcp_oauth_clients (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris)),
  auth_method TEXT NOT NULL CHECK (auth_method IN ('none', 'client_secret_basic', 'client_secret_post')),
  secret_hash TEXT,
  registration_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK ((auth_method = 'none') = (secret_hash IS NULL))
) STRICT;

CREATE INDEX mcp_oauth_clients_expiry ON mcp_oauth_clients(expires_at);
CREATE INDEX mcp_oauth_clients_registration ON mcp_oauth_clients(registration_key, created_at);

-- Approval replaces the pending request with a one-time code bound to a grant.
CREATE TABLE mcp_oauth_requests (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES mcp_oauth_clients(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state TEXT,
  request_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  grant_id TEXT REFERENCES access_grants(id),
  code_hash TEXT UNIQUE,
  CHECK ((grant_id IS NULL) = (code_hash IS NULL))
) STRICT;

CREATE INDEX mcp_oauth_requests_expiry ON mcp_oauth_requests(expires_at);
CREATE INDEX mcp_oauth_requests_client ON mcp_oauth_requests(client_id);
CREATE INDEX mcp_oauth_requests_limit ON mcp_oauth_requests(request_key, created_at);

CREATE TABLE mcp_oauth_connections (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES mcp_oauth_clients(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES access_grants(id),
  resource TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  access_hash TEXT NOT NULL UNIQUE,
  access_expires_at INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE
) STRICT;

CREATE INDEX mcp_oauth_connections_expiry ON mcp_oauth_connections(expires_at);
CREATE INDEX mcp_oauth_connections_client ON mcp_oauth_connections(client_id);
CREATE INDEX mcp_oauth_connections_grant ON mcp_oauth_connections(grant_id, resource);

-- A replay of a rotated refresh token ends the connection that issued it.
CREATE TABLE mcp_oauth_used_refresh_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES mcp_oauth_connections(id) ON DELETE CASCADE
) STRICT;

CREATE INDEX mcp_oauth_used_refresh_connection ON mcp_oauth_used_refresh_tokens(connection_id);
