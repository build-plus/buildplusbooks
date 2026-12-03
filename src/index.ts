import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import * as access from './access'
import { type Actor, currentActor, hasRole, type Role, runAs } from './actor'
import { isAuthPath, loginPage, serveAccount, serveAuth } from './auth'
import * as browser from './browser'
import { changesOf, listChanges, listChangesSchema } from './changes'
import * as close from './close'
import * as contacts from './contacts'
import * as core from './core'
import { LedgerError } from './shared'
import { importBankCsv, importBankCsvSchema, markDuplicateStatementRow, markDuplicateStatementRowSchema } from './csv'
import * as docs from './documents'
import * as exports_ from './exports'
import { appPaths, boundedText, html, jsonError, redirect, scenarioPaths, securityHeaders } from './http'
import { type MailEnv, mailSender } from './mail'
import { actorOfOAuthToken, isMcpOAuthPath, isOAuthAccessToken, mcpChallenge, serveMcpOAuth } from './mcp-oauth'
import { changeRole, changeRoleSchema, invitePerson, invitePersonSchema } from './people'
import * as reconcile from './reconcile'
import { balanceSheetReportSchema, getBalanceSheetReport, getProfitAndLossReport, profitAndLossReportSchema } from './reports'
import * as scenarioPage from './scenario-page'
import * as scenarios from './scenarios'
import { sealJournal, sealJournalSchema, verifyJournal, verifyJournalSchema } from './seal'
import { searchBooks, searchQuerySchema } from './search'
import { matchesSecret, readSession, sameOrigin } from './session'
import * as settlements from './settlements'
import * as storage from './storage'
import * as storedExports from './stored-exports'
import * as uploads from './uploads'
import { RELEASES, VERSION } from './version'
import { renderNotice } from './views'
import { type ByteWriter, type ExportSink, StreamSink, ZipWriter } from './zip'
import agentSkill from '../.agents/skills/build-plus-books/SKILL.md'

const agentInstructions = [
	'Build Plus Books is an append-only double-entry ledger for one set of Books.',
	'Call get_books_config with view summary to read the Books and closed-through date, and get_my_access for your role. Amounts are signed integer strings in minor units. Debits are positive.',
	'Correct a posted entry with reverse_journal_entry. No tool deletes a posted entry or edits its accounts, amounts, dates, or sources. recode_journal_entry changes its coding and records each change.',
	'No entry posts on or before the closed-through date. Post a late event in the open period with its event date.',
	'Before a close, reconcile each account marked reconcile through the period end with record_statement_balance and reconcile_account.',
	'The custom scenarios hold the treatments that the owner confirmed. Read the scenario results of each import and the checks in get_close_status before a close. Change no expectation without the approval of the owner.',
	'The Worker serves the full agent skill at /skill.md.',
	`This deployment runs version ${VERSION}. get_books_config returns it with the address of the latest published release; when a later release exists, tell the owner of the Books.`,
].join(' ')

interface Env extends MailEnv {
	/** The built browser app: its page and its scripts and styles under /ledger/assets. */
	ASSETS?: Fetcher
	/** The R2 bucket of the documents. Without it, the Books store no file and the rest works. */
	DOCUMENTS?: R2Bucket
	LEDGER_AGENT_TOKEN?: string
	LEDGER_TAX_KEY?: string
}

async function actorOfBearer(token: string, env: Env): Promise<Actor | null> {
	if (await matchesSecret(token, env.LEDGER_AGENT_TOKEN)) return access.rootActor
	return access.actorOfToken(env.DB, token)
}

/** Posts an entry of post_journal_entry. A line on a control account of the Books needs an accountant. */
async function postManualEntry(db: D1Database, actor: Actor, args: z.infer<typeof core.postJournalEntrySchema>) {
	if (!hasRole(actor, 'accountant')) {
		const control = core.controlAccounts(await core.currentBooks(db))
		if (args.lines.some((line) => control.includes(line.accountId))) throw new LedgerError(core.controlAccountError, 403)
	}
	return core.postJournalEntry(db, args)
}

const balanceSources = ['invoice', 'bill', 'customer_credit']

async function appPage(url: URL, env: Env) {
	const page = env.ASSETS && await env.ASSETS.fetch(new Request(new URL('/', url)))
	if (!page?.ok) return html(renderNotice({ title: 'This Worker has no browser app', text: 'Run npm run build:web and deploy again.' }), 503)
	const feedback = (await core.currentBooks(env.DB))?.productFeedback
	return new Response(page.body, {
		headers: {
			...securityHeaders,
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://api.github.com${feedback ? ' https://buildplusbooks.com/api/feedback' : ''}; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
		},
	})
}

const accessManagementTools = new Set(['list_access', 'invite_person', 'change_role', 'grant_access', 'revoke_access'])

