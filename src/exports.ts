import { z } from 'zod'
import { type Actor, hasRole } from './actor'
import { type BeancountAccount, BeancountWriter, decimal } from './beancount'
import { getPayablesAging } from './bills'
import { getCloseStatus } from './close'
import type { Basis } from './cash'
import {
	balanceSheetFrom,
	basisSchema,
	type Books,
	cashFlowFrom,
	checkDateRange,
	currentBooks,
	dayIn,
	getBalanceSheet,
	getBooksConfig,
	getCashFlow,
	getProfitAndLoss,
	getTrialBalance,
	ledgerBalancesFrom,
	LedgerError,
	profitAndLossFrom,
	rangeTotals,
	trialBalanceFrom,
} from './core'
import { contactDetails, decryptTaxIdentifier, type TaxKeys } from './documents'
import { getReceivablesAging } from './receivables'
import { latestSeal } from './seal'
import { CountingSink, type ExportSink, type FileWriter } from './zip'

/**
 * The exports of the Books: a CSV file of the Journal, the general ledger, or
 * a report, and the year-end package for a tax preparer. Each file reads the
 * same functions as the live reports, so its amounts are the amounts of those
 * reports. The Journal and the general ledger stream in pages, so a large
 * ledger holds one page in memory at a time.
 */

const date = z.iso.date()

export const csvReports = [
	'journal', 'general-ledger', 'trial-balance', 'profit-and-loss', 'balance-sheet', 'cash-flow', 'receivables-aging', 'payables-aging',
] as const
export type CsvReport = (typeof csvReports)[number]

export const exportCsvSchema = z.strictObject({
	report: z.enum(csvReports).describe('journal and general-ledger take from and to. profit-and-loss and cash-flow take from and to. trial-balance and balance-sheet take asOf. The aging reports take an optional asOf, today by default.'),
	from: date.optional(),
	to: date.optional(),
	asOf: date.optional(),
	basis: basisSchema.optional()
		.describe('accrual (the default) or cash, for profit-and-loss and balance-sheet. The Journal, the general ledger, and the trial balance are accrual. Pass the reportBasis of the Books.'),
})

const threshold = z.string().regex(/^(0|[1-9]\d{0,15})$/, 'Use a non-negative integer amount in minor units.')
export const yearEndPackageSchema = z.strictObject({
	fiscalYear: z.number().int().min(1900).max(9998)
		.describe('The calendar year in which the fiscal year ends. With a fiscal year that starts in July, 2026 is 2025-07-01 to 2026-06-30.'),
	threshold: threshold
		.describe('List each Contact paid this amount or more in the fiscal year, in minor units, for 1099 review. Example: "200000" for 2,000.00.'),
	basis: basisSchema.optional()
		.describe('With cash, the package also holds the P&L and the Balance Sheet on the cash basis. Its other files stay accrual, so they tie to the Journal. Left out, the package follows the reportBasis of the Books.'),
})
/** The year-end package from the search parameters of a download. */
export const yearEndQuerySchema = yearEndPackageSchema.extend({ fiscalYear: z.coerce.number().int().min(1900).max(9998) })

/**
 * The most Journal Lines that one request writes. A request past it fails
 * before it writes anything, and the message says to split the dates. The
 * year-end package writes each line of the year twice: in the general ledger
 * and in the Beancount Journal.
 */
export const maxExportLines = 250_000
const pageSize = 5_000

export type ExportContext = { actor: Actor; taxKeys: TaxKeys }

// --- CSV -------------------------------------------------------------------

/**
 * A text cell. A cell that a spreadsheet would read as a formula starts with
 * an apostrophe, so a memo such as `=HYPERLINK(...)` stays text.
 */
function text(value: string | number | null | undefined) {
	if (value === null || value === undefined) return ''
	let cell = String(value)
	if (/^[=+\-@\t\r]/.test(cell)) cell = "'" + cell
	return quote(cell)
}

const quote = (cell: string) => /[",\r\n]/.test(cell) || /^\s|\s$/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell

const row = (cells: string[]) => cells.join(',') + '\r\n'
const header = (names: string[]) => '\uFEFF' + row(names)

/** Amounts in a CSV file: a plain decimal with the scale of the currency, such as `-1280.50`. */
function amounts(scale: number) {
	const money = (amount: string | bigint) => decimal(amount, scale)
	/** The debit and the credit column of a signed amount. Zero leaves both empty. */
	const sides = (signed: bigint) => [signed > 0n ? money(signed) : '', signed < 0n ? money(-signed) : '']
	return { money, sides }
}

// --- Consistent reads --------------------------------------------------------

async function lastEntryNumber(db: D1Database) {
	const row = await db.prepare('SELECT COALESCE(MAX(sequence), 0) AS last FROM journal_entries WHERE posted = 1')
		.first<{ last: number }>()
	return row?.last ?? 0
}

/**
 * Runs `read` with no posting in between. Entry numbers have no gaps, so the
 * same last entry number before and after means that the reports read the
 * Journal through that entry. The streamed pages then read through the same
 * entry, so an export agrees with its reports while others post.
 */
async function stable<Value>(db: D1Database, read: () => Promise<Value>) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const through = await lastEntryNumber(db)
		const value = await read()
		if (await lastEntryNumber(db) === through) return { through, value }
	}
	throw new LedgerError('Entries were posted while the export read the Books. Try again.', 409)
}

async function lineCount(db: D1Database, from: string, to: string, through: number) {
	const row = await db.prepare(`
		SELECT COUNT(*) AS lines, COUNT(DISTINCT entry.id) AS entries
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND entry.sequence <= ?1 AND entry.posting_date BETWEEN ?2 AND ?3
	`).bind(through, from, to).first<{ lines: number; entries: number }>()
	return { lines: row?.lines ?? 0, entries: row?.entries ?? 0 }
}

function checkSize(lines: number, what: string) {
	if (lines > maxExportLines) {
		throw new LedgerError(
			`${what} has ${lines} Journal Lines. One export writes at most ${maxExportLines}. Split the dates into shorter ranges, such as quarters.`,
			413,
		)
	}
}

async function requireBooks(db: D1Database) {
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before exporting.', 409)
	return books
}

/** Signed balances by account through the day before `from`, read through one entry number. */
async function balancesBefore(db: D1Database, from: string, through: number) {
	const { results } = await db.prepare(`
		SELECT line.account_id AS accountId,
			CAST(SUM(line.amount / 1000000) AS TEXT) AS high, CAST(SUM(line.amount % 1000000) AS TEXT) AS low
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND entry.sequence <= ?1 AND entry.posting_date < ?2
		GROUP BY line.account_id
	`).bind(through, from).all<{ accountId: string; high: string; low: string }>()
	return new Map(results.map(({ accountId, high, low }) => [accountId, BigInt(high) * 1_000_000n + BigInt(low)]))
}

function dayBefore(day: string) {
	const value = new Date(day + 'T00:00:00.000Z')
	value.setUTCDate(value.getUTCDate() - 1)
	return value.toISOString().slice(0, 10)
}

// --- The Journal, in pages ---------------------------------------------------

type JournalLineRow = {
	sequence: number
	entryId: string
	postingDate: string
	eventDate: string | null
	memo: string | null
	entrySourceType: string | null
	entrySourceId: string | null
	contactName: string | null
	postedBy: string | null
	lineNumber: number
	accountId: string
	accountName: string
	amount: string
	sourceType: string | null
	sourceId: string | null
	coding: string
}

