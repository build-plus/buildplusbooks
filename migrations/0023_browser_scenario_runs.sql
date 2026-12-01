-- A check of a scenario from the Scenarios page of the browser is a recorded
-- run, like a run of a scenario tool, a close, or an import. It runs as the
-- grant of the person who signed in, so the page shows the latest result
-- after a reload. SQLite cannot change the check of a column, so this
-- migration copies each run unchanged into a table whose `started_by` also
-- takes `browser`, and adds the index and the triggers of 0015 again.
-- See src/scenarios.ts and src/scenario-page.ts.
--
-- D1 checks foreign keys at the end of the migration, after the rename.
PRAGMA defer_foreign_keys = on;

CREATE TABLE accounting_scenario_runs_next (
  -- Runs are permanent, so a higher id is a later run.
  id INTEGER PRIMARY KEY CHECK (id > 0),
  scenario_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  ran_at TEXT NOT NULL,
  -- The grant of the request that ran the scenario.
  ran_by TEXT NOT NULL REFERENCES access_grants(id),
  -- What started the run: a scenario tool, a close, a statement import, or a person in the browser.
  started_by TEXT NOT NULL CHECK (started_by IN ('mcp', 'close', 'import', 'browser')),
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  -- The result of each check, in the order of the checks of the revision.
  results TEXT NOT NULL CHECK (json_valid(results) AND json_type(results) = 'array'),
  FOREIGN KEY (scenario_id, revision) REFERENCES accounting_scenario_revisions(scenario_id, revision)
) STRICT;

INSERT INTO accounting_scenario_runs_next (id, scenario_id, revision, ran_at, ran_by, started_by, passed, results)
SELECT id, scenario_id, revision, ran_at, ran_by, started_by, passed, results FROM accounting_scenario_runs ORDER BY id;

-- The drop removes the triggers of the old table with it, and fires none.
DROP TABLE accounting_scenario_runs;
ALTER TABLE accounting_scenario_runs_next RENAME TO accounting_scenario_runs;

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
