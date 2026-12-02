-- Automated close: item acknowledgments, rule/tier provenance on statement rows,
-- contact lookback index, severity-aware close guards, and scenario account guards.
-- See docs/plans/automated-close.md, src/scenarios.ts, src/close.ts, and src/csv.ts.

-- Per-item acknowledgments for review checks of a period close. Append-only:
-- a newer row for the same period end and item key supersedes the earlier one
-- while keeping the audit trail.
CREATE TABLE close_acknowledgments (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  period_end TEXT NOT NULL CHECK (
    period_end GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(period_end) IS period_end
  ),
  item_key TEXT NOT NULL CHECK (length(item_key) BETWEEN 1 AND 260),
  scenario_revision INTEGER CHECK (scenario_revision IS NULL OR scenario_revision > 0),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) BETWEEN 1 AND 200),
  note TEXT NOT NULL CHECK (length(trim(note)) BETWEEN 10 AND 2000),
  acknowledged_at TEXT NOT NULL,
  acknowledged_by TEXT NOT NULL REFERENCES access_grants(id)
) STRICT;

CREATE INDEX close_acknowledgments_order ON close_acknowledgments(period_end, item_key, id);

CREATE TRIGGER close_acknowledgment_insert
BEFORE INSERT ON close_acknowledgments
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM close_acknowledgments WHERE id = NEW.id)
    THEN RAISE(ABORT, 'close_acknowledgment_fixed') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.acknowledged_by AND revoked_at IS NULL AND role IN ('owner', 'accountant')
  ) THEN RAISE(ABORT, 'close_acknowledgment_actor_invalid') END;
END;

CREATE TRIGGER close_acknowledgment_keep_update
BEFORE UPDATE ON close_acknowledgments
BEGIN
  SELECT RAISE(ABORT, 'close_acknowledgment_fixed');
END;

CREATE TRIGGER close_acknowledgment_keep_delete
BEFORE DELETE ON close_acknowledgments
BEGIN
  SELECT RAISE(ABORT, 'close_acknowledgment_fixed');
END;

-- Lookback index for new_counterpart review checks by contact and posting date.
CREATE INDEX journal_entry_contact ON journal_entries(contact_id, posting_date)
  WHERE posted = 1 AND contact_id IS NOT NULL;

-- Rule and coding-tier provenance recorded when a statement row posts via acceptSuggestion.
-- Null for rows posted before this migration or without acceptSuggestion.
ALTER TABLE bank_import_rows ADD COLUMN rule_scenario_id TEXT;
ALTER TABLE bank_import_rows ADD COLUMN rule_key TEXT;
ALTER TABLE bank_import_rows ADD COLUMN rule_revision INTEGER CHECK (rule_revision IS NULL OR rule_revision > 0);
ALTER TABLE bank_import_rows ADD COLUMN coding_tier TEXT CHECK (
  coding_tier IS NULL OR coding_tier IN ('match', 'rule', 'history_high', 'history_medium', 'needs_review')
);

CREATE TRIGGER bank_import_rule_meta
BEFORE INSERT ON bank_import_rows
BEGIN
  SELECT CASE WHEN NOT (
    (NEW.rule_scenario_id IS NULL) = (NEW.rule_key IS NULL)
    AND (NEW.rule_scenario_id IS NULL) = (NEW.rule_revision IS NULL)
  ) THEN RAISE(ABORT, 'bank_import_rule_invalid') END;
  SELECT CASE WHEN NEW.rule_scenario_id IS NOT NULL AND (
    NEW.coding_tier IS NOT 'rule'
    OR NOT EXISTS (
      SELECT 1 FROM accounting_scenario_revisions
      WHERE scenario_id = NEW.rule_scenario_id AND revision = NEW.rule_revision
    )
  ) THEN RAISE(ABORT, 'bank_import_rule_invalid') END;
END;

