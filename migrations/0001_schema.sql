-- The schema of one set of Books. Each deployment has one D1 database.
-- Triggers keep each posted record: a posted Journal Entry and its lines, a
-- change to posted coding, a close record, an access grant, a statement row,
-- an issued or void Invoice, and an approved or void Bill. Posted coding
-- changes only through a change record.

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
  tax_payable_account_id TEXT REFERENCES accounts(id),
  payable_account_id TEXT REFERENCES accounts(id),
  customer_credit_account_id TEXT REFERENCES accounts(id),
  -- The IANA time zone of the Books. It gives the current day of the Books.
  time_zone TEXT NOT NULL DEFAULT 'UTC',
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- The legal name, address, and tax registration of the business.
  business TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(business)),
  -- When the coding of a posted Journal Entry can change: 'open_periods' for
  -- entries after the closed-through date, 'any_period' for entries in closed
  -- periods too, and 'fixed' for no change at all.
  posted_coding TEXT NOT NULL DEFAULT 'open_periods'
    CHECK (posted_coding IN ('fixed', 'open_periods', 'any_period'))
) STRICT;

-- Each person or agent with access to the Books has one grant with one role.
-- The table is the audit trail of access: a grant is permanent, and a revoke
-- marks it with the time, the owner, and the reason. The Worker keeps only
-- the hash of a token. The root grant is the owner token in the Worker secrets.
CREATE TABLE access_grants (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('person', 'agent')),
  role TEXT NOT NULL CHECK (role IN ('owner', 'accountant', 'bookkeeper', 'viewer')),
  token_hash TEXT UNIQUE,
  note TEXT,
  granted_at TEXT NOT NULL,
  granted_by TEXT REFERENCES access_grants(id),
  revoked_at TEXT,
  revoked_by TEXT REFERENCES access_grants(id),
  revoke_reason TEXT,
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL) AND (revoked_at IS NULL) = (revoke_reason IS NULL))
) STRICT;

