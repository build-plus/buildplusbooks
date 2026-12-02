# Accounting scenarios

The integration test sends MCP requests to the Worker, then reads the Journal Entries and reports from a temporary D1 database. It checks the results against the expected postings before it writes this document.

All amounts are in USD. The Debit and Credit columns show the side of each amount. The sources use readable labels for synthetic record IDs.

To update this document after a change, run `npm run docs:scenarios`. The normal test checks that the document matches the Worker output.

## Issue, collect, and reverse

The Books have an owner contribution and a cash sale in December. The January Invoice, receipt, and supplier cost affect different accounts. A February reversal corrects the January cost in the next reporting period.

### Record the owner contribution

The owner contributes 100.00 in cash.

Entry 1. 2025-12-31. Manual entry. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 100.00 |  |  |  |
| Contributed Capital |  | 100.00 |  |  |

### Record the cash sale

The customer pays 20.00 on the sale date.

Entry 2. 2025-12-31. Manual entry. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 20.00 |  |  |  |
| Service Revenue |  | 20.00 |  |  |

### Issue the Invoice

The business bills 120.00 for services and 8.00 in tax.

Entry 3. 2026-01-10. Invoice INV-01. Contact New Customer Name. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Customer Balances | 128.00 |  | Invoice INV-01 |  |
| Service Revenue |  | 120.00 | Invoice Line INV-01 line 1 |  |
| Tax Payable |  | 8.00 | Invoice INV-01 |  |

### Collect the Invoice

The CSV receipt applies 128.00 to the issued Invoice.

Entry 4. 2026-01-20. Bank CSV receipt row 2. Contact New Customer Name. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 128.00 |  | Bank CSV receipt row 2 |  |
| Customer Balances |  | 128.00 | Invoice INV-01 |  |

### Record the supplier cost

The business records a 40.00 cost and a matching liability.

Entry 5. 2026-01-31. Manual entry. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Office Expense | 40.00 |  |  | project = Office |
| Supplier Balances |  | 40.00 |  |  |

### Reverse the supplier cost

The reversal posts on February 1 and keeps the January cost in its original period.

Entry 6. 2026-02-01. Reversal of the January 31 supplier cost. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Office Expense |  | 40.00 | Reversal of the January 31 supplier cost | project = Office |
| Supplier Balances | 40.00 |  | Reversal of the January 31 supplier cost |  |

Issued Invoice **INV-01** for **Warehouse Customer**. The line subtotal is 120.00, tax is 8.00, and the total due is 128.00.

The receipt CSV retry returns **already posted** and links to the same Journal Entry.

### Profit and loss

| From | Through | Revenue | Expenses | Net profit |
| --- | --- | --- | --- | --- |
| 2025-12-31 | 2025-12-31 | 20.00 | 0.00 | 20.00 |
| 2026-01-01 | 2026-01-31 | 120.00 | 40.00 | 80.00 |
| 2026-02-01 | 2026-02-01 | 0.00 | -40.00 | 40.00 |

### Balance Sheet

The January 19 report shows the open Invoice in Customer Balances. The January 20 report shows the receipt in Checking.

| As of | Checking | Customer Balances | Assets | Liabilities | Equity |
| --- | --- | --- | --- | --- | --- |
| 2026-01-19 | 120.00 | 128.00 | 248.00 | 8.00 | 240.00 |
| 2026-01-20 | 248.00 | 0.00 | 248.00 | 8.00 | 240.00 |
| 2026-01-31 | 248.00 | 0.00 | 248.00 | 48.00 | 200.00 |
| 2026-02-01 | 248.00 | 0.00 | 248.00 | 8.00 | 240.00 |

The January 31 Balance Sheet includes unclosed earnings in Equity. The amounts below follow each account’s normal side.

| Ledger Account | Class | Balance |
| --- | --- | --- |
| Bills Payable | liability | 0.00 |
| Checking | asset | 248.00 |
| Contributed Capital | equity | 100.00 |
| Customer Balances | asset | 0.00 |
| Customer Credits | liability | 0.00 |
| Supplier Balances | liability | 40.00 |
| Tax Payable | liability | 8.00 |
| Unclosed earnings | equity | 100.00 |

## Import bank CSVs with equal amounts

Two supplier payments have the same date, description, and amount. Their occurrence numbers keep the rows distinct. Reordering the columns in a second export still returns already posted for both rows.

### Post CSV row 2

The business pays 2.00 for supplies.

Entry 7. 2026-02-04. Bank CSV row 2. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 2.00 | Bank CSV row 2 | project = Office |
| Office Expense | 2.00 |  | Bank CSV row 2 | project = Office |

### Post CSV row 3

The business pays 2.00 for supplies.

Entry 8. 2026-02-04. Bank CSV row 3. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 2.00 | Bank CSV row 3 | project = Office |
| Office Expense | 2.00 |  | Bank CSV row 3 | project = Office |

| CSV action | Row | Result |
| --- | --- | --- |
| First export | 2 | posted |
| First export | 3 | posted |
| Overlapping export | 2 | already posted |
| Overlapping export | 3 | already posted |

## Close a period

A close locks the Journal through its period end. The Worker runs these checks before a close: the Journal balances, no draft Invoice has a date in the period, no draft Bill has a date in the period, the receivable lines with no Invoice net to zero, the payable lines with no Bill net to zero, each account marked to reconcile has a current reconciliation through the period end, each blocking custom scenario check passes, the stored files of the records of the period are in the bucket as they were stored (an info check, which does not stop a close). The close record keeps the result of each check and the totals at the period end. The reports above come from before the first close.

December closes first. A draft Invoice dated January 25 holds the January close. January closes after the draft moves to February. Then the closed period refuses each action below.

| Action | Response of the Worker |
| --- | --- |
| Close a period that has not ended | The period that ends on 2999-12-31 has not ended. Close it after that date in America/New_York. |
| Close January with a draft Invoice dated January 25 | The period cannot close. These checks failed: draft_invoices. Read them with get_close_status. Resolve them or close with acceptFailedChecks. |
| Post an entry dated January 28 | The Books are closed through 2026-01-31. Use a later posting date. Keep the original date as the event date. |
| Reverse the cash sale on January 15 | The Books are closed through 2026-01-31. Use a later posting date. Keep the original date as the event date. |
| Close December again | The Books are already closed through 2026-01-31. |
| Reopen December while January is closed | Only the latest closed period can reopen. The Books are closed through 2026-01-31. |
| Issue an Invoice dated January 30 | The Books are closed through 2026-01-31. Use a later posting date. Keep the original date as the event date. |
| Post a bank CSV row dated January 30 | The Books are closed through 2026-01-31. Use a later posting date. Keep the original date as the event date. |

### Post a late bill in the open period

A January utilities bill of 15.00 arrives after the close. It posts on February 5 with January 28 as its event date.

Entry 9. 2026-02-05. Manual entry. Event date 2026-01-28. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Office Expense | 15.00 |  |  | project = Office |
| Supplier Balances |  | 15.00 |  |  |

### Post a late bank row in the open period

A bank export shows a 3.00 courier payment dated January 30. The row posts on February 6 with the bank date as its event date.

