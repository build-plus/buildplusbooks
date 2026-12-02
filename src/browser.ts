import { z } from 'zod'
import type {
	BillDetail,
	BillRow,
	BrowserConfig,
	ContactDetail,
	ContactRow,
	DocumentRef,
	EntryDetail,
	InvoiceDetail,
	InvoiceRow,
	LedgerPage,
	LedgerRow,
	LedgerSummary,
	ListPage,
	Settlement,
} from './browser-types'
import type { Actor } from './actor'
import { balanceDueSelect as billBalanceDue, getBill } from './bills'
import { changesOf, listChangesSchema } from './changes'
import { checkDateRange, dayIn, getBooksConfig, getJournalEntry, LedgerError } from './core'
import { balanceDueSelect as invoiceBalanceDue, getInvoice, settlementOf } from './documents'
import { documentKinds, documentsFor, entryRefs } from './storage'

/**
 * The reads of the Ledger in the browser. Each one serves a page of
 * the browser app, so a page needs one request: the rows of the Journal carry
 * their accounts, coding, contact, and document, and the lists carry their
 * balances due. Nothing here writes.
 */

const identifier = z.string().trim().min(1).max(160)
const date = z.iso.date()
const search = z.string().trim().max(200).optional()

export const ledgerQuerySchema = z.object({
	/** The account of the view. Without it, the view is the Journal. */
	account: identifier.optional(),
	from: date.optional(),
	to: date.optional(),
	q: search,
	cursor: z.string().min(1).max(1000).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(100),
})

export const listQuerySchema = z.object({
	q: search,
	cursor: z.string().regex(/^\d{1,7}$/).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(100),
})

/** The filters of the Documents page, from the search parameters of a request. */
export const documentsQuerySchema = z.object({
	kind: z.enum(documentKinds).optional(),
	unlinked: z.enum(['0', '1']).transform((value) => value === '1').optional(),
	cursor: z.string().regex(/^\d{1,7}$/).optional(),
	limit: z.coerce.number().int().min(1).max(200).optional(),
})

/** The filters of list_changes, from the search parameters of a request. */
export const changesQuerySchema = listChangesSchema.extend({
	limit: z.coerce.number().int().min(1).max(100).optional(),
})

type LedgerQuery = z.infer<typeof ledgerQuerySchema>

/** The search parameters of a request with each empty value left out. */
export function queryOf(url: URL) {
	return Object.fromEntries([...url.searchParams].filter(([, value]) => value !== ''))
}

/** The settings that the browser changes: the coding of posted entries, and whether the Books send product feedback. */
export const browserSettingsSchema = z.strictObject({
	postedCoding: z.enum(['fixed', 'open_periods', 'any_period']).optional(),
	productFeedback: z.boolean().optional(),
}).refine((settings) => Object.values(settings).some((value) => value !== undefined))

/** The settings of the Books for the browser, with the grant of the person who signed in. */
export async function readConfig(db: D1Database, actor: Actor, documents: BrowserConfig['documents']): Promise<BrowserConfig> {
	const config = await getBooksConfig(db)
	const books = config.books
	return {
		books: books && {
			name: books.name,
			currency: books.currency,
			currencyScale: books.currencyScale,
			timeZone: books.timeZone,
			fiscalYearStartMonth: books.fiscalYearStartMonth,
			receivableAccountId: books.receivableAccountId,
			payableAccountId: books.payableAccountId,
			taxPayableAccountId: books.taxPayableAccountId,
			customerCreditAccountId: books.customerCreditAccountId,
			postedCoding: books.postedCoding,
			reportBasis: books.reportBasis ?? null,
			productFeedback: books.productFeedback,
		},
		today: dayIn(books?.timeZone ?? 'UTC'),
		closedThrough: config.closedThrough,
		accounts: config.accounts.map((account) => ({ ...account, description: account.description ?? null })),
		dimensions: config.dimensions.map(({ id, name }) => ({ id, name })),
		documents,
		viewer: actor.name,
		role: actor.role,
	}
}

