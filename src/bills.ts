import { z } from 'zod'
import { ageDocuments } from './aging'
import {
	currentBooks,
	dayIn,
	getBooksConfig,
	LedgerError,
	postJournalEntry,
	postJournalEntrySchema,
	readListCursor,
	reverseJournalEntry,
	writeListCursor,
} from './core'
import { changeStatement, diff } from './changes'
import {
	documentWriteError, extendAmount, findPrivateContact, id, listCursor, minorAmount, quantity, settlementOf, staleDocument,
} from './documents'
import { agingSchema, retriedEntry } from './receivables'

/**
 * Supplier Bills. A draft Bill has no posting. Its approval posts the cost of
 * each line and the payable in one batch. An approved Bill is fixed. A
 * payment is a debit to the payable account that names the Bill, and the
 * balance due is the sum of those lines.
 */

const shortText = z.string().trim().min(1).max(200)
const revision = z.number().int().positive()
const date = z.iso.date()
const journalLine = postJournalEntrySchema.shape.lines.element.shape
const accountId = journalLine.accountId
const coding = journalLine.coding.unwrap()
const billStatus = z.enum(['draft', 'approved', 'void'])

export const saveBillSchema = z
	.strictObject({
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
export const approveBillSchema = getBillSchema.extend({ payableCoding: coding.optional() })
export const voidBillSchema = getBillSchema.extend({ postingDate: date })
export const listBillsSchema = z.strictObject({
	status: billStatus.optional(),
	contactId: id.optional(),
	number: shortText.optional(),
	openOnly: z.boolean().optional(),
	limit: z.number().int().min(1).max(100).default(30),
	cursor: listCursor,
})
export const recordBillPaymentSchema = z.strictObject({
	billId: id,
	postingDate: date,
	amount: z.string().regex(/^[1-9]\d{0,15}$/, 'Use a positive integer amount in minor units'),
	accountId,
	idempotencyKey: postJournalEntrySchema.shape.idempotencyKey,
	memo: z.string().trim().min(1).max(500).optional(),
})

/** The open amount of a Bill, for a query that has the bills table as `b`. */
export const balanceDueSelect = `
	(SELECT CAST(COALESCE(-SUM(line.amount), 0) AS TEXT)
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE line.source_type = 'bill' AND line.source_id = b.id
			AND line.account_id = b.payable_account_id AND entry.posted = 1)
`

const billRow = z.object({
	id,
	revision,
	contactId: id,
	contactName: shortText,
	number: shortText,
	billDate: date,
	dueDate: date.nullable(),
	currency: z.string(),
	currencyScale: z.number().int(),
	status: billStatus,
	journalEntryId: id.nullable(),
	voidJournalEntryId: id.nullable(),
	payableAccountId: accountId.nullable(),
	balanceDue: z.string(),
})
const billLineRow = z.object({
	id,
	description: z.string(),
	quantity,
	unitPrice: minorAmount,
	amount: minorAmount,
	accountId,
	coding: z.string(),
})

export async function saveBill(db: D1Database, input: z.infer<typeof saveBillSchema>) {
	const billId = input.id ?? crypto.randomUUID()
	const { books, accounts } = await getBooksConfig(db)
	if (!books) throw new LedgerError('Set up the Books before saving a Bill', 409)
	await findPrivateContact(db, input.contactId)
	const previous = input.id ? await getBill(db, input.id) : null
	if (previous && previous.status !== 'draft') {
		throw new LedgerError('Approved and void Bills are fixed. Use void_bill to reverse an approved Bill', 409)
	}
	// A save names the revision it read, so the change record compares with that revision.
	if (previous && previous.revision !== input.revision) staleDocument()
	const costAccounts = new Set(accounts
		.filter((account) => account.classification === 'expense' || account.classification === 'asset')
		.map((account) => account.id))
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
		`).bind(lineId, billId, index + 1, line.description, line.quantity, line.unitPrice, amount.toString(),
			line.accountId, JSON.stringify(line.coding ?? {}))
	})
	if (total > 9000000000000000n) throw new LedgerError('Bill total exceeds the maximum')
	const header = [input.contactId, input.number, input.billDate, input.dueDate ?? null, books.currency, books.currencyScale]
	const statements = previous
		? [
			db.prepare(`
				UPDATE bills SET contact_id = ?, number = ?, bill_date = ?, due_date = ?, currency = ?, currency_scale = ?,
					revision = ? WHERE id = ?
			`).bind(...header, (input.revision ?? 0) + 1, billId),
			db.prepare('DELETE FROM bill_lines WHERE bill_id = ?').bind(billId),
		]
		: [db.prepare(`
			INSERT INTO bills (contact_id, number, bill_date, due_date, currency, currency_scale, id)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).bind(...header, billId)]
	const after = draftBillValues({
		contactId: input.contactId, number: input.number, billDate: input.billDate, dueDate: input.dueDate ?? null,
		currency: books.currency, currencyScale: books.currencyScale, revision: (input.revision ?? 0) + 1, lines: savedLines,
	})
	const change = previous
		? { action: 'update' as const, ...diff(draftBillValues(previous), after) }
		: { action: 'create' as const, before: null, after }
	try {
		await db.batch([...statements, ...lines, changeStatement(db, { entityType: 'bill', entityId: billId, ...change })])
	} catch (error) {
		documentWriteError(error)
	}
	return getBill(db, billId)
}

