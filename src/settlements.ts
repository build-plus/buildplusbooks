import { z } from 'zod'
import {
	currentBooks, dayIn, getBooksConfig, getJournalEntry,
	postJournalEntry, postJournalEntrySchema,
} from './core'
import { documentWriteError, getBill, getBillPayable, getInvoice } from './documents'
import { daysBetween, docId as id, isoDate as date, LedgerError, positiveAmount, sameJson } from './shared'

/**
 * Post-issue / post-approval document settlements (payments, credits,
 * write-offs, customer credit applications) and AR/AP aging reports.
 * Open balances come purely from posted journal lines on control accounts.
 */

const journalLine = postJournalEntrySchema.shape.lines.element.shape
const accountId = journalLine.accountId
const coding = journalLine.coding.unwrap()
const idempotencyKey = postJournalEntrySchema.shape.idempotencyKey
const invoiceBase = { invoiceId: id, postingDate: date, idempotencyKey }

export const recordInvoicePaymentSchema = z.strictObject({
	...invoiceBase,
	amount: positiveAmount,
	accountId,
	memo: z.string().trim().min(1).max(500).optional(),
})
export const creditInvoiceSchema = z.strictObject({
	...invoiceBase,
	amount: positiveAmount,
	taxAmount: z.string().regex(/^(0|[1-9]\d{0,15})$/).default('0'),
	revenueAccountId: accountId.optional(),
	coding: coding.optional(),
	reason: z.string().trim().min(1).max(500),
})
export const writeOffInvoiceSchema = z.strictObject({
	...invoiceBase,
	amount: positiveAmount.optional(),
	expenseAccountId: accountId.optional()
		.describe('The direct method: an Expense account, such as bad debt, takes the loss on the posting date.'),
	allowanceAccountId: accountId.optional()
		.describe('The allowance method: the Asset account that holds the allowance for credit losses as a credit balance. The write-off lowers the allowance and posts no expense.'),
	coding: coding.optional(),
	reason: z.string().trim().min(1).max(500),
}).refine(({ expenseAccountId, allowanceAccountId }) => Boolean(expenseAccountId) !== Boolean(allowanceAccountId),
	'Give expenseAccountId for the direct method or allowanceAccountId for the allowance method, not both.')

export const applyCustomerCreditSchema = z.strictObject({ ...invoiceBase, amount: positiveAmount })
export const recordBillPaymentSchema = z.strictObject({
	billId: id,
	postingDate: date,
	amount: positiveAmount,
	accountId,
	idempotencyKey,
	memo: z.string().trim().min(1).max(500).optional(),
})
export const agingSchema = z.strictObject({ asOf: date.optional() })

type Line = { accountId: string; amount: string; coding?: Record<string, string>; source?: { type: string; id: string } }
type Invoice = Awaited<ReturnType<typeof getInvoice>>
type JournalEntry = Awaited<ReturnType<typeof getJournalEntry>>

const sameCoding = (a?: Record<string, string>, b?: Record<string, string>) => sameJson(a ?? {}, b ?? {})

/** Checks if an idempotency key already posted for this document with a matching payload. */
async function retriedEntry(
	db: D1Database,
	key: string,
	sourceType: string,
	sourceId: string,
	matches: (entry: JournalEntry) => boolean | Promise<boolean>,
) {
	const entry = await db.prepare(`
		SELECT id, source_type AS sourceType, source_id AS sourceId FROM journal_entries
		WHERE idempotency_key = ? AND posted = 1
	`).bind(key).first<{ id: string; sourceType: string | null; sourceId: string | null }>()
	if (!entry) return null
	if (entry.sourceType !== sourceType || entry.sourceId !== sourceId || !(await matches(await getJournalEntry(db, entry.id)))) {
		throw new LedgerError('This idempotency key already belongs to a different Journal Entry.', 409)
	}
	return entry.id
}

async function requireAccount(db: D1Database, targetId: string, classification: string, use: string) {
	const { accounts } = await getBooksConfig(db)
	if (!accounts.some((a) => a.id === targetId && a.classification === classification)) {
		const article = classification === 'asset' ? 'an Asset' : classification === 'expense' ? 'an Expense' : 'a Revenue'
		throw new LedgerError(`Choose ${article} account for ${use}`)
	}
}

async function customerCreditBalance(db: D1Database, creditAccountId: string, contactId: string) {
	const row = await db.prepare(`
		SELECT CAST(COALESCE(-SUM(line.amount), 0) AS TEXT) AS balance
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND line.account_id = ? AND line.source_type = 'customer_credit' AND line.source_id = ?
	`).bind(creditAccountId, contactId).first<{ balance: string }>()
	return BigInt(row?.balance ?? '0')
}

