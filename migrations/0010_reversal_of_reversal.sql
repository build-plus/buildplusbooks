-- A reversal has no reversal. After the reversal of a reversal, the first
-- entry counts again in each report, but it still has a reversal: no
-- statement row can link it, and each read shows it as reversed. To bring
-- back a reversed entry, post it again.
CREATE TRIGGER journal_entry_post_reversal_target
BEFORE UPDATE OF posted ON journal_entries
WHEN OLD.posted = 0 AND NEW.posted = 1 AND NEW.reverses_entry_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.reverses_entry_id AND reverses_entry_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'reversal_of_reversal');
END;