/** Each posted line in the dates, through one entry number, in Journal order, a page at a time. */
async function* journalPages(db: D1Database, from: string, to: string, through: number) {
	let after: [string, number, number] | null = null
	while (true) {
		const results: JournalLineRow[] = (await db.prepare(`
			SELECT entry.sequence, entry.id AS entryId, entry.posting_date AS postingDate, entry.event_date AS eventDate,
				entry.memo, entry.source_type AS entrySourceType, entry.source_id AS entrySourceId,
				contact.name AS contactName, grant.name AS postedBy, line.line_number AS lineNumber,
				line.account_id AS accountId, account.name AS accountName, CAST(line.amount AS TEXT) AS amount,
				line.source_type AS sourceType, line.source_id AS sourceId,
				(SELECT json_group_object(dimension_id, value) FROM journal_line_coding WHERE line_id = line.id) AS coding
			FROM journal_entries AS entry
			JOIN journal_lines AS line ON line.entry_id = entry.id
			JOIN accounts AS account ON account.id = line.account_id
			LEFT JOIN contacts AS contact ON contact.id = entry.contact_id
			LEFT JOIN access_grants AS grant ON grant.id = entry.posted_by
			WHERE entry.posted = 1 AND entry.sequence <= ?1 AND entry.posting_date BETWEEN ?2 AND ?3
				AND (?4 IS NULL OR (entry.posting_date, entry.sequence, line.line_number) > (?4, ?5, ?6))
			ORDER BY entry.posting_date, entry.sequence, line.line_number LIMIT ?7
		`).bind(through, from, to, ...(after ?? [null, null, null]), pageSize).all<JournalLineRow>()).results
		if (results.length) yield results
		if (results.length < pageSize) return
		const last = results.at(-1)!
		after = [last.postingDate, last.sequence, last.lineNumber]
	}
}

type Dimension = { id: string; name: string }

/** The Journal as CSV: one row for each line. */
async function writeJournalCsv(
	db: D1Database, file: FileWriter,
	scope: { from: string; to: string; through: number; scale: number; dimensions: Dimension[] },
) {
	const { money } = amounts(scope.scale)
	await file.write(header([
		'entry_number', 'entry_id', 'posting_date', 'event_date', 'memo', 'contact', 'line_number',
		'account_id', 'account', 'debit', 'credit', ...scope.dimensions.map(({ id }) => 'coding_' + id),
		'source_type', 'source_id', 'posted_by',
	]))
	let lines = 0
	let debit = 0n
	let credit = 0n
	const entries = new Set<number>()
	for await (const page of journalPages(db, scope.from, scope.to, scope.through)) {
		let chunk = ''
		for (const line of page) {
			const amount = BigInt(line.amount)
			const coding = JSON.parse(line.coding) as Record<string, string>
			if (amount > 0n) debit += amount
			else credit -= amount
			lines++
			entries.add(line.sequence)
			chunk += row([
				String(line.sequence), text(line.entryId), line.postingDate, line.eventDate ?? '', text(line.memo),
				text(line.contactName), String(line.lineNumber), text(line.accountId), text(line.accountName),
				amount > 0n ? money(amount) : '', amount < 0n ? money(-amount) : '',
				...scope.dimensions.map(({ id }) => text(coding[id])),
				text(line.sourceType ?? line.entrySourceType), text(line.sourceId ?? line.entrySourceId), text(line.postedBy),
			])
		}
		await file.write(chunk)
	}
	return { rows: lines, entries: entries.size, lines, debit: debit.toString(), credit: credit.toString() }
}

// --- The general ledger ----------------------------------------------------

type LedgerAccount = { accountId: string; accountName: string; classification: string }

type GeneralLedgerResult = {
	rows: number
	lines: number
	debit: string
	credit: string
	opening: Map<string, bigint>
	closing: Map<string, bigint>
	activity: Map<string, bigint>
}

/**
 * Each account in report order: its balance before `from`, its lines in the
 * dates with the balance after each, and its balance at `to`. Balances are
 * signed: a debit balance is positive.
 */
async function writeGeneralLedger(
	db: D1Database, file: FileWriter,
	scope: { from: string; to: string; through: number; scale: number; accounts: LedgerAccount[] },
): Promise<GeneralLedgerResult> {
	const { money, sides } = amounts(scope.scale)
	const opening = await balancesBefore(db, scope.from, scope.through)
	const closing = new Map<string, bigint>()
	const activity = new Map<string, bigint>()
	await file.write(header([
		'row_type', 'account_id', 'account', 'classification', 'posting_date', 'entry_number', 'entry_id', 'memo', 'contact',
		'debit', 'credit', 'balance', 'source_type', 'source_id',
	]))
	let rows = 0
	let lines = 0
	let debit = 0n
	let credit = 0n
	let current = -1
	let balance = 0n
	let accountDebit = 0n
	let accountCredit = 0n
	const cells = (account: LedgerAccount) => [text(account.accountId), text(account.accountName), account.classification]
	const open = (index: number) => {
		const account = scope.accounts[index]!
		balance = opening.get(account.accountId) ?? 0n
		accountDebit = 0n
		accountCredit = 0n
		rows++
		return row(['opening', ...cells(account), scope.from, '', '', 'Balance before ' + scope.from, '', '', '', money(balance), '', ''])
	}
	const close = (index: number) => {
		const account = scope.accounts[index]!
		closing.set(account.accountId, balance)
		activity.set(account.accountId, accountDebit - accountCredit)
		rows++
		return row(['closing', ...cells(account), scope.to, '', '', 'Balance at ' + scope.to, '', money(accountDebit), money(accountCredit), money(balance), '', ''])
	}
	/** Closes the current account and opens each account up to `index`. */
	const advance = (index: number) => {
		let chunk = ''
		while (current < index) {
			if (current >= 0) chunk += close(current)
			current++
			if (current < scope.accounts.length) chunk += open(current)
		}
		return chunk
	}

	type Line = {
		n: number; sequence: number; entryId: string; postingDate: string; memo: string | null; contactName: string | null
		lineNumber: number; amount: string; sourceType: string | null; sourceId: string | null
	}
	const columns = `entry.sequence, entry.id AS entryId, entry.posting_date AS postingDate, entry.memo,
		contact.name AS contactName, line.line_number AS lineNumber, CAST(line.amount AS TEXT) AS amount,
		line.source_type AS sourceType, line.source_id AS sourceId`
	const write = async (results: Line[]) => {
		let chunk = ''
		for (const line of results) {
			chunk += advance(line.n)
			const amount = BigInt(line.amount)
			balance += amount
			if (amount > 0n) {
				accountDebit += amount
				debit += amount
			} else {
				accountCredit -= amount
				credit -= amount
			}
			rows++
			lines++
			chunk += row([
				'line', ...cells(scope.accounts[line.n]!), line.postingDate, String(line.sequence), text(line.entryId),
				text(line.memo), text(line.contactName), ...sides(amount), money(balance), text(line.sourceType), text(line.sourceId),
			])
		}
		await file.write(chunk)
	}

	// No query sorts the lines of the year. Accounts with few lines in the dates share a query that reads
	// them by account. An account with more lines than a page reads in pages along the posting order.
	const { results: counted } = await db.prepare(`
		SELECT line.account_id AS accountId, COUNT(*) AS lines
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND entry.sequence <= ?1 AND entry.posting_date BETWEEN ?2 AND ?3
		GROUP BY line.account_id
	`).bind(scope.through, scope.from, scope.to).all<{ accountId: string; lines: number }>()
	const counts = new Map(counted.map(({ accountId, lines }) => [accountId, lines]))
	let batch: number[] = []
	let batchLines = 0
	const readBatch = async () => {
		if (!batch.length) return
		const order = JSON.stringify(Object.fromEntries(batch.map((n) => [scope.accounts[n]!.accountId, n])))
		const { results } = await db.prepare(`
			WITH ord (account_id, n) AS (SELECT key, value FROM json_each(?1))
			SELECT ord.n, ${columns}
			FROM ord
			CROSS JOIN journal_lines AS line ON line.account_id = ord.account_id
			CROSS JOIN journal_entries AS entry ON entry.id = line.entry_id
			LEFT JOIN contacts AS contact ON contact.id = entry.contact_id
			WHERE entry.posted = 1 AND entry.sequence <= ?2 AND entry.posting_date BETWEEN ?3 AND ?4
			ORDER BY ord.n, entry.posting_date, entry.sequence, line.line_number
		`).bind(order, scope.through, scope.from, scope.to).all<Line>()
		await write(results)
		batch = []
		batchLines = 0
	}
	for (const [n, account] of scope.accounts.entries()) {
		const count = counts.get(account.accountId) ?? 0
		if (!count) continue
		if (count <= pageSize) {
			if (batchLines + count > pageSize) await readBatch()
			batch.push(n)
			batchLines += count
			continue
		}
		await readBatch()
		let after: [string, number, number] = [scope.from, 0, 0]
		while (true) {
			const { results } = await db.prepare(`
				SELECT ?1 AS n, ${columns}
				FROM journal_entries AS entry
				CROSS JOIN journal_lines AS line ON line.entry_id = entry.id AND line.account_id = ?2
				LEFT JOIN contacts AS contact ON contact.id = entry.contact_id
				WHERE entry.posted = 1 AND entry.sequence <= ?3 AND entry.posting_date >= ?4 AND entry.posting_date <= ?5
					AND (entry.posting_date, entry.sequence, line.line_number) > (?4, ?6, ?7)
				ORDER BY entry.posting_date, entry.sequence, line.line_number LIMIT ?8
			`).bind(n, account.accountId, scope.through, ...after.slice(0, 1), scope.to, ...after.slice(1), pageSize).all<Line>()
			await write(results)
			if (results.length < pageSize) break
			const last = results.at(-1)!
			after = [last.postingDate, last.sequence, last.lineNumber]
		}
	}
	await readBatch()
	await file.write(advance(scope.accounts.length))
	return { rows, lines, debit: debit.toString(), credit: credit.toString(), opening, closing, activity }
}