INSERT INTO access_grants (id, name, kind, role, granted_at)
VALUES ('root', 'Owner token of the deployment', 'person', 'owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TRIGGER access_grant_insert
BEFORE INSERT ON access_grants
WHEN NEW.revoked_at IS NOT NULL OR NEW.token_hash IS NULL
  OR EXISTS (SELECT 1 FROM access_grants WHERE id = NEW.id OR token_hash = NEW.token_hash)
  OR NOT EXISTS (
    SELECT 1 FROM access_grants WHERE id = NEW.granted_by AND role = 'owner' AND revoked_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'access_grant_invalid');
END;

-- The only change to a grant is one revoke by an owner with access.
CREATE TRIGGER access_grant_revoke_only
BEFORE UPDATE ON access_grants
WHEN OLD.revoked_at IS NOT NULL OR OLD.id = 'root'
  OR NEW.revoked_at IS NULL OR NEW.revoke_reason IS NULL OR length(trim(NEW.revoke_reason)) = 0
  OR NEW.id IS NOT OLD.id OR NEW.name IS NOT OLD.name OR NEW.kind IS NOT OLD.kind OR NEW.role IS NOT OLD.role
  OR NEW.token_hash IS NOT OLD.token_hash OR NEW.note IS NOT OLD.note
  OR NEW.granted_at IS NOT OLD.granted_at OR NEW.granted_by IS NOT OLD.granted_by
  OR NOT EXISTS (
    SELECT 1 FROM access_grants WHERE id = NEW.revoked_by AND role = 'owner' AND revoked_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'access_grant_fixed');
END;

CREATE TRIGGER access_grant_keep_delete
BEFORE DELETE ON access_grants
BEGIN
  SELECT RAISE(ABORT, 'access_grant_fixed');
END;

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

-- A table comes before each table that refers to it, so a database export restores in order.
CREATE TABLE contacts (
    id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    name TEXT NOT NULL CHECK (length(name) > 0),
    details TEXT NOT NULL CHECK (json_valid(details)),
    encrypted_tax_id TEXT,
    tax_last_four TEXT,
    CHECK ((encrypted_tax_id IS NULL) = (tax_last_four IS NULL))
) STRICT;

CREATE INDEX contacts_by_name ON contacts (name COLLATE NOCASE, id);

CREATE TRIGGER contact_revision BEFORE UPDATE ON contacts
WHEN NEW.revision != OLD.revision + 1
BEGIN
    SELECT RAISE(ABORT, 'contact_revision_conflict');
END;

CREATE TABLE journal_entries (
  id TEXT PRIMARY KEY NOT NULL,
  -- The entry number. Each posted entry takes the next number, with no gap.
  sequence INTEGER UNIQUE,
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
  -- The grant of the person or agent that posted the entry.
  posted_by TEXT NOT NULL REFERENCES access_grants(id),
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

CREATE INDEX journal_posting_order ON journal_entries(posting_date, sequence) WHERE posted = 1;
CREATE INDEX journal_line_source ON journal_lines(source_type, source_id);
CREATE INDEX journal_account_entries ON journal_lines(account_id, entry_id);

CREATE TRIGGER books_account_classes_on_insert
BEFORE INSERT ON books
WHEN (NEW.receivable_account_id IS NOT NULL AND
        (SELECT classification FROM accounts WHERE id = NEW.receivable_account_id) IS NOT 'asset')
  OR EXISTS (
    SELECT 1 FROM (
      SELECT NEW.tax_payable_account_id AS id UNION ALL SELECT NEW.payable_account_id
      UNION ALL SELECT NEW.customer_credit_account_id
    ) AS setting
    WHERE setting.id IS NOT NULL
      AND (SELECT classification FROM accounts WHERE id = setting.id) IS NOT 'liability'
  )
BEGIN
  SELECT RAISE(ABORT, 'books_account_class');
END;

CREATE TRIGGER books_account_classes_on_update
BEFORE UPDATE OF receivable_account_id, tax_payable_account_id, payable_account_id, customer_credit_account_id ON books
WHEN (NEW.receivable_account_id IS NOT NULL AND
        (SELECT classification FROM accounts WHERE id = NEW.receivable_account_id) IS NOT 'asset')
  OR EXISTS (
    SELECT 1 FROM (
      SELECT NEW.tax_payable_account_id AS id UNION ALL SELECT NEW.payable_account_id
      UNION ALL SELECT NEW.customer_credit_account_id
    ) AS setting
    WHERE setting.id IS NOT NULL
      AND (SELECT classification FROM accounts WHERE id = setting.id) IS NOT 'liability'
  )
BEGIN
  SELECT RAISE(ABORT, 'books_account_class');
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
      WHERE OLD.id IN (receivable_account_id, tax_payable_account_id, payable_account_id, customer_credit_account_id)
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
      WHERE NEW.id IN (receivable_account_id, tax_payable_account_id, payable_account_id, customer_credit_account_id)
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

  SELECT CASE WHEN NEW.posting_date NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      OR date(NEW.posting_date) IS NOT NEW.posting_date
    THEN RAISE(ABORT, 'journal_date_invalid') END;

  -- A reversal posts on or after the date of its original entry.
  SELECT CASE WHEN NEW.reverses_entry_id IS NOT NULL
      AND NEW.posting_date < (SELECT posting_date FROM journal_entries WHERE id = NEW.reverses_entry_id)
    THEN RAISE(ABORT, 'reversal_before_original') END;

  -- No entry posts with a date in a closed period, with or without the Worker.
  SELECT CASE WHEN NEW.posting_date <= (SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL)
    THEN RAISE(ABORT, 'books_closed') END;

  SELECT CASE WHEN NEW.sequence IS NOT (SELECT COALESCE(MAX(sequence), 0) + 1 FROM journal_entries WHERE posted = 1)
    THEN RAISE(ABORT, 'journal_sequence_invalid') END;

  -- Only a grant with access and a role that posts can post.
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.posted_by AND revoked_at IS NULL AND role IN ('owner', 'accountant', 'bookkeeper')
  ) THEN RAISE(ABORT, 'journal_actor_invalid') END;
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

-- A period close locks the Journal through a date. The closed-through date
-- is the latest period end with no reopen. A close record is permanent. A
-- reopen marks the record and leaves it in place for review.
CREATE TABLE period_closes (
  id TEXT PRIMARY KEY NOT NULL,
  period_end TEXT NOT NULL CHECK (
    period_end GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(period_end) IS period_end
  ),
  closed_at TEXT NOT NULL,
  closed_by TEXT NOT NULL REFERENCES access_grants(id),
  note TEXT,
  checks TEXT NOT NULL CHECK (json_valid(checks)),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  reopened_at TEXT,
  reopened_by TEXT REFERENCES access_grants(id),
  reopen_reason TEXT,
  CHECK ((reopened_at IS NULL) = (reopen_reason IS NULL) AND (reopened_at IS NULL) = (reopened_by IS NULL))
) STRICT;

CREATE UNIQUE INDEX period_close_active ON period_closes(period_end) WHERE reopened_at IS NULL;

CREATE TRIGGER period_close_insert
BEFORE INSERT ON period_closes
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM books WHERE id = 1)
    THEN RAISE(ABORT, 'Configure the Books before posting.') END;
  SELECT CASE WHEN NEW.reopened_at IS NOT NULL OR EXISTS (SELECT 1 FROM period_closes WHERE id = NEW.id)
    THEN RAISE(ABORT, 'period_close_fixed') END;
  -- The Worker compares the period end with the current day in the time zone
  -- of the Books. The database refuses a day that has ended in no time zone.
  SELECT CASE WHEN NEW.period_end >= date('now', '+14 hours')
    THEN RAISE(ABORT, 'period_not_ended') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.closed_by AND revoked_at IS NULL AND role IN ('owner', 'accountant')
  ) THEN RAISE(ABORT, 'close_actor_invalid') END;
  SELECT CASE WHEN NEW.period_end <= (SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL)
    THEN RAISE(ABORT, 'period_already_closed') END;