/** The label of a source: the number of its Invoice or Bill, the number of the reversed entry, or the name of the contact. */
export const sourceLabel = (table: string) => `CASE
	WHEN ${table}.source_type IN ('invoice', 'invoice_payment', 'invoice_credit', 'invoice_write_off')
		THEN (SELECT number FROM invoices WHERE id = ${table}.source_id)
	WHEN ${table}.source_type IN ('bill', 'bill_payment') THEN (SELECT number FROM bills WHERE id = ${table}.source_id)
	WHEN ${table}.source_type IN ('reversal', 'reclass')
		THEN (SELECT CAST(sequence AS TEXT) FROM journal_entries WHERE id = ${table}.source_id)
	WHEN ${table}.source_type = 'customer_credit' THEN (SELECT name FROM contacts WHERE id = ${table}.source_id)
END`

function documentOf(type: string | null, id: string | null, label: string | null): DocumentRef | null {
	if (!type || !id) return null
	if (['invoice', 'invoice_payment', 'invoice_credit', 'invoice_write_off'].includes(type)) return { kind: 'invoice', id, label }
	if (type === 'bill' || type === 'bill_payment') return { kind: 'bill', id, label }
	if (type === 'reversal') return { kind: 'entry', id, label }
	if (type === 'reclass') return { kind: 'reclass', id, label }
	if (type === 'customer_credit') return { kind: 'contact', id, label }
	if (type === 'bank_csv') return { kind: 'bank', id, label: null }
	return { kind: 'other', id, type, label: null }
}

/** The document of an entry: its own source, else the first Invoice or Bill that a line names. */
function entryDocument(own: DocumentRef | null, lines: (DocumentRef | null)[]) {
	if (own && own.kind !== 'bank' && own.kind !== 'other') return own
	return lines.find((line) => line?.kind === 'invoice' || line?.kind === 'bill') ?? own
}

const amountPattern = /^-?(\d{1,15})(?:\.(\d+))?$/
const amountText = (q: string) => q.replace(/[$€£,\s]/g, '')

/**
 * Turns a search into minor units when it reads as an amount, such as 128,
 * 128.5, or $1,280.00. A search with more decimals than the currency is no amount.
 */
function searchAmount(q: string, scale: number) {
	const match = amountText(q).match(amountPattern)
	if (!match || (match[2]?.length ?? 0) > scale) return null
	return BigInt(match[1]! + (match[2] ?? '').padEnd(scale, '0')).toString()
}

/**
 * The amount of a search in minor units, or null. It reads the scale of the
 * currency only for a search that has the shape of an amount, so a search of
 * words costs no statement for it.
 */
export async function searchAmountIn(db: D1Database, q: string | undefined) {
	if (!q || !amountPattern.test(amountText(q))) return null
	return searchAmount(q, await booksScale(db))
}