async function serveMcp(request: Request, url: URL, env: Env) {
	// The tools build no stored export: a download does.
	if (!env.LEDGER_AGENT_TOKEN) return jsonError('Set the owner token on this Worker.', 503)
	// An agent sends no Origin. A page of another site does, and gets nothing: /mcp also takes no cookie.
	const origin = request.headers.get('origin')
	if (origin !== null && origin !== url.origin) return jsonError('Origin is not allowed.', 403)
	const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1] ?? ''
	const oauthActor = await actorOfOAuthToken(env.DB, url, bearer)
	const found = oauthActor ?? (isOAuthAccessToken(bearer) ? null : await actorOfBearer(bearer, env))
	if (!found) {
		return jsonError('A bearer token with access is required.', 401, { 'WWW-Authenticate': await mcpChallenge(env.DB, url, Boolean(bearer)) })
	}
	const actor: Actor = found

	const instructions = oauthActor
		? agentInstructions + ' Manage grants and invites in the Books under Settings > Access. Open the browser Exports page for downloads that have no signed URL.'
		: agentInstructions
	const server = new McpServer({ name: 'build-plus-books', version: VERSION }, { instructions })
	/** Registers a tool for the roles from `minimum` up. Each call runs as the actor of the token. */
	function tool<Args>(
		minimum: Role,
		name: string,
		description: string,
		inputSchema: z.ZodType<Args>,
		call: (args: Args) => Promise<unknown>,
		readOnlyHint = minimum === 'viewer',
	) {
		// An OAuth connection cannot turn browser approval into durable access for another identity.
		if (oauthActor && accessManagementTools.has(name)) return
		const annotations = { readOnlyHint }
		server.registerTool(name, { description: description + ' Role: ' + minimum + '.', inputSchema, annotations }, async (value) => {
			try {
				if (!hasRole(actor, minimum)) {
					throw new LedgerError(
						`Your role is ${actor.role}. ${name} needs the role ${minimum}${minimum === 'owner' ? '' : ' or a higher role'}.`,
						403,
					)
				}
				const result = await runAs(actor, () => call(inputSchema.parse(value)))
				return { structuredContent: { result }, content: [{ type: 'text', text: JSON.stringify(result) }] }
			} catch (error) {
				const known = error instanceof LedgerError || error instanceof z.ZodError
				if (!known) console.error('Tool ' + name + ' failed.', error)
				const text = known ? error.message : 'The Ledger could not complete the tool call.'
				return { isError: true, content: [{ type: 'text', text }] }
			}
		})
	}
	const db = env.DB
	const bucket = env.DOCUMENTS
	const taxKeys = { taxKey: env.LEDGER_TAX_KEY, ownerToken: env.LEDGER_AGENT_TOKEN }
	const none = z.object({})
	tool('viewer', 'get_my_access', 'Read the name and role of your access.', none, async () => currentActor())
	const booksConfigSchema = z.object({ view: z.enum(['summary', 'full']).default('full') })
	tool('viewer', 'get_books_config', 'Read the Books settings, closed-through date, tax key status, whether the Books store documents, and deployment version. Use view summary at startup. The default full view also includes the chart of accounts and coding dimensions.', booksConfigSchema, async ({ view }) => ({
		...(view === 'summary' ? await core.getBooksSummary(db) : await core.getBooksConfig(db)),
		taxIds: await contacts.taxIdStatus(db, taxKeys),
		documents: bucket ? { stored: true, retentionYears: (await storage.retention(db)).years, maxUploadBytes: uploads.maxUploadBytes } : { stored: false },
		deployment: { version: VERSION, latestRelease: RELEASES.latest, releases: RELEASES.page },
	}))
	tool('accountant', 'configure_books', 'Set up Books or save settings: name, currency, time zone, fiscal year start, business details, control accounts, chart, coding, postedCoding (fixed, open_periods, or any_period: when the coding of a posted entry can change), documentRetentionYears (how long a stored document is kept, 7 by default), and reportBasis (accrual or cash: the basis the owner files taxes on, which agents pass to reports). Account classes are fixed after posting. removeAccounts takes an account that nothing uses out of the chart; an account in use is refused with what uses it. Set reconcile on a bank or card account to require a current reconciliation before each close; an account that leaves out reconcile keeps its value. Give each account its section for the classified Balance Sheet, the multi-step P&L, and the statement of cash flows: an Asset is cash, current, or noncurrent; a Liability is current or noncurrent; a Revenue account is operating or other; an Expense account is cost_of_sales, operating, or other. cashFlow overrides the activity of an account in the statement of cash flows, such as operating for accumulated depreciation.', core.configureBooksSchema, (args) => core.configureBooks(db, args))
	tool('bookkeeper', 'post_journal_entry', 'Post a balanced Journal Entry. Use signed integer strings in minor units. Debits are positive. A line on the receivable, payable, or customer credit account of the Books needs the role accountant: use the tools of the Invoice or the Bill. To move an amount of a posted entry to another account, post an entry between the two accounts with the source { type: reclass, id: the ID of that entry }, dated on or after that entry.', core.postJournalEntrySchema, (args) => {
		const sources = [args.source, ...args.lines.map((line) => line.source)]
		if (sources.some((source) => source && balanceSources.includes(source.type)) && !hasRole(actor, 'accountant')) {
			throw new LedgerError('A Journal Entry with the source invoice, bill, or customer_credit changes a balance due. It needs the role accountant or a higher role. Use the tools of the Invoice or the Bill.', 403)
		}
		return postManualEntry(db, actor, args)
	})
	tool('bookkeeper', 'reverse_journal_entry', 'Post an equal and opposite Journal Entry on the selected posting date. The date is on or after the original date and in the open period. For the entry of an Invoice or a Bill, use void_invoice or void_bill. A reversal has no reversal: to bring back a reversed entry, post it again.', core.reverseJournalEntrySchema, (args) => core.reverseJournalEntry(db, args))
	tool('accountant', 'review_journal_entries', 'Record your review of posted Journal Entries: you checked the accounts, the amounts, the dates, and the support of each one. A review is permanent. The grant that posted an entry does not review it. With the dualControl setting of the Books, a close checks that each manual entry of the period has a review: get_close_status with periodEnd lists the entries that wait in the manual_entries_reviewed check.', core.reviewJournalEntriesSchema, (args) => core.reviewJournalEntries(db, args))
	tool('bookkeeper', 'recode_journal_entry', 'Change the coding of lines of a posted Journal Entry. For each line, give a value to set a dimension and null to remove it. Required coding stays. The reversal or the original of the entry takes the same change unless includeReversal is false, and the line of its Invoice or Bill follows. The postedCoding setting of the Books allows the change in the open period (the default), in any period, or never. The entry records each change and who made it.', core.recodeJournalEntrySchema, (args) => core.recodeJournalEntry(db, args))
	tool('viewer', 'list_journal_entries', 'List posted entries by date and optional Ledger Account. Use the returned cursor for the next page.', core.listJournalEntriesSchema, (args) => core.listJournalEntries(db, args))
	tool('viewer', 'get_journal_entry', 'Read a posted Journal Entry with its lines, source references, coding changes, and the person or agent that posted it. reversedByEntryId names its reversal, and reclassedBy lists the entries with the source reclass that move its amounts to another account. Each statement row has its sourceKey. documents lists the stored files that support the entry, its statement rows, and their statement files: read one with get_document.', core.getJournalEntrySchema, async (args) => ({
		...await core.getJournalEntry(db, args.entryId), documents: await storage.documentsFor(db, await storage.entryRefs(db, args.entryId)),
	}))
	tool('viewer', 'get_profit_and_loss', 'Read the P&L for an inclusive date range, on the accrual basis (the default) or with basis cash. The plain report and each period of compareWith also give the steps from the section of each account: operatingRevenue, costOfSales, grossProfit, operatingExpenses, operatingIncome, otherIncome, otherExpenses. Pass the reportBasis of get_books_config unless the user asks for the other basis. Optional: groupBy dimension for a column per coding value, groupBy contact for a row per customer or supplier, compareWith for a column per period, coding to filter lines, codingAsOf for earlier coding. With groupBy dimension or compareWith, each account lists its column amounts in amounts, in the order of columns. With groupBy contact, each row in contacts lists the accounts of that Contact. The plain totals stay at the top and equal the sum of the columns or rows. Pass accountId and the ledgerFilter of a column or row to get_account_ledger to list its lines. A cash-basis report has no ledgerFilter.', profitAndLossReportSchema, (args) => getProfitAndLossReport(db, args))
	tool('viewer', 'get_balance_sheet', 'Read the Balance Sheet through the given date, on the accrual basis (the default) or with basis cash. Pass the reportBasis of get_books_config unless the user asks for the other basis. On the cash basis, Invoices, Bills, and customer credits leave no receivable, payable, or customer credit balance, and the tax and asset lines of a document count as it is paid. Equity shows retained earnings and the earnings of the fiscal year. The section of each account gives cash, currentAssets, noncurrentAssets, currentLiabilities, and noncurrentLiabilities. Optional: compareWith for a column per earlier or later date, and difference.', balanceSheetReportSchema, (args) => getBalanceSheetReport(db, args))
	tool('viewer', 'get_cash_flow', 'Read the statement of cash flows of an inclusive date range by the indirect method, on the accrual basis: the net profit, the change of each account that is not cash in its activity (operating, investing, or financing), the net change in cash, and the cash at the start and the end. A positive amount provides cash. It needs at least one account with the section cash. Each account shows its net change, so read get_account_ledger for the gross amounts of an investing or financing account.', core.cashFlowSchema, (args) => core.getCashFlow(db, args))
	tool('viewer', 'get_trial_balance', 'Read the trial balance at the end of the given date: each account in a debit or credit column. Asset, Liability, and Equity accounts hold their balance from the first entry. Revenue and Expense accounts hold the fiscal year of the date, from fiscalYearStart, and retainedEarnings holds the profit of the earlier fiscal years. The totals include retainedEarnings and are equal.', core.trialBalanceSchema, (args) => core.getTrialBalance(db, args))
	tool('viewer', 'get_account_ledger', 'Read the lines of one Ledger Account in Journal order with the balance after each line. Optional coding, codingAsOf, and contactId filters select the lines of one P&L column or row.', core.accountLedgerSchema, (args) => core.getAccountLedger(db, args))
	tool('viewer', 'get_receivables_aging', 'Read the open Invoices by days past due and the unapplied credit of each customer.', settlements.agingSchema, (args) => settlements.getReceivablesAging(db, args))
	tool('viewer', 'get_payables_aging', 'Read the open Bills by days past due.', settlements.agingSchema, (args) => settlements.getPayablesAging(db, args))
	const exportCsvToolSchema = exports_.exportCsvSchema.extend({ includeText: z.boolean().default(true) })
	tool('viewer', 'export_csv', 'Get CSV totals, row count, and a download link for the Journal, general ledger, or a report. Use includeText false when you only need the metadata or file. The default includes CSV text up to 100,000 characters. With document storage, an export whose last date is in a closed period is stored at its first download: download.stored has its status, and a signed downloadUrl once it is stored.', exportCsvToolSchema, async ({ includeText, ...args }) => {
		const result = await exports_.exportCsvText(db, args, includeText ? 100_000 : 0)
		const query = new URLSearchParams(Object.entries({ from: args.from, to: args.to, asOf: args.asOf, basis: args.basis })
			.filter((entry): entry is [string, string] => entry[1] !== undefined))
		const stored = await storedExports.storedExportOf(db, bucket, url.origin, { kind: 'csv', input: args }, actor)
		return {
			...result,
			download: {
				...(stored ? { stored } : {}),
				...(oauthActor ? { url: url.origin + '/ledger/exports', note: 'Open Exports in the Books and sign in to download the file.' } : {
					url: url.origin + '/exports/csv/' + args.report + (query.size ? '?' + query : ''),
					headers: { Authorization: 'Bearer <your token>' },
					command: ['npm run export -- csv', args.report, ...[...query].map(([key, value]) => '--' + key.replace('asOf', 'as-of') + ' ' + value)].join(' '),
				}),
			},
		}
	})
	tool('viewer', 'export_year_end_package', 'Build the year-end package of a fiscal year for a tax preparer and return its manifest: one zip with the trial balance, P&L, Balance Sheet, general ledger, receivables and payables aging at the year end, the Contacts paid at or above threshold (for 1099 review), the close status, the Journal in Beancount, a README, and manifest.json. On the cash basis it also holds the cash-basis P&L and Balance Sheet. The manifest lists each file with its rows, the totals, and the checks that the package ran against the reports. Full tax IDs are in the package only for an owner or an accountant. With document storage, the package of a closed year without tax IDs is stored at its first download, and download.stored has its status and a signed downloadUrl. A package with tax IDs is never stored: it builds each time.', exports_.yearEndPackageSchema, async (args) => {
		const manifest = await exports_.countYearEndPackage(db, args, { actor, taxKeys })
		const query = new URLSearchParams({ fiscalYear: String(args.fiscalYear), threshold: args.threshold, basis: manifest.basis })
		const stored = await storedExports.storedExportOf(db, bucket, url.origin, { kind: 'year_end', input: { ...args, basis: manifest.basis } }, actor)
		return {
			manifest,
			download: {
				...(stored ? { stored } : {}),
				...(oauthActor ? { url: url.origin + '/ledger/exports', note: 'Open Exports in the Books and sign in to download the package.' } : {
					url: url.origin + '/exports/year-end?' + query,
					headers: { Authorization: 'Bearer <your token>' },
					command: `npm run export -- year-end --fiscal-year ${args.fiscalYear} --threshold ${args.threshold} --basis ${manifest.basis}`,
					note: 'The download reads the Books again. Its manifest.json is the record of the package.',
				}),
			},
		}
	})
	tool('bookkeeper', 'save_contact', 'Save a customer or supplier with contact and tax details. Tax registration numbers are protected and masked in output. Give a new Contact an idempotencyKey: a retry with the same key and details returns the Contact of the first call as it is now and writes nothing, and the key with other details is refused. An update takes the id and revision and no key.', contacts.saveContactSchema, (args) => contacts.saveContact(db, args, taxKeys))
	tool('owner', 'reencrypt_tax_ids', 'Encrypt each stored tax registration number of a Contact again with the LEDGER_TAX_KEY secret, so the numbers no longer depend on the owner token. Run it after you set LEDGER_TAX_KEY and before the owner token changes: a number encrypted with a key from the owner token cannot be read after that token changes. The result counts the numbers encrypted again, those already on the tax key, and those that no secret opens. get_books_config shows taxIds.withOwnerToken, which is zero when no number depends on the owner token.', contacts.reencryptTaxIdsSchema, () => contacts.reencryptTaxIds(db, taxKeys))
	tool('viewer', 'list_contacts', 'Find Contacts by name and read their basic details, in order of name. When more rows match, nextCursor gives the next page: pass it as cursor with the same filters. A record saved while you page can move or leave the filter.', contacts.listContactsSchema, (args) => contacts.listContacts(db, args))
	tool('viewer', 'get_contact', 'Read a Contact with each change to it and who made the change. The tax ID stays masked.', contacts.getContactSchema, async (args) => ({
		...await contacts.getContact(db, args.contactId), changes: await changesOf(db, 'contact', args.contactId),
	}))
	tool('bookkeeper', 'save_invoice', 'Save a draft customer Invoice. Unit prices and tax amounts use minor-unit strings. Each line credits its revenueAccountId at the issue: a Revenue account when the goods or the work are delivered by the issue date, or a Liability account such as deferred revenue when the customer is billed first. Recognize deferred revenue with a Journal Entry as the work is done: a debit to the Liability account and a credit to Revenue.', docs.saveInvoiceSchema, (args) => docs.saveInvoice(db, args))
	tool('viewer', 'get_invoice', 'Read a customer Invoice, its posting links, its balance due, each payment, credit, and write-off, each change to it and who made the change, and the documents stored for it.', docs.getInvoiceSchema, async (args) => ({
		...await docs.getInvoice(db, args.invoiceId), changes: await changesOf(db, 'invoice', args.invoiceId),
		documents: await storage.documentsFor(db, [{ type: 'invoice', id: args.invoiceId }]),
	}))
	tool('viewer', 'list_invoices', 'Find Invoices by status, Contact, or part of the number, latest issue date first. Each row shows the total and the balance due. When more rows match, nextCursor gives the next page: pass it as cursor with the same filters. A record saved while you page can move or leave the filter.', docs.listInvoicesSchema, (args) => docs.listInvoices(db, args))
	tool('bookkeeper', 'issue_invoice', 'Finalize a draft Invoice and post its accrual in one operation.', docs.issueInvoiceSchema, (args) => docs.issueInvoice(db, args))
	tool('bookkeeper', 'void_invoice', 'Void an issued Invoice with no payments. Posts the reversal of its issue entry on postingDate and sets the status to void.', docs.voidInvoiceSchema, (args) => docs.voidInvoice(db, args))
	tool('bookkeeper', 'record_invoice_payment', 'Record money received for an Invoice in an Asset account. A lower amount is a partial payment. The part above the balance due becomes a customer credit.', settlements.recordInvoicePaymentSchema, (args) => settlements.recordInvoicePayment(db, args))
	tool('bookkeeper', 'credit_invoice', 'Credit part or all of the balance due of an Invoice against the account of one of its lines (Revenue, or the Liability account of deferred revenue) and its tax, with a reason.', settlements.creditInvoiceSchema, (args) => settlements.creditInvoice(db, args))
	tool('bookkeeper', 'apply_customer_credit', 'Use the credit of a customer from an overpayment to lower the balance due of an Invoice.', settlements.applyCustomerCreditSchema, (args) => settlements.applyCustomerCredit(db, args))
	tool('accountant', 'write_off_invoice', 'Write off part or all of the balance due of an Invoice, with a reason. Give allowanceAccountId for the allowance method: the write-off lowers the allowance for credit losses, an Asset account with a credit balance, and posts no expense. Give expenseAccountId for the direct method: an Expense account, such as bad debt, takes the loss. Use the method of the Books: the allowance method for GAAP statements when credit losses are material.', settlements.writeOffInvoiceSchema, (args) => settlements.writeOffInvoice(db, args))
	tool('bookkeeper', 'save_bill', 'Save a draft supplier Bill. Each line names an Expense or Asset account.', docs.saveBillSchema, (args) => docs.saveBill(db, args))
	tool('viewer', 'get_bill', 'Read a supplier Bill, its posting links, its balance due, each payment, each change to it and who made the change, and the documents stored for it, such as the Bill of the supplier.', docs.getBillSchema, async (args) => ({
		...await docs.getBill(db, args.billId), changes: await changesOf(db, 'bill', args.billId),
		documents: await storage.documentsFor(db, [{ type: 'bill', id: args.billId }]),
	}))
	tool('viewer', 'list_bills', 'Find Bills by status, Contact, or part of the number, latest Bill date first. Each row shows the total and the balance due. When more rows match, nextCursor gives the next page: pass it as cursor with the same filters. A record saved while you page can move or leave the filter.', docs.listBillsSchema, (args) => docs.listBills(db, args))
	tool('bookkeeper', 'approve_bill', 'Approve a draft Bill and post its cost and payable on the Bill date in one operation.', docs.approveBillSchema, (args) => docs.approveBill(db, args))
	tool('bookkeeper', 'void_bill', 'Void an approved Bill with no payments. Posts the reversal of its approval entry on postingDate.', docs.voidBillSchema, (args) => docs.voidBill(db, args))
	tool('bookkeeper', 'record_bill_payment', 'Record a payment of a Bill from an Asset account. A lower amount is a partial payment.', settlements.recordBillPaymentSchema, (args) => settlements.recordBillPayment(db, args))
	tool('accountant', 'upsert_accounting_scenario', 'Save a custom scenario: the rulebook of confirmed treatments, coding rules, and close review checks. Give rule and rationale in plain language, confirmedBy and confirmedOn from the owner, and tags (grouped by the first). Every check takes optional key (unique in the scenario, required for coding rules and review kinds), severity (blocking, review, or info; default blocking), active (default true), and label. statement_rule covers one accountId or several accountIds using a shared match (descriptionIncludes, descriptionExcludes, payeeKeys, direction, amount, from/to, dayOfMonth, sources, any), checks allowedAccountIds after reclasses, and can carry code (offsetAccountId or split with percentages and one remainder, optional contactId, coding, memo with {description}, priority 0-1000, autoPost) so bank imports suggest and post rows. Review kinds (large_entries, new_counterpart, unusual_balance, clearing_account, flux) evaluate period-relative close checks with account scopes. Set dryRun true to validate and preview added or changed checks against real rows and periods without saving. A scenario holds 1 to 50 checks. Use expectedRevision 0 for a new ID and the current revision to update.', scenarios.upsertAccountingScenarioSchema, (args) => scenarios.upsertAccountingScenario(db, args))
	tool('viewer', 'list_accounting_scenarios', 'List custom scenarios saved in these Books. Use nextAfter as after to fetch more. Pass accountId (or codingOnly: true) to list active coding rules flattened in priority order for an import in one call.', scenarios.listAccountingScenariosSchema, (args) => scenarios.listAccountingScenarios(db, args))
	tool('viewer', 'run_accounting_scenario', 'Use run_accounting_scenarios with an id for the same detailed check. This name supports earlier clients and records the run with your grant.', scenarios.runAccountingScenarioSchema, (args) => scenarios.runAccountingScenario(db, args), false)
	tool('viewer', 'run_accounting_scenarios', 'Run saved custom scenarios and record each run with your grant. Give an id for one scenario and all its checks, including up to 50 rows that fail a statement rule and up to 500 structured items. Optional periodEnd sets the period end for period-relative checks (defaults to the last month end after the closed-through date). Without an id, get a summary of all scenarios with details for failed checks.', scenarios.runAccountingScenariosSchema, ({ id, periodEnd }) =>
		id === undefined ? scenarios.runAccountingScenarios(db, 'mcp', undefined, periodEnd) : scenarios.runAccountingScenario(db, { id, periodEnd }), false)
	tool('viewer', 'import_bank_csv', 'Preview a statement CSV or apply reviewed rows. Prefer the repository CLI for files. The result includes duplicate, correction and match candidates, plus payeeKey and a coding suggestion (tier: match, rule, history_high, history_medium, or needs_review) with evidence on ready, reversed_transaction, and possible_match rows. A row whose entry was reversed shows as reversed_transaction; post or match it again with repostReversed. Map a card Post Date column to mapping.postDate and the transaction date to mapping.date: each row posts on its transaction date, and a reconciliation places it on its statement by the post date. A preview row with postDateToRecord was imported with no post date; post it again to record the post date, which comes back post_date_recorded. In post mode, pass acceptSuggestion (tier string or { tier, rule?, lines? }) in place of offsetAccountId, contactId, and coding to post the current suggestion and record its rule, revision, and tier on the statement row; the row is refused with the current suggestion if it changed. A row posted to an offsetAccountId can name its Contact in contactId, so the P&L grouped by Contact shows it under that Contact. A row with an Invoice or a Bill takes the Contact of the document. A preview row that a statement rule covers lists it in scenarioRules with its allowedAccountIds; posting outside it is refused unless acceptScenarioMismatch names the scenario ID. After a post, scenarioRuns gives the result of each scenario with a rule for a posted row. Posting, matching and correcting need Bookkeeper access and the DOCUMENTS bucket. A post keeps the CSV and links any sourceDocumentIds to its fingerprint.', importBankCsvSchema, (args) => {
		if (args.mode === 'post' && !hasRole(actor, 'bookkeeper')) {
			throw new LedgerError('Applying statement rows needs the role bookkeeper or a higher role.', 403)
		}
		return importBankCsv(db, args, bucket)
	}, false)
	tool('viewer', 'list_changes', 'List the change records of Contacts, Invoices, Bills, the Books settings and chart, and accounting scenarios, latest first. Each record names the grant, the time, the action, and the old and new values of the fields that changed. Filter by entityType, entityId, grantId, and an inclusive UTC date range. Use the returned cursor for the next page. Postings are in the Journal.', listChangesSchema, (args) => listChanges(db, args))
	tool('viewer', 'get_close_status', 'Read the closed-through date and the close records. With periodEnd, also run the checks of that close and write nothing. Active scenario checks fold by severity into scenarios_pass (blocking: lists failing scenarioIds and ruleKeys), review_items (review: lists each failing item with its latest acknowledgment and whether it is stale), and scenario_info (info: shown without stopping a close). With document storage, documents_verified has severity info: it compares stored files of the period with the bucket, lists missing or changed files in documentIds, and never stops a close. checksPass covers blocking checks, acknowledgedChecksPass covers review items, and infoChecksPass covers info checks (reviewChecksPass is a deprecated alias of infoChecksPass).', close.closeStatusSchema, (args) => close.getCloseStatus(db, args, bucket))
	tool('accountant', 'acknowledge_close_items', 'Record per-item acknowledgments for failing review scenario checks of periodEnd. Give up to 200 { key, note } items (each note 10 to 2,000 characters). Every key must be a current review item of that period; each acknowledgment stores the item fingerprint so a later change to the item marks it stale. Under dual control, a grant cannot acknowledge an item whose entry (or an entry of that account item) it posted.', close.acknowledgeCloseItemsSchema, (args) => close.acknowledgeCloseItems(db, args))
	tool('accountant', 'close_period', 'Close the Books through periodEnd. No entry posts on or before that date after the close. Failing review_items always stop the close until each item has a current acknowledgment from acknowledge_close_items; acceptFailedChecks never covers review items. Failing blocking checks stop the close unless acceptFailedChecks is true, with the reason in note. No close accepts a Journal that does not balance. With the dualControl setting, a close with failed blocking checks needs an owner. Reconcile each account marked reconcile through periodEnd first. Info checks (documents_verified, scenario_info) are recorded with the close and never stop it.', close.closePeriodSchema, (args) => close.closePeriod(db, args, bucket))
	tool('accountant', 'reopen_period', 'Reopen the latest closed period with a reason. The close record stays for review.', close.reopenPeriodSchema, (args) => close.reopenPeriod(db, args))
	tool('bookkeeper', 'seal_journal', 'Seal the entries posted after the latest seal: store a SHA-256 hash of them, chained to the seal before. A later change to a sealed entry that went around the Worker shows in verify_journal. Seal after each period close and before a year-end package. One call seals at most 20,000 entries: call again while unsealedEntries is above zero. Give the owner the hash of the seal to keep outside the Books.', sealJournalSchema, (args) => sealJournal(db, args))
	tool('viewer', 'verify_journal', 'Compute each seal of the Journal again from the posted entries and compare it with the stored hash. verified is true when each sealed entry is as it was sealed. failures lists each seal that differs. Entries after the latest seal are not covered: unsealedEntries counts them. Compare latestSeal.hash with the copy that the owner keeps.', verifyJournalSchema, () => verifyJournal(db))
	tool('bookkeeper', 'record_statement_balance', 'Record the closing balance of a bank or card statement on its statement date, and optionally its opening balance at the start of periodStart. Balances are integer strings in minor units with the sign of the Ledger: debit positive, so a card balance owed is negative. A record is permanent. To correct a value, record it again: the latest record of a date counts, and the reconciliation warns of the change.', reconcile.recordStatementBalanceSchema, (args) => reconcile.recordStatementBalance(db, args))
	tool('viewer', 'reconcile_account', 'Reconcile a bank or card account through a statement date. A statement row counts on its post date when the import had one, else on its bank date, so a charge that posts after the statement date is an outstanding line. Returns the ledger balance, the statement balance, the difference and each part of it: outstanding journal lines with no statement row, statement rows with no journal line, statement rows missing from the import, and an opening difference. Exceptions stop the reconciliation. Warnings show a possible duplicate, a possible wrong match, or a changed statement balance. Give statementFile (the statement CSV and the mapping of the import) to list each row of the period that is not imported by name; prefer the repository CLI for files. In the first reconciliation of an account, name the entries before the statement start that the bank had not shown by then in outstandingAtStart. Writes nothing unless complete is true, which stores the reconciliation and needs the role bookkeeper. With document storage, a reconciliation that completes keeps its statementFile as a document, and reconciliation.documents lists it. A warning needs acceptWarnings.', reconcile.reconcileAccountSchema, async (args) => {
		if (args.complete && !hasRole(actor, 'bookkeeper')) {
			throw new LedgerError('Completing a reconciliation needs the role bookkeeper or a higher role.', 403)
		}
		const result = await reconcile.reconcileAccount(db, args, bucket)
		if (!result.reconciliation) return result
		const documents = await storage.documentsFor(db, [{ type: 'reconciliation', id: result.reconciliation.id }])
		return { ...result, reconciliation: { ...result.reconciliation, documents } }
	}, false)
	tool('bookkeeper', 'mark_duplicate_statement_row', 'Record that a statement row repeats another row of the same account, such as one transaction in two overlapping exports. Reverse the entry of the repeated row first. The record is permanent: the row leaves the statement and the reconciliation, and the importer shows it as posted with the other row.', markDuplicateStatementRowSchema, (args) => markDuplicateStatementRow(db, args))
	tool('accountant', 'reopen_reconciliation', 'Reopen the latest completed reconciliation of an account with a reason. The record stays for review. A reconciliation in a closed period reopens after the period reopens.', reconcile.reopenReconciliationSchema, (args) => reconcile.reopenReconciliation(db, args))
	tool('viewer', 'list_reconciliations', 'Read the accounts marked to reconcile with the date each is reconciled through and whether that reconciliation is stale, and the reconciliations and statement balances, latest first, each with the documents stored for it.', reconcile.listReconciliationsSchema, async (args) => {
		const result = await reconcile.listReconciliations(db, args)
		const documents = await storage.documentsFor(db, [
			...result.reconciliations.map(({ id }) => ({ type: 'reconciliation' as const, id })),
			...result.statementBalances.map(({ id }) => ({ type: 'statement_balance' as const, id: String(id) })),
		])
		const of = (type: string, id: string) => documents.filter(({ link }) => link.type === type && link.id === id)
		return {
			...result,
			reconciliations: result.reconciliations.map((record) => ({ ...record, documents: of('reconciliation', record.id) })),
			statementBalances: result.statementBalances.map((balance) => ({ ...balance, documents: of('statement_balance', String(balance.id)) })),
		}
	})
	tool('viewer', 'list_documents', 'List the documents that the Books store, latest first: the statement CSV of each import, statement PDFs, receipts, source files such as the Bill of a supplier, and exports of closed periods. Each row has the SHA-256 hash and the size of the file, who stored it, the date it is kept until, and each record it is linked to. Filter by kind, by one record (entityType and entityId), by the UTC dates it was stored between, or with unlinked true for the documents that wait for a link, such as receipts to match. Use nextCursor as cursor for the next page.', storage.listDocumentsSchema, async (args) => {
		storage.requireBucket(bucket)
		return storage.listDocuments(db, args)
	})
	tool('viewer', 'get_document', 'Read one document with its links and a signed downloadUrl. The URL downloads the file with no token for 5 minutes, and each call gives a new one: fetch it with curl or the command in the result. Do not write a download URL into a note, a memo, or a record. A purged document has its record and its hash, and no URL.', storage.getDocumentSchema, (args) => storage.getDocument(db, bucket, url.origin, args.documentId))
	tool('viewer', 'list_stored_exports', 'List the exports that the Books store and those that build, latest first. An export of a closed period is stored at its first download, so the Books keep what a tax preparer received. Each row has its parameters, the close it was built under, its status (building, stored, or failed), the rows written, and its document. A reopen keeps the row with its close, and the next close gets a new export.', none, () => storedExports.listStoredExports(db, bucket))
	tool('viewer', 'get_stored_export', 'Read one stored export or its build: the status, rowsWritten against expectedRows while it builds, and the document once it is stored. Read the file with get_document.', storedExports.getStoredExportSchema, (args) => storedExports.getStoredExport(db, bucket, args.exportId))
	tool('bookkeeper', 'create_upload', 'Ask to upload a file that the Books keep: a receipt (a photo or a PDF), the PDF of a statement, a whole statement CSV, or a source file such as the Bill of a supplier. Give the kind, the file name, the content type, the size in bytes, and the SHA-256 of the file, and optionally the record it supports in link. The result has uploadUrl: send the bytes there with PUT, for example with the curl command in the result. The file does not pass through a tool call. The URL takes that one file once in the next 15 minutes, with no token, and its response is the document. When the Books already hold a file with the hash, the result is that document and no URL. A file is at most 25 MB. Do not write an upload URL into a note or a record.', uploads.createUploadSchema, (args) => uploads.createUpload(db, bucket, url.origin, args))
	tool('bookkeeper', 'get_upload', 'Read how far an upload has come: waiting (no byte has come), receiving with bytesReceived, stored with documentId, failed with the reason in failure (wrong hash, wrong type, wrong size, or the connection ended), or expired. After failed or expired, ask for a new URL with create_upload. You read the uploads of your own grant, and an accountant reads each one.', uploads.getUploadSchema, (args) => uploads.getUpload(db, bucket, args.uploadId))
	tool('bookkeeper', 'list_uploads', 'List the uploads of the last day with their status, latest first: those of your own grant, or each one for an accountant.', none, () => uploads.listUploads(db, bucket, hasRole(actor, 'accountant')))
	tool('bookkeeper', 'link_document', 'Link a stored document to a record that it supports: a Journal Entry, an Invoice, a Bill, a statement row, a statement balance, a reconciliation, or the fingerprint of a statement file. A document can support many records, and a link is permanent. Use it to match a receipt from list_documents with unlinked true to its entry or to the statement row of its card charge.', storage.linkDocumentSchema, (args) => storage.linkDocument(db, bucket, args))
	tool('accountant', 'verify_documents', 'Compare each stored document with its object in the bucket: the size, and the SHA-256 that R2 checked when the Worker stored it. A person with the Cloudflare account can delete or replace an object, and this shows it. findings lists each document whose object is missing or changed, and each purged document whose object remains. objectsWithNoDocument lists the objects that no document names. With documentId, it also reads the bytes of that document and computes their SHA-256. verified is true when nothing is listed.', storage.verifyDocumentsSchema, (args) => storage.verifyDocuments(db, bucket, args))
	tool('owner', 'hold_document', 'Set or lift a legal hold on a stored document, with the reason. No purge removes a document on hold. Each hold and each lift is kept, and get_document lists them in holds.', storage.holdDocumentSchema, (args) => storage.holdDocument(db, bucket, args))
	tool('owner', 'purge_document', 'Remove the bytes of a stored document from the bucket for good, with the reason, such as a request to erase personal data that the law no longer requires. The record of the document stays with its hash, who purged it, and why, so the Books still show that the file existed. A purge is refused before retainUntil of the document, under a legal hold, and for a document of a record in an open period. It cannot be undone: get the approval of the owner for each document.', storage.purgeDocumentSchema, (args) => storage.purgeDocument(db, bucket, args))
	tool('owner', 'list_access', 'Read each grant and revoke of access to the Books. A grant that a person signs in to in the browser shows that person in personId, personName, and personEmail. invites lists the invites that no one has opened yet.', none, () => access.listAccess(db))
	tool('owner', 'invite_person', 'Invite a person to the Books with a role. The result shows the invite link once: give it to the person, who opens it within 7 days, confirms their name, and registers a passkey. They then sign in at /ledger with the passkey, and their work in the browser is recorded with the grant. No one holds a token of that grant. With email and a mail sender on the deployment, the Worker also sends the link, emailed is true, and the person can join with a code to that address in place of a passkey: they then sign in with a code by email, and a change of access still needs a passkey. To change the role of a person who already signs in, revoke their grant with revoke_access, then call this tool with their personId from list_access: they get the new grant at once and no link.', invitePersonSchema, async (args) => invitePerson(db, args, { origin: url.origin, send: await mailSender(env, url) }))
	tool('owner', 'change_role', 'Give a person another role. A role of a grant never changes, so this revokes the grant and makes a new one in one step. A person who signs in keeps their passkeys, gets the new grant at once, and signs in again. For a person who has not opened their invite, the old link ends and the result shows a new link once. You do not change the role of your own grant. For an agent, or a person with a token, revoke the grant and call grant_access.', changeRoleSchema, async (args) => changeRole(db, args, { origin: url.origin, send: await mailSender(env, url) }))
	tool('owner', 'grant_access', 'Grant a role to an agent, or to a person who works through a tool with a token, such as the repository CLI. The result shows the token of the grant once. For a person who signs in to the browser, use invite_person.', access.grantAccessSchema, (args) => access.grantAccess(db, args))
	tool('owner', 'revoke_access', 'End the access of a grant with a reason. The grant stays in the access records. The browser sessions of the grant end, and so does an invite to it that no one has opened.', access.revokeAccessSchema, (args) => access.revokeAccess(db, args))

	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	})
	await server.connect(transport)
	let parsedBody: unknown
	if (request.method === 'POST' && request.headers.get('content-type')?.includes('application/json')) {
		try {
			parsedBody = JSON.parse(await boundedText(request, 480_000))
		} catch (error) {
			if (error instanceof LedgerError) return jsonError(error.message, error.status)
			return jsonError('Invalid JSON request.', 400)
		}
	}
	const response = await transport.handleRequest(request, { parsedBody })
	const headers = new Headers(response.headers)
	headers.set('Cache-Control', 'no-store')
	return new Response(response.body, { status: response.status, headers })
}

