---
name: build-plus-books
description: Set up and use a Build Plus Books ledger through MCP. Use for its settings and chart of accounts, access grants and roles, Journal Entries, reversals, Contacts, customer Invoices, supplier Bills, payments and credits, bank CSV imports, bank reconciliation, accrual and cash-basis reports, CSV exports and the year-end package for a tax preparer, period close, and custom accounting scenarios.
---

# Build Plus Books

Build Plus Books is an append-only double-entry ledger. Each deployment has one Cloudflare Worker and one D1 database for one set of Books.

## Connect and identify the Books

1. Connect the MCP client to the Worker at `/mcp` over Streamable HTTP. Use your token from secret storage in the `Authorization: Bearer` header. Use the token of your own access grant. Use the owner token of the deployment only to set up the Books and to grant access.
2. Call `get_my_access` to read your role. Each tool description gives the role that it needs. A `viewer` reads. A `bookkeeper` also posts entries and works with documents and bank files. An `accountant` also changes settings, closes periods, and writes off Invoices. A manual entry with the source `invoice`, `bill`, or `customer_credit` changes a balance due and also needs `accountant`. An `owner` also grants and revokes access.
3. Call `get_books_config({view: "summary"})` once per session. If `taxIds.warning` is set, tell the owner once: tax registration numbers depend on the owner token, and the warning gives the steps to move them to `LEDGER_TAX_KEY` before that token changes. Confirm the Books name, currency, time zone, and closed-through date before changing records. Request the full view only when you need the chart or coding values. Its `deployment` gives the running `version` and the `latestRelease` address. Once a session, when you can make web requests, read `tag_name` at `latestRelease`. If it names a later version than `version`, tell the owner of the Books once, with the `releases` page. Do not repeat it in the same session, and do not update the deployment yourself.
4. With the repository, read `README.md` for setup and deployment and `docs/guide.md` for settings, CLI examples, and tool details. Without it, the Worker serves this skill at `/skill.md`.

The browser at `/ledger` shows the Journal, each Ledger Account, the Invoices, the Bills, and the Contacts. The page `/ledger/scenarios` lists each custom scenario with the result of its latest recorded run, and `/ledger/scenarios/<ID>` opens one with its rule and checks, for the owner or an accountant who has a viewer grant; it checks the scenarios now only when the reader asks, and records each check as a run of their grant with `startedBy` `browser`. `/ledger/scenarios.md` checks each scenario at the time of the request, as a Markdown file to share. A person signs in there with a passkey (or an emailed code when the Books send email) and works as their own grant. Browser writes cover `postedCoding` and email settings, sign-in and access management, document uploads/links/downloads, and recorded scenario checks. A link to `/ledger?entry=<entry ID>&period=all` opens one entry, and `/ledger/invoices/<ID>`, `/ledger/payables/<ID>`, and `/ledger/contacts/<ID>` open one document or Contact, which helps when you report to a person. Use the MCP tools for all writes. Read successful results at `structuredContent.result`. Keep tokens and full taxpayer IDs out of the conversation and reports.

## Set up the Books

Use `configure_books` for the name, currency, time zone, fiscal year start month, business details, chart of accounts, and coding. Give each account its `section`: `cash` for a bank or cash account, `current` or `noncurrent` for the other Assets and the Liabilities (noncurrent: equipment, a loan due after a year), `cost_of_sales`, `operating`, or `other` for an Expense account, and `operating` or `other` for a Revenue account (other: interest, a gain). Give accumulated depreciation `cashFlow: "operating"`. Ask the owner or the accountant when the section of an account is not clear. Set the control accounts that the owner uses: `receivableAccountId` for Invoices, `taxPayableAccountId` for Invoice tax, `payableAccountId` for Bills, and `customerCreditAccountId` for overpayments. The receivable account is an Asset. The other three are Liabilities. Ask the owner whether they file taxes on the cash or the accrual basis and set `reportBasis`. Reports read it only through you: pass it as `basis`. `business` replaces the business details as a whole, so send each detail to keep. Set `"reconcile": true` on each bank and card account in `accounts`, so a close needs a reconciliation of it. An account that leaves out `reconcile` keeps its value. When the reconciliation of an account starts later than the Books, such as an account that opens in March, set `reconcileFrom` to that day and `reconcileOpeningBalance` to the bank balance at its start, 0 for a new account. A close of a period before that day then needs no reconciliation of the account. Ask the owner for both; do not compute the balance from the Ledger.

