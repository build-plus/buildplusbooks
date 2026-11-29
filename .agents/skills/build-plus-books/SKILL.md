---
name: build-plus-books
description: Set up and use a Build Plus Books ledger through MCP. Use for its chart of accounts, Journal Entries, Contacts, Invoices, bank CSV imports, and accrual reports.
---

# Build Plus Books

## Connect and identify the Books

1. Read `llms.txt` at the repository root for setup. Read `README.md` for CLI examples and deployment.
2. Connect the MCP client to the Worker at `/mcp` over Streamable HTTP. Use the owner-provided agent token from secret storage.
3. Call `get_books_config`. Confirm the Books name and currency before changing records. Use the returned account IDs and coding values. Use `configure_books` for the owner's chart and coding changes.

The browser at `/ledger` shows posted entries and lines. Use the MCP tools for all writes. Read successful results at `structuredContent.result`. Keep credentials and full taxpayer IDs out of the conversation and reports.

## Post and correct entries

- Send amounts as exact integer strings in the Books currency's minor units. Debits are positive. Credits are negative. Each entry needs at least two nonzero lines that sum to zero.
- Use the posting date in `YYYY-MM-DD` form. Preserve the source reference when one exists. For a retry, use the same idempotency key and input. If a result is uncertain, read the Journal before starting a different posting.
- Correct a posted entry with `reverse_journal_entry` on the applicable posting date. Post a replacement if needed. Read back the entry with `get_journal_entry`.

## Use documents and bank CSVs

- Use `list_contacts` to find an existing Contact. Use `save_contact` to add or update contact and tax details. Load the record's current revision before you edit it.
- Use `save_invoice` to prepare a draft customer Invoice. Use `issue_invoice` to post the receivable, revenue, and any supplied tax once. Use `get_invoice` with the internal Invoice ID. To find an ID from an Invoice number, inspect the source of likely Journal Entries by date and account. Check the linked receivable lines before you match a receipt.
- Call `import_bank_csv` in `preview` mode. Map the bank's headers. Check the amount direction, select offsets, and review duplicates. Post selected rows in groups of up to five or use the repository's import command. Use an `invoiceId` for a matching customer receipt so the entry credits the Invoice's receivable account. Read the result for each row before retrying.

## Run reports

Use `get_profit_and_loss` for a range with inclusive `from` and `to` dates. Use `get_balance_sheet` for an inclusive `asOf` date. Both use accrual accounting. Report the date range or cutoff and currency. Trace a difference to the signed Journal Lines. Use `docs/accounting-scenarios.md` to see how the posted lines and reports agree.