/** The JSON reads of the browser app. Each one needs a browser session, and none writes. */
async function serveApi(url: URL, env: Env, actor: Actor) {
	const db = env.DB
	let path: string[]
	try {
		path = url.pathname.slice('/ledger/api/'.length).split('/').map(decodeURIComponent)
	} catch {
		return jsonError('The path is not valid.', 400)
	}
	const query = browser.queryOf(url)
	const parse = <Schema extends z.ZodType>(schema: Schema) => {
		const parsed = schema.safeParse(query)
		if (!parsed.success) throw new LedgerError('Choose valid filters: ' + parsed.error.issues.map((issue) => issue.message).join(' '), 400)
		return parsed.data as z.infer<Schema>
	}
	const [resource, id, ...rest] = path
	if (rest.length) return jsonError('Not found.', 404)
	let body: unknown
	if (resource === 'config' && !id) body = await browser.readConfig(db, actor, documentsConfig(env))
	else if (resource === 'documents') {
		storage.requireBucket(env.DOCUMENTS)
		body = id ? await storage.readDocumentById(db, id) : await storage.listDocuments(db, parse(browser.documentsQuerySchema))
	}
	else if (resource === 'uploads' && !id) body = await uploads.listUploads(db, env.DOCUMENTS, true)
	else if (resource === 'stored-exports' && !id) body = await storedExports.listStoredExports(db, env.DOCUMENTS)
	else if (resource === 'entries' && !id) body = await browser.readLedgerPage(db, parse(browser.ledgerQuerySchema))
	else if (resource === 'summary' && !id) body = await browser.readLedgerSummary(db, parse(browser.ledgerQuerySchema))
	else if (resource === 'entries' && id) body = await browser.readEntry(db, id)
	else if (resource === 'invoices') body = id ? await browser.readInvoice(db, id) : await browser.readInvoices(db, parse(browser.listQuerySchema))
	else if (resource === 'bills') body = id ? await browser.readBill(db, id) : await browser.readBills(db, parse(browser.listQuerySchema))
	else if (resource === 'contacts') body = id ? await browser.readContact(db, id) : await browser.readContacts(db, parse(browser.listQuerySchema))
	else if (resource === 'changes' && !id) body = await listChanges(db, parse(browser.changesQuerySchema))
	else if (resource === 'search' && !id) body = await searchBooks(db, parse(searchQuerySchema).q, { documents: Boolean(env.DOCUMENTS) })
	else if (resource === 'scenarios') {
		body = id ? await scenarioPage.readScenarioDetail(db, id) : await scenarioPage.readScenarioList(db)
		if (!body) return jsonError('The Books have no scenario ' + id + '.', 404)
	}
	else return jsonError('Not found.', 404)
	return Response.json(body, { headers: securityHeaders })
}

