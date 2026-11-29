CREATE TABLE accounts (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  normal_balance TEXT NOT NULL CHECK (normal_balance IN ('debit', 'credit')),
  classification TEXT NOT NULL CHECK (classification IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  description TEXT
) STRICT;

CREATE TABLE books (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL,
  currency TEXT NOT NULL,
  currency_scale INTEGER NOT NULL CHECK (currency_scale BETWEEN 0 AND 4),
  receivable_account_id TEXT REFERENCES accounts(id),
  tax_payable_account_id TEXT REFERENCES accounts(id)
) STRICT;

CREATE TABLE dimensions (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL
) STRICT;

CREATE TABLE dimension_values (
  dimension_id TEXT NOT NULL REFERENCES dimensions(id),
  value TEXT NOT NULL,
  PRIMARY KEY (dimension_id, value)
) STRICT;

CREATE TABLE account_required_dimensions (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  dimension_id TEXT NOT NULL REFERENCES dimensions(id),
  PRIMARY KEY (account_id, dimension_id)
) STRICT;

CREATE TABLE journal_entries (
  id TEXT PRIMARY KEY NOT NULL,
  posting_date TEXT NOT NULL,
  event_date TEXT,
  memo TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  source_type TEXT,
  source_id TEXT,
  contact_id TEXT REFERENCES contacts(id),
  reverses_entry_id TEXT UNIQUE REFERENCES journal_entries(id),
  posted INTEGER NOT NULL DEFAULT 0 CHECK (posted IN (0, 1)),
  CHECK ((source_type IS NULL) = (source_id IS NULL))
) STRICT;

CREATE TABLE journal_lines (
  id TEXT PRIMARY KEY NOT NULL,
  entry_id TEXT NOT NULL REFERENCES journal_entries(id),
  line_number INTEGER NOT NULL CHECK (line_number BETWEEN 1 AND 200),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount INTEGER NOT NULL CHECK (amount != 0 AND amount BETWEEN -9000000000000000 AND 9000000000000000),
  source_type TEXT,
  source_id TEXT,
  UNIQUE (entry_id, line_number),
  CHECK ((source_type IS NULL) = (source_id IS NULL))
) STRICT;

CREATE TABLE journal_line_coding (
  line_id TEXT NOT NULL REFERENCES journal_lines(id),
  dimension_id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (line_id, dimension_id),
  FOREIGN KEY (dimension_id, value) REFERENCES dimension_values(dimension_id, value)
) STRICT;

CREATE INDEX journal_posting_date ON journal_entries(posting_date, id) WHERE posted = 1;
CREATE INDEX journal_account_entries ON journal_lines(account_id, entry_id);

CREATE TRIGGER books_account_classes_on_insert
BEFORE INSERT ON books
WHEN (NEW.receivable_account_id IS NOT NULL AND
        (SELECT classification FROM accounts WHERE id = NEW.receivable_account_id) IS NOT 'asset')
  OR (NEW.tax_payable_account_id IS NOT NULL AND
        (SELECT classification FROM accounts WHERE id = NEW.tax_payable_account_id) IS NOT 'liability')
BEGIN
  SELECT RAISE(ABORT, 'Use an Asset account for receivables and a Liability account for tax payable.');
END;

CREATE TRIGGER books_account_classes_on_update
BEFORE UPDATE OF receivable_account_id, tax_payable_account_id ON books
WHEN (NEW.receivable_account_id IS NOT NULL AND
        (SELECT classification FROM accounts WHERE id = NEW.receivable_account_id) IS NOT 'asset')
  OR (NEW.tax_payable_account_id IS NOT NULL AND
        (SELECT classification FROM accounts WHERE id = NEW.tax_payable_account_id) IS NOT 'liability')
BEGIN
  SELECT RAISE(ABORT, 'Use an Asset account for receivables and a Liability account for tax payable.');
END;

CREATE TRIGGER books_currency_after_posting
BEFORE UPDATE OF currency, currency_scale ON books
WHEN (NEW.currency IS NOT OLD.currency OR NEW.currency_scale IS NOT OLD.currency_scale)
  AND EXISTS (SELECT 1 FROM journal_entries WHERE posted = 1)
BEGIN
  SELECT RAISE(ABORT, 'The Books currency and scale stay fixed after the first posting.');
END;

CREATE TRIGGER books_currency_on_replace
BEFORE INSERT ON books
WHEN EXISTS (
  SELECT 1 FROM books WHERE currency IS NOT NEW.currency OR currency_scale IS NOT NEW.currency_scale
) AND EXISTS (SELECT 1 FROM journal_entries WHERE posted = 1)
BEGIN
  SELECT RAISE(ABORT, 'The Books currency and scale stay fixed after the first posting.');
END;

CREATE TRIGGER account_classification_after_use
BEFORE UPDATE OF classification ON accounts
WHEN NEW.classification IS NOT OLD.classification
  AND (
    EXISTS (
      SELECT 1 FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      WHERE line.account_id = OLD.id AND entry.posted = 1
    )
    OR EXISTS (
      SELECT 1 FROM books
      WHERE receivable_account_id = OLD.id OR tax_payable_account_id = OLD.id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'This Ledger Account class is in use.');
END;

CREATE TRIGGER account_classification_on_replace
BEFORE INSERT ON accounts
WHEN EXISTS (SELECT 1 FROM accounts WHERE id = NEW.id AND classification IS NOT NEW.classification)
  AND (
    EXISTS (
      SELECT 1 FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      WHERE line.account_id = NEW.id AND entry.posted = 1
    )
    OR EXISTS (
      SELECT 1 FROM books
      WHERE receivable_account_id = NEW.id OR tax_payable_account_id = NEW.id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'This Ledger Account class is in use.');
END;

CREATE TRIGGER journal_entry_insert_unposted
BEFORE INSERT ON journal_entries
WHEN NEW.posted = 1
BEGIN
  SELECT RAISE(ABORT, 'Add the Journal Lines before posting the entry.');
END;

CREATE TRIGGER journal_entry_keep_replace
BEFORE INSERT ON journal_entries
WHEN EXISTS (
  SELECT 1 FROM journal_entries WHERE posted = 1 AND (
    id = NEW.id OR idempotency_key = NEW.idempotency_key OR reverses_entry_id = NEW.reverses_entry_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Entries are read-only.');
END;

CREATE TRIGGER journal_entry_post
BEFORE UPDATE OF posted ON journal_entries
WHEN OLD.posted = 0 AND NEW.posted = 1
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM books WHERE id = 1)
    THEN RAISE(ABORT, 'Configure the Books before posting.') END;

  SELECT CASE WHEN COUNT(*) < 2 OR COALESCE(SUM(amount), 0) != 0
    THEN RAISE(ABORT, 'A Journal Entry requires at least two nonzero lines that sum to zero.') END
  FROM journal_lines WHERE entry_id = NEW.id;

  SELECT CASE WHEN NEW.reverses_entry_id IS NULL AND EXISTS (
    SELECT 1
    FROM journal_lines AS line
    JOIN account_required_dimensions AS rule ON rule.account_id = line.account_id
    LEFT JOIN journal_line_coding AS code ON code.line_id = line.id AND code.dimension_id = rule.dimension_id
    WHERE line.entry_id = NEW.id AND code.line_id IS NULL
  ) THEN RAISE(ABORT, 'A Journal Line is missing required coding.') END;

  SELECT CASE WHEN NEW.reverses_entry_id IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.reverses_entry_id AND posted = 1)
    OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.id)
       != (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.reverses_entry_id)
    OR EXISTS (
      SELECT 1 FROM journal_lines AS line
      LEFT JOIN journal_lines AS original ON original.entry_id = NEW.reverses_entry_id
        AND original.line_number = line.line_number
      WHERE line.entry_id = NEW.id AND (
        original.id IS NULL OR original.account_id != line.account_id OR original.amount != -line.amount
      )
    )
  ) THEN RAISE(ABORT, 'A reversal must offset every line in the original Journal Entry.') END;
END;

CREATE TRIGGER journal_entry_keep_update
BEFORE UPDATE ON journal_entries WHEN OLD.posted = 1
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Entries are read-only.');
END;

CREATE TRIGGER journal_entry_keep_delete
BEFORE DELETE ON journal_entries WHEN OLD.posted = 1
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Entries are read-only.');
END;

CREATE TRIGGER journal_line_keep_insert
BEFORE INSERT ON journal_lines
WHEN EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND posted = 1)
  OR EXISTS (
    SELECT 1 FROM journal_lines AS line
    JOIN journal_entries AS entry ON entry.id = line.entry_id
    WHERE line.id = NEW.id AND entry.posted = 1
  )
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Lines are read-only.');
END;

