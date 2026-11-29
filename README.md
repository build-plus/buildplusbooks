# Build Plus Books

A double-entry ledger that runs in your Cloudflare account. Each set of Books
has one Worker URL and one D1 database. Agents set up the Books, post entries,
work with customer Invoices and Contacts, import bank CSVs, and run reports.
The browser shows posted records in a read-only Ledger with account tabs.

## Run locally

Use Node.js 22 or newer.

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

Set different random values for `LEDGER_AGENT_TOKEN` and `LEDGER_VIEW_TOKEN`
in `.dev.vars`. For example, generate each with `openssl rand -hex 32`.
If you store tax registration numbers, set `LEDGER_TAX_KEY` to a base64-encoded
32-byte key. Generate it with `openssl rand -base64 32` and keep a backup of
that value with your other secrets.

Open the URL that Wrangler prints and use the view token. Your agent connects
to the Worker's `/mcp` endpoint over Streamable HTTP. Send the agent token
in the `Authorization: Bearer …` header. The view token and browser session only
open the Ledger view.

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
for the MCP workflows. See the [documentation index](./docs/README.md) for
accounting scenarios, project decisions, and plans.

## Example chart

`configure_books` accepts a partial change after setup. Choose your own stable
account IDs. Each Journal Line references one of those IDs. A name can change.
The account class stays fixed after its first posting.

```json
{
  "name": "Example Books",
  "currency": "USD",
  "currencyScale": 2,
  "receivableAccountId": "receivables",
  "taxPayableAccountId": "sales-tax",
  "accounts": [
    { "id": "cash", "name": "Checking", "normalBalance": "debit", "classification": "asset" },
    {
      "id": "receivables",
      "name": "Receivables",
      "normalBalance": "debit",
      "classification": "asset"
    },
    {
      "id": "sales-tax",
      "name": "Sales Tax Payable",
      "normalBalance": "credit",
      "classification": "liability"
    },
    {
      "id": "payables",
      "name": "Payables",
      "normalBalance": "credit",
      "classification": "liability"
    },
    {
      "id": "capital",
      "name": "Owner Capital",
      "normalBalance": "credit",
      "classification": "equity"
    },
    { "id": "sales", "name": "Sales", "normalBalance": "credit", "classification": "revenue" },
    { "id": "supplies", "name": "Supplies", "normalBalance": "debit", "classification": "expense" }
  ]
}
```

## Agent tools

- `get_books_config` and `configure_books` manage the chart, coding, and Books settings.
- `post_journal_entry` and `reverse_journal_entry` post and correct entries.
- `list_journal_entries` and `get_journal_entry` read the Journal.
- `save_contact` and `list_contacts` manage Contacts.
- `save_invoice`, `get_invoice`, and `issue_invoice` manage customer Invoices.
- `get_profit_and_loss({from,to})` and `get_balance_sheet({asOf})` return accrual reports.
- `import_bank_csv` previews a CSV or posts selected rows.

Tool results use `structuredContent.result`. Monetary amounts are signed integer
strings in minor units. Debits are positive and credits are negative. Use a
fresh idempotency key for a different Journal Entry. A reversal posts on its own
date. Report dates are inclusive.

## Import a bank CSV

Give the file to your agent or run the CLI with a file and a JSON options file.
Use the actual header names from the export. The importer accepts ISO, month-
first, or day-first dates, and a signed amount or separate money-in and
money-out columns.

```json
{
  "accountId": "cash",
  "mapping": {
    "date": "Date",
    "description": "Description",
    "transactionId": "Transaction ID",
    "amount": { "kind": "signed", "column": "Amount" }
  }
}
```

Set `LEDGER_URL` and `LEDGER_AGENT_TOKEN` in your shell. Run the command to
preview.

```sh
npm run import:bank -- bank.csv import-options.json
```

To post, add a `rows` array to the options file. For example,
`[{"rowNumber":2,"offsetAccountId":"supplies"}]` posts the second CSV row.
A customer receipt can use `invoiceId` in place of `offsetAccountId`. Review
possible overlaps before marking a row with `acceptPossibleDuplicate: true`.
For files with no transaction ID column, omit `transactionId` from the mapping.

## Verification

```sh
npm run typecheck
npm test
```

The integration test starts Wrangler with a fresh local D1 database and
executes the same MCP tools an agent uses. It checks the Beancount and SlowBooks
reference scenario and verifies the [accounting scenarios](./docs/accounting-scenarios.md)
against the posted Journal Lines. Run `npm run docs:scenarios` to generate the
document after a scenario changes.

Document extraction, provider connectors, and automated close are later work.