const documentsConfig = (env: Env) => ({ stored: Boolean(env.DOCUMENTS), maxUploadBytes: uploads.maxUploadBytes })

async function parseJsonBody<Schema extends z.ZodType>(
	request: Request,
	schema: Schema,
	{ maxSize = 8192, contentTypeError = 'Send JSON.', invalidMessage }: { maxSize?: number; contentTypeError?: string; invalidMessage?: string } = {},
) {
	if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
		throw new LedgerError(contentTypeError, 415)
	}
	let input: unknown
	try {
		input = JSON.parse(await boundedText(request, maxSize))
	} catch (error) {
		if (error instanceof LedgerError) throw error
		throw new LedgerError('Invalid JSON request.', 400)
	}
	const parsed = schema.safeParse(input)
	if (!parsed.success) throw new LedgerError(invalidMessage ?? parsed.error.issues.map((i) => i.message).join(' '), 400)
	return parsed.data as z.infer<Schema>
}

async function writeDocuments(request: Request, url: URL, env: Env, actor: Actor) {
	const path = url.pathname.slice('/ledger/api/'.length).split('/')
	const grant = (minimum: Role, what: string) => {
		if (!hasRole(actor, minimum)) {
			throw new LedgerError(`${what} needs the role ${minimum}${minimum === 'owner' ? '' : ' or a higher role'}. Your role is ${actor.role}.`, 403)
		}
	}
	const json = (value: unknown) => Response.json(value, { headers: securityHeaders })
	const db = env.DB
	if (path.length === 1 && path[0] === 'uploads') {
		grant('bookkeeper', 'An upload')
		const input = await parseJsonBody(request, uploads.createUploadSchema)
		return json(await runAs(actor, () => uploads.createUpload(db, env.DOCUMENTS, url.origin, input)))
	}
	if (path.length === 3 && path[0] === 'documents' && path[2] === 'download') {
		grant('viewer', 'A download')
		storage.requireBucket(env.DOCUMENTS)
		const document = await storage.readDocumentById(db, path[1]!)
		if (document.purged) return jsonError('This document is purged. The Books keep its record and its hash.', 410)
		const signed = await storage.downloadUrl(db, url.origin, document.id)
		return json({ downloadUrl: signed.url, expiresAt: signed.expiresAt })
	}
	if (path.length === 3 && path[0] === 'documents' && path[2] === 'links') {
		grant('bookkeeper', 'A link')
		const link = await parseJsonBody(request, storage.recordLinkSchema)
		return json(await runAs(actor, () => storage.linkDocument(db, env.DOCUMENTS, { documentId: path[1]!, link })))
	}
	return jsonError('Not found.', 404)
}

