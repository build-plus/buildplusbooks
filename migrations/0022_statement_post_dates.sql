-- A card or bank export can give each transaction a post date as well as its
-- transaction date. The import posts each row on its transaction date, the
-- accrual date, and keeps the post date. A statement cycles by post date, so
-- a reconciliation places a row in its period by the post date when the row
-- has one, else by its bank date. A charge on the last day of a statement
-- that posts the next day waits as an outstanding line until the next one.
-- See statementDate in src/reconcile.ts and importBankCsv in src/csv.ts.
ALTER TABLE bank_import_rows ADD COLUMN post_date TEXT CHECK (post_date IS NULL OR (
  post_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(post_date) IS post_date AND post_date >= bank_date
));
-- The grant that added the post date to a row imported without one.
ALTER TABLE bank_import_rows ADD COLUMN post_date_recorded_by TEXT REFERENCES access_grants(id);

CREATE INDEX bank_import_account_statement_date ON bank_import_rows (account_id, COALESCE(post_date, bank_date));

-- A statement row is evidence. The one change it takes is the post date of a
-- row imported without one, by a grant that imports, while no completed
-- reconciliation of the account covers the row: the post date can move the
-- row to another statement.
DROP TRIGGER bank_import_keep_update;
CREATE TRIGGER bank_import_keep_update BEFORE UPDATE ON bank_import_rows
WHEN NOT (
  OLD.post_date IS NULL AND NEW.post_date IS NOT NULL AND OLD.post_date_recorded_by IS NULL
  AND NEW.post_date_recorded_by IS NOT NULL
  AND NEW.id IS OLD.id AND NEW.source_key IS OLD.source_key AND NEW.account_id IS OLD.account_id
  AND NEW.bank_date IS OLD.bank_date AND NEW.description IS OLD.description AND NEW.amount IS OLD.amount
  AND NEW.file_fingerprint IS OLD.file_fingerprint AND NEW.row_number IS OLD.row_number
  AND NEW.bank_identity IS OLD.bank_identity AND NEW.row_fingerprint IS OLD.row_fingerprint
  AND NEW.occurrence IS OLD.occurrence AND NEW.journal_entry_id IS OLD.journal_entry_id
  AND NEW.journal_line_id IS OLD.journal_line_id AND NEW.supersedes_source_key IS OLD.supersedes_source_key
  AND NEW.linked_by IS OLD.linked_by
)
BEGIN
  SELECT RAISE(ABORT, 'bank_import_fixed');
END;

CREATE TRIGGER bank_import_post_date BEFORE UPDATE OF post_date ON bank_import_rows
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants WHERE id = NEW.post_date_recorded_by
      AND revoked_at IS NULL AND role IN ('bookkeeper', 'accountant', 'owner')
  ) THEN RAISE(ABORT, 'bank_import_access_denied') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM bank_reconciliations WHERE account_id = OLD.account_id AND reopened_at IS NULL
      AND through_date >= MIN(OLD.bank_date, NEW.post_date)
  ) THEN RAISE(ABORT, 'bank_import_post_date_reconciled') END;
END;
