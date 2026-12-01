-- The place of an account in the statements. See
-- docs/decisions/financial-statements.md.
--
-- `section` puts an account in a part of its statement:
--   asset:     cash (cash and cash equivalents), current, noncurrent
--   liability: current, noncurrent
--   revenue:   operating, other
--   expense:   cost_of_sales, operating, other
-- An Equity account has no section. With no section, an Asset or Liability
-- account is current, and a Revenue or Expense account is operating.
--
-- `cash_flow` is the activity of an Asset, Liability, or Equity account in
-- the statement of cash flows: operating, investing, or financing. With no
-- value, a current account is operating, a noncurrent Asset account is
-- investing, and a noncurrent Liability account and an Equity account are
-- financing. A cash account has no activity: its change is what the
-- statement explains.
--
-- Both are presentation. They change no posting, so they can change after
-- the account is in use. The change log records each change.
ALTER TABLE accounts ADD COLUMN section TEXT CHECK (
  section IN ('cash', 'current', 'noncurrent', 'operating', 'cost_of_sales', 'other')
);
ALTER TABLE accounts ADD COLUMN cash_flow TEXT CHECK (cash_flow IN ('operating', 'investing', 'financing'));

CREATE TRIGGER account_section_on_insert
BEFORE INSERT ON accounts
WHEN (NEW.section IS NOT NULL AND NOT (
    (NEW.classification = 'asset' AND NEW.section IN ('cash', 'current', 'noncurrent'))
    OR (NEW.classification = 'liability' AND NEW.section IN ('current', 'noncurrent'))
    OR (NEW.classification = 'revenue' AND NEW.section IN ('operating', 'other'))
    OR (NEW.classification = 'expense' AND NEW.section IN ('cost_of_sales', 'operating', 'other'))
  ))
  OR (NEW.cash_flow IS NOT NULL AND (NEW.classification IN ('revenue', 'expense') OR NEW.section IS 'cash'))
BEGIN
  SELECT RAISE(ABORT, 'account_section_invalid');
END;

CREATE TRIGGER account_section_on_update
BEFORE UPDATE OF section, cash_flow, classification ON accounts
WHEN (NEW.section IS NOT NULL AND NOT (
    (NEW.classification = 'asset' AND NEW.section IN ('cash', 'current', 'noncurrent'))
    OR (NEW.classification = 'liability' AND NEW.section IN ('current', 'noncurrent'))
    OR (NEW.classification = 'revenue' AND NEW.section IN ('operating', 'other'))
    OR (NEW.classification = 'expense' AND NEW.section IN ('cost_of_sales', 'operating', 'other'))
  ))
  OR (NEW.cash_flow IS NOT NULL AND (NEW.classification IN ('revenue', 'expense') OR NEW.section IS 'cash'))
BEGIN
  SELECT RAISE(ABORT, 'account_section_invalid');
END;