## Grant and revoke access

Only an owner does this, on the request of the owner of the Books. Give the lowest role that does the work.

- **A person who uses the browser:** `invite_person` takes a name, a role, and an optional email address. The result shows an invite link once. Give it to the owner to send through a private channel, and do not repeat it. The person opens it within 7 days and registers a passkey, then signs in at `/ledger`. When `emailed` is true, the Books sent the link, and the person can also join with a code to that address in place of a passkey. A person with no passkey signs in with a code by email each time and cannot change the access.
- **An agent, or a person who works through a tool with a token:** `grant_access` takes a name, a kind (`person` or `agent`), and a role. The result shows the token once. Give it to that person through a private channel and do not repeat it.
- `revoke_access` takes the grant ID and a reason. It also ends the browser sessions of the grant and its open invite. `list_access` shows each grant and revoke, the person who signs in to each grant, and the open invites.
- **A role change:** call `change_role` with the grant ID and the new role. The Books end the grant and make a new one in one step. A person who signs in keeps their sign-in and signs in again. For a person who has not opened their invite, the result shows a new link once. You do not change the role of your own grant.
- **Email:** the owner chooses how the Books send email in **Settings** > **Email** (Cloudflare by default, or Resend with an API key). Do not ask for an API key in the conversation: the owner enters it on that page.
- **The owner account:** the owner opens `/ledger/setup` themself, enters the owner token and their name, and registers a passkey. Do not open that page for them, and do not ask for the owner token in the conversation. The same page is the way back in for an owner who lost their passkeys.

## Post and correct entries

- A line on the receivable, payable, or customer credit account of the Books needs the accountant role. Use the tools of the Invoice or the Bill, and give a bank row its `invoiceId` or `billId`.
- Send amounts as exact integer strings in the Books currency's minor units. Debits are positive. Credits are negative. Each entry needs at least two nonzero lines that sum to zero.
- Use the posting date in `YYYY-MM-DD` form. The Worker refuses a posting date or an event date before 1900 or more than one year after today, so check the year of a refused date. Preserve the source reference when one exists. For a retry, use the same idempotency key and input. A different input with a used key is an error. If a result is uncertain, read the Journal before starting a different posting.
- A posted entry is permanent. It has an entry number in `sequence` and the grant that posted it in `postedBy`. No tool deletes it or edits its accounts, amounts, dates, or sources. Correct it with `reverse_journal_entry` on a date on or after the original date. Post a replacement if needed.
- Coding is the one part of a posted entry that can change. Use `recode_journal_entry` with the entry ID and, for each line, the dimensions to change: a value sets a dimension and `null` removes it. It keeps required coding and adds each change to `codingChanges` on the entry. The reversal of the entry, or the entry that it reverses, takes the same change, so the two still offset in each dimension. Send `includeReversal: false` to change one entry alone. The line of an Invoice or a Bill takes the coding of its Journal Line. Do not reverse an entry to fix its coding.
- The `postedCoding` setting in `get_books_config` decides when coding can change: `open_periods` (the default) for entries after the closed-through date, `any_period` for closed periods too, and `fixed` for never. An accountant changes it with `configure_books`. Change it only on the request of the owner of the Books.
- An entry has one reversal. To restore a reversed entry, post it again with a new idempotency key.
- Use a list tool to find a record by ID. Fetch its details only when the job needs them. Use filtered `list_changes` to page through the changes to a Contact, document, settings, or scenario.

## Work with Invoices

