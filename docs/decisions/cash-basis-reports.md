# Cash-basis reports from the accrual Journal

Status: Accepted.

The Journal stays accrual. `get_profit_and_loss` and `get_balance_sheet` take
`basis`: `accrual`, the default, or `cash`. A cash-basis report reads the same
posted lines and adds adjustments that it works out from the documents. No
tool posts, stores, or changes a line for the cash basis. Where SlowBooks Pro
and QuickBooks agree on a rule, the Worker follows them.
[Cash view](../../src/cash.ts)
[Report queries](../../src/core.ts)
[Document balances from the Journal](./document-balances.md)
[SlowBooks cash-basis design](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/docs/design/cash-basis.md)

## The basis of the owner

`reportBasis` in the Books settings records the basis on which the owner
files taxes: `accrual`, `cash`, or null until the owner gives it. It is
context for agents and people. A report uses the basis of the request, and
accrual when the request names none, so a report never changes with the
setting. Agents read `reportBasis` from `get_books_config` and pass it as
`basis`, and pass the other basis when the owner asks for it. An accountant
changes it with `configure_books`, and the change log records each change.

## The rules

The control line of a document is a line of its receivable or payable
account that names the Invoice or the Bill as its source. Its balance due is
the sum of those lines. A customer credit line is a line of a Liability
account with the source `customer_credit`. The class of an account is fixed
after posting, so a later change of the customer credit account of the Books
does not change an earlier report. The lines that count for a document take
its Contact, as its issue does, also when the paying entry names no Contact.

| Entry | Cash basis |
| --- | --- |
| Issue of an Invoice, approval of a Bill | Counts for nothing. Its other lines (revenue, tax, cost, asset) are the lines of the document. |
| Payment, bank CSV row, use of customer credit | Counts each line of the document, with its account and coding, in proportion to the amount paid over the document total, on the date of the entry. The other lines of the entry count as posted. |
| Partial payment | Each payment counts its share of the total. The Worker rounds the share of all payments so far and counts the change, so the cents of a fully paid document are exact. |
| `credit_invoice` | Counts for nothing, and payments are still measured against the document total. The credited part never counts, and every line counts less in proportion. |
| `write_off_invoice` | Counts for nothing. The written-off part never counts: no revenue, no tax, and no bad debt. |
| Overpayment | The part above the balance due goes to the customer credit account in the Journal. On the cash basis it counts as Unapplied Cash Payment Income on the date of the receipt. |
| `apply_customer_credit` | A payment of the Invoice on the date of the application. Its customer credit line takes the amount out of Unapplied Cash Payment Income, so net income does not change on that date. |
| Refund of a customer credit | A manual entry with a customer credit line. The line takes the amount out of Unapplied Cash Payment Income. |
| Payment beyond the total of a Bill | The excess counts as Unapplied Cash Bill Payment Expense. A payment beyond the total of an Invoice counts as Unapplied Cash Payment Income. |
| `void_invoice`, `void_bill` | Counts for nothing. |
| Reversal of an issue, a credit, or a write-off | Undoes it on its own date. |
| Reversal of a payment | A payment of the opposite amount on its own date. It takes back what the payment counted. After a payment beyond the total, it first takes back the unapplied part. |
| Manual entry with a control line | A payment of the document. Its other lines count as posted. A line that raises the balance due counts as a negative payment. |
| Manual entry with no control line and no customer credit line | Counts as posted on both bases, also on a receivable or payable account. |

A share is in whole minor units. Each line takes the whole units of its exact
share. The units left over go one each to the lines with the largest
remainders, and to the earlier line on a tie. A document with no lines, such
as a control line posted before its Invoice is issued, keeps its control line
as posted.

The two Unapplied accounts are not in the chart. A cash-basis P&L lists them
among the accounts, with the IDs `cash-basis:unapplied-payment-income` and
`cash-basis:unapplied-bill-payment-expense`.

Each entry depends only on itself and the entries posted before it, so a
later posting never changes the cash basis of an earlier date. A closed
period keeps its cash-basis reports, as it keeps its accrual reports.

## What the reports show

The cash-basis Balance Sheet has no balance from a document on a receivable
or payable account and no customer credit balance, and it balances. A
receivable or payable line with no document stays, and the aging reports show
it as `unlinkedBalance`. Cash and capital are the same on both bases. Tax
Payable carries the tax of the payments, and an Asset account of a Bill line
carries the paid part of the asset.

Cash-basis net income for a period equals accrual net income, less the change
in the balances due of Invoices, plus the change in the balances due of Bills,
plus the change in the other Balance Sheet accounts that differ between the
bases. Those are the unpaid tax and asset lines of open documents, the tax of
a credited or written-off part, and customer credits. The test checks this
for each month of a year of edge cases.
[Test](../../test/ledger.test.mjs)

The grouped and compared P&L views take `basis`. A cash-basis amount is a
share of a document, so its columns and rows have no `ledgerFilter`, and
`get_account_ledger` lists posted lines. The trial balance, the aging reports,
and the close checks and close records use accrual. A custom scenario check of
the P&L or the Balance Sheet can name `basis`.

## Where the Worker agrees with SlowBooks Pro and QuickBooks

- A payment counts each line of the document in proportion to the amount
  applied over the document total, with the tax.
- A credit and a write-off count for nothing, and the part that they take off
  never counts. SlowBooks posts a write-off as a credit memo to Bad Debt.
- Unapplied cash is income on the date of the receipt, and a later
  application moves it to the lines of the Invoice.
- A void counts for nothing, and a reversed payment takes back its lines.

## Choices that differ

1. **The application of a customer credit moves the income on the date of the
   application.** SlowBooks Pro and QuickBooks move it on the date of the
   receipt, which changes the revenue accounts of an earlier period after the
   fact. Net income is the same either way. The Worker keeps each closed
   period as it was.
2. **The last payment makes the cents exact.** SlowBooks Pro rounds each
   payment on its own, and a line can end one cent off its accrual amount. Its
   design names a true-up as later work.
3. **A manual entry that names a document is a payment.** The Worker does not
   inspect its other lines, so a manual write-off with a control line counts
   revenue and the expense, unlike `write_off_invoice`. Use the document tools
   for credits and write-offs.
4. **Receivable and payable lines with no document count as posted.** They
   stay on the cash-basis Balance Sheet. SlowBooks Pro also leaves imported
   history unconverted and shows a note. Opening balances posted this way are
   not converted.
5. **Asset lines of a Bill count as paid.** SlowBooks Pro does the same for
   inventory and other asset lines of a Bill. Tax rules for an asset bought on
   credit can differ. Record such an asset with a manual entry when the full
   cost matters on the cash basis.
6. **A payment dated before its document counts on its own date.** The cash
   basis follows the date of the money.

## Cost

A cash-basis report reads every entry that has a control line of a document
or a customer credit line, from the start of the Books, in the same database
batch as the posted totals. The amount of work grows with the number of those
entries.
