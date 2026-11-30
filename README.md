# Build Plus Books

A double-entry ledger that runs in your Cloudflare account. Each set of Books
has one Worker URL and one D1 database. Agents set up the Books, post entries,
work with customer Invoices, supplier Bills, and Contacts, import bank CSVs,
run reports, and close periods. Each person and agent has its own access with
a role, and each entry records who posted it. The browser shows posted records in a read-only Ledger with
account tabs.

The Journal is append-only. A posted Journal Entry has a permanent entry
number, and no tool edits or deletes it. A correction is a reversal with its
own date. Database triggers refuse a change to a posted record, also for a
statement that does not go through the Worker.

## Product workflows

1. **Take a bank CSV from import to bookkeeper review.** Ask Claude Code or
   another agent to preview one month of transactions. Review the proposed
   accounts and possible duplicates, then ask the agent to post the rows you
   approve and run the P&L, balance sheet, and trial balance. Give your
   bookkeeper a Viewer grant so they can open the Journal, see who posted
   each entry, and check it against its source. An Accountant can lock the
   period after review. Planned additions include a statement balance check
   and a downloadable packet with the reports and source-linked Journal Lines.
   [Bank CSV import](#import-a-bank-csv)
   [Receipt example](./docs/accounting-scenarios.md#collect-the-invoice)

2. **Work out which projects make money.** Add a Project dimension and ask
   your agent to apply your coding rules when it posts income and costs.
   Review the project codes on the posted Journal Lines. A P&L grouped by
   dimension, with links from each total to the entries, is planned.
   [Chart and dimensions](#example-settings-and-chart)

3. **Change agents and keep the same Books.** Revoke the old agent's grant and
   give the next agent its own grant. Ask it to run the same reports for a
   closed month and compare the totals. Keep a D1 export so you can restore
   the Books if you need to move or recover the deployment. The local test
   checks that the export restores in SQLite. Verification against a fresh
   Cloudflare D1 database is planned.
   [Access and roles](#access-and-roles)
   [Back up and restore](#back-up-and-restore)

## Run locally

Use Node.js 22.13 or newer. The test reads the local D1 file with `node:sqlite`.

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

Set different random values for `LEDGER_AGENT_TOKEN` and `LEDGER_VIEW_TOKEN`
in `.dev.vars`. `LEDGER_AGENT_TOKEN` is the owner token of the deployment. For example, generate each with `openssl rand -hex 32`.
If you store tax registration numbers, set `LEDGER_TAX_KEY` to a base64-encoded
32-byte key. Generate it with `openssl rand -base64 32` and keep a backup of
that value with your other secrets.

Open the URL that Wrangler prints and use the view token. A browser session
lasts 12 hours. Your agent connects
to the Worker's `/mcp` endpoint over Streamable HTTP. Send the owner token or
the token of an access grant in the `Authorization: Bearer …` header. The view
token and a browser session only open the Ledger view.

## Deploy in your account

Use a separate deployment for each set of Books. Sign in with Wrangler if
necessary. Keep one secrets file per Books outside the repository. Use the
three names in `.dev.vars.example`. Give each Books its own tokens.

```sh
npx wrangler login
npm run deploy:book -- --book my-books --account YOUR_CLOUDFLARE_ACCOUNT_ID --secrets-file /absolute/path/to/secrets.env
```

Keep the generated non-secret configuration in `.books/`. Use the same book
name and account when you update. The command applies the SQL migrations to the
configured D1 before deploying the Worker. The deploy output gives the Worker
URL. Use its `/mcp` endpoint after the deployment.

The public marketing site runs as a separate Cloudflare project. Its deploy
button can point to this repository after you publish it and test the flow in a
fresh account. This repository contains the Ledger Worker, the browser Ledger,
and the agent documentation.
[Cloudflare deploy buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/)

## Agent setup

Start with [llms.txt](./llms.txt). The Worker also serves it at `/llms.txt`.
Use the [Build Plus Books skill](./.agents/skills/build-plus-books/SKILL.md)
for the MCP workflows. The Worker serves the skill at `/skill.md`, so an agent
with only the Worker URL can load it. To use it as a Claude Code skill, copy
its directory to `.claude/skills/`. See the [documentation index](./docs/README.md) for
accounting scenarios, project decisions, and plans.

## Example settings and chart

`configure_books` accepts a partial change after setup. Choose your own stable
account IDs. Each Journal Line references one of those IDs. A name can change.
The account class stays fixed after its first posting. The currency and its
scale stay fixed after the first posting.

Each account in `accounts` is added or replaced as a whole, and other accounts
stay. No tool deletes an account. `dimensions` adds dimensions and coding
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
    { "id": "cash", "name": "Checking", "normalBalance": "debit", "classification": "asset" },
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
access to each other person and agent, so each one has its own token. A grant
names a person or an agent and gives one role.

| Role | Can do |
| --- | --- |
| `viewer` | Read the Journal, the documents, and the reports. Open the browser Ledger. |
| `bookkeeper` | Also post and reverse entries, save Contacts, work with Invoices and Bills, record payments and credits, and import bank CSVs. |
| `accountant` | Also change the Books settings and chart, close and reopen periods, write off Invoices, and post a manual entry with the source `invoice`, `bill`, or `customer_credit`. |
| `owner` | Also grant and revoke access and read the access records. |

`grant_access` returns the token of the new grant once. The Worker keeps its
hash. `revoke_access` ends the access with a reason. `list_access` shows each
grant and revoke with its time and its owner. No tool deletes a grant, and the
database refuses a change to one. The records hold grants and revokes, not
each read.

Each Journal Entry records the grant that posted it, and each close and
reopen records its grant. The database also checks the role at each posting
and close. To replace the owner token, change the Worker secret. Browser
sessions end when it changes.

## Agent tools

- Access: `get_my_access`, `list_access`, `grant_access`, `revoke_access`.
- Settings: `get_books_config`, `configure_books`.
- Journal: `post_journal_entry`, `reverse_journal_entry`, `list_journal_entries`,
  `get_journal_entry`.
- Contacts: `save_contact`, `list_contacts`. A Contact is a customer or a
  supplier. A save replaces the contact details. The Worker encrypts a tax
  registration number and shows its last four characters. No tool returns the
  full number.
- Invoices: `save_invoice`, `get_invoice`, `list_invoices`, `issue_invoice`,
  `void_invoice`, `record_invoice_payment`, `credit_invoice`,
  `apply_customer_credit`, `write_off_invoice`.
- Bills: `save_bill`, `get_bill`, `list_bills`, `approve_bill`, `void_bill`,
  `record_bill_payment`.
- Reports: `get_profit_and_loss({from,to})`, `get_balance_sheet({asOf})`,
  `get_trial_balance({asOf})`, `get_account_ledger({accountId,from,to})`,
  `get_receivables_aging({asOf})`, `get_payables_aging({asOf})`.
- Bank: `import_bank_csv` previews, posts, matches, or corrects selected statement rows.
- Close: `get_close_status`, `close_period`, `reopen_period`.

Tool results use `structuredContent.result`. Monetary amounts are signed integer
strings in minor units. Debits are positive and credits are negative. Use a
fresh idempotency key for a different Journal Entry. A reversal posts on its own
date, on or after the date of its original. A line with no source takes the
source of its entry. Report dates are inclusive. Each tool description gives
the role that it needs.

## Invoices and Bills

A draft has no posting. `issue_invoice` posts the receivable, the revenue, and
the tax. `approve_bill` posts the cost of each line and the payable. An issued
Invoice and an approved Bill are fixed. A Bill line has one amount with no
separate tax.

The balance due of a document is the sum of the receivable or payable lines
that name it as their source. The Worker stores no payment state. Each of
these posts one Journal Entry.

| Event | Tool | Posting |
| --- | --- | --- |
| Payment, in full or in part | `record_invoice_payment`, `record_bill_payment`, or a bank CSV row with `invoiceId` or `billId` | Asset account against the receivable or the payable |
| Overpayment of an Invoice | The same tools | The part above the balance due goes to the customer credit account and names the Contact |
| Use of a customer credit | `apply_customer_credit` | Customer credit account against the receivable |
| Credit for a discount, a return, or a price correction | `credit_invoice` | Revenue and tax against the receivable |
| Bad debt | `write_off_invoice` | An Expense account against the receivable |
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

Amounts use debit-positive signs. A card charge credits the card liability.
A card payment debits it. For a signed export that shows charges as positive,
set `inflowsPositive` to `false`. For separate debit and credit columns,
map amounts that debit the Ledger Account to `moneyIn` and amounts that
credit it to `moneyOut`.

Use ISO dates by default.
Set `dateFormat` in the mapping to `mdy` or `dmy` for month-first or day-first
dates. A file holds at most 1,000 transactions and 150,000 characters. One tool call posts at most five rows. The CLI sends the
rows in groups of five.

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
| Post a new transaction | `rowNumber` and one of `offsetAccountId`, `invoiceId`, or `billId` |
| Link the other side of a transfer | `rowNumber` and the suggested `matchJournalLineId` |
| Correct a changed bank ID | `rowNumber`, the current `replaceJournalEntryId`, and the intended account, Invoice, or Bill |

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
the imported entry in place. If you reverse an imported entry with
`reverse_journal_entry`, the importer does not post that row again. Post
the replacement with `post_journal_entry`.

## Close a period

`close_period({periodEnd})` locks the Journal through that date. After the
close, no Journal Entry, reversal, Invoice issue, or bank row posts on or
before the closed-through date. Post a late event in the open period and give
its original date as `eventDate`. For a bank CSV row, set `postingDate` on the
selected row.

A period closes after it ends in the time zone of the Books, and each close
ends after the close before it. The Worker checks that the Journal balances, that no draft Invoice
or Bill has a date in the period, and that the lines of a receivable or
payable account with no Invoice or Bill as their source net to zero. `get_close_status({periodEnd})` runs the checks and writes nothing. A
failed check stops the close unless the request sets `acceptFailedChecks`.

The close record keeps the result of each check, the Balance Sheet totals at
the period end, and the profit of the period. `reopen_period` reopens the
latest close and needs a reason. The record stays, and the next close writes a
new one. The Balance Sheet reports cumulative profit in Equity, so a close
posts no closing entry. See the [period close decision](./docs/decisions/period-close.md).

## Back up and restore

The backup of the Books is a D1 export: one SQL file with the schema, the
triggers, and each row.

```sh
npm run backup -- --book my-books
```

The command writes `backups/my-books-<time>.sql`. Git ignores that directory.
The file holds the accounting records, the contact details, and the hashes of
the access tokens. Keep it with your secrets. Keep `LEDGER_TAX_KEY` in a
separate place. The file holds tax registration numbers only in encrypted
form.

To restore, create an empty D1 database and load the file with
`npx wrangler d1 execute <database> --remote --file <file.sql>`. Then point a
Worker at that database. The test loads an export in SQLite and compares each
record. A restore to a remote D1 database has no test yet. D1 Time Travel can
also return a database to a recent point in time.
[D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)
[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

## Verification

```sh
npm run typecheck
npm test
```

The integration test starts Wrangler with a fresh local D1 database and
executes the same MCP tools an agent uses. Each step of the test is one
scenario. The test writes the [accounting scenarios](./docs/accounting-scenarios.md)
from the posted Journal Lines, the reports, and the responses of the Worker,
and fails when the document differs. Run `npm run docs:scenarios` to generate
the document after a scenario changes, and review the difference.

The test also sends write statements to the D1 file with SQLite and checks
that the database refuses each one. It exports the database and checks that
the export restores each record and its guards.

Two reference systems check the accounting.

```sh
npm run check:beancount
npm run check:slowbooks
```

The test writes the Journal of the Worker to
[accounting-scenarios.beancount](./docs/accounting-scenarios.beancount) with
each balance that the Worker reports as a balance assertion. With Beancount
or `uv` installed, `npm test` runs `bean-check` on that file. `check:beancount`
fails when neither is installed. `check:slowbooks` runs the same events in a
temporary checkout of SlowBooks Pro. It needs `git`, `uv`, and network access.
See [report validation](./docs/plans/cloudflare-ledger-report-validation.md).

Document extraction, provider connectors, a scheduled automatic close,
supplier credits, refunds, bank reconciliation, and more than one currency
are later work.