/** Posts a settlement entry that reduces an Invoice's receivable balance by `applied`. */
async function settleInvoice(
	db: D1Database,
	input: { invoiceId: string; postingDate: string; idempotencyKey: string },
	type: string,
	matchesRetry: (entry: JournalEntry, invoice: Invoice) => boolean | Promise<boolean>,
	build: (invoice: Invoice, balance: bigint) => Promise<{ applied: bigint; lines: Line[]; memo: string }>,
) {
	const invoice = await getInvoice(db, input.invoiceId)
	const retry = await retriedEntry(db, input.idempotencyKey, type, input.invoiceId, (e) => matchesRetry(e, invoice))
	if (retry) return { journalEntryId: retry, invoice }

	if (invoice.status !== 'issued' || !invoice.receivableAccountId || invoice.balanceDue === null) {
		throw new LedgerError('Only an issued Invoice takes a payment, a credit, or a write-off', 409)
	}
	// Payments may arrive before issue (deposits); credits, write-offs, and credit applications cannot.
	if (type !== 'invoice_payment' && input.postingDate < invoice.issueDate) {
		throw new LedgerError(`This Invoice is issued on ${invoice.issueDate}. Use that posting date or a later one`)
	}
	const balance = BigInt(invoice.balanceDue)
	if (balance <= 0n) throw new LedgerError('This Invoice has no balance due', 409)
	const { applied, lines, memo } = await build(invoice, balance)
	let entry
	try {
		entry = await postJournalEntry(db, postJournalEntrySchema.parse({
			postingDate: input.postingDate,
			idempotencyKey: input.idempotencyKey,
			memo,
			source: { type, id: invoice.id },
			contactId: invoice.contactId,
			lines: [
				...lines,
				{ accountId: invoice.receivableAccountId, amount: (-applied).toString(), source: { type: 'invoice', id: invoice.id } },
			],
		}))
	} catch (error) {
		documentWriteError(error)
	}
	return { journalEntryId: entry.id, invoice: await getInvoice(db, invoice.id) }
}

/** Holds the excess of a customer receipt above the Invoice balance due as a customer credit. */
export async function overpaymentLine(db: D1Database, contactId: string, excess: bigint): Promise<Line> {
	const books = await currentBooks(db)
	if (!books?.customerCreditAccountId) {
		throw new LedgerError(
			'The payment is more than the balance due. Choose a customer credit account in the Books settings to keep the difference as a credit',
			409,
		)
	}
	return { accountId: books.customerCreditAccountId, amount: (-excess).toString(), source: { type: 'customer_credit', id: contactId } }
}

export async function recordInvoicePayment(db: D1Database, input: z.infer<typeof recordInvoicePaymentSchema>) {
	await requireAccount(db, input.accountId, 'asset', 'the payment')
	return settleInvoice(
		db, input, 'invoice_payment',
		(entry, invoice) =>
			entry.postingDate === input.postingDate
			&& entry.memo === (input.memo ?? `Payment for Invoice ${invoice.number}`)
			&& entry.lines.some((l) => l.accountId === input.accountId && l.amount === input.amount),
		async (invoice, balance) => {
			if (input.accountId === invoice.receivableAccountId) {
				throw new LedgerError('Choose the account that received the money, not the receivable account')
			}
			const paid = BigInt(input.amount)
			const lines: Line[] = [{ accountId: input.accountId, amount: paid.toString() }]
			if (paid > balance) lines.push(await overpaymentLine(db, invoice.contactId, paid - balance))
			return { applied: paid > balance ? balance : paid, lines, memo: input.memo ?? `Payment for Invoice ${invoice.number}` }
		},
	)
}

