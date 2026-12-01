-- Scenarios as the rulebook of the agent. A custom scenario states a rule in
-- plain language, says who confirmed it, and checks it against the Journal.
-- This migration adds the words of the rule to a scenario, keeps each revision
-- and each recorded run in tables with no update and no delete, and makes the
-- `reclass` source of a corrective entry part of the Ledger.
-- See docs/plans/scenario-guardrails.md and src/scenarios.ts.

-- The rule of a scenario. Each column is optional, so a scenario saved before
-- this migration stays valid.
ALTER TABLE accounting_scenarios ADD COLUMN rule TEXT;
ALTER TABLE accounting_scenarios ADD COLUMN rationale TEXT;
-- The person who approved the rule and the date. updated_by is the grant that saved the revision.
ALTER TABLE accounting_scenarios ADD COLUMN confirmed_by TEXT;
ALTER TABLE accounting_scenarios ADD COLUMN confirmed_on TEXT;
ALTER TABLE accounting_scenarios ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(tags) AND json_type(tags) = 'array');

-- Each revision of a scenario with its full definition. accounting_scenarios
-- keeps only the latest one.
CREATE TABLE accounting_scenario_revisions (
  scenario_id TEXT NOT NULL REFERENCES accounting_scenarios(id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  definition TEXT NOT NULL CHECK (json_valid(definition) AND json_type(definition) = 'object'),
  saved_at TEXT NOT NULL,
  saved_by TEXT NOT NULL REFERENCES access_grants(id),
  PRIMARY KEY (scenario_id, revision)
) STRICT;

-- The scenarios saved before this migration: their current revision. The
-- change log holds what their earlier revisions changed.
INSERT INTO accounting_scenario_revisions (scenario_id, revision, definition, saved_at, saved_by)
SELECT id, revision, json_object('title', title, 'rule', rule, 'rationale', rationale, 'confirmedBy', confirmed_by,
  'confirmedOn', confirmed_on, 'tags', json(tags), 'checks', json(checks)), updated_at, updated_by
FROM accounting_scenarios ORDER BY id;

CREATE TRIGGER accounting_scenario_revision_insert
BEFORE INSERT ON accounting_scenario_revisions
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM accounting_scenario_revisions WHERE scenario_id = NEW.scenario_id AND revision = NEW.revision
  ) THEN RAISE(ABORT, 'scenario_revision_fixed') END;
  -- A revision row is the scenario as it was just saved.
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM accounting_scenarios
    WHERE id = NEW.scenario_id AND revision = NEW.revision AND updated_at = NEW.saved_at AND updated_by = NEW.saved_by
      AND json_object('title', title, 'rule', rule, 'rationale', rationale, 'confirmedBy', confirmed_by,
        'confirmedOn', confirmed_on, 'tags', json(tags), 'checks', json(checks)) = NEW.definition
  ) THEN RAISE(ABORT, 'scenario_revision_invalid') END;
END;

CREATE TRIGGER accounting_scenario_revision_keep_update
BEFORE UPDATE ON accounting_scenario_revisions
BEGIN
  SELECT RAISE(ABORT, 'scenario_revision_fixed');
END;

CREATE TRIGGER accounting_scenario_revision_keep_delete
BEFORE DELETE ON accounting_scenario_revisions
BEGIN
  SELECT RAISE(ABORT, 'scenario_revision_fixed');
END;

-- The save of a scenario writes its revision row in the same transaction.
CREATE TRIGGER accounting_scenario_revision_on_insert
AFTER INSERT ON accounting_scenarios
BEGIN
  INSERT INTO accounting_scenario_revisions (scenario_id, revision, definition, saved_at, saved_by)
  VALUES (NEW.id, NEW.revision, json_object('title', NEW.title, 'rule', NEW.rule, 'rationale', NEW.rationale,
    'confirmedBy', NEW.confirmed_by, 'confirmedOn', NEW.confirmed_on, 'tags', json(NEW.tags), 'checks', json(NEW.checks)),
    NEW.updated_at, NEW.updated_by);
