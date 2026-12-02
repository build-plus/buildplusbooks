# Changes

## 0.6.0

### Changelog

- **OAuth sign-in for MCP clients.** Each Worker now serves per-deployment OAuth 2.1 (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, dynamic client registration, PKCE S256, rotating refresh tokens with replay detection, and `/oauth/revoke`) on its existing D1 database (migration `0026_mcp_oauth.sql`), working on Cloudflare Workers Free. Clients act under the approving person’s grant without exposing access-management tools. Consent requires a recent passkey check for passkey accounts and owners (or a fresh sign-in for email-code-only non-owners). **Settings** > **MCP** shows the endpoint, client setup commands (Codex, Claude Code, Claude Desktop), active connections with per-client **Disconnect**, and an owner toggle (with confirmation and `change_log` auditing) to disable OAuth across the deployment. Revoking or changing a grant, or choosing **Sign out everywhere**, ends its OAuth connections. Bearer tokens for scripts and unattended agents continue to work.
- **Unified rulebook, statement coding rules, and automated close.** Added migration `0025_automated_close.sql` introducing check keys, severities (`blocking`, `review`, `info`), inactive checks, and per-item close acknowledgments (`acknowledge_close_items`) with fingerprint-based staleness detection. Extended `statement_rule` with shared match predicates (`accountIds`, `descriptionExcludes`, `payeeKeys`, `direction`, `amount`, `dayOfMonth`) and optional coding rules (offset account or percentage splits, Contact, coding, memo template, priority, `autoPost`). `import_bank_csv` now returns tiered coding suggestions (`match`, `rule`, `history_high`, `history_medium`, `needs_review`) with `acceptSuggestion` and provenance tracking. Added period-relative close review checks (`large_entries`, `new_counterpart`, `unusual_balance`, `clearing_account`, `flux`), `dryRun` preview on `upsert_accounting_scenario`, bundled payroll-cutoff and automated-close scenarios, and Scenarios/Ledger UI views for coding rules, severity, items, `periodEnd`, and statement-row provenance.
- **Statement imports keep their source files.** An `import_bank_csv` post now needs the `DOCUMENTS` R2 bucket; without it a post is refused and a preview still works. Before the first row of a call changes, the Worker stores the CSV text and links it to the fingerprint of the file. A post takes `sourceDocumentIds` (up to five statement PDFs or CSVs uploaded with `create_upload` or `npm run upload`), checks that their bytes are still in the bucket, and links them to the import, so `get_journal_entry` lists the original statement with each row. `npm run import:bank` uploads the original file before the first part posts (also for a file that does not split) and reads it as strict UTF-8, so a file in another encoding is refused rather than altered. A CSV whose earlier copy was purged is refused, and a stored CSV whose bytes are missing from the bucket is written again.
- `npm run deploy:book` stops with a message when R2 is not turned on for the Cloudflare account, instead of deploying with no bucket. `--no-documents` still deploys with no bucket.
- **Product feedback is opt-in.** A new setting of the Books, `productFeedback`, is off by default, and only an owner changes it, under **Settings** > **Books** or with `configure_books`. While it is off, the sidebar has no Feedback dialog, the page CSP allows no connection to `buildplusbooks.com`, and the agent skill sends no feedback about the Books. The dialog now states that the inbox receives the type, the title, and the description only.
- **Search the whole Books.** ⌘K (Ctrl+K off macOS), or **Search** in the header of each page, opens a menu that finds pages and Ledger Accounts as you type, and Journal Entries, Invoices, Bills, Contacts, documents, and scenarios from one request, `GET /ledger/api/search?q=`. Exact matches (an entry number, an Invoice or Bill number, an amount, an email) go first. A group with more than six matches ends with **See all**, which opens its page with the same search. The menu is Base UI's Autocomplete in a Dialog, with no new dependency.
- The searches of the Invoices and Payables pages also match the description of a line and the total, such as `drywall` or `$1,250.00`. The Invoices, Payables, Contacts, and Scenarios pages keep their search in the URL as `?q=`.
- A document link `/ledger/documents/all?document=<id>` selects the document, and `GET /ledger/api/documents/<id>` reads one document.

