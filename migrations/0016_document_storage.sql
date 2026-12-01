-- Document storage. The Books keep the files that the records came from and
-- the files that went out: a statement CSV, the PDF of a statement, a
-- receipt, and an export of a closed period. The bytes are in an R2 bucket of
-- the owner, at the key `sha256/<hash>`. These tables hold the record of each
-- file: its hash, who stored it, what it supports, and how long to keep it.
-- See src/storage.ts, src/uploads.ts, and src/stored-exports.ts.

-- How many years a document is kept after the fiscal year in which it was
-- stored. A change applies to the documents stored after it.
ALTER TABLE books ADD COLUMN document_retention_years INTEGER NOT NULL DEFAULT 7
  CHECK (document_retention_years BETWEEN 0 AND 100);

-- A stored file. Its R2 key is its SHA-256, so the same file stored twice is
-- one row and one object, and a key never changes its bytes.
CREATE TABLE documents (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'doc_*'),
  sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK (size > 0),
  kind TEXT NOT NULL CHECK (kind IN ('statement_csv', 'statement_pdf', 'receipt', 'source', 'export')),
  content_type TEXT NOT NULL CHECK (content_type IN (
    'text/csv', 'application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp', 'application/zip'
  )),
  -- The name the file came with, for the download. It is not part of the key.
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  stored_at TEXT NOT NULL,
  stored_by TEXT NOT NULL REFERENCES access_grants(id),
  retain_until TEXT NOT NULL CHECK (
    retain_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(retain_until) IS retain_until
  ),
  -- 1 while a legal hold is on. It follows the latest row of document_holds.
  hold INTEGER NOT NULL DEFAULT 0 CHECK (hold IN (0, 1)),
  -- Set once, when the bytes are removed from the bucket. The row and its hash stay.
  purged_at TEXT,
  purged_by TEXT REFERENCES access_grants(id),
  purge_reason TEXT,
  CHECK ((purged_at IS NULL) = (purged_by IS NULL) AND (purged_at IS NULL) = (purge_reason IS NULL)),
  -- Only an export is a zip.
  CHECK (content_type != 'application/zip' OR kind = 'export')
) STRICT;

CREATE INDEX document_stored ON documents(stored_at, id);

CREATE TRIGGER document_insert
BEFORE INSERT ON documents
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM documents WHERE id = NEW.id) OR NEW.hold != 0 OR NEW.purged_at IS NOT NULL
    THEN RAISE(ABORT, 'document_fixed') END;
  -- Each grant with access reads the exports, so each can be the first reader that stores one.
  -- A file that supports a record needs a grant that writes records.
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.stored_by AND revoked_at IS NULL
      AND (NEW.kind = 'export' OR role IN ('owner', 'accountant', 'bookkeeper'))
  ) THEN RAISE(ABORT, 'document_actor_invalid') END;
END;

-- A document changes in two ways only: its hold follows the hold records, and
-- a purge marks it once, after its retention and with no hold.
CREATE TRIGGER document_keep_update
BEFORE UPDATE ON documents
BEGIN
  SELECT CASE WHEN NEW.id IS NOT OLD.id OR NEW.sha256 IS NOT OLD.sha256 OR NEW.size IS NOT OLD.size
    OR NEW.kind IS NOT OLD.kind OR NEW.content_type IS NOT OLD.content_type OR NEW.file_name IS NOT OLD.file_name
    OR NEW.stored_at IS NOT OLD.stored_at OR NEW.stored_by IS NOT OLD.stored_by
    OR NEW.retain_until IS NOT OLD.retain_until
    THEN RAISE(ABORT, 'document_fixed') END;
  SELECT CASE WHEN NEW.hold IS NOT OLD.hold AND NEW.hold IS NOT (
    SELECT hold FROM document_holds WHERE document_id = OLD.id ORDER BY id DESC LIMIT 1
  ) THEN RAISE(ABORT, 'document_fixed') END;
  SELECT CASE WHEN OLD.purged_at IS NOT NULL AND (
    NEW.purged_at IS NOT OLD.purged_at OR NEW.purged_by IS NOT OLD.purged_by OR NEW.purge_reason IS NOT OLD.purge_reason
    OR NEW.hold IS NOT OLD.hold
  ) THEN RAISE(ABORT, 'document_purged') END;
  SELECT CASE WHEN OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL AND (OLD.hold = 1 OR NEW.hold = 1)
    THEN RAISE(ABORT, 'document_on_hold') END;
  SELECT CASE WHEN OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL AND substr(NEW.purged_at, 1, 10) <= OLD.retain_until
    THEN RAISE(ABORT, 'document_retained') END;
  SELECT CASE WHEN OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM access_grants WHERE id = NEW.purged_by AND revoked_at IS NULL AND role = 'owner'
  ) THEN RAISE(ABORT, 'document_actor_invalid') END;
