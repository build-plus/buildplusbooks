import { z } from 'zod'
import type { Actor } from './actor'
import type {
	BillDetail, BillRow, BrowserConfig, ContactDetail, ContactRow, DocumentRef,
	EntryDetail, InvoiceDetail, InvoiceRow, LedgerPage, LedgerRow, LedgerSummary, ListPage, Settlement,
} from './browser-types'
import { changesOf, listChangesSchema } from './changes'
import { checkDateRange, dayIn, getBooksConfig, getJournalEntry } from './core'
import { billBalanceDueSql, getBill, getInvoice, invoiceBalanceDueSql, settlementOf } from './documents'
import { identifier, isoDate as date, LedgerError } from './shared'
import { exactSumSql, parseExactSum } from './sql'
import { documentKinds, documentsFor, entryRefs } from './storage'

/**
 * Read-only JSON queries for the browser Ledger app (`/ledger/api/*`).
 * Each endpoint shapes a full page response in one request (or one D1 batch).
 */

const search = z.string().trim().max(200).optional()
const numericCursor = z.string().regex(/^\d{1,7}$/).optional()

export const ledgerQuerySchema = z.object({
	account: identifier.optional(),
	from: date.optional(),
	to: date.optional(),
	q: search,
	cursor: z.string().min(1).max(1000).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(100),
})
export const listQuerySchema = z.object({ q: search, cursor: numericCursor, limit: z.coerce.number().int().min(1).max(200).default(100) })
export const documentsQuerySchema = z.object({
	kind: z.enum(documentKinds).optional(),
	unlinked: z.enum(['0', '1']).transform((v) => v === '1').optional(),
	cursor: numericCursor,
	limit: z.coerce.number().int().min(1).max(200).optional(),
})
export const changesQuerySchema = listChangesSchema.extend({ limit: z.coerce.number().int().min(1).max(100).optional() })
export const browserSettingsSchema = z.strictObject({
	postedCoding: z.enum(['fixed', 'open_periods', 'any_period']).optional(),
	productFeedback: z.boolean().optional(),
}).refine((settings) => Object.values(settings).some((v) => v !== undefined))

type LedgerQuery = z.infer<typeof ledgerQuerySchema>

export const queryOf = (url: URL) => Object.fromEntries([...url.searchParams].filter(([, v]) => v !== ''))

export async function readConfig(db: D1Database, actor: Actor, documents: BrowserConfig['documents']): Promise<BrowserConfig> {
	const config = await getBooksConfig(db)
	const b = config.books
	return {
		books: b && {
			name: b.name, currency: b.currency, currencyScale: b.currencyScale, timeZone: b.timeZone,
			fiscalYearStartMonth: b.fiscalYearStartMonth, receivableAccountId: b.receivableAccountId,
			payableAccountId: b.payableAccountId, taxPayableAccountId: b.taxPayableAccountId,
			customerCreditAccountId: b.customerCreditAccountId, postedCoding: b.postedCoding,
			reportBasis: b.reportBasis ?? null, productFeedback: b.productFeedback,
		},
		today: dayIn(b?.timeZone ?? 'UTC'),
		closedThrough: config.closedThrough,
		accounts: config.accounts.map((a) => ({ ...a, description: a.description ?? null })),
		dimensions: config.dimensions.map(({ id, name }) => ({ id, name })),
		documents,
		viewer: actor.name,
		role: actor.role,
	}
}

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

function entryDocument(own: DocumentRef | null, lines: (DocumentRef | null)[]) {
	if (own && own.kind !== 'bank' && own.kind !== 'other') return own
	return lines.find((l) => l?.kind === 'invoice' || l?.kind === 'bill') ?? own
}

const amountPattern = /^-?(\d{1,15})(?:\.(\d+))?$/
const amountText = (q: string) => q.replace(/[$€£,\s]/g, '')