END;

-- Each save is the next revision, so no save changes a revision that has a row.
CREATE TRIGGER accounting_scenario_revision_on_update
AFTER UPDATE ON accounting_scenarios
BEGIN
  SELECT CASE WHEN NEW.id IS NOT OLD.id OR NEW.revision IS NOT OLD.revision + 1
    THEN RAISE(ABORT, 'scenario_revision_invalid') END;
  INSERT INTO accounting_scenario_revisions (scenario_id, revision, definition, saved_at, saved_by)
  VALUES (NEW.id, NEW.revision, json_object('title', NEW.title, 'rule', NEW.rule, 'rationale', NEW.rationale,
    'confirmedBy', NEW.confirmed_by, 'confirmedOn', NEW.confirmed_on, 'tags', json(NEW.tags), 'checks', json(NEW.checks)),
    NEW.updated_at, NEW.updated_by);
END;

-- A scenario with revisions stays, and a replace cannot stand in for a save.
CREATE TRIGGER accounting_scenario_keep_delete
BEFORE DELETE ON accounting_scenarios
BEGIN
  SELECT RAISE(ABORT, 'scenario_revision_fixed');
END;

CREATE TRIGGER accounting_scenario_keep_replace
BEFORE INSERT ON accounting_scenarios
WHEN EXISTS (SELECT 1 FROM accounting_scenarios WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'scenario_revision_fixed');
END;

-- The change log of a scenario also holds the words of its rule.
DROP TRIGGER accounting_scenario_log_insert;
DROP TRIGGER accounting_scenario_log_update;

CREATE TRIGGER accounting_scenario_log_insert
AFTER INSERT ON accounting_scenarios
BEGIN
  INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after)
  VALUES (NEW.updated_at, NEW.updated_by, 'accounting_scenario', NEW.id, 'create', NULL,
    json_object('title', NEW.title, 'rule', NEW.rule, 'rationale', NEW.rationale, 'confirmedBy', NEW.confirmed_by,
      'confirmedOn', NEW.confirmed_on, 'tags', json(NEW.tags), 'checks', json(NEW.checks), 'revision', NEW.revision));
END;

CREATE TRIGGER accounting_scenario_log_update
AFTER UPDATE ON accounting_scenarios
BEGIN
  INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after)
  VALUES (NEW.updated_at, NEW.updated_by, 'accounting_scenario', NEW.id, 'update',
    json_remove(json_object('title', OLD.title, 'rule', OLD.rule, 'rationale', OLD.rationale, 'confirmedBy', OLD.confirmed_by,
        'confirmedOn', OLD.confirmed_on, 'tags', json(OLD.tags), 'checks', json(OLD.checks), 'revision', OLD.revision),
      CASE WHEN OLD.title IS NEW.title THEN '$.title' ELSE '$.unchanged' END,
      CASE WHEN OLD.rule IS NEW.rule THEN '$.rule' ELSE '$.unchanged' END,
      CASE WHEN OLD.rationale IS NEW.rationale THEN '$.rationale' ELSE '$.unchanged' END,
      CASE WHEN OLD.confirmed_by IS NEW.confirmed_by THEN '$.confirmedBy' ELSE '$.unchanged' END,
      CASE WHEN OLD.confirmed_on IS NEW.confirmed_on THEN '$.confirmedOn' ELSE '$.unchanged' END,
      CASE WHEN OLD.tags IS NEW.tags THEN '$.tags' ELSE '$.unchanged' END,
      CASE WHEN OLD.checks IS NEW.checks THEN '$.checks' ELSE '$.unchanged' END),
    json_remove(json_object('title', NEW.title, 'rule', NEW.rule, 'rationale', NEW.rationale, 'confirmedBy', NEW.confirmed_by,
        'confirmedOn', NEW.confirmed_on, 'tags', json(NEW.tags), 'checks', json(NEW.checks), 'revision', NEW.revision),
      CASE WHEN OLD.title IS NEW.title THEN '$.title' ELSE '$.unchanged' END,
      CASE WHEN OLD.rule IS NEW.rule THEN '$.rule' ELSE '$.unchanged' END,
      CASE WHEN OLD.rationale IS NEW.rationale THEN '$.rationale' ELSE '$.unchanged' END,
      CASE WHEN OLD.confirmed_by IS NEW.confirmed_by THEN '$.confirmedBy' ELSE '$.unchanged' END,
      CASE WHEN OLD.confirmed_on IS NEW.confirmed_on THEN '$.confirmedOn' ELSE '$.unchanged' END,
      CASE WHEN OLD.tags IS NEW.tags THEN '$.tags' ELSE '$.unchanged' END,
      CASE WHEN OLD.checks IS NEW.checks THEN '$.checks' ELSE '$.unchanged' END));
