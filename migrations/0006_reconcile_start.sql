-- The day the reconciliation of an account starts, and the balance of the
-- bank at the start of that day. A close of a period that ends before the day
-- needs no reconciliation of the account. The first reconciliation starts
-- there when its statement gives no opening balance. See src/reconcile.ts.
ALTER TABLE accounts ADD COLUMN reconcile_from TEXT CHECK (
  reconcile_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(reconcile_from) IS reconcile_from
);
ALTER TABLE accounts ADD COLUMN reconcile_opening_balance INTEGER CHECK (
  reconcile_opening_balance BETWEEN -9000000000000000 AND 9000000000000000
);

CREATE TRIGGER account_reconcile_start_on_insert
BEFORE INSERT ON accounts
WHEN (NEW.reconcile_from IS NULL) != (NEW.reconcile_opening_balance IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'account_reconcile_start_invalid');
END;

-- A completed reconciliation that starts from the account keeps that start.
-- Reopen it before the start changes.
CREATE TRIGGER account_reconcile_start_on_update
BEFORE UPDATE OF reconcile_from, reconcile_opening_balance ON accounts
WHEN (NEW.reconcile_from IS NULL) != (NEW.reconcile_opening_balance IS NULL)
  OR ((NEW.reconcile_from IS NOT OLD.reconcile_from OR NEW.reconcile_opening_balance IS NOT OLD.reconcile_opening_balance)
    AND EXISTS (
      SELECT 1 FROM bank_reconciliations
      WHERE account_id = OLD.id AND reopened_at IS NULL AND json_extract(result, '$.start.from') = 'account_start'
    ))
BEGIN
  SELECT CASE WHEN (NEW.reconcile_from IS NULL) != (NEW.reconcile_opening_balance IS NULL)
    THEN RAISE(ABORT, 'account_reconcile_start_invalid')
    ELSE RAISE(ABORT, 'account_reconcile_start_used') END;
END;