### Upgrade from 0.5.1

Check out `v0.6.0`, run `npm ci`, and redeploy your existing Books with `npm run deploy:book -- --book <slug> --account <id> --secrets-file <path>`. The deploy applies migrations `0025_automated_close.sql`, `0026_mcp_oauth.sql`, and `0027_product_feedback.sql`.

Books deployed with no bucket can no longer post statements. Turn on R2 for the Cloudflare account and run `npm run deploy:book` again to add `ledger-<slug>-documents`.

Migration `0027_product_feedback.sql` turns product feedback off by default. To keep the Feedback dialog, an owner turns it on under **Settings** > **Books**.

## 0.5.1

### Changelog

- **Reliability and database guards.** Added migration `0024_integrity_guards.sql` enforcing Invoice credit subtotal/tax caps (pinned to the original tax account credited at issue), dual-control owner requirements for period-close overrides, and dual-control segregation on bank reconciliations directly in SQLite triggers. Extended `close_period` atomic preconditions to draft documents, scenario rules, manual entry reviews, and `dual_control`; batched reconciliation statement CSV recording into the reconciliation write; and blocked pre-issued or concurrent uploads of purged document hashes without retaining R2 bytes.
- **Idempotency verification.** Retried `record_invoice_payment`, `credit_invoice`, `write_off_invoice`, `apply_customer_credit`, and `record_bill_payment` calls now verify posting date, memo, accounts, amounts, and coding against the originally posted entry and return `409 Conflict` when payloads differ.
- **U.S. GAAP and tax reporting.** `get_cash_flow` reclassifies asset disposal gains/losses and derecognized accumulated depreciation out of Operating into Investing or Financing activities (ASC 230-10-45-12, 45-28) while keeping standalone non-operating items such as interest income in Operating. `contacts-paid.csv` restricts 1099 totals to `section = "cash"` accounts (falling back to debit-normal Asset accounts on unsectioned charts), excludes reversals and entries reversed in the same range, and warns in `manifest.json` and `README.txt` for non-calendar fiscal years (IRC §6041). `get_receivables_aging` and `get_payables_aging` surface pre-issue and pre-bill payments in `prepayments` / `prepaymentsTotal` instead of distorting `unlinkedBalance`. `compareWith` columns on `get_profit_and_loss` and `get_balance_sheet` now include multi-step and classified subtotals.
- **Access and invites.** Expired unopened invites remain visible in `list_access` (with `expired: true`) and can be renewed or have their role changed atomically in one D1 batch, guarded against concurrent accept/revoke races. Email delivery failures surface in `emailError` instead of being swallowed, concurrent email-only joins reject taken emails without creating orphan `people` rows, and **Settings** > **Access** requires explicit confirmation before applying a role change.
- **Card CSV reconciliation.** `statementRowsBetween` slices large card CSVs by `mapping.postDate` when mapped, and superseded statement imports check `post_date` against the live replacement row.
- **Performance and bundle size.** Reduced 5-row `import_bank_csv` posts (65–68 → 32 D1 statements; 28 without R2) and cash-basis `export_year_end_package` calls (51 → 31 D1 statements) to fit comfortably within Cloudflare Workers Free's 50-query limit. Bounded cash-basis document scans to `posting_date <= maxDate`, switched period-close R2 verification to targeted `HEAD` requests for typical periods, updated `npm run backup -- --documents` to read hashes from the exported SQLite snapshot with SHA-256 verification and 4-way concurrent downloads, and code-split the browser app in `web/` (largest chunk 258 kB, entry 33 kB, zero Vite chunk warnings).
- **Error handling and CLI recovery.** `configure_books` now rejects `reconcileOpeningBalance` when `reconcileFrom` is unset, `export_csv` / `export_year_end_package` report `status: "purged"` instead of `building` for purged stored exports, `reconcile_account` deduplicates repeated warning codes (`code (N)`), and `import:bank`, `upload`, and `deploy:book` report committed state and safe recovery steps on partial failures.

