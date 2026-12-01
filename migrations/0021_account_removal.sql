-- configure_books removes an account that nothing uses (removeAccounts). The
-- Worker names each record and scenario that uses an account before it
-- removes one. This trigger stops a removal of an account in use all the
-- same, such as a posting or a scenario saved in the same moment, or a DELETE
-- that goes around the Worker.
-- See checkAccountsUnused in src/core.ts.
CREATE TRIGGER account_in_use BEFORE DELETE ON accounts
WHEN EXISTS (SELECT 1 FROM journal_lines WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM bank_import_rows WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM bank_statement_balances WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM bank_reconciliations WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM invoice_lines WHERE revenue_account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM invoices WHERE receivable_account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM bill_lines WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM bills WHERE payable_account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM books WHERE OLD.id IN (
    receivable_account_id, tax_payable_account_id, payable_account_id, customer_credit_account_id))
  OR EXISTS (SELECT 1 FROM account_required_dimensions WHERE account_id = OLD.id)
  -- A check of a custom scenario that names the account: accountId of a check or of an expected line, and
  -- allowedAccountIds of a statement rule.
  OR EXISTS (SELECT 1 FROM accounting_scenarios AS scenario, json_tree(scenario.checks) AS node
    WHERE node.type = 'text' AND (node.key = 'accountId' OR node.path LIKE '%.allowedAccountIds') AND node.value = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'account_in_use');
END;

-- A scenario saves with each account that a check of an account or a statement rule names in the chart, so a
-- removal of the account in the same moment does not leave the check naming an account that is gone. A check of
-- a Journal Entry pins the lines as posted and is not checked. See checkAccounts in src/scenarios.ts.
CREATE TRIGGER scenario_accounts_exist BEFORE INSERT ON accounting_scenarios
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.checks) AS item, json_tree(item.value) AS node
  WHERE json_extract(item.value, '$.kind') IN ('account_activity', 'account_balance', 'statement_rule')
    AND node.type = 'text' AND (node.key = 'accountId' OR node.path LIKE '%.allowedAccountIds')
    AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = node.value)
)
BEGIN
  SELECT RAISE(ABORT, 'scenario_account_missing');
END;

CREATE TRIGGER scenario_accounts_exist_update BEFORE UPDATE OF checks ON accounting_scenarios
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.checks) AS item, json_tree(item.value) AS node
  WHERE json_extract(item.value, '$.kind') IN ('account_activity', 'account_balance', 'statement_rule')
    AND node.type = 'text' AND (node.key = 'accountId' OR node.path LIKE '%.allowedAccountIds')
    AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = node.value)
)
BEGIN
  SELECT RAISE(ABORT, 'scenario_account_missing');
END;