// --- Reports ---------------------------------------------------------------

type TrialBalance = Awaited<ReturnType<typeof getTrialBalance>>
type ProfitAndLoss = Awaited<ReturnType<typeof getProfitAndLoss>>
type BalanceSheet = Awaited<ReturnType<typeof getBalanceSheet>>
type CashFlow = Awaited<ReturnType<typeof getCashFlow>>
type ReceivablesAging = Awaited<ReturnType<typeof getReceivablesAging>>
type PayablesAging = Awaited<ReturnType<typeof getPayablesAging>>

async function writeTrialBalance(file: FileWriter, report: TrialBalance, scale: number) {
	const { money } = amounts(scale)
	const cell = (amount: string) => amount === '0' ? '' : money(amount)
	let text_ = header(['row_type', 'account_id', 'account', 'classification', 'debit', 'credit'])
	for (const account of report.accounts) {
		text_ += row(['account', text(account.accountId), text(account.accountName), account.classification, cell(account.debit), cell(account.credit)])
	}
	// The profit of the fiscal years before the one of the cutoff. It is not an account of the chart.
	text_ += row([
		'retained_earnings', '', `Retained earnings (before ${report.fiscalYearStart})`, 'equity',
		cell(report.retainedEarnings.debit), cell(report.retainedEarnings.credit),
	])
	text_ += row(['total', '', 'Total', '', money(report.totalDebit), money(report.totalCredit)])
	await file.write(text_)
	return { rows: report.accounts.length + 2 }
}

/**
 * Revenue shows a credit as positive and expenses a debit, so each section
 * adds up to its total. The subsection of an account is its part of a
 * multi-step P&L, and the subtotal rows give the steps.
 */
async function writeProfitAndLoss(file: FileWriter, report: ProfitAndLoss, scale: number) {
	const { money } = amounts(scale)
	let rows = 0
	let out = header(['row_type', 'section', 'subsection', 'account_id', 'account', 'amount'])
	const line = (type: string, section: string, label: string, amount: string) => {
		out += row([type, section, '', '', label, money(amount)])
		rows++
	}
	for (const [section, label, sign, total, order] of [
		['revenue', 'Total revenue', -1n, report.revenue, ['operating', 'other']],
		['expense', 'Total expenses', 1n, report.expenses, ['cost_of_sales', 'operating', 'other']],
	] as const) {
		// The accounts of a subsection stay together, in name order.
		for (const subsection of order) {
			for (const account of report.accounts.filter((account) => account.classification === section && account.section === subsection)) {
				out += row(['account', section, subsection, text(account.accountId), text(account.accountName), money(BigInt(account.signedAmount) * sign)])
				rows++
			}
		}
		line('total', section, label, total)
	}
	line('subtotal', 'operating_revenue', 'Operating revenue', report.operatingRevenue)
	line('subtotal', 'cost_of_sales', 'Cost of sales', report.costOfSales)
	line('subtotal', 'gross_profit', 'Gross profit', report.grossProfit)
	line('subtotal', 'operating_expenses', 'Operating expenses', report.operatingExpenses)
	line('subtotal', 'operating_income', 'Operating income', report.operatingIncome)
	line('subtotal', 'other_income', 'Other income', report.otherIncome)
	line('subtotal', 'other_expenses', 'Other expenses', report.otherExpenses)
	line('total', 'net_profit', 'Net profit', report.netProfit)
	await file.write(out)
	return { rows }
}

/** The statement of cash flows: the net profit, each account that explains part of the change in cash, and the cash at both ends. */
async function writeCashFlow(file: FileWriter, report: CashFlow, scale: number) {
	const { money } = amounts(scale)
	let rows = 0
	let out = header(['row_type', 'section', 'account_id', 'account', 'amount'])
	const line = (type: string, section: string, label: string, amount: string, accountId = '') => {
		out += row([type, section, text(accountId), text(label), money(amount)])
		rows++
	}
	line('net_profit', 'operating', 'Net profit', report.operating.netProfit)
	for (const item of report.operating.adjustments) line('account', 'operating', item.accountName, item.amount, item.accountId)
	line('total', 'operating', 'Net cash from operating activities', report.operating.total)
	for (const item of report.investing.items) line('account', 'investing', item.accountName, item.amount, item.accountId)
	line('total', 'investing', 'Net cash from investing activities', report.investing.total)
	for (const item of report.financing.items) line('account', 'financing', item.accountName, item.amount, item.accountId)
	line('total', 'financing', 'Net cash from financing activities', report.financing.total)
	line('total', 'net_change', 'Net change in cash', report.netChange)
	line('cash', 'start', `Cash at the start of ${report.from}`, report.cashAtStart)
	line('cash', 'end', `Cash at the end of ${report.to}`, report.cashAtEnd)
	await file.write(out)
	return { rows }
}

/** Assets show a debit as positive, liabilities and equity a credit, so each section adds up to its total. */
async function writeBalanceSheet(file: FileWriter, report: BalanceSheet, scale: number) {
	const { money } = amounts(scale)
	let rows = 0
	let out = header(['row_type', 'section', 'subsection', 'account_id', 'account', 'amount'])
	// The accounts of a subsection stay together, in name order: cash, then current, then noncurrent.
	const section = (name: 'asset' | 'liability' | 'equity', sign: bigint, order: (string | null)[]) => {
		for (const subsection of order) {
			for (const account of report.accounts.filter((account) => account.classification === name && account.section === subsection)) {
				out += row(['account', name, subsection ?? '', text(account.accountId), text(account.accountName), money(BigInt(account.signedAmount) * sign)])
				rows++
			}
		}
	}
	const line = (type: string, name: string, label: string, amount: string) => {
		out += row([type, name, '', '', text(label), money(amount)])
		rows++
	}
	section('asset', 1n, ['cash', 'current', 'noncurrent'])
	line('subtotal', 'current_assets', 'Current assets', report.currentAssets)
	line('subtotal', 'noncurrent_assets', 'Noncurrent assets', report.noncurrentAssets)
	line('total', 'asset', 'Total assets', report.assets)
	section('liability', -1n, ['current', 'noncurrent'])
	line('subtotal', 'current_liabilities', 'Current liabilities', report.currentLiabilities)
	line('subtotal', 'noncurrent_liabilities', 'Noncurrent liabilities', report.noncurrentLiabilities)
	line('total', 'liability', 'Total liabilities', report.liabilities)
	section('equity', -1n, [null])
	line('earnings', 'equity', `Retained earnings (before ${report.fiscalYearStart})`, report.retainedEarnings)
	line('earnings', 'equity', `Current year earnings (from ${report.fiscalYearStart})`, report.currentYearEarnings)
	line('total', 'equity', 'Total equity', report.equity)
	line('total', 'liabilities_and_equity', 'Total liabilities and equity', (BigInt(report.liabilities) + BigInt(report.equity)).toString())
	await file.write(out)
	return { rows }
}

