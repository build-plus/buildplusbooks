# Accounting scenarios

The integration test sends MCP requests to the Worker, then reads the Journal Entries and reports from a temporary D1 database. It checks the results against the expected postings before it writes this document.

All amounts are in USD. The Debit and Credit columns show the side of each amount. The sources use readable labels for synthetic record IDs.

To update this document after a change, run `npm run docs:scenarios`. The normal test checks that the document matches the Worker output.

## Issue, collect, and reverse

The Books have an owner contribution and a cash sale in December. The January Invoice, receipt, and supplier cost affect different accounts. A February reversal corrects the January cost in the next reporting period.

### Record the owner contribution

The owner contributes 100.00 in cash.

2026-12-31. Manual entry.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 100.00 |  |  |  |
| Contributed Capital |  | 100.00 |  |  |

### Record the cash sale

The customer pays 20.00 on the sale date.

2026-12-31. Manual entry.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 20.00 |  |  |  |
| Service Revenue |  | 20.00 |  |  |

### Issue the Invoice

The business bills 120.00 for services and 8.00 in tax.

2027-01-10. Invoice INV-01. Contact Warehouse Customer.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Customer Balances | 128.00 |  | Invoice INV-01 |  |
| Service Revenue |  | 120.00 | Invoice Line INV-01 line 1 |  |
| Tax Payable |  | 8.00 | Invoice INV-01 |  |

### Collect the Invoice

The CSV receipt applies 128.00 to the issued Invoice.

2027-01-20. Bank CSV receipt row 2. Contact Warehouse Customer.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 128.00 |  | Bank CSV receipt row 2 |  |
| Customer Balances |  | 128.00 | Invoice INV-01 |  |

### Record the supplier cost

The business records a 40.00 cost and a matching liability.

2027-01-31. Manual entry.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Office Expense | 40.00 |  |  | project = Office |
| Supplier Balances |  | 40.00 |  |  |

### Reverse the supplier cost

The reversal posts on February 1 and keeps the January cost in its original period.

2027-02-01. Reversal of the January 31 supplier cost.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Office Expense |  | 40.00 | Reversal of the January 31 supplier cost | project = Office |
| Supplier Balances | 40.00 |  | Reversal of the January 31 supplier cost |  |

Issued Invoice **INV-01** for **Warehouse Customer**. The line subtotal is 120.00, tax is 8.00, and the total due is 128.00.

The receipt CSV retry returns **already posted** and links to the same Journal Entry.

### Profit and loss

| From | Through | Revenue | Expenses | Net profit |
| --- | --- | --- | --- | --- |
| 2026-12-31 | 2026-12-31 | 20.00 | 0.00 | 20.00 |
| 2027-01-01 | 2027-01-31 | 120.00 | 40.00 | 80.00 |
| 2027-02-01 | 2027-02-01 | 0.00 | -40.00 | 40.00 |

### Balance Sheet

The January 19 report shows the open Invoice in Accounts Receivable. The January 20 report shows the receipt in Checking.

| As of | Checking | Accounts Receivable | Assets | Liabilities | Equity |
| --- | --- | --- | --- | --- | --- |
| 2027-01-19 | 120.00 | 128.00 | 248.00 | 8.00 | 240.00 |
| 2027-01-20 | 248.00 | 0.00 | 248.00 | 8.00 | 240.00 |
| 2027-01-31 | 248.00 | 0.00 | 248.00 | 48.00 | 200.00 |
| 2027-02-01 | 248.00 | 0.00 | 248.00 | 8.00 | 240.00 |

The January 31 Balance Sheet includes unclosed earnings in Equity. The amounts below follow each account’s normal side.

| Ledger Account | Class | Balance |
| --- | --- | --- |
| Checking | asset | 248.00 |
| Contributed Capital | equity | 100.00 |
| Customer Balances | asset | 0.00 |
| Supplier Balances | liability | 40.00 |
| Tax Payable | liability | 8.00 |
| Unclosed earnings | equity | 100.00 |

## Import bank CSVs with equal amounts

Two supplier payments have the same date, description, and amount. Their source rows are distinct, so each row posts once. A second export with the same values returns a possible duplicate for each row.

### Post CSV row 2

The business pays 2.00 for supplies.

2027-02-04. Bank CSV row 2.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 2.00 | Bank CSV row 2 | project = Office |
| Office Expense | 2.00 |  | Bank CSV row 2 | project = Office |

### Post CSV row 3

The business pays 2.00 for supplies.

2027-02-04. Bank CSV row 3.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 2.00 | Bank CSV row 3 | project = Office |
| Office Expense | 2.00 |  | Bank CSV row 3 | project = Office |

| CSV action | Row | Result |
| --- | --- | --- |
| First export | 2 | posted |
| First export | 3 | posted |
| Overlapping export | 2 | possible duplicate |
| Overlapping export | 3 | possible duplicate |