/**
 * A download of an export: `csv/<report>` or `year-end`. A viewer or a higher
 * role reads it, the same as the reports. The file streams as it is written,
 * so the response starts once the export has read its reports and checked its
 * input. An error before that is a JSON error. An error after it ends the
 * download early, and a zip without its end record does not open.
 *
 * An export of a closed period is stored: the first request builds it, sends
 * it to its reader, and keeps it in the bucket, and each later request reads
 * the bucket. A request while it builds gets the status of the build with
 * 202, not a second build.
 */
async function serveExport(env: Env, url: URL, actor: Actor, prefix: string, ctx: ExecutionContext) {
	const db = env.DB
	let path: string[]
	try {
		path = url.pathname.slice(prefix.length).split('/').map(decodeURIComponent)
	} catch {
		return jsonError('The path is not valid.', 400)
	}
	const query = browser.queryOf(url)
	const parse = <Schema extends z.ZodType>(schema: Schema, value: unknown) => {
		const parsed = schema.safeParse(value)
		if (!parsed.success) throw new LedgerError('Choose a valid export: ' + parsed.error.issues.map((issue) => issue.message).join(' '), 400)
		return parsed.data as z.infer<Schema>
	}
	let run: (sink: ExportSink) => Promise<unknown>
	let fileName: string
	let contentType: string
	let zip = false
	let request: storedExports.ExportRequest
	if (path[0] === 'csv' && path.length === 2) {
		const input = parse(exports_.exportCsvSchema, { ...query, report: path[1] })
		request = { kind: 'csv', input }
		fileName = await exports_.downloadName(db, { kind: 'csv', input })
		contentType = 'text/csv; charset=utf-8'
		run = (sink) => exports_.exportCsv(db, input, sink)
	} else if (path[0] === 'year-end' && path.length === 1) {
		const input = parse(exports_.yearEndQuerySchema, query)
		request = { kind: 'year_end', input }
		fileName = await exports_.downloadName(db, { kind: 'year-end', fiscalYear: input.fiscalYear })
		contentType = 'application/zip'
		zip = true
		run = (sink) => exports_.yearEndPackage(db, input, { actor, taxKeys: { taxKey: env.LEDGER_TAX_KEY, ownerToken: env.LEDGER_AGENT_TOKEN } }, sink)
	} else return jsonError('Not found.', 404)

	const bucket = env.DOCUMENTS
	const target = bucket ? await storedExports.exportTarget(db, request, actor) : null
	let build: Awaited<ReturnType<typeof storedExports.startBuild>> = null
	if (bucket && target) {
		let stored = await storedExports.currentStoredExport(db, target)
		if (!stored) {
			build = await runAs(actor, () => storedExports.startBuild(db, bucket, target, { fileName, contentType: contentType.split(';')[0]! }))
			if (!build) stored = await storedExports.currentStoredExport(db, target)
		}
		if (stored?.status === 'stored') {
			const response = await storedExports.storedResponse(bucket, stored, securityHeaders)
			if (response) return response
		} else if (stored) {
			return Response.json(storedExports.buildingStatus(stored), { status: 202, headers: { ...securityHeaders, 'Retry-After': '2' } })
		}
	}

	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
	const writer = writable.getWriter()
	let started!: () => void
	const ready = new Promise<void>((resolve) => { started = resolve })
	// A build keeps each byte as it goes to the reader, and goes on when the reader leaves.
	let readerLeft = false
	const out: ByteWriter = !build ? writer : {
		async write(bytes) {
			await build.write(bytes)
			if (!readerLeft) await writer.write(bytes).catch(() => { readerLeft = true })
		},
		async close() {
			// The download ends once the copy is stored, so the next request reads it.
			await build.store().catch(async (error) => {
				console.error('Export ' + url.pathname + ' was not stored.', error)
				await build.fail(error)
			})
			await writer.close().catch(() => {})
		},
	}
	const inner: ExportSink = zip ? new ZipWriter(out) : new StreamSink(out)
	const sink: ExportSink = {
		file(name, write) {
			started()
			if (!build) return inner.file(name, write)
			return inner.file(name, (file) => write({
				async write(text) {
					await build.rows(text)
					await file.write(text)
				},
			}))
		},
		finish: () => inner.finish(),
	}
	const done = runAs(actor, async () => {
		await run(sink)
		await sink.finish()
	}).catch(async (error) => {
		await writer.abort(error).catch(() => {})
		await build?.fail(error)
		throw error
	})
	await Promise.race([ready, done])
	done.catch((error) => console.error('Export ' + url.pathname + ' failed after it started.', error))
	// The build of a stored export ends even when its reader leaves.
	if (build) ctx.waitUntil(done.catch(() => {}))
	return new Response(readable, {
		headers: {
			...securityHeaders,
			'Content-Type': contentType,
			'Content-Disposition': `attachment; filename="${fileName}"`,
		},
	})
}