END;

-- The only change to a close record is one reopen of the latest close.
CREATE TRIGGER period_close_reopen_only
BEFORE UPDATE ON period_closes
WHEN OLD.reopened_at IS NOT NULL
  OR NEW.reopened_at IS NULL OR NEW.reopen_reason IS NULL OR length(trim(NEW.reopen_reason)) = 0
  OR NEW.id IS NOT OLD.id OR NEW.period_end IS NOT OLD.period_end OR NEW.closed_at IS NOT OLD.closed_at
  OR NEW.closed_by IS NOT OLD.closed_by
  OR NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.reopened_by AND revoked_at IS NULL AND role IN ('owner', 'accountant')
  )
  OR NEW.note IS NOT OLD.note OR NEW.checks IS NOT OLD.checks OR NEW.snapshot IS NOT OLD.snapshot
  OR OLD.period_end IS NOT (SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'period_close_fixed');
END;

CREATE TRIGGER period_close_keep_delete
BEFORE DELETE ON period_closes
BEGIN
  SELECT RAISE(ABORT, 'period_close_fixed');
END;

CREATE TABLE invoices (
    id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    contact_id TEXT NOT NULL REFERENCES contacts (id),
    number TEXT COLLATE NOCASE NOT NULL UNIQUE,
    issue_date TEXT NOT NULL,
    due_date TEXT CHECK (due_date >= issue_date),
    currency TEXT NOT NULL,
    currency_scale INTEGER NOT NULL CHECK (currency_scale BETWEEN 0 AND 4),
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'void')),
    journal_entry_id TEXT UNIQUE REFERENCES journal_entries (id),
    void_journal_entry_id TEXT UNIQUE REFERENCES journal_entries (id),
    receivable_account_id TEXT REFERENCES accounts (id),
    billing_contact TEXT CHECK (json_valid(billing_contact)),
    billing_contact_revision INTEGER,
    encrypted_billing_tax_id TEXT,
    -- The name and business details of the Books at the issue.
    seller TEXT CHECK (json_valid(seller)),
    CHECK (
        (status = 'draft' AND journal_entry_id IS NULL AND receivable_account_id IS NULL
            AND billing_contact IS NULL AND billing_contact_revision IS NULL
            AND encrypted_billing_tax_id IS NULL AND void_journal_entry_id IS NULL AND seller IS NULL)
        OR
        (status IN ('issued', 'void') AND journal_entry_id IS NOT NULL AND receivable_account_id IS NOT NULL
            AND billing_contact IS NOT NULL AND billing_contact_revision IS NOT NULL AND seller IS NOT NULL
            AND (status = 'void') = (void_journal_entry_id IS NOT NULL))
    )
) STRICT;

CREATE TABLE invoice_lines (
    id TEXT PRIMARY KEY NOT NULL,
    invoice_id TEXT NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position > 0),
    description TEXT NOT NULL,
    quantity TEXT NOT NULL,
    unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
    net_amount INTEGER NOT NULL CHECK (net_amount >= 0),
    tax_amount INTEGER NOT NULL CHECK (tax_amount >= 0),
    revenue_account_id TEXT NOT NULL REFERENCES accounts (id),
    coding TEXT NOT NULL CHECK (json_valid(coding)),
    UNIQUE (invoice_id, position)
) STRICT;

