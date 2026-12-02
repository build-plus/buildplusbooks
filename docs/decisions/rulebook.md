# Unified scenario rulebook and automated close

Status: Accepted.

Custom accounting scenarios are the single rulebook of a set of Books. Rather
than splitting confirmed policy across separate coding-rule tables, account
flags, or close settings, every rule that guards, codes, or reviews the Books
lives in `accounting_scenarios` with one save tool
(`upsert_accounting_scenario`), one revision table, one run history, and one
browser view (`/ledger/scenarios`).
[Scenarios implementation](../../src/scenarios.ts) ·
[Statement matcher](../../src/statement-match.ts) ·
[Coding suggestions](../../src/coding-suggestions.ts) ·
[Review checks](../../src/review-checks.ts) ·
[Migration](../../migrations/0025_automated_close.sql)

## Check identity, severity, and lifecycle

Every scenario check carries three rulebook fields:

- `key`: a stable lowercase identifier (`[a-z0-9-]`, up to 64 characters)
  unique within its scenario. Required on coding rules (`statement_rule` with
  `code`) and on the five review check kinds. Checks saved before keys
  existed continue to read and are named `#<index>`. Everywhere across
  imports, statement rows, and close items, a rule is identified as
  `<scenarioId>/<key>`.
- `severity`: `blocking` (default), `review`, or `info`. Defaulting to
  `blocking` ensures upgrades change no existing close behavior.
- `active`: `true` by default. Checks are never erased from revision history;
  deactivating a check stops it from running, coding, or flagging while
  preserving past revisions and provenance.

## Shared statement matching and payee keys

`statement_rule` covers one `accountId` or several `accountIds` using a shared
`match` specification (`src/statement-match.ts`) with ANDed fields
(`descriptionIncludes`, `descriptionExcludes`, `payeeKeys`, `direction`,
`amount`, `from`/`to`, `dayOfMonth` where `31` matches the last day of a short
month, `sources`) and ORed `any` groups. Every match requires at least one
narrowing field, and regular expressions are excluded so no rule can degrade
query latency.

The same specification compiles two ways: a JavaScript predicate for import
previews and a SQLite `WHERE` clause for scenario checks. For `payeeKeys`,
SQL prefilters on the first word of each key and the Worker refines candidates
using the exact `payeeKey()` function.

`payeeKey(description)` normalizes ASCII uppercase to lowercase, splits on
non-alphanumeric characters, removes purely numeric tokens and 4+-digit
reference codes (falling back to raw tokens if none remain), and keeps the
first three words. Because every retained word is an exact substring of the
lowercased description, the SQL prefilter has zero false negatives. Keeping
the key behind one function and returning `evidence` on every suggestion lets
an external agent or plugin matcher supersede it later without a schema change.

## Coding rules and import tiers

A `statement_rule` check can include a `code` block (`offsetAccountId` or a
2–10 line `split` with percentages and exactly one `remainder: true` line,
plus optional `contactId`, `coding`, `memo` with `{description}`, `priority`
`0`–`1000`, and `autoPost`). Because `code` and `allowedAccountIds` live on
the same check (with `allowedAccountIds` defaulting to the accounts of
`code`), what the importer posts and what the close verifies cannot drift
apart. Saving refuses control accounts (`receivable`, `payable`,
`customer_credit`) and the statement account itself as counterparts, and
verifies referenced accounts, contacts, and coding dimension values.

`import_bank_csv` preview computes a deterministic `suggestion` and tier for
each `ready`, `reversed_transaction`, and `possible_match` row:

1. `match`: an unmatched Journal Line candidate exists.
2. `rule`: lowest-priority active coding check matches with no conflicting
   same-priority coding check and no covering `statement_rule` forbidding its
   accounts.
3. `history_high`: no coding rule, and at least three live, non-reversed,
   two-line statement rows of the same account and payee key in the prior 12
   months (following replaced rows and reclasses) all went to one account.
4. `history_medium`: no coding rule, and 1–2 agreeing rows or at least 2/3 of
   3+ rows went to one account.
5. `needs_review`: everything else, plus conflicts, always accompanied by
   `evidence`.

In post mode, `acceptSuggestion` recomputes the suggestion and refuses the row
(returning the current suggestion) if its tier, rule, or lines changed. Posted
rows record `rule_scenario_id`, `rule_key`, `rule_revision`, and `coding_tier`
immutably on `bank_import_rows` so the Ledger shows which rule revision or
tier posted each entry.

## Period-relative review checks, flux, and dry runs

Five review check kinds evaluate one period (`[periodStart, periodEnd]`):

- `large_entries`: entries with a line in scope at or above `amount` (default
  manual entries). Entries already reviewed in `journal_entry_reviews` are
  satisfied so dual control and `large_entries` share one review.
- `new_counterpart`: contact/account pairs in scope not seen in the contact's
  lookback entries (default 12 months, `minRows: 3`), using the partial index
  `journal_entry_contact`.
- `unusual_balance`: accounts in scope whose balance at `periodEnd` has the
  sign opposite to `normal_balance` (contra accounts pass naturally).
- `clearing_account`: listed accounts whose balance exceeds `tolerance` or has
  not stood at zero within `maxAgeDays`, returning up to 50 lines since the
  balance last stood at zero.
- `flux`: accounts in scope whose normal-sign activity moved by at least
  `amount` and `percent` from the prior period (calendar-month shifted for
  full month ranges, day-count shifted otherwise; passes on the first close).

Each kind executes at most one SQL query across all checks of that kind in a
run, keeping Workers Free D1 statement counts low even with many scoped checks.
`upsert_accounting_scenario` accepts `dryRun: true` to validate and preview
added or changed checks against the last 12 months of rows (including coding
overlaps) and against the last closed and open periods without writing.

## Per-item acknowledgments

Failing `review` checks fold into `review_items` on the close. Each item
carries a stable `key` and an amount `fingerprint`. `acknowledge_close_items`
(accountant) appends a per-item explanation (10–2,000 characters) to the
append-only `close_acknowledgments` table. Blanket `acceptFailedChecks` cannot
bypass `review_items` (enforced in both the Worker and the database trigger
`period_close_review_required`). If a late entry changes an item's amounts,
its fingerprint changes and the acknowledgment becomes `stale` until
re-acknowledged; changing only scenario thresholds leaves the acknowledgment
current. Under dual control, a grant cannot acknowledge an item whose entry
(or an entry of that account item) it posted.
