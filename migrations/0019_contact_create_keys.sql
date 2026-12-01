-- A save_contact that creates a Contact can carry an idempotency key, so a
-- retry of the same create returns the first Contact and adds no second one.
-- create_hash is a keyed hash of the input of that create: a retry with the
-- same key and other details is refused. The key of an update stays NULL.
-- See saveContact in src/documents.ts.
ALTER TABLE contacts ADD COLUMN create_key TEXT CHECK (create_key IS NULL OR length(create_key) > 0);
ALTER TABLE contacts ADD COLUMN create_hash TEXT CHECK ((create_key IS NULL) = (create_hash IS NULL));

CREATE UNIQUE INDEX contacts_by_create_key ON contacts (create_key) WHERE create_key IS NOT NULL;

-- The key of a create stays with its Contact.
CREATE TRIGGER contact_create_key_fixed BEFORE UPDATE OF create_key, create_hash ON contacts
WHEN NEW.create_key IS NOT OLD.create_key OR NEW.create_hash IS NOT OLD.create_hash
BEGIN
    SELECT RAISE(ABORT, 'contact_create_key_fixed');
END;