type DraftBill = Pick<
	Awaited<ReturnType<typeof getBill>>,
	'contactId' | 'number' | 'billDate' | 'dueDate' | 'currency' | 'currencyScale' | 'revision' | 'lines'
>

/** The fields of a draft Bill in its change records. */
function draftBillValues(bill: DraftBill) {
	const { contactId, number, billDate, dueDate, currency, currencyScale, revision } = bill
	const lines = bill.lines.map(({ id, description, quantity, unitPrice, amount, accountId, coding }) =>
		({ id, description, quantity, unitPrice, amount, accountId, coding }))
	return { contactId, number, billDate, dueDate, currency, currencyScale, revision, lines }
}

export async function getBill(db: D1Database, billId: string) {
	const [headers, lineRows, applicationRows] = await db.batch([
		db.prepare(`
			SELECT b.id, b.revision, b.contact_id AS contactId, c.name AS contactName, b.number,
				b.bill_date AS billDate, b.due_date AS dueDate, b.currency, b.currency_scale AS currencyScale,
				b.status, b.journal_entry_id AS journalEntryId, b.void_journal_entry_id AS voidJournalEntryId,
				b.payable_account_id AS payableAccountId, ${balanceDueSelect} AS balanceDue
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
	if (!headers?.results.length) throw new LedgerError('Bill does not exist', 404)
	const row = billRow.parse(headers.results[0])
	const lines = (lineRows?.results ?? []).map((raw) => {
		const line = billLineRow.parse(raw)
		return { ...line, coding: coding.parse(JSON.parse(line.coding)) }
	})
	const total = lines.reduce((sum, line) => sum + BigInt(line.amount), 0n)
	return {
		...row,
		lines,
		total: total.toString(),
		balanceDue: row.status === 'draft' ? null : row.balanceDue,
		settlement: settlementOf(row.status, row.balanceDue, total),
		// Each later entry that changes the balance due. A positive amount lowers it.
		applications: applicationRows?.results ?? [],
	}
}

const billSummaryRow = billRow
	.pick({ id: true, number: true, status: true, contactId: true, contactName: true, billDate: true, dueDate: true })
	.extend({ total: z.string(), balanceDue: z.string().nullable() })

/** Bills by status, Contact, or part of the number, latest Bill date first. */
export async function listBills(db: D1Database, input: z.infer<typeof listBillsSchema>) {
	const filters = {
		status: input.status ?? null,
		contactId: input.contactId ?? null,
		number: input.number ?? null,
		openOnly: input.openOnly ?? false,
	}
	const after = readListCursor(input.cursor, filters, z.object({ billDate: z.string(), number: z.string(), id: z.string() }))
	const { results } = await db.prepare(`
		SELECT * FROM (
			SELECT b.id, b.number, b.status, b.contact_id AS contactId, c.name AS contactName,
				b.bill_date AS billDate, b.due_date AS dueDate,
				(SELECT CAST(COALESCE(SUM(amount), 0) AS TEXT) FROM bill_lines WHERE bill_id = b.id) AS total,
				CASE WHEN b.status != 'draft' THEN ${balanceDueSelect} END AS balanceDue
			FROM bills b JOIN contacts c ON c.id = b.contact_id
			WHERE (?1 IS NULL OR b.status = ?1) AND (?2 IS NULL OR b.contact_id = ?2)
				AND (?3 = '' OR instr(lower(b.number), lower(?3)) > 0)
		) WHERE (?4 = 0 OR (status = 'approved' AND balanceDue != '0'))
			AND (?6 IS NULL OR billDate < ?6 OR (billDate = ?6 AND (number, id) > (?7, ?8)))
		ORDER BY billDate DESC, number, id LIMIT ?5
	`).bind(
		filters.status, filters.contactId, filters.number ?? '', Number(filters.openOnly), input.limit + 1,
		after?.billDate ?? null, after?.number ?? null, after?.id ?? null,
	).all()
	const page = results.slice(0, input.limit).map((raw) => billSummaryRow.parse(raw))
	const last = page.at(-1)
	return {
		bills: page.map((row) => ({ ...row, settlement: settlementOf(row.status, row.balanceDue ?? '0', BigInt(row.total)) })),
		nextCursor: results.length > input.limit && last
			? writeListCursor(filters, { billDate: last.billDate, number: last.number, id: last.id })
			: null,
	}
}

/** Approves a draft Bill and posts its cost and its payable on the Bill date in one batch. */
export async function approveBill(db: D1Database, input: z.infer<typeof approveBillSchema>) {
	const bill = await getBill(db, input.billId)
	if (bill.status !== 'draft') return bill
	if (bill.total === '0') throw new LedgerError('An approved Bill needs a positive total')
	const books = await currentBooks(db)
	if (!books?.payableAccountId) {
		throw new LedgerError('Choose an Accounts Payable account in the Books settings', 409)
	}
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
				...bill.lines.filter((line) => line.amount !== '0').map((line) => ({
					accountId: line.accountId,
					amount: line.amount,
					source: { type: 'bill_line', id: line.id },
					coding: line.coding,
				})),
				{ accountId: payableAccountId, amount: `-${bill.total}`, source, coding: input.payableCoding },
			],
		}), {
			after: (journalEntryId) => [
				db.prepare(`
					UPDATE bills SET status = 'approved', revision = ?, journal_entry_id = ?, payable_account_id = ? WHERE id = ?
				`).bind(bill.revision + 1, journalEntryId, payableAccountId, bill.id),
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

/** Voids an approved Bill with no payment: it posts the reversal of the approval entry and sets the status to void. */
export async function voidBill(db: D1Database, input: z.infer<typeof voidBillSchema>) {
	const bill = await getBill(db, input.billId)
	if (bill.status === 'void') return bill
	if (bill.status === 'draft' || !bill.journalEntryId) throw new LedgerError('A draft Bill has no posting to void', 409)
	if (bill.balanceDue !== bill.total) {
		throw new LedgerError('This Bill has payments or other postings. Reverse them before the void', 409)
	}
	try {
		await reverseJournalEntry(db, {
			entryId: bill.journalEntryId,
			postingDate: input.postingDate,
			idempotencyKey: `bill-void:${bill.id}`,
		}, {
			document: true,
			memo: `Void Bill ${bill.number}`,
			after: (voidEntryId) => [
				db.prepare(`
					UPDATE bills SET status = 'void', revision = ?, void_journal_entry_id = ? WHERE id = ?
				`).bind(bill.revision + 1, voidEntryId, bill.id),
				changeStatement(db, {
					entityType: 'bill', entityId: bill.id, action: 'update',
					before: { status: 'approved', revision: bill.revision },
					after: { status: 'void', revision: bill.revision + 1, voidJournalEntryId: voidEntryId },
				}),
			],
		})
	} catch (error) {
		documentWriteError(error)
	}
	return getBill(db, bill.id)
}

/** The payable account, the Contact, and the balance due of an approved Bill, for a payment. */
export async function getBillPayable(db: D1Database, billId: string) {
	const bill = await getBill(db, billId)
	if (bill.status !== 'approved' || !bill.payableAccountId || bill.balanceDue === null) {
		throw new LedgerError('Only an approved Bill takes a payment', 409)
	}
	return { bill, accountId: bill.payableAccountId, contactId: bill.contactId, balanceDue: BigInt(bill.balanceDue) }
}

/** Records a payment of a Bill from an Asset account. A payment below the balance due leaves the Bill partly paid. */
export async function recordBillPayment(db: D1Database, input: z.infer<typeof recordBillPaymentSchema>) {
	const existingBill = await getBill(db, input.billId)
	const retry = await retriedEntry(
		db,
		input.idempotencyKey,
		'bill_payment',
		input.billId,
		(entry) =>
			entry.postingDate === input.postingDate
			&& entry.memo === (input.memo ?? `Payment of Bill ${existingBill.number}`)
			&& entry.lines.some((line) => line.accountId === input.accountId && line.amount === `-${input.amount}`),
	)
	if (retry) return { journalEntryId: retry, bill: existingBill }
	const { accounts } = await getBooksConfig(db)
	if (!accounts.some((account) => account.id === input.accountId && account.classification === 'asset')) {
		throw new LedgerError('Choose an Asset account for the payment')
	}
	const { bill, accountId, contactId, balanceDue } = await getBillPayable(db, input.billId)
	if (BigInt(input.amount) > balanceDue) throw new LedgerError('The payment is more than the balance due on the Bill', 409)
	let entry
	try {
		entry = await postJournalEntry(db, postJournalEntrySchema.parse({
			postingDate: input.postingDate,
			idempotencyKey: input.idempotencyKey,
			memo: input.memo ?? `Payment of Bill ${bill.number}`,
			source: { type: 'bill_payment', id: bill.id },
			contactId,
			lines: [
				{ accountId, amount: input.amount, source: { type: 'bill', id: bill.id } },
				{ accountId: input.accountId, amount: `-${input.amount}` },
			],
		}))
	} catch (error) {
		documentWriteError(error)
	}
	return { journalEntryId: entry.id, bill: await getBill(db, bill.id) }
}

type OpenBillRow = {
	id: string; number: string; contactId: string; contactName: string
	date: string; dueDate: string | null; balance: string
}

/**
 * The open Bills at the end of `asOf` by days past due, plus any payments
 * posted on or before `asOf` for Bills dated after `asOf` (`prepayments`).
 * `unlinkedBalance` is the part of the payable accounts that no Bill explains.
 */
export async function getPayablesAging(db: D1Database, input: z.infer<typeof agingSchema> = {}) {
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before running reports.', 409)
	const asOf = input.asOf ?? dayIn(books.timeZone)
	const through = `FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND entry.posting_date <= ?1`
	const [open, control] = await db.batch<OpenBillRow | { balance: string }>([
		db.prepare(`
			SELECT * FROM (
				SELECT b.id, b.number, b.contact_id AS contactId, c.name AS contactName,
					b.bill_date AS date, b.due_date AS dueDate,
					(SELECT CAST(COALESCE(-SUM(line.amount), 0) AS TEXT) ${through}
						AND line.source_type = 'bill' AND line.source_id = b.id
						AND line.account_id = b.payable_account_id) AS balance
				FROM bills b JOIN contacts c ON c.id = b.contact_id
				WHERE b.status != 'draft'
			) WHERE balance != '0' ORDER BY COALESCE(dueDate, date), number
		`).bind(asOf),
		db.prepare(`
			SELECT CAST(COALESCE(-SUM(line.amount), 0) AS TEXT) AS balance ${through}
				AND line.account_id IN (
					SELECT payable_account_id FROM books WHERE payable_account_id IS NOT NULL
					UNION SELECT payable_account_id FROM bills WHERE payable_account_id IS NOT NULL
				)
		`).bind(asOf),
	])
	const allOpen = open.results as OpenBillRow[]
	const dated = allOpen.filter((row) => row.date <= asOf)
	const preBill = allOpen.filter((row) => row.date > asOf)
	const { rows, totals, total } = ageDocuments(
		dated.map((row) => ({ ...row, balance: BigInt(row.balance) })), asOf,
	)
	const prepayments = preBill.map((row) => ({
		id: row.id,
		number: row.number,
		contactId: row.contactId,
		contactName: row.contactName,
		billDate: row.date,
		amount: (-BigInt(row.balance)).toString(),
	}))
	const prepaymentsTotal = preBill.reduce((sum, row) => sum - BigInt(row.balance), 0n)
	const payableBalance = BigInt((control.results[0] as { balance: string }).balance)
	return {
		currency: books.currency,
		asOf,
		bills: rows,
		totals,
		prepayments,
		prepaymentsTotal: prepaymentsTotal.toString(),
		payableBalance: payableBalance.toString(),
		unlinkedBalance: (payableBalance - total + prepaymentsTotal).toString(),
	}
}