CREATE TRIGGER invoice_update BEFORE UPDATE ON invoices BEGIN
    SELECT CASE
        WHEN OLD.status = 'void' THEN RAISE(ABORT, 'invoice_is_void')
        -- The only change to an issued Invoice is its void. The void names the
        -- posted reversal of the issue entry and keeps each other value.
        WHEN OLD.status = 'issued' AND NOT (
            NEW.status = 'void' AND NEW.revision = OLD.revision + 1
            AND NEW.id IS OLD.id AND NEW.contact_id IS OLD.contact_id AND NEW.number IS OLD.number
            AND NEW.issue_date IS OLD.issue_date AND NEW.due_date IS OLD.due_date
            AND NEW.currency IS OLD.currency AND NEW.currency_scale IS OLD.currency_scale
            AND NEW.journal_entry_id IS OLD.journal_entry_id
            AND NEW.receivable_account_id IS OLD.receivable_account_id
            AND NEW.billing_contact IS OLD.billing_contact
            AND NEW.billing_contact_revision IS OLD.billing_contact_revision
            AND NEW.encrypted_billing_tax_id IS OLD.encrypted_billing_tax_id
            AND NEW.seller IS OLD.seller
            AND EXISTS (
                SELECT 1 FROM journal_entries
                WHERE id = NEW.void_journal_entry_id AND posted = 1
                    AND reverses_entry_id = OLD.journal_entry_id
            )
        ) THEN RAISE(ABORT, 'invoice_is_issued')
        WHEN OLD.status = 'issued' THEN NULL
        WHEN NEW.status = 'void' THEN RAISE(ABORT, 'invoice_is_issued')
        WHEN NEW.revision != OLD.revision + 1 THEN RAISE(ABORT, 'invoice_revision_conflict')
        WHEN NEW.status = 'issued' AND NOT EXISTS (
            SELECT 1 FROM contacts WHERE id = NEW.contact_id
                AND revision = NEW.billing_contact_revision
        ) THEN RAISE(ABORT, 'invoice_contact_changed')
        WHEN NEW.status = 'issued' AND NOT EXISTS (
            SELECT 1 FROM books
            WHERE id = 1 AND currency = NEW.currency
                AND currency_scale = NEW.currency_scale
                AND receivable_account_id = NEW.receivable_account_id
                AND EXISTS (
                    SELECT 1 FROM journal_entries
                    WHERE id = NEW.journal_entry_id AND posted = 1
                        AND source_type = 'invoice' AND source_id = NEW.id
                )
                AND NOT EXISTS (
                    SELECT 1 FROM journal_lines
                    WHERE entry_id = NEW.journal_entry_id AND amount < 0
                        AND source_type = 'invoice' AND source_id = NEW.id
                        AND account_id IS NOT books.tax_payable_account_id
                )
        ) THEN RAISE(ABORT, 'invoice_settings_changed')
    END;
END;

-- An insert with OR REPLACE removes the rows in its way and fires no delete
-- trigger. These triggers keep an issued or void Invoice and its lines.
CREATE TRIGGER issued_invoice_keep_replace BEFORE INSERT ON invoices
WHEN EXISTS (SELECT 1 FROM invoices WHERE status != 'draft' AND (id = NEW.id OR number = NEW.number))
BEGIN
    SELECT RAISE(ABORT, 'invoice_is_issued');
END;

CREATE TRIGGER issued_invoice_delete BEFORE DELETE ON invoices
WHEN OLD.status != 'draft'
BEGIN
    SELECT RAISE(ABORT, 'invoice_is_issued');
END;

CREATE TRIGGER issued_invoice_line_insert BEFORE INSERT ON invoice_lines
WHEN EXISTS (SELECT 1 FROM invoices WHERE id = NEW.invoice_id AND status != 'draft')
    OR EXISTS (
        SELECT 1 FROM invoice_lines AS line JOIN invoices AS invoice ON invoice.id = line.invoice_id
        WHERE line.id = NEW.id AND invoice.status != 'draft'
    )
BEGIN
    SELECT RAISE(ABORT, 'invoice_is_issued');
END;

