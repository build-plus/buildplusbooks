# Document balances from the Journal

Status: Accepted.

The balance due of an Invoice or a Bill is the sum of the Journal Lines of
its receivable or payable account that name the document as their source. The
Worker stores no paid amount and no payment status. A payment, a credit, a
write-off, and the use of a customer credit are each one Journal Entry with
such a line. A reversal of that entry returns the balance due.
A manual Journal Entry with the source `invoice`, `bill`, or
`customer_credit` also changes a balance, so it needs the Accountant role.
The credits of an Invoice together stay within its subtotal and its tax.
[Receivables implementation](../../src/receivables.ts)
[Bill implementation](../../src/bills.ts)

The stored status of a document changes only with its own entries: the issue
or approval, and the void. The Worker reverses those entries only through the
document, so the status agrees with the Journal. `settlement` in a read is
computed: open, partial, or settled.

The part of a customer payment above the balance due goes to the customer
credit account of the Books, on a line that names the Contact. The credit of
a customer is the sum of those lines.

Cash-basis reports read the same lines: each payment counts a share of the
lines of its document.
[Cash-basis reports](./cash-basis-reports.md)

The aging reports and two close checks compare the control accounts with the
documents. A line of a receivable or payable account with no document shows
as an unlinked balance.

The Worker reads the balance due before it posts a payment. Two payments of
one document at the same time can post more than the balance due. The aging
report shows the result as a negative balance. A guard in the posting batch
is later work.
[Accounting scenarios](../accounting-scenarios.md#settle-an-invoice-in-parts)
