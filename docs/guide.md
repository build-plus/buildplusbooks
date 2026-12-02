# Build Plus Books guide

Setup and deployment are in the [project README](../README.md).

A double-entry ledger that runs in your Cloudflare account. Each set of Books
has one Worker URL and one D1 database. Agents set up the Books, post entries,
work with customer Invoices, supplier Bills, and Contacts, import bank CSVs,
run reports, and close periods. Each person and agent has its own access with
a role, and each entry records who posted it. The browser shows posted records in a
Ledger that does not edit records: the Journal and each Ledger Account as a
sheet, and the Invoices, Payables, and Contacts. See [the browser Ledger](#the-browser-ledger).

The Journal is append-only. A posted Journal Entry has a permanent entry
number, and no tool deletes it or edits its accounts, amounts, dates, or
sources. A correction is a reversal with its own date. Coding is the one part
of a posted entry that can change: `recode_journal_entry` changes it in the
open period, and the entry keeps a record of each change and who made it.
Database triggers refuse any other change to a posted record, also for a
statement that does not go through the Worker.

## Product workflows

1. **Take a bank CSV from import to bookkeeper review.** Ask Claude Code or
   another agent to preview one month of transactions. Review the proposed
   accounts and possible duplicates, then ask the agent to post the rows you
   approve and run the P&L, balance sheet, and trial balance. Give your
   bookkeeper a Viewer grant so they can open the Journal, see who posted
   each entry, and check it against its source. An Accountant can lock the
   period after review. At the year end, download the year-end package for
   your tax preparer.
   [Bank CSV import](#import-a-bank-csv)
   [Export the Books](#export-the-books)
   [Receipt example](./accounting-scenarios.md#collect-the-invoice)

2. **Work out which projects make money.** Add a Project dimension and ask
   your agent to apply your coding rules when it posts income and costs.
   Review the project codes on the posted Journal Lines. Ask for the P&L
   grouped by Project: each project is a column, lines with no project are
   in an Uncoded column, and the total is the ordinary P&L. Each column
   names the filter that lists its lines in the account ledger.
   [Chart and dimensions](#example-settings-and-chart)
   [Reports](#reports)

3. **Change agents and keep the same Books.** Revoke the old agent's grant and
   give the next agent its own grant. Ask it to run the same reports for a
   closed month and compare the totals. Keep a D1 export so you can restore
   the Books if you need to move or recover the deployment. The local test
   checks that the export restores in SQLite. Verification against a fresh
   Cloudflare D1 database is planned.
   [Access and roles](#access-and-roles)
   [Back up and restore](#back-up-and-restore)

## Example settings and chart

`configure_books` accepts a partial change after setup. Choose your own stable
account IDs. Each Journal Line references one of those IDs. A name can change.
The account class stays fixed after its first posting. The currency and its
scale stay fixed after the first posting.

Each account in `accounts` is added or replaced as a whole, and other accounts
stay. The exceptions are `section`, `cashFlow`, `reconcile`, `reconcileFrom`, and
`reconcileOpeningBalance`: an account that leaves one out keeps its value.

`section` puts an account in a part of its statement. An Asset account is
`cash`, `current`, or `noncurrent`. A Liability account is `current` or
`noncurrent`. A Revenue account is `operating` or `other`. An Expense account
is `cost_of_sales`, `operating`, or `other`. With no section, an Asset or
Liability account is current and a Revenue or Expense account is operating.
The statement of cash flows needs at least one `cash` account. `cashFlow`
(`operating`, `investing`, or `financing`) names the activity of an Asset,
Liability, or Equity account in that statement when the section does not
give it, such as `operating` for accumulated depreciation. `null` removes
either one. Both can change after the account is in use. See the
[statements decision](./decisions/financial-statements.md).
 Set
`"reconcile": true` on a bank or card account to require a current
reconciliation of it before each close. Set `reconcileFrom` to the day the
reconciliation of the account starts, such as the day the account opens, and
`reconcileOpeningBalance` to the bank balance at the start of that day in minor
units. The balance defaults to 0. A close of a period that ends before
`reconcileFrom` needs no reconciliation of the account. `null` removes the
day. Neither changes while a reconciliation that starts from them is active:
reopen it first. See
[Reconcile a bank account](#reconcile-a-bank-account). `removeAccounts` takes an account
out of the chart, such as one added by mistake, when nothing uses it: no
Journal Line, statement row, statement balance, or reconciliation, no
Invoice, Bill, or line of one, no control account setting, no required coding
rule, and no custom scenario. Otherwise the call is refused with what uses
the account, and nothing changes. An account in use stays in the chart: rename
it and post no more to it. `dimensions` adds dimensions and coding
values and removes none. `requiredCoding` replaces the full list of rules.
`business` replaces the business details as a whole.

```json
{
  "name": "Example Books",
  "currency": "USD",
  "currencyScale": 2,
  "timeZone": "America/New_York",
  "fiscalYearStartMonth": 1,
  "business": {
    "legalName": "Example Company LLC",
    "address": { "line1": "10 Main Street", "city": "Albany", "region": "NY", "postalCode": "12207", "country": "US" },
    "taxRegistrationNumber": "00-0000000"
  },
  "receivableAccountId": "receivables",
  "taxPayableAccountId": "sales-tax",
  "payableAccountId": "payables",
  "customerCreditAccountId": "customer-credits",
  "accounts": [
    { "id": "cash", "name": "Checking", "normalBalance": "debit", "classification": "asset", "section": "cash" },
    { "id": "receivables", "name": "Receivables", "normalBalance": "debit", "classification": "asset" },
    { "id": "sales-tax", "name": "Sales Tax Payable", "normalBalance": "credit", "classification": "liability" },
    { "id": "payables", "name": "Payables", "normalBalance": "credit", "classification": "liability" },
    { "id": "customer-credits", "name": "Customer Credits", "normalBalance": "credit", "classification": "liability" },
    { "id": "capital", "name": "Owner Capital", "normalBalance": "credit", "classification": "equity" },
    { "id": "sales", "name": "Sales", "normalBalance": "credit", "classification": "revenue" },
    { "id": "supplies", "name": "Supplies", "normalBalance": "debit", "classification": "expense" },
    { "id": "bad-debt", "name": "Bad Debt", "normalBalance": "debit", "classification": "expense" }
  ]
}
```

The time zone gives the current day of the Books. A period can close after
its last day ends in that time zone. Posting dates are calendar dates, so the
time zone changes no report. The fiscal year start splits the profit on the
Balance Sheet into retained earnings and the earnings of the fiscal year. An
issued Invoice keeps the name and business details of its issue date as its
seller. The Books keep no entity type or tax filing status.

## Access and roles

`LEDGER_AGENT_TOKEN` is the owner token of the deployment. Use it to grant
access to each other person and agent, so each one has its own grant. A grant
names a person or an agent and gives one role. An agent works with the token
of its grant. A person [signs in to the browser](#sign-in-to-the-browser)
with a passkey, and works as their grant.

| Role | Can do |
| --- | --- |
| `viewer` | Read the Journal, the documents, and the reports. Open the browser Ledger. |
| `bookkeeper` | Also post and reverse entries, save Contacts, work with Invoices and Bills, record payments and credits, and import bank CSVs. |
| `accountant` | Also change the Books settings and chart, close and reopen periods, write off Invoices, review entries, and post a manual entry with the source `invoice`, `bill`, or `customer_credit` or with a line on the receivable, payable, or customer credit account of the Books. |
| `owner` | Also grant and revoke access, read the access records, and turn `dualControl` and `productFeedback` on and off. |

`grant_access` returns the token of the new grant once. The Worker keeps its
hash. Use it for an agent, and for a person who works through a tool with a
token, such as the CLI. `invite_person` makes the grant of a person who signs
in to the browser, and returns an invite link in place of a token.
`revoke_access` ends the access with a reason, and with it the browser
sessions of the grant and an invite that no one has opened. `list_access`
shows each grant and revoke with its time and its owner, the person who signs
in to each grant, and the open invites. No tool deletes a grant, and the
database refuses a change to one. The records hold grants and revokes, not
each read.

Each Journal Entry records the grant that posted it, and each close and
reopen records its grant. The database also checks the role at each posting
and close. To replace the owner token, change the Worker secret. Browser
sessions and passkeys do not depend on it. Without `LEDGER_TAX_KEY`, the Worker encrypts
tax registration numbers with a key derived from the owner token, and a number
saved that way cannot be read after the owner token changes. Its last four
characters still show. `get_books_config` returns `taxIds`: how many numbers
are stored, how many depend on the owner token, and a warning while any does.

Before you replace the owner token of Books with such numbers:

1. Set the `LEDGER_TAX_KEY` secret to 32 random bytes in base64
   (`openssl rand -base64 32`), keep a backup of it, and deploy.
2. Call `reencrypt_tax_ids` with the owner token. It encrypts each number
   again with `LEDGER_TAX_KEY` and counts the ones that no secret opens.
3. When `taxIds.withOwnerToken` is 0, replace the owner token.

An issued Invoice keeps the encrypted copy of its issue. No tool reads that
copy.

### MCP connections

Copy your Books endpoint from **Settings** > **MCP** and follow the setup
steps for your client. Sign in to the Books and check the client name and
callback address before you approve the connection. Approving a client needs a
passkey check within the last 10 minutes for accounts with a passkey and for
owners (or a fresh sign-in within 10 minutes for a non-owner who signs in with
email codes only). Each client acts under your current grant and records writes
under your name. Under dual control, entries posted through your OAuth client
count as posted by your grant and need a different grant to review or
reconcile; create a separate agent grant with `grant_access` when you want
distinct agent attribution. Use **Settings** > **Access** to manage grants and
invites.

An OAuth connection lasts up to 30 days. To end it sooner, choose
**Disconnect** in **Settings** > **MCP**, or **Sign out everywhere** in
**Settings** > **Sign-in**. Revoking or changing a person’s grant also ends its
connections. An owner can turn off OAuth for the entire deployment (recorded in
the change log), which disconnects all clients. Connecting again needs a new
approval. The deployment continues to accept bearer tokens for scripts.

OAuth uses the existing Worker and D1 database. Update an existing deployment
with the normal [deploy command](../README.md#deploy-to-cloudflare) to apply
the migration. Clients use dynamic registration. If a cached registration
has expired, remove and add the server in the client to register again.

## Agent tools

- Access: `get_my_access`, `list_access`, `invite_person`, `change_role`, `grant_access`, `revoke_access`.
- Settings: `get_books_config({view: "summary"})` for settings and close
  status. The default full view also gives the chart and coding.
  `configure_books` sets up and updates the Books.
- Journal: `post_journal_entry`, `reverse_journal_entry`, `review_journal_entries`, `recode_journal_entry`, `list_journal_entries`,
  `get_journal_entry`.
- Contacts: `save_contact`, `get_contact`, `list_contacts`, `reencrypt_tax_ids`. A Contact is a customer or a
  supplier. A save replaces the contact details. The Worker encrypts a tax
  registration number and shows its last four characters. No tool returns the
  full number. The year-end package holds it for an owner or an accountant.
  Give a new Contact an `idempotencyKey`, as for a Journal Entry: a retry with
  the same key and details returns the first Contact and adds no second one.
- Invoices: `save_invoice`, `get_invoice`, `list_invoices`, `issue_invoice`,
  `void_invoice`, `record_invoice_payment`, `credit_invoice`,
  `apply_customer_credit`, `write_off_invoice`.
- Bills: `save_bill`, `get_bill`, `list_bills`, `approve_bill`, `void_bill`,
  `record_bill_payment`.
- Reports: `get_profit_and_loss({from,to})`, `get_balance_sheet({asOf})`,
  `get_cash_flow({from,to})`, `get_trial_balance({asOf})`,
  `get_account_ledger({accountId,from,to})`,
  `get_receivables_aging({asOf})`, `get_payables_aging({asOf})`. The P&L
  also groups by a dimension or by Contact and compares periods. The
  Balance Sheet compares dates. See [Reports](#reports).
- Exports: `export_csv`, `export_year_end_package`, `list_stored_exports`,
  `get_stored_export`. See [Export the Books](#export-the-books).
- Documents: `list_documents`, `get_document`, `create_upload`, `get_upload`,
  `list_uploads`, `link_document`, `verify_documents`, `hold_document`,
  `purge_document`. See [Documents](#documents).
- Scenarios: `upsert_accounting_scenario`, `list_accounting_scenarios`, and
  `run_accounting_scenarios` for one scenario or all of them. See [Custom accounting scenarios](#custom-accounting-scenarios).
- Bank: `import_bank_csv` previews, posts, matches, or corrects selected statement rows, and
  posts a row again after a reversal of its entry. `mark_duplicate_statement_row` records a row
  imported twice.
- Reconciliation: `record_statement_balance`, `reconcile_account`,
  `reopen_reconciliation`, `list_reconciliations`. See
  [Reconcile a bank account](#reconcile-a-bank-account).
- Close: `get_close_status`, `acknowledge_close_items`, `close_period`,
  `reopen_period`, `review_journal_entries`.
- Seals: `seal_journal` stores a hash of the entries posted after the latest
  seal, and `verify_journal` checks each seal against the entries. See
  [Seals of the Journal](./decisions/access-and-attribution.md#seals-of-the-journal).
- Changes: `list_changes` reads who changed a Contact, an Invoice, a Bill, the
  settings and chart, or a scenario, when, and the old and new values. Filter
  by record, grant, and UTC dates. `get_contact`, `get_invoice`, and
  `get_bill` return the changes of their record in `changes`. Postings are in
  the Journal.

Tool results use `structuredContent.result`. `list_contacts`, `list_invoices`,
`list_bills`, `list_journal_entries`, `list_changes`, and `get_account_ledger`
return `nextCursor` when more rows match. Pass it as `cursor` with the same
filters for the next page. Monetary amounts are signed integer
strings in minor units. Debits are positive and credits are negative. Use a
fresh idempotency key for a different Journal Entry. A reversal posts on its own
date, on or after the date of its original. A line with no source takes the
source of its entry. Report dates are inclusive. Each tool description gives
the role that it needs.

## Reports

Reports use inclusive dates. The Journal is accrual, and so is each report by
default. `get_profit_and_loss` and `get_balance_sheet` also take
`basis: "cash"`, described below. `get_profit_and_loss`
with only `from` and `to` is the ordinary P&L. Its optional parameters give
other views of the same lines. Each view keeps the ordinary totals at the top
of the result (`accounts`, `revenue`, `expenses`, `netProfit`) and adds up to
them.

| Parameters | Result |
| --- | --- |
| `groupBy: "dimension"`, `dimensionId` | A column for each value of the dimension and an Uncoded column for lines with no value. |
| `groupBy: "contact"` | A row in `contacts` for each Contact of the entries and an Unassigned row for entries with no Contact. Read revenue by customer and expenses by supplier from these rows. Invoices, Bills, and their payments and credits name their Contact. Give `contactId` to `post_journal_entry`, or to a bank CSV row posted to an offset account, for other entries. |
| `compareWith: [{from,to}, …]`, `difference` | A column for the `from`–`to` period and one for each compared period. `difference` adds, for each compared period, the `from`–`to` period minus that period. |
| `coding: {dimension: [values]}` | Only the lines with one of the values in each named dimension. `null` in the list selects lines with no value. Combines with each view. |
| `codingAsOf` | The coding as it was at a time instead of the current coding. A date means the end of that day in the time zone of the Books. |

`columns` describes each column, with its `label`, `kind`, and its revenue,
expense, and profit totals. The `amounts` of each account follow the order of
`columns`. Amounts show in the sign of the normal balance of the account, as
in the ordinary P&L. `groupBy` does not combine with `compareWith`: run the
grouped report once for each period.

```json
{ "from": "2026-11-01", "to": "2026-11-30", "groupBy": "dimension", "dimensionId": "project",
  "coding": { "department": ["East"] } }
```

Each column and Contact row has a `ledgerFilter`. Call `get_account_ledger`
with an account ID and that filter to list the lines behind the amount.
`get_account_ledger` takes the same `coding`, `codingAsOf`, and a `contactId`
(`null` for entries with no Contact).

Reports read the current coding, so a `recode_journal_entry` moves an amount
from one column to another and leaves the total. With `codingAsOf`, each line
shows the value it had at that time. An entry recorded after that time shows
the coding it was posted with. `codingAsOf` changes only the coding, never the
entries, dates, or amounts that a report includes.

The plain P&L, and each period of `compareWith`, gives the steps of a
multi-step statement from the section of each account: `operatingRevenue`,
`costOfSales`, `grossProfit`, `operatingExpenses`, `operatingIncome`,
`otherIncome`, and `otherExpenses`. The Balance Sheet, and each date of
`compareWith`, gives `cash`, `currentAssets`, `noncurrentAssets`,
`currentLiabilities`, and `noncurrentLiabilities`. Each account row shows its
`section`.

`get_cash_flow` is the statement of cash flows of a date range by the
indirect method, on the accrual basis. It starts from the net profit, lists
the change of each account that is not cash under its activity, and ends with
the cash at the start and the end. A positive amount provides cash. Each
account shows its net change of the range.

`get_balance_sheet` takes `compareWith` as a list of dates and `difference`.
Each date column is the Balance Sheet of that date, with its own retained
earnings and earnings of the fiscal year. The difference of `equity` between
two dates is the profit between them when no Equity account posts.

A report reads every period or date of `compareWith` in one batch, so 12
columns run as many D1 queries as one column. A Balance Sheet runs 3 queries
(4 on the cash basis) for any number of dates. The D1 Free plan allows 50
queries in each request.

The test of the reports checks that each view ties out: the columns and rows
add up to the ordinary P&L of the same dates and filter, each period column is
the P&L of its period, each date column agrees with the Balance Sheet and the
trial balance of its date, and the lines that `ledgerFilter` selects add up to
each amount.

### Cash basis

With `basis: "cash"`, the revenue, tax, and cost of an Invoice or a Bill count
when it is paid: each payment counts each line, with its account and coding,
in proportion to the amount paid over the document total. The ledger stays
accrual: the report works the cash basis out from the Journal each time. Every
view of the P&L takes `basis`, and so does `get_balance_sheet` with or without
`compareWith`. The rules follow SlowBooks Pro and QuickBooks where they agree.

`reportBasis` in the Books settings records the basis on which the owner files
taxes (`accrual`, `cash`, or null). It is context only: a report without
`basis` uses accrual. Agents read it from `get_books_config` and pass it.

| Event | Cash basis |
| --- | --- |
| Issue of an Invoice or approval of a Bill | Nothing. |
| Payment in part or in full, bank CSV row, `apply_customer_credit` | The share of each line on the payment date. A fully paid document counts its lines to the cent. |
| `credit_invoice` | Nothing. Payments are still measured against the total, so the credited part never counts. |
| Overpayment, or a payment beyond the total | Unapplied Cash Payment Income on the receipt date (Unapplied Cash Bill Payment Expense for a Bill). Applying the credit to an Invoice moves it to the lines of the Invoice on that date. A refund of the credit takes it out. |
| `write_off_invoice` | Nothing: no revenue, no tax, and no bad debt for the written-off part. |
| Void | Nothing. |
| Reversal of a payment | Takes back what the payment counted, on the reversal date. |
| Manual entry with a line that names an Invoice or a Bill on its receivable or payable account | A payment of that document. Its other lines count as posted. |
| Any other manual entry | The same as accrual, also on a receivable or payable account. |

The cash-basis Balance Sheet balances and has no receivable or payable balance
from a document and no customer credit balance. Tax Payable shows the tax of
the payments. The two Unapplied accounts appear only on the cash-basis P&L. A receivable or
payable line with no document stays, and the aging reports show it as
`unlinkedBalance`. Cash-basis net income equals accrual net income, less the
change in Invoice balances due, plus the change in Bill balances due, plus the
change in the other Balance Sheet accounts that differ: unpaid tax and asset
lines of documents, the tax of a credited or written-off part, and customer
credits. A cash-basis report has
no `ledgerFilter`, because its amounts are shares of documents. The trial
balance, the aging reports, and the close records use accrual.
[Cash-basis rules and choices](./decisions/cash-basis-reports.md)

```json
{ "from": "2026-01-01", "to": "2026-12-31", "basis": "cash", "groupBy": "contact" }
```

## Invoices and Bills

A draft has no posting. `issue_invoice` posts the receivable, the revenue, and
the tax. `approve_bill` posts the cost of each line and the payable. An issued
Invoice and an approved Bill are fixed. A Bill line has one amount with no
separate tax.

An Invoice Line names the account that it credits. A Revenue account takes
the line as revenue on the issue date. A Liability account, such as Deferred
Revenue, holds a line that the customer is billed for before the work is
done. A Journal Entry then moves each part to Revenue as it is earned: a
debit to the Liability account and a credit to the Revenue account. See the
[contract liabilities decision](./decisions/contract-liabilities.md).

The balance due of a document is the sum of the receivable or payable lines
that name it as their source. The Worker stores no payment state. Each of
these posts one Journal Entry.

| Event | Tool | Posting |
| --- | --- | --- |
| Payment, in full or in part | `record_invoice_payment`, `record_bill_payment`, or a bank CSV row with `invoiceId` or `billId` | Asset account against the receivable or the payable |
| Overpayment of an Invoice | The same tools | The part above the balance due goes to the customer credit account and names the Contact |
| Use of a customer credit | `apply_customer_credit` | Customer credit account against the receivable |
| Credit for a discount, a return, or a price correction | `credit_invoice` | The account of an Invoice Line (Revenue, or the Liability account of deferred revenue) and tax against the receivable |
| Bad debt | `write_off_invoice` | The allowance for credit losses (`allowanceAccountId`) or an Expense account (`expenseAccountId`) against the receivable |
| Cancel a document with no payments | `void_invoice`, `void_bill` | The reversal of the first entry |

`reverse_journal_entry` reverses a payment, a credit, or a write-off and
returns the balance due. It refuses the first entry of a document. A credit
above the balance due, a refund, a supplier credit, and an overpayment of a
Bill have no tool yet. Post them as Journal Entries. For a line that settles a
document, set the line source to `{ "type": "invoice", "id": … }` or
`{ "type": "bill", "id": … }`.

`get_receivables_aging` and `get_payables_aging` list the open documents at a
date by days past due. They also show the part of the receivable or payable
accounts that no document explains.

## Import a bank CSV

Give your agent the local path to a bank, credit card, or other liability
statement. Use the CLI to send the file and an options file to Books. Map
the export's actual headers to Date, Description, and either a signed Amount
or two amount columns. A normalized file can use `Date,Description,Amount`.
Map a stable Transaction ID when available. Keep the original columns in
a transformed file so Books can identify the full row.

Posting a statement requires the `DOCUMENTS` R2 binding. The CLI stores
the original CSV bytes under their SHA-256 before posting a batch. The
Worker keeps the text of a direct MCP import before applying its rows.
The entry's documents include the sources of its statement rows. A
preview does not store a file.

For a PDF statement, upload the PDF first with
`npm run upload -- statement.pdf --kind statement_pdf` or
`create_upload` followed by a PUT to its signed URL. Extract and review
the rows, then pass the original PDF's returned ID in
`sourceDocumentIds` in the CLI options or the `import_bank_csv` post.
If you transform a bank CSV outside the importer, upload its original
and pass its ID the same way. The Books link the original to the
import. Use `get_journal_entry` and `get_document` to trace and download
the evidence.

Amounts use debit-positive signs. A card charge credits the card liability.
A card payment debits it. For a signed export that shows charges as positive,
set `inflowsPositive` to `false`. For separate debit and credit columns,
map amounts that debit the Ledger Account to `moneyIn` and amounts that
credit it to `moneyOut`.

A card export often has a Transaction Date and a Post Date. Map the
transaction date to `date` and the post date to `postDate`. Each row posts on
its transaction date, the accrual date, and the Books keep its post date. A
statement cycles by post date, so a reconciliation places each row on its
statement by the post date. A row with an empty post date, such as a pending
charge, counts by its transaction date. A post date before the transaction
date is a row error. For rows imported before with no post date, preview the
same file again with `postDate` in the mapping: each row that takes a post
date shows `postDateToRecord`. Post those rows to record it, and each one comes
back `post_date_recorded`. A post date is recorded once, and not on a row that
a completed reconciliation covers: reopen that reconciliation first.

Use ISO dates by default.
Set `dateFormat` in the mapping to `mdy` or `dmy` for month-first or day-first
dates. One tool call reads at most 1,000 transactions and 150,000 characters
of CSV, and posts at most five rows. The CLI sends the rows in groups of five.

The CLI splits a larger file into parts. Each part has the header line and
the exact text of its rows. Identical rows stay in one part, so each row has
the same occurrence number as in the whole file. Rows with the same bank ID,
and rows with the same date, amount, and description, also stay together.
The split is the same on each run, so a run again posts nothing twice. Row
numbers in the options and the output are rows of the whole file. For a split
file, the output lists `chunks`, each with its `fingerprint`, `firstRow`, and
`lastRow`, in place of `fingerprint`. If rows that stay together do not fit in
one part, the CLI stops. Download a shorter period. Without the CLI, send
files within the limits.

The result gives the stored CSV ID in `document`. In CLI output this is
the original file. In a direct MCP post it is the CSV text the Worker
received.

```json
{
  "accountId": "cash",
  "mapping": {
    "date": "Date",
    "description": "Description",
    "amount": { "kind": "signed", "column": "Amount" }
  },
  "reviewOnly": true
}
```

Set `LEDGER_URL` and `LEDGER_AGENT_TOKEN` in your shell. Run the command to
preview.

```sh
npm run import:bank -- bank.csv import-options.json
```

Viewer access can preview. The CLI returns counts and rows that need
review when `reviewOnly` is true. Set `previewRows` to a list of row numbers
to inspect those rows. Omit both options for the full preview.

Use a Bookkeeper grant to apply reviewed rows. Add a `rows` array to the
options file. Use one action per row.

| Action | Row fields |
| --- | --- |
| Post a new transaction | `rowNumber` and one of `offsetAccountId`, `invoiceId`, or `billId`. With `offsetAccountId`, add `contactId` to name the customer or supplier. |
| Post a coding suggestion | `rowNumber` and `acceptSuggestion` (`"rule"`, `"history_high"`, or `"history_medium"`, or `{ tier, rule?, lines? }`) in place of `offsetAccountId`, `contactId`, and `coding`. The Worker recomputes the suggestion, refuses the row with the current suggestion if it changed, and records the rule, revision, and tier on the statement row. |
| Link the other side of a transfer | `rowNumber` and the suggested `matchJournalLineId` |
| Correct a changed bank ID | `rowNumber`, the current `replaceJournalEntryId`, and the intended account, Invoice, or Bill |

In preview mode, each `ready`, `reversed_transaction`, and `possible_match` row
includes `payeeKey` and a deterministic `suggestion` with `evidence` across five
tiers: `match` (unmatched Journal Line candidate), `rule` (lowest-priority
active `statement_rule` check with `code`), `history_high` (3+ agreeing two-line
rows of the same account and payee key in the prior 12 months, following
reclasses), `history_medium` (1–2 agreeing rows or at least 2/3 of 3+ rows), and
`needs_review` (no match/rule/history or conflicting rules).

For a possible match that represents a separate transaction, set
`postAsSeparate` on the selected row. For a possible duplicate from another
export, use `acceptPossibleDuplicate` only after confirming that the rows
represent distinct transactions. The preview shows the candidate entries
and lines.

Without a bank ID, Books uses the account, full row fingerprint, and the
occurrence number among identical rows. The account, file fingerprint, and
row number identify the source. Repeating the same rows in an
overlapping export does not post them again. If older imports or changed
columns prevent an exact match, Books uses date, amount, and description
to flag possible overlaps. A confirmed bank ID correction posts its
reversal and replacement together. Use a valid open posting date if the
bank date falls in a closed period.

For a card payment, post one side as a transfer and match the other side
to the corresponding Journal Line. The entries in the browser show each
linked statement row and its date. A match adds evidence to an existing
entry without changing its amounts or posting date. Use a new preview if
a reversal changes an entry that already has evidence on both sides. Books
flags the other statement row for review and retains its original link.

A statement row keeps its link for good. To move an imported amount to
another account, post a Journal Entry between the two accounts and leave
the imported entry in place. Give that entry the source
`{"type": "reclass", "id": "<entry ID>"}` with the ID of the imported entry.
The Worker accepts the source only for a posted entry, and the new entry is
not dated before it. `get_journal_entry` then lists the corrective entry in
`reclassedBy` on the imported entry, and the browser shows *Reclassed by*.

A statement rule of a [custom scenario](#custom-accounting-scenarios) names
the accounts that the rows of one kind go to. The preview lists each rule
that covers a row in `scenarioRules`, with its `allowedAccountIds`. A
selected row that posts to another account is refused, and the refusal names
the scenario. To post the row anyway, get the approval of the owner and set
`"acceptScenarioMismatch": "<scenario ID>"` on the row. After a post, the
Worker runs each scenario with a rule for a posted row, records the run, and
returns the results in `scenarioRuns`.

After a reversal of an imported entry, the
preview shows its row as `reversed_transaction`. Set `"repostReversed": true`
on the row to post it again or to match it to another line: a new statement
row replaces the old one, and the old one stays for review. This also moves
a wrong match: reverse the matched entry, import the row again, and match it
to the right line.

If a row is imported twice, such as one transaction in two overlapping
exports, reverse the extra entry and record its row with
`mark_duplicate_statement_row({accountId, journalEntryId,
duplicateOfJournalEntryId})`. The record is permanent. The row leaves the
statement, and the preview shows it as posted with the other row.

## Reconcile a bank account

A reconciliation compares the balance on a bank or card statement with the
Ledger balance of the account on the statement date, and gives an account of
the whole difference. Reconcile each statement after you import its rows.

1. Record the statement balance with `record_statement_balance`:
   `accountId`, `statementDate`, `closingBalance`, and for the first
   statement of an account its `periodStart` and `openingBalance`. Balances
   are integer strings in minor units with the sign of the Ledger: a bank
   balance in funds is positive and a card balance owed is negative. A
   Bookkeeper records it. The record is permanent. To correct a value, record
   it again: the latest record of a date counts, and the reconciliation warns
   that the value changed.
2. Reconcile with the statement file from a local checkout:
   `npm run reconcile -- statement.csv options.json`, where the options file
   has `accountId`, `through` (the statement date), and the `mapping` of the
   import. The CLI calls `reconcile_account` with the file as
   `statementFile`, and the file stays out of the chat. For a file too large
   for one call, the CLI sends only the rows dated in the statement period:
   after the previous reconciliation, or from the `periodStart` of the first
   statement, through `through`. `statementFile.rowsSent` gives the dates and
   the count. Row numbers in the result are rows of the whole file. If the
   rows of the period are still too many, reconcile through an earlier
   statement date first. Without a file, call
   `reconcile_account({accountId, through})`. It writes nothing. It returns
   `ledgerBalance`, `statementBalance`, and `difference` (the statement
   balance less the ledger balance), and `differenceExplained`, whose parts
   add up to the difference:
   - `outstandingJournalLines`: posted lines through the date with no
     statement row through the date, listed in `outstandingJournalLines`.
     They count against the difference: a check that has not cleared, a
     deposit in transit, a card charge that posts after the statement date,
     or an entry posted twice. A statement row counts on the date the bank
     posted it when the import had its post date, else on its bank date, so a
     charge on the last day of a statement that posts the next day waits here
     and clears on the next statement.
   - `statementRowsWithoutJournalLine`: imported statement rows through the
     date whose line is dated after the date, or whose entry was reversed,
     listed in `statementRowsWithoutJournalLine`.
   - `statementRowsNotImported`: with a statement file, the rows of the
     statement period that the Books do not have, listed by row number,
     date, description, and amount in `statementRowsNotImported`. A row that
     the bank changed counts as its change. A row that may repeat a row of
     another file is a warning instead. Without a file it is null.
   - `statementRowsMissing`: the statement movement that the imported rows,
     and the rows of the file, do not explain: rows not imported or rows
     imported twice. Without a file, a skipped row shows only here, and only
     when no other mistake offsets it. With the file, each skipped row has
     its name.
   - `openingDifference`: the difference at the start of the reconciliation.
3. Resolve each item in `exceptions`, then each item in `warnings`. The
   warnings name what an agent may have done by mistake: `possible_duplicate`
   (an outstanding line with the amount of another line within seven days),
   `possible_wrong_match` (a statement row matched to a line further from its
   date than an outstanding line of the same amount),
   `duplicate_statement_rows`, `statement_file_possible_duplicates`,
   `statement_file_unreadable_rows`, `statement_balance_changed`,
   `statement_balance_sign`, `posted_after_reconciliation`, and
   `reconciliation_stale`.
4. Complete it with `complete: true`. It completes only when no exception is
   left, so the difference is the outstanding lines alone. Each warning
   needs `acceptWarnings: true`; say why in the `note`. A Bookkeeper
   completes. A second call returns the same record.

A reconciliation starts from the previous completed reconciliation of the
account: its statement balance is the opening, and its outstanding lines stay
listed until a statement row clears them. It keeps the latest entry number
and statement row at its completion, so the next one knows each line and row
that came after it. A bank correction or a row imported again after it, for a
row dated before the start, is in `changesBeforeStart` and nets to zero once
the Journal has the reversal of the old entry and the new entry. A line dated
before the start that posted after it is outstanding, with the warning
`posted_after_reconciliation`. The first reconciliation starts from the
opening balance of the statement. With none, it starts from `reconcileFrom`
and `reconcileOpeningBalance` of the account, and `start.from` is
`account_start`. Lines before that date with no statement
row are part of the opening, except a line whose statement row is dated
after the reconciliation date. A line that waited for the bank at the start,
such as a check that clears later, waits instead when you name its entry in
`outstandingAtStart`. A later read of a completed reconciliation keeps its
outstanding lines. When the row that clears an outstanding line arrives, the
import preview offers the line as a match at any date, marked `outstanding`. Without that, the reconciliation shows an
`opening_difference`. With neither a previous reconciliation nor an opening
balance, it starts from the first entry of the account, and every statement
row must be imported.

A completed reconciliation is permanent. It is stale when something dated
through its date changes after it: a posted line, a statement row that links,
is replaced, or is recorded as a duplicate, or a new value of its statement
balance. Only the latest reconciliation of an account reopens, with
`reopen_reconciliation`, a reason, and the accountant role. A reconciliation
in a closed period reopens after the period reopens. `list_reconciliations`
shows the accounts to reconcile, the date each is reconciled through and
whether that reconciliation is stale, and each record.

A reconciliation covers a period end when it starts on or before the day
after it and ends on or after it. If a card statement runs from January 15
to February 14, its reconciliation covers the January close as long as
nothing dated through January 31 changes after it. A charge dated February 10
does not change January. A reconciliation that starts in June does not cover
March.

A statement row whose entry was reversed has `repeatsRow` when another row
with the same date and amount stands. If it repeats that row, record it with
`mark_duplicate_statement_row`. Import it again only when the reversal was a
mistake. A row imported again by a match returns `rematched`.

## Close a period

`close_period({periodEnd})` locks the Journal through that date. After the
close, no Journal Entry, reversal, Invoice issue, or bank row posts on or
before the closed-through date. Post a late event in the open period and give
its original date as `eventDate`. For a bank CSV row, set `postingDate` on the
selected row.

A period closes after it ends in the time zone of the Books, and each close
ends after the close before it. The Worker checks that the Journal balances, that no draft Invoice
or Bill has a date in the period, and that the lines of a receivable or
payable account with no Invoice or Bill as their source net to zero. It
also checks that each account with `reconcile` and no `reconcileFrom` after
the period end has a reconciliation that covers the period end: it starts on or before the day after it, ends on or
after it, and nothing dated through the period end changed after it
(`bank_accounts_reconciled`). It runs each active
[custom scenario](#custom-accounting-scenarios) of the Books for the period and
folds results by check severity into three close checks: `scenarios_pass`
(`severity: "blocking"`, failing `scenarioIds`, `ruleKeys`, and `items`),
`review_items` (`severity: "review"`, each failing item with its latest
acknowledgment and `stale` flag), and `scenario_info` (`severity: "info"`,
shown without stopping the close). Books with no custom scenario pass
`scenarios_pass`. `get_close_status({periodEnd})` runs the checks and writes
nothing.

A failed `blocking` check stops the close unless the request sets
`acceptFailedChecks` and gives its reason in `note`. No close accepts a Journal
that does not balance. A failed `review` check (`review_items`) always stops the
close until an accountant records a per-item explanation (10 to 2,000
characters) with `acknowledge_close_items({ periodEnd, items })`;
`acceptFailedChecks` never covers review items. Acknowledgments store the item's
fingerprint, so a late entry that changes the item's amounts marks it stale
until re-acknowledged, while changing only scenario thresholds does not.
Reopening a close preserves acknowledgments for that period end so a subsequent
close reuses those whose fingerprints still match.

With [document storage](#documents), the close also compares the stored
files of the records of the period with the bucket (`documents_verified`).
It has `severity: "info"`: a missing or changed file is in `documentIds` and
`items` of the check and in the close record, and it does not stop the close.
`get_close_status({periodEnd})` returns `checksPass` (`blocking`),
`acknowledgedChecksPass` (`review`), and `infoChecksPass` (`info`;
`reviewChecksPass` stays one release as a deprecated alias of
`infoChecksPass`). Older close records written without `severity` normalize
`review: true` (`documents_verified`) to `info` and every other check to
`blocking`.

With `dualControl: true` in the Books settings, the close also checks that
each manual entry of the period has a review (`manual_entries_reviewed`): an
accountant or an owner who did not post the entry records it with
`review_journal_entries({entryIds, note})`. A grant also cannot acknowledge a
`review_items` entry (or account item) whose entry it posted, a reconciliation
completes by a grant that posted no line of the account in its period, and a
close over a failed blocking check needs an owner. Only an owner changes the
setting. See [Dual control](./decisions/access-and-attribution.md#dual-control).

The close record keeps the result of each check, the Balance Sheet totals at
the period end, and the profit of the period. It keeps the IDs of the
scenarios that failed, and each scenario keeps a run record of the close.
`reopen_period` reopens the
latest close and needs a reason. The record stays, and the next close writes a
new one. The Balance Sheet reports cumulative profit in Equity, so a close
posts no closing entry. The trial balance shows each Revenue and Expense
account for the fiscal year of its date and the profit of the earlier years as
`retainedEarnings`, as Books with a closing entry do. See the
[period close decision](./decisions/period-close.md) and the
[trial balance decision](./decisions/trial-balance.md).

## Export the Books

Owners and accountants take the Books away as CSV files and, at the year end,
as one zip for the tax preparer. A viewer or a higher role exports, the same
as for the reports. Each report file writes the result of its report tool, so
its amounts are the amounts of the live report of the same dates and basis.
The P&L and the Balance Sheet take `basis` (`accrual` by default, or `cash`),
and a cash-basis file name starts with `cash-basis-`. The Journal, the general
ledger, and the trial balance are accrual, and the aging reports have no
basis.

### CSV files

Set `includeText: false` on `export_csv` to get the row count, totals, and
file link without putting the CSV text in the response. With the default,
the result includes the text if it fits within 100,000 characters.

| Report | Dates | Rows |
| --- | --- | --- |
| `journal` | `from`, `to` | One row for each Journal Line: entry number and ID, posting and event date, memo, Contact, line number, account, debit, credit, a `coding_<dimension>` column for each dimension, source, and the grant that posted it |
| `general-ledger` | `from`, `to` | For each account: an `opening` row with the balance before `from`, a `line` row for each line with the balance after it, and a `closing` row with the debits, credits, and balance at `to`. Balances are debit positive |
| `trial-balance` | `asOf` | Each account in the debit or credit column, a `retained_earnings` row, and the totals. Revenue and Expense accounts hold the fiscal year of `asOf`, and the `retained_earnings` row holds the profit of the earlier fiscal years |
| `profit-and-loss` | `from`, `to` | Each Revenue and Expense account with its `subsection`, the totals, `subtotal` rows for the gross profit and the operating income, and the net profit. Revenue shows credits as positive and expenses show debits as positive, so each section adds up to its total |
| `balance-sheet` | `asOf` | Assets, liabilities, and equity with retained earnings and the earnings of the fiscal year, the `subsection` of each account, and `subtotal` rows for current and noncurrent assets and liabilities. Assets show debits as positive, liabilities and equity show credits as positive |
| `cash-flow` | `from`, `to` | The statement of cash flows by the indirect method: the net profit, each account under its activity, the total of each activity, the net change, and the cash at the start and the end. A positive amount provides cash |
| `receivables-aging`, `payables-aging` | `asOf`, today by default | Each open Invoice or Bill with its balance in the column of its bucket, the totals, the unapplied credit of each customer, the control account balance, and the part that no document explains |

The report files start with a `row_type` column, such as `account` or
`total`. Amounts are plain decimals such as `-1280.50`. Dates are
`YYYY-MM-DD`. A file is UTF-8 with a byte order mark and CRLF line ends, so
Excel reads names with accents. A text cell that starts with `=`, `+`, `-`,
or `@` starts with an apostrophe, so a spreadsheet shows it as text and never
runs it as a formula.

### The year-end package

`export_year_end_package({ fiscalYear, threshold })` builds the package of
the fiscal year that ends in `fiscalYear`. With a fiscal year that starts in
July, `2026` is 2025-07-01 to 2026-06-30. The zip holds one folder,
`year-end-<year>/`:

| File | Holds |
| --- | --- |
| `trial-balance.csv`, `profit-and-loss.csv`, `balance-sheet.csv` | The reports of the year and at its last day, on the accrual basis |
| `cash-flow.csv` | The statement of cash flows of the year, when an account of the Books has the section `cash` |
| `cash-basis-profit-and-loss.csv`, `cash-basis-balance-sheet.csv` | On the cash basis only: the P&L and the Balance Sheet on the cash basis |
| `general-ledger.csv` | Each account through the year, as in the CSV export. It keeps each account from the first entry, so a Revenue account opens with the revenue of the earlier years |
| `receivables-aging.csv`, `payables-aging.csv` | The open documents at the last day |
| `contacts-paid.csv` | Each Contact paid `threshold` or more in the year, for 1099 review |
| `close-status.json` | The closed-through date and each close record. For a year that is not closed, the checks that a close would run |
| `journal.beancount` | Each entry of the year in Beancount, after an opening entry with each balance before the year, and the trial balance and P&L as balance assertions |
| `README.txt` | What each file holds, whether the year is closed, and the result of the checks |
| `manifest.json` | Each file with its rows and bytes, the totals, and the checks |

`basis` is the basis the owner files on. Left out, it is the `reportBasis`
of the Books, and accrual when that is unknown. On the cash basis the package
adds the two cash-basis files. Its other files stay accrual, so they tie to
the Journal. The download address from the tool names the basis of its
manifest.

`threshold` is in minor units: `"200000"` lists Contacts paid 2,000.00 or
more. A payment is a credit to a cash account (`section: "cash"`, or any
non-receivable debit-normal Asset account if the chart has no cash section) on
an entry that names the Contact, such as a Bill payment or an expense paid from
the bank. The issue or approval of an Invoice or a Bill, receivable accounts,
reversal entries, and entries reversed within the same fiscal year are
excluded. A card payment credits a Liability, so it is left out, as card
payments are reported on Form 1099-K. Money back from the Contact shows in its
own column and does not lower the amount paid. For non-calendar fiscal years
(`fiscalYearStartMonth` other than `1`), `manifest.json` and `README.txt` warn
that `contacts-paid.csv` covers the fiscal year while Form 1099 reporting under
IRC §6041 is strictly calendar-year. Review each Contact before you file.

For an owner or an accountant, `contacts-paid.csv` holds the full tax
identification number of each Contact, decrypted as the file is written, and
`tax_id_status` (`present`, `missing`, or `unreadable` when the key that
encrypted it is gone). For a viewer and a bookkeeper, the
file has no tax ID column, not even the last four characters. Keep a package
with tax IDs as private as a tax return.

The package checks its own files: the trial balance and the Balance Sheet
balance, the trial balance holds the P&L of the year and the retained earnings
of the Balance Sheet, the net profit of the P&L is the current year earnings
of the Balance Sheet, the general ledger opens and closes at the balance of
each account, its lines of the year add up to the P&L, and each entry balances. On the cash basis it
checks the cash-basis Balance Sheet and P&L the same way. `manifest.json` lists
each check and its result. The tool returns the same manifest without the
download. Close the year before you send the package. A package of a year
that is not closed says so in its README, because entries of the year can
still post.
[Exports decision](./decisions/exports.md)

### Download

An agent calls `export_csv` or `export_year_end_package`. `export_csv`
returns the CSV text when it has at most 100,000 characters. Each result has
the download address. Download a file with the CLI and a token in
`LEDGER_AGENT_TOKEN`:

```sh
npm run export -- csv journal --from 2026-01-01 --to 2026-12-31
npm run export -- csv trial-balance --as-of 2026-12-31
npm run export -- year-end --fiscal-year 2026 --threshold 200000
```

The CLI writes `exports/<name>`, which Git ignores, or the path in `--out`.
It checks that a zip is complete. `GET /exports/csv/<report>` and
`GET /exports/year-end` take the same parameters with
`Authorization: Bearer <token>`. A person uses **Exports** in the browser
Ledger.

### Stored exports

With [document storage](#documents), an export is stored when the Books
cannot change under it: its last date is on or before the closed-through
date. The first download builds the export, streams it to its reader, and
keeps it in the bucket as a document. Each later download of the same export
reads the bucket and no Journal, so it gives the same bytes. An export of an
open period streams live each time and is not stored.

- A download while the export builds gets `202` with the rows written so
  far, not a second build. The CLI waits and tries again.
- `export_csv` and `export_year_end_package` return `download.stored`: the
  status, and a signed `downloadUrl` once the export is stored.
  `list_stored_exports` and `get_stored_export` show each stored export and
  each build with `rowsWritten`.
- A reopen does not delete. The stored export stays with its close, and a
  download after the next close builds a new one. So the Books can show the
  package that a preparer got in March and the one after a late correction.
- The package with tax IDs is never stored: a stored copy would hold in
  clear text what D1 keeps encrypted. An owner or an accountant gets a new
  build each time. The package without tax IDs is stored.
- The stored copy is the export as it was first built under its close. A
  change that a closed period allows, such as a new name of an account or a
  coding change with `postedCoding: any_period`, is not in it.

### Large ledgers

An export streams: the Worker reads 5,000 lines at a time and writes them to
the response as it goes, and the package deflates each file as it writes it.
Each export reads the Journal through one entry number, so an entry that posts
during a download is not in it. One request writes at most 250,000 Journal
Lines. Split a larger Journal or general ledger into shorter ranges, such as
quarters. A fiscal year with more lines has no package: export its reports at
the year end, and its Journal and general ledger by quarter.

The test exports 50,000 lines in each run. On a laptop with local D1, the
Journal CSV of 50,000 lines takes about 0.5 seconds and the package about 1
second. At 250,000 lines they take about 3.5 and 6 seconds, and the package
is a 5.6 MB zip of 48 MB of text. The Workers Paid plan allows 30 seconds of
CPU time by default. The Workers Free plan allows 10 ms of CPU time and 50 D1
queries per request, so routine imports and small exports (including cash-basis
year-end packages) fit within the query limit, while larger exports need the
Workers Paid plan for CPU time and streaming pages.
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/)

## Documents

The Books keep the files that the records came from and the files that went
out: the statement CSV of each import, the PDF of a statement, a receipt, a
source file such as the Bill of a supplier, and each export of a closed
period. The bytes are in an R2 bucket in the Cloudflare account of the owner,
at the key `sha256/<hash>`. D1 holds the record of each file: its hash and
size, who stored it, what it supports, and how long to keep it. The bucket
has no public address.
[Document storage decision](./decisions/document-storage.md)

`get_books_config` shows `documents.stored`. A Worker with no `DOCUMENTS`
bucket can preview statements and run exports. Posting a statement
requires storage. Enable R2 in your Cloudflare account and run
`npm run deploy:book` to create `ledger-<slug>-documents` and bind it to
your Worker.

### What is stored

| File | Stored by | Linked to |
| --- | --- | --- |
| The CSV text of an `import_bank_csv` post | The Worker, in the same call | The fingerprint of the file |
| The `statementFile` of a `reconcile_account` that completes | The Worker | The reconciliation |
| The original statement CSV, before any part posts | `npm run import:bank` | The fingerprint of each part that posts |
| A statement PDF, a receipt, a source file | An upload | The record that the upload or `link_document` names, or nothing yet |
| An export of a closed period | The Worker, at its first download | The stored export |

The same file stored twice is one document. A preview of an import stores
nothing. `get_journal_entry`, `get_invoice`, `get_bill`, `reconcile_account`,
and `list_reconciliations` list the documents of their record in `documents`.
A Journal Entry also lists the documents of its statement rows and of their
statement files.

### Upload a file

A file does not pass through a tool call. `create_upload` (bookkeeper) takes
the kind, the file name, the content type, the size, and the SHA-256 of the
file, and optionally one record to link. It returns a URL of the Worker that
takes that one file once in the next 15 minutes:

```sh
npm run upload -- receipt.jpg --kind receipt
npm run upload -- receipt.pdf --kind receipt --link journal_entry:<entry ID>
npm run upload -- march.pdf --kind statement_pdf --link statement_balance:12
npm run upload -- bill.pdf --kind source --link bill:<Bill ID>
```

The CLI asks for the URL and sends the file. An agent without the checkout
sends it with `curl -T <file> "<uploadUrl>"`. The Worker checks the
signature, the size, the first bytes of the file against its content type,
and the SHA-256, and then records the document as the grant that asked. A
file is at most 25 MB. The kinds are `statement_csv` (CSV), `statement_pdf`
(PDF), and `receipt` and `source` (JPEG, PNG, HEIC, WebP, or PDF).

`get_upload` shows how far an upload has come: `waiting`, `receiving` with
`bytesReceived`, `stored` with the document, `failed` with the reason, or
`expired`. After `failed` or `expired`, ask for a new URL. `list_uploads`
lists the uploads of the last day. Upload rows are not records of the Books,
and the Worker removes them after 30 days.

A receipt with no link waits. `list_documents` with `unlinked: true` is the
inbox, and **Documents** in the browser Ledger shows it as **Receipts to
match**. `link_document` links a document to a Journal Entry, an Invoice, a
Bill, a statement row, a statement balance, a reconciliation, or the
fingerprint of a statement file. A link is permanent, and a document can have
many. The Books do not read the amount or the supplier from a receipt.

### Read and download

`list_documents` (viewer) filters by kind, by record, by the dates stored, or
by `unlinked`. `get_document` (viewer) returns the record, the links, the
holds, and a signed `downloadUrl` that lasts 5 minutes. Each call gives a new
URL. The URL works with no token, so `curl` and a browser can open it, and it
works for anyone who holds it until it expires. Do not write a download URL
into a note or a record.

A download is always an attachment with a length, and it answers a `Range`
request, so a download that ended early goes on. The browser Ledger asks for
a URL when a person chooses **Download**, and each person who signs in works
as their own grant.

### Retention, hold, and purge

Each document has `retainUntil`: the end of the fiscal year in which it was
stored, plus `documentRetentionYears` of the Books settings, 7 by default. A
change of the setting applies to the documents stored after it.

- `hold_document` (owner) sets or lifts a legal hold, with a reason. Each
  hold and lift is kept.
- `purge_document` (owner) removes the bytes from the bucket and marks the
  record, with a reason. The record and its hash stay, so the Books still
  show that the file existed. A purge is refused before `retainUntil`, under
  a hold, and for a document of a record in an open period. Use it for a
  request to erase personal data that the law no longer requires.
- The Worker deletes a document from the bucket in no other case.

### Verify the bucket

A person with the Cloudflare account can delete or replace an object. The
Books cannot stop that, and they show it. `verify_documents` (accountant)
compares each document with its object: the size, and the SHA-256 that R2
checked when the Worker stored it. It lists a missing object, a changed one,
a purged document whose object remains, and an object with no document. With
`documentId` it also reads the bytes of one document and computes their hash.

A close runs the same check for the documents of the records of its period,
as the `info` check `documents_verified`. An `info` check is in the close
record and does not stop the close.

To make R2 itself refuse a delete or an overwrite, add a bucket lock for the
prefix of the documents:

```sh
npx wrangler r2 bucket lock add ledger-my-books-documents documents sha256/ --retention-days 2557
```

A locked object also refuses `purge_document` until its age passes, so set
the days to the retention of the Books or less.
[R2 bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/)

## Back up and restore

The backup of the Books is a D1 export: one SQL file with the schema, the
triggers, and each row.

```sh
npm run backup -- --book my-books
```

Add `--documents` to also copy each stored file from the R2 bucket to
`backups/my-books-documents/`, as one file for each document named by its
SHA-256. The command skips the files that the folder has and checks each new
file against its hash. A backup without the files is still a whole set of
records, with the hashes of the files it lacks.

The command writes `backups/my-books-<time>.sql`. Git ignores that directory.
The file holds the accounting records, the contact details, and the hashes of
the access tokens. Keep it with your secrets. Keep `LEDGER_TAX_KEY`, or the
owner token when there is no `LEDGER_TAX_KEY`, in a separate place. The file
holds tax registration numbers only in encrypted form.

To restore, create an empty D1 database and load the file with
`npx wrangler d1 execute <database> --remote --file <file.sql>`. Then point a
Worker at that database. The test loads an export in SQLite and compares each
record. A restore to a remote D1 database has no test yet. D1 Time Travel can
also return a database to a recent point in time.
[D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)
[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

## Custom accounting scenarios

A custom scenario is a rule of your Books: a treatment that the owner
confirmed, in plain language, with the checks that prove it against the
Journal. Use one for a classification, such as *transfers to the account
ending 3495 are guaranteed payments*, and for an agreed total, such as the
profit of a closed month. A custom scenario stays in the D1 database of your
Books, and its run reads those records. The bundled scenarios still use a
temporary database.
[Example with a statement rule](./accounting-scenarios.md#keep-a-rule-of-the-books-as-a-scenario)

Give an agent with the Accountant role the rule to save. For a new scenario,
call `upsert_accounting_scenario` with an ID, a title, and 1 to 50 checks.

```json
{
  "id": "member-transfers",
  "title": "Transfers to the member are guaranteed payments",
  "rule": "Transfers to the account ending 3495 are guaranteed payments to the member.",
  "rationale": "The operating agreement pays the member a fixed amount each month.",
  "confirmedBy": "Dana Whitfield",
  "confirmedOn": "2026-02-02",
  "tags": ["classification"],
  "checks": [
    {
      "kind": "statement_rule",
      "label": "Each transfer to the account ending 3495 is a guaranteed payment",
      "accountId": "checking",
      "match": { "descriptionIncludes": ["chk 3495"], "from": "2026-01-01" },
      "allowedAccountIds": ["guaranteed-payments"],
      "minRows": 2
    },
    {
      "kind": "account_activity",
      "label": "Guaranteed payments of 2026",
      "accountId": "guaranteed-payments",
      "from": "2026-01-01",
      "to": "2026-12-31",
      "expected": "2400000"
    }
  ]
}
```

`rule`, `rationale`, `confirmedBy` with `confirmedOn`, and `tags` are
optional. `confirmedBy` is the person who approved the rule. The grant that
saved the revision is recorded apart. Every check takes an optional `label`,
`key` (unique in its scenario, `[a-z0-9-]` up to 64 chars, required for coding
checks and review kinds; older checks read as `#<index>`), `severity`
(`blocking`, `review`, or `info`; default `blocking`), and `active` (default
`true`; inactive checks do not run, code, or flag). Pass `dryRun: true` to
`upsert_accounting_scenario` to validate and preview added or changed checks
against real statement rows (last 12 months, including coding overlaps) and
against the last closed and open periods without saving. Amounts are integer
strings in the minor units of the Books, and debits are positive.

| Kind | Fields | The check passes when |
| --- | --- | --- |
| `statement_rule` | `accountId` or `accountIds`, `match`, `allowedAccountIds` (optional with `code`), `code`, `minRows` | Each matching statement row has its other side in an allowed account after reclasses, and at least `minRows` rows match. With `code`, also suggests and posts matching rows on import. |
| `large_entries` | `key`, `amount`, `scope`, `sources` (default manual entries) | No unreviewed entry in the period has a line in scope at or above `amount`. Entries reviewed in `journal_entry_reviews` are already satisfied. |
| `new_counterpart` | `key`, `minRows` (default 3), `lookbackMonths` (default 12), `scope` (default Revenue & Expense) | No contact with at least `minRows` entries in the lookback posts to an account in scope that it did not use in the lookback. |
| `unusual_balance` | `key`, `scope` (default Asset & Liability) | No account in scope has a balance at `periodEnd` opposite to its `normal_balance` (contra accounts pass naturally). |
| `clearing_account` | `key`, `accountIds`, `tolerance` (default `0`), `maxAgeDays` | Each listed account ends within `tolerance` and, with `maxAgeDays`, stood at zero within that many days; failing items list up to 50 open lines since zero. |
| `flux` | `key`, `scope` (default Revenue & Expense), `amount`, `percent`, `compare` (`prior_period`) | No account in scope moved by at least `amount` and `percent` from the prior period (or reached `amount` with no prior activity). Passes on the first close. |
| `account_activity` | `accountId`, `from`, `to`, `expected` | The net amount of the lines of the account in the dates is `expected` |
| `account_balance` | `accountId`, `asOf`, `expected` | The balance of the account from the first entry through the date is `expected` |
| `profit_and_loss` | `from`, `to`, `metric`, `expected`, `basis` | The P&L total is `expected` |
| `balance_sheet` | `asOf`, `metric`, `expected`, `basis` | The Balance Sheet total is `expected` |
| `journal_entry` | `entryId`, `expected` | The entry has the `postingDate` and the ordered `lines` of `expected` |

A `statement_rule` uses the shared statement matcher: ANDed fields
(`descriptionIncludes`, `descriptionExcludes`, `payeeKeys`, `direction`,
`amount` with `min`/`max` or `equals`, `from`/`to`, `dayOfMonth` where `31`
matches the last day of short months, `sources`) plus optional ORed `any`
groups, with no regular expressions. Every match needs at least one narrowing
field. With `code` (`offsetAccountId` or a 2–10 line `split` with percentages
and one `remainder: true`, plus optional `contactId`, `coding`, `memo` with
`{description}`, `priority` 0–1000, and `autoPost`), the same check both codes
new imports and guards the close. Call `list_accounting_scenarios({ accountId })`
to read all active coding rules of a statement account flattened in priority
order. See [Unified scenario rulebook](./decisions/rulebook.md).

A Viewer lists scenarios and runs them. `run_accounting_scenarios({id, periodEnd})`
returns the expected and actual value (and up to 500 structured `items` on
failure) of each check for one scenario; omit `periodEnd` to use the last month
end after `closedThrough`. Call it without an ID to run every scenario and get a
summary with failed checks. The previous name `run_accounting_scenario({id})`
still works. The Books record each run from a tool call, close, import, or the
Scenarios page with its grant, revision, and results. To revise a scenario, send
its current revision as `expectedRevision` and include every check to keep. The
Books keep each revision. Investigate a failure before you change an
expectation, and change it only with the approval of the owner.

### The scenarios page

**Scenarios** in the sidebar of the browser Ledger (`<worker-url>/ledger/scenarios`)
lists each custom scenario with its first tag, its number of checks, and the
result of its latest recorded run: a run of a scenario tool, a close, a
statement import, or a check on this page. Opening the list runs no check. A scenario whose current
revision no recorded run has checked shows **Not checked**.

Choose a scenario to see its rule, rationale, confirmation, and revision at the
right, with each check, its expected value, and the actual value of that run.
A failed statement rule lists its rows, and a Journal Entry check links to the
entry. Below are its revisions and its latest 20 recorded runs.

**Check now** checks the open scenario against the Journal, and **Check all**
checks each one. Each check is a recorded run of your grant, started by the
Scenarios page, so **Last checked** and the result stay after a reload.

**Markdown** downloads `/ledger/scenarios.md`, which checks each scenario at
the time of the request and has the time of the check. Attach it to an email,
or print it for a PDF. `?scenario=<id>` keeps one scenario with its revisions
and its recorded runs, and `?bundled=1` adds the
[bundled scenarios](./accounting-scenarios.md), which prove the Ledger code
and not your Books.

To share the page with an accountant, invite them with the viewer role from
**Settings** > **Access** or with `invite_person`, and send them the link.
They register a passkey and sign in at `/ledger`.

## Verification

```sh
npm run typecheck
npm test
```

The integration test starts Wrangler with a fresh local D1 database and
executes the same MCP tools an agent uses. Each step of the test is one
scenario. The test writes the [accounting scenarios](./accounting-scenarios.md)
from the posted Journal Lines, the reports, and the responses of the Worker,
and fails when the document differs. Run `npm run docs:scenarios` to generate
the document after a scenario changes, and review the difference.

The test also sends write statements to the D1 file with SQLite and checks
that the database refuses each one. It exports the database and checks that
the export restores each record and its guards.

`test/exports.test.mjs` reads each CSV export and the year-end package with a
parser of its own and compares each amount with the report tool of the same
dates. It checks the tax ID rule for each role, runs `bean-check` on the
Beancount Journal of the package, and exports a ledger of 50,000 lines.
`EXPORT_TEST_ENTRIES=62500 npm test` runs the same test at 250,000 lines.

Two reference systems check the accounting.

```sh
npm run check:beancount
npm run check:slowbooks
```

The test writes the Journal of the Worker to
[accounting-scenarios.beancount](./accounting-scenarios.beancount) with
each balance that the Worker reports as a balance assertion. It writes the
file with `src/beancount.ts`, the module that writes `journal.beancount` in
the year-end package, so the test checks the code that users run. With Beancount
or `uv` installed, `npm test` runs `bean-check` on that file. `check:beancount`
fails when neither is installed. `check:slowbooks` runs the same events in a
temporary checkout of SlowBooks Pro. It needs `git`, `uv`, and network access.
See [report validation](./report-validation.md).

Document extraction, provider connectors, a scheduled automatic close,
supplier credits, refunds, and more than one currency
are later work.

## The browser Ledger

Open `<worker-url>/ledger` and [sign in](#sign-in-to-the-browser) with your
passkey. The sidebar has the Ledger, the Invoices, the Payables, the Contacts,
the Documents, the Exports, the Settings, and a link to the
[scenarios page](#the-scenarios-page), and it collapses with the button in the header or ⌘B. The details
of a row open at the right; drag the line between them to resize.

**Search** in the header, or ⌘K (Ctrl+K on Windows and Linux), searches the
whole Books from any page. It finds a page and a Ledger Account as you type,
and Journal Entries, Invoices, Bills, Contacts, documents, and scenarios
after a short pause. Each kind matches what the search of its page matches.
Invoices and Bills also match the description of a line and their total. An
entry number, an Invoice or Bill number, an amount, and an email go first in
their group. A group with more than six matches ends with **See all**, which
opens its page with the same search. The arrow keys move, Enter opens, and
Escape closes. The search runs `GET /ledger/api/search?q=` for any role.

The Ledger states its view in a sentence, such as *Journal Entries of Acme,
this month*. Choose the dates in the sentence. The tabs are the Journal and
the pinned Ledger Accounts. The menu at the end of the tabs finds any account
and pins it or unpins it. The Journal and up to four Asset accounts that are
not control accounts start pinned. An account view shows the debit, the
credit, and the balance after each entry, and the opening balance of the
dates. Each coding dimension is a column. **Columns** shows or hides them.
The search reads the memo, the contact, the coding, the document number, an
amount such as `1,280.00`, and an entry number such as `#42`. The URL holds
each choice, so a link shares the same view.

The sheet works as a spreadsheet that does not edit:

| Keys | Action |
| --- | --- |
| Click, Tab | Select a cell |
| Arrow keys, Home, End, Page Up, Page Down | Move the active cell |
| ⌘ or Ctrl with an arrow | Go to the edge of the sheet |
| Shift with an arrow or a click, or a drag | Select a range |
| Click a column header, ⌘A | Select a column, or each loaded cell |
| ⌘C | Copy the range as tab-separated text and as a table |
| Enter, Space, double click | Open the details of the row |
| Escape | Select one cell, then close the details |
| / | Go to the search |

A copy gives dates as `YYYY-MM-DD` and amounts as plain numbers, so they
paste into a spreadsheet as dates and numbers. The status bar shows the full
text of the active cell, and the sum, the average, and the count of a range.
The next rows read as you scroll.

**Exports** downloads a CSV file of the Journal or a report for the dates you
choose, and the year-end package of a fiscal year. Enter the amount for the
list of Contacts paid. Signed in with an accountant or owner grant, the
package holds full tax IDs. With another role, it does not.
With document storage, the page also lists the stored exports, each with its
download, and shows a bar while one builds. See
[Export the Books](#export-the-books).

**Documents** uploads receipts, statement PDFs, and source files, with a bar
for each file. It takes several files at once, and a photo from the camera
of a phone. The page lists the uploads of each person and agent that are on
their way or failed, the files that wait for a link as **Receipts to match**,
and each stored document. A bookkeeper, an accountant, or an owner uploads
and links. Each person who signs in downloads. The details of a Journal
Entry, an Invoice, and a Bill show their documents. See
[Documents](#documents).

**Settings** shows the settings of the Books. An accountant or an owner
changes the coding of posted entries there: **Fixed**, **Open periods** (the
default), or **Any period**, the `postedCoding` of `configure_books`. The
change log records the change with their grant. With another role, the page
only shows the settings. **Sign-in** has your passkeys, and **Access**, for
an owner, has the people and agents of the Books. See
[Sign in to the browser](#sign-in-to-the-browser).

The browser app is in `web/`. It reads JSON from `/ledger/api`, which needs a
browser session, and downloads exports from `/ledger/api/exports`. Its writes are `POST /ledger/api/settings` (`postedCoding`, accountant or
owner), `POST /ledger/api/mail` and `POST /ledger/api/mail/test` (owner),
the sign-in and access routes under `/ledger/api/account` and
`/ledger/api/access`, `POST /ledger/api/scenario-checks` (viewer or higher),
and the routes of the Documents page: a POST under `/ledger/api/uploads` and
`/ledger/api/documents` asks for an upload, a download URL, or a link. Each
write takes a JSON body and runs as the grant of the session. The file of an
upload goes to the signed URL, not to these routes. The page CSP allows scripts
from the Worker only, and connections to the Worker, to the GitHub API for
the version notice. It allows a connection to `buildplusbooks.com` only
while product feedback is on.

Product feedback is off by default. While it is off, the Books send nothing
to Build Plus Books: the app shows no Feedback dialog, the page CSP names no
inbox, and the agent skill sends no feedback about these Books. An owner
turns it on under **Settings** > **Books**, or with `productFeedback: true`
in `configure_books`, and the change log records the change. With it on, a
person can send a bug report or a feature request from the sidebar. The
inbox receives the type, the title, and the description that the person
wrote, and no record of the Books.

## Sign in to the browser

A person signs in at `<worker-url>/ledger` with a passkey: the fingerprint,
the face, or the PIN of their device, or a security key. When the Books send
email, a person can sign in with a code by email in place of a passkey. The
Books keep no password. Each person signs in to their own grant, so each change in the
browser names who made it. Agents and the CLI keep their bearer tokens.

### The owner account

Open `<worker-url>/ledger/setup`, enter the owner token and your name, and
register a passkey. The Worker makes an owner grant for you, granted by the
owner token, and your work in the browser names that grant and not the owner
token. Until a person signs in to the Books, `/ledger` opens this page.

The owner token stays the way back in. If you lose each passkey, open
`/ledger/setup` again, enter the owner token and the name of your owner
account as it is written in **Settings**, and register a new passkey. The
page makes no second owner: an owner invites the others. Keep the owner token
in a password manager and use it for nothing else in the browser.

A passkey works on one address. After a move from `workers.dev` to a custom
domain, each person needs a new passkey: you through `/ledger/setup`, and the
others through a new invite or a code by email.

### Invite a person

An owner invites a person from **Settings** > **Access**, or an agent with an
owner grant calls `invite_person` with a name, a role, and an optional email
address. The Worker makes the grant and returns a link. The link shows once,
opens once, and works for 7 days. Send it to the person through a private
channel. They open it, confirm their name, and register a passkey. When the
invite has an email address and the Books send email, the page also offers a
code to that address: the person joins with the code, registers no passkey,
and signs in with a code by email from then on. No one holds a token of that
grant: it opens only through sign-in.

- **Revoke** ends the access of a grant with a reason. Its browser sessions
  end at once, and so does an invite to it that no one has opened.
- To give a person another role, choose it on their row in **Access**, or
  call `change_role`. The role of a grant is fixed, so the Books end the
  grant and make a new one in one step, and the access records show both. The
  person keeps their sign-in and signs in again. For a person who has not
  opened their invite, the old link ends and a new one shows. An owner does
  not change their own role.
- **New link** on an invite that no one has opened ends the old link and
  makes a new one, with the same name, role, and address: for a link that
  was lost or has expired.
- A lost passkey is a new invite, unless the person has another passkey or
  an email address for codes.
- A person with a grant and a token from before sign-in with a passkey opens
  `/ledger/enroll`, enters the token once, and registers a passkey. After
  that the token no longer opens the browser. It still works for `/mcp` and
  the CLI until the grant is revoked.

**Settings** > **Sign-in** shows your passkeys. Add one on each device, name
them, and remove one you no longer use. The last passkey stays. **Sign out
everywhere** ends each of your sessions.

A change of access needs a recent proof that it is you: an invite, a revoke,
a new name or the removal of a passkey, and a change of your email address
need a passkey check in the last 10 minutes. The browser shows the passkey
prompt when the check is older.

### Codes by email

With a mail sender, a person can also sign in with a code sent to their email
address, which helps on a device with no passkey yet. A person can join and
sign in with codes alone, and add a passkey later. The Worker also sends each
invite link to the address of the invite.

An owner sets the sender in **Settings** > **Email**: the provider, the
sender address, and a test message to their own address, which shows what the
provider answers. The page says what is missing while the Books cannot send.
A change needs a passkey check, as a change of access does.

| Provider | Needs | Sends to | Limits |
| --- | --- | --- | --- |
| **Cloudflare** (default) | A domain on Cloudflare DNS, set up for Email Sending in the Cloudflare dashboard, and the `EMAIL` binding on the Worker: deploy with `npm run deploy:book -- ... --email` | On Workers Free, only the addresses that you verified at Cloudflare. On Workers Paid, anyone: 3,000 emails a month, then a price for each 1,000 | A `workers.dev` address alone sends no email. Email Sending is in beta. It reports no delivery to the Books: read the Email Service activity log in the Cloudflare dashboard |
| **Resend** | A Resend account, a domain at any DNS host verified at Resend, and an API key | Anyone | The Books keep the key encrypted with a key from the owner token, and show it in no answer. After a change of the owner token, enter the key again |
| **Off** | Nothing | No one | People sign in with passkeys, and you send each invite link yourself |

Cloudflare needs no second account and no key, so it is the default. Choose
Resend when the domain is not on Cloudflare DNS, or when you invite people
and do not want Workers Paid. Read the limits of Cloudflare on its pricing
page before you rely on them: they are from its docs of 2026-12-01.

Before an owner saves a setting, the Worker reads the sender address from
`LEDGER_MAIL_FROM` and a Resend key from the secret `RESEND_API_KEY`, as a
deployment of 0.3.0 set them. A save in Settings comes first.

A code has 8 characters, works once for 10 minutes, and ends after 5 wrong
tries. At most 5 codes go to one address in an hour. The answer of the page
is the same for a known and an unknown address. A session that opened with a
code reads and works as the grant, and can register a passkey in its first 10
minutes. It changes no access and no other sign-in setting: those need a
passkey. So an owner who joined with a code adds a passkey before they invite
or revoke, and a person with no passkey who waited longer than 10 minutes
signs in again with a code to add one.

An email address is a second way into the account of a person: whoever reads
that mailbox can sign in as them. Each person sets or clears their own
address in **Settings** > **Sign-in**. Leave it empty to sign in with
passkeys only.

### Sessions

Sign-in sets a cookie with a random session ID: `__Host-ledger_session`,
`HttpOnly`, `Secure`, and `SameSite=Lax` (on a local `http` address,
`ledger_session` with no `Secure`). The Worker keeps only the SHA-256 of the
ID, in the `browser_sessions` table, so a copy of the database opens no
session. A session ends 7 days after sign-in, 12 hours after its last
request, at **Sign out**, and when its grant is revoked. A person holds 10
sessions, and one more ends the oldest. Sign out ends the session on the
Worker, so a copy of the cookie no longer opens the Ledger. A change of the
owner token ends no session. `/mcp` and `/exports/` take no cookie.

The cookie is `SameSite=Lax`, so a link from an email or another site opens
the Ledger in the session. Each browser GET only reads. Each POST under
`/ledger` needs the `Origin` of the Worker, or `Sec-Fetch-Site: same-origin`
when the browser sends no `Origin`, so a page of another site cannot send it.

After 10 failures from one IP address in 15 minutes (a wrong passkey, code,
invite link, or token), the Worker refuses sign-in from that address with
status 429 and a `Retry-After` header, even with a correct proof. It tries
again once the oldest of those failures is 15 minutes old. A successful
sign-in does not clear the failures. The `browser_login_failures` table keeps
an HMAC of the address with the owner token, not the address, and each
sign-in deletes the failures older than 15 minutes and the sessions that have
expired.

The `people`, `person_grants`, `passkeys`, and `verifications` tables hold
who signs in. The database keeps a public key for each passkey and a hash for
each invite link, code, and session. It refuses a second grant with access
for one person, a link of a person to the grant of an agent or to the owner
token, a second use of an invite, and the delete of a person, a passkey, or
an invite.

### Upgrade from sign-in with a token

Before this version, the browser opened with the view token
`LEDGER_VIEW_TOKEN` or the token of a grant. After the upgrade:

1. Each open browser session ends. Open `/ledger/setup` and make the owner
   account.
2. Invite each person who used the view token, with the viewer role.
3. Each person with a grant and a token opens `/ledger/enroll` once.
4. Remove the `LEDGER_VIEW_TOKEN` secret: `npx wrangler secret delete
   LEDGER_VIEW_TOKEN`. The Worker no longer reads it.

## Change the Ledger

Add a SQL migration for each schema change. Keep the triggers that protect
posted records. Add a step to `test/ledger.test.mjs` for each new behavior,
run `npm run docs:scenarios`, and review the changed document. Run
`npm run typecheck`, `npm test`, and `npm run check:beancount` before a
deploy. `npm run typecheck` also checks the browser app. For a release, raise
the version in `package.json`, and publish a GitHub Release whose tag is that
version, such as `v0.2.0`. The browser Ledger and the agents of older
deployments then tell their owners. Run `npm run backup -- --book <slug>` before a deploy that changes the
schema.
