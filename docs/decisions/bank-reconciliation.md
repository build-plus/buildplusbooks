# Bank reconciliation

Status: Accepted.

A reconciliation compares the balance on a bank or card statement with the
Ledger balance of the account on the statement date. It gives an account of
the whole difference, so an agent cannot skip a statement row, post one twice,
or match the wrong one without a sign in the result.
[Reconciliation implementation](../../src/reconcile.ts)
[Schema and triggers](../../migrations/0003_bank_reconciliation.sql)

A statement balance is a permanent record of the closing balance of a statement
on its date, with an optional opening balance at the start of the statement. It
uses the sign of the Ledger, debit positive, and names the grant that recorded
it. A correction is a new record. The latest record of a date counts, and the
reconciliation warns that the value changed.

The statement rows are the imported rows of the bank CSV import. The
difference, the statement balance less the ledger balance, has four parts that
add up to it:

- The outstanding lines: posted lines of the account through the date with no
  statement row through the date. They count against the difference.
- The statement rows through the date whose journal line is dated after the
  date, or whose entry was reversed.
- The statement rows missing from the import: the statement movement less the
  movement of the imported rows.
- The opening difference at the start of the reconciliation.

A reconciliation starts from the previous completed reconciliation of the
account. Its statement balance is the opening, and its outstanding lines stay
listed until a statement row clears them. Lines before the start that were not
outstanding are part of the opening, unless they posted after that
reconciliation. The first reconciliation starts from the opening balance of the
statement. With neither, it starts from the first entry of the account.

A reconciliation writes nothing until a bookkeeper completes it. It completes
only when the three parts other than the outstanding lines are zero, so
the difference is the outstanding lines alone. The database checks that sum
when it stores the record. Warnings for a possible duplicate, a possible wrong
match, duplicate statement rows, and a changed statement balance need an
explicit acceptance, which the record keeps.

A completed reconciliation is permanent. It keeps the counts of the posted
lines and the statement rows of the account through its date. When a count
changes, the reconciliation is stale. Only the latest reconciliation of an
account can reopen, with a reason and the accountant role, as for a period
close. A reconciliation in a closed period reopens after the period reopens.

An account is marked to reconcile with `reconcile` in the chart of accounts.
Only an Asset or Liability account can have it. A save of the chart that leaves
it out keeps its value, so a rename does not turn off the close check. The
close check `bank_accounts_reconciled` fails for each marked account with no
reconciliation on or after the period end that is not stale. A close can
accept the failed check, as for the other checks.
[Period close](./period-close.md)
[Accounting scenarios](../accounting-scenarios.md#reconcile-a-bank-account)

A statement row cannot change, so a wrong match stays. The reconciliation shows
it, and the fix is a note when the amounts agree. A row whose entry was
reversed cannot be imported again. A way to move a statement row to another
line is later work.