export async function creditInvoice(db: D1Database, input: z.infer<typeof creditInvoiceSchema>) {
	return settleInvoice(
		db, input, 'invoice_credit',
		(entry, invoice) => {
			const net = BigInt(input.amount), tax = BigInt(input.taxAmount)
			const revenueAccounts = [...new Set(invoice.lines.map((l) => l.revenueAccountId))]
			const revenueAccountId = input.revenueAccountId ?? (revenueAccounts.length === 1 ? revenueAccounts[0] : undefined)
			if (!revenueAccountId) return false
			const debits = entry.lines.filter((l) => BigInt(l.amount) > 0n)
			const receivable = entry.lines.find((l) => l.accountId === invoice.receivableAccountId && l.source?.type === 'invoice')
			const netIndex = debits.findIndex((l) => l.accountId === revenueAccountId && l.amount === input.amount && sameCoding(l.coding, input.coding))
			const otherDebits = netIndex >= 0 ? debits.filter((_, i) => i !== netIndex) : []
			const hasTax = tax === 0n ? otherDebits.length === 0 : otherDebits.length === 1 && otherDebits[0]!.amount === input.taxAmount
			return entry.postingDate === input.postingDate
				&& entry.memo === `Credit for Invoice ${invoice.number}: ${input.reason}`
				&& receivable?.amount === (-(net + tax)).toString()
				&& netIndex >= 0 && hasTax
		},
		async (invoice, balance) => {
			const net = BigInt(input.amount), tax = BigInt(input.taxAmount)
			if (net + tax > balance) {
				throw new LedgerError('The credit is more than the balance due. Refund a paid amount with a Journal Entry', 409)
			}
			const revenueAccounts = [...new Set(invoice.lines.map((l) => l.revenueAccountId))]
			const revenueAccountId = input.revenueAccountId ?? (revenueAccounts.length === 1 ? revenueAccounts[0] : undefined)
			if (!revenueAccountId || !revenueAccounts.includes(revenueAccountId)) {
				throw new LedgerError('Choose the account of an Invoice Line for the credit: its Revenue account, or its Liability account for revenue that is not earned yet')
			}
			// Cumulative credits must stay within the Invoice's subtotal and tax using the tax account credited at issue.
			const taxAccount = await db.prepare(`
				SELECT COALESCE(
					(SELECT line.account_id FROM journal_lines AS line
					 WHERE line.entry_id = ?1 AND line.source_type = 'invoice' AND line.source_id = ?2
						AND line.account_id IS NOT ?3 AND line.amount < 0 LIMIT 1),
					(SELECT tax_payable_account_id FROM books WHERE id = 1)
				) AS id
			`).bind(invoice.journalEntryId, invoice.id, invoice.receivableAccountId).first<{ id: string | null }>()
			const taxAccountId = taxAccount?.id ?? null
			const earlier = await db.prepare(`
				SELECT CAST(COALESCE(SUM(CASE WHEN line.account_id IS ?1 THEN line.amount ELSE 0 END), 0) AS TEXT) AS tax,
					CAST(COALESCE(SUM(CASE WHEN line.account_id IS ?1 THEN 0 ELSE line.amount END), 0) AS TEXT) AS net
				FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
				WHERE entry.posted = 1 AND line.source_type = 'invoice_credit' AND line.source_id = ?2
			`).bind(taxAccountId, invoice.id).first<{ tax: string; net: string }>()
			if (net + BigInt(earlier?.net ?? '0') > BigInt(invoice.subtotal)) {
				throw new LedgerError('The credits are more than the subtotal of the Invoice. Put the tax part in taxAmount', 409)
			}
			const lines: Line[] = [{ accountId: revenueAccountId, amount: net.toString(), coding: input.coding }]
			if (tax > 0n) {
				if (!taxAccountId || tax + BigInt(earlier?.tax ?? '0') > BigInt(invoice.taxTotal)) {
					throw new LedgerError('The tax of the credit is more than the tax of the Invoice', 409)
				}
				lines.push({ accountId: taxAccountId, amount: tax.toString() })
			}
			return { applied: net + tax, lines, memo: `Credit for Invoice ${invoice.number}: ${input.reason}` }
		},
	)
}

export async function writeOffInvoice(db: D1Database, input: z.infer<typeof writeOffInvoiceSchema>) {
	const debitAccountId = input.allowanceAccountId ?? input.expenseAccountId
	if (!debitAccountId) throw new LedgerError('Give expenseAccountId or allowanceAccountId for the write-off')
	await requireAccount(db, debitAccountId, input.allowanceAccountId ? 'asset' : 'expense',
		input.allowanceAccountId ? 'the allowance for credit losses' : 'the write-off')
	return settleInvoice(
		db, input, 'invoice_write_off',
		(entry, invoice) =>
			entry.postingDate === input.postingDate
			&& entry.memo === `Write-off of Invoice ${invoice.number}: ${input.reason}`
			&& entry.lines.some((l) =>
				l.accountId === debitAccountId && BigInt(l.amount) > 0n
				&& (input.amount === undefined || l.amount === input.amount) && sameCoding(l.coding, input.coding)),
		async (invoice, balance) => {
			if (debitAccountId === invoice.receivableAccountId) {
				throw new LedgerError('Choose the allowance account, not the receivable account. The allowance is a separate Asset account with a credit balance')
			}
			const written = input.amount ? BigInt(input.amount) : balance
			if (written > balance) throw new LedgerError('The write-off is more than the balance due', 409)
			return {
				applied: written,
				lines: [{ accountId: debitAccountId, amount: written.toString(), coding: input.coding }],
				memo: `Write-off of Invoice ${invoice.number}: ${input.reason}`,
			}
		},
	)
}

