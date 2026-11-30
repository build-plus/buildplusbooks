-- Bank reconciliation. A statement balance is the balance that a bank or card
-- statement shows at the end of a day. A reconciliation compares it with the
-- Ledger balance of the account on that day and keeps the result. Both are
-- permanent. The only change to a reconciliation is one reopen of the latest
-- one of its account, with a reason. See src/reconcile.ts.

-- An account with reconcile = 1 needs a current reconciliation through the
-- end of each period before the period closes.
ALTER TABLE accounts ADD COLUMN reconcile INTEGER NOT NULL DEFAULT 0 CHECK (reconcile IN (0, 1));

CREATE TRIGGER account_reconcile_class_on_insert
BEFORE INSERT ON accounts
WHEN NEW.reconcile = 1 AND NEW.classification NOT IN ('asset', 'liability')
BEGIN
  SELECT RAISE(ABORT, 'account_reconcile_class');
END;

CREATE TRIGGER account_reconcile_class_on_update
BEFORE UPDATE OF reconcile, classification ON accounts
WHEN NEW.reconcile = 1 AND NEW.classification NOT IN ('asset', 'liability')
BEGIN
  SELECT RAISE(ABORT, 'account_reconcile_class');
END;

-- Balances use the sign of the Ledger: debit positive. A bank balance in
-- funds is positive, and a card balance owed is negative. An opening balance
-- is the balance at the start of period_start.
CREATE TABLE bank_statement_balances (
  -- Statement balances are permanent, so a higher id is a later record.
  id INTEGER PRIMARY KEY CHECK (id > 0),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  statement_date TEXT NOT NULL CHECK (
    statement_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(statement_date) IS statement_date
  ),
  closing_balance INTEGER NOT NULL CHECK (closing_balance BETWEEN -9000000000000000 AND 9000000000000000),
  period_start TEXT CHECK (
    period_start GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(period_start) IS period_start
    AND period_start <= statement_date
  ),
  opening_balance INTEGER CHECK (opening_balance BETWEEN -9000000000000000 AND 9000000000000000),
  note TEXT,
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL REFERENCES access_grants(id),
  CHECK ((period_start IS NULL) = (opening_balance IS NULL))
) STRICT;

CREATE INDEX bank_statement_balance_date ON bank_statement_balances(account_id, statement_date, id);

CREATE TRIGGER bank_statement_balance_insert
BEFORE INSERT ON bank_statement_balances
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM bank_statement_balances WHERE id = NEW.id)
    THEN RAISE(ABORT, 'bank_statement_balance_fixed') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM accounts WHERE id = NEW.account_id AND classification IN ('asset', 'liability')
  ) THEN RAISE(ABORT, 'reconcile_account_class') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.recorded_by AND revoked_at IS NULL AND role IN ('owner', 'accountant', 'bookkeeper')
  ) THEN RAISE(ABORT, 'reconciliation_actor_invalid') END;
END;

CREATE TRIGGER bank_statement_balance_keep_update
BEFORE UPDATE ON bank_statement_balances
BEGIN
  SELECT RAISE(ABORT, 'bank_statement_balance_fixed');
END;

CREATE TRIGGER bank_statement_balance_keep_delete
BEFORE DELETE ON bank_statement_balances
BEGIN
  SELECT RAISE(ABORT, 'bank_statement_balance_fixed');
END;

-- A completed reconciliation. It keeps the counts of the posted lines and the
-- statement rows of the account through its date. When either count changes,
-- the reconciliation is stale. Its outstanding lines are the posted lines that
-- wait for the bank, and their sum is the ledger balance less the statement
-- balance. The next reconciliation of the account starts from this one.
CREATE TABLE bank_reconciliations (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  through_date TEXT NOT NULL CHECK (
    through_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(through_date) IS through_date
  ),
  statement_balance_id INTEGER NOT NULL REFERENCES bank_statement_balances(id),
  statement_balance INTEGER NOT NULL,
  ledger_balance INTEGER NOT NULL,
  line_count INTEGER NOT NULL CHECK (line_count >= 0),
  row_count INTEGER NOT NULL CHECK (row_count >= 0),
  -- The entry number of the latest posted entry at the reconciliation.
  last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0),
  -- The IDs of the outstanding Journal Lines.
  outstanding TEXT NOT NULL CHECK (json_valid(outstanding) AND json_type(outstanding) = 'array'),
  -- The report of the reconciliation, with each warning that the caller accepted.
  result TEXT NOT NULL CHECK (json_valid(result)),
  note TEXT,
  completed_at TEXT NOT NULL,
  completed_by TEXT NOT NULL REFERENCES access_grants(id),
  reopened_at TEXT,
  reopened_by TEXT REFERENCES access_grants(id),
  reopen_reason TEXT,
  CHECK ((reopened_at IS NULL) = (reopen_reason IS NULL) AND (reopened_at IS NULL) = (reopened_by IS NULL))
) STRICT;

CREATE UNIQUE INDEX bank_reconciliation_active ON bank_reconciliations(account_id, through_date) WHERE reopened_at IS NULL;

CREATE TRIGGER bank_reconciliation_insert
BEFORE INSERT ON bank_reconciliations
BEGIN
  SELECT CASE WHEN NEW.reopened_at IS NOT NULL OR EXISTS (SELECT 1 FROM bank_reconciliations WHERE id = NEW.id)
    THEN RAISE(ABORT, 'reconciliation_fixed') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.completed_by AND revoked_at IS NULL AND role IN ('owner', 'accountant', 'bookkeeper')
  ) THEN RAISE(ABORT, 'reconciliation_actor_invalid') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM bank_statement_balances
    WHERE id = NEW.statement_balance_id AND account_id = NEW.account_id
      AND statement_date = NEW.through_date AND closing_balance = NEW.statement_balance
  ) THEN RAISE(ABORT, 'reconciliation_statement_invalid') END;
  SELECT CASE WHEN NEW.through_date <= (
    SELECT MAX(through_date) FROM bank_reconciliations WHERE account_id = NEW.account_id AND reopened_at IS NULL
  ) THEN RAISE(ABORT, 'reconciliation_not_latest') END;
  -- The record matches the Journal and the statement rows at the insert.
  SELECT CASE WHEN NEW.last_sequence IS NOT (SELECT COALESCE(MAX(sequence), 0) FROM journal_entries WHERE posted = 1)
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

-- The only change to a reconciliation is one reopen of the latest one of its
-- account. A reconciliation in a closed period stays until the period reopens.
CREATE TRIGGER bank_reconciliation_reopen_only
BEFORE UPDATE ON bank_reconciliations
WHEN OLD.reopened_at IS NOT NULL
  OR NEW.reopened_at IS NULL OR NEW.reopen_reason IS NULL OR length(trim(NEW.reopen_reason)) = 0
  OR NEW.id IS NOT OLD.id OR NEW.account_id IS NOT OLD.account_id OR NEW.through_date IS NOT OLD.through_date
  OR NEW.statement_balance_id IS NOT OLD.statement_balance_id OR NEW.statement_balance IS NOT OLD.statement_balance
  OR NEW.ledger_balance IS NOT OLD.ledger_balance OR NEW.line_count IS NOT OLD.line_count
  OR NEW.row_count IS NOT OLD.row_count OR NEW.last_sequence IS NOT OLD.last_sequence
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

CREATE TRIGGER bank_reconciliation_keep_delete
BEFORE DELETE ON bank_reconciliations
BEGIN
  SELECT RAISE(ABORT, 'reconciliation_fixed');
END;