/** A download for an agent or the CLI. It takes the bearer token of a grant or the owner token, as /mcp does. */
async function serveBearerExport(request: Request, url: URL, env: Env, ctx: ExecutionContext) {
	if (!env.LEDGER_AGENT_TOKEN) return jsonError('Set the owner token on this Worker.', 503)
	if (request.method !== 'GET') return jsonError('Method not allowed.', 405)
	const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1] ?? ''
	const actor = await actorOfBearer(bearer, env)
	if (!actor) return jsonError('A bearer token with access is required.', 401, { 'WWW-Authenticate': 'Bearer' })
	return serveExport(env, url, actor, '/exports/', ctx)
}

async function serveDocuments(request: Request, url: URL, env: Env) {
	const download = url.pathname.match(/^\/documents\/(doc_[0-9a-f]+)\/download$/)
	if (download) {
		if (request.method !== 'GET' && request.method !== 'HEAD') return jsonError('Method not allowed.', 405)
		return storage.serveDownload(request, url, env.DB, env.DOCUMENTS, download[1]!)
	}
	const upload = url.pathname.match(/^\/documents\/uploads\/(upl_[0-9a-f]+)$/)
	if (upload) {
		if (request.method !== 'PUT') return jsonError('Send the file with PUT.', 405, { Allow: 'PUT' })
		return uploads.receiveUpload(request, url, env.DB, env.DOCUMENTS, upload[1]!)
	}
	return jsonError('Not found.', 404)
}

