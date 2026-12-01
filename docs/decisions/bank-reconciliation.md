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
difference, the statement balance less the ledger balance, has parts that
add up to it:

- The outstanding lines: posted lines of the account through the date with no
  statement row through the date. They count against the difference.
- The statement rows through the date whose journal line is dated after the
  date, or whose entry was reversed.
- The rows of the statement file that are not imported, by name, when the
  call gives the file. A row that the bank changed counts as its change.
- The statement rows missing from the import: the statement movement that the
  imported rows and the rows of the file do not explain.
- The opening difference at the start of the reconciliation.

A reconciliation starts from the previous completed reconciliation of the
account. Its statement balance is the opening, and its outstanding lines stay
listed until a statement row clears them. It keeps the latest entry number,
the latest statement row, and the latest duplicate record at its completion.
Statement rows are numbered in the order they link, so the next
reconciliation knows each line and row that came after. A bank correction or
a row imported again after it, for a row dated before the start, nets to zero
once the Journal has the reversal of the old entry and the new entry. A line
dated before the start that posted after it is outstanding, with a warning.
The first reconciliation starts from the opening balance of the statement,
or with none from the start day and opening balance of the account.
Lines before its start with no statement row are part of the opening, except
a line whose statement row is dated after the reconciliation date, and the
lines of the entries that the caller names as outstanding at the start. The
importer offers a line that waits at the latest reconciliation as a match at
any date, so a check that clears weeks later links to its line. With
neither, it starts from the first entry of the account.
[Statement row order](../../migrations/0004_statement_row_order.sql)

A reconciliation writes nothing until a bookkeeper completes it. It completes
only when the three parts other than the outstanding lines are zero, so
the difference is the outstanding lines alone. The database checks that sum
when it stores the record. Warnings for a possible duplicate, a possible wrong
match, duplicate statement rows, and a changed statement balance need an
explicit acceptance, which the record keeps.

A completed reconciliation is permanent. It is stale when something dated
through its date changes after it: a posted line, a statement row that links,
is replaced, or is recorded as a duplicate, or a new value of its statement
balance. Only the latest reconciliation of an
account can reopen, with a reason and the accountant role, as for a period
close. A reconciliation in a closed period reopens after the period reopens.

An account is marked to reconcile with `reconcile` in the chart of accounts.
Only an Asset or Liability account can have it. A save of the chart that leaves
it out keeps its value, so a rename does not turn off the close check. An
account can also have a start day, `reconcileFrom`, and the bank balance at the
start of that day, `reconcileOpeningBalance`, which defaults to 0. A close of a
period that ends before the start day needs no reconciliation of the account,
so an account that opens in March does not block the close of January. The
start of an active reconciliation that uses it stays fixed until that
reconciliation reopens. The
close check `bank_accounts_reconciled` fails for each marked account with no
reconciliation that covers the period end: one that starts on or before the
day after it, ends on or after it, and that nothing dated through the period
end changed after. A statement that spans the period end, such as a card
statement from January 15 to February 14, covers the January close while
nothing dated through January 31 changes. The close checks the bank accounts
again in the statement that writes the close record. A close can accept the failed
check, as for the other checks.
[Period close](./period-close.md)
[Accounting scenarios](../accounting-scenarios.md#reconcile-a-bank-account)

A statement row cannot change. After a reversal of its entry, the importer
links the row again with a new row that replaces it. That also moves a wrong
match: reverse the matched entry, import the row again, and match it to the
right line. A row imported twice, such as one transaction in two overlapping
exports, gets a permanent duplicate record after a reversal of its entry. The
row then leaves the statement, and the importer shows it as posted with the
other row.
