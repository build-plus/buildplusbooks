-- Statement rows get an import order, and a row whose entry was reversed can
-- link again. The table keeps each row as it is: this migration copies every
-- row unchanged into a table with these changes, in the order of the import.
--
-- - `id` numbers the rows in the order they were linked. A reconciliation
--   keeps the highest id at its completion, so a later row is a change after it.
-- - A row can replace a row whose entry was reversed, with or without a bank
--   ID: a bank correction, or the same row imported again. The first link of
--   a file row stays unique.
-- - A duplicate record says that a row is the same transaction as another row,
--   so it is not on the statement. A row with a record does not link again.
--
-- D1 checks foreign keys at the end of the migration, after the rename.
PRAGMA defer_foreign_keys = on;

-- A rename checks each view and trigger, so the ones that read the old table go first.
DROP VIEW unmatched_statement_lines;
DROP TRIGGER bank_reconciliation_insert;
DROP TRIGGER bank_reconciliation_reopen_only;

CREATE TABLE bank_import_rows_next (
	-- The import order. Rows are permanent, so a higher id is a later link.
	id INTEGER PRIMARY KEY CHECK (id > 0),
	source_key TEXT NOT NULL UNIQUE,
	account_id TEXT NOT NULL REFERENCES accounts(id),
	bank_date TEXT NOT NULL,
	description TEXT NOT NULL,
	amount TEXT NOT NULL,
	file_fingerprint TEXT NOT NULL,
	row_number INTEGER NOT NULL,
	bank_identity TEXT,
	row_fingerprint TEXT,
	occurrence INTEGER CHECK (occurrence > 0),
	journal_entry_id TEXT NOT NULL REFERENCES journal_entries(id),
	journal_line_id TEXT NOT NULL UNIQUE REFERENCES journal_lines(id),
	-- The rename below makes this a reference to bank_import_rows. It names the
	-- new table, so the drop of the old table leaves no row without its parent.
	supersedes_source_key TEXT UNIQUE REFERENCES bank_import_rows_next(source_key),
	linked_by TEXT NOT NULL REFERENCES access_grants(id),
	CHECK ((row_fingerprint IS NULL) = (occurrence IS NULL))
) STRICT;

INSERT INTO bank_import_rows_next (
	id, source_key, account_id, bank_date, description, amount, file_fingerprint, row_number, bank_identity,
	row_fingerprint, occurrence, journal_entry_id, journal_line_id, supersedes_source_key, linked_by
)
SELECT rowid, source_key, account_id, bank_date, description, amount, file_fingerprint, row_number, bank_identity,
	row_fingerprint, occurrence, journal_entry_id, journal_line_id, supersedes_source_key, linked_by
FROM bank_import_rows ORDER BY rowid;

DROP TABLE bank_import_rows;
ALTER TABLE bank_import_rows_next RENAME TO bank_import_rows;

CREATE INDEX bank_import_account_date ON bank_import_rows (account_id, bank_date);
CREATE INDEX bank_import_entry ON bank_import_rows (journal_entry_id);
CREATE INDEX bank_import_identity ON bank_import_rows (bank_identity);
CREATE UNIQUE INDEX bank_import_identity_root ON bank_import_rows (bank_identity)
	WHERE bank_identity IS NOT NULL AND supersedes_source_key IS NULL;
CREATE UNIQUE INDEX bank_import_content ON bank_import_rows (account_id, row_fingerprint, occurrence)
	WHERE bank_identity IS NULL AND row_fingerprint IS NOT NULL AND supersedes_source_key IS NULL;
CREATE UNIQUE INDEX bank_import_file_row ON bank_import_rows (account_id, file_fingerprint, row_number)
	WHERE supersedes_source_key IS NULL;

-- A row of a statement that is the same transaction as another row of the
-- same account, such as one transaction in two overlapping exports. Its entry
-- is reversed, and the other row keeps its entry. A record is permanent.
CREATE TABLE bank_import_duplicates (
	-- Records are permanent, so a higher id is a later record.
	id INTEGER PRIMARY KEY CHECK (id > 0),
	source_key TEXT NOT NULL UNIQUE REFERENCES bank_import_rows(source_key),
	duplicate_of TEXT NOT NULL REFERENCES bank_import_rows(source_key),
	note TEXT,
	recorded_at TEXT NOT NULL,
	recorded_by TEXT NOT NULL REFERENCES access_grants(id),
	CHECK (source_key != duplicate_of)
) STRICT;