async function serveScenarioFile(url: URL, env: Env) {
	const model = await scenarioPage.readScenarioFile(env.DB, scenarioPage.scenarioPageQuery(url))
	const status = model.selected && !model.scenarioCount ? 404 : 200
	return new Response(scenarioPage.renderScenarioMarkdown(model), {
		status,
		headers: {
			...securityHeaders,
			'Content-Type': 'text/markdown; charset=utf-8',
			'Content-Disposition': `inline; filename="scenarios-${model.ranAt.slice(0, 10)}.md"`,
		},
	})
}

async function saveBrowserSettings(request: Request, env: Env, actor: Actor) {
	if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
		return jsonError('Send the settings as JSON.', 415)
	}
	if (!hasRole(actor, 'accountant')) return jsonError('Only an accountant or an owner changes the settings.', 403)
	const data = await parseJsonBody(request, browser.browserSettingsSchema, {
		maxSize: 4096,
		contentTypeError: 'Send the settings as JSON.',
		invalidMessage: 'Choose a valid setting.',
	})
	await runAs(actor, () => core.configureBooks(env.DB, data))
	return Response.json(await browser.readConfig(env.DB, actor, documentsConfig(env)), { headers: securityHeaders })
}

async function checkBrowserScenarios(request: Request, url: URL, env: Env, actor: Actor) {
	const path = url.pathname.slice('/ledger/api/scenario-checks'.length).split('/').filter(Boolean)
	if (path.length > 1) return jsonError('Not found.', 404)
	let id: string | undefined
	try {
		id = path[0] === undefined ? undefined : decodeURIComponent(path[0])
	} catch {
		return jsonError('The path is not valid.', 400)
	}
	let periodEnd = url.searchParams.get('periodEnd') ?? undefined
	if (!periodEnd && request.headers.get('content-type')?.includes('application/json')) {
		const body = await request.json().catch(() => null) as { periodEnd?: unknown } | null
		if (typeof body?.periodEnd === 'string' && body.periodEnd) periodEnd = body.periodEnd
	}
	if (periodEnd !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(periodEnd)) return jsonError('Use YYYY-MM-DD for periodEnd.', 400)
	const checked = await runAs(actor, () => scenarioPage.checkScenarios(env.DB, id, periodEnd))
	if (!checked) return jsonError('The Books have no scenario ' + id + '.', 404)
	return Response.json(checked, { headers: securityHeaders })
}

