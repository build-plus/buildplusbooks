import { z } from 'zod'
import { changeStatement, diff } from './changes'
import { findPrivateContact, readContact } from './contacts'
import {
	currentBooks, getBooksConfig, postJournalEntry, postJournalEntrySchema,
	readListCursor, reverseJournalEntry, writeListCursor,
} from './core'
import {
	docId as id, isoDate as date, LedgerError, listCursor, matchDbError,
	MAX_LEDGER_AMOUNT, minorAmount, positiveInt as revision, shortText,
} from './shared'

/**
 * Customer Invoices and supplier Bills. Drafts have no posting; issuing an
 * Invoice or approving a Bill posts its lines and control account in one
 * atomic batch. Posted documents are immutable and reversed only via void.
 */

const journalLine = postJournalEntrySchema.shape.lines.element.shape
const accountId = journalLine.accountId
const coding = journalLine.coding.unwrap()

export const quantity = z.string()
	.regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/)
	.refine((value) => Number(value) > 0, 'Quantity must be positive')

const invoiceStatus = z.enum(['draft', 'issued', 'void'])
const billStatus = z.enum(['draft', 'approved', 'void'])

const docListBase = {
	contactId: id.optional(),
	number: shortText.optional(),
	openOnly: z.boolean().optional(),
	limit: z.number().int().min(1).max(100).default(30),
	cursor: listCursor,
}

export const saveInvoiceSchema = z.strictObject({
	id: id.optional(),
	revision: revision.optional(),
	contactId: id,
	number: shortText,
	issueDate: date,
	dueDate: date.optional(),
	lines: z.array(z.strictObject({
		id: id.optional(),
		description: z.string().trim().min(1).max(500),
		quantity: quantity.default('1'),
		unitPrice: minorAmount,
		taxAmount: minorAmount.default('0'),
		revenueAccountId: accountId.describe('The account that the line credits: a Revenue account, or a Liability account such as deferred revenue when the work is not done at the issue.'),
		coding: coding.optional(),
	})).min(1).max(100),
})
	.refine((input) => Boolean(input.id) === Boolean(input.revision), 'An existing Invoice needs its ID and revision')
	.refine((input) => !input.dueDate || input.dueDate >= input.issueDate, 'Invoice due date cannot precede the issue date')

export const getInvoiceSchema = z.strictObject({ invoiceId: id })
export const listInvoicesSchema = z.strictObject({ status: invoiceStatus.optional(), ...docListBase })
export const voidInvoiceSchema = getInvoiceSchema.extend({ postingDate: date })
export const issueInvoiceSchema = getInvoiceSchema.extend({ receivableCoding: coding.optional(), taxCoding: coding.optional() })

export const saveBillSchema = z.strictObject({
	id: id.optional(),
	revision: revision.optional(),
	contactId: id,
	number: shortText,
	billDate: date,
	dueDate: date.optional(),
	lines: z.array(z.strictObject({
		id: id.optional(),
		description: z.string().trim().min(1).max(500),
		quantity: quantity.default('1'),
		unitPrice: minorAmount,
		accountId,
		coding: coding.optional(),
	})).min(1).max(100),
})
	.refine((input) => Boolean(input.id) === Boolean(input.revision), 'An existing Bill needs its ID and revision')
	.refine((input) => !input.dueDate || input.dueDate >= input.billDate, 'Bill due date cannot precede the Bill date')

export const getBillSchema = z.strictObject({ billId: id })
export const listBillsSchema = z.strictObject({ status: billStatus.optional(), ...docListBase })
export const approveBillSchema = getBillSchema.extend({ payableCoding: coding.optional() })
export const voidBillSchema = getBillSchema.extend({ postingDate: date })

// --- Shared document helpers -------------------------------------------------

/** Open balance of an Invoice (table alias `i`), derived directly from posted receivable lines. */
export const invoiceBalanceDueSql = `
	(SELECT CAST(COALESCE(SUM(line.amount), 0) AS TEXT)
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE line.source_type = 'invoice' AND line.source_id = i.id
			AND line.account_id = i.receivable_account_id AND entry.posted = 1)
`

/** Open balance of a Bill (table alias `b`), derived directly from posted payable lines. */
export const billBalanceDueSql = `
	(SELECT CAST(COALESCE(-SUM(line.amount), 0) AS TEXT)
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE line.source_type = 'bill' AND line.source_id = b.id
			AND line.account_id = b.payable_account_id AND entry.posted = 1)
`

