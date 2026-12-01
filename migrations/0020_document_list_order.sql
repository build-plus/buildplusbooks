-- list_invoices and list_bills page in a total order: the latest date first,
-- then the number and the ID. A Bill number is unique only for its supplier,
-- so the ID breaks a tie. See listInvoices in src/documents.ts and listBills
-- in src/bills.ts.
CREATE INDEX invoices_by_issue_date ON invoices (issue_date DESC, number, id);
CREATE INDEX bills_by_bill_date ON bills (bill_date DESC, number, id);
