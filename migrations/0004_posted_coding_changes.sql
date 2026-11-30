-- Coding is the one part of a posted Journal Entry that can change. The
-- accounts, amounts, dates, and sources of a posted entry stay fixed. Each
-- change to posted coding is a row in journal_coding_changes, which records
-- the old value, the new value, and the grant that made the change. The
-- database applies the row to journal_line_coding and refuses a direct
-- write to posted coding that has no such row.
--
-- books.posted_coding decides when the change is allowed: 'open_periods'
-- (the default) for entries after the closed-through date, 'any_period' for
-- entries in closed periods too, and 'fixed' for no change at all.
--
-- The line of an issued Invoice or an approved Bill keeps a copy of the
-- coding of its Journal Line. A change record updates that copy, and the
-- line takes no other change.
ALTER TABLE books ADD COLUMN posted_coding TEXT NOT NULL DEFAULT 'open_periods'
  CHECK (posted_coding IN ('fixed', 'open_periods', 'any_period'));

DROP TRIGGER journal_coding_keep_insert;
DROP TRIGGER journal_coding_keep_update;
DROP TRIGGER journal_coding_keep_delete;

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

-- The line of an issued Invoice or an approved Bill is fixed, except that
-- its coding takes the coding of the Journal Line that posts it.
DROP TRIGGER issued_invoice_line_update;
DROP TRIGGER approved_bill_line_update;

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
