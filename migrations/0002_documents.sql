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

CREATE TABLE invoices (
    id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    contact_id TEXT NOT NULL REFERENCES contacts (id),
    number TEXT COLLATE NOCASE NOT NULL UNIQUE,
    issue_date TEXT NOT NULL,
    due_date TEXT CHECK (due_date >= issue_date),
    currency TEXT NOT NULL,
    currency_scale INTEGER NOT NULL CHECK (currency_scale BETWEEN 0 AND 4),
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued')),
    journal_entry_id TEXT UNIQUE REFERENCES journal_entries (id),
    receivable_account_id TEXT REFERENCES accounts (id),
    billing_contact TEXT CHECK (json_valid(billing_contact)),
    billing_contact_revision INTEGER,
    encrypted_billing_tax_id TEXT,
    CHECK (
        (status = 'draft' AND journal_entry_id IS NULL AND receivable_account_id IS NULL
            AND billing_contact IS NULL AND billing_contact_revision IS NULL
            AND encrypted_billing_tax_id IS NULL)
        OR
        (status = 'issued' AND journal_entry_id IS NOT NULL AND receivable_account_id IS NOT NULL
            AND billing_contact IS NOT NULL AND billing_contact_revision IS NOT NULL)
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
        WHEN OLD.status = 'issued' THEN RAISE(ABORT, 'invoice_is_issued')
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
                AND NOT EXISTS (
                    SELECT 1 FROM journal_lines
                    WHERE entry_id = NEW.journal_entry_id AND amount < 0
                        AND source_type = 'invoice' AND source_id = NEW.id
                        AND account_id IS NOT books.tax_payable_account_id
                )
        ) THEN RAISE(ABORT, 'invoice_settings_changed')
    END;
END;

CREATE TRIGGER issued_invoice_delete BEFORE DELETE ON invoices
WHEN OLD.status = 'issued'
BEGIN
    SELECT RAISE(ABORT, 'invoice_is_issued');
END;

CREATE TRIGGER issued_invoice_line_insert BEFORE INSERT ON invoice_lines
WHEN EXISTS (SELECT 1 FROM invoices WHERE id = NEW.invoice_id AND status = 'issued')
BEGIN
    SELECT RAISE(ABORT, 'invoice_is_issued');
END;

CREATE TRIGGER issued_invoice_line_update BEFORE UPDATE ON invoice_lines
WHEN EXISTS (SELECT 1 FROM invoices WHERE id IN (OLD.invoice_id, NEW.invoice_id) AND status = 'issued')
BEGIN
    SELECT RAISE(ABORT, 'invoice_is_issued');
END;

CREATE TRIGGER issued_invoice_line_delete BEFORE DELETE ON invoice_lines
WHEN EXISTS (SELECT 1 FROM invoices WHERE id = OLD.invoice_id AND status = 'issued')
BEGIN
    SELECT RAISE(ABORT, 'invoice_is_issued');
END;