const buckets = ['current', 'days1To30', 'days31To60', 'days61To90', 'over90'] as const

/** The open documents with the balance in the column of its bucket, the totals, and the control account. */
async function writeAging(file: FileWriter, report: ReceivablesAging | PayablesAging, scale: number) {
	const { money } = amounts(scale)
	const receivables = 'invoices' in report
	const documents = receivables ? report.invoices : report.bills
	let rows = 0
	let out = header([
		'row_type', 'document_id', 'number', 'contact', 'date', 'due_date', 'days_past_due',
		'current', 'days_1_30', 'days_31_60', 'days_61_90', 'over_90', 'balance',
	])
	const empty = buckets.map(() => '')
	for (const document of documents) {
		out += row([
			receivables ? 'invoice' : 'bill', text(document.id), text(document.number), text(document.contactName),
			document.date, document.dueDate ?? '', String(document.daysPastDue),
			...buckets.map((bucket) => bucket === document.bucket ? money(document.balance) : ''), money(document.balance),
		])
		rows++
	}
	out += row(['total', '', '', 'Total', '', '', '', ...buckets.map((bucket) => money(report.totals[bucket])), money(report.totals.total)])
	rows++
	if ('customerCredits' in report) {
		for (const credit of report.customerCredits as { contactName: string; amount: string }[]) {
			out += row(['unapplied_credit', '', '', text(credit.contactName), '', '', '', ...empty, money(credit.amount)])
			rows++
		}
	}
	const control = 'receivableBalance' in report ? report.receivableBalance : report.payableBalance
	out += row(['control_balance', '', '', receivables ? 'Receivable accounts' : 'Payable accounts', '', '', '', ...empty, money(control)])
	out += row(['unlinked', '', '', receivables ? 'Not linked to an Invoice' : 'Not linked to a Bill', '', '', '', ...empty, money(report.unlinkedBalance)])
	await file.write(out)
	return { rows: rows + 2 }
}

// --- Contacts paid ---------------------------------------------------------

type PaidRow = { contactId: string; outHigh: string; outLow: string; inHigh: string; inLow: string }

/**
 * Each Contact with payments of `threshold` or more in the dates, for 1099
 * review. When the chart names cash accounts (`section = 'cash'`), a payment is
 * a credit to one of those accounts on an entry that names the Contact; on an
 * unsectioned chart it falls back to debit-normal Asset accounts excluding
 * receivables. Reversals and entries reversed within the same range are left
 * out so a reversed payment or a reversed customer receipt does not count as
 * paid out. A card payment credits a Liability, so it is left out, as card
 * payments are reported on Form 1099-K. Genuine money back from the Contact
 * (such as a supplier refund) shows apart and does not lower the amount paid.
 */
async function contactsPaid(
	db: D1Database,
	scope: { from: string; to: string; through: number; threshold: bigint; cashAccountsOnly: boolean },
) {
	const accountFilter = scope.cashAccountsOnly
		? `AND account.section = 'cash'`
		: `AND account.classification = 'asset' AND account.normal_balance = 'debit'`
	const { results } = await db.prepare(`
		SELECT entry.contact_id AS contactId,
			CAST(SUM(CASE WHEN line.amount < 0 THEN -line.amount / 1000000 ELSE 0 END) AS TEXT) AS outHigh,
			CAST(SUM(CASE WHEN line.amount < 0 THEN -line.amount % 1000000 ELSE 0 END) AS TEXT) AS outLow,
			CAST(SUM(CASE WHEN line.amount > 0 THEN line.amount / 1000000 ELSE 0 END) AS TEXT) AS inHigh,
			CAST(SUM(CASE WHEN line.amount > 0 THEN line.amount % 1000000 ELSE 0 END) AS TEXT) AS inLow
		FROM journal_entries AS entry
		JOIN journal_lines AS line ON line.entry_id = entry.id
		JOIN accounts AS account ON account.id = line.account_id
		WHERE entry.posted = 1 AND entry.sequence <= ?1 AND entry.posting_date BETWEEN ?2 AND ?3
			AND entry.contact_id IS NOT NULL
			${accountFilter}
			AND entry.reverses_entry_id IS NULL
			AND NOT EXISTS (
				SELECT 1 FROM journal_entries AS rev
				WHERE rev.reverses_entry_id = entry.id
					AND rev.posted = 1 AND rev.sequence <= ?1 AND rev.posting_date BETWEEN ?2 AND ?3
			)
			-- A write-off against the allowance debits an Asset account and moves no money.
			AND (line.source_type IS NULL OR line.source_type NOT IN ('invoice', 'invoice_line', 'bill', 'bill_line', 'invoice_write_off'))
			AND line.account_id NOT IN (
				SELECT receivable_account_id FROM books WHERE receivable_account_id IS NOT NULL
				UNION SELECT receivable_account_id FROM invoices WHERE receivable_account_id IS NOT NULL
			)
		GROUP BY entry.contact_id
	`).bind(scope.through, scope.from, scope.to).all<PaidRow>()
	const big = (high: string, low: string) => BigInt(high) * 1_000_000n + BigInt(low)
	const paid = results
		.map((row) => ({ contactId: row.contactId, paidOut: big(row.outHigh, row.outLow), received: big(row.inHigh, row.inLow) }))
		.filter(({ paidOut }) => paidOut > 0n && paidOut >= scope.threshold)
	if (!paid.length) return []
	const { results: contacts } = await db.prepare(`
		SELECT id, name, details, encrypted_tax_id AS encryptedTaxId, tax_last_four AS taxLastFour
		FROM contacts WHERE id IN (SELECT value FROM json_each(?))
	`).bind(JSON.stringify(paid.map(({ contactId }) => contactId))).all<{
		id: string; name: string; details: string; encryptedTaxId: string | null; taxLastFour: string | null
	}>()
	const byId = new Map(contacts.map((contact) => [contact.id, contact]))
	return paid.map((row) => {
		const contact = byId.get(row.contactId)!
		const parsed = contactDetails.safeParse(JSON.parse(contact.details))
		return { ...row, contact, details: parsed.success ? parsed.data : {} }
	}).sort((left, right) => left.paidOut === right.paidOut
		? left.contact.name.localeCompare(right.contact.name) || left.contactId.localeCompare(right.contactId)
		: left.paidOut > right.paidOut ? -1 : 1)
}

/** Whether the role of the actor allows tax registration numbers in clear text: owner or accountant. */
export const mayReadTaxIds = (actor: Actor) => hasRole(actor, 'accountant')

async function writeContactsPaid(
	file: FileWriter, paid: Awaited<ReturnType<typeof contactsPaid>>, scale: number, context: ExportContext,
) {
	const { money } = amounts(scale)
	const withTaxIds = mayReadTaxIds(context.actor)
	let out = header([
		'contact_id', 'name', 'business_name', 'taxpayer_name', 'tax_classification', 'exemption', 'email',
		'address_line1', 'address_line2', 'city', 'region', 'postal_code', 'country',
		'paid_out', 'money_back', 'net_paid', ...(withTaxIds ? ['tax_id', 'tax_id_status'] : []),
	])
	let total = 0n
	for (const { contactId, contact, details, paidOut, received } of paid) {
		total += paidOut
		const address = details.billingAddress
		let taxCells: string[] = []
		if (withTaxIds) {
			const clear = contact.encryptedTaxId ? await decryptTaxIdentifier(context.taxKeys, contact.id, contact.encryptedTaxId) : null
			// A number that the secrets of the Worker cannot open shows its last four characters.
			taxCells = !contact.encryptedTaxId ? ['', 'missing']
				: clear === null ? [text('••••' + contact.taxLastFour), 'unreadable']
				: [text(clear), 'present']
		}
		out += row([
			text(contactId), text(contact.name), text(details.businessName), text(details.tax?.taxpayerName),
			text(details.tax?.classification), text(details.tax?.exemption), text(details.email),
			text(address?.line1), text(address?.line2), text(address?.city), text(address?.region), text(address?.postalCode),
			text(address?.country), money(paidOut), money(received), money(paidOut - received), ...taxCells,
		])
	}
	await file.write(out)
	return { rows: paid.length, total: total.toString(), taxIds: withTaxIds ? 'included' as const : 'omitted' as const }
}