export function staleDocument(): never {
	throw new LedgerError('The document, Contact, or Books settings changed. Read the latest record and try again', 409)
}

export function documentWriteError(error: unknown): never {
	matchDbError(error, [
		['change_actor_invalid', 'Your access cannot make this change', 403],
		[/contact_revision_conflict|invoice_revision_conflict|invoice_contact_changed|invoice_settings_changed|bill_revision_conflict|bill_settings_changed/,
			'The document, Contact, or Books settings changed. Read the latest record and try again'],
		[/bill_is_approved|bill_is_void/, 'Approved and void Bills are fixed. Use void_bill to reverse an approved Bill'],
		['bills.contact_id, bills.number', 'Another Bill of this Contact already uses this number'],
		['bill_lines.id', 'A Bill Line ID belongs to another Bill'],
		[/invoice_is_issued|invoice_is_void/, 'Issued and void Invoices are fixed. Use void_invoice to reverse an issued Invoice'],
		['invoices.number', 'Another Invoice already uses this number'],
		['invoice_lines.id', 'An Invoice Line ID belongs to another Invoice'],
	])
}

/** Multiplies a minor-unit price by a decimal quantity string with half-up rounding. */
export function extendAmount(unitPrice: string, units: string): bigint {
	const [whole, fraction = ''] = units.split('.')
	const divisor = 10n ** BigInt(fraction.length)
	const exact = BigInt(unitPrice) * BigInt(`${whole}${fraction}`)
	return (exact + divisor / 2n) / divisor
}

/** Settlement status of an issued Invoice or approved Bill from its open balance and total. */
export function settlementOf(status: string, balanceDue: string, total: bigint) {
	if (status === 'draft' || status === 'void') return null
	const balance = BigInt(balanceDue)
	return balance === 0n ? 'settled' : balance === total ? 'open' : 'partial'
}

type ApplicationRow = { entryId: string; sequence: number; postingDate: string; type: string | null; amount: string }

interface TradeListSpec {
	table: 'invoices' | 'bills'
	alias: 'i' | 'b'
	lineTable: 'invoice_lines' | 'bill_lines'
	fkCol: 'invoice_id' | 'bill_id'
	dateCol: 'issue_date' | 'bill_date'
	dateField: 'issueDate' | 'billDate'
	contactNameSql: string
	totalExpr: string
	balanceDueSql: string
	openStatus: 'issued' | 'approved'
}

async function listTradeDocs<Status extends string>(
	db: D1Database,
	spec: TradeListSpec,
	input: { status?: Status; contactId?: string; number?: string; openOnly?: boolean; limit: number; cursor?: string },
) {
	const filters = {
		status: input.status ?? null,
		contactId: input.contactId ?? null,
		number: input.number ?? null,
		openOnly: input.openOnly ?? false,
	}
	const cursorShape = z.object({ [spec.dateField]: z.string(), number: z.string(), id: z.string() })
	const after = readListCursor(input.cursor, filters, cursorShape) as Record<string, string> | null
	const { alias: a } = spec
	const { results } = await db.prepare(`
		SELECT * FROM (
			SELECT ${a}.id, ${a}.number, ${a}.status, ${a}.contact_id AS contactId,
				${spec.contactNameSql} AS contactName, ${a}.${spec.dateCol} AS ${spec.dateField}, ${a}.due_date AS dueDate,
				(SELECT CAST(COALESCE(SUM(${spec.totalExpr}), 0) AS TEXT) FROM ${spec.lineTable} WHERE ${spec.fkCol} = ${a}.id) AS total,
				CASE WHEN ${a}.status != 'draft' THEN ${spec.balanceDueSql} END AS balanceDue
			FROM ${spec.table} ${a} JOIN contacts c ON c.id = ${a}.contact_id
			WHERE (?1 IS NULL OR ${a}.status = ?1) AND (?2 IS NULL OR ${a}.contact_id = ?2)
				AND (?3 = '' OR instr(lower(${a}.number), lower(?3)) > 0)
		) WHERE (?4 = 0 OR (status = '${spec.openStatus}' AND balanceDue != '0'))
			AND (?6 IS NULL OR ${spec.dateField} < ?6 OR (${spec.dateField} = ?6 AND (number, id) > (?7, ?8)))
		ORDER BY ${spec.dateField} DESC, number, id LIMIT ?5
	`).bind(
		filters.status, filters.contactId, filters.number ?? '', Number(filters.openOnly), input.limit + 1,
		after?.[spec.dateField] ?? null, after?.number ?? null, after?.id ?? null,
	).all<Record<string, string | null>>()
	const page = results.slice(0, input.limit)
	const last = page.at(-1)
	const items = page.map((row) => ({
		...row,
		settlement: settlementOf(row.status!, row.balanceDue ?? '0', BigInt(row.total!)),
	}))
	const nextCursor = results.length > input.limit && last
		? writeListCursor(filters, { [spec.dateField]: last[spec.dateField], number: last.number, id: last.id })
		: null
	return { items, nextCursor }
}

