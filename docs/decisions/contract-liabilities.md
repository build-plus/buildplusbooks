# Invoice Lines that defer revenue

Status: Accepted.

An Invoice Line credits a Revenue account or a Liability account. A line for
goods or work that the customer has at the issue date names a Revenue
account, as before. A line that the customer is billed for first names a
Liability account, such as Deferred Revenue. The issue then posts no revenue
for that line. A Journal Entry moves each part to Revenue as it is earned.
[Invoice implementation](../../src/documents.ts)
[Document balances from the Journal](./document-balances.md)

## The problem

Each Invoice Line had to name a Revenue account, so `issue_invoice` posted
the whole Invoice as revenue on the issue date. An Invoice is a request for
payment. It is not evidence that the work is done. A year of support billed
in January was twelve months of revenue in January, and the Books needed a
manual entry for each such Invoice to take it out again.

## The principle

ASC 606 (Revenue from Contracts with Customers) separates the right to bill
from the revenue.

- ASC 606-10-25-23: an entity recognizes revenue when, or as, it satisfies a
  performance obligation by transferring a promised good or service to the
  customer. ASC 606-10-25-27 gives the cases in which an obligation is
  satisfied over time, such as a service that the customer receives and
  consumes as the entity performs.
- ASC 606-10-45-2: when the customer pays, or the payment is due, before the
  entity transfers the good or service, the entity presents a contract
  liability. Deferred revenue and customer deposits are contract liabilities.
- ASC 606-10-45-4: a receivable is a right to consideration that is
  unconditional, so that only time has to pass before the payment is due. An
  issued Invoice with a due date is a receivable also when the work is still
  to do.
- ASC 606-10-32-2A: an entity can leave sales taxes that it collects for a
  government out of the transaction price. The Worker does: the tax of an
  Invoice goes to the tax payable account, never to Revenue.

## The decision

1. **`revenueAccountId` of an Invoice Line names a Revenue account or a
   Liability account.** The name of the field stays, since it is the account
   that the revenue of the line reaches. The payable, tax payable, and
   customer credit accounts of the Books are refused: Bills, Invoices, and
   payments keep their balances.
2. **The issue posts the line to that account.** The receivable and the tax
   post as before. The Invoice total, the balance due, and the aging reports
   do not change with the account of a line.
3. **Recognition is a Journal Entry.** As the entity performs, a bookkeeper
   posts a debit to the Liability account and a credit to the Revenue
   account, with the Contact of the Invoice, on the date the part is earned.
   The Worker keeps no schedule and posts no entry on its own. When to
   recognize depends on the contract: on a date, by the month, or by a
   measure of progress (ASC 606-10-25-31).
4. **`credit_invoice` takes the account of a line.** A credit of work that is
   not done yet names the Liability account and lowers the liability. A
   credit of earned revenue names the Revenue account.
5. **A deposit with no Invoice stays a customer credit.** An overpayment of an
   Invoice goes to the customer credit account, as before.

## The cash basis

On the cash basis a payment counts each line of its Invoice in the account of
the line. A line on a Liability account counts as a liability when it is
paid, and as revenue on the date of its recognition entry. That is later
than the receipt. An owner who files on the cash basis reports an advance
payment as income when it is received, so Books that file on the cash basis
put such a line on a Revenue account.
[Cash-basis reports](./cash-basis-reports.md)

## What the Worker does not do

It does not identify the performance obligations of a contract, allocate the
transaction price to them, or estimate variable consideration (ASC
606-10-25-14, 606-10-32-28, 606-10-32-5). It does not present a contract
asset for work that is done and not yet billed: post unbilled revenue with a
Journal Entry to an Asset account. The disclosures of ASC 606-10-50 are for
the preparer of the statements.