export async function applyCustomerCredit(db: D1Database, input: z.infer<typeof applyCustomerCreditSchema>) {
	return settleInvoice(
		db, input, 'customer_credit_application',
		(entry, invoice) =>
			entry.postingDate === input.postingDate
			&& entry.memo === `Customer credit for Invoice ${invoice.number}`
			&& entry.lines.some((l) => l.source?.type === 'customer_credit' && l.amount === input.amount),
		async (invoice, balance) => {
			const books = await currentBooks(db)
			const used = BigInt(input.amount)
			if (!books?.customerCreditAccountId) throw new LedgerError('The Books have no customer credit account', 409)
			const available = await customerCreditBalance(db, books.customerCreditAccountId, invoice.contactId)
			if (used > available) {
				throw new LedgerError(`The customer has a credit of ${available} in minor units. The amount is more than that`, 409)
			}
			if (used > balance) throw new LedgerError('The amount is more than the balance due', 409)
			return {
				applied: used,
				lines: [{ accountId: books.customerCreditAccountId, amount: used.toString(), source: { type: 'customer_credit', id: invoice.contactId } }],
				memo: `Customer credit for Invoice ${invoice.number}`,
			}
		},
	)
}

export async function recordBillPayment(db: D1Database, input: z.infer<typeof recordBillPaymentSchema>) {
	const existingBill = await getBill(db, input.billId)
	const retry = await retriedEntry(db, input.idempotencyKey, 'bill_payment', input.billId, (entry) =>
		entry.postingDate === input.postingDate
		&& entry.memo === (input.memo ?? `Payment of Bill ${existingBill.number}`)
		&& entry.lines.some((l) => l.accountId === input.accountId && l.amount === `-${input.amount}`))
	if (retry) return { journalEntryId: retry, bill: existingBill }

	await requireAccount(db, input.accountId, 'asset', 'the payment')
	const { bill, accountId: payableAccountId, contactId, balanceDue } = await getBillPayable(db, input.billId)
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
				{ accountId: payableAccountId, amount: input.amount, source: { type: 'bill', id: bill.id } },
				{ accountId: input.accountId, amount: `-${input.amount}` },
			],
		}))
	} catch (error) {
		documentWriteError(error)
	}
	return { journalEntryId: entry.id, bill: await getBill(db, bill.id) }
}

// --- Aging (receivables & payables) ------------------------------------------

const agingBuckets = ['current', 'days1To30', 'days31To60', 'days61To90', 'over90'] as const

type OpenDocRow = { id: string; number: string; contactId: string; contactName: string; date: string; dueDate: string | null; balance: string }

function ageDocuments(documents: OpenDocRow[], asOf: string) {
	const totals = { current: 0n, days1To30: 0n, days31To60: 0n, days61To90: 0n, over90: 0n }
	let total = 0n
	const rows = documents.map(({ balance: raw, ...doc }) => {
		const balance = BigInt(raw)
		const daysPastDue = daysBetween(doc.dueDate ?? doc.date, asOf)
		const bucket = agingBuckets[daysPastDue <= 0 ? 0 : Math.min(4, Math.ceil(daysPastDue / 30))]!
		totals[bucket] += balance
		total += balance
		return { ...doc, daysPastDue: Math.max(0, daysPastDue), bucket, balance: balance.toString() }
	})
	return {
		rows,
		totals: {
			...Object.fromEntries(agingBuckets.map((b) => [b, totals[b].toString()])),
			total: total.toString(),
		} as Record<(typeof agingBuckets)[number] | 'total', string>,
		total,
	}
}