### Upgrade from 0.5.0

Check out `v0.5.1`, run `npm ci`, and redeploy your existing Books with `npm run deploy:book -- --book <slug> --account <id> --secrets-file <path>`. The deploy applies migration `0024_integrity_guards.sql`, which adds triggers only and changes no existing rows.

## 0.5.0

### Changelog

- A person whose invite has an email address can join with a code to that address and no passkey, when the Books send email. A change of access still needs a passkey.
- **Settings** > **Access** changes the role of a person in one step and makes a new link for an invite that no one opened. Tool: `change_role`.
- **Settings** > **Email** chooses how the Books send email: Cloudflare (the default), Resend with an API key, or off, with a test message. `npm run deploy:book -- ... --email` adds the `EMAIL` binding.
- **Scenarios** is a page of the app: a table of the custom scenarios with the result of the latest recorded run of each, and the rule, checks, revisions, and runs of one at the right. Opening it runs no check: **Check now** and **Check all** check against the Journal when asked, and each check is a recorded run of the grant of the person, so the result stays after a reload. The Markdown file at `/ledger/scenarios.md` stays, and the old address `/ledger/scenarios?scenario=<id>` opens the scenario.
- The sidebar lists Documents, Exports, Scenarios, and Settings apart from the records. Settings, Documents, and Exports show one part at a time in tabs, and each tab has an address, such as `/ledger/settings/access`.
- A long page, such as Settings, no longer scrolls the window past the sidebar.
- The **Deploy to Cloudflare** button is retired. Deploy from a clone with `npm run deploy:book`. `package.json` no longer lists `cloudflare.bindings`.
- A bank CSV row posted to an offset account can name its Contact in `contactId`, so card and bank charges show under their supplier in the P&L grouped by Contact.
- `save_contact` takes an `idempotencyKey` on a create. A retry with the same key and details returns the first Contact instead of adding a second one.
- `list_contacts`, `list_invoices`, and `list_bills` return `nextCursor` when more rows match, and page in a fixed order.
- `configure_books` takes `removeAccounts` to remove an account that nothing uses. An account in use is refused with what uses it.
- A card export's Post Date maps to `mapping.postDate`. Each row posts on its transaction date, and `reconcile_account` places it on its statement by the post date, so a charge on the last day of a statement that posts the next day waits as an outstanding line. Rows imported before take their post date when the same file posts again.
- A statement rule reads a row that links a line of a reclass, such as the savings side of a moved transfer, as the net of the corrected entry and its reclasses. Before, it showed the account before the reclass.
- A statement rule of a few hundred rows no longer overloads D1: each step of its reclass chain searches the source index.

### Upgrade from 0.4.0

Check out `v0.5.0`, run `npm ci`, and redeploy your existing Books with `npm run deploy:book -- --book <slug> --account <id> --secrets-file <path>`. The deploy applies migrations `0018_mail_settings.sql` through `0023_browser_scenario_runs.sql`. A deployment that sends email through `LEDGER_MAIL_FROM` and `RESEND_API_KEY` keeps working until an owner saves a setting in **Settings** > **Email**.

## 0.4.0

### Changelog

- Centered empty states offer a copyable next step for your agent. Detail panels and key pages have contextual prompts you can preview and copy.
- The sidebar Feedback dialog files bug reports and feature requests in the same inbox as `submit_feedback` and displays the ticket ID.
- Shared design tokens align the Ledger, Scenarios, and sign-in styles.

### Upgrade from 0.3.0

Check out `v0.4.0`, run `npm ci`, and redeploy your existing Books with `npm run deploy:book -- --book <slug> --account <id> --secrets-file <path>`.