async function voidTradeDoc(
	db: D1Database,
	spec: { entityType: 'invoice' | 'bill'; table: 'invoices' | 'bills'; label: 'Invoice' | 'Bill'; openStatus: 'issued' | 'approved'; settledLabel: string },
	doc: { id: string; revision: number; status: string; number: string; journalEntryId: string | null; balanceDue: string | null; total: string },
	postingDate: string,
) {
	if (doc.status === 'void') return false
	if (doc.status === 'draft' || !doc.journalEntryId) {
		throw new LedgerError(`A draft ${spec.label} has no posting to void`, 409)
	}
	if (doc.balanceDue !== doc.total) {
		throw new LedgerError(`This ${spec.label} has ${spec.settledLabel} or other postings. Reverse them before the void`, 409)
	}
	try {
		await reverseJournalEntry(db, {
			entryId: doc.journalEntryId,
			postingDate,
			idempotencyKey: `${spec.entityType}-void:${doc.id}`,
		}, {
			document: true,
			memo: `Void ${spec.label} ${doc.number}`,
			after: (voidEntryId) => [
				db.prepare(`UPDATE ${spec.table} SET status = 'void', revision = ?, void_journal_entry_id = ? WHERE id = ?`)
					.bind(doc.revision + 1, voidEntryId, doc.id),
				changeStatement(db, {
					entityType: spec.entityType, entityId: doc.id, action: 'update',
					before: { status: spec.openStatus, revision: doc.revision },
					after: { status: 'void', revision: doc.revision + 1, voidJournalEntryId: voidEntryId },
				}),
			],
		})
	} catch (error) {
		documentWriteError(error)
	}
	return true
}

// --- Invoices ----------------------------------------------------------------

const invoiceLineAccountError =
	'Each Invoice Line needs a Revenue account, or a Liability account for revenue that is not earned yet, such as deferred revenue. The payable, tax payable, and customer credit accounts of the Books are not line accounts'

/** Accounts an Invoice Line may credit: Revenue, or non-control Liability (contract/deferred revenue). */
function invoiceLineAccounts(
	books: { payableAccountId: string | null; taxPayableAccountId: string | null; customerCreditAccountId: string | null },
	accounts: { id: string; classification: string }[],
) {
	const control = new Set([books.payableAccountId, books.taxPayableAccountId, books.customerCreditAccountId])
	return new Set(accounts
		.filter(({ id, classification }) => classification === 'revenue' || (classification === 'liability' && !control.has(id)))
		.map(({ id }) => id))
}

interface InvoiceHeaderRow {
	id: string; revision: number; contact_id: string; number: string; issue_date: string; due_date: string | null
	currency: string; currency_scale: number; status: 'draft' | 'issued' | 'void'; journal_entry_id: string | null
	void_journal_entry_id: string | null; receivable_account_id: string | null; contact_revision: number
	contact_name: string; contact_details: string; contact_tax_last_four: string | null
	billing_contact: string | null; seller: string | null; balance_due: string
}

interface InvoiceLineDbRow {
	id: string; description: string; quantity: string; unit_price: string; net_amount: string
	tax_amount: string; revenue_account_id: string; coding: string
}

type DraftInvoice = Pick<
	Awaited<ReturnType<typeof getInvoice>>,
	'contactId' | 'number' | 'issueDate' | 'dueDate' | 'currency' | 'currencyScale' | 'revision' | 'lines'
>

function draftInvoiceValues({ contactId, number, issueDate, dueDate, currency, currencyScale, revision, lines }: DraftInvoice) {
	return {
		contactId, number, issueDate, dueDate, currency, currencyScale, revision,
		lines: lines.map(({ id, description, quantity, unitPrice, netAmount, taxAmount, revenueAccountId, coding }) =>
			({ id, description, quantity, unitPrice, netAmount, taxAmount, revenueAccountId, coding })),
	}
}