END;

-- A recorded run of one revision of a scenario: who ran it, what started it,
-- and the result of each check. A run in the browser records nothing.
CREATE TABLE accounting_scenario_runs (
  -- Runs are permanent, so a higher id is a later run.
  id INTEGER PRIMARY KEY CHECK (id > 0),
  scenario_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  ran_at TEXT NOT NULL,
  -- The grant of the request that ran the scenario.
  ran_by TEXT NOT NULL REFERENCES access_grants(id),
  -- What started the run: a scenario tool, a close, or a statement import.
  started_by TEXT NOT NULL CHECK (started_by IN ('mcp', 'close', 'import')),
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  -- The result of each check, in the order of the checks of the revision.
  results TEXT NOT NULL CHECK (json_valid(results) AND json_type(results) = 'array'),
  FOREIGN KEY (scenario_id, revision) REFERENCES accounting_scenario_revisions(scenario_id, revision)
) STRICT;

CREATE INDEX accounting_scenario_run_order ON accounting_scenario_runs(scenario_id, id);

CREATE TRIGGER accounting_scenario_run_insert
BEFORE INSERT ON accounting_scenario_runs
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM accounting_scenario_runs WHERE id = NEW.id)
    THEN RAISE(ABORT, 'scenario_run_fixed') END;
  -- Each role reads the Books, so each grant with access can record a run.
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM access_grants WHERE id = NEW.ran_by AND revoked_at IS NULL)
    THEN RAISE(ABORT, 'scenario_run_actor_invalid') END;
END;

CREATE TRIGGER accounting_scenario_run_keep_update
BEFORE UPDATE ON accounting_scenario_runs
BEGIN
  SELECT RAISE(ABORT, 'scenario_run_fixed');
END;

CREATE TRIGGER accounting_scenario_run_keep_delete
BEFORE DELETE ON accounting_scenario_runs
BEGIN
  SELECT RAISE(ABORT, 'scenario_run_fixed');
END;

-- A corrective entry moves an amount of a posted entry to another account and
-- leaves that entry in place. It names the entry with the source `reclass`.
-- The source of a new entry, or of one of its lines, names a posted entry
-- that is not dated after it. Entries posted before this migration keep
-- their sources, and a reversal, which carries the sources of its original,
-- always posts.
CREATE INDEX journal_entry_source ON journal_entries(source_type, source_id) WHERE source_type IS NOT NULL;

CREATE TRIGGER journal_entry_post_reclass
BEFORE UPDATE OF posted ON journal_entries
WHEN OLD.posted = 0 AND NEW.posted = 1 AND NEW.reverses_entry_id IS NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM (
      SELECT NEW.source_id AS id WHERE NEW.source_type = 'reclass'
      UNION
      SELECT source_id FROM journal_lines WHERE entry_id = NEW.id AND source_type = 'reclass'
    ) AS named
    LEFT JOIN journal_entries AS target ON target.id = named.id AND target.posted = 1
    WHERE target.id IS NULL OR target.posting_date > NEW.posting_date
  ) THEN RAISE(ABORT, 'reclass_target_invalid') END;
END;
