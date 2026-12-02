# Period close

Status: Accepted.

A period close locks the Journal through a date. The closed-through date is
the latest period end with a close record that has no reopen. No Journal Entry
posts on or before that date. A database trigger enforces the lock for each
posting, with or without the Worker. An event that arrives later posts in the
open period and keeps its original date as the event date.
[Schema and triggers](../../migrations/0001_schema.sql)
[Close implementation](../../src/close.ts)

A close posts no closing entry. The Balance Sheet computes cumulative profit
from the Revenue and Expense lines and reports it in Equity once. The
Revenue and Expense accounts keep their history for each P&L range. The
trial balance shows them for one fiscal year, with the profit of the earlier
years as retained earnings.
[Trial balance by fiscal year](./trial-balance.md)

A period closes after it ends in the time zone of the Books. The Worker makes
that comparison. The database trigger has no time zone data, so it refuses
only a period end that has ended in no time zone. Each close ends after the close before
it. The period end can be any date, so the owner can close by month, quarter,
or year. Before a close, the Worker checks that the Journal balances, that no
draft Invoice or Bill has a date in the period, and that the lines of a
receivable or payable account with no Invoice or Bill as their source net to
zero. It also checks that each account marked to reconcile has a
reconciliation on or after the period end that is not stale, unless the
reconciliation of the account starts after the period end. It runs each active
custom scenario of the Books and folds check results by severity into three
close checks: `scenarios_pass` (`blocking`, failing scenario IDs and rule
keys), `review_items` (`review`, every failing item with its latest
acknowledgment), and `scenario_info` (`info`, failing info checks). With
document storage, `documents_verified` also runs with severity `info` (older
close records written with `review: true` and no `severity` normalize to
`info` on read, and all other legacy checks normalize to `blocking`). The close
record keeps each check, its failing items (up to 500), and each scenario keeps
a run record of the close.

A failed `blocking` check stops the close unless the request sets
`acceptFailedChecks` and gives its reason in `note`. No close accepts a Journal
that does not balance. A failed `review` check (`review_items`) always stops
the close until an accountant acknowledges each item individually with
`acknowledge_close_items`: `acceptFailedChecks` never covers review items
(enforced by both the Worker and a database trigger). Acknowledgments are
append-only in `close_acknowledgments` and carry an item fingerprint so a late
entry that changes the item's amounts marks the acknowledgment stale, while a
threshold change alone does not. `info` checks never stop a close.
`get_close_status` reports `checksPass` (`blocking`),
`acknowledgedChecksPass` (`review`), and `infoChecksPass` (`info`, with
`reviewChecksPass` kept one release as a deprecated alias). With the
`dualControl` setting, the close also checks that each manual entry of the
period has a review by a grant that did not post it, a grant cannot acknowledge
a review item whose entry (or an entry of that account item) it posted, and a
close over a failed blocking check needs an owner. The close record keeps the
result of each check, each review item and its acknowledgment note, the Balance
Sheet totals at the period end, and the profit of the period.
[Bank reconciliation](./bank-reconciliation.md) ·
[Unified scenario rulebook](./rulebook.md) ·
[Custom accounting scenarios](../guide.md#custom-accounting-scenarios)

Only the latest close can reopen, and a reopen needs a reason. The record
stays with the time and reason of the reopen, and existing
`close_acknowledgments` for that period end remain so a subsequent close reuses
every acknowledgment whose fingerprint still matches. The next close writes a
new record, so the records show each change to a closed period. A close record
cannot be deleted or changed in another way.

An agent with the accountant role closes and reopens on the owner's request.
Each close and reopen records its access grant. A scheduled automatic
close is later work.
[Accounting scenarios](../accounting-scenarios.md#close-a-period)

The lock, the check record, and the reopen of the latest close follow the
monthly close of the Build Plus unified accounting release. That release also
checks bank accounts and payments in transit. Build Plus Books has no bank
connection, so it checks the bank accounts against the statement balances that
an agent records, and lists the payments in transit as outstanding lines.