Entry 10. 2026-02-06. Bank CSV courier row 2. Event date 2026-01-30. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 3.00 | Bank CSV courier row 2 | project = Office |
| Office Expense | 3.00 |  | Bank CSV courier row 2 | project = Office |

The January 31 Balance Sheet is the same before and after the two late events.

### Record a fee after the reopen

The owner reopens January to record a 5.00 bank fee dated January 31.

Entry 11. 2026-01-31. Manual entry. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Office Expense | 5.00 |  |  | project = Office |
| Checking |  | 5.00 |  |  |

The first January record stays with the reason of its reopen. The second January close records the lower profit and the lower cash balance.

| Period end | Note | Period start | Entries | Net profit | Assets | Liabilities | Equity | Checks | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2025-12-31 | Year end | First entry | 2 | 20.00 | 120.00 | 0.00 | 120.00 | All passed | In effect |
| 2026-01-31 | January close | 2026-01-01 | 3 | 80.00 | 248.00 | 48.00 | 200.00 | All passed | Reopened: Record a missed January bank fee |
| 2026-01-31 | January close after the bank fee | 2026-01-01 | 4 | 75.00 | 243.00 | 48.00 | 195.00 | All passed | In effect |

The Books are closed through 2026-01-31. The open period starts on 2026-02-01.

## Accrue payroll across a period close

The Workshop crew earns 600.00 in May and 400.00 in June. The company pays 1,000.00 in June. This example includes wages only. The payroll register gives the cost of the work in each period.

### Accrue the May work

Post 600.00 to Field Payroll for the Workshop and credit Accrued Payroll. Checking has no payroll payment in May.

Entry 2. 2026-05-31. Manual entry. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Field Payroll | 600.00 |  |  | project = Workshop |
| Accrued Payroll |  | 600.00 |  |  |

The May close records an expense and a liability of 600.00. The Worker refuses a payment entry dated on the May cutoff after the close.

### Clear the liability on payday

Debit Accrued Payroll for the May amount and Field Payroll for the June work. Credit Checking for the full payment.

Entry 3. 2026-06-05. Manual entry. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Accrued Payroll | 600.00 |  |  |  |
| Field Payroll | 400.00 |  |  | project = Workshop |
| Checking |  | 1000.00 |  |  |

The bank CSV returns **matched** for the payment. It links the statement row to the Journal Entry already posted. The May reports stay the same.

| Period start | Through | Payroll expense for the period | Accrued Payroll at cutoff | Checking at cutoff |
| --- | --- | --- | --- | --- |
| 2026-05-01 | 2026-05-31 | 600.00 | 600.00 | 2000.00 |
| 2026-06-01 | 2026-06-05 | 400.00 | 0.00 | 1000.00 |

