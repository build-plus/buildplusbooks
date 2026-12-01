# Write-offs against an allowance for credit losses

Status: Accepted.

`write_off_invoice` takes one of two accounts. With `allowanceAccountId`, it
debits the allowance for credit losses, an Asset account with a credit
balance, and posts no expense. With `expenseAccountId`, it debits an Expense
account on the posting date, as before. The Books choose the method.
[Receivables implementation](../../src/receivables.ts)
[Document balances from the Journal](./document-balances.md)

## The problem

The tool took only an Expense account. That is the direct write-off method:
the loss is an expense on the day the owner gives up on the Invoice, which can
be a year after the revenue. The Worker refused the allowance account, so
Books that keep an allowance had to write off with a manual entry and lost the
checks of the tool.

## The principle

- ASC 326-20 (Financial Instruments—Credit Losses, Measured at Amortized
  Cost) applies to trade receivables. Since ASU 2016-13 took effect for each
  entity in fiscal years that begin after December 15, 2022, an entity
  estimates the credit losses that it expects over the life of its
  receivables.
- ASC 326-20-30-1: the allowance for credit losses is a valuation account. The
  Balance Sheet deducts it from the receivables, so they show the amount that
  the entity expects to collect. A change of the estimate is credit loss
  expense in net income.
- ASC 326-20-35-8: a write-off is a deduction from the allowance, in the
  period in which the entity finds the receivable uncollectible. The loss
  itself was an expense when the entity estimated it.
- The direct write-off method is not the method of the Codification. An
  entity can use it when the difference from the allowance method is not
  material. United States tax returns use it: a deduction for a bad debt
  comes with the specific debt that became worthless (IRC §166).

## The decision

1. **The allowance is an Asset account with the normal balance credit.** The
   chart has no contra class. The Balance Sheet adds up the Asset accounts
   with their signs, so total assets are the receivables less the allowance.
2. **`write_off_invoice` takes `allowanceAccountId` or `expenseAccountId`,
   and one of them.** `allowanceAccountId` names an Asset account that is not
   the receivable account of the Invoice. `expenseAccountId` names an Expense
   account. Either way the entry credits the receivable, names the Invoice,
   and lowers its balance due.
3. **The estimate is a manual entry.** An accountant posts a debit to the
   credit loss Expense account and a credit to the allowance when the
   estimate changes, at least at each year end. The Worker does not estimate
   credit losses. The estimate needs judgment about each customer and the
   aging report: `get_receivables_aging` gives the amounts by days past due.
4. **A recovery reverses the write-off.** `reverse_journal_entry` on the
   write-off entry returns the balance due and the allowance, and the payment
   then posts as usual. ASC 326-20-35-8 records a recovery when it is
   received.
5. **The role stays accountant.** A write-off gives up an asset.

## The cash basis

On the cash basis a write-off counts for nothing with either method: the
revenue was never received. The entry of the estimate is a manual entry, so
it counts as posted on both bases. Books that file on the cash basis and keep
no GAAP statements have no use for an allowance: they use `expenseAccountId`
or leave the estimate out.
[Cash-basis reports](./cash-basis-reports.md)

## What the Worker does not do

It does not check that the allowance covers a write-off. A write-off above
the allowance leaves the allowance with a debit balance until the next
estimate, and the Balance Sheet shows it. It keeps no allowance for each
customer and no aging percentages.