This release adds no D1 migrations. Browser feedback uses the public inbox at `buildplusbooks.com`. If upgrading from 0.2.x or earlier, follow the [0.3.0 passkey and storage migration steps](#migrate-from-020) as part of the upgrade.

## 0.3.0

Breaking: the browser signs in with passkeys. `LEDGER_VIEW_TOKEN` is retired.
Agents, the CLI, `/mcp`, and `/exports/` keep bearer tokens.

### Added

- Passkey sign-in, per person. Tools: `invite_person`. Pages: `/ledger/setup`,
  `/ledger/enroll`. Optional email codes: `LEDGER_MAIL_FROM` + `RESEND_API_KEY`
  or a `send_email` binding `EMAIL`.
- Document storage in R2 (optional binding `DOCUMENTS`). Tools: `list_documents`,
  `get_document`, `create_upload`, `get_upload`, `list_uploads`,
  `link_document`, `list_stored_exports`, `get_stored_export`,
  `verify_documents`, `hold_document`, `purge_document`. CLI: `npm run upload`.
- Scenario guardrails: `statement_rule` checks, revisions and runs kept,
  import refuses a row that breaks a rule (override: `acceptScenarioMismatch`),
  page `/ledger/scenarios`.
- Journal seal: `seal_journal`, `verify_journal`.
- Reports: account sections, multi-step P&L, classified Balance Sheet, cash
  flows, trial balance by fiscal year.
- `write_off_invoice` (allowance for credit losses); Invoice Lines may credit a
  contract liability.
- `configure_books({ dualControl })` (owner only): a second grant reviews each
  manual entry.
- `LEDGER_TAX_KEY` (optional secret) encrypts tax IDs; `reencrypt_tax_ids`.
- `get_books_config({ view: "summary" })`, `export_csv({ includeText: false })`,
  `run_accounting_scenarios({ id })`.

### Changed

- Browser: the view token and grant tokens no longer sign in at `/ledger/login`.
  Every `/ledger` POST must be same-origin.
- Bookkeeper grants cannot post manual lines or unlinked statement rows to the
  receivable, payable, or customer credit account (403).
- `close_period` with failed checks requires `note`.
- New close checks: `scenarios_pass` (blocks), `manual_entries_reviewed`
  (with dual control, blocks), `documents_verified` (review only).
  `get_close_status` adds `reviewChecksPass`.
- Refused: mistyped posting years, reversing a reversal, and a credit,
  write-off, or customer credit use dated before its document.
- `import_bank_csv` post, `get_journal_entry`, `get_invoice`, `get_bill`, and
  `list_reconciliations` return `documents`. `reclassedBy` includes entries
  that name the entry with `reclass` on a line.

### Migrate from 0.2.0

1. Back up: `npm run backup -- --book <slug>`. Migrations 0008–0017 run on
   deploy; they change no existing row.
2. List the people who used the view token or a grant token in the browser.
   Each needs an invite.
3. Optional: set `LEDGER_TAX_KEY` now, then call `reencrypt_tax_ids` after
   the deploy.
4. Deploy: `npm run deploy:book -- --book <slug> --account <id> --secrets-file <path>`.
   It creates the R2 bucket `ledger-<slug>-documents`, or deploys without
   one if R2 is off. `--no-documents` skips it.
5. Open `<worker-url>/ledger/setup`, enter the owner token, and register a
   passkey.
6. Invite each person (`invite_person` or Settings > Access). People with a
   grant token use `/ledger/enroll` instead.
7. `npx wrangler secret delete LEDGER_VIEW_TOKEN`, and remove it from the
   secrets file.
8. Call `run_accounting_scenarios`. Fix each failing scenario before the next
   close, because a failing scenario blocks it.

Notes: browser sessions end at deploy. Scenario saves fail during the seconds
between the migration and the new Worker going live; retry them. A move to
another domain requires new passkeys. Details:
[docs/guide.md#upgrade-from-sign-in-with-a-token](./docs/guide.md#upgrade-from-sign-in-with-a-token),
[docs/guide.md#documents](./docs/guide.md#documents).

### Known limits

- `verify_journal` and the close scenario checks may exceed Workers free-plan
  limits (10 ms CPU, 50 D1 queries) on large Books.
- Email codes and bucket creation by deploy are tested locally only.
- Copies of tax IDs on issued Invoices are not re-encrypted by `reencrypt_tax_ids`.