CREATE TRIGGER bank_import_duplicate_insert
BEFORE INSERT ON bank_import_duplicates
BEGIN
	SELECT CASE WHEN EXISTS (SELECT 1 FROM bank_import_duplicates WHERE id = NEW.id)
		THEN RAISE(ABORT, 'bank_import_duplicate_fixed') END;
	SELECT CASE WHEN NOT EXISTS (
		SELECT 1 FROM access_grants
		WHERE id = NEW.recorded_by AND revoked_at IS NULL AND role IN ('owner', 'accountant', 'bookkeeper')
	) THEN RAISE(ABORT, 'bank_import_access_denied') END;
	-- The duplicate has no later row, and its entry is reversed. The row it
	-- repeats has the same account, date, and amount, no later row, no duplicate
	-- record, and an entry that is not reversed.
	SELECT CASE WHEN NOT EXISTS (
		SELECT 1 FROM bank_import_rows AS duplicate
		JOIN bank_import_rows AS kept ON kept.source_key = NEW.duplicate_of
		WHERE duplicate.source_key = NEW.source_key
			AND kept.account_id = duplicate.account_id AND kept.bank_date = duplicate.bank_date
			AND kept.amount = duplicate.amount
			AND NOT EXISTS (SELECT 1 FROM bank_import_rows WHERE supersedes_source_key IN (duplicate.source_key, kept.source_key))
			AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates WHERE source_key = kept.source_key)
			AND EXISTS (SELECT 1 FROM journal_entries WHERE reverses_entry_id = duplicate.journal_entry_id AND posted = 1)
			AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE reverses_entry_id = kept.journal_entry_id AND posted = 1)
	) THEN RAISE(ABORT, 'bank_import_duplicate_invalid') END;
END;

CREATE TRIGGER bank_import_duplicate_keep_update
BEFORE UPDATE ON bank_import_duplicates
BEGIN
	SELECT RAISE(ABORT, 'bank_import_duplicate_fixed');
END;

CREATE TRIGGER bank_import_duplicate_keep_delete
BEFORE DELETE ON bank_import_duplicates
BEGIN
	SELECT RAISE(ABORT, 'bank_import_duplicate_fixed');
END;

CREATE TRIGGER bank_import_link
BEFORE INSERT ON bank_import_rows
BEGIN
	SELECT CASE WHEN NOT EXISTS (
		SELECT 1 FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE line.id = NEW.journal_line_id AND entry.id = NEW.journal_entry_id
			AND line.account_id = NEW.account_id AND CAST(line.amount AS TEXT) = NEW.amount
			AND entry.posted = 1 AND entry.reverses_entry_id IS NULL
			AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE reverses_entry_id = entry.id AND posted = 1)
	) THEN RAISE(ABORT, 'bank_import_line_unavailable') END;
	SELECT CASE WHEN NOT EXISTS (
		SELECT 1 FROM access_grants WHERE id = NEW.linked_by
			AND revoked_at IS NULL AND role IN ('bookkeeper', 'accountant', 'owner')
	) THEN RAISE(ABORT, 'bank_import_access_denied') END;
	-- A row replaces a row of the account whose entry is reversed: a bank
	-- correction with the same bank ID, or the same row imported again.
	SELECT CASE WHEN NEW.supersedes_source_key IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM bank_import_rows AS prior
		JOIN journal_entries AS reversal ON reversal.reverses_entry_id = prior.journal_entry_id AND reversal.posted = 1
		WHERE prior.source_key = NEW.supersedes_source_key AND prior.account_id = NEW.account_id
			AND prior.bank_identity IS NEW.bank_identity
			AND (NEW.bank_identity IS NOT NULL OR (
				prior.row_fingerprint IS NEW.row_fingerprint AND prior.occurrence IS NEW.occurrence
				AND prior.bank_date = NEW.bank_date AND prior.amount = NEW.amount
			))
			AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates WHERE source_key = prior.source_key)
	) THEN RAISE(ABORT, 'bank_import_correction_conflict') END;
END;

CREATE TRIGGER bank_import_keep_update BEFORE UPDATE ON bank_import_rows
BEGIN
	SELECT RAISE(ABORT, 'bank_import_fixed');
END;

CREATE TRIGGER bank_import_keep_delete BEFORE DELETE ON bank_import_rows
BEGIN
	SELECT RAISE(ABORT, 'bank_import_fixed');
END;

-- The posted lines that no statement row links yet. A reversal and the entry
-- it reverses are out.
CREATE VIEW unmatched_statement_lines AS
SELECT line.id AS journal_line_id, entry.id AS journal_entry_id, line.account_id, line.amount,
	COALESCE(entry.event_date, entry.posting_date) AS match_date, entry.memo
FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
WHERE entry.posted = 1 AND entry.reverses_entry_id IS NULL
	AND NOT EXISTS (SELECT 1 FROM bank_import_rows WHERE journal_line_id = line.id)
	AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE reverses_entry_id = entry.id AND posted = 1);

-- A reconciliation keeps the highest statement row id and duplicate record id
-- at its completion. A row or a record with a higher id came after it.
ALTER TABLE bank_reconciliations ADD COLUMN last_row_id INTEGER CHECK (last_row_id >= 0);
ALTER TABLE bank_reconciliations ADD COLUMN last_duplicate_id INTEGER CHECK (last_duplicate_id >= 0);

