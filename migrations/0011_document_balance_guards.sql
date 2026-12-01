-- The balance due of a document and the credit of a customer, checked in the
-- posting itself. The Worker reads a balance and then posts, and two calls
-- at the same time both read the balance from before the other. This trigger
-- runs in the batch of each posting, where only one writes at a time.
--
-- It covers the entries of the document tools and the bank import, by the
-- source of the entry:
-- - A payment, a credit, a write-off, a customer credit use, or a bank row
--   needs an issued Invoice or an approved Bill, and leaves its balance due
--   at zero or more.
-- - A void, the reversal of the first entry of a document, leaves the
--   balance due at zero: the document has no payment or other posting.
-- - The use of a customer credit leaves the credit of the customer at zero
--   or more.
--
-- A manual entry of an accountant with a control line has another source, or
-- none. It can pay a document beyond its total, and the cash basis reports
-- that part as unapplied. See docs/decisions/document-balances.md.
CREATE TRIGGER journal_entry_post_document_balance
BEFORE UPDATE OF posted ON journal_entries
WHEN OLD.posted = 0 AND NEW.posted = 1
BEGIN
  SELECT CASE WHEN NEW.source_type IN (
      'invoice_payment', 'invoice_credit', 'invoice_write_off', 'customer_credit_application', 'bank_csv'
    ) AND EXISTS (
      SELECT 1 FROM invoices AS document
      WHERE document.id IN (SELECT source_id FROM journal_lines WHERE entry_id = NEW.id AND source_type = 'invoice')
        AND (document.status != 'issued' OR (
          SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line
          JOIN journal_entries AS entry ON entry.id = line.entry_id
          WHERE line.source_type = 'invoice' AND line.source_id = document.id
            AND line.account_id = document.receivable_account_id AND (entry.posted = 1 OR entry.id = NEW.id)
        ) < 0)
    ) THEN RAISE(ABORT, 'document_balance_exceeded') END;

  SELECT CASE WHEN NEW.source_type IN ('bill_payment', 'bank_csv') AND EXISTS (
      SELECT 1 FROM bills AS document
      WHERE document.id IN (SELECT source_id FROM journal_lines WHERE entry_id = NEW.id AND source_type = 'bill')
        AND (document.status != 'approved' OR (
          SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line
          JOIN journal_entries AS entry ON entry.id = line.entry_id
          WHERE line.source_type = 'bill' AND line.source_id = document.id
            AND line.account_id = document.payable_account_id AND (entry.posted = 1 OR entry.id = NEW.id)
        ) > 0)
    ) THEN RAISE(ABORT, 'document_balance_exceeded') END;

  SELECT CASE WHEN NEW.reverses_entry_id IS NOT NULL AND (
      EXISTS (
        SELECT 1 FROM invoices AS document WHERE document.journal_entry_id = NEW.reverses_entry_id AND (
          SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line
          JOIN journal_entries AS entry ON entry.id = line.entry_id
          WHERE line.source_type = 'invoice' AND line.source_id = document.id
            AND line.account_id = document.receivable_account_id AND (entry.posted = 1 OR entry.id = NEW.id)
        ) != 0
      ) OR EXISTS (
        SELECT 1 FROM bills AS document WHERE document.journal_entry_id = NEW.reverses_entry_id AND (
          SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line
          JOIN journal_entries AS entry ON entry.id = line.entry_id
          WHERE line.source_type = 'bill' AND line.source_id = document.id
            AND line.account_id = document.payable_account_id AND (entry.posted = 1 OR entry.id = NEW.id)
        ) != 0
      )
    ) THEN RAISE(ABORT, 'document_balance_exceeded') END;

  SELECT CASE WHEN NEW.source_type = 'customer_credit_application' AND EXISTS (
      SELECT 1 FROM journal_lines AS used
      WHERE used.entry_id = NEW.id AND used.source_type = 'customer_credit' AND (
        SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line
        JOIN journal_entries AS entry ON entry.id = line.entry_id
        WHERE line.source_type = 'customer_credit' AND line.source_id = used.source_id
          AND line.account_id = used.account_id AND (entry.posted = 1 OR entry.id = NEW.id)
      ) > 0
    ) THEN RAISE(ABORT, 'document_balance_exceeded') END;
END;