export async function saveInvoice(db: D1Database, input: z.infer<typeof saveInvoiceSchema>) {
	const invoiceId = input.id ?? crypto.randomUUID()
	const { books, accounts } = await getBooksConfig(db)
	if (!books) throw new LedgerError('Set up the Books before saving an Invoice', 409)
	await findPrivateContact(db, input.contactId)
	const previous = input.id ? await getInvoice(db, input.id) : null
	if (previous && previous.status !== 'draft') {
		throw new LedgerError('Issued and void Invoices are fixed. Use void_invoice to reverse an issued Invoice', 409)
	}
	if (previous && previous.revision !== input.revision) staleDocument()

	const revenueAccounts = invoiceLineAccounts(books, accounts)
	const lineIds = new Set<string>()
	let total = 0n
	const savedLines: DraftInvoice['lines'] = []
	const lines = input.lines.map((line, index) => {
		const lineId = line.id ?? crypto.randomUUID()
		if (lineIds.has(lineId)) throw new LedgerError('An Invoice Line ID cannot appear twice')
		lineIds.add(lineId)
		if (!revenueAccounts.has(line.revenueAccountId)) throw new LedgerError(invoiceLineAccountError)
		const amount = extendAmount(line.unitPrice, line.quantity)
		total += amount + BigInt(line.taxAmount)
		savedLines.push({
			id: lineId, description: line.description, quantity: line.quantity, unitPrice: line.unitPrice,
			netAmount: amount.toString(), taxAmount: line.taxAmount, revenueAccountId: line.revenueAccountId,
			coding: line.coding ?? {},
		})
		return db.prepare(`
			INSERT INTO invoice_lines (id, invoice_id, position, description, quantity, unit_price, net_amount, tax_amount, revenue_account_id, coding)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).bind(lineId, invoiceId, index + 1, line.description, line.quantity, line.unitPrice, amount.toString(), line.taxAmount, line.revenueAccountId, JSON.stringify(line.coding ?? {}))
	})
	if (total > MAX_LEDGER_AMOUNT) throw new LedgerError('Invoice total exceeds the maximum')

	const nextRevision = (input.revision ?? 0) + 1
	const header = [input.contactId, input.number, input.issueDate, input.dueDate ?? null, books.currency, books.currencyScale]
	const statements = previous
		? [
			db.prepare('UPDATE invoices SET contact_id = ?, number = ?, issue_date = ?, due_date = ?, currency = ?, currency_scale = ?, revision = ? WHERE id = ?')
				.bind(...header, nextRevision, invoiceId),
			db.prepare('DELETE FROM invoice_lines WHERE invoice_id = ?').bind(invoiceId),
		]
		: [db.prepare('INSERT INTO invoices (contact_id, number, issue_date, due_date, currency, currency_scale, id) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(...header, invoiceId)]

	const after = draftInvoiceValues({
		contactId: input.contactId, number: input.number, issueDate: input.issueDate, dueDate: input.dueDate ?? null,
		currency: books.currency, currencyScale: books.currencyScale, revision: nextRevision, lines: savedLines,
	})
	const change = previous ? { action: 'update' as const, ...diff(draftInvoiceValues(previous), after) } : { action: 'create' as const, before: null, after }
	try {
		await db.batch([...statements, ...lines, changeStatement(db, { entityType: 'invoice', entityId: invoiceId, ...change })])
	} catch (error) {
		documentWriteError(error)
	}
	return getInvoice(db, invoiceId)
}

export async function getInvoice(db: D1Database, invoiceId: string) {
	const [headers, lineRows, relatedRows, applicationRows] = await db.batch([
		db.prepare(`
			SELECT i.id, i.revision, i.contact_id, i.number, i.issue_date, i.due_date, i.currency, i.currency_scale,
				i.status, i.journal_entry_id, i.void_journal_entry_id, i.receivable_account_id, i.billing_contact, i.seller,
				c.revision AS contact_revision, c.name AS contact_name, c.details AS contact_details, c.tax_last_four AS contact_tax_last_four,
				${invoiceBalanceDueSql} AS balance_due
			FROM invoices i JOIN contacts c ON c.id = i.contact_id WHERE i.id = ?
		`).bind(invoiceId),
		db.prepare(`
			SELECT id, description, quantity, CAST(unit_price AS TEXT) AS unit_price,
				CAST(net_amount AS TEXT) AS net_amount, CAST(tax_amount AS TEXT) AS tax_amount,
				revenue_account_id, coding
			FROM invoice_lines WHERE invoice_id = ? ORDER BY position
		`).bind(invoiceId),
		db.prepare(`
			SELECT id FROM journal_entries WHERE posted = 1 AND (
				(source_type = 'invoice' AND source_id = ?)
				OR id IN (SELECT entry_id FROM journal_lines WHERE source_type = 'invoice' AND source_id = ?)
			) ORDER BY posting_date, id
		`).bind(invoiceId, invoiceId),
		db.prepare(`
			SELECT entry.id AS entryId, entry.sequence, entry.posting_date AS postingDate,
				entry.source_type AS type, CAST(-SUM(line.amount) AS TEXT) AS amount
			FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
			JOIN invoices i ON i.id = line.source_id
			WHERE line.source_type = 'invoice' AND line.source_id = ? AND entry.posted = 1
				AND line.account_id = i.receivable_account_id AND entry.id IS NOT i.journal_entry_id
			GROUP BY entry.id ORDER BY entry.sequence
		`).bind(invoiceId),
	])
	const row = headers?.results[0] as InvoiceHeaderRow | undefined
	if (!row) throw new LedgerError('Invoice does not exist', 404)
	const lines = ((lineRows?.results ?? []) as InvoiceLineDbRow[]).map((line) => ({
		id: line.id, description: line.description, quantity: line.quantity, unitPrice: line.unit_price,
		netAmount: line.net_amount, taxAmount: line.tax_amount, revenueAccountId: line.revenue_account_id,
		coding: JSON.parse(line.coding) as Record<string, string>,
	}))
	const subtotal = lines.reduce((sum, l) => sum + BigInt(l.netAmount), 0n)
	const taxTotal = lines.reduce((sum, l) => sum + BigInt(l.taxAmount), 0n)
	const contact = row.billing_contact
		? JSON.parse(row.billing_contact) as ReturnType<typeof readContact>
		: readContact({
			id: row.contact_id, revision: row.contact_revision, name: row.contact_name,
			details: row.contact_details, tax_last_four: row.contact_tax_last_four,
		})
	return {
		id: row.id, revision: row.revision, status: row.status, number: row.number,
		contactId: row.contact_id, contact, issueDate: row.issue_date, dueDate: row.due_date,
		currency: row.currency, currencyScale: row.currency_scale,
		journalEntryId: row.journal_entry_id, voidJournalEntryId: row.void_journal_entry_id,
		journalEntryIds: ((relatedRows?.results ?? []) as { id: string }[]).map((r) => r.id),
		receivableAccountId: row.receivable_account_id,
		lines, subtotal: subtotal.toString(), taxTotal: taxTotal.toString(), total: (subtotal + taxTotal).toString(),
		balanceDue: row.status === 'draft' ? null : row.balance_due,
		settlement: settlementOf(row.status, row.balance_due, subtotal + taxTotal),
		seller: row.seller ? JSON.parse(row.seller) as Record<string, unknown> & { name: string } : null,
		applications: (applicationRows?.results ?? []) as ApplicationRow[],
	}
}

export async function listInvoices(db: D1Database, input: z.infer<typeof listInvoicesSchema>) {
	const { items, nextCursor } = await listTradeDocs(db, {
		table: 'invoices', alias: 'i', lineTable: 'invoice_lines', fkCol: 'invoice_id',
		dateCol: 'issue_date', dateField: 'issueDate',
		contactNameSql: "COALESCE(json_extract(i.billing_contact, '$.name'), c.name)",
		totalExpr: 'net_amount + tax_amount', balanceDueSql: invoiceBalanceDueSql, openStatus: 'issued',
	}, input)
	return { invoices: items, nextCursor }
}

export async function getInvoiceReceivable(db: D1Database, invoiceId: string) {
	const invoice = await db.prepare(`
		SELECT i.contact_id, i.status, i.receivable_account_id, ${invoiceBalanceDueSql} AS balance_due
		FROM invoices i WHERE i.id = ?
	`).bind(invoiceId).first<{ contact_id: string; status: string; receivable_account_id: string | null; balance_due: string }>()
	if (!invoice) throw new LedgerError('Invoice does not exist', 404)
	if (invoice.status !== 'issued' || !invoice.receivable_account_id) {
		throw new LedgerError('Only an issued Invoice takes a bank receipt', 409)
	}
	return { accountId: invoice.receivable_account_id, contactId: invoice.contact_id, balanceDue: BigInt(invoice.balance_due) }
}

export async function issueInvoice(db: D1Database, input: z.infer<typeof issueInvoiceSchema>) {
	const invoice = await getInvoice(db, input.invoiceId)
	if (invoice.status !== 'draft') return invoice
	if (invoice.total === '0') throw new LedgerError('An issued Invoice needs a positive total')
	const [{ accounts }, books, contact] = await Promise.all([
		getBooksConfig(db), currentBooks(db), findPrivateContact(db, invoice.contactId),
	])
	if (!books?.receivableAccountId) throw new LedgerError('Choose an Accounts Receivable account in the Books settings', 409)
	if (books.currency !== invoice.currency || books.currencyScale !== invoice.currencyScale) {
		throw new LedgerError('Save the draft again with the current Books currency', 409)
	}
	const lineAccounts = invoiceLineAccounts(books, accounts)
	if (invoice.lines.some((l) => !lineAccounts.has(l.revenueAccountId))) throw new LedgerError(invoiceLineAccountError)

	const receivableAccountId = books.receivableAccountId
	const source = { type: 'invoice', id: invoice.id }
	const lines = [
		{ accountId: receivableAccountId, amount: invoice.total, source, coding: input.receivableCoding },
		...invoice.lines.filter((l) => l.netAmount !== '0').map((l) => ({
			accountId: l.revenueAccountId, amount: `-${l.netAmount}`, source: { type: 'invoice_line', id: l.id }, coding: l.coding,
		})),
	]
	if (invoice.taxTotal !== '0') {
		if (!books.taxPayableAccountId) throw new LedgerError('Choose a Tax Payable account before issuing a taxable Invoice', 409)
		lines.push({ accountId: books.taxPayableAccountId, amount: `-${invoice.taxTotal}`, source, coding: input.taxCoding })
	}

	try {
		await postJournalEntry(db, postJournalEntrySchema.parse({
			postingDate: invoice.issueDate, memo: `Invoice ${invoice.number}`, idempotencyKey: `invoice:${invoice.id}`,
			source, contactId: invoice.contactId, lines,
		}), {
			after: (journalEntryId) => [
				db.prepare(`
					UPDATE invoices
					SET status = 'issued', revision = ?, journal_entry_id = ?, receivable_account_id = ?,
						billing_contact = ?, billing_contact_revision = ?, encrypted_billing_tax_id = ?, seller = ?
					WHERE id = ?
				`).bind(
					invoice.revision + 1, journalEntryId, receivableAccountId,
					JSON.stringify(readContact(contact)), contact.revision, contact.encrypted_tax_id,
					JSON.stringify({ name: books.name, ...books.business }), invoice.id,
				),
				changeStatement(db, {
					entityType: 'invoice', entityId: invoice.id, action: 'update',
					before: { status: 'draft', revision: invoice.revision },
					after: { status: 'issued', revision: invoice.revision + 1, journalEntryId, receivableAccountId },
				}),
			],
		})
	} catch (error) {
		documentWriteError(error)
	}
	return getInvoice(db, invoice.id)
}

export async function voidInvoice(db: D1Database, input: z.infer<typeof voidInvoiceSchema>) {
	const invoice = await getInvoice(db, input.invoiceId)
	const voided = await voidTradeDoc(db, {
		entityType: 'invoice', table: 'invoices', label: 'Invoice', openStatus: 'issued', settledLabel: 'receipts',
	}, invoice, input.postingDate)
	return voided ? getInvoice(db, invoice.id) : invoice
}

// --- Bills -------------------------------------------------------------------

interface BillHeaderRow {
	id: string; revision: number; contactId: string; contactName: string; number: string
	billDate: string; dueDate: string | null; currency: string; currencyScale: number
	status: 'draft' | 'approved' | 'void'; journalEntryId: string | null; voidJournalEntryId: string | null
	payableAccountId: string | null; balanceDue: string
}

interface BillLineDbRow {
	id: string; description: string; quantity: string; unitPrice: string; amount: string; accountId: string; coding: string
}

type DraftBill = Pick<
	Awaited<ReturnType<typeof getBill>>,
	'contactId' | 'number' | 'billDate' | 'dueDate' | 'currency' | 'currencyScale' | 'revision' | 'lines'
>

function draftBillValues({ contactId, number, billDate, dueDate, currency, currencyScale, revision, lines }: DraftBill) {
	return {
		contactId, number, billDate, dueDate, currency, currencyScale, revision,
		lines: lines.map(({ id, description, quantity, unitPrice, amount, accountId, coding }) =>
			({ id, description, quantity, unitPrice, amount, accountId, coding })),
	}
}

export async function saveBill(db: D1Database, input: z.infer<typeof saveBillSchema>) {
	const billId = input.id ?? crypto.randomUUID()
	const { books, accounts } = await getBooksConfig(db)
	if (!books) throw new LedgerError('Set up the Books before saving a Bill', 409)
	await findPrivateContact(db, input.contactId)
	const previous = input.id ? await getBill(db, input.id) : null
	if (previous && previous.status !== 'draft') {
		throw new LedgerError('Approved and void Bills are fixed. Use void_bill to reverse an approved Bill', 409)
	}
	if (previous && previous.revision !== input.revision) staleDocument()

	const costAccounts = new Set(accounts
		.filter((a) => a.classification === 'expense' || a.classification === 'asset')
		.map((a) => a.id))
	const lineIds = new Set<string>()
	let total = 0n
	const savedLines: DraftBill['lines'] = []
	const lines = input.lines.map((line, index) => {
		const lineId = line.id ?? crypto.randomUUID()
		if (lineIds.has(lineId)) throw new LedgerError('A Bill Line ID cannot appear twice')
		lineIds.add(lineId)
		if (!costAccounts.has(line.accountId)) throw new LedgerError('Each Bill Line needs an Expense or Asset account')
		const amount = extendAmount(line.unitPrice, line.quantity)
		total += amount
		savedLines.push({
			id: lineId, description: line.description, quantity: line.quantity, unitPrice: line.unitPrice,
			amount: amount.toString(), accountId: line.accountId, coding: line.coding ?? {},
		})
		return db.prepare(`
			INSERT INTO bill_lines (id, bill_id, position, description, quantity, unit_price, amount, account_id, coding)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).bind(lineId, billId, index + 1, line.description, line.quantity, line.unitPrice, amount.toString(), line.accountId, JSON.stringify(line.coding ?? {}))
	})
	if (total > MAX_LEDGER_AMOUNT) throw new LedgerError('Bill total exceeds the maximum')

	const nextRevision = (input.revision ?? 0) + 1
	const header = [input.contactId, input.number, input.billDate, input.dueDate ?? null, books.currency, books.currencyScale]
	const statements = previous
		? [
			db.prepare('UPDATE bills SET contact_id = ?, number = ?, bill_date = ?, due_date = ?, currency = ?, currency_scale = ?, revision = ? WHERE id = ?')
				.bind(...header, nextRevision, billId),
			db.prepare('DELETE FROM bill_lines WHERE bill_id = ?').bind(billId),
		]
		: [db.prepare('INSERT INTO bills (contact_id, number, bill_date, due_date, currency, currency_scale, id) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(...header, billId)]

	const after = draftBillValues({
		contactId: input.contactId, number: input.number, billDate: input.billDate, dueDate: input.dueDate ?? null,
		currency: books.currency, currencyScale: books.currencyScale, revision: nextRevision, lines: savedLines,
	})
	const change = previous ? { action: 'update' as const, ...diff(draftBillValues(previous), after) } : { action: 'create' as const, before: null, after }
	try {
		await db.batch([...statements, ...lines, changeStatement(db, { entityType: 'bill', entityId: billId, ...change })])
	} catch (error) {
		documentWriteError(error)
	}
	return getBill(db, billId)
}

export async function getBill(db: D1Database, billId: string) {
	const [headers, lineRows, applicationRows] = await db.batch([
		db.prepare(`
			SELECT b.id, b.revision, b.contact_id AS contactId, c.name AS contactName, b.number,
				b.bill_date AS billDate, b.due_date AS dueDate, b.currency, b.currency_scale AS currencyScale,
				b.status, b.journal_entry_id AS journalEntryId, b.void_journal_entry_id AS voidJournalEntryId,
				b.payable_account_id AS payableAccountId, ${billBalanceDueSql} AS balanceDue
			FROM bills b JOIN contacts c ON c.id = b.contact_id WHERE b.id = ?
		`).bind(billId),
		db.prepare(`
			SELECT id, description, quantity, CAST(unit_price AS TEXT) AS unitPrice, CAST(amount AS TEXT) AS amount,
				account_id AS accountId, coding
			FROM bill_lines WHERE bill_id = ? ORDER BY position
		`).bind(billId),
		db.prepare(`
			SELECT entry.id AS entryId, entry.sequence, entry.posting_date AS postingDate,
				entry.source_type AS type, CAST(SUM(line.amount) AS TEXT) AS amount
			FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
			JOIN bills b ON b.id = line.source_id
			WHERE line.source_type = 'bill' AND line.source_id = ? AND entry.posted = 1
				AND line.account_id = b.payable_account_id AND entry.id IS NOT b.journal_entry_id
			GROUP BY entry.id ORDER BY entry.sequence
		`).bind(billId),
	])
	const row = headers?.results[0] as BillHeaderRow | undefined
	if (!row) throw new LedgerError('Bill does not exist', 404)
	const lines = ((lineRows?.results ?? []) as BillLineDbRow[]).map((line) => ({
		...line, coding: JSON.parse(line.coding) as Record<string, string>,
	}))
	const total = lines.reduce((sum, l) => sum + BigInt(l.amount), 0n)
	return {
		...row, lines, total: total.toString(),
		balanceDue: row.status === 'draft' ? null : row.balanceDue,
		settlement: settlementOf(row.status, row.balanceDue, total),
		applications: (applicationRows?.results ?? []) as ApplicationRow[],
	}
}

export async function listBills(db: D1Database, input: z.infer<typeof listBillsSchema>) {
	const { items, nextCursor } = await listTradeDocs(db, {
		table: 'bills', alias: 'b', lineTable: 'bill_lines', fkCol: 'bill_id',
		dateCol: 'bill_date', dateField: 'billDate',
		contactNameSql: 'c.name', totalExpr: 'amount', balanceDueSql: billBalanceDueSql, openStatus: 'approved',
	}, input)
	return { bills: items, nextCursor }
}

export async function approveBill(db: D1Database, input: z.infer<typeof approveBillSchema>) {
	const bill = await getBill(db, input.billId)
	if (bill.status !== 'draft') return bill
	if (bill.total === '0') throw new LedgerError('An approved Bill needs a positive total')
	const books = await currentBooks(db)
	if (!books?.payableAccountId) throw new LedgerError('Choose an Accounts Payable account in the Books settings', 409)
	if (books.currency !== bill.currency || books.currencyScale !== bill.currencyScale) {
		throw new LedgerError('Save the draft again with the current Books currency', 409)
	}
	const payableAccountId = books.payableAccountId
	const source = { type: 'bill', id: bill.id }
	try {
		await postJournalEntry(db, postJournalEntrySchema.parse({
			postingDate: bill.billDate,
			memo: `Bill ${bill.number} from ${bill.contactName}`.slice(0, 2000),
			idempotencyKey: `bill:${bill.id}`,
			source,
			contactId: bill.contactId,
			lines: [
				...bill.lines.filter((l) => l.amount !== '0').map((l) => ({
					accountId: l.accountId, amount: l.amount, source: { type: 'bill_line', id: l.id }, coding: l.coding,
				})),
				{ accountId: payableAccountId, amount: `-${bill.total}`, source, coding: input.payableCoding },
			],
		}), {
			after: (journalEntryId) => [
				db.prepare("UPDATE bills SET status = 'approved', revision = ?, journal_entry_id = ?, payable_account_id = ? WHERE id = ?")
					.bind(bill.revision + 1, journalEntryId, payableAccountId, bill.id),
				changeStatement(db, {
					entityType: 'bill', entityId: bill.id, action: 'update',
					before: { status: 'draft', revision: bill.revision },
					after: { status: 'approved', revision: bill.revision + 1, journalEntryId, payableAccountId },
				}),
			],
		})
	} catch (error) {
		documentWriteError(error)
	}
	return getBill(db, bill.id)
}

export async function voidBill(db: D1Database, input: z.infer<typeof voidBillSchema>) {
	const bill = await getBill(db, input.billId)
	const voided = await voidTradeDoc(db, {
		entityType: 'bill', table: 'bills', label: 'Bill', openStatus: 'approved', settledLabel: 'payments',
	}, bill, input.postingDate)
	return voided ? getBill(db, bill.id) : bill
}

export async function getBillPayable(db: D1Database, billId: string) {
	const bill = await getBill(db, billId)
	if (bill.status !== 'approved' || !bill.payableAccountId || bill.balanceDue === null) {
		throw new LedgerError('Only an approved Bill takes a payment', 409)
	}
	return { bill, accountId: bill.payableAccountId, contactId: bill.contactId, balanceDue: BigInt(bill.balanceDue) }
}