A manual accrual such as this counts as posted on both report bases today. See [Cash-basis reports](./decisions/cash-basis-reports.md#the-rules).

## Void an Invoice

An issued Invoice is fixed. A void reverses its issue entry and keeps the Invoice with the status void. The balance due of the void Invoice is 0.00.

### Issue the second Invoice

The business bills 1.00 for a late service.

Entry 12. 2026-02-07. Invoice INV-03. Contact New Customer Name. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Customer Balances | 1.00 |  | Invoice INV-03 |  |
| Service Revenue |  | 1.00 | Invoice Line INV-03 line 1 |  |

### Void the second Invoice

The Invoice was a mistake. The void posts the opposite entry on February 8 and sets the status to void.

Entry 13. 2026-02-08. Reversal of the issue of INV-03. Contact New Customer Name. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Customer Balances |  | 1.00 | Invoice INV-03 |  |
| Service Revenue | 1.00 |  | Invoice Line INV-03 line 1 |  |

| Action | Response of the Worker |
| --- | --- |
| Reverse the issue entry with reverse_journal_entry | This entry belongs to Invoice INV-03. Use void_invoice to reverse the posting of the document. A void document stays void. |
| Void the paid Invoice INV-01 | This Invoice has receipts or other postings. Reverse them before the void |
| Void the draft Invoice INV-02 | A draft Invoice has no posting to void |
| Void INV-03 on a date before its issue | A reversal posts on or after the date of the original Journal Entry. |
| Reverse the void entry of INV-03 | This entry belongs to Invoice INV-03. Use void_invoice to reverse the posting of the document. A void document stays void. |
| Save a change to the void Invoice | Issued and void Invoices are fixed. Use void_invoice to reverse an issued Invoice |
| Match a bank receipt to the void Invoice | Only an issued Invoice takes a bank receipt |

## Give access by role

The owner token of the deployment grants access to a person or an agent. Each grant has one role and its own token. A viewer reads. A bookkeeper also posts entries and works with Contacts, Invoices, Bills, and bank files. An accountant also changes the settings, closes and reopens periods, and writes off Invoices. An owner also grants and revokes access.

| Name | Kind | Role | Granted by | Status |
| --- | --- | --- | --- | --- |
| Owner token of the deployment | person | owner | Worker secret | Has access |
| Ana Reyes | person | accountant | Owner token of the deployment | Has access |
| Bookkeeping agent of Ana Reyes | agent | bookkeeper | Owner token of the deployment | Revoked by Owner token of the deployment: The engagement ended |
| Sam Okafor | person | viewer | Owner token of the deployment | Has access |

The access records keep each grant and each revoke. The token of the revoked agent no longer opens the tools or the browser. Its entries keep its name.

| Action | Response of the Worker |
| --- | --- |
| The viewer posts a Journal Entry | Your role is viewer. post_journal_entry needs the role bookkeeper or a higher role. |
| The bookkeeping agent closes a period | Your role is bookkeeper. close_period needs the role accountant or a higher role. |
| The bookkeeping agent changes the chart of accounts | Your role is bookkeeper. configure_books needs the role accountant or a higher role. |
| The accountant grants access | Your role is accountant. grant_access needs the role owner. |
| The accountant reads the access records | Your role is accountant. list_access needs the role owner. |
| Revoke the owner token of the deployment | The owner token of the deployment has no revoke. Change the Worker secret to replace it. |

## Enter and pay a Bill

The bookkeeping agent enters a supplier Bill. The approval posts the cost and the payable. Each payment names the Bill, so the balance due comes from the Journal.

### Approve the Bill

The supplier bills 60.00 for paper, due on March 12.

Entry 14. 2026-02-10. Bill B-100. Contact Paper Supplier. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Office Expense | 60.00 |  | Bill Line B-100 line 1 | project = Office |
| Bills Payable |  | 60.00 | Bill B-100 |  |

### Pay part of the Bill

A bank row of 25.00 pays part of the Bill.

Entry 15. 2026-02-12. Bank CSV supplier row 2. Contact Paper Supplier. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 25.00 | Bank CSV supplier row 2 |  |
| Bills Payable | 25.00 |  | Bill B-100 |  |

### Pay the rest of the Bill

A payment of 35.00 settles the Bill.

Entry 16. 2026-02-20. Payment of Bill B-100. Contact Paper Supplier. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Bills Payable | 35.00 |  | Bill B-100 |  |
| Checking |  | 35.00 | Payment of Bill B-100 |  |

| Action | Response of the Worker |
| --- | --- |
| Reverse the approval entry with reverse_journal_entry | This entry belongs to Bill B-100. Use void_bill to reverse the posting of the document. A void document stays void. |
| Change the approved Bill | Approved and void Bills are fixed. Use void_bill to reverse an approved Bill |
| Pay 99.99 on a Bill with 35.00 due | The payment is more than the balance due on the Bill |
| Void the paid Bill | This Bill has payments or other postings. Reverse them before the void |

## Settle an Invoice in parts

Two Invoices of 500.00 and 80.00 are due on February 20. The first takes a partial payment, a credit, and an overpayment. The second takes the customer credit and a write-off. Each entry credits the receivable and names its Invoice.

### Issue Invoice INV-04

The business bills 500.00, due on February 20.

Entry 17. 2026-02-10. Invoice INV-04. Contact New Customer Name. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Customer Balances | 500.00 |  | Invoice INV-04 |  |
| Service Revenue |  | 500.00 | Invoice Line INV-04 line 1 |  |

### Issue Invoice INV-05

The business bills the same customer 80.00, due on February 20.

Entry 18. 2026-02-10. Invoice INV-05. Contact New Customer Name. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Customer Balances | 80.00 |  | Invoice INV-05 |  |
| Service Revenue |  | 80.00 | Invoice Line INV-05 line 1 |  |

### Record a partial payment

The customer pays 200.00 of INV-04. The balance due is 300.00.

Entry 19. 2026-02-12. Payment for Invoice INV-04. Contact New Customer Name. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 200.00 |  | Payment for Invoice INV-04 |  |
| Customer Balances |  | 200.00 | Invoice INV-04 |  |

### Credit part of the Invoice

The business credits 50.00 for a late delivery. The balance due is 250.00.

Entry 20. 2026-02-13. Credit for Invoice INV-04. Contact New Customer Name. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Service Revenue | 50.00 |  | Credit for Invoice INV-04 |  |
| Customer Balances |  | 50.00 | Invoice INV-04 |  |

### Receive an overpayment

A bank row shows 275.00 for INV-04. 250.00 settles the Invoice and 25.00 becomes a credit of the customer.

Entry 21. 2026-02-15. Bank CSV customer row 2. Contact New Customer Name. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 275.00 |  | Bank CSV customer row 2 |  |
| Customer Balances |  | 250.00 | Invoice INV-04 |  |
| Customer Credits |  | 25.00 | Credit of customer New Customer Name |  |

### Use the customer credit

The 25.00 credit lowers the balance due of INV-05 to 55.00.

Entry 22. 2026-02-16. Customer credit for Invoice INV-05. Contact New Customer Name. Posted by Bookkeeping agent of Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Customer Credits | 25.00 |  | Credit of customer New Customer Name |  |
| Customer Balances |  | 25.00 | Invoice INV-05 |  |

### Write off the rest as bad debt

The customer closed. The accountant writes off the 55.00 that is left on INV-05.

Entry 23. 2026-02-28. Write-off of Invoice INV-05. Contact New Customer Name. Posted by Ana Reyes.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Bad Debt Expense | 55.00 |  | Write-off of Invoice INV-05 |  |
| Customer Balances |  | 55.00 | Invoice INV-05 |  |

| Action | Response of the Worker |
| --- | --- |
| Credit 300.00 on an Invoice with 250.00 due | The credit is more than the balance due. Refund a paid amount with a Journal Entry |
| Use the key of the first payment for a payment of INV-05 | This idempotency key already belongs to a different Journal Entry. |
| Record a payment in the receivable account | Choose the account that received the money, not the receivable account |
| The bookkeeping agent posts an entry with the source of INV-05 | A Journal Entry with the source invoice, bill, or customer_credit changes a balance due. It needs the role accountant or a higher role. Use the tools of the Invoice or the Bill. |
| Use a credit of 30.00 when the customer has 25.00 | The customer has a credit of 2500 in minor units. The amount is more than that |
| Record a payment on the settled Invoice INV-04 | This Invoice has no balance due |
| Void the partly paid Invoice INV-05 | This Invoice has receipts or other postings. Reverse them before the void |
| The bookkeeping agent writes off the rest of INV-05 | Your role is bookkeeper. write_off_invoice needs the role accountant or a higher role. |

### Receivables aging

| Report | As of | Current | 1 to 30 days | 31 to 60 days | 61 to 90 days | Over 90 days | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Before the due date | 2026-02-14 | 330.00 | 0.00 | 0.00 | 0.00 | 0.00 | 330.00 |
| After the due date | 2026-02-27 | 0.00 | 55.00 | 0.00 | 0.00 | 0.00 | 55.00 |

## Trial balance and account ledger

The trial balance at 2026-02-28 lists each account with a balance. Revenue and Expense accounts show the fiscal year from 2026-01-01, and the profit of the earlier years is retained earnings. The debit total equals the credit total.

| Ledger Account | Class | Debit | Credit |
| --- | --- | --- | --- |
| Bad Debt Expense | expense | 55.00 |  |
| Checking | asset | 651.00 |  |
| Contributed Capital | equity |  | 100.00 |
| Office Expense | expense | 87.00 |  |
| Service Revenue | revenue |  | 650.00 |
| Supplier Balances | liability |  | 15.00 |
| Tax Payable | liability |  | 8.00 |
| Retained earnings | equity |  | 20.00 |
| **Total** |  | **793.00** | **793.00** |

The account ledger of Customer Balances from 2026-02-09 through 2026-02-28 starts at 0.00 and shows the balance after each line.

| Entry | Date | Memo | Debit | Credit | Balance |
| --- | --- | --- | --- | --- | --- |
| 17 | 2026-02-10 | Invoice INV-04 | 500.00 |  | 500.00 |
| 18 | 2026-02-10 | Invoice INV-05 | 80.00 |  | 580.00 |
| 19 | 2026-02-12 | Payment for Invoice INV-04 |  | 200.00 | 380.00 |
| 20 | 2026-02-13 | Credit for Invoice INV-04: Late delivery |  | 50.00 | 330.00 |
| 21 | 2026-02-15 | Customer transfer |  | 250.00 | 80.00 |
| 22 | 2026-02-16 | Customer credit for Invoice INV-05 |  | 25.00 | 55.00 |
| 23 | 2026-02-28 | Write-off of Invoice INV-05: Customer closed |  | 55.00 | 0.00 |

## Match and correct statement rows

A statement row is evidence for one Journal Line. A row posts a new entry, or it links to a line of an entry that exists. The Worker shows a line with the same amount within seven days as a possible match and asks for a decision.

### A card payment from Checking posts once

The Checking statement shows the payment on March 1. The card statement shows the same payment on March 3. The card row links to the card line of the entry, and no second entry posts.

Entry 24. 2026-03-01. Bank CSV row 2 of the Checking statement. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 500.00 | Bank CSV row 2 of the Checking statement |  |
| Credit Card | 500.00 |  | Bank CSV row 2 of the Checking statement |  |

| Statement of | Bank date | Amount | Description | Linked by |
| --- | --- | --- | --- | --- |
| Checking | 2026-03-01 | -500.00 | Card payment | Owner token of the deployment |
| Credit Card | 2026-03-03 | 500.00 | Payment received | Owner token of the deployment |

A bank can change a transaction and keep its ID. The correction names the entry to replace. No tool edits the first entry.

### The bank reports a fee of 10.00

The row has the bank ID fee-1.

Entry 27. 2026-03-05. Bank CSV row 2 of the first export. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 10.00 | Bank CSV row 2 of the first export | project = Office |
| Office Expense | 10.00 |  | Bank CSV row 2 of the first export | project = Office |

### The correction reverses the first fee entry

A later export has the same bank ID with the amount 12.00. The reversal and the new entry post in one batch.

Entry 28. 2026-03-05. Reversal of the first fee entry. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking | 10.00 |  | Bank CSV row 2 of the first export | project = Office |
| Office Expense |  | 10.00 | Bank CSV row 2 of the first export | project = Office |

### The correction posts the fee of 12.00

The statement row of the new entry supersedes the first row.

Entry 29. 2026-03-05. Bank CSV row 2 of the later export. Posted by Owner token of the deployment.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Checking |  | 12.00 | Bank CSV row 2 of the later export | project = Office |
| Office Expense | 12.00 |  | Bank CSV row 2 of the later export | project = Office |

| Action | Response of the Worker |
| --- | --- |
| Preview the card statement row | possible match |
| Post the card row as a new entry with no decision on the match | Match this row to the existing Journal Line or confirm that this is a separate transaction. |
| Match the card row to the line of the transfer | matched |
| Preview the card statement again | already posted |
| Preview the fee with the same bank ID and the amount 12.00 | changed transaction |
| Correct the fee with no coding | A Journal Line is missing required coding. |
| Correct the fee and name the entry to replace | corrected |

A corrected receipt changes the balance due of its Invoice. The receipt for INV-CORRECTION first posts as 10.00, and the balance due is 0.00. The bank corrects it to 9.00, and the balance due is 1.00.

## Reconcile a bank account

A reconciliation compares the balance of a bank or card statement with the Ledger balance of the account on the statement date, and gives an account of the whole difference. Its parts are the posted lines with no statement row through the date, the statement rows with no journal line through the date, the statement rows missing from the import, and the difference at the start. The parts add up to the difference. A reconciliation writes nothing until a bookkeeper completes it, and it completes only when the only part left is outstanding lines that wait for the bank.

The Operating Account is marked to reconcile, so each close needs a current reconciliation of it through the period end. The April statement opens at 0.00 and closes at 1,150.00. The bookkeeping agent enters two deposits of 200.00 and a check of 60.00 by hand, imports the statement, and makes three mistakes.

| Bank date | Description | Amount | What the agent did |
| --- | --- | --- | --- |
| 2026-04-01 | Owner deposit | 1000.00 | Posted against Contributed Capital |
| 2026-04-06 | Office supplies | -45.00 | Posted, then entered again by hand |
| 2026-04-14 | Customer deposit | 200.00 | Matched to the deposit of April 18, not April 13 |
| 2026-04-30 | Monthly fee | -5.00 | Skipped, then posted |

Each reconciliation below reads the Journal at a later step. The difference is the statement balance less the ledger balance. An outstanding line counts against the difference, because the Ledger has it and the statement does not yet.

| Step | Through | Ledger | Statement | Difference | Outstanding lines | Rows with no line | Rows not imported | Rows missing | Status | Exceptions | Warnings |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| After the import with three mistakes | 2026-04-30 | 1250.00 | 1150.00 | -100.00 | -95.00 | 0.00 | No file | -5.00 | not reconciled | statement rows missing | possible wrong match, possible duplicate |
| Through April 14, with the daily balance | 2026-04-14 | 1110.00 | 1155.00 | 45.00 | -155.00 | 200.00 | No file | 0.00 | not reconciled | statement rows without journal line | possible duplicate, possible duplicate |
| After the import, with the statement file | 2026-04-30 | 1250.00 | 1150.00 | -100.00 | -95.00 | 0.00 | -5.00 | 0.00 | not reconciled | statement rows not imported | possible wrong match, possible duplicate |
| After the fee import and the reversal | 2026-04-30 | 1290.00 | 1150.00 | -140.00 | -140.00 | 0.00 | No file | 0.00 | reconciled | None | possible wrong match |
| After a fee entered by hand on April 30 | 2026-04-30 | 1285.00 | 1150.00 | -135.00 | -135.00 | 0.00 | No file | 0.00 | reconciled | None | possible wrong match, possible duplicate, reconciliation stale |
| After the reopen and the reversal of the fee | 2026-04-30 | 1290.00 | 1150.00 | -140.00 | -140.00 | 0.00 | No file | 0.00 | reconciled | None | possible wrong match |
| Through May 31, after the imported fee is reversed | 2026-05-31 | 1295.00 | None | None | -140.00 | -5.00 | No file | None | not reconciled | no statement balance, statement rows without journal line | None |
| Through May 31, with check 1001 imported twice | 2026-05-31 | 1229.00 | 1089.00 | -140.00 | -200.00 | 0.00 | No file | 60.00 | not reconciled | statement rows missing | duplicate statement rows |
| Through May 31, after the second check is reversed | 2026-05-31 | 1289.00 | 1089.00 | -200.00 | -200.00 | -60.00 | No file | 60.00 | not reconciled | statement rows without journal line, statement rows missing | duplicate statement rows |
| Through May 31, after the duplicate is recorded | 2026-05-31 | 1289.00 | 1089.00 | -200.00 | -200.00 | 0.00 | No file | 0.00 | reconciled | None | None |
| Savings through June 30, with the totals alone | 2026-06-30 | 504.00 | 504.00 | 0.00 | 0.00 | 0.00 | No file | 0.00 | reconciled | None | None |
| Savings through June 30, with the statement file | 2026-06-30 | 504.00 | 504.00 | 0.00 | 0.00 | 0.00 | 2.00 | -2.00 | not reconciled | statement rows not imported, statement rows missing | None |
| Payroll through June 30, with a check of May that has not cleared | 2026-06-30 | 900.00 | 1000.00 | 100.00 | 0.00 | 0.00 | No file | 0.00 | not reconciled | opening difference | None |
| Payroll through June 30, with the check outstanding at the start | 2026-06-30 | 900.00 | 1000.00 | 100.00 | 100.00 | 0.00 | No file | 0.00 | reconciled | None | None |
| Company card through July 31, from the day it opens | 2026-07-31 | -25.00 | -25.00 | 0.00 | 0.00 | 0.00 | No file | 0.00 | reconciled | None | None |

The first reconciliation shows each mistake. The skipped fee is 5.00 of statement movement with no imported row. With the statement file, the reconciliation names it: row 5, the monthly fee of April 30, is not imported. The payment entered twice is an outstanding line with the amount of an imported line within seven days. The wrong match is a statement row matched to a line four days away while an outstanding line of the same amount is one day away. Through April 14, with the daily balance from online banking, the same wrong match is a statement row whose line is dated after the date. To move the match, the agent would reverse the deposit of April 18, import the row again and match it to the deposit of April 13, and post the deposit of April 18 again. Both deposits are 200.00, so the agent accepts the warning with a note.

### Enter the supplies payment again by hand

The bookkeeping agent posts the payment of row 3 a second time. The entry has no statement row.

Entry 43. 2026-04-06. Manual entry. Posted by Reconciliation agent.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Operating Account |  | 45.00 |  |  |
| Office Expense | 45.00 |  |  | project = Office |

### Reverse the payment entered twice

The possible duplicate warning names the imported entry. The agent reverses the entry it entered by hand.

Entry 45. 2026-04-06. Reversal of the supplies entered by hand. Posted by Reconciliation agent.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Operating Account | 45.00 |  | Reversal of the supplies entered by hand |  |
| Office Expense |  | 45.00 | Reversal of the supplies entered by hand | project = Office |

The completed reconciliation keeps its outstanding lines. Their sum is the ledger balance less the statement balance, and the database refuses a reconciliation where it is not. A line or statement row dated through April 30 that posts later makes the reconciliation stale, and a stale reconciliation fails the close check. The latest reconciliation of an account reopens with a reason, after its period reopens.

| Account | Reconciled through | Completed by | Note | Status |
| --- | --- | --- | --- | --- |
| Operating Account | 2026-04-30 | Reconciliation agent | The deposits of April 13 and April 18 are both 200.00. The other one clears in May. | Reopened by Ana Reyes: Remove the fee entered by hand and reconcile again |
| Operating Account | 2026-04-30 | Reconciliation agent | The deposits of April 13 and April 18 are both 200.00. The other one clears in May. | In effect |

In May the agent reverses the imported fee by mistake. The reconciliation through May 31 shows the statement row of April 30 with no journal line, and it names the reversal. The agent imports the fee row again: a new statement row replaces the row of the reversed entry. The bank also corrects the supplies payment of April 6 to 46.00 with the same bank ID, and the correction posts in May.

Check 1001 clears on May 3. An export of the banking app shows it a second time, and the agent posts it twice. The reconciliation shows 60.00 of rows imported twice and the two rows with the same date, amount, and description. The agent reverses the second entry and records its row as a duplicate of the statement row. A duplicate record is permanent, and the importer then shows the row of the app export as posted with the statement row.

Before the duplicate record, the reconciliation shows the row of the reversed entry with no journal line. The row has the date and amount of the statement row, so it is marked repeatsRow, and the message says to record it as a duplicate rather than to import it again.

The May reconciliation starts from the April reconciliation. Each change after it to a row dated in April nets to zero with the reversal of the old entry and the new entry:

| Change | Bank date | Amount |
| --- | --- | --- |

The totals can hide a skipped row. On the Savings Account in June, the agent skips the interest of 2.00 and imports a refund of 2.00 twice, the second time from an export that describes it another way. The imported rows add up to the statement balance, so the totals alone reconcile. With the statement file, which the CLI sends with `npm run reconcile`, the reconciliation names row 4, the interest, as not imported, and shows 2.00 of rows imported twice.

The first reconciliation of an account starts from the opening balance of its statement, and a line before the start with no statement row is part of the opening. On the Payroll Account, check 2001 of May 28 has not cleared by June 30, so the June statement opens 100.00 above the Ledger. The agent names the check in outstandingAtStart, and it waits like any other outstanding line until a statement row clears it.

The May reconciliation completes with the deposit of April 13 outstanding. The April reconciliation is stale, because rows dated in April changed after it. The April close check passes with the May reconciliation, which covers April 30. No reconciliation starts early enough to cover February, so that check fails. A fee dated May 20 that posts after the May reconciliation fails the May close check and leaves the April check as it was.

| Action | Response of the Worker |
| --- | --- |
| Mark the Office Expense account to reconcile | Only an Asset or Liability account can be reconciled with bank statements. |
| The viewer records a statement balance | Your role is viewer. record_statement_balance needs the role bookkeeper or a higher role. |
| The viewer completes the reconciliation | Completing a reconciliation needs the role bookkeeper or a higher role. |
| Complete the reconciliation with the fee missing | The reconciliation cannot complete. These exceptions remain: statement_rows_missing. Read them with reconcile_account. |
| Complete the reconciliation with the wrong match unreviewed | Review these warnings before the reconciliation completes: possible_wrong_match. Resolve them, or complete with acceptWarnings. |
| Complete the stale reconciliation again | Operating Account has a reconciliation through 2026-04-30, and something dated through that date changed after it. Reopen it with a reason and reconcile again. |
| Close April while the reconciliation is stale | The period cannot close. These checks failed: draft_invoices, bank_accounts_reconciled. Read them with get_close_status. Resolve them or close with acceptFailedChecks. |
| Reopen the reconciliation while April is closed | The Books are closed through 2026-04-30. Reopen the period before the reconciliation of 2026-04-30. |
| The bookkeeping agent reopens the reconciliation | Your role is bookkeeper. reopen_reconciliation needs the role accountant or a higher role. |
| Reopen the reconciliation with no reason | MCP error -32602: Input validation error: Invalid arguments for tool reopen_reconciliation: Too small: expected string to have >=1 characters at reason |
| Import the reversed fee row again with no confirmation | A reversal changed the Journal Entry of this row. To post or match the row again, set repostReversed. If the row repeats another row, record it with mark_duplicate_statement_row. |
| Record the row of the bank statement as the duplicate | Record a duplicate for a row whose entry is reversed, of a row with the same date and amount whose entry is not reversed. |

The database keeps each statement balance and each reconciliation without the Worker.

| Attempt | Statement | Response of the database |
| --- | --- | --- |
| Change the statement balance of a reconciliation | `UPDATE bank_reconciliations SET statement_balance = ledger_balance` | reconciliation_fixed |
| Delete a reconciliation | `DELETE FROM bank_reconciliations` | reconciliation_fixed |
| Change a recorded statement balance | `UPDATE bank_statement_balances SET closing_balance = 129000` | bank_statement_balance_fixed |
| Delete the statement balances | `DELETE FROM bank_statement_balances` | bank_statement_balance_fixed |
| Move the reconcile start of an account that a reconciliation starts from | `UPDATE accounts SET reconcile_from = '2026-06-01' WHERE id = 'company-card'` | account_reconcile_start_used |
| Reopen the reconciliation with no reason | `UPDATE bank_reconciliations SET reopened_at = '2026-05-01T00:00:00.000Z', reopened_by = 'root', reopen_reason = '' WHERE reopened_at IS NULL` | reconciliation_fixed |

## Keep a rule of the Books as a scenario

A custom scenario holds a treatment that the owner confirmed: the rule in plain language, who confirmed it and when, and the checks that prove it against the Journal. The scenarios above prove the Ledger code. A custom scenario proves one set of Books against its own records. This section uses a second set of Books, Rulebook Studio, so its entry numbers start at 1.

| Field | Value |
| --- | --- |
| Scenario | `member-transfers` |
| Title | Transfers to the member are guaranteed payments |
| Rule | Transfers to the account ending 3495 are guaranteed payments to the member. |
| Rationale | The operating agreement pays the member a fixed amount each month for services. It is not a draw of capital. |
| Confirmed | Dana Whitfield on 2026-02-02 |
| Tags | classification, member |

| Check | Kind | Expected |
| --- | --- | --- |
| Each transfer to the account ending 3495 is a guaranteed payment | Statement rule | Rows with "chk 3495" go to guaranteed-payments, and at least 2 rows match |
| Guaranteed payments of January | Account activity | 2000.00 |
| Checking agrees with the January statement | Account balance | 2950.00 |

A statement rule reads each statement row of the account whose description has one of its texts, in any case. The other side of the row must be an allowed account. The rule also covers a row that is imported after the scenario is saved. The agent of the owner imports these rows of the checking statement:

| Bank date | Description | Amount | Posted to |
| --- | --- | --- | --- |
| 2026-01-05 | Member contribution | 5000.00 | capital |
| 2026-01-15 | Online transfer to CHK 3495 | -1000.00 | guaranteed-payments |
| 2026-01-20 | ONLINE TRANSFER TO CHK 3495 | -1000.00 | supplies |
| 2026-01-25 | Cloud Host subscription | -50.00 | software |
| 2026-02-10 | Online transfer to CHK 3495 | -500.00 | supplies |
| 2026-02-12 | Online Transfer to Chk 3495 | -700.00 | guaranteed-payments |
| 2026-02-14 | Paper and toner | -30.00 | supplies |

To move an imported amount, the agent posts a corrective entry between the two accounts with the source `reclass` and the ID of the imported entry. The imported entry stays in place and lists the corrective entry in `reclassedBy`. The statement rule adds the lines of the corrective entry to the other side of the row.

### The transfer of January 20 as imported

The agent sends the row to Office Supplies. The statement rule lists the row.

Entry 3. 2026-01-20. Bank CSV row 4. Posted by Agent of the owner.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Operating Checking |  | 1000.00 | Bank CSV row 4 |  |
| Office Supplies | 1000.00 |  | Bank CSV row 4 |  |

### Move the transfer to Guaranteed Payments

The corrective entry has the source reclass and names the imported entry, which stays in place.

Entry 5. 2026-01-31. Reclass of Entry 3. Posted by Agent of the owner.

| Ledger Account | Debit | Credit | Source | Coding |
| --- | --- | --- | --- | --- |
| Guaranteed Payments | 1000.00 |  | Reclass of Entry 3 |  |
| Office Supplies |  | 1000.00 | Reclass of Entry 3 |  |

Each run below reads the Journal at a later step. Each run of a scenario tool, a close, or an import is recorded with its grant and its results. A read of the page in the browser records nothing.

| Step | Scenario | Rows of the rule | Rows outside the rule | Rows needed | January guaranteed payments | Checking on January 31 | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| The second transfer is in Office Supplies | Revision 1 | 2 | 1 | At least 2 | 1000.00 | 2950.00 | Fail |
| After the reclass | Revision 1 | 2 | 0 | At least 2 | 2000.00 | 2950.00 | Pass |
| A later transfer is imported to Office Supplies | Revision 1 | 4 | 1 | At least 2 | 2000.00 | 2950.00 | Fail |
| After the reclass of the later transfer | Revision 1 | 4 | 0 | At least 2 | 2000.00 | 2950.00 | Pass |
| The rule asks for at least ten rows | Revision 2 | 4 | 0 | At least 10 | 2000.00 | 2950.00 | Fail |
| The rule asks for at least two rows again | Revision 3 | 4 | 0 | At least 2 | 2000.00 | 2950.00 | Pass |

The import names the scenario for each row that a statement rule covers, and refuses a row that posts to another account unless the request names the scenario in `acceptScenarioMismatch`. A close runs each custom scenario in the check `scenarios_pass`. January closes with the failed scenario accepted, and the close record keeps the failed scenario: `member-transfers`. The note of the close is "The owner moves the February transfer next week". February closes after the second reclass with each scenario passing.

| Action | Response of the Worker |
| --- | --- |
| Save a statement rule that names an account outside the chart | The chart of accounts has no account guaranteed-payment. Use the account IDs of get_books_config. |
| Post a reclass that names no posted entry | The source reclass names missing-entry, which is not a posted Journal Entry. Give the ID of the entry whose amount this entry moves. |
| Post a reclass dated before the entry that it corrects | A reclass posts on or after the date of the entry that it corrects, 2026-01-20. |
| Import the transfer of February 10 to Office Supplies | The statement rule of scenario member-transfers sends this row to guaranteed-payments, not supplies. Post it to an allowed account. To post it as selected, get the approval of the owner and set acceptScenarioMismatch to the scenario ID. |
| Close January while a scenario fails | The period cannot close. These checks failed: scenarios_pass. Read them with get_close_status. Resolve them or close with acceptFailedChecks. |

Each save of a scenario keeps its revision, and each recorded run stays. The database refuses a change to either without the Worker, and a reclass that names no posted entry.

| Attempt | Statement | Response of the database |
| --- | --- | --- |
| Change the definition of a revision of a scenario | `UPDATE accounting_scenario_revisions SET definition = '{}'` | scenario_revision_fixed |
| Delete the revisions of a scenario | `DELETE FROM accounting_scenario_revisions` | scenario_revision_fixed |
| Add a revision that the scenario does not have | `INSERT INTO accounting_scenario_revisions (scenario_id, revision, definition, saved_at, saved_by) VALUES ('member-transfers', 9, '{}', '2026-03-01T00:00:00.000Z', 'root')` | scenario_revision_invalid |
| Change a scenario and keep its revision number | `UPDATE accounting_scenarios SET title = 'Direct' WHERE id = 'member-transfers'` | scenario_revision_invalid |
| Delete a scenario | `DELETE FROM accounting_scenarios WHERE id = 'member-transfers'` | scenario_revision_fixed |
| Change the result of a recorded run | `UPDATE accounting_scenario_runs SET passed = 1` | scenario_run_fixed |
| Delete the recorded runs | `DELETE FROM accounting_scenario_runs` | scenario_run_fixed |
| Record a run as a grant with no access | `INSERT INTO accounting_scenario_runs (scenario_id, revision, ran_at, ran_by, started_by, passed, results) VALUES ('member-transfers', 1, '2026-03-01T00:00:00.000Z', 'nobody', 'mcp', 1, '[]')` | scenario_run_actor_invalid |
| Post a reclass that names no posted entry | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, source_type, source_id) VALUES ('direct-reclass', '2026-03-10', 'direct-reclass', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', 'reclass', 'missing-entry'); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount, source_type, source_id) VALUES ('direct-reclass-a', 'direct-reclass', 1, 'supplies', 100, 'reclass', 'missing-entry'), ('direct-reclass-b', 'direct-reclass', 2, 'software', -100, 'reclass', 'missing-entry'); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-reclass'` | reclass_target_invalid |

The **Scenarios** page of the browser at `/ledger/scenarios` lists each custom scenario with the result of its latest recorded run, and shows its rule, its checks, its revisions, and its runs at the right. It checks the scenarios against the Journal only when the reader asks, and records each of those runs with the grant of the reader. The Markdown file at `/ledger/scenarios.md` checks each scenario at the time of the request, lists the rows that break a statement rule, and adds this document with `?bundled=1`.

## Code bank rows by tier and close with a flux acknowledgment

A `statement_rule` check with `code` makes the scenario rulebook suggest and post matching rows on import, while review-severity checks such as `flux` flag period variances that require per-item accountant acknowledgments before a close.

After closing January with three Blue Bottle Coffee rows to `supplies`, one Staples row to `supplies`, and 500.00 in `meals`, the Books hold two scenarios: `coding-policy` (a coding rule sending `figma inc` outflows to `software` at priority 10) and `month-end-review` (a `review` severity `flux` check flagging `meals` when it moves by at least 200.00 and 50%).

| Row | Description | Amount | Tier | Suggested lines / rule | Post status |
| --- | --- | --- | --- | --- | --- |
| 2 | Client Wire Deposit | 1000.00 | `match` | Match existing entry | matched |
| 3 | FIGMA INC #8841 | -15.00 | `rule` | `coding-policy/figma` -> software 15.00 | posted |
| 4 | SQ *BLUE BOTTLE COFFEE #4 | -12.00 | `history_high` | supplies 12.00 | posted |
| 5 | STAPLES OFFICE #402 | -35.00 | `history_medium` | supplies 35.00 | posted |
| 6 | OFFSITE CATERING CO | -840.00 | `needs_review` | Manual review | posted |

In February, `meals` rises from 500.00 to 840.00 (+68.0%). `get_close_status` flags `month-end-review/meals-flux/account:meals` under `review_items`. Attempting to close with `acceptFailedChecks: true` is refused: "The period cannot close. These review items need a current acknowledgment: month-end-review/meals-flux/account:meals. Acknowledge each item with acknowledge_close_items."

After acknowledging `month-end-review/meals-flux/account:meals` with the note "Team offsite dinner in February increased meals by 340.00 over January.", February closes on 2026-02-28 with `review_items` passing and the acknowledgment copied into the close record.

## Back up the database

The backup of the Books is a D1 export: one SQL file with the schema, the triggers, and each row. The test exports the database of the Worker, loads the file in an empty SQLite database, and compares the Journal, the Invoices, the Bills, the close records, the access records, and the statement rows. The triggers of the restored database refuse a change to a posted line.

## Change a posted record without the Worker

The test opens the D1 database file with SQLite and sends each statement below. No statement goes through the Worker. The database refuses each one, and the Journal and the close records are the same after the attempts. A balanced entry in the open period with the next entry number posts with the same statements.

| Attempt | Statement | Response of the database |
| --- | --- | --- |
| Change the amount of a posted line | `UPDATE journal_lines SET amount = amount * 2 WHERE entry_id = (SELECT id FROM journal_entries WHERE memo = 'Cash sale')` | Posted Journal Lines are read-only. |
| Delete the lines of a posted entry | `DELETE FROM journal_lines WHERE entry_id = (SELECT id FROM journal_entries WHERE memo = 'Cash sale')` | Posted Journal Lines are read-only. |
| Add a line to a posted entry | `INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) SELECT 'extra', id, 3, 'cash', 100 FROM journal_entries WHERE memo = 'Cash sale'` | Posted Journal Lines are read-only. |
| Change the coding of a posted line with no change record | `UPDATE journal_line_coding SET value = 'Studio'` | Posted Journal Line coding needs a change record. |
| Delete the coding of a posted line with no change record | `DELETE FROM journal_line_coding` | Posted Journal Line coding needs a change record. |
| Add coding to a posted line with no change record | `INSERT INTO journal_line_coding (line_id, dimension_id, value) SELECT id, 'project', 'Office' FROM journal_lines WHERE entry_id = (SELECT id FROM journal_entries WHERE memo = 'Cash sale')` | Posted Journal Line coding needs a change record. |
| Record a coding change in the closed period | `INSERT INTO journal_coding_changes (line_id, dimension_id, previous_value, value, changed_at, changed_by) VALUES ((SELECT line.id FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id WHERE entry.memo = 'Supplier cost' AND line.account_id = 'supplies'), 'project', 'Office', 'Studio', '2026-03-10T00:00:00.000Z', 'root')` | coding_closed |
| Record a coding change as a viewer | `INSERT INTO journal_coding_changes (line_id, dimension_id, previous_value, value, changed_at, changed_by) VALUES ((SELECT line.id FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id WHERE entry.memo = 'Fee entered by hand' AND line.account_id = 'supplies'), 'project', 'Office', 'Studio', '2026-03-10T00:00:00.000Z', (SELECT id FROM access_grants WHERE role = 'viewer'))` | coding_actor_invalid |
| Record a coding change with another old value | `INSERT INTO journal_coding_changes (line_id, dimension_id, previous_value, value, changed_at, changed_by) VALUES ((SELECT line.id FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id WHERE entry.memo = 'Fee entered by hand' AND line.account_id = 'supplies'), 'project', NULL, 'Studio', '2026-03-10T00:00:00.000Z', 'root')` | coding_change_stale |
| Change a coding change record | `UPDATE journal_coding_changes SET changed_by = 'root'` | coding_change_fixed |
| Delete the coding change records | `DELETE FROM journal_coding_changes` | coding_change_fixed |
| Move a posted entry to another date | `UPDATE journal_entries SET posting_date = '2026-03-01' WHERE memo = 'Cash sale'` | Posted Journal Entries are read-only. |
| Mark a posted entry as not posted | `UPDATE journal_entries SET posted = 0 WHERE memo = 'Cash sale'` | Posted Journal Entries are read-only. |
| Delete a posted entry | `DELETE FROM journal_entries WHERE memo = 'Cash sale'` | Posted Journal Entries are read-only. |
| Replace a posted entry | `INSERT OR REPLACE INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by) SELECT id, '2026-03-01', idempotency_key, request_hash, recorded_at, posted_by FROM journal_entries WHERE memo = 'Cash sale'` | Posted Journal Entries are read-only. |
| Insert an entry that is already posted | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('direct-0', '2026-03-01', 'direct-0', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', 1)` | Add the Journal Lines before posting the entry. |
| Post an entry with one side | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('direct-1', '2026-03-01', 'direct-1', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', 0); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-1a', 'direct-1', 1, 'cash', 100); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-1b', 'direct-1', 2, 'capital', -99); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-1'` | A Journal Entry requires at least two nonzero lines that sum to zero. |
| Post a balanced entry dated in the closed period | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('direct-2', '2026-01-15', 'direct-2', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', 0); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-2a', 'direct-2', 1, 'cash', 100); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-2b', 'direct-2', 2, 'capital', -100); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-2'` | books_closed |
| Post a balanced entry with a skipped entry number | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('direct-4', '2026-03-01', 'direct-4', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', 0); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-4a', 'direct-4', 1, 'cash', 100); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-4b', 'direct-4', 2, 'capital', -100); UPDATE journal_entries SET posted = 1, sequence = 500 WHERE id = 'direct-4'` | journal_sequence_invalid |
| Post a balanced entry dated in the year 2206 | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('direct-7', '2206-03-01', 'direct-7', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', 0); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-7a', 'direct-7', 1, 'cash', 100); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-7b', 'direct-7', 2, 'capital', -100); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-7'` | journal_date_out_of_range |
| Post a balanced entry with an earlier time of posting | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('direct-8', '2026-03-01', 'direct-8', 'direct', '2026-03-01T00:00:00.000Z', 'root', 0); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-8a', 'direct-8', 1, 'cash', 100); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-8b', 'direct-8', 2, 'capital', -100); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-8'` | journal_recorded_at_invalid |
| Reverse a reversal | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, reverses_entry_id) SELECT 'direct-9', posting_date, 'direct-9', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', id FROM journal_entries WHERE reverses_entry_id IS NOT NULL AND posting_date > '2026-01-31' LIMIT 1; INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) SELECT 'direct-9-' \|\| line.line_number, 'direct-9', line.line_number, line.account_id, -line.amount FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id WHERE entry.id = (SELECT reverses_entry_id FROM journal_entries WHERE id = 'direct-9'); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-9'` | reversal_of_reversal |
| Change the totals of a close record | `UPDATE period_closes SET snapshot = '{}'` | period_close_fixed |
| Delete the close records | `DELETE FROM period_closes` | period_close_fixed |
| Insert a close for a period that has not ended | `INSERT INTO period_closes (id, period_end, closed_at, closed_by, checks, snapshot) VALUES ('direct', '2999-12-31', '2026-03-01T00:00:00.000Z', 'root', '[]', '{}')` | period_not_ended |
| Change the coding of an issued Invoice line | `UPDATE invoice_lines SET coding = '{"project":"Studio"}'` | invoice_is_issued |
| Change the coding of an approved Bill line | `UPDATE bill_lines SET coding = '{"project":"Studio"}' WHERE bill_id IN (SELECT id FROM bills WHERE status != 'draft')` | bill_is_approved |
| Change the number of an issued Invoice | `UPDATE invoices SET number = 'INV-99', revision = revision + 1 WHERE status = 'issued'` | invoice_is_issued |
| Return a void Invoice to issued | `UPDATE invoices SET status = 'issued', void_journal_entry_id = NULL, revision = revision + 1 WHERE status = 'void'` | invoice_is_void |
| Void an issued Invoice with no reversal | `UPDATE invoices SET status = 'void', void_journal_entry_id = journal_entry_id, revision = revision + 1 WHERE status = 'issued'` | invoice_is_issued |
| Change an approved Bill | `UPDATE bills SET number = 'B-999', revision = revision + 1 WHERE status = 'approved'` | bill_is_approved |
| Post an entry as a grant with no access | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('direct-5', '2026-03-01', 'direct-5', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), (SELECT id FROM access_grants WHERE revoked_at IS NOT NULL), 0); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-5a', 'direct-5', 1, 'cash', 100); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-5b', 'direct-5', 2, 'capital', -100); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-5'` | journal_actor_invalid |
| Post an entry as a viewer | `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('direct-6', '2026-03-01', 'direct-6', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), (SELECT id FROM access_grants WHERE role = 'viewer'), 0); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-6a', 'direct-6', 1, 'cash', 100); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('direct-6b', 'direct-6', 2, 'capital', -100); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-6'` | journal_actor_invalid |
| Give access back to a revoked grant | `UPDATE access_grants SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL WHERE revoked_at IS NOT NULL` | access_grant_fixed |
| Change the role of a grant | `UPDATE access_grants SET role = 'owner' WHERE role = 'viewer'` | access_grant_fixed |
| Delete the access records | `DELETE FROM access_grants` | access_grant_fixed |
| Change the amount of a statement row | `UPDATE bank_import_rows SET amount = '1'` | bank_import_fixed |
| Set a post date and change the amount of a statement row | `UPDATE bank_import_rows SET post_date = bank_date, post_date_recorded_by = 'root', amount = '1'` | bank_import_fixed |
| Set the post date of a statement row with no grant | `UPDATE bank_import_rows SET post_date = bank_date, post_date_recorded_by = 'nobody'` | bank_import_access_denied |
| Delete the statement rows | `DELETE FROM bank_import_rows` | bank_import_fixed |
| Change who made a change to a Contact | `UPDATE change_log SET changed_by = 'root' WHERE entity_type = 'contact'` | change_log_fixed |
| Change the old values of a change to the Books settings | `UPDATE change_log SET before = '{}' WHERE entity_type = 'books'` | change_log_fixed |
| Delete the change records | `DELETE FROM change_log` | change_log_fixed |
| Record a change as a grant with no access | `INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after) SELECT '2026-03-10T00:00:00.000Z', (SELECT id FROM access_grants WHERE revoked_at IS NOT NULL), 'contact', id, 'update', '{"name":null}', '{"name":"Direct"}' FROM contacts LIMIT 1` | change_actor_invalid |
| Record a change to a Contact as a viewer | `INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after) SELECT '2026-03-10T00:00:00.000Z', (SELECT id FROM access_grants WHERE role = 'viewer'), 'contact', id, 'update', '{"name":null}', '{"name":"Direct"}' FROM contacts LIMIT 1` | change_actor_invalid |
| Record a change to the Books settings as a bookkeeper | `INSERT INTO access_grants (id, name, kind, role, token_hash, granted_at, granted_by) VALUES ('direct-bookkeeper', 'Direct bookkeeper', 'agent', 'bookkeeper', 'direct-hash', '2026-03-10T00:00:00.000Z', 'root'); INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after) SELECT '2026-03-10T00:00:00.000Z', 'direct-bookkeeper', 'books', id, 'update', '{"name":null}', '{"name":"Direct"}' FROM contacts LIMIT 1` | change_actor_invalid |
| Link a statement row to a line with another amount | `INSERT INTO bank_import_rows (source_key, account_id, bank_date, description, amount, file_fingerprint, row_number, journal_entry_id, journal_line_id, linked_by) SELECT 'direct', line.account_id, '2026-03-01', 'Direct', '1', 'direct', 2, line.entry_id, line.id, 'root' FROM journal_lines AS line WHERE line.entry_id = (SELECT id FROM journal_entries WHERE memo = 'Cash sale') AND line.line_number = 1` | bank_import_line_unavailable |
| Replace an issued Invoice with a draft | `INSERT OR REPLACE INTO invoices (id, contact_id, number, issue_date, currency, currency_scale) SELECT id, contact_id, number, issue_date, currency, currency_scale FROM invoices WHERE status = 'issued' LIMIT 1` | invoice_is_issued |
| Replace an approved Bill with a draft | `INSERT OR REPLACE INTO bills (id, contact_id, number, bill_date, currency, currency_scale) SELECT id, contact_id, number, bill_date, currency, currency_scale FROM bills WHERE status = 'approved' LIMIT 1` | bill_is_approved |
| Replace a grant through its token | `INSERT OR REPLACE INTO access_grants (id, name, kind, role, token_hash, granted_at, granted_by) SELECT 'direct', 'Direct', 'person', 'owner', token_hash, granted_at, 'root' FROM access_grants WHERE token_hash IS NOT NULL LIMIT 1` | access_grant_invalid |
| Delete an account with postings | `DELETE FROM accounts WHERE id = 'cash'` | account_in_use |

## Check the Journal with Beancount

The test writes each posted entry of the reference Books to [accounting-scenarios.beancount](./accounting-scenarios.beancount). It also writes each account balance from the P&L and the Balance Sheet of the Worker as a Beancount balance assertion at five dates. `bean-check` computes the balances from the entries and fails on a difference of one cent. The test also checks that Beancount refuses an entry that does not balance.