CREATE TRIGGER journal_line_keep_update
BEFORE UPDATE ON journal_lines
WHEN EXISTS (SELECT 1 FROM journal_entries WHERE id IN (OLD.entry_id, NEW.entry_id) AND posted = 1)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Lines are read-only.');
END;

CREATE TRIGGER journal_line_keep_delete
BEFORE DELETE ON journal_lines
WHEN EXISTS (SELECT 1 FROM journal_entries WHERE id = OLD.entry_id AND posted = 1)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Lines are read-only.');
END;

CREATE TRIGGER journal_coding_keep_insert
BEFORE INSERT ON journal_line_coding
WHEN EXISTS (
  SELECT 1 FROM journal_lines AS line
  JOIN journal_entries AS entry ON entry.id = line.entry_id
  WHERE line.id = NEW.line_id AND entry.posted = 1
)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Line coding is read-only.');
END;

CREATE TRIGGER journal_coding_keep_update
BEFORE UPDATE ON journal_line_coding
WHEN EXISTS (
  SELECT 1 FROM journal_lines AS line
  JOIN journal_entries AS entry ON entry.id = line.entry_id
  WHERE line.id IN (OLD.line_id, NEW.line_id) AND entry.posted = 1
)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Line coding is read-only.');
END;

CREATE TRIGGER journal_coding_keep_delete
BEFORE DELETE ON journal_line_coding
WHEN EXISTS (
  SELECT 1 FROM journal_lines AS line
  JOIN journal_entries AS entry ON entry.id = line.entry_id
  WHERE line.id = OLD.line_id AND entry.posted = 1
)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Line coding is read-only.');
END;
