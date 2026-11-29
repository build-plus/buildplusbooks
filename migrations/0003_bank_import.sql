CREATE TABLE bank_import_rows (
	source_key TEXT PRIMARY KEY,
	account_id TEXT NOT NULL REFERENCES accounts(id),
	bank_date TEXT NOT NULL,
	description TEXT NOT NULL,
	amount TEXT NOT NULL,
	file_fingerprint TEXT NOT NULL,
	row_number INTEGER NOT NULL,
	has_bank_id INTEGER NOT NULL CHECK (has_bank_id IN (0, 1)),
	journal_entry_id TEXT NOT NULL UNIQUE REFERENCES journal_entries(id)
) STRICT;

CREATE INDEX bank_import_account_date ON bank_import_rows (account_id, bank_date);