END;

CREATE TRIGGER document_keep_delete
BEFORE DELETE ON documents
BEGIN
  SELECT RAISE(ABORT, 'document_fixed');
END;

-- What a document supports. One document can support many records, and a
-- document can wait with no link. A link has no update and no delete.
CREATE TABLE document_links (
  -- Links are permanent, so a higher id is a later link.
  id INTEGER PRIMARY KEY CHECK (id > 0),
  document_id TEXT NOT NULL REFERENCES documents(id),
  entity_type TEXT NOT NULL CHECK (entity_type IN (
    'statement_file', 'statement_balance', 'statement_row', 'reconciliation', 'journal_entry', 'invoice', 'bill', 'export'
  )),
  -- The fingerprint of a statement file, the ID of a statement balance, the
  -- source key of a statement row, or the ID of the record.
  entity_id TEXT NOT NULL CHECK (length(entity_id) BETWEEN 1 AND 200),
  linked_at TEXT NOT NULL,
  linked_by TEXT NOT NULL REFERENCES access_grants(id),
  UNIQUE (document_id, entity_type, entity_id)
) STRICT;

CREATE INDEX document_link_entity ON document_links(entity_type, entity_id);

CREATE TRIGGER document_link_insert
BEFORE INSERT ON document_links
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM document_links WHERE id = NEW.id)
    THEN RAISE(ABORT, 'document_link_fixed') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.linked_by AND revoked_at IS NULL
      AND (NEW.entity_type = 'export' OR role IN ('owner', 'accountant', 'bookkeeper'))
  ) THEN RAISE(ABORT, 'document_actor_invalid') END;
END;

CREATE TRIGGER document_link_keep_update
BEFORE UPDATE ON document_links
BEGIN
  SELECT RAISE(ABORT, 'document_link_fixed');
END;

CREATE TRIGGER document_link_keep_delete
BEFORE DELETE ON document_links
BEGIN
  SELECT RAISE(ABORT, 'document_link_fixed');
END;

-- Each time an owner sets or lifts a legal hold on a document, with the
-- reason. The latest row of a document is its hold.
CREATE TABLE document_holds (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  document_id TEXT NOT NULL REFERENCES documents(id),
  hold INTEGER NOT NULL CHECK (hold IN (0, 1)),
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  set_at TEXT NOT NULL,
  set_by TEXT NOT NULL REFERENCES access_grants(id)
) STRICT;

CREATE INDEX document_hold_order ON document_holds(document_id, id);

CREATE TRIGGER document_hold_insert
BEFORE INSERT ON document_holds
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM document_holds WHERE id = NEW.id)
    THEN RAISE(ABORT, 'document_hold_fixed') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants WHERE id = NEW.set_by AND revoked_at IS NULL AND role = 'owner'
  ) THEN RAISE(ABORT, 'document_actor_invalid') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM documents WHERE id = NEW.document_id AND purged_at IS NOT NULL)
    THEN RAISE(ABORT, 'document_purged') END;
END;

CREATE TRIGGER document_hold_apply
AFTER INSERT ON document_holds
BEGIN
  UPDATE documents SET hold = NEW.hold WHERE id = NEW.document_id AND hold != NEW.hold;