-- The line of an issued Invoice is fixed, except that its coding takes the
-- coding of the Journal Line that posts it.
CREATE TRIGGER issued_invoice_line_update BEFORE UPDATE ON invoice_lines
WHEN EXISTS (SELECT 1 FROM invoices WHERE id IN (OLD.invoice_id, NEW.invoice_id) AND status != 'draft')
  AND NOT (
    NEW.id IS OLD.id AND NEW.invoice_id IS OLD.invoice_id AND NEW.position IS OLD.position
    AND NEW.description IS OLD.description AND NEW.quantity IS OLD.quantity
    AND NEW.unit_price IS OLD.unit_price AND NEW.net_amount IS OLD.net_amount
    AND NEW.tax_amount IS OLD.tax_amount AND NEW.revenue_account_id IS OLD.revenue_account_id
    AND EXISTS (
      SELECT 1 FROM journal_lines AS line
      JOIN invoices AS invoice ON invoice.journal_entry_id = line.entry_id
      WHERE line.source_type = 'invoice_line' AND line.source_id = OLD.id AND invoice.id = OLD.invoice_id
        AND NEW.coding IS (
          SELECT json_group_object(dimension_id, value) FROM (
            SELECT dimension_id, value FROM journal_line_coding WHERE line_id = line.id ORDER BY dimension_id
          )
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'invoice_is_issued');
END;

CREATE TRIGGER issued_invoice_line_delete BEFORE DELETE ON invoice_lines
WHEN EXISTS (SELECT 1 FROM invoices WHERE id = OLD.invoice_id AND status != 'draft')
BEGIN
    SELECT RAISE(ABORT, 'invoice_is_issued');
END;

-- A row of a bank or card statement and the Journal Line that records it.
-- A posted row links line 1 of its new entry. A matched row links a line of
-- an entry that exists, such as the other side of a transfer. A row with a
-- bank ID that changed supersedes the earlier row after its entry reverses.
-- A statement row is evidence. It has no update and no delete.
CREATE TABLE bank_import_rows (
	source_key TEXT PRIMARY KEY,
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
	supersedes_source_key TEXT UNIQUE REFERENCES bank_import_rows(source_key),
	linked_by TEXT NOT NULL REFERENCES access_grants(id),
	UNIQUE (account_id, file_fingerprint, row_number),
	CHECK ((row_fingerprint IS NULL) = (occurrence IS NULL)),
	CHECK (supersedes_source_key IS NULL OR bank_identity IS NOT NULL)
) STRICT;

CREATE INDEX bank_import_account_date ON bank_import_rows (account_id, bank_date);
CREATE INDEX bank_import_entry ON bank_import_rows (journal_entry_id);
CREATE INDEX bank_import_identity ON bank_import_rows (bank_identity);
CREATE UNIQUE INDEX bank_import_identity_root ON bank_import_rows (bank_identity)
	WHERE bank_identity IS NOT NULL AND supersedes_source_key IS NULL;
CREATE UNIQUE INDEX bank_import_content ON bank_import_rows (account_id, row_fingerprint, occurrence)
	WHERE bank_identity IS NULL AND row_fingerprint IS NOT NULL;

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
	SELECT CASE WHEN NEW.supersedes_source_key IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM bank_import_rows AS prior
		JOIN journal_entries AS reversal ON reversal.reverses_entry_id = prior.journal_entry_id AND reversal.posted = 1
		WHERE prior.source_key = NEW.supersedes_source_key AND prior.bank_identity = NEW.bank_identity
			AND prior.account_id = NEW.account_id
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

-- A supplier Bill. Its approval posts the cost and the payable. An approved
-- Bill is fixed, and its only change is a void with a posted reversal.
CREATE TABLE bills (
    id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    contact_id TEXT NOT NULL REFERENCES contacts (id),
    number TEXT COLLATE NOCASE NOT NULL,
    bill_date TEXT NOT NULL,
    due_date TEXT CHECK (due_date >= bill_date),
    currency TEXT NOT NULL,
    currency_scale INTEGER NOT NULL CHECK (currency_scale BETWEEN 0 AND 4),
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'void')),
    journal_entry_id TEXT UNIQUE REFERENCES journal_entries (id),
    void_journal_entry_id TEXT UNIQUE REFERENCES journal_entries (id),
    payable_account_id TEXT REFERENCES accounts (id),
    UNIQUE (contact_id, number),
    CHECK (
        (status = 'draft' AND journal_entry_id IS NULL AND payable_account_id IS NULL
            AND void_journal_entry_id IS NULL)
        OR
        (status IN ('approved', 'void') AND journal_entry_id IS NOT NULL AND payable_account_id IS NOT NULL
            AND (status = 'void') = (void_journal_entry_id IS NOT NULL))
    )
) STRICT;

