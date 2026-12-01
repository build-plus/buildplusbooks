-- The dates of a posting. A posting date before 1900 or more than one year
-- after the current day is a mistyped year: no report of a current period
-- shows the entry, and no close reaches it. The event date has the same
-- bounds. The database has no time zone data, so "the current day" is the
-- latest day in any time zone.
--
-- recorded_at is the time of the posting. The database refuses a time that is
-- not the current time, so a writer cannot give an entry another one.
CREATE TRIGGER journal_entry_post_dates
BEFORE UPDATE OF posted ON journal_entries
WHEN OLD.posted = 0 AND NEW.posted = 1
BEGIN
  SELECT CASE WHEN NEW.posting_date < '1900-01-01' OR NEW.posting_date > date('now', '+14 hours', '+1 year')
    THEN RAISE(ABORT, 'journal_date_out_of_range') END;

  SELECT CASE WHEN NEW.event_date IS NOT NULL AND (
      NEW.event_date NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      OR date(NEW.event_date) IS NOT NEW.event_date
      OR NEW.event_date < '1900-01-01' OR NEW.event_date > date('now', '+14 hours', '+1 year')
    ) THEN RAISE(ABORT, 'journal_date_out_of_range') END;

  -- A UTC time with milliseconds, as the Worker writes it. D1 limits the length of a GLOB pattern.
  SELECT CASE WHEN strftime('%Y-%m-%dT%H:%M:%fZ', NEW.recorded_at) IS NOT NEW.recorded_at
      OR abs(julianday(NEW.recorded_at) - julianday('now')) > 10.0 / 1440
    THEN RAISE(ABORT, 'journal_recorded_at_invalid') END;
END;