// --- The Journal in Beancount -----------------------------------------------

/** The Equity account of a Beancount file that holds the profit of the years before the export. */
const earningsAccount = ' earnings-before'

async function writeBeancount(
	db: D1Database, file: FileWriter,
	scope: {
		books: Books; accounts: BeancountAccount[]; from: string; to: string; through: number
		opening: Map<string, bigint>; closing: { accountId: string; signedAmount: string }[]
	},
) {
	const writer = new BeancountWriter(
		{ name: scope.books.name, currency: scope.books.currency, currencyScale: scope.books.currencyScale },
		[...scope.accounts, { id: earningsAccount, name: 'Earnings before ' + scope.from, classification: 'equity' }],
	)
	const earningsPath = writer.names.get(earningsAccount)!
	await file.write(writer.header([
		`The Journal of ${scope.books.name} from ${scope.from} to ${scope.to}, through entry ${scope.through}.`,
		`Written by Build Plus Books. The opening entry carries each balance at the end of ${dayBefore(scope.from)},`,
		`with the profit of earlier years in ${earningsPath}.`,
		'The balance assertions at the end are the trial balance, the P&L, and the Balance Sheet of the Worker.',
		'Check it with: bean-check journal.beancount',
	], scope.from))
	const pnl = new Set(scope.accounts.filter(({ classification }) => classification === 'revenue' || classification === 'expense').map(({ id }) => id))
	const openingLines: { accountId: string; amount: string; coding: Record<string, string> }[] = []
	let earlier = 0n
	for (const account of scope.accounts) {
		const balance = scope.opening.get(account.id) ?? 0n
		if (balance === 0n) continue
		if (pnl.has(account.id)) earlier += balance
		else openingLines.push({ accountId: account.id, amount: balance.toString(), coding: {} })
	}
	if (earlier !== 0n) openingLines.push({ accountId: earningsAccount, amount: earlier.toString(), coding: {} })
	if (openingLines.length) {
		await file.write(writer.entry({ postingDate: scope.from, sequence: 0, memo: 'Opening balances', lines: openingLines }))
	}

	let entries = 0
	let unbalanced = 0
	type Pending = Parameters<BeancountWriter['entry']>[0]
	let pending = null as Pending | null
	const flush = () => {
		if (!pending) return ''
		entries++
		if (pending.lines.reduce((sum, line) => sum + BigInt(line.amount), 0n) !== 0n) unbalanced++
		const out = writer.entry(pending)
		pending = null
		return out
	}
	for await (const page of journalPages(db, scope.from, scope.to, scope.through)) {
		let chunk = ''
		for (const line of page) {
			if (!pending || pending.entryNumber !== line.sequence) {
				chunk += flush()
				pending = {
					postingDate: line.postingDate, sequence: line.sequence, entryNumber: line.sequence, memo: line.memo,
					eventDate: line.eventDate, payee: line.contactName, postedByName: line.postedBy ?? undefined,
					source: line.entrySourceType && line.entrySourceId ? { type: line.entrySourceType, id: line.entrySourceId } : null,
					lines: [],
				}
			}
			pending!.lines.push({ accountId: line.accountId, amount: line.amount, coding: JSON.parse(line.coding) })
		}
		await file.write(chunk)
	}
	await file.write(flush())
	await file.write(writer.balances(scope.to, [
		...scope.closing,
		{ accountId: earningsAccount, signedAmount: earlier.toString() },
	], `The trial balance and the P&L of the Worker at the end of ${scope.to}, and the profit before ${scope.from}.`))
	return { entries, unbalanced }
}

// --- The CSV export --------------------------------------------------------

export type CsvResult = { fileName: string; report: CsvReport; rows: number; bytes: number; summary: Record<string, unknown> }

function need<Value>(value: Value | undefined, message: string): Value {
	if (value === undefined) throw new LedgerError(message)
	return value
}

/** The file name of a CSV export, such as `trial-balance-2026-12-31.csv`. */
export function csvFileName(input: z.infer<typeof exportCsvSchema>, asOf?: string) {
	const dates = input.from && input.to ? `${input.from}-to-${input.to}` : input.asOf ?? asOf ?? ''
	return `${input.basis === 'cash' ? 'cash-basis-' : ''}${input.report}${dates ? '-' + dates : ''}.csv`
}

/** The reports with a cash basis. The Journal, the general ledger, and the trial balance are accrual, and aging has no basis. */
const basisReports: CsvReport[] = ['profit-and-loss', 'balance-sheet']

/** Writes one CSV export to the sink. The caller finishes the sink. */
export async function exportCsv(db: D1Database, input: z.infer<typeof exportCsvSchema>, sink: ExportSink): Promise<CsvResult> {
	const books = await requireBooks(db)
	const scale = books.currencyScale
	const { report } = input
	const basis: Basis = input.basis ?? 'accrual'
	if (input.basis && !basisReports.includes(report)) {
		throw new LedgerError(`basis applies to profit-and-loss and balance-sheet. The ${report} export has no basis.`)
	}
	const range = () => {
		const from = need(input.from, `The ${report} export needs from and to.`)
		const to = need(input.to, `The ${report} export needs from and to.`)
		checkDateRange(from, to)
		return { from, to }
	}
	const asOf = () => need(input.asOf, `The ${report} export needs asOf.`)
	let summary: Record<string, unknown> = {}
	let rows = 0
	let fileName = csvFileName(input)

	if (report === 'journal') {
		const { from, to } = range()
		const through = await lastEntryNumber(db)
		const count = await lineCount(db, from, to, through)
		checkSize(count.lines, `The Journal from ${from} to ${to}`)
		const { dimensions } = await getBooksConfig(db)
		const { bytes } = await sink.file(fileName, async (file) => {
			const result = await writeJournalCsv(db, file, { from, to, through, scale, dimensions })
			rows = result.rows
			summary = { from, to, throughEntryNumber: through, entries: result.entries, lines: result.lines, debit: result.debit, credit: result.credit }
		})
		return { fileName, report, rows, bytes, summary }
	}
	if (report === 'general-ledger') {
		const { from, to } = range()
		const { through, value: trial } = await stable(db, () => getTrialBalance(db, { asOf: to }))
		const count = await lineCount(db, from, to, through)
		checkSize(count.lines, `The general ledger from ${from} to ${to}`)
		const { bytes } = await sink.file(fileName, async (file) => {
			const result = await writeGeneralLedger(db, file, { from, to, through, scale, accounts: trial.accounts })
			rows = result.rows
			summary = { from, to, throughEntryNumber: through, lines: result.lines, debit: result.debit, credit: result.credit }
		})
		return { fileName, report, rows, bytes, summary }
	}

	let write: (file: FileWriter) => Promise<{ rows: number }>
	if (report === 'trial-balance') {
		const trial = await getTrialBalance(db, { asOf: asOf() })
		summary = {
			asOf: trial.asOf, fiscalYearStart: trial.fiscalYearStart, retainedEarnings: trial.retainedEarnings,
			totalDebit: trial.totalDebit, totalCredit: trial.totalCredit,
		}
		write = (file) => writeTrialBalance(file, trial, scale)
	} else if (report === 'profit-and-loss') {
		const profit = await getProfitAndLoss(db, { ...range(), basis })
		summary = { basis, from: profit.from, to: profit.to, revenue: profit.revenue, expenses: profit.expenses, netProfit: profit.netProfit }
		write = (file) => writeProfitAndLoss(file, profit, scale)
	} else if (report === 'cash-flow') {
		const flow = await getCashFlow(db, range())
		summary = {
			basis: flow.basis, from: flow.from, to: flow.to, operating: flow.operating.total, investing: flow.investing.total,
			financing: flow.financing.total, netChange: flow.netChange, cashAtStart: flow.cashAtStart, cashAtEnd: flow.cashAtEnd,
		}
		write = (file) => writeCashFlow(file, flow, scale)
	} else if (report === 'balance-sheet') {
		const sheet = await getBalanceSheet(db, { asOf: asOf(), basis })
		summary = { basis, asOf: sheet.asOf, assets: sheet.assets, liabilities: sheet.liabilities, equity: sheet.equity }
		write = (file) => writeBalanceSheet(file, sheet, scale)
	} else {
		const aging = report === 'receivables-aging'
			? await getReceivablesAging(db, { asOf: input.asOf })
			: await getPayablesAging(db, { asOf: input.asOf })
		fileName = csvFileName(input, aging.asOf)
		summary = { asOf: aging.asOf, total: aging.totals.total, unlinkedBalance: aging.unlinkedBalance }
		write = (file) => writeAging(file, aging, scale)
	}
	const { bytes } = await sink.file(fileName, async (file) => {
		rows = (await write(file)).rows
	})
	return { fileName, report, rows, bytes, summary }
}