CREATE TRIGGER bank_reconciliation_insert
BEFORE INSERT ON bank_reconciliations
BEGIN
  SELECT CASE WHEN NEW.reopened_at IS NOT NULL OR EXISTS (SELECT 1 FROM bank_reconciliations WHERE id = NEW.id)
    THEN RAISE(ABORT, 'reconciliation_fixed') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.completed_by AND revoked_at IS NULL AND role IN ('owner', 'accountant', 'bookkeeper')
  ) THEN RAISE(ABORT, 'reconciliation_actor_invalid') END;
  -- The reconciliation uses the latest statement balance of its date.
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM bank_statement_balances
    WHERE id = NEW.statement_balance_id AND account_id = NEW.account_id
      AND statement_date = NEW.through_date AND closing_balance = NEW.statement_balance
      AND id = (
        SELECT MAX(id) FROM bank_statement_balances WHERE account_id = NEW.account_id AND statement_date = NEW.through_date
      )
  ) THEN RAISE(ABORT, 'reconciliation_statement_invalid') END;
  SELECT CASE WHEN NEW.through_date <= (
    SELECT MAX(through_date) FROM bank_reconciliations WHERE account_id = NEW.account_id AND reopened_at IS NULL
  ) THEN RAISE(ABORT, 'reconciliation_not_latest') END;
  -- The record matches the Journal and the statement rows at the insert.
  SELECT CASE WHEN NEW.last_sequence IS NOT (SELECT COALESCE(MAX(sequence), 0) FROM journal_entries WHERE posted = 1)
    OR NEW.last_row_id IS NOT (SELECT COALESCE(MAX(id), 0) FROM bank_import_rows)
    OR NEW.last_duplicate_id IS NOT (SELECT COALESCE(MAX(id), 0) FROM bank_import_duplicates)
    OR NEW.row_count IS NOT (
      SELECT COUNT(*) FROM bank_import_rows WHERE account_id = NEW.account_id AND bank_date <= NEW.through_date
    )
    OR NEW.ledger_balance IS NOT (
      SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      WHERE entry.posted = 1 AND line.account_id = NEW.account_id AND entry.posting_date <= NEW.through_date
    )
    OR NEW.line_count IS NOT (
      SELECT COUNT(*) FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      WHERE entry.posted = 1 AND line.account_id = NEW.account_id AND entry.posting_date <= NEW.through_date
    )
    THEN RAISE(ABORT, 'reconciliation_ledger_changed') END;
  -- The outstanding lines are posted lines of the account through the date, and they explain the difference.
  SELECT CASE WHEN json_array_length(NEW.outstanding) != (
      SELECT COUNT(*) FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      WHERE line.id IN (SELECT value FROM json_each(NEW.outstanding))
        AND entry.posted = 1 AND line.account_id = NEW.account_id AND entry.posting_date <= NEW.through_date
    )
    OR NEW.ledger_balance - NEW.statement_balance != (
      SELECT COALESCE(SUM(amount), 0) FROM journal_lines WHERE id IN (SELECT value FROM json_each(NEW.outstanding))
    )
    THEN RAISE(ABORT, 'reconciliation_unexplained') END;
END;

CREATE TRIGGER bank_reconciliation_reopen_only
BEFORE UPDATE ON bank_reconciliations
WHEN OLD.reopened_at IS NOT NULL
  OR NEW.reopened_at IS NULL OR NEW.reopen_reason IS NULL OR length(trim(NEW.reopen_reason)) = 0
  OR NEW.id IS NOT OLD.id OR NEW.account_id IS NOT OLD.account_id OR NEW.through_date IS NOT OLD.through_date
  OR NEW.statement_balance_id IS NOT OLD.statement_balance_id OR NEW.statement_balance IS NOT OLD.statement_balance
  OR NEW.ledger_balance IS NOT OLD.ledger_balance OR NEW.line_count IS NOT OLD.line_count
  OR NEW.row_count IS NOT OLD.row_count OR NEW.last_sequence IS NOT OLD.last_sequence
  OR NEW.last_row_id IS NOT OLD.last_row_id OR NEW.last_duplicate_id IS NOT OLD.last_duplicate_id
  OR NEW.outstanding IS NOT OLD.outstanding OR NEW.result IS NOT OLD.result OR NEW.note IS NOT OLD.note
  OR NEW.completed_at IS NOT OLD.completed_at OR NEW.completed_by IS NOT OLD.completed_by
  OR NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.reopened_by AND revoked_at IS NULL AND role IN ('owner', 'accountant')
  )
  OR OLD.through_date IS NOT (
    SELECT MAX(through_date) FROM bank_reconciliations WHERE account_id = OLD.account_id AND reopened_at IS NULL
  )
  OR OLD.through_date <= (SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'reconciliation_fixed');
END;
