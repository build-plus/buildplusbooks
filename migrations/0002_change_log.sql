-- The change log of the records that a posting does not cover: Contacts,
-- draft Invoices and Bills and their issue, approval, and void, the Books
-- settings and chart, and the accounting scenarios. Each row names the grant
-- that made the change, the time, and the old and new values of what changed.
-- The Worker writes the row in the same batch as the change, so neither lands
-- without the other. A row is permanent: it has no update and no delete.
--
-- `before` and `after` hold only the fields that changed. A new record has no
-- `before`. An encrypted field, such as the tax ID of a Contact, shows only
-- that it is set: the log never holds its value.
CREATE TABLE change_log (
  -- Change records are permanent, so a higher id is a later change.
  id INTEGER PRIMARY KEY CHECK (id > 0),
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL REFERENCES access_grants(id),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('contact', 'invoice', 'bill', 'books', 'accounting_scenario')),
  entity_id TEXT NOT NULL CHECK (length(entity_id) > 0),
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete', 'configure')),
  before TEXT CHECK (json_valid(before)),
  after TEXT CHECK (json_valid(after)),
  -- Each change but a delete has new values. A configure_books call that
  -- read stale settings binds no `after`, so this check stops its batch.
  CONSTRAINT change_has_after CHECK ((action = 'delete') = (after IS NULL)),
  CHECK ((action = 'create') = (before IS NULL))
) STRICT;

CREATE INDEX change_log_entity ON change_log(entity_type, entity_id, id);
CREATE INDEX change_log_grant ON change_log(changed_by, id);

CREATE TRIGGER change_log_insert
BEFORE INSERT ON change_log
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM change_log WHERE id = NEW.id)
    THEN RAISE(ABORT, 'change_log_fixed') END;

  -- Only a grant with access and a role that makes this change can make it:
  -- a bookkeeper for Contacts, Invoices, and Bills, and an accountant for the
  -- Books settings and the scenarios.
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.changed_by AND revoked_at IS NULL AND (
      role IN ('owner', 'accountant')
      OR (role = 'bookkeeper' AND NEW.entity_type IN ('contact', 'invoice', 'bill'))
    )
  ) THEN RAISE(ABORT, 'change_actor_invalid') END;
END;

CREATE TRIGGER change_log_keep_update
BEFORE UPDATE ON change_log
BEGIN
  SELECT RAISE(ABORT, 'change_log_fixed');
END;

CREATE TRIGGER change_log_keep_delete
BEFORE DELETE ON change_log
BEGIN
  SELECT RAISE(ABORT, 'change_log_fixed');
END;

-- A scenario row names the grant of its latest save. These triggers log each
-- save, so the earlier checks of a scenario stay readable.
CREATE TRIGGER accounting_scenario_log_insert
AFTER INSERT ON accounting_scenarios
BEGIN
  INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after)
  VALUES (NEW.updated_at, NEW.updated_by, 'accounting_scenario', NEW.id, 'create', NULL,
    json_object('title', NEW.title, 'checks', json(NEW.checks), 'revision', NEW.revision));
END;

CREATE TRIGGER accounting_scenario_log_update
AFTER UPDATE ON accounting_scenarios
BEGIN
  INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after)
  VALUES (NEW.updated_at, NEW.updated_by, 'accounting_scenario', NEW.id, 'update',
    json_remove(json_object('title', OLD.title, 'checks', json(OLD.checks), 'revision', OLD.revision),
      CASE WHEN OLD.title IS NEW.title THEN '$.title' ELSE '$.unchanged' END,
      CASE WHEN OLD.checks IS NEW.checks THEN '$.checks' ELSE '$.unchanged' END),
    json_remove(json_object('title', NEW.title, 'checks', json(NEW.checks), 'revision', NEW.revision),
      CASE WHEN OLD.title IS NEW.title THEN '$.title' ELSE '$.unchanged' END,
      CASE WHEN OLD.checks IS NEW.checks THEN '$.checks' ELSE '$.unchanged' END));
END;
