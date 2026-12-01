-- Seals of the Journal. A seal holds a SHA-256 hash of a run of posted
-- entries, in the order of their entry numbers, chained to the seal before
-- it. The triggers of the Journal stop a change through the Worker. A seal
-- shows a change that went around them: verify_journal computes each seal
-- again from the entries, and a changed, missing, or added entry gives
-- another hash. A copy of the latest hash outside the database, such as the
-- manifest of a year-end package, also shows a change of the seals
-- themselves. See src/seal.ts and docs/decisions/access-and-attribution.md.
CREATE TABLE journal_seals (
  -- Seals are permanent, so a higher id is a later seal.
  id INTEGER PRIMARY KEY CHECK (id > 0),
  -- The entry numbers of the run, inclusive.
  from_sequence INTEGER NOT NULL CHECK (from_sequence > 0),
  through_sequence INTEGER NOT NULL CHECK (through_sequence >= from_sequence),
  -- The hash of the seal before this one. NULL for the first seal.
  previous_hash TEXT,
  hash TEXT NOT NULL CHECK (length(hash) = 64),
  sealed_at TEXT NOT NULL,
  sealed_by TEXT NOT NULL REFERENCES access_grants(id),
  note TEXT
) STRICT;

CREATE UNIQUE INDEX journal_seal_through ON journal_seals(through_sequence);

CREATE TRIGGER journal_seal_insert
BEFORE INSERT ON journal_seals
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM journal_seals WHERE id = NEW.id)
    THEN RAISE(ABORT, 'journal_seal_fixed') END;
  -- A seal starts after the seal before it and carries its hash.
  SELECT CASE WHEN NEW.from_sequence IS NOT (SELECT COALESCE(MAX(through_sequence), 0) + 1 FROM journal_seals)
      OR NEW.previous_hash IS NOT (SELECT hash FROM journal_seals ORDER BY through_sequence DESC LIMIT 1)
    THEN RAISE(ABORT, 'journal_seal_not_latest') END;
  SELECT CASE WHEN NEW.through_sequence > (SELECT COALESCE(MAX(sequence), 0) FROM journal_entries WHERE posted = 1)
    THEN RAISE(ABORT, 'journal_seal_not_posted') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.sealed_by AND revoked_at IS NULL AND role IN ('owner', 'accountant', 'bookkeeper')
  ) THEN RAISE(ABORT, 'journal_seal_actor_invalid') END;
END;

CREATE TRIGGER journal_seal_keep_update
BEFORE UPDATE ON journal_seals
BEGIN
  SELECT RAISE(ABORT, 'journal_seal_fixed');
END;

CREATE TRIGGER journal_seal_keep_delete
BEFORE DELETE ON journal_seals
BEGIN
  SELECT RAISE(ABORT, 'journal_seal_fixed');
END;