CREATE TABLE bill_lines (
    id TEXT PRIMARY KEY NOT NULL,
    bill_id TEXT NOT NULL REFERENCES bills (id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position > 0),
    description TEXT NOT NULL,
    quantity TEXT NOT NULL,
    unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
    amount INTEGER NOT NULL CHECK (amount >= 0),
    account_id TEXT NOT NULL REFERENCES accounts (id),
    coding TEXT NOT NULL CHECK (json_valid(coding)),
    UNIQUE (bill_id, position)
) STRICT;

CREATE TRIGGER bill_update BEFORE UPDATE ON bills BEGIN
    SELECT CASE
        WHEN OLD.status = 'void' THEN RAISE(ABORT, 'bill_is_void')
        WHEN OLD.status = 'approved' AND NOT (
            NEW.status = 'void' AND NEW.revision = OLD.revision + 1
            AND NEW.id IS OLD.id AND NEW.contact_id IS OLD.contact_id AND NEW.number IS OLD.number
            AND NEW.bill_date IS OLD.bill_date AND NEW.due_date IS OLD.due_date
            AND NEW.currency IS OLD.currency AND NEW.currency_scale IS OLD.currency_scale
            AND NEW.journal_entry_id IS OLD.journal_entry_id
            AND NEW.payable_account_id IS OLD.payable_account_id
            AND EXISTS (
                SELECT 1 FROM journal_entries
                WHERE id = NEW.void_journal_entry_id AND posted = 1
                    AND reverses_entry_id = OLD.journal_entry_id
            )
        ) THEN RAISE(ABORT, 'bill_is_approved')
        WHEN OLD.status = 'approved' THEN NULL
        WHEN NEW.status = 'void' THEN RAISE(ABORT, 'bill_is_approved')
        WHEN NEW.revision != OLD.revision + 1 THEN RAISE(ABORT, 'bill_revision_conflict')
        WHEN NEW.status = 'approved' AND NOT EXISTS (
            SELECT 1 FROM books
            WHERE id = 1 AND currency = NEW.currency AND currency_scale = NEW.currency_scale
                AND payable_account_id = NEW.payable_account_id
                AND EXISTS (
                    SELECT 1 FROM journal_entries
                    WHERE id = NEW.journal_entry_id AND posted = 1
                        AND source_type = 'bill' AND source_id = NEW.id
                )
        ) THEN RAISE(ABORT, 'bill_settings_changed')
    END;
END;

CREATE TRIGGER approved_bill_keep_replace BEFORE INSERT ON bills
WHEN EXISTS (
    SELECT 1 FROM bills WHERE status != 'draft'
        AND (id = NEW.id OR (contact_id = NEW.contact_id AND number = NEW.number))
)
BEGIN
    SELECT RAISE(ABORT, 'bill_is_approved');
END;

CREATE TRIGGER approved_bill_delete BEFORE DELETE ON bills
WHEN OLD.status != 'draft'
BEGIN
    SELECT RAISE(ABORT, 'bill_is_approved');
END;

CREATE TRIGGER approved_bill_line_insert BEFORE INSERT ON bill_lines
WHEN EXISTS (SELECT 1 FROM bills WHERE id = NEW.bill_id AND status != 'draft')
    OR EXISTS (
        SELECT 1 FROM bill_lines AS line JOIN bills AS bill ON bill.id = line.bill_id
        WHERE line.id = NEW.id AND bill.status != 'draft'
    )
BEGIN
    SELECT RAISE(ABORT, 'bill_is_approved');
END;