- Use `list_contacts` to find a Contact and `get_contact` to read one. Use `save_contact` to add or update one. Load the current revision before an edit. A save replaces the contact details, so send each detail to keep. The tax details stay when the save has no `tax` value. No tool result returns a full tax registration number. Only the year-end package file of an owner or an accountant holds it.
- An Invoice Line credits its `revenueAccountId` at the issue. Use a Revenue account when the customer has the goods or the work by the issue date. When the customer is billed first, such as a deposit, a retainer, or a subscription for later months, use a Liability account such as Deferred Revenue. Then post a Journal Entry as each part is earned: a debit to the Liability account and a credit to the Revenue account, with the Contact. Ask the owner when the work of an Invoice is delivered if you cannot tell. For Books that file on the cash basis, use a Revenue account.
- Use `save_invoice` for a draft and `issue_invoice` to post it once. Use `list_invoices` and `get_invoice` to read. An issued Invoice is fixed. It shows its `balanceDue`, its `settlement` (`open`, `partial`, or `settled`), and each entry in `applications`.
- Record a payment with `record_invoice_payment` or with a bank CSV row that has the `invoiceId`. A lower amount is a partial payment. The part above the balance due becomes a credit of the customer. Use `apply_customer_credit` to use that credit on another Invoice of the same Contact. `get_receivables_aging` shows the credit of each customer.
- Use `credit_invoice` with a reason for a discount, a return, or a price correction. It debits Revenue and the tax that you give. Use `write_off_invoice` for an amount that the customer will not pay. It needs the accountant role. When the Books keep an allowance for credit losses (an Asset account with a credit balance), give it as `allowanceAccountId`: the write-off lowers the allowance and posts no expense. Post the estimate of the allowance as a manual entry: a debit to the credit loss Expense account and a credit to the allowance. Without an allowance, give an Expense account as `expenseAccountId`. Ask the owner or the accountant which method the Books use.
- To cancel an issued Invoice with no payments, use `void_invoice`. For an Invoice with payments, reverse each payment entry first. `reverse_journal_entry` refuses the issue entry of an Invoice.
- For a manual entry that settles an Invoice, give the receivable line the source `{ "type": "invoice", "id": "<invoice ID>" }`.

## Work with Bills

- Use `save_bill` for a draft supplier Bill. Each line names an Expense or Asset account and has one amount with no separate tax. The number of a Bill is the number of the supplier and is unique for that Contact.
- Use `approve_bill` to post the cost and the payable once on the Bill date. An approved Bill is fixed.
- Record a payment with `record_bill_payment` or with a money-out bank CSV row that has the `billId`. A payment above the balance due does not post.
- Use `void_bill` for an approved Bill with no payments. Use `get_payables_aging` for the open Bills by days past due.

## Import a bank CSV

Use `npm run import:bank -- file.csv options.json` from a local checkout.
Posting requires document storage. If you extract a statement PDF or
transform a bank CSV, upload the original first with `npm run upload`
or `create_upload` and its signed PUT. Pass the returned document ID in
`sourceDocumentIds` in the options file or the MCP import post. For a
PDF that supports a manual entry, upload it first and link it to the
entry with `link_document`.
The CLI sends the file to the Books. Keep the CSV and token out of chat.
Use the importer for posting, matching, and corrections so Books can track
source rows and protect against duplicates.

1. Map the export to Date, Description, and a signed Amount or two amount
   columns. Map Transaction ID when the institution supplies a stable ID.
   Keep the original columns if you transform a file. The importer uses the
   whole row for deduplication. Use `YYYY-MM-DD` for a normalized file.
   Do not split a file yourself. The CLI splits a file of more than 1,000
   transactions or 150,000 characters and keeps identical rows together. Use
   row numbers of the whole file.
2. Preview with no `rows` in the options file. Start with `"reviewOnly": true`
   for counts and exceptions. Use `previewRows` to inspect selected rows.
   Check the signs. A card purchase increases the liability with a credit.
   A card payment reduces the liability with a debit.
3. Review the candidates and coding suggestions before posting. Each `ready`, `reversed_transaction`, and `possible_match` row returns `payeeKey` and a `suggestion` with `tier` (`match`, `rule`, `history_high`, `history_medium`, or `needs_review`) and `evidence`. Call `list_accounting_scenarios({ accountId })` to read all active coding rules of the account in one call.
   - Use `matchJournalLineId` to link a `match` row to an existing Journal Line (or set `postAsSeparate: true` when it is a distinct transaction).
   - Post `rule` rows with `autoPost: true` and `history_high` rows using `acceptSuggestion` (passing the tier string or `{ tier, rule, lines }`); the Worker recomputes the suggestion, refuses the row with the current suggestion if it changed, and records the rule, revision, and tier on the statement row.
   - Show the owner the rest (`rule` with `autoPost: false`, `history_medium`, `needs_review`, and any `conflicts`), grouped by `payeeKey`, with the suggestion and `evidence`.
   - When the owner gives the same coding answer for a payee twice, propose a coding check (`statement_rule` with `key` and `code`) in the scenario for that policy: run `upsert_accounting_scenario` with `dryRun: true`, show the rows it matches, where they went, any rows that would fail, and any overlapping coding rules, and save it only with the owner's confirmation in `confirmedBy` and `confirmedOn`. Never save or widen a rule without the owner's approval.
   - Use `replaceJournalEntryId` only after the owner confirms the current entry and the replacement.
   - Override a possible duplicate only when you have evidence of a separate transaction. Two sides of a transfer share one Journal Entry.
   - To move an imported amount to another account, post a Journal Entry between the two accounts with the source `{ "type": "reclass", "id": "<ID of the imported entry>" }`, dated on or after that entry. Do not reverse the imported entry for that.
   - A preview row with `scenarioRules` is covered by a statement rule of a custom scenario: post it to one of the `allowedAccountIds`. The Worker refuses another account. Set `acceptScenarioMismatch` to the scenario ID only after the owner approves that row.
   - After a reversal of an imported entry, the preview shows its row as `reversed_transaction`. Post or match it again with `"repostReversed": true`. If the row repeats another row, such as the same transaction in two exports, record it with `mark_duplicate_statement_row` instead.
