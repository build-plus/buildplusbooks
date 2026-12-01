-- Dual control: a setting of the Books for work that one grant should not do
-- alone. It is off by default, since many Books have one person and one
-- agent. With it on:
-- - a close checks that each manual entry of the period has a review by a
--   grant that did not post it,
-- - a reconciliation completes by a grant that posted no line of the account
--   in its period, and
-- - a close over a failed check needs an owner.
-- See docs/decisions/access-and-attribution.md and src/close.ts.
ALTER TABLE books ADD COLUMN dual_control INTEGER NOT NULL DEFAULT 0 CHECK (dual_control IN (0, 1));

-- The review of a posted entry by a second grant. A review is permanent: it
-- has no update and no delete, and an entry has one.
CREATE TABLE journal_entry_reviews (
  entry_id TEXT PRIMARY KEY NOT NULL REFERENCES journal_entries(id),
  reviewed_at TEXT NOT NULL,
  reviewed_by TEXT NOT NULL REFERENCES access_grants(id),
  note TEXT
) STRICT;

CREATE TRIGGER journal_entry_review_insert
BEFORE INSERT ON journal_entry_reviews
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM journal_entry_reviews WHERE entry_id = NEW.entry_id)
    THEN RAISE(ABORT, 'journal_review_fixed') END;
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND posted = 1)
    THEN RAISE(ABORT, 'journal_review_not_posted') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM access_grants
    WHERE id = NEW.reviewed_by AND revoked_at IS NULL AND role IN ('owner', 'accountant')
  ) THEN RAISE(ABORT, 'journal_review_actor_invalid') END;
  -- The grant that posted an entry does not review it.
  SELECT CASE WHEN NEW.reviewed_by IS (SELECT posted_by FROM journal_entries WHERE id = NEW.entry_id)
    THEN RAISE(ABORT, 'journal_review_by_poster') END;
END;

CREATE TRIGGER journal_entry_review_keep_update
BEFORE UPDATE ON journal_entry_reviews
BEGIN
  SELECT RAISE(ABORT, 'journal_review_fixed');
END;

CREATE TRIGGER journal_entry_review_keep_delete
BEFORE DELETE ON journal_entry_reviews
BEGIN
  SELECT RAISE(ABORT, 'journal_review_fixed');
END;