END;

CREATE TRIGGER document_hold_keep_update
BEFORE UPDATE ON document_holds
BEGIN
  SELECT RAISE(ABORT, 'document_hold_fixed');
END;

CREATE TRIGGER document_hold_keep_delete
BEFORE DELETE ON document_holds
BEGIN
  SELECT RAISE(ABORT, 'document_hold_fixed');
END;

-- The keys that sign the upload and download URLs. The Worker makes a key at
-- first use and a new one each 30 days. An old key checks the URLs that it
-- signed until they expire, and then the Worker deletes it. A key is not a
-- secret of the owner: a lost key costs the URLs of the last minutes.
CREATE TABLE document_signing_keys (
  id TEXT PRIMARY KEY NOT NULL,
  -- 32 random bytes in hex.
  secret TEXT NOT NULL CHECK (length(secret) = 64),
  created_at TEXT NOT NULL
) STRICT;

-- An upload that a person or an agent asked for, with how far it has come.
-- Upload rows are not records of the Books: the Worker deletes those older
-- than 30 days.
CREATE TABLE uploads (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'upl_*'),
  grant_id TEXT NOT NULL REFERENCES access_grants(id),
  kind TEXT NOT NULL CHECK (kind IN ('statement_csv', 'statement_pdf', 'receipt', 'source')),
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  -- The record that the document supports, when the upload names one.
  link_type TEXT,
  link_id TEXT,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'receiving', 'stored', 'failed', 'expired')),
  bytes_received INTEGER NOT NULL DEFAULT 0 CHECK (bytes_received >= 0),
  document_id TEXT REFERENCES documents(id),
  failure TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- The time of the latest byte count, so a read can tell an upload that still runs from one that ended.
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  CHECK ((link_type IS NULL) = (link_id IS NULL))
) STRICT;

CREATE INDEX upload_created ON uploads(created_at);

-- An export of a closed period, kept as a document. The Books cannot change
-- under it, so the same request gives the same bytes until a reopen. A reopen
-- does not delete: the row stays with its close, and a request after the next
-- close builds a new one.
CREATE TABLE stored_exports (
  id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'exp_*'),
  kind TEXT NOT NULL CHECK (kind IN ('csv', 'year_end')),
  -- The parameters of the request as JSON with a fixed order of keys.
  request TEXT NOT NULL CHECK (json_valid(request) AND json_type(request) = 'object'),
  basis TEXT NOT NULL CHECK (basis IN ('accrual', 'cash')),
  -- The last date that the export reads. It is on or before the period end of the close.
  last_date TEXT NOT NULL,
  -- The close that it was built under.
  close_id TEXT NOT NULL REFERENCES period_closes(id),
  file_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'stored', 'failed')),
  -- The Journal Lines in the dates of the export, and the rows written so far.
  journal_lines INTEGER NOT NULL DEFAULT 0 CHECK (journal_lines >= 0),
  rows_written INTEGER NOT NULL DEFAULT 0 CHECK (rows_written >= 0),
  document_id TEXT REFERENCES documents(id),
  failure TEXT,
  started_at TEXT NOT NULL,
  started_by TEXT NOT NULL REFERENCES access_grants(id),
  finished_at TEXT,
  CHECK ((status = 'stored') = (document_id IS NOT NULL))
) STRICT;

-- One build or one stored copy of a request under a close. A failed build stays as a record.
CREATE UNIQUE INDEX stored_export_current ON stored_exports(request, close_id) WHERE status != 'failed';

CREATE TRIGGER stored_export_keep_update
BEFORE UPDATE ON stored_exports
WHEN OLD.status != 'building'
BEGIN
  SELECT RAISE(ABORT, 'stored_export_fixed');
END;

CREATE TRIGGER stored_export_keep_delete
BEFORE DELETE ON stored_exports
BEGIN
  SELECT RAISE(ABORT, 'stored_export_fixed');
END;
