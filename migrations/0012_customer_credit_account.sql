-- The customer credit account of the Books holds the credit of each customer
-- on lines that name the Contact. The Worker reads the credit of a customer
-- from the current account, so a change of the account would leave the
-- credits in the old one, where no tool applies them. The account changes
-- only when no customer holds a credit in it.
CREATE TRIGGER books_customer_credit_account_in_use
BEFORE UPDATE OF customer_credit_account_id ON books
WHEN NEW.customer_credit_account_id IS NOT OLD.customer_credit_account_id
  AND OLD.customer_credit_account_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
    WHERE entry.posted = 1 AND line.account_id = OLD.customer_credit_account_id AND line.source_type = 'customer_credit'
    GROUP BY line.source_id HAVING SUM(line.amount) != 0
  )
BEGIN
  SELECT RAISE(ABORT, 'customer_credit_account_in_use');
END;