-- The line of an approved Bill is fixed, except that its coding takes the
-- coding of the Journal Line that posts it.
CREATE TRIGGER approved_bill_line_update BEFORE UPDATE ON bill_lines
WHEN EXISTS (SELECT 1 FROM bills WHERE id IN (OLD.bill_id, NEW.bill_id) AND status != 'draft')
  AND NOT (
    NEW.id IS OLD.id AND NEW.bill_id IS OLD.bill_id AND NEW.position IS OLD.position
    AND NEW.description IS OLD.description AND NEW.quantity IS OLD.quantity
    AND NEW.unit_price IS OLD.unit_price AND NEW.amount IS OLD.amount
    AND NEW.account_id IS OLD.account_id
    AND EXISTS (
      SELECT 1 FROM journal_lines AS line
      JOIN bills AS bill ON bill.journal_entry_id = line.entry_id
      WHERE line.source_type = 'bill_line' AND line.source_id = OLD.id AND bill.id = OLD.bill_id
        AND NEW.coding IS (
          SELECT json_group_object(dimension_id, value) FROM (
            SELECT dimension_id, value FROM journal_line_coding WHERE line_id = line.id ORDER BY dimension_id
          )
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'bill_is_approved');
END;

CREATE TRIGGER approved_bill_line_delete BEFORE DELETE ON bill_lines
WHEN EXISTS (SELECT 1 FROM bills WHERE id = OLD.bill_id AND status != 'draft')
BEGIN
    SELECT RAISE(ABORT, 'bill_is_approved');
END;


-- Coding is the one part of a posted Journal Entry that can change. The
-- accounts, amounts, dates, and sources of a posted entry stay fixed. Each
-- change to posted coding is a row in journal_coding_changes, which records
-- the old value, the new value, and the grant that made the change. The
-- database applies the row to journal_line_coding and refuses a direct
-- write to posted coding that has no such row. books.posted_coding decides
-- when the change is allowed.
--
-- The line of an issued Invoice or an approved Bill keeps a copy of the
-- coding of its Journal Line. A change record updates that copy.
CREATE TABLE journal_coding_changes (
  -- Change records are permanent, so a higher id is a later change.
  id INTEGER PRIMARY KEY CHECK (id > 0),
  line_id TEXT NOT NULL REFERENCES journal_lines(id),
  dimension_id TEXT NOT NULL REFERENCES dimensions(id),
  -- NULL means the line has no value in this dimension.
  previous_value TEXT,
  value TEXT,
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL REFERENCES access_grants(id),
  CHECK (value IS NOT previous_value),
  FOREIGN KEY (dimension_id, value) REFERENCES dimension_values(dimension_id, value)
) STRICT;

CREATE INDEX journal_coding_change_order ON journal_coding_changes(line_id, dimension_id, id);

CREATE TRIGGER journal_coding_change_insert
BEFORE INSERT ON journal_coding_changes
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM journal_coding_changes WHERE id = NEW.id)
    THEN RAISE(ABORT, 'coding_change_fixed') END;

  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM journal_lines AS line
    JOIN journal_entries AS entry ON entry.id = line.entry_id
    WHERE line.id = NEW.line_id AND entry.posted = 1
  ) THEN RAISE(ABORT, 'coding_line_not_posted') END;

  SELECT CASE WHEN (SELECT posted_coding FROM books WHERE id = 1) IS 'fixed'
    THEN RAISE(ABORT, 'coding_fixed') END;

  -- Unless the Books allow it, a close also fixes the coding of the entries it covers.
  SELECT CASE WHEN (SELECT posted_coding FROM books WHERE id = 1) IS NOT 'any_period' AND (
    SELECT entry.posting_date FROM journal_lines AS line
    JOIN journal_entries AS entry ON entry.id = line.entry_id
    WHERE line.id = NEW.line_id
  ) <= (SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL)
    THEN RAISE(ABORT, 'coding_closed') END;

  -- Only a grant with access and a role that posts can change coding.
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.changed_by AND revoked_at IS NULL AND role IN ('owner', 'accountant', 'bookkeeper')
  ) THEN RAISE(ABORT, 'coding_actor_invalid') END;

  SELECT CASE WHEN NEW.previous_value IS NOT (
    SELECT value FROM journal_line_coding WHERE line_id = NEW.line_id AND dimension_id = NEW.dimension_id
  ) THEN RAISE(ABORT, 'coding_change_stale') END;

  SELECT CASE WHEN NEW.value IS NULL AND EXISTS (
    SELECT 1 FROM journal_lines AS line
    JOIN account_required_dimensions AS rule ON rule.account_id = line.account_id
    WHERE line.id = NEW.line_id AND rule.dimension_id = NEW.dimension_id
  ) THEN RAISE(ABORT, 'A Journal Line is missing required coding.') END;
END;

