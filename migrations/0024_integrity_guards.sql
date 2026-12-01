-- Integrity guards in the database for invariants previously checked only in
-- Worker code before a write:
-- 1. Credits against an Invoice cannot exceed its subtotal or tax even under
--    concurrent credit_invoice calls, using the tax account credited at issue.
-- 2. Under dual control, a period close with non-review failed checks requires
--    an active owner grant.
-- 3. Under dual control, a bank reconciliation cannot be completed by a grant
--    that posted a line to that account in the reconciliation period.

CREATE TRIGGER journal_entry_post_invoice_credit_caps
BEFORE UPDATE OF posted ON journal_entries
WHEN OLD.posted = 0 AND NEW.posted = 1 AND NEW.source_type = 'invoice_credit'
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM invoices AS document
    WHERE document.id = NEW.source_id AND (
      SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      WHERE line.source_type = 'invoice_credit' AND line.source_id = document.id
        AND (entry.posted = 1 OR entry.id = NEW.id)
        AND line.account_id IS NOT COALESCE(
          (SELECT issue_line.account_id FROM journal_lines AS issue_line
           WHERE issue_line.entry_id = document.journal_entry_id
             AND issue_line.source_type = 'invoice' AND issue_line.source_id = document.id
             AND issue_line.account_id IS NOT document.receivable_account_id
             AND issue_line.amount < 0 LIMIT 1),
          (SELECT tax_payable_account_id FROM books WHERE id = 1)
        )
    ) > (SELECT COALESCE(SUM(net_amount), 0) FROM invoice_lines WHERE invoice_id = document.id)
  ) THEN RAISE(ABORT, 'invoice_credit_subtotal_exceeded') END;

  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM invoices AS document
    WHERE document.id = NEW.source_id AND (
      SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      WHERE line.source_type = 'invoice_credit' AND line.source_id = document.id
        AND (entry.posted = 1 OR entry.id = NEW.id)
        AND line.account_id IS COALESCE(
          (SELECT issue_line.account_id FROM journal_lines AS issue_line
           WHERE issue_line.entry_id = document.journal_entry_id
             AND issue_line.source_type = 'invoice' AND issue_line.source_id = document.id
             AND issue_line.account_id IS NOT document.receivable_account_id
             AND issue_line.amount < 0 LIMIT 1),
          (SELECT tax_payable_account_id FROM books WHERE id = 1)
        )
    ) > (SELECT COALESCE(SUM(tax_amount), 0) FROM invoice_lines WHERE invoice_id = document.id)
  ) THEN RAISE(ABORT, 'invoice_credit_tax_exceeded') END;
END;

CREATE TRIGGER period_close_dual_control_override
BEFORE INSERT ON period_closes
WHEN (SELECT dual_control FROM books WHERE id = 1) = 1
  AND EXISTS (
    SELECT 1 FROM json_each(NEW.checks)
    WHERE json_extract(value, '$.passed') = 0
      AND COALESCE(json_extract(value, '$.review'), 0) = 0
  )
  AND NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.closed_by AND revoked_at IS NULL AND role = 'owner'
  )
BEGIN
  SELECT RAISE(ABORT, 'close_dual_control_owner_required');
END;

CREATE TRIGGER reconciliation_dual_control_segregation
BEFORE INSERT ON bank_reconciliations
WHEN (SELECT dual_control FROM books WHERE id = 1) = 1
  AND EXISTS (
    SELECT 1 FROM journal_entries AS entry
    JOIN journal_lines AS line ON line.entry_id = entry.id
    WHERE entry.posted = 1
      AND entry.posted_by = NEW.completed_by
      AND line.account_id = NEW.account_id
      AND entry.posting_date <= NEW.through_date
      AND (
        COALESCE(
          (SELECT date(through_date, '+1 day') FROM bank_reconciliations
           WHERE account_id = NEW.account_id AND reopened_at IS NULL AND through_date < NEW.through_date
             AND last_row_id IS NOT NULL AND last_duplicate_id IS NOT NULL
           ORDER BY through_date DESC LIMIT 1),
          (SELECT period_start FROM bank_statement_balances WHERE id = NEW.statement_balance_id),
          (SELECT reconcile_from FROM accounts WHERE id = NEW.account_id)
        ) IS NULL
        OR entry.posting_date >= COALESCE(
          (SELECT date(through_date, '+1 day') FROM bank_reconciliations
           WHERE account_id = NEW.account_id AND reopened_at IS NULL AND through_date < NEW.through_date
             AND last_row_id IS NOT NULL AND last_duplicate_id IS NOT NULL
           ORDER BY through_date DESC LIMIT 1),
          (SELECT period_start FROM bank_statement_balances WHERE id = NEW.statement_balance_id),
          (SELECT reconcile_from FROM accounts WHERE id = NEW.account_id)
        )
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'reconciliation_dual_control_poster');
END;