-- Keep the new provenance columns fixed during a post_date update.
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
  AND NEW.rule_scenario_id IS OLD.rule_scenario_id AND NEW.rule_key IS OLD.rule_key
  AND NEW.rule_revision IS OLD.rule_revision AND NEW.coding_tier IS OLD.coding_tier
)
BEGIN
  SELECT RAISE(ABORT, 'bank_import_fixed');
END;

-- A close never accepts a failing review check: each review item needs its own acknowledgment.
CREATE TRIGGER period_close_review_required
BEFORE INSERT ON period_closes
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.checks)
  WHERE json_extract(value, '$.passed') = 0
    AND json_extract(value, '$.severity') = 'review'
)
BEGIN
  SELECT RAISE(ABORT, 'close_review_items_unacknowledged');
END;

-- Under dual control, closing with a failed blocking check requires an active owner grant.
-- Info checks (severity = 'info', or legacy review = true with no severity) do not require an override.
DROP TRIGGER period_close_dual_control_override;
CREATE TRIGGER period_close_dual_control_override
BEFORE INSERT ON period_closes
WHEN (SELECT dual_control FROM books WHERE id = 1) = 1
  AND EXISTS (
    SELECT 1 FROM json_each(NEW.checks)
    WHERE json_extract(value, '$.passed') = 0
      AND (
        json_extract(value, '$.severity') = 'blocking'
        OR (json_extract(value, '$.severity') IS NULL AND COALESCE(json_extract(value, '$.review'), 0) = 0)
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.closed_by AND revoked_at IS NULL AND role = 'owner'
  )
BEGIN
  SELECT RAISE(ABORT, 'close_dual_control_owner_required');
END;

-- Account references in scenarios now include accountIds, excludeAccountIds, and code.offsetAccountId
-- across statement_rule and the new review check kinds.
DROP TRIGGER account_in_use;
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
  OR EXISTS (SELECT 1 FROM accounting_scenarios AS scenario, json_tree(scenario.checks) AS node
    WHERE node.type = 'text' AND (
      node.key IN ('accountId', 'offsetAccountId')
      OR node.path LIKE '%.allowedAccountIds'
      OR node.path LIKE '%.accountIds'
      OR node.path LIKE '%.excludeAccountIds'
    ) AND node.value = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'account_in_use');
END;

DROP TRIGGER scenario_accounts_exist;
CREATE TRIGGER scenario_accounts_exist BEFORE INSERT ON accounting_scenarios
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.checks) AS item, json_tree(item.value) AS node
  WHERE json_extract(item.value, '$.kind') IN (
      'account_activity', 'account_balance', 'statement_rule',
      'large_entries', 'new_counterpart', 'unusual_balance', 'clearing_account', 'flux'
    )
    AND node.type = 'text' AND (
      node.key IN ('accountId', 'offsetAccountId')
      OR node.path LIKE '%.allowedAccountIds'
      OR node.path LIKE '%.accountIds'
      OR node.path LIKE '%.excludeAccountIds'
    )
    AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = node.value)
)
BEGIN
  SELECT RAISE(ABORT, 'scenario_account_missing');
END;

DROP TRIGGER scenario_accounts_exist_update;
CREATE TRIGGER scenario_accounts_exist_update BEFORE UPDATE OF checks ON accounting_scenarios
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.checks) AS item, json_tree(item.value) AS node
  WHERE json_extract(item.value, '$.kind') IN (
      'account_activity', 'account_balance', 'statement_rule',
      'large_entries', 'new_counterpart', 'unusual_balance', 'clearing_account', 'flux'
    )
    AND node.type = 'text' AND (
      node.key IN ('accountId', 'offsetAccountId')
      OR node.path LIKE '%.allowedAccountIds'
      OR node.path LIKE '%.accountIds'
      OR node.path LIKE '%.excludeAccountIds'
    )
    AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = node.value)
)
BEGIN
  SELECT RAISE(ABORT, 'scenario_account_missing');
END;