const accountPath = /^\/ledger\/api\/(?:account|access|mail|mcp)(?:\/|$)/

/**
 * The browser: the sign-in pages, the app, and its JSON under /ledger/api.
 * Each request but a sign-in needs the session of a person. Each POST comes
 * from a page of this origin, and each write runs as the grant of the person.
 */
async function serveBrowser(request: Request, url: URL, env: Env, ctx: ExecutionContext) {
	if (isAuthPath(url.pathname)) return serveAuth(request, url, env, ctx)
	if (request.method === 'POST' && url.pathname.startsWith('/ledger/api/')) {
		if (!sameOrigin(request, url)) return jsonError('Origin is not allowed.', 403)
		const session = await readSession(request, url, env.DB)
		if (!session) return jsonError('Sign in to change the Books.', 401)
		if (url.pathname === '/ledger/api/settings') return saveBrowserSettings(request, env, session.actor)
		if (accountPath.test(url.pathname)) return serveAccount(request, url, env, session)
		if (/^\/ledger\/api\/(?:uploads|documents\/)/.test(url.pathname)) return writeDocuments(request, url, env, session.actor)
		if (/^\/ledger\/api\/scenario-checks(?:\/|$)/.test(url.pathname)) return checkBrowserScenarios(request, url, env, session.actor)
		return jsonError('Method not allowed.', 405)
	}
	if (request.method !== 'GET') return jsonError('Method not allowed.', 405)
	const session = env.LEDGER_AGENT_TOKEN ? await readSession(request, url, env.DB) : null
	if (url.pathname.startsWith('/ledger/api/')) {
		if (!session) return jsonError('Sign in to read the Ledger.', 401)
		if (url.pathname.startsWith('/ledger/api/exports/')) return serveExport(env, url, session.actor, '/ledger/api/exports/', ctx)
		if (accountPath.test(url.pathname)) return serveAccount(request, url, env, session)
		return serveApi(url, env, session.actor)
	}
	if (!session) {
		if (!env.LEDGER_AGENT_TOKEN) return html(renderNotice({ title: 'Sign-in is not ready', text: 'Set the owner token on this Worker.' }), 503)
		return loginPage(url, env, url.pathname + url.search)
	}
	if (scenarioPaths.test(url.pathname)) return serveScenarioFile(url, env)
	return appPage(url, env)
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const url = new URL(request.url)
		try {
			if (url.pathname === '/mcp') return await serveMcp(request, url, env)
			if (isMcpOAuthPath(url.pathname)) return await serveMcpOAuth(request, url, env.DB, env.LEDGER_AGENT_TOKEN)
			if (url.pathname.startsWith('/exports/')) return await serveBearerExport(request, url, env, ctx)
			if (url.pathname.startsWith('/documents/')) return await serveDocuments(request, url, env)
			// The scripts and styles of the browser app hold no data of the Books, so they need no session.
			if (url.pathname.startsWith('/ledger/assets/') && env.ASSETS) {
				if (request.method !== 'GET' && request.method !== 'HEAD') return jsonError('Method not allowed.', 405)
				return await env.ASSETS.fetch(request)
			}
			if (appPaths.test(url.pathname) || scenarioPaths.test(url.pathname) || isAuthPath(url.pathname) || url.pathname.startsWith('/ledger/api/')) {
				return await serveBrowser(request, url, env, ctx)
			}
			if (request.method === 'GET' && url.pathname === '/favicon.ico') return new Response(null, { status: 204 })
			if (request.method === 'GET' && url.pathname === '/') return redirect('/ledger')
			if (request.method === 'GET' && url.pathname === '/skill.md') {
				return new Response(agentSkill, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
			}
			return jsonError('Not found.', 404)
		} catch (error) {
			if (error instanceof LedgerError) return jsonError(error.message, error.status)
			console.error('Request to ' + url.pathname + ' failed.', error)
			return jsonError('The Ledger could not complete the request.', 500)
		}
	},
} satisfies ExportedHandler<Env>