/** The conditions of the entries of a view: posted, in the dates, on the account, and matching the search. */
export function entryConditions(query: Pick<LedgerQuery, 'account' | 'from' | 'to' | 'q'>, amount: string | null, { dates = true } = {}) {
	const conditions = ['entry.posted = 1']
	const params: (string | number | null)[] = []
	if (dates && query.from) {
		conditions.push('entry.posting_date >= ?')
		params.push(query.from)
	}
	if (dates && query.to) {
		conditions.push('entry.posting_date <= ?')
		params.push(query.to)
	}
	if (query.account) {
		conditions.push('EXISTS (SELECT 1 FROM journal_lines WHERE entry_id = entry.id AND account_id = ?)')
		params.push(query.account)
	}
	if (query.q) {
		const text = query.q.toLowerCase()
		conditions.push(`(
			instr(lower(COALESCE(entry.memo, '')), ?) > 0
			OR instr(lower(COALESCE(contact.name, '')), ?) > 0
			OR instr(lower(COALESCE(${sourceLabel('entry')}, '')), ?) > 0
			OR CAST(entry.sequence AS TEXT) = ?
			OR EXISTS (SELECT 1 FROM journal_line_coding AS code JOIN journal_lines AS coded ON coded.id = code.line_id
				WHERE coded.entry_id = entry.id AND instr(lower(code.value), ?) > 0)
			OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM journal_lines WHERE entry_id = entry.id AND abs(amount) = CAST(? AS INTEGER)))
		)`)
		params.push(text, text, text, query.q.replace(/^#/, ''), text, amount, amount)
	}
	return { where: conditions.join(' AND '), params }
}

export const entryFrom = 'FROM journal_entries AS entry LEFT JOIN contacts AS contact ON contact.id = entry.contact_id'

/** A sum of amounts that cannot overflow: SQLite sums the millions and the rest apart. */
const exactSum = (expression: string, name: string) =>
	`CAST(SUM((${expression}) / 1000000) AS TEXT) AS ${name}High, CAST(SUM((${expression}) % 1000000) AS TEXT) AS ${name}Low`
const fromExactSum = (row: Record<string, unknown>, name: string) =>
	BigInt(String(row[name + 'High'] ?? 0)) * 1000000n + BigInt(String(row[name + 'Low'] ?? 0))

/** The filters that a cursor belongs to, so a cursor of other filters fails. */
const cursorScope = (query: LedgerQuery) =>
	JSON.stringify([query.account ?? null, query.from ?? null, query.to ?? null, query.q ?? null])

const ledgerCursor = z.object({ scope: z.string(), postingDate: date, sequence: z.number().int().positive() })

function readCursor(query: LedgerQuery) {
	if (!query.cursor) return null
	try {
		const cursor = ledgerCursor.parse(JSON.parse(decodeURIComponent(atob(query.cursor))))
		if (cursor.scope === cursorScope(query)) return cursor
	} catch {
		// Each invalid cursor has the same error.
	}
	throw new LedgerError('The page cursor is invalid for these filters.')
}

async function booksScale(db: D1Database) {
	const row = await db.prepare('SELECT currency_scale AS scale FROM books WHERE id = 1').first<{ scale: number }>()
	return row?.scale ?? 2
}

async function normalSign(db: D1Database, accountId: string) {
	const account = await db.prepare('SELECT normal_balance AS normal FROM accounts WHERE id = ?').bind(accountId)
		.first<{ normal: string }>()
	if (!account) throw new LedgerError('Ledger Account not found.', 404)
	return account.normal === 'credit' ? -1n : 1n
}

type PageEntry = {
	id: string
	sequence: number
	postingDate: string
	eventDate: string | null
	memo: string | null
	contactId: string | null
	contactName: string | null
	sourceType: string | null
	sourceId: string | null
	sourceLabel: string | null
	reversesEntryId: string | null
	reversedByEntryId: string | null
}

type PageLine = {
	entryId: string
	accountId: string
	amount: string
	sourceType: string | null
	sourceId: string | null
	sourceLabel: string | null
	coding: string | null
}

/**
 * A page of the entries of a view, newest first. In an account view, the
 * amounts and the coding are of the lines of the account, and with no search
 * each row has the balance of the account after it.
 */
export async function readLedgerPage(db: D1Database, query: LedgerQuery): Promise<LedgerPage> {
	checkDateRange(query.from, query.to)
	const cursor = readCursor(query)
	const amount = await searchAmountIn(db, query.q)
	const sign = query.account ? await normalSign(db, query.account) : 1n
	const { where, params } = entryConditions(query, amount)
	const after = cursor ? ' AND (entry.posting_date, entry.sequence) < (?, ?)' : ''
	const { results: found } = await db.prepare(`
		SELECT entry.id, entry.sequence, entry.posting_date AS postingDate, entry.event_date AS eventDate, entry.memo,
			entry.contact_id AS contactId, contact.name AS contactName,
			entry.source_type AS sourceType, entry.source_id AS sourceId, ${sourceLabel('entry')} AS sourceLabel,
			entry.reverses_entry_id AS reversesEntryId,
			(SELECT reversal.id FROM journal_entries AS reversal
				WHERE reversal.reverses_entry_id = entry.id AND reversal.posted = 1) AS reversedByEntryId
		${entryFrom} WHERE ${where}${after}
		ORDER BY entry.posting_date DESC, entry.sequence DESC LIMIT ?
	`).bind(...params, ...(cursor ? [cursor.postingDate, cursor.sequence] : []), query.limit + 1).all<PageEntry>()
	const entries = found.slice(0, query.limit)
	const first = entries[0]
	if (!first) return { rows: [], nextCursor: null }

	const ids = JSON.stringify(entries.map(({ id }) => id))
	const withBalance = Boolean(query.account && !query.q)
	const [lineResult, balanceResult] = await db.batch<Record<string, unknown>>([
		db.prepare(`
			SELECT line.entry_id AS entryId, line.account_id AS accountId, CAST(line.amount AS TEXT) AS amount,
				line.source_type AS sourceType, line.source_id AS sourceId, ${sourceLabel('line')} AS sourceLabel,
				(SELECT json_group_object(dimension_id, value) FROM journal_line_coding WHERE line_id = line.id) AS coding
			FROM journal_lines AS line WHERE line.entry_id IN (SELECT value FROM json_each(?))
			ORDER BY line.entry_id, line.line_number
		`).bind(ids),
		// The balance of the account after the first entry of the page.
		db.prepare(`
			SELECT ${exactSum('line.amount', 'balance')}
			FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
			WHERE entry.posted = 1 AND line.account_id = ? AND (entry.posting_date, entry.sequence) <= (?, ?)
		`).bind(query.account ?? '', first.postingDate, first.sequence),
	])
	const linesOf = new Map<string, PageLine[]>()
	for (const line of lineResult!.results as PageLine[]) {
		const list = linesOf.get(line.entryId) ?? []
		list.push(line)
		linesOf.set(line.entryId, list)
	}

	let balance = withBalance ? fromExactSum(balanceResult!.results[0] ?? {}, 'balance') : 0n
	const rows = entries.map((entry): LedgerRow => {
		const lines = linesOf.get(entry.id) ?? []
		const own = query.account ? lines.filter((line) => line.accountId === query.account) : lines
		let debit = 0n
		let credit = 0n
		for (const line of own) {
			const amount = BigInt(line.amount)
			if (amount > 0n) debit += amount
			else credit -= amount
		}
		const coding: Record<string, string[]> = {}
		for (const line of own) {
			for (const [dimension, value] of Object.entries(JSON.parse(line.coding ?? '{}') as Record<string, string>)) {
				const values = coding[dimension] ?? []
				if (!values.includes(value)) values.push(value)
				coding[dimension] = values
			}
		}
		const unique = (list: string[]) => [...new Set(list)]
		const row: LedgerRow = {
			id: entry.id,
			sequence: entry.sequence,
			postingDate: entry.postingDate,
			eventDate: entry.eventDate,
			memo: entry.memo,
			contactId: entry.contactId,
			contactName: entry.contactName,
			document: entryDocument(
				documentOf(entry.sourceType, entry.sourceId, entry.sourceLabel),
				lines.map((line) => documentOf(line.sourceType, line.sourceId, line.sourceLabel)),
			),
			reversesEntryId: entry.reversesEntryId,
			reversedByEntryId: entry.reversedByEntryId,
			debit: debit.toString(),
			credit: credit.toString(),
			debitAccounts: unique(lines.filter((line) => BigInt(line.amount) > 0n).map((line) => line.accountId)),
			creditAccounts: unique(lines.filter((line) => BigInt(line.amount) < 0n).map((line) => line.accountId)),
			lineCount: lines.length,
			coding,
			balance: withBalance ? (balance * sign).toString() : null,
		}
		// The rows go back in time, so the balance before this entry is the balance of the next row.
		balance -= debit - credit
		return row
	})
	const last = entries.at(-1)!
	return {
		rows,
		nextCursor: found.length > query.limit
			? btoa(encodeURIComponent(JSON.stringify({
				scope: cursorScope(query), postingDate: last.postingDate, sequence: last.sequence,
			})))
			: null,
	}
}

/** The count and totals of the entries of a view, its opening and closing balances, and its latest date. */
export async function readLedgerSummary(db: D1Database, query: LedgerQuery): Promise<LedgerSummary> {
	checkDateRange(query.from, query.to)
	const amount = await searchAmountIn(db, query.q)
	const sign = query.account ? await normalSign(db, query.account) : 1n
	const { where, params } = entryConditions(query, amount)
	const undated = entryConditions(query, amount, { dates: false })
	const accountLines = query.account ? ' AND line.account_id = ?' : ''
	const balanceThrough = (condition: string) => db.prepare(`
		SELECT ${exactSum('line.amount', 'balance')}
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND line.account_id = ? AND ${condition}
	`)
	const [counted, totals, latest, opening, closing] = await db.batch<Record<string, unknown>>([
		db.prepare(`SELECT COUNT(*) AS count ${entryFrom} WHERE ${where}`).bind(...params),
		db.prepare(`
			SELECT ${exactSum('CASE WHEN line.amount > 0 THEN line.amount ELSE 0 END', 'debit')},
				${exactSum('CASE WHEN line.amount < 0 THEN -line.amount ELSE 0 END', 'credit')}
			FROM journal_lines AS line
			WHERE line.entry_id IN (SELECT entry.id ${entryFrom} WHERE ${where})${accountLines}
		`).bind(...params, ...(query.account ? [query.account] : [])),
		db.prepare(`SELECT MAX(entry.posting_date) AS latest ${entryFrom} WHERE ${undated.where}`).bind(...undated.params),
		balanceThrough('entry.posting_date < ?').bind(query.account ?? '', query.from ?? '0000-01-01'),
		balanceThrough('entry.posting_date <= ?').bind(query.account ?? '', query.to ?? '9999-12-31'),
	])
	const row = (result: D1Result<Record<string, unknown>> | undefined) => result?.results[0] ?? {}
	return {
		count: Number(row(counted).count ?? 0),
		debit: fromExactSum(row(totals), 'debit').toString(),
		credit: fromExactSum(row(totals), 'credit').toString(),
		openingBalance: query.account ? (fromExactSum(row(opening), 'balance') * sign).toString() : null,
		closingBalance: query.account ? (fromExactSum(row(closing), 'balance') * sign).toString() : null,
		latest: (row(latest).latest as string | null) ?? null,
	}
}

/** A Journal Entry with its contact and the documents of the entry and of each line. */
export async function readEntry(db: D1Database, entryId: string): Promise<EntryDetail> {
	const entry = await getJournalEntry(db, entryId)
	const [labels, contact] = await db.batch<Record<string, unknown>>([
		db.prepare(`
			SELECT 'entry' AS line, source_type AS sourceType, source_id AS sourceId, ${sourceLabel('entry')} AS label
			FROM journal_entries AS entry WHERE id = ?1
			UNION ALL
			SELECT line.id, line.source_type, line.source_id, ${sourceLabel('line')}
			FROM journal_lines AS line WHERE line.entry_id = ?1
		`).bind(entryId),
		db.prepare('SELECT name FROM contacts WHERE id = ?').bind(entry.contactId ?? ''),
	])
	const labelOf = new Map((labels!.results as { line: string; sourceType: string | null; sourceId: string | null; label: string | null }[])
		.map((row) => [row.line, documentOf(row.sourceType, row.sourceId, row.label)]))
	const lines = entry.lines.map((line) => ({
		id: line.id,
		accountId: line.accountId,
		accountName: line.accountName,
		amount: line.amount,
		coding: line.coding ?? {},
		document: labelOf.get(line.id) ?? null,
	}))
	return {
		id: entry.id,
		sequence: entry.sequence,
		postingDate: entry.postingDate,
		eventDate: entry.eventDate,
		memo: entry.memo,
		recordedAt: entry.recordedAt,
		contactId: entry.contactId,
		contactName: (contact!.results[0]?.name as string | undefined) ?? null,
		reversesEntryId: entry.reversesEntryId,
		reversedByEntryId: entry.reversedByEntryId,
		reclassedBy: entry.reclassedBy,
		postedBy: { id: entry.postedBy.id, name: entry.postedBy.name ?? 'Unknown access' },
		document: entryDocument(labelOf.get('entry') ?? null, lines.map((line) => line.document)),
		lines,
		codingChanges: entry.codingChanges,
		statementRows: entry.statementRows.map((row) => ({ ...row, amount: String(row.amount) })),
		documents: await documentsFor(db, await entryRefs(db, entry.id)),
	}
}

const offsetOf = (cursor?: string) => Number(cursor ?? 0)
function pageOf<Row>(results: Row[], offset: number, limit: number): ListPage<Row> {
	return {
		rows: results.slice(0, limit),
		nextCursor: results.length > limit ? String(offset + limit) : null,
	}
}

/**
 * The search of the Invoices, in the list and in the search of the whole
 * Books: part of the number, the customer, or the description of a line, or
 * the total as an amount. ?1 is the text and ?2 the amount in minor units or null.
 */
export const invoiceMatch = `(instr(lower(i.number), lower(?1)) > 0
	OR instr(lower(COALESCE(json_extract(i.billing_contact, '$.name'), c.name)), lower(?1)) > 0
	OR EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = i.id AND instr(lower(description), lower(?1)) > 0)
	OR (?2 IS NOT NULL AND (SELECT COALESCE(SUM(net_amount + tax_amount), 0) FROM invoice_lines WHERE invoice_id = i.id) = CAST(?2 AS INTEGER)))`

/** The search of the Bills, as that of the Invoices: number, supplier, a line description, or the total. */
export const billMatch = `(instr(lower(b.number), lower(?1)) > 0 OR instr(lower(c.name), lower(?1)) > 0
	OR EXISTS (SELECT 1 FROM bill_lines WHERE bill_id = b.id AND instr(lower(description), lower(?1)) > 0)
	OR (?2 IS NOT NULL AND (SELECT COALESCE(SUM(amount), 0) FROM bill_lines WHERE bill_id = b.id) = CAST(?2 AS INTEGER)))`

/** The search of the Contacts: part of the name, the business name, or the email. ?1 is the text. */
export const contactMatch = `(instr(lower(c.name), lower(?1)) > 0
	OR instr(lower(COALESCE(json_extract(c.details, '$.businessName'), '')), lower(?1)) > 0
	OR instr(lower(COALESCE(json_extract(c.details, '$.email'), '')), lower(?1)) > 0)`

const invoiceRowSql = `
	SELECT i.id, i.number, i.status, i.contact_id AS contactId,
		COALESCE(json_extract(i.billing_contact, '$.name'), c.name) AS contactName,
		i.issue_date AS issueDate, i.due_date AS dueDate,
		(SELECT CAST(COALESCE(SUM(net_amount + tax_amount), 0) AS TEXT) FROM invoice_lines WHERE invoice_id = i.id) AS total,
		CASE WHEN i.status != 'draft' THEN ${invoiceBalanceDue} END AS balanceDue
	FROM invoices i JOIN contacts c ON c.id = i.contact_id`

const billRowSql = `
	SELECT b.id, b.number, b.status, b.contact_id AS contactId, c.name AS contactName,
		b.bill_date AS billDate, b.due_date AS dueDate,
		(SELECT CAST(COALESCE(SUM(amount), 0) AS TEXT) FROM bill_lines WHERE bill_id = b.id) AS total,
		CASE WHEN b.status != 'draft' THEN ${billBalanceDue} END AS balanceDue
	FROM bills b JOIN contacts c ON c.id = b.contact_id`

function settled<Row extends { status: string; total: string; balanceDue: string | null }>(row: Row) {
	return { ...row, settlement: settlementOf(row.status, row.balanceDue ?? '0', BigInt(row.total)) as Settlement }
}

/** Invoices by part of the number, the customer, or a line description, or by the total; latest issue date first. */
export async function readInvoices(db: D1Database, query: z.infer<typeof listQuerySchema>): Promise<ListPage<InvoiceRow>> {
	const offset = offsetOf(query.cursor)
	const { results } = await db.prepare(`
		${invoiceRowSql}
		WHERE ?1 = '' OR ${invoiceMatch}
		ORDER BY i.issue_date DESC, i.number DESC, i.id LIMIT ?3 OFFSET ?4
	`).bind(query.q ?? '', await searchAmountIn(db, query.q), query.limit + 1, offset).all<Omit<InvoiceRow, 'settlement'>>()
	return pageOf(results.map(settled), offset, query.limit)
}

/** Bills by part of the number, the supplier, or a line description, or by the total; latest Bill date first. */
export async function readBills(db: D1Database, query: z.infer<typeof listQuerySchema>): Promise<ListPage<BillRow>> {
	const offset = offsetOf(query.cursor)
	const { results } = await db.prepare(`
		${billRowSql}
		WHERE ?1 = '' OR ${billMatch}
		ORDER BY b.bill_date DESC, b.number DESC, b.id LIMIT ?3 OFFSET ?4
	`).bind(query.q ?? '', await searchAmountIn(db, query.q), query.limit + 1, offset).all<Omit<BillRow, 'settlement'>>()
	return pageOf(results.map(settled), offset, query.limit)
}

type StoredContact = { id: string; name: string; details: string; tax_last_four: string | null }
const contactDetails = z.looseObject({
	businessName: z.string().optional(),
	email: z.string().optional(),
	phone: z.string().optional(),
	billingAddress: z.record(z.string(), z.string()).optional(),
	tax: z.record(z.string(), z.string()).optional(),
})
const detailsOf = (row: StoredContact) => contactDetails.catch({}).parse(JSON.parse(row.details))

/** Contacts by part of the name, the business name, or the email. */
export async function readContacts(db: D1Database, query: z.infer<typeof listQuerySchema>): Promise<ListPage<ContactRow>> {
	const offset = offsetOf(query.cursor)
	const { results } = await db.prepare(`
		SELECT c.id, c.name, c.details, c.tax_last_four,
			(SELECT COUNT(*) FROM invoices WHERE contact_id = c.id) AS invoiceCount,
			(SELECT COUNT(*) FROM bills WHERE contact_id = c.id) AS billCount
		FROM contacts c
		WHERE ?1 = '' OR ${contactMatch}
		ORDER BY c.name COLLATE NOCASE, c.id LIMIT ?2 OFFSET ?3
	`).bind(query.q ?? '', query.limit + 1, offset).all<StoredContact & { invoiceCount: number; billCount: number }>()
	return pageOf(results.map((row) => {
		const details = detailsOf(row)
		return {
			id: row.id,
			name: row.name,
			businessName: details.businessName ?? null,
			email: details.email ?? null,
			invoiceCount: row.invoiceCount,
			billCount: row.billCount,
		}
	}), offset, query.limit)
}

export async function readInvoice(db: D1Database, invoiceId: string): Promise<InvoiceDetail> {
	const invoice = await getInvoice(db, invoiceId)
	return {
		id: invoice.id,
		number: invoice.number,
		status: invoice.status,
		contactId: invoice.contactId,
		contactName: invoice.contact.name,
		issueDate: invoice.issueDate,
		dueDate: invoice.dueDate,
		currency: invoice.currency,
		currencyScale: invoice.currencyScale,
		journalEntryId: invoice.journalEntryId,
		voidJournalEntryId: invoice.voidJournalEntryId,
		lines: invoice.lines.map(({ revenueAccountId, ...line }) => ({ ...line, accountId: revenueAccountId })),
		subtotal: invoice.subtotal,
		taxTotal: invoice.taxTotal,
		total: invoice.total,
		balanceDue: invoice.balanceDue,
		settlement: invoice.settlement as Settlement,
		applications: invoice.applications,
		changes: await changesOf(db, 'invoice', invoice.id),
		documents: await documentsFor(db, [{ type: 'invoice', id: invoice.id }]),
	}
}

export async function readBill(db: D1Database, billId: string): Promise<BillDetail> {
	const bill = await getBill(db, billId)
	return {
		id: bill.id,
		number: bill.number,
		status: bill.status,
		contactId: bill.contactId,
		contactName: bill.contactName,
		billDate: bill.billDate,
		dueDate: bill.dueDate,
		currency: bill.currency,
		currencyScale: bill.currencyScale,
		journalEntryId: bill.journalEntryId,
		voidJournalEntryId: bill.voidJournalEntryId,
		lines: bill.lines,
		total: bill.total,
		balanceDue: bill.balanceDue,
		settlement: bill.settlement as Settlement,
		applications: bill.applications as BillDetail['applications'],
		changes: await changesOf(db, 'bill', bill.id),
		documents: await documentsFor(db, [{ type: 'bill', id: bill.id }]),
	}
}

/** A contact with its Invoices, its Bills, and what is open with it. The tax number stays masked. */
export async function readContact(db: D1Database, contactId: string): Promise<ContactDetail> {
	// The lists show the latest 200 documents. The counts and the open totals cover every document.
	const [contacts, invoices, bills, entries, invoiceTotals, billTotals] = await db.batch<Record<string, unknown>>([
		db.prepare('SELECT id, name, details, tax_last_four FROM contacts WHERE id = ?').bind(contactId),
		db.prepare(`${invoiceRowSql} WHERE i.contact_id = ? ORDER BY i.issue_date DESC, i.number DESC LIMIT 200`).bind(contactId),
		db.prepare(`${billRowSql} WHERE b.contact_id = ? ORDER BY b.bill_date DESC, b.number DESC LIMIT 200`).bind(contactId),
		db.prepare('SELECT COUNT(*) AS count FROM journal_entries WHERE contact_id = ? AND posted = 1').bind(contactId),
		db.prepare(`
			SELECT COUNT(*) AS count, CAST(COALESCE(SUM(CASE WHEN status = 'issued' THEN CAST(balanceDue AS INTEGER) END), 0) AS TEXT) AS open
			FROM (${invoiceRowSql} WHERE i.contact_id = ?)
		`).bind(contactId),
		db.prepare(`
			SELECT COUNT(*) AS count, CAST(COALESCE(SUM(CASE WHEN status = 'approved' THEN CAST(balanceDue AS INTEGER) END), 0) AS TEXT) AS open
			FROM (${billRowSql} WHERE b.contact_id = ?)
		`).bind(contactId),
	])
	const row = contacts!.results[0] as StoredContact | undefined
	if (!row) throw new LedgerError('Contact does not exist', 404)
	const details = detailsOf(row)
	const invoiceRows = (invoices!.results as Omit<InvoiceRow, 'settlement'>[]).map(settled)
	const billRows = (bills!.results as Omit<BillRow, 'settlement'>[]).map(settled)
	const totals = (result: D1Result<Record<string, unknown>> | undefined) =>
		result?.results[0] as { count: number; open: string } | undefined
	return {
		id: row.id,
		name: row.name,
		businessName: details.businessName ?? null,
		email: details.email ?? null,
		phone: details.phone ?? null,
		billingAddress: details.billingAddress ?? null,
		tax: details.tax ?? null,
		maskedTaxId: row.tax_last_four ? `••••${row.tax_last_four}` : null,
		invoices: invoiceRows,
		bills: billRows,
		invoiceCount: Number(totals(invoiceTotals)?.count ?? 0),
		billCount: Number(totals(billTotals)?.count ?? 0),
		receivable: totals(invoiceTotals)?.open ?? '0',
		payable: totals(billTotals)?.open ?? '0',
		entryCount: Number(entries!.results[0]?.count ?? 0),
		changes: await changesOf(db, 'contact', row.id),
	}
}
