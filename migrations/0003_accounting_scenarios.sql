CREATE TABLE accounting_scenarios (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  checks TEXT NOT NULL CHECK (json_valid(checks) AND json_type(checks) = 'array'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES access_grants(id)
) STRICT;