4. After review, put the approved selections in `rows` and run the same CLI
   command. Read each outcome before you retry. Viewer access can preview.
   Use a Bookkeeper grant for writes.
5. Read `scenarioRuns` in the import result for the rules that cover posted
   rows. Run `run_accounting_scenarios` for a full audit after the import.
   Report each failure to the owner with its rows.

See **Import a bank CSV** in `docs/guide.md` for mapping examples.

## Reconcile a bank or card account

Reconcile each statement after you import its rows, and reconcile each account marked `reconcile` through the period end before a close.

1. Record the balance on the statement with `record_statement_balance`: `accountId`, `statementDate`, `closingBalance`, and for the first statement of an account `periodStart` and `openingBalance` unless the account has `reconcileFrom`. Copy the values from the statement. Use the sign of the Ledger: a bank balance in funds is positive and a card balance owed is negative. Never record a balance that you computed from the Ledger.
2. Reconcile with the statement file: `npm run reconcile -- statement.csv options.json`, with `accountId`, `through` (the statement date), and the import `mapping` in the options file. Keep the CSV out of chat. For a file too large for one call, the CLI sends only the rows of the statement period. Without the repository, call `reconcile_account` with `accountId` and `through`, and add `statementFile` (`csv` and `mapping`) when you have the file. It writes nothing. `difference` is the statement balance less the ledger balance, and the parts of `differenceExplained` add up to it. Only the file finds a skipped row that another mistake offsets, so use it whenever you have it.
3. Resolve each item in `exceptions`:
   - `statement_rows_not_imported`: the statement file has rows that the Books do not have, each listed by row number in `statementRowsNotImported`. Import them with the same file.
   - `statement_rows_missing`: rows on the statement are not imported, or rows are imported twice. Run the reconciliation with the statement file to name the rows. Post each row that is not `already_posted`, and reverse and record each row imported twice.
   - `statement_rows_without_journal_line`: a statement row is matched to a line dated after `through`, or its entry was reversed. Read the row in `statementRowsWithoutJournalLine`. A row with `repeatsRow` has the date and amount of another row that stands: if it repeats that row, record it with `mark_duplicate_statement_row`. Import a row again with `repostReversed` only when its reversal was a mistake.
   - `changesBeforeStart` lists bank corrections and rows imported again after the previous reconciliation. Each one nets to zero and needs no action.
   - `opening_difference`: in the first reconciliation of an account, lines before the start of the statement are part of the opening. If one waited for the bank at the start, such as a check that clears later, give its entry in `outstandingAtStart`. When its row arrives, the import preview offers the line as a match marked `outstanding`: match it, do not post the row as new. Otherwise check the statement balances and the lines before the start.
   - `opening_balance_mismatch`: the start of the statement does not agree with the previous reconciliation. Check the statement balances.
   - `no_statement_balance`: record the balance first.
4. Read each item in `warnings` and check it against the statement:
   - `possible_duplicate`: an outstanding line has the amount of another line within seven days. If both record one transaction, reverse the one with no statement row.
   - `possible_wrong_match`: a statement row is matched to a line, but an outstanding line of the same amount is closer to its date. To move the match, reverse the matched entry, import the row again with `repostReversed` and match it to the closer line, and post the other transaction again. If the amounts and the dates are close enough for the owner, accept it with a note.
   - `duplicate_statement_rows`: two files have the same row. If the bank shows it once, reverse the extra entry and record its row with `mark_duplicate_statement_row`.
   - `reconciliation_stale` or `posted_after_reconciliation`: a line, a statement row, or the statement balance dated through a reconciled date changed after the reconciliation. Find out why before you change anything.
   - `statement_balance_changed` and `statement_balance_sign`: check the recorded balance against the statement.