CREATE TRIGGER journal_coding_change_apply
AFTER INSERT ON journal_coding_changes
BEGIN
  DELETE FROM journal_line_coding
  WHERE NEW.value IS NULL AND line_id = NEW.line_id AND dimension_id = NEW.dimension_id;
  UPDATE journal_line_coding SET value = NEW.value
  WHERE NEW.value IS NOT NULL AND line_id = NEW.line_id AND dimension_id = NEW.dimension_id;
  INSERT INTO journal_line_coding (line_id, dimension_id, value)
  SELECT NEW.line_id, NEW.dimension_id, NEW.value
  WHERE NEW.value IS NOT NULL AND NEW.previous_value IS NULL;

  -- The line of the Invoice or the Bill that this Journal Line posts takes the same coding.
  UPDATE invoice_lines SET coding = (
    SELECT json_group_object(dimension_id, value) FROM (
      SELECT dimension_id, value FROM journal_line_coding WHERE line_id = NEW.line_id ORDER BY dimension_id
    )
  ) WHERE id = (
    SELECT line.source_id FROM journal_lines AS line
    JOIN invoices AS invoice ON invoice.journal_entry_id = line.entry_id
    WHERE line.id = NEW.line_id AND line.source_type = 'invoice_line'
  );
  UPDATE bill_lines SET coding = (
    SELECT json_group_object(dimension_id, value) FROM (
      SELECT dimension_id, value FROM journal_line_coding WHERE line_id = NEW.line_id ORDER BY dimension_id
    )
  ) WHERE id = (
    SELECT line.source_id FROM journal_lines AS line
    JOIN bills AS bill ON bill.journal_entry_id = line.entry_id
    WHERE line.id = NEW.line_id AND line.source_type = 'bill_line'
  );
END;

CREATE TRIGGER journal_coding_change_keep_update
BEFORE UPDATE ON journal_coding_changes
BEGIN
  SELECT RAISE(ABORT, 'coding_change_fixed');
END;

CREATE TRIGGER journal_coding_change_keep_delete
BEFORE DELETE ON journal_coding_changes
BEGIN
  SELECT RAISE(ABORT, 'coding_change_fixed');
END;

-- Coding on a posted line takes only the value of its latest change record.
CREATE TRIGGER journal_coding_keep_insert
BEFORE INSERT ON journal_line_coding
WHEN EXISTS (
  SELECT 1 FROM journal_lines AS line
  JOIN journal_entries AS entry ON entry.id = line.entry_id
  WHERE line.id = NEW.line_id AND entry.posted = 1
) AND NOT EXISTS (
  SELECT 1 FROM journal_coding_changes AS change
  WHERE change.line_id = NEW.line_id AND change.dimension_id = NEW.dimension_id AND change.value = NEW.value
    AND change.id = (
      SELECT MAX(id) FROM journal_coding_changes
      WHERE line_id = NEW.line_id AND dimension_id = NEW.dimension_id
    )
)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Line coding needs a change record.');
END;

CREATE TRIGGER journal_coding_keep_update
BEFORE UPDATE ON journal_line_coding
WHEN EXISTS (
  SELECT 1 FROM journal_lines AS line
  JOIN journal_entries AS entry ON entry.id = line.entry_id
  WHERE line.id IN (OLD.line_id, NEW.line_id) AND entry.posted = 1
) AND (
  NEW.line_id != OLD.line_id OR NEW.dimension_id != OLD.dimension_id
  OR NOT EXISTS (
    SELECT 1 FROM journal_coding_changes AS change
    WHERE change.line_id = NEW.line_id AND change.dimension_id = NEW.dimension_id AND change.value = NEW.value
      AND change.id = (
        SELECT MAX(id) FROM journal_coding_changes
        WHERE line_id = NEW.line_id AND dimension_id = NEW.dimension_id
      )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Line coding needs a change record.');
END;

CREATE TRIGGER journal_coding_keep_delete
BEFORE DELETE ON journal_line_coding
WHEN EXISTS (
  SELECT 1 FROM journal_lines AS line
  JOIN journal_entries AS entry ON entry.id = line.entry_id
  WHERE line.id = OLD.line_id AND entry.posted = 1
) AND NOT EXISTS (
  SELECT 1 FROM journal_coding_changes AS change
  WHERE change.line_id = OLD.line_id AND change.dimension_id = OLD.dimension_id AND change.value IS NULL
    AND change.id = (
      SELECT MAX(id) FROM journal_coding_changes
      WHERE line_id = OLD.line_id AND dimension_id = OLD.dimension_id
    )
)
BEGIN
  SELECT RAISE(ABORT, 'Posted Journal Line coding needs a change record.');
END;

CREATE TABLE accounting_scenarios (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  checks TEXT NOT NULL CHECK (json_valid(checks) AND json_type(checks) = 'array'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES access_grants(id)
) STRICT;