async function computeAging(
	db: D1Database,
	spec: {
		table: 'invoices' | 'bills'
		alias: 'i' | 'b'
		sourceType: 'invoice' | 'bill'
		dateCol: 'issue_date' | 'bill_date'
		accountCol: 'receivable_account_id' | 'payable_account_id'
		contactNameSql: string
		sumExpr: 'SUM(line.amount)' | '-SUM(line.amount)'
		includeCredits?: boolean
	},
	input: z.infer<typeof agingSchema>,
) {
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before running reports.', 409)
	const asOf = input.asOf ?? dayIn(books.timeZone)
	const through = `FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND entry.posting_date <= ?1`
	const { alias: a } = spec
	const statements = [
		db.prepare(`
			SELECT * FROM (
				SELECT ${a}.id, ${a}.number, ${a}.contact_id AS contactId, ${spec.contactNameSql} AS contactName,
					${a}.${spec.dateCol} AS date, ${a}.due_date AS dueDate,
					(SELECT CAST(COALESCE(${spec.sumExpr}, 0) AS TEXT) ${through}
						AND line.source_type = '${spec.sourceType}' AND line.source_id = ${a}.id
						AND line.account_id = ${a}.${spec.accountCol}) AS balance
				FROM ${spec.table} ${a} JOIN contacts c ON c.id = ${a}.contact_id
				WHERE ${a}.status != 'draft'
			) WHERE balance != '0' ORDER BY COALESCE(dueDate, date), number
		`).bind(asOf),
		...(spec.includeCredits ? [db.prepare(`
			SELECT c.id AS contactId, c.name AS contactName, CAST(-SUM(line.amount) AS TEXT) AS amount
			FROM contacts c JOIN journal_lines AS line ON line.source_id = c.id
			JOIN journal_entries AS entry ON entry.id = line.entry_id
			WHERE entry.posted = 1 AND entry.posting_date <= ?1
				AND line.source_type = 'customer_credit' AND line.account_id = ?2
			GROUP BY c.id HAVING SUM(line.amount) != 0 ORDER BY c.name COLLATE NOCASE, c.id
		`).bind(asOf, books.customerCreditAccountId)] : []),
		db.prepare(`
			SELECT CAST(COALESCE(${spec.sumExpr}, 0) AS TEXT) AS balance ${through}
				AND line.account_id IN (
					SELECT ${spec.accountCol} FROM books WHERE ${spec.accountCol} IS NOT NULL
					UNION SELECT ${spec.accountCol} FROM ${spec.table} WHERE ${spec.accountCol} IS NOT NULL
				)
		`).bind(asOf),
	]
	const batch = await db.batch(statements)
	const allOpen = batch[0]!.results as OpenDocRow[]
	const credits = spec.includeCredits ? batch[1]!.results as { contactId: string; contactName: string; amount: string }[] : []
	const controlBalance = BigInt((batch.at(-1)!.results[0] as { balance: string }).balance)

	const dated = allOpen.filter((r) => r.date <= asOf)
	const preDated = allOpen.filter((r) => r.date > asOf)
	const { rows, totals, total } = ageDocuments(dated, asOf)
	const prepaymentsTotal = preDated.reduce((sum, r) => sum - BigInt(r.balance), 0n)
	return {
		currency: books.currency,
		asOf,
		rows,
		totals,
		preDated,
		prepaymentsTotal: prepaymentsTotal.toString(),
		credits,
		controlBalance: controlBalance.toString(),
		unlinkedBalance: (controlBalance - total + prepaymentsTotal).toString(),
	}
}

export async function getReceivablesAging(db: D1Database, input: z.infer<typeof agingSchema> = {}) {
	const r = await computeAging(db, {
		table: 'invoices', alias: 'i', sourceType: 'invoice', dateCol: 'issue_date', accountCol: 'receivable_account_id',
		contactNameSql: "COALESCE(json_extract(i.billing_contact, '$.name'), c.name)", sumExpr: 'SUM(line.amount)', includeCredits: true,
	}, input)
	return {
		currency: r.currency, asOf: r.asOf, invoices: r.rows, totals: r.totals,
		prepayments: r.preDated.map((d) => ({ id: d.id, number: d.number, contactId: d.contactId, contactName: d.contactName, issueDate: d.date, amount: (-BigInt(d.balance)).toString() })),
		prepaymentsTotal: r.prepaymentsTotal, customerCredits: r.credits,
		receivableBalance: r.controlBalance, unlinkedBalance: r.unlinkedBalance,
	}
}

export async function getPayablesAging(db: D1Database, input: z.infer<typeof agingSchema> = {}) {
	const r = await computeAging(db, {
		table: 'bills', alias: 'b', sourceType: 'bill', dateCol: 'bill_date', accountCol: 'payable_account_id',
		contactNameSql: 'c.name', sumExpr: '-SUM(line.amount)',
	}, input)
	return {
		currency: r.currency, asOf: r.asOf, bills: r.rows, totals: r.totals,
		prepayments: r.preDated.map((d) => ({ id: d.id, number: d.number, contactId: d.contactId, contactName: d.contactName, billDate: d.date, amount: (-BigInt(d.balance)).toString() })),
		prepaymentsTotal: r.prepaymentsTotal,
		payableBalance: r.controlBalance, unlinkedBalance: r.unlinkedBalance,
	}
}