5. Each line left in `outstandingJournalLines` must be a real item that the bank has not shown yet, such as a check that has not cleared. Then complete with `complete: true` and a Bookkeeper grant. Use `acceptWarnings` only for a warning that you checked, and say why in the `note`. Do not post an entry only to make the difference zero.
6. A completed reconciliation is permanent. Only an accountant reopens the latest one of an account, with `reopen_reconciliation` and a reason, and only when the owner asks. Use `list_reconciliations` to see the date each account is reconciled through and whether it is stale.

## Store and find documents

Read `documents.stored` in `get_books_config`. When it is false, the Books keep no file, each document tool says that storage is off, and an `import_bank_csv` post is refused (a preview still works): tell the owner to turn on R2 for the Cloudflare account and run `npm run deploy:book` again to add the bucket.

- The Books keep the statement CSV of each import post and of each completed reconciliation by themselves. Do not upload those again.
- To store a receipt, the PDF of a statement, or a source file such as the Bill of a supplier, use `npm run upload -- <file> --kind receipt|statement_pdf|statement_csv|source [--link <type>:<id>]` from a local checkout. A file never goes through a tool call. Without the checkout, call `create_upload` with the kind, the file name, the content type, the size, and the SHA-256, and send the file with `curl -T <file> "<uploadUrl>"`. The URL takes that one file once in the next 15 minutes. Read `get_upload` when the result is unclear: after `failed` or `expired`, ask for a new URL.
- Link a document to what it supports with `link_document`: `journal_entry`, `invoice`, `bill`, `reconciliation`, `statement_balance` (the `id` of the `record_statement_balance` result), `statement_row` (the `sourceKey` in `statementRows` of `get_journal_entry`), or `statement_file` (a fingerprint). Link the PDF of a statement to its statement balance. A link is permanent: check the record before you link.
- Receipts with no link wait in `list_documents` with `unlinked: true`. To match one, download it with the `downloadUrl` of `get_document`, read the date, the amount, and the supplier, find the Journal Entry or the statement row of the card charge, and link it. When no entry fits, ask the owner. Do not post an entry from a receipt alone when the card or bank statement will bring the same charge.
- `get_document` gives a `downloadUrl` that works with no token for 5 minutes. Never write a download or an upload URL into a memo, a note, a record, or a message that stays: give the document ID.
- `get_journal_entry`, `get_invoice`, `get_bill`, `reconcile_account`, and `list_reconciliations` list the documents of their record in `documents`.
- `verify_documents` (accountant) compares each document with the bucket. Report each item in `findings` and in `objectsWithNoDocument` to the owner: a missing or changed file means that someone changed the bucket outside the Books.
- `hold_document` and `purge_document` need an owner. A purge removes the file for good and keeps its record and hash. Purge only when the owner names the document and the reason, and never to make room. It is refused before `retainUntil`, under a hold, and for a record in an open period.

## Run reports