// --- The year-end package ------------------------------------------------------

/** The first and last day of the fiscal year that ends in `year`. */
export function fiscalYearRange(year: number, startMonth: number) {
	const month = String(startMonth).padStart(2, '0')
	const end = String(year).padStart(4, '0') + '-' + (startMonth === 1 ? '12-31' : dayBefore(`${String(year).padStart(4, '0')}-${month}-01`).slice(5))
	const from = startMonth === 1 ? `${String(year).padStart(4, '0')}-01-01` : `${String(year - 1).padStart(4, '0')}-${month}-01`
	return { from, to: end }
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'books'

export function yearEndFileName(books: Books, fiscalYear: number) {
	return `${slug(books.name)}-year-end-${fiscalYear}.zip`
}

type Check = { check: string; passed: boolean; detail: string }

/**
 * Writes the year-end package of a fiscal year to the sink: the reports at
 * the year end, the general ledger of the year, the aging reports, the
 * Contacts paid at or above the threshold, the close status, the Journal in
 * Beancount, a README, and last the manifest. The manifest lists each file
 * and the checks that the package ran on its own files.
 */
export async function yearEndPackage(
	db: D1Database, input: z.infer<typeof yearEndPackageSchema>, context: ExportContext, sink: ExportSink,
) {
	const config = await getBooksConfig(db)
	if (!config.books) throw new LedgerError('Configure the Books before an export.', 409)
	const books = config.books
	const { from, to } = fiscalYearRange(input.fiscalYear, books.fiscalYearStartMonth)
	const scale = books.currencyScale
	const { money } = amounts(scale)
	const generatedAt = new Date().toISOString()
	// The basis the owner files on. The cash basis adds its P&L and Balance Sheet, and the other files stay accrual.
	const basis: Basis = input.basis ?? books.reportBasis ?? 'accrual'
	const { through, value: reports } = await stable(db, async () => {
		// Batch all accrual statements (opening, closing, trial balance, P&L, balance sheet, cash flow)
		// from one 3-range scan, and cash-basis statements (P&L, balance sheet) from one 2-range scan.
		const [accrualSums, cashSums, receivables, payables, close] = await Promise.all([
			rangeTotals(db, [
				{ from: null, to: dayBefore(from), profitOnly: false },
				{ from: null, to, profitOnly: false },
				{ from, to, profitOnly: true },
			]),
			basis === 'cash'
				? rangeTotals(db, [
					{ from: null, to, profitOnly: false },
					{ from, to, profitOnly: true },
				], {}, 'cash')
				: null,
			getReceivablesAging(db, { asOf: to }),
			getPayablesAging(db, { asOf: to }),
			config.closedThrough && config.closedThrough >= to
				? getCloseStatus(db, {})
				: getCloseStatus(db, { periodEnd: to }),
		])
		const [openingSum, closingSum, yearSum] = accrualSums
		const opening = ledgerBalancesFrom(dayBefore(from), openingSum)
		const closing = ledgerBalancesFrom(to, closingSum)
		const trial = trialBalanceFrom(to, from, closingSum, yearSum)
		const profit = profitAndLossFrom(from, to, 'accrual', yearSum)
		const sheet = balanceSheetFrom(to, from, 'accrual', closingSum, yearSum)
		const cashProfit = cashSums ? profitAndLossFrom(from, to, 'cash', cashSums[1]) : null
		const cashSheet = cashSums ? balanceSheetFrom(to, from, 'cash', cashSums[0], cashSums[1]) : null
		// The statement of cash flows needs the cash accounts of the chart. Without them the package leaves it out.
		const cashFlow = config.accounts.some(({ section }) => section === 'cash')
			? await cashFlowFrom(db, from, to, openingSum, closingSum, yearSum)
			: null
		return { config, trial, closing, opening, profit, sheet, receivables, payables, cashProfit, cashSheet, cashFlow, close }
	})
	const count = await lineCount(db, from, to, through)
	checkSize(count.lines, `Fiscal year ${input.fiscalYear}`)
	const cashAccountsOnly = reports.config.accounts.some(({ section }) => section === 'cash')
	const paid = await contactsPaid(db, { from, to, through, threshold: BigInt(input.threshold), cashAccountsOnly })
	const seal = await latestSeal(db)
	const { trial, closing, opening, profit, sheet, receivables, payables, cashProfit, cashSheet, cashFlow, close } = reports
	const today = dayIn(books.timeZone)
	const yearClosed = Boolean(config.closedThrough && config.closedThrough >= to)
	const folder = `year-end-${input.fiscalYear}/`
	const files: { name: string; description: string; rows: number | null; bytes: number }[] = []
	const add = async (name: string, description: string, write: (file: FileWriter) => Promise<{ rows: number } | void>) => {
		let rows: number | null = null
		const { bytes } = await sink.file(folder + name, async (file) => {
			const result = await write(file)
			rows = result ? result.rows : null
		})
		files.push({ name, description, rows, bytes })
	}

	await add('trial-balance.csv', `Trial balance at the end of ${to}: Revenue and Expense accounts for the fiscal year, and the profit of earlier years as retained earnings.`, (file) => writeTrialBalance(file, trial, scale))
	await add('profit-and-loss.csv', `Profit and loss from ${from} to ${to}.`, (file) => writeProfitAndLoss(file, profit, scale))
	await add('balance-sheet.csv', `Balance Sheet at the end of ${to}.`, (file) => writeBalanceSheet(file, sheet, scale))
	if (cashFlow) {
		await add('cash-flow.csv', `Statement of cash flows from ${from} to ${to} by the indirect method, on the accrual basis.`, (file) => writeCashFlow(file, cashFlow, scale))
	}
	if (cashProfit && cashSheet) {
		await add('cash-basis-profit-and-loss.csv', `Profit and loss from ${from} to ${to} on the cash basis: Invoice revenue and Bill costs count when paid.`,
			(file) => writeProfitAndLoss(file, cashProfit, scale))
		await add('cash-basis-balance-sheet.csv', `Balance Sheet at the end of ${to} on the cash basis.`, (file) => writeBalanceSheet(file, cashSheet, scale))
	}
	let ledger!: GeneralLedgerResult
	await add('general-ledger.csv', `Each account: its balance before ${from}, each line of the year with the balance after it, and its balance at ${to}. Balances are debit positive.`, async (file) => {
		ledger = await writeGeneralLedger(db, file, { from, to, through, scale, accounts: trial.accounts })
		return ledger
	})
	await add('receivables-aging.csv', `Open Invoices at the end of ${to} by days past due.`, (file) => writeAging(file, receivables, scale))
	await add('payables-aging.csv', `Open Bills at the end of ${to} by days past due.`, (file) => writeAging(file, payables, scale))
	let paidResult!: Awaited<ReturnType<typeof writeContactsPaid>>
	await add('contacts-paid.csv', `Contacts paid ${money(input.threshold)} ${books.currency} or more from ${from} to ${to}, for 1099 review.`, async (file) => {
		paidResult = await writeContactsPaid(file, paid, scale, context)
		return paidResult
	})
	await add('close-status.json', `The closed-through date, each close record, and ${yearClosed ? 'the close of the year' : 'the checks that a close of the year would run today'}.`, async (file) => {
		await file.write(JSON.stringify({ yearEnd: to, yearClosed, ...close }, null, 2) + '\n')
	})
	const beancountAccounts = config.accounts.map(({ id, name, classification }) => ({ id, name, classification }))
	const pnlIds = new Set(profit.accounts.map(({ accountId }) => accountId))
	const profitSigned = new Map(profit.accounts.map(({ accountId, signedAmount }) => [accountId, signedAmount]))
	let beancount!: Awaited<ReturnType<typeof writeBeancount>>
	await add('journal.beancount', `Each Journal Entry from ${from} to ${to} in Beancount, with an opening entry and balance assertions from the reports.`, async (file) => {
		beancount = await writeBeancount(db, file, {
			books, accounts: beancountAccounts, from, to, through,
			opening: ledger.opening,
			closing: trial.accounts.map(({ accountId, debit, credit }) => ({
				accountId,
				signedAmount: pnlIds.has(accountId) ? profitSigned.get(accountId)! : (BigInt(debit) - BigInt(credit)).toString(),
			})),
		})
	})

	// The package checks its own files against the reports it holds.
	const signedOf = (account: { debit: string; credit: string }) => BigInt(account.debit) - BigInt(account.credit)
	const mismatch = (pairs: [string, bigint, bigint][]) => pairs.filter(([, left, right]) => left !== right).map(([id]) => id)
	const closingDiffers = mismatch(closing.accounts.map((account) => [account.accountId, ledger.closing.get(account.accountId) ?? 0n, signedOf(account)]))
	const openingDiffers = mismatch(opening.accounts.map((account) => [account.accountId, ledger.opening.get(account.accountId) ?? 0n, signedOf(account)]))
	const activityDiffers = mismatch(profit.accounts.map((account) => [account.accountId, ledger.activity.get(account.accountId) ?? 0n, BigInt(account.signedAmount)]))
	// The trial balance holds the P&L of the fiscal year and the retained earnings of the Balance Sheet.
	const trialDiffers = mismatch([
		...profit.accounts.map((account): [string, bigint, bigint] => {
			const row = trial.accounts.find(({ accountId }) => accountId === account.accountId)
			return [account.accountId, row ? signedOf(row) : 0n, BigInt(account.signedAmount)]
		}),
		['retained earnings', -signedOf(trial.retainedEarnings), BigInt(sheet.retainedEarnings)],
	])
	const checks: Check[] = [
		{ check: 'trial_balance_balances', passed: trial.totalDebit === trial.totalCredit, detail: `Debits ${trial.totalDebit}, credits ${trial.totalCredit}.` },
		{
			check: 'balance_sheet_balances',
			passed: BigInt(sheet.assets) === BigInt(sheet.liabilities) + BigInt(sheet.equity),
			detail: `Assets ${sheet.assets}, liabilities ${sheet.liabilities}, equity ${sheet.equity}.`,
		},
		{
			check: 'trial_balance_matches_reports',
			passed: !trialDiffers.length,
			detail: trialDiffers.length ? 'Rows that differ: ' + trialDiffers.join(', ') : 'Each Revenue and Expense row equals the P&L of the fiscal year, and retained earnings equals the Balance Sheet.',
		},
		{
			check: 'profit_and_loss_matches_balance_sheet',
			passed: profit.netProfit === sheet.currentYearEarnings,
			detail: `Net profit ${profit.netProfit}, current year earnings ${sheet.currentYearEarnings}.`,
		},
		...cashFlow ? [{
			check: 'cash_flow_matches_balance_sheet',
			passed: cashFlow.cashAtEnd === sheet.cash && BigInt(cashFlow.cashAtEnd) - BigInt(cashFlow.cashAtStart) === BigInt(cashFlow.netChange)
				&& cashFlow.operating.netProfit === profit.netProfit,
			detail: `Cash at the end ${cashFlow.cashAtEnd}, cash of the Balance Sheet ${sheet.cash}, net change ${cashFlow.netChange}, net profit ${cashFlow.operating.netProfit}.`,
		}] : [],
		...cashProfit && cashSheet ? [
			{
				check: 'cash_basis_balance_sheet_balances',
				passed: BigInt(cashSheet.assets) === BigInt(cashSheet.liabilities) + BigInt(cashSheet.equity),
				detail: `Assets ${cashSheet.assets}, liabilities ${cashSheet.liabilities}, equity ${cashSheet.equity}.`,
			},
			{
				check: 'cash_basis_profit_and_loss_matches_balance_sheet',
				passed: cashProfit.netProfit === cashSheet.currentYearEarnings,
				detail: `Net profit ${cashProfit.netProfit}, current year earnings ${cashSheet.currentYearEarnings}.`,
			},
		] : [],
		{
			check: 'general_ledger_opens_at_trial_balance',
			passed: !openingDiffers.length,
			detail: openingDiffers.length ? 'Accounts that differ: ' + openingDiffers.join(', ') : `Each opening balance equals the balance of the account at the end of ${dayBefore(from)}.`,
		},
		{
			check: 'general_ledger_closes_at_trial_balance',
			passed: !closingDiffers.length,
			detail: closingDiffers.length ? 'Accounts that differ: ' + closingDiffers.join(', ') : `Each closing balance equals the balance of the account at the end of ${to}.`,
		},
		{
			check: 'general_ledger_matches_profit_and_loss',
			passed: !activityDiffers.length,
			detail: activityDiffers.length ? 'Accounts that differ: ' + activityDiffers.join(', ') : 'The lines of the year of each Revenue and Expense account add up to the P&L.',
		},
		{
			check: 'journal_entries_balance',
			passed: beancount.unbalanced === 0 && ledger.debit === ledger.credit,
			detail: `${beancount.entries} entries, ${ledger.lines} lines, debits ${ledger.debit}, credits ${ledger.credit}.`,
		},
		{
			check: 'journal_matches_line_count',
			passed: beancount.entries === count.entries && ledger.lines === count.lines,
			detail: `The Journal holds ${count.entries} entries and ${count.lines} lines in the year through entry ${through}.`,
		},
	]
	const manifest = {
		format: 'build-plus-books/year-end-package',
		formatVersion: 1,
		books: { name: books.name, currency: books.currency, currencyScale: scale, fiscalYearStartMonth: books.fiscalYearStartMonth },
		fiscalYear: { year: input.fiscalYear, from, to, ended: to < today, closed: yearClosed, closedThrough: config.closedThrough },
		generatedAt,
		generatedBy: { name: context.actor.name, role: context.actor.role },
		throughEntryNumber: through,
		// The latest seal of the Journal. A copy of its hash outside the Books shows a later change of a sealed entry.
		journalSeal: seal && { sealedThrough: seal.throughSequence, hash: seal.hash, sealedAt: seal.sealedAt },
		basis,
		amounts: `CSV files use decimals with ${scale} places. This manifest and close-status.json use integer strings in minor units.`,
		contactsPaid: {
			from,
			to,
			calendarYear: books.fiscalYearStartMonth === 1,
			...(books.fiscalYearStartMonth !== 1 ? {
				warning: `This file covers fiscal year ${from} to ${to}. U.S. Form 1099 reporting under IRC §6041 is strictly calendar-year (January 1 to December 31); verify calendar-year totals before filing.`,
			} : {}),
			threshold: input.threshold,
			contacts: paidResult.rows,
			total: paidResult.total,
			taxIds: paidResult.taxIds,
			rule: cashAccountsOnly
				? 'Credits to cash accounts (section = cash) on non-reversed entries that name the Contact, at or above the threshold. Reversals, card payments, Invoice and Bill postings, and non-cash assets are left out.'
				: 'Credits to debit-normal Asset accounts on non-reversed entries that name the Contact, at or above the threshold. Reversals, card payments, Invoice and Bill postings, and receivable accounts are left out.',
		},
		totals: {
			trialBalance: { debit: trial.totalDebit, credit: trial.totalCredit, retainedEarnings: sheet.retainedEarnings },
			profitAndLoss: { revenue: profit.revenue, expenses: profit.expenses, netProfit: profit.netProfit },
			balanceSheet: {
				assets: sheet.assets, liabilities: sheet.liabilities, equity: sheet.equity,
				retainedEarnings: sheet.retainedEarnings, currentYearEarnings: sheet.currentYearEarnings,
			},
			...cashFlow && {
				cashFlow: {
					operating: cashFlow.operating.total, investing: cashFlow.investing.total, financing: cashFlow.financing.total,
					netChange: cashFlow.netChange, cashAtStart: cashFlow.cashAtStart, cashAtEnd: cashFlow.cashAtEnd,
				},
			},
			receivablesAging: { total: receivables.totals.total, unlinkedBalance: receivables.unlinkedBalance },
			payablesAging: { total: payables.totals.total, unlinkedBalance: payables.unlinkedBalance },
			generalLedger: { lines: ledger.lines, debit: ledger.debit, credit: ledger.credit },
			journal: { entries: beancount.entries, lines: count.lines },
			...cashProfit && cashSheet && {
				cashBasis: {
					profitAndLoss: { revenue: cashProfit.revenue, expenses: cashProfit.expenses, netProfit: cashProfit.netProfit },
					balanceSheet: {
						assets: cashSheet.assets, liabilities: cashSheet.liabilities, equity: cashSheet.equity,
						retainedEarnings: cashSheet.retainedEarnings, currentYearEarnings: cashSheet.currentYearEarnings,
					},
				},
			},
		},
		checks,
		files: [] as typeof files,
	}
	await add('README.txt', 'What each file holds.', async (file) => {
		await file.write(readme(manifest, files, money))
	})
	manifest.files = files
	await sink.file(folder + 'manifest.json', async (file) => {
		await file.write(JSON.stringify(manifest, null, 2) + '\n')
	})
	if (paidResult.taxIds === 'included' && paid.length) {
		console.info(`Year-end package ${input.fiscalYear} with tax IDs for ${context.actor.role} ${context.actor.id}.`)
	}
	return manifest
}

function readme(manifest: {
	basis: Basis
	books: { name: string; currency: string }; fiscalYear: { year: number; from: string; to: string; ended: boolean; closed: boolean; closedThrough: string | null }
	generatedAt: string; generatedBy: { name: string; role: string }; throughEntryNumber: number
	contactsPaid: { from: string; to: string; calendarYear: boolean; warning?: string; threshold: string; contacts: number; taxIds: string }; checks: Check[]
	journalSeal: { sealedThrough: number; hash: string } | null
}, files: { name: string; description: string }[], money: (amount: string) => string) {
	const { books, fiscalYear } = manifest
	const status = fiscalYear.closed
		? `The Books are closed through ${fiscalYear.closedThrough}, so no entry of the year can change.`
		: fiscalYear.ended
			? `The year is not closed${fiscalYear.closedThrough ? ` (closed through ${fiscalYear.closedThrough})` : ''}. Entries of the year can still post. Close it and download the package again for final numbers.`
			: 'The year has not ended. The numbers are a draft.'
	const failed = manifest.checks.filter(({ passed }) => !passed)
	return [
		`Year-end package of ${books.name}`,
		`Fiscal year ${fiscalYear.year}: ${fiscalYear.from} to ${fiscalYear.to}. Amounts in ${books.currency}.`,
		manifest.basis === 'cash'
			? 'The owner files on the cash basis. cash-basis-profit-and-loss.csv and cash-basis-balance-sheet.csv are the cash basis: Invoice revenue and Bill costs count when paid. The other files are accrual, so they tie to the Journal.'
			: 'Accrual basis.',
		`Written ${manifest.generatedAt} for ${manifest.generatedBy.name} (${manifest.generatedBy.role}), through Journal Entry ${manifest.throughEntryNumber}.`,
		'',
		status,
		failed.length
			? 'CHECKS FAILED: ' + failed.map(({ check, detail }) => `${check} (${detail})`).join('; ')
			: `Each of the ${manifest.checks.length} checks in manifest.json passed: the trial balance holds the P&L of the year and the retained earnings of the Balance Sheet, the general ledger opens and closes at the balance of each account, and its lines of the year add up to the P&L.`,
		'',
		'Files',
		...[...files, { name: 'manifest.json', description: 'The files, the totals, and the checks, in JSON.' }]
			.map(({ name, description }) => `- ${name}: ${description}`),
		'',
		'Notes',
		'- CSV amounts are plain decimals. Debit and credit columns hold positive amounts.',
		'- The subsection column of the P&L and the Balance Sheet is the section of each account in the Books settings. An account with no section is operating in the P&L and current in the Balance Sheet. Check the sections before you rely on a subtotal.',
		files.some(({ name }) => name === 'cash-flow.csv')
			? '- cash-flow.csv is the statement of cash flows by the indirect method. A positive amount provides cash and a negative amount uses it. Each account shows the net change of the year.'
			: '- The package has no statement of cash flows: no account of the Books has the section cash.',
		'- trial-balance.csv holds each Revenue and Expense account for the fiscal year only. The profit of earlier years is the retained_earnings row. general-ledger.csv keeps each account from the first entry.',
		'- In the P&L, revenue shows credits as positive and expenses show debits as positive. In the Balance Sheet, assets show debits as positive and liabilities and equity show credits as positive.',
		`- contacts-paid.csv lists ${manifest.contactsPaid.contacts} Contacts paid ${money(manifest.contactsPaid.threshold)} or more from ${manifest.contactsPaid.from} to ${manifest.contactsPaid.to}. Reversals and entries reversed in the period are excluded; card payments are left out as they are reported on Form 1099-K. Review each Contact before you file.`,
		...(manifest.contactsPaid.warning ? [`- 1099 CALENDAR-YEAR WARNING: ${manifest.contactsPaid.warning}`] : []),
		manifest.contactsPaid.taxIds === 'included'
			? '- contacts-paid.csv holds full tax identification numbers. Keep this package as private as a tax return.'
			: '- Tax identification numbers are left out. An owner or an accountant gets them in the package.',
		manifest.journalSeal
			? `- The Journal is sealed through entry ${manifest.journalSeal.sealedThrough} with the hash ${manifest.journalSeal.hash}. verify_journal compares the entries with it.`
			: '- The Journal has no seal. seal_journal stores a hash of the entries, so a later change shows.',
		'- journal.beancount checks with bean-check (https://beancount.github.io). Its balance assertions are the reports in this package.',
		'',
	].join('\r\n')
}

/** Counts the package without writing it: the manifest of a tool call. */
export function countYearEndPackage(db: D1Database, input: z.infer<typeof yearEndPackageSchema>, context: ExportContext) {
	return yearEndPackage(db, input, context, new CountingSink())
}

/** The file name of a download, which the response names before the export runs. */
export async function downloadName(db: D1Database, request: { kind: 'csv'; input: z.infer<typeof exportCsvSchema> } | { kind: 'year-end'; fiscalYear: number }) {
	const books = await requireBooks(db)
	if (request.kind === 'year-end') return yearEndFileName(books, request.fiscalYear)
	const aging = request.input.report === 'receivables-aging' || request.input.report === 'payables-aging'
	return csvFileName(request.input, aging ? dayIn(books.timeZone) : undefined)
}

/** A CSV export collected as text, for a tool call. Text past `maxCharacters` is left out. */
export async function exportCsvText(db: D1Database, input: z.infer<typeof exportCsvSchema>, maxCharacters: number) {
	let collected = ''
	let complete = true
	const sink: ExportSink = {
		async file(_name, write) {
			let bytes = 0
			const encoder = new TextEncoder()
			await write({
				async write(part) {
					bytes += encoder.encode(part).length
					if (!complete) return
					if (collected.length + part.length > maxCharacters) {
						complete = false
						collected = ''
					} else collected += part
				},
			})
			return { bytes }
		},
		async finish() {},
	}
	const result = await exportCsv(db, input, sink)
	return { ...result, csv: complete ? collected.replace(/^\uFEFF/, '') : null }
}