/** Parses a numeric search string into minor units, reading currency_scale only when it looks like a number. */
export async function searchAmountIn(db: D1Database, q: string | undefined) {
	if (!q) return null
	const match = amountText(q).match(amountPattern)
	if (!match) return null
	const row = await db.prepare('SELECT currency_scale AS scale FROM books WHERE id = 1').first<{ scale: number }>()
	const scale = row?.scale ?? 2
	if ((match[2]?.length ?? 0) > scale) return null
	return BigInt(match[1]! + (match[2] ?? '').padEnd(scale, '0')).toString()
}

export const entryFrom = 'FROM journal_entries AS entry LEFT JOIN contacts AS contact ON contact.id = entry.contact_id'

export function entryConditions(query: Pick<LedgerQuery, 'account' | 'from' | 'to' | 'q'>, amount: string | null, { dates = true } = {}) {
	const conditions = ['entry.posted = 1']
	const params: (string | number | null)[] = []
	if (dates && query.from) { conditions.push('entry.posting_date >= ?'); params.push(query.from) }
	if (dates && query.to) { conditions.push('entry.posting_date <= ?'); params.push(query.to) }
	if (query.account) { conditions.push('EXISTS (SELECT 1 FROM journal_lines WHERE entry_id = entry.id AND account_id = ?)'); params.push(query.account) }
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

const fromExact = (row: Record<string, unknown>, prefix: string) =>
	parseExactSum(row[prefix + 'high'] as string | null, row[prefix + 'low'] as string | null)

const cursorScope = (q: LedgerQuery) => JSON.stringify([q.account ?? null, q.from ?? null, q.to ?? null, q.q ?? null])
const ledgerCursor = z.object({ scope: z.string(), postingDate: date, sequence: z.number().int().positive() })

function readCursor(query: LedgerQuery) {
	if (!query.cursor) return null
	try {
		const cursor = ledgerCursor.parse(JSON.parse(decodeURIComponent(atob(query.cursor))))
		if (cursor.scope === cursorScope(query)) return cursor
	} catch {}
	throw new LedgerError('The page cursor is invalid for these filters.')
}

async function normalSign(db: D1Database, accountId: string) {
	const account = await db.prepare('SELECT normal_balance AS normal FROM accounts WHERE id = ?').bind(accountId).first<{ normal: string }>()
	if (!account) throw new LedgerError('Ledger Account not found.', 404)
	return account.normal === 'credit' ? -1n : 1n
}

type PageEntry = {
	id: string; sequence: number; postingDate: string; eventDate: string | null; memo: string | null
	contactId: string | null; contactName: string | null; sourceType: string | null; sourceId: string | null
	sourceLabel: string | null; reversesEntryId: string | null; reversedByEntryId: string | null
}
type PageLine = {
	entryId: string; accountId: string; amount: string; sourceType: string | null
	sourceId: string | null; sourceLabel: string | null; coding: string | null
}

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
			(SELECT reversal.id FROM journal_entries AS reversal WHERE reversal.reverses_entry_id = entry.id AND reversal.posted = 1) AS reversedByEntryId
		${entryFrom} WHERE ${where}${after}
		ORDER BY entry.posting_date DESC, entry.sequence DESC LIMIT ?
	`).bind(...params, ...(cursor ? [cursor.postingDate, cursor.sequence] : []), query.limit + 1).all<PageEntry>()
	const entries = found.slice(0, query.limit)
	const first = entries[0]
	if (!first) return { rows: [], nextCursor: null }

	const withBalance = Boolean(query.account && !query.q)
	const [lineResult, balanceResult] = await db.batch<Record<string, unknown>>([
		db.prepare(`
			SELECT line.entry_id AS entryId, line.account_id AS accountId, CAST(line.amount AS TEXT) AS amount,
				line.source_type AS sourceType, line.source_id AS sourceId, ${sourceLabel('line')} AS sourceLabel,
				(SELECT json_group_object(dimension_id, value) FROM journal_line_coding WHERE line_id = line.id) AS coding
			FROM journal_lines AS line WHERE line.entry_id IN (SELECT value FROM json_each(?))
			ORDER BY line.entry_id, line.line_number
		`).bind(JSON.stringify(entries.map((e) => e.id))),
		db.prepare(`
			SELECT ${exactSumSql('line.amount', 'balance_')}
			FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
			WHERE entry.posted = 1 AND line.account_id = ? AND (entry.posting_date, entry.sequence) <= (?, ?)
		`).bind(query.account ?? '', first.postingDate, first.sequence),
	])
	const linesOf = new Map<string, PageLine[]>()
	for (const line of lineResult!.results as PageLine[]) {
		let entryLines = linesOf.get(line.entryId)
		if (!entryLines) {
			entryLines = []
			linesOf.set(line.entryId, entryLines)
		}
		entryLines.push(line)
	}

	let balance = withBalance ? fromExact(balanceResult!.results[0] ?? {}, 'balance_') : 0n
	const rows = entries.map((entry): LedgerRow => {
		const lines = linesOf.get(entry.id) ?? []
		const own = query.account ? lines.filter((l) => l.accountId === query.account) : lines
		let debit = 0n, credit = 0n
		const coding: Record<string, string[]> = {}
		for (const line of own) {
			const amt = BigInt(line.amount)
			if (amt > 0n) debit += amt
			else credit -= amt
			for (const [dim, val] of Object.entries(JSON.parse(line.coding ?? '{}') as Record<string, string>)) {
				const list = coding[dim] ?? (coding[dim] = [])
				if (!list.includes(val)) list.push(val)
			}
		}
		const row: LedgerRow = {
			id: entry.id, sequence: entry.sequence, postingDate: entry.postingDate, eventDate: entry.eventDate,
			memo: entry.memo, contactId: entry.contactId, contactName: entry.contactName,
			document: entryDocument(
				documentOf(entry.sourceType, entry.sourceId, entry.sourceLabel),
				lines.map((l) => documentOf(l.sourceType, l.sourceId, l.sourceLabel)),
			),
			reversesEntryId: entry.reversesEntryId, reversedByEntryId: entry.reversedByEntryId,
			debit: debit.toString(), credit: credit.toString(),
			debitAccounts: [...new Set(lines.filter((l) => BigInt(l.amount) > 0n).map((l) => l.accountId))],
			creditAccounts: [...new Set(lines.filter((l) => BigInt(l.amount) < 0n).map((l) => l.accountId))],
			lineCount: lines.length, coding,
			balance: withBalance ? (balance * sign).toString() : null,
		}
		balance -= debit - credit
		return row
	})
	const last = entries.at(-1)!
	return {
		rows,
		nextCursor: found.length > query.limit
			? btoa(encodeURIComponent(JSON.stringify({ scope: cursorScope(query), postingDate: last.postingDate, sequence: last.sequence })))
			: null,
	}
}

export async function readLedgerSummary(db: D1Database, query: LedgerQuery): Promise<LedgerSummary> {
	checkDateRange(query.from, query.to)
	const amount = await searchAmountIn(db, query.q)
	const sign = query.account ? await normalSign(db, query.account) : 1n
	const { where, params } = entryConditions(query, amount)
	const undated = entryConditions(query, amount, { dates: false })
	const balanceThrough = (condition: string) => db.prepare(`
		SELECT ${exactSumSql('line.amount', 'balance_')}
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND line.account_id = ? AND ${condition}
	`)
	const [counted, totals, latest, opening, closing] = await db.batch<Record<string, unknown>>([
		db.prepare(`SELECT COUNT(*) AS count ${entryFrom} WHERE ${where}`).bind(...params),
		db.prepare(`
			SELECT ${exactSumSql('CASE WHEN line.amount > 0 THEN line.amount ELSE 0 END', 'debit_')},
				${exactSumSql('CASE WHEN line.amount < 0 THEN -line.amount ELSE 0 END', 'credit_')}
			FROM journal_lines AS line
			WHERE line.entry_id IN (SELECT entry.id ${entryFrom} WHERE ${where})${query.account ? ' AND line.account_id = ?' : ''}
		`).bind(...params, ...(query.account ? [query.account] : [])),
		db.prepare(`SELECT MAX(entry.posting_date) AS latest ${entryFrom} WHERE ${undated.where}`).bind(...undated.params),
		balanceThrough('entry.posting_date < ?').bind(query.account ?? '', query.from ?? '0000-01-01'),
		balanceThrough('entry.posting_date <= ?').bind(query.account ?? '', query.to ?? '9999-12-31'),
	])
	const first = (res: D1Result<Record<string, unknown>> | undefined) => res?.results[0] ?? {}
	return {
		count: Number(first(counted).count ?? 0),
		debit: fromExact(first(totals), 'debit_').toString(),
		credit: fromExact(first(totals), 'credit_').toString(),
		openingBalance: query.account ? (fromExact(first(opening), 'balance_') * sign).toString() : null,
		closingBalance: query.account ? (fromExact(first(closing), 'balance_') * sign).toString() : null,
		latest: (first(latest).latest as string | null) ?? null,
	}
}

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
		.map((r) => [r.line, documentOf(r.sourceType, r.sourceId, r.label)]))
	const lines = entry.lines.map((l) => ({
		id: l.id, accountId: l.accountId, accountName: l.accountName, amount: l.amount,
		coding: l.coding ?? {}, document: labelOf.get(l.id) ?? null,
	}))
	return {
		id: entry.id, sequence: entry.sequence, postingDate: entry.postingDate, eventDate: entry.eventDate,
		memo: entry.memo, recordedAt: entry.recordedAt, contactId: entry.contactId,
		contactName: (contact!.results[0]?.name as string | undefined) ?? null,
		reversesEntryId: entry.reversesEntryId, reversedByEntryId: entry.reversedByEntryId,
		reclassedBy: entry.reclassedBy,
		postedBy: { id: entry.postedBy.id, name: entry.postedBy.name ?? 'Unknown access' },
		document: entryDocument(labelOf.get('entry') ?? null, lines.map((l) => l.document)),
		lines, codingChanges: entry.codingChanges,
		statementRows: entry.statementRows.map((r) => ({ ...r, amount: String(r.amount) })),
		documents: await documentsFor(db, await entryRefs(db, entry.id)),
	}
}

// --- Lists and details (Invoices, Bills, Contacts) ---------------------------

const pageOf = <Row>(results: Row[], offset: number, limit: number): ListPage<Row> =>
	({ rows: results.slice(0, limit), nextCursor: results.length > limit ? String(offset + limit) : null })

export const invoiceMatch = `(instr(lower(i.number), lower(?1)) > 0
	OR instr(lower(COALESCE(json_extract(i.billing_contact, '$.name'), c.name)), lower(?1)) > 0
	OR EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = i.id AND instr(lower(description), lower(?1)) > 0)
	OR (?2 IS NOT NULL AND (SELECT COALESCE(SUM(net_amount + tax_amount), 0) FROM invoice_lines WHERE invoice_id = i.id) = CAST(?2 AS INTEGER)))`

export const billMatch = `(instr(lower(b.number), lower(?1)) > 0 OR instr(lower(c.name), lower(?1)) > 0
	OR EXISTS (SELECT 1 FROM bill_lines WHERE bill_id = b.id AND instr(lower(description), lower(?1)) > 0)
	OR (?2 IS NOT NULL AND (SELECT COALESCE(SUM(amount), 0) FROM bill_lines WHERE bill_id = b.id) = CAST(?2 AS INTEGER)))`

export const contactMatch = `(instr(lower(c.name), lower(?1)) > 0
	OR instr(lower(COALESCE(json_extract(c.details, '$.businessName'), '')), lower(?1)) > 0
	OR instr(lower(COALESCE(json_extract(c.details, '$.email'), '')), lower(?1)) > 0)`

const invoiceRowSql = `
	SELECT i.id, i.number, i.status, i.contact_id AS contactId,
		COALESCE(json_extract(i.billing_contact, '$.name'), c.name) AS contactName,
		i.issue_date AS issueDate, i.due_date AS dueDate,
		(SELECT CAST(COALESCE(SUM(net_amount + tax_amount), 0) AS TEXT) FROM invoice_lines WHERE invoice_id = i.id) AS total,
		CASE WHEN i.status != 'draft' THEN ${invoiceBalanceDueSql} END AS balanceDue
	FROM invoices i JOIN contacts c ON c.id = i.contact_id`

const billRowSql = `
	SELECT b.id, b.number, b.status, b.contact_id AS contactId, c.name AS contactName,
		b.bill_date AS billDate, b.due_date AS dueDate,
		(SELECT CAST(COALESCE(SUM(amount), 0) AS TEXT) FROM bill_lines WHERE bill_id = b.id) AS total,
		CASE WHEN b.status != 'draft' THEN ${billBalanceDueSql} END AS balanceDue
	FROM bills b JOIN contacts c ON c.id = b.contact_id`

const withSettlement = <Row extends { status: string; total: string; balanceDue: string | null }>(row: Row) =>
	({ ...row, settlement: settlementOf(row.status, row.balanceDue ?? '0', BigInt(row.total)) as Settlement })

async function readTradeList<Row extends { status: string; total: string; balanceDue: string | null }>(
	db: D1Database, rowSql: string, matchSql: string, orderBy: string, query: z.infer<typeof listQuerySchema>,
): Promise<ListPage<Row & { settlement: Settlement }>> {
	const offset = Number(query.cursor ?? 0)
	const { results } = await db.prepare(`${rowSql} WHERE ?1 = '' OR ${matchSql} ORDER BY ${orderBy} LIMIT ?3 OFFSET ?4`)
		.bind(query.q ?? '', await searchAmountIn(db, query.q), query.limit + 1, offset).all<Row>()
	return pageOf(results.map(withSettlement), offset, query.limit)
}

export const readInvoices = (db: D1Database, q: z.infer<typeof listQuerySchema>): Promise<ListPage<InvoiceRow>> =>
	readTradeList<Omit<InvoiceRow, 'settlement'>>(db, invoiceRowSql, invoiceMatch, 'i.issue_date DESC, i.number DESC, i.id', q)

export const readBills = (db: D1Database, q: z.infer<typeof listQuerySchema>): Promise<ListPage<BillRow>> =>
	readTradeList<Omit<BillRow, 'settlement'>>(db, billRowSql, billMatch, 'b.bill_date DESC, b.number DESC, b.id', q)

type StoredContact = { id: string; name: string; details: string; tax_last_four: string | null }
type ParsedDetails = { businessName?: string; email?: string; phone?: string; billingAddress?: Record<string, string>; tax?: Record<string, string> }
const detailsOf = (row: StoredContact): ParsedDetails => {
	try {
		const parsed: unknown = JSON.parse(row.details)
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as ParsedDetails : {}
	} catch {
		return {}
	}
}

export async function readContacts(db: D1Database, query: z.infer<typeof listQuerySchema>): Promise<ListPage<ContactRow>> {
	const offset = Number(query.cursor ?? 0)
	const { results } = await db.prepare(`
		SELECT c.id, c.name, c.details, c.tax_last_four,
			(SELECT COUNT(*) FROM invoices WHERE contact_id = c.id) AS invoiceCount,
			(SELECT COUNT(*) FROM bills WHERE contact_id = c.id) AS billCount
		FROM contacts c WHERE ?1 = '' OR ${contactMatch}
		ORDER BY c.name COLLATE NOCASE, c.id LIMIT ?2 OFFSET ?3
	`).bind(query.q ?? '', query.limit + 1, offset).all<StoredContact & { invoiceCount: number; billCount: number }>()
	return pageOf(results.map((r) => {
		const d = detailsOf(r)
		return { id: r.id, name: r.name, businessName: d.businessName ?? null, email: d.email ?? null, invoiceCount: r.invoiceCount, billCount: r.billCount }
	}), offset, query.limit)
}

export async function readInvoice(db: D1Database, invoiceId: string): Promise<InvoiceDetail> {
	const inv = await getInvoice(db, invoiceId)
	return {
		id: inv.id, number: inv.number, status: inv.status, contactId: inv.contactId, contactName: inv.contact.name,
		issueDate: inv.issueDate, dueDate: inv.dueDate, currency: inv.currency, currencyScale: inv.currencyScale,
		journalEntryId: inv.journalEntryId, voidJournalEntryId: inv.voidJournalEntryId,
		lines: inv.lines.map(({ revenueAccountId, ...l }) => ({ ...l, accountId: revenueAccountId })),
		subtotal: inv.subtotal, taxTotal: inv.taxTotal, total: inv.total, balanceDue: inv.balanceDue,
		settlement: inv.settlement as Settlement, applications: inv.applications,
		changes: await changesOf(db, 'invoice', inv.id),
		documents: await documentsFor(db, [{ type: 'invoice', id: inv.id }]),
	}
}

export async function readBill(db: D1Database, billId: string): Promise<BillDetail> {
	const bill = await getBill(db, billId)
	return {
		id: bill.id, number: bill.number, status: bill.status, contactId: bill.contactId, contactName: bill.contactName,
		billDate: bill.billDate, dueDate: bill.dueDate, currency: bill.currency, currencyScale: bill.currencyScale,
		journalEntryId: bill.journalEntryId, voidJournalEntryId: bill.voidJournalEntryId,
		lines: bill.lines, total: bill.total, balanceDue: bill.balanceDue,
		settlement: bill.settlement as Settlement, applications: bill.applications,
		changes: await changesOf(db, 'bill', bill.id),
		documents: await documentsFor(db, [{ type: 'bill', id: bill.id }]),
	}
}

export async function readContact(db: D1Database, contactId: string): Promise<ContactDetail> {
	const [contacts, invoices, bills, entries, invoiceTotals, billTotals] = await db.batch<Record<string, unknown>>([
		db.prepare('SELECT id, name, details, tax_last_four FROM contacts WHERE id = ?').bind(contactId),
		db.prepare(`${invoiceRowSql} WHERE i.contact_id = ? ORDER BY i.issue_date DESC, i.number DESC LIMIT 200`).bind(contactId),
		db.prepare(`${billRowSql} WHERE b.contact_id = ? ORDER BY b.bill_date DESC, b.number DESC LIMIT 200`).bind(contactId),
		db.prepare('SELECT COUNT(*) AS count FROM journal_entries WHERE contact_id = ? AND posted = 1').bind(contactId),
		db.prepare(`SELECT COUNT(*) AS count, CAST(COALESCE(SUM(CASE WHEN status = 'issued' THEN CAST(balanceDue AS INTEGER) END), 0) AS TEXT) AS open FROM (${invoiceRowSql} WHERE i.contact_id = ?)`).bind(contactId),
		db.prepare(`SELECT COUNT(*) AS count, CAST(COALESCE(SUM(CASE WHEN status = 'approved' THEN CAST(balanceDue AS INTEGER) END), 0) AS TEXT) AS open FROM (${billRowSql} WHERE b.contact_id = ?)`).bind(contactId),
	])
	const row = contacts!.results[0] as StoredContact | undefined
	if (!row) throw new LedgerError('Contact does not exist', 404)
	const d = detailsOf(row)
	const totals = (res: D1Result<Record<string, unknown>> | undefined) => res?.results[0] as { count: number; open: string } | undefined
	return {
		id: row.id, name: row.name, businessName: d.businessName ?? null, email: d.email ?? null,
		phone: d.phone ?? null, billingAddress: d.billingAddress ?? null, tax: d.tax ?? null,
		maskedTaxId: row.tax_last_four ? `••••${row.tax_last_four}` : null,
		invoices: (invoices!.results as Omit<InvoiceRow, 'settlement'>[]).map(withSettlement),
		bills: (bills!.results as Omit<BillRow, 'settlement'>[]).map(withSettlement),
		invoiceCount: Number(totals(invoiceTotals)?.count ?? 0),
		billCount: Number(totals(billTotals)?.count ?? 0),
		receivable: totals(invoiceTotals)?.open ?? '0',
		payable: totals(billTotals)?.open ?? '0',
		entryCount: Number(entries!.results[0]?.count ?? 0),
		changes: await changesOf(db, 'contact', row.id),
	}
}