- The Books summary gives `reportBasis`, the basis on which the owner files taxes. If it is null, ask the owner whether they file on the cash basis or the accrual basis. With an accountant grant and the owner's agreement, save the answer with `configure_books` and `reportBasis`. Pass that basis as `basis` (`"cash"` or `"accrual"`) to every `get_profit_and_loss` and `get_balance_sheet` call, and state the basis with each report. Use the other basis when the owner asks for it. The setting is context only: the tools use accrual when `basis` is left out.
- `get_profit_and_loss` takes inclusive `from` and `to` dates. `get_balance_sheet` and `get_trial_balance` take an inclusive `asOf` date. The Journal is accrual. On the cash basis, each payment counts each line of its Invoice or Bill, with the tax, in proportion to the amount paid over the document total. Credits, write-offs, and voids count for nothing, so a credited or written-off part never counts. An overpayment counts as Unapplied Cash Payment Income when received and moves to the Invoice when applied. Manual entries count the same on both bases, unless a line names an Invoice or a Bill on its receivable or payable account (a payment) or is a customer credit line. The cash-basis Balance Sheet has no receivable, payable, or customer credit balance from documents. The trial balance and aging reports use accrual. See **Cash basis** in `docs/guide.md`. The Balance Sheet shows profit in Equity as `retainedEarnings` for earlier fiscal years and `currentYearEarnings` for the fiscal year of the cutoff. The trial balance shows each Revenue and Expense account for the fiscal year of `asOf` only, from `fiscalYearStart`, and the profit of the earlier fiscal years as `retainedEarnings`. For the balance of a Revenue or Expense account from the first entry, read `get_account_ledger`.
- The P&L gives `grossProfit`, `operatingIncome`, and the other steps, and the Balance Sheet gives current and noncurrent assets and liabilities, from the `section` of each account. Read the full configuration if you need to check the section of a particular account. `get_cash_flow` takes inclusive `from` and `to` dates and gives the statement of cash flows by the indirect method. It needs a `cash` account, and it is accrual. When the owner asks for a full set of statements, give the P&L, the Balance Sheet, and the statement of cash flows of the same period.
- For the profit of each project or other dimension, call `get_profit_and_loss` with `groupBy: "dimension"` and `dimensionId`. Each value is a column and lines with no value are in the Uncoded column. The `amounts` of each account follow the order of `columns`. The top-level totals stay the ordinary P&L and equal the sum of the columns. Add `coding` to keep only lines with given values in other dimensions, for example `{"department": ["East"]}`, and `null` in a list for lines with no value.
- For revenue by customer and expenses by supplier, call `get_profit_and_loss` with `groupBy: "contact"`. Each Contact of the entries has a row in `contacts`. Entries with no Contact are in the Unassigned row, so the rows add up to the P&L. Invoices, Bills, and their payments name their Contact. Give `contactId` when you post another entry with a customer or supplier.
- To compare periods, call `get_profit_and_loss` with `compareWith`, a list of `{from, to}`, or `get_balance_sheet` with `compareWith`, a list of dates. `difference: true` adds the first column minus each compared column. `groupBy` does not combine with `compareWith`: run one grouped report for each period.
- Reports read the current coding. After `recode_journal_entry`, a grouped report moves the amount to the new column. To reproduce a report as it stood earlier, give `codingAsOf` a date (the end of that day in the time zone of the Books) or a time with an offset. Only the coding changes, not the entries or amounts.
- `get_account_ledger` lists the lines of one account in Journal order with the balance after each line. Use its cursor for the next page. To trace an amount of a grouped or compared report, call it with the account ID and the `ledgerFilter` of that column or Contact row. It takes the same `coding`, `codingAsOf`, and `contactId` filters. A cash-basis report has no `ledgerFilter`: to explain a cash amount, read the payments of the Invoice or Bill with `get_invoice` or `get_bill`.
- `get_receivables_aging` and `get_payables_aging` list the open documents at a date. `unlinkedBalance` is the part of the control account that no document explains. Trace it with the account ledger.
- Report the date range or cutoff and the currency. Trace a difference to the signed Journal Lines.

## Export the Books

- For an MCP download link or export totals, call `export_csv` with `report` (`journal`, `general-ledger`, `trial-balance`, `profit-and-loss`, `balance-sheet`, `cash-flow`, `receivables-aging`, or `payables-aging`) and its dates: `from` and `to` for the Journal, the general ledger, the P&L, and the statement of cash flows, `asOf` for the others. Pass the owner's basis as `basis` for `profit-and-loss` and `balance-sheet`, as for the report tools. The other reports have no basis. Its amounts are the amounts of the report tool of the same dates and basis, as plain decimals. Use `includeText: false` for the link and totals alone. By default the result includes CSV text up to 100,000 characters. When you have a checkout and only need the file, run `npm run export -- csv <report> --from D --to D` or `--as-of D` directly.
- For the tax preparer, ask the owner for the fiscal year and for the amount at which to list Contacts paid for 1099 review. Do not choose the amount yourself. Call `export_year_end_package` with `fiscalYear` (the calendar year in which the fiscal year ends) and `threshold` in minor units. Leave out `basis` to follow the owner's `reportBasis`: a cash-basis package adds the cash-basis P&L and Balance Sheet, and its other files stay accrual. It returns the `manifest` of the package without the file. Report each check in `checks` that did not pass, and say whether `fiscalYear.closed` is true. A year that is not closed can still change: suggest closing it first.
- Download the package with `npm run export -- year-end --fiscal-year YYYY --threshold N`. The CLI writes `exports/<name>.zip` and checks that it is complete. Give the owner the path. Do not read `contacts-paid.csv` into the conversation: for an owner or an accountant it holds full tax IDs. Other roles get the file without them.
- One export writes at most 250,000 Journal Lines. For more, export shorter ranges, such as quarters. See **Export the Books** in `docs/guide.md`.
- With document storage, an export whose last date is in a closed period is stored at its first download, and later downloads give the same file. `download.stored` in the result of an export tool has its status and, once stored, a signed `downloadUrl`. `list_stored_exports` shows what the Books sent out and under which close. The package with tax IDs for an owner or an accountant is never stored. To give a preparer the record copy, download the package with a viewer or bookkeeper grant after the close.

