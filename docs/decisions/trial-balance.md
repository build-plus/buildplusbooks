# Trial balance by fiscal year

Status: Accepted.

The trial balance shows each Revenue and Expense account with its balance for
the fiscal year of the cutoff. It shows the profit of the earlier fiscal years
in one `Retained earnings` row. Asset, Liability, and Equity accounts show
their balance from the first entry through the cutoff, as before. The debit
total still equals the credit total.
[Trial balance](../../src/core.ts)
[Period close](./period-close.md)

## The problem

A close posts no closing entry, so the Revenue and Expense accounts of the
Journal never return to zero. A trial balance that adds up each account from
the first entry shows the revenue of every year in one amount. In the second
year of a set of Books, that amount is not the revenue of any period, and the
profit of the earlier years is in no row. A tax preparer who loads that trial
balance reads the revenue of two years as the revenue of one.

## The principle

A trial balance is a working paper. The Codification has no rule for its
layout. The rule comes from the statements that a preparer builds from it.

- Revenues and expenses are flows of a period, and equity is the residual
  interest at a date. FASB Concepts Statement No. 8, Chapter 4, *Elements of
  Financial Statements*, defines them this way and requires that the
  statements articulate: the profit of the period is the change in equity
  that the Balance Sheet shows.
- ASC 220-10 (Income Statement—Reporting Comprehensive Income) presents the
  income of a period. An income statement account in a trial balance is the
  input to that statement, so it holds one fiscal year.
- ASC 505-10 (Equity) presents retained earnings as a part of equity. The
  profit of closed years is retained earnings, not revenue.

The usual way to get there is a closing entry at each year end. The Worker
gets there by computation, which gives the same trial balance as Books that
post the entry.

## The decision

1. **The Journal keeps no closing entry.** The period close decision stays. A
   closing entry would put a second kind of entry in the Revenue and Expense
   accounts, and each P&L range would have to leave it out.
2. **`get_trial_balance` and the trial balance CSV report the fiscal year.**
   Each Revenue and Expense account has its balance from the first day of the
   fiscal year of `asOf` through `asOf`. The result names that day as
   `fiscalYearStart`.
3. **Retained earnings is one computed row.** It is the profit from the first
   entry to the day before `fiscalYearStart`. It is the `retainedEarnings` of
   the Balance Sheet of the same date. The result has it as `retainedEarnings`
   with a debit and a credit, apart from `accounts`, because it is not an
   account of the chart and has no account ledger. The CSV has it as a row
   with the type `retained_earnings`.
4. **The general ledger keeps the balance of each account from the first
   entry.** It is the list of the lines of each account, and its opening
   balance of a Revenue account is the sum of the lines before the range. The
   year-end package checks it against the Journal, not against the trial
   balance rows of the Revenue and Expense accounts.
5. **The fiscal year comes from the Books settings.** A change of
   `fiscalYearStartMonth` moves the split between the year and the retained
   earnings of each date. The change log records the change.

## What it means for a reader

- In the first fiscal year of the Books, the trial balance is the same as
  before, and `retainedEarnings` is zero.
- The profit of the year is the credit total less the debit total of the
  Revenue and Expense rows. It equals `netProfit` of the P&L of the fiscal
  year and `currentYearEarnings` of the Balance Sheet.
- An entry that an accountant posts to an Equity account, such as a dividend
  or a draw, is in that account. It is not in the `Retained earnings` row.