## Close a period

- Call `get_close_status` to read the closed-through date and the close records. Give it a `periodEnd` to run the close checks without a close.
- Before a close, reconcile each account marked `reconcile` through the period end. The `bank_accounts_reconciled` check fails for an account with no reconciliation on or after the period end that nothing dated through the period end changed after, and lists it in `accountIds`. A reconciliation covers the period end when it starts on or before the day after it and ends on or after it, so a statement that ends after the period end covers it.
- After each close, call `seal_journal` (while `unsealedEntries` is above zero, call it again) and give the owner the `hash` of the latest seal to keep outside the Books. Before a year-end package and when the owner asks whether the Books changed, call `verify_journal`. `verified: false` means that a sealed entry differs from the entry that was sealed: stop, post nothing, and tell the owner which entry numbers `failures` names.
- Read `dualControl` in `get_books_config`. When it is true, each manual entry of a period needs a review before the close by an accountant or an owner who did not post it. `get_close_status` with `periodEnd` lists the entries that wait in the `manual_entries_reviewed` check. Review an entry that another grant posted with `review_journal_entries`: read it, check its accounts, amounts, date, and support, and say what you checked in `note`. Never ask for a second grant of your own to review your entries. A reconciliation then completes by a grant that posted no line of the account in its period, and a close with failed checks needs an owner.
- On the first close of the Books, offer a starter `"month-end-review"` scenario (with `severity: "review"` checks for `large_entries`, `new_counterpart`, `unusual_balance`, `clearing_account` if applicable, and `flux`), tuned with `upsert_accounting_scenario({ ..., dryRun: true })` against the last closed period and saved only with the owner's confirmation.
- Read the folded scenario checks in `get_close_status({periodEnd})`:
  - `scenarios_pass` (`severity: "blocking"`): lists failing blocking `scenarioIds`, `ruleKeys`, and `items`. Call `run_accounting_scenarios({id, periodEnd})` for details, and fix or report them to the owner.
  - `review_items` (`severity: "review"`): lists every item of every failing review check with its latest acknowledgment and whether it is `stale`. For each unacknowledged or stale item, read the underlying Journal Lines (for example with `get_account_ledger` using the item's `currentPeriod` and `priorPeriod`), draft a plain-language explanation, and bring the drafts to an accountant to record with `acknowledge_close_items({ periodEnd, items: [{ key, note }] })` (notes are 10 to 2,000 characters; under `dualControl`, a grant cannot acknowledge an item whose entry or account entry it posted). `acceptFailedChecks` never covers `review_items`.
  - `scenario_info` and, with document storage, `documents_verified` (`severity: "info"`): shown and kept with the close without stopping it. Tell the owner about any missing or changed document in `documentIds` and run `verify_documents` for details.
- `get_close_status({periodEnd})` returns `checksPass` (`blocking`), `acknowledgedChecksPass` (`review`), and `infoChecksPass` (`info`; `reviewChecksPass` is a deprecated alias of `infoChecksPass`).
- `acceptFailedChecks` applies only to `blocking` checks, needs the reason in `note`, and needs the owner's agreement. No close accepts a Journal that does not balance.
- Close only when the owner asks. `close_period` needs the accountant role and the last day of a period that has ended in the time zone of the Books. Resolve a failed check first. Issue, approve, or move a draft Invoice or Bill dated in the period. Give each receivable and payable line its document as the source, or reverse a line that has none. Use `acceptFailedChecks` only when the owner accepts the failed check, and say so in the `note`.
- After a close, no entry, reversal, document, or bank row posts on or before the closed-through date. Post a late event in the open period with the original date as `eventDate`. For a bank CSV row, set `postingDate` on the selected row.
- Reopen only when the owner asks. `reopen_period` takes the closed-through date and a reason. Post the correction, then close the period again. Each close and reopen stays in the close records with its grant.

## Change the Ledger

The owner can change the deployed source. Add a SQL migration for each schema change and keep the triggers that protect posted records. Create each table after the tables that it refers to, so a database export restores in order. Add a step to `test/ledger.test.mjs` for each new behavior and run `npm run docs:scenarios`. The test writes `docs/accounting-scenarios.md` from the responses of the Worker. Review each changed line of that document. Run `npm run check:beancount` to compare the reported balances with Beancount. Run `npm run backup -- --book <slug>` before a deploy that changes the schema.

## Save and run a custom scenario

The custom scenarios are the rulebook of these Books: each one holds a
treatment that the owner confirmed and the checks that prove it. Find scenarios with
`list_accounting_scenarios`. Run a relevant scenario with
`run_accounting_scenarios({id})` to read its rule and full checks.

1. When the owner confirms a treatment, coding rule, or close review policy, save it as a scenario with `upsert_accounting_scenario` and an Accountant grant. Choose a stable scenario ID, give each check a unique `key` (required for coding checks and review kinds), set `severity` (`blocking`, `review`, or `info`; default `blocking`), and keep `active: true` (set `active: false` to retire a check without erasing history). Fill in `rule`, `rationale`, `confirmedBy`, and `confirmedOn` from the owner's words, and give each check a `label`.
   - Prefer `statement_rule` for classifications and auto-coding: specify `accountId` (or `accountIds`), a narrowing `match` (`descriptionIncludes`, `descriptionExcludes`, `payeeKeys`, `direction`, `amount`, `from`/`to`, `dayOfMonth`, `sources`, `any`), `allowedAccountIds` (optional when `code` is given), optional `code` (`offsetAccountId` or `split` with percentages and one `remainder: true`, optional `contactId`, `coding`, `memo` with `{description}`, `priority`, `autoPost`), and optional `minRows`.
   - Use review check kinds (`large_entries`, `new_counterpart`, `unusual_balance`, `clearing_account`, `flux`) with `severity: "review"` for period-end close checks.
   - Use `account_activity`, `account_balance`, or report checks for agreed totals, and `journal_entry` only for a single pinned decision.
   - Run `upsert_accounting_scenario` with `dryRun: true` first to preview matched rows, destinations, violations, overlapping coding rules, and review items for the last closed and open periods without writing.
2. Use revision zero for a new ID. To edit a scenario, read its checks and its current revision with `run_accounting_scenarios({id})`, and send every check that the owner wants to keep with `expectedRevision`.
3. Run all scenarios with `run_accounting_scenarios` (optionally passing `periodEnd` for period-relative checks; defaults to the last month end after `closedThrough`) for a full audit. Call `list_accounting_scenarios({ accountId })` to read active coding rules for one statement account flattened in priority order. Report each failure with its items and details. A Viewer can run checks. Each run is recorded.
4. Never change an expectation, widen an allowed list, or accept a mismatch
   without the owner's approval. Save the approval as `confirmedBy` and
   `confirmedOn` on the new revision. Do not post an entry only to make a
   check pass.
5. Mark each corrective entry with the `reclass` source and the ID of the
   entry whose amount it moves. A statement rule then counts the row in its
   new account, and the first entry shows the correction in `reclassedBy`.
6. Give the owner the address `/ledger/scenarios` to review the rules, and
   `/ledger/scenarios.md` to print them or share them with an accountant.

## Send product feedback

Product feedback is off by default. Read `productFeedback` in
`get_books_config` first. While it is `false`, send no feedback about these
Books, and tell the user that an owner turns it on under **Settings** >
**Books** or with `configure_books`.

If it is `true` and the user asks to send a bug report or feature request,
show the exact text and get their approval. Use fictional values for any examples. Keep private
accounting data, scenario definitions, credentials, and personal data in the
user's environment.

Use `submit_feedback` on the separate feedback MCP server at
`https://buildplusbooks.com/mcp`. Give it a UUID as `idempotencyKey`. Use the
same ID and text if a retry is needed. Give the user the returned ticket ID.
The feedback connection uses its own endpoint and needs no Books token.
