import { z } from 'zod'
import { ageDocuments } from './aging'
import {
	currentBooks,
	dayIn,
	getBooksConfig,
	getJournalEntry,
	LedgerError,
	postJournalEntry,
	postJournalEntrySchema,
} from './core'
import { orderedJson } from './changes'
import { documentWriteError, getInvoice, id } from './documents'

/**
 * What happens to an issued Invoice after its issue: a payment, a credit, a
 * write-off, and the use of a customer credit. Each one posts a Journal Entry
 * with a credit to the receivable account that names the Invoice. The balance
 * due is the sum of those lines, so no payment state is stored.
 */

const date = z.iso.date()
const amount = z.string().regex(/^[1-9]\d{0,15}$/, 'Use a positive integer amount in minor units')
const journalLine = postJournalEntrySchema.shape.lines.element.shape
const accountId = journalLine.accountId
const coding = journalLine.coding.unwrap()
const idempotencyKey = postJournalEntrySchema.shape.idempotencyKey
const base = { invoiceId: id, postingDate: date, idempotencyKey }

export const recordInvoicePaymentSchema = z.strictObject({
	...base,
	amount,
	accountId,
	memo: z.string().trim().min(1).max(500).optional(),
})
export const creditInvoiceSchema = z.strictObject({
	...base,
	amount,
	taxAmount: z.string().regex(/^(0|[1-9]\d{0,15})$/).default('0'),
	revenueAccountId: accountId.optional(),
	coding: coding.optional(),
	reason: z.string().trim().min(1).max(500),
})
export const writeOffInvoiceSchema = z.strictObject({
	...base,
	amount: amount.optional(),
	expenseAccountId: accountId.optional()
		.describe('The direct method: an Expense account, such as bad debt, takes the loss on the posting date.'),
	allowanceAccountId: accountId.optional()
		.describe('The allowance method: the Asset account that holds the allowance for credit losses as a credit balance. The write-off lowers the allowance and posts no expense.'),
	coding: coding.optional(),
	reason: z.string().trim().min(1).max(500),
}).refine(({ expenseAccountId, allowanceAccountId }) => Boolean(expenseAccountId) !== Boolean(allowanceAccountId),
	'Give expenseAccountId for the direct method or allowanceAccountId for the allowance method, not both.')
export const applyCustomerCreditSchema = z.strictObject({ ...base, amount })
export const agingSchema = z.strictObject({ asOf: date.optional() })

type Line = { accountId: string; amount: string; coding?: Record<string, string>; source?: { type: string; id: string } }
type Invoice = Awaited<ReturnType<typeof getInvoice>>

/** The unapplied credit of a customer: the credit balance of the lines that name the Contact. */
async function customerCreditBalance(db: D1Database, creditAccountId: string, contactId: string) {
	const row = await db.prepare(`
		SELECT CAST(COALESCE(-SUM(line.amount), 0) AS TEXT) AS balance
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND line.account_id = ? AND line.source_type = 'customer_credit' AND line.source_id = ?
	`).bind(creditAccountId, contactId).first<{ balance: string }>()
	return BigInt(row?.balance ?? '0')
}

type JournalEntry = Awaited<ReturnType<typeof getJournalEntry>>
const sameCoding = (a?: Record<string, string>, b?: Record<string, string>) =>
	JSON.stringify(orderedJson(a ?? {})) === JSON.stringify(orderedJson(b ?? {}))

/**
 * Posts one entry that lowers the balance due of an Invoice by `applied`.
 * `lines` are the other lines of the entry. A retry with the same key and
 * matching payload posts nothing and returns the Invoice.
 */
async function settle(
	db: D1Database,
	input: { invoiceId: string; postingDate: string; idempotencyKey: string },
	type: string,
	matchesRetry: (entry: JournalEntry, invoice: Invoice) => boolean | Promise<boolean>,
	build: (invoice: Invoice, balance: bigint) => Promise<{ applied: bigint; lines: Line[]; memo: string }>,
) {
	const invoice = await getInvoice(db, input.invoiceId)
	const retry = await retriedEntry(db, input.idempotencyKey, type, input.invoiceId, (entry) => matchesRetry(entry, invoice))
	if (retry) return { journalEntryId: retry, invoice }

	if (invoice.status !== 'issued' || !invoice.receivableAccountId || invoice.balanceDue === null) {
		throw new LedgerError('Only an issued Invoice takes a payment, a credit, or a write-off', 409)
	}
	// Money can arrive before its Invoice, as a deposit does. A credit, a write-off, and the use of a customer
	// credit change an Invoice that exists, so they are dated on or after its issue date.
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
				{
					accountId: invoice.receivableAccountId,
					amount: (-applied).toString(),
					source: { type: 'invoice', id: invoice.id },
				},
			],
		}))
	} catch (error) {
		documentWriteError(error)
	}
	return { journalEntryId: entry.id, invoice: await getInvoice(db, invoice.id) }
}

/**
 * The entry that an earlier request posted with this key for this document.
 * A key of another entry or a retry with different details is a conflict.
 */
export async function retriedEntry(
	db: D1Database,
	idempotencyKey: string,
	sourceType: string,
	sourceId: string,
	matches: (entry: JournalEntry) => boolean | Promise<boolean>,
) {
	const entry = await db.prepare(`
		SELECT id, source_type AS sourceType, source_id AS sourceId FROM journal_entries
		WHERE idempotency_key = ? AND posted = 1
	`).bind(idempotencyKey).first<{ id: string; sourceType: string | null; sourceId: string | null }>()
	if (!entry) return null
	if (entry.sourceType !== sourceType || entry.sourceId !== sourceId) {
		throw new LedgerError('This idempotency key already belongs to a different Journal Entry.', 409)
	}
	const posted = await getJournalEntry(db, entry.id)
	if (!await matches(posted)) {
		throw new LedgerError('This idempotency key already belongs to a different Journal Entry.', 409)
	}
	return entry.id
}

async function requireAccount(db: D1Database, accountId: string, classification: string, use: string) {
	const { accounts } = await getBooksConfig(db)
	if (!accounts.some((account) => account.id === accountId && account.classification === classification)) {
		throw new LedgerError(`Choose ${classification === 'asset' ? 'an Asset' : classification === 'expense' ? 'an Expense' : 'a Revenue'} account for ${use}`)
	}
}

/**
 * Records money received for an Invoice in an Asset account. A payment below
 * the balance due leaves the Invoice partly paid. The part of a payment above
 * the balance due becomes a credit of the customer in the customer credit
 * account of the Books.
 */
export async function recordInvoicePayment(db: D1Database, input: z.infer<typeof recordInvoicePaymentSchema>) {
	await requireAccount(db, input.accountId, 'asset', 'the payment')
	return settle(
		db,
		input,
		'invoice_payment',
		(entry, invoice) =>
			entry.postingDate === input.postingDate
			&& entry.memo === (input.memo ?? `Payment for Invoice ${invoice.number}`)
			&& entry.lines.some((line) => line.accountId === input.accountId && line.amount === input.amount),
		async (invoice, balance) => {
			if (input.accountId === invoice.receivableAccountId) {
				throw new LedgerError('Choose the account that received the money, not the receivable account')
			}
			const paid = BigInt(input.amount)
			const lines: Line[] = [{ accountId: input.accountId, amount: paid.toString() }]
			if (paid > balance) lines.push(await overpaymentLine(db, invoice.contactId, paid - balance))
			return {
				applied: paid > balance ? balance : paid,
				lines,
				memo: input.memo ?? `Payment for Invoice ${invoice.number}`,
			}
		},
	)
}

/** The line that holds the part of a receipt above the balance due as a credit of the customer. */
export async function overpaymentLine(db: D1Database, contactId: string, excess: bigint): Promise<Line> {
	const books = await currentBooks(db)
	if (!books?.customerCreditAccountId) {
		throw new LedgerError(
			'The payment is more than the balance due. Choose a customer credit account in the Books settings to keep the difference as a credit',
			409,
		)
	}
	return {
		accountId: books.customerCreditAccountId,
		amount: (-excess).toString(),
		source: { type: 'customer_credit', id: contactId },
	}
}

/**
 * Credits part or all of the balance due of an Invoice: a debit to Revenue
 * and to Tax Payable, and a credit to the receivable. Use it for a discount,
 * a return, or a correction of the price.
 */
export async function creditInvoice(db: D1Database, input: z.infer<typeof creditInvoiceSchema>) {
	return settle(
		db,
		input,
		'invoice_credit',
		(entry, invoice) => {
			const net = BigInt(input.amount)
			const tax = BigInt(input.taxAmount)
			const revenueAccounts = [...new Set(invoice.lines.map((line) => line.revenueAccountId))]
			const revenueAccountId = input.revenueAccountId ?? (revenueAccounts.length === 1 ? revenueAccounts[0] : undefined)
			if (!revenueAccountId) return false
			const debits = entry.lines.filter((line) => BigInt(line.amount) > 0n)
			const receivable = entry.lines.find((line) => line.accountId === invoice.receivableAccountId && line.source?.type === 'invoice')
			const netIndex = debits.findIndex((line) => line.accountId === revenueAccountId && line.amount === input.amount && sameCoding(line.coding, input.coding))
			const otherDebits = netIndex >= 0 ? debits.filter((_, index) => index !== netIndex) : []
			const hasTax = tax === 0n
				? otherDebits.length === 0
				: otherDebits.length === 1 && otherDebits[0]!.amount === input.taxAmount
			return entry.postingDate === input.postingDate
				&& entry.memo === `Credit for Invoice ${invoice.number}: ${input.reason}`
				&& receivable?.amount === (-(net + tax)).toString()
				&& netIndex >= 0
				&& hasTax
		},
		async (invoice, balance) => {
			const net = BigInt(input.amount)
			const tax = BigInt(input.taxAmount)
			if (net + tax > balance) {
				throw new LedgerError('The credit is more than the balance due. Refund a paid amount with a Journal Entry', 409)
			}
			const revenueAccounts = [...new Set(invoice.lines.map((line) => line.revenueAccountId))]
			const revenueAccountId = input.revenueAccountId ?? (revenueAccounts.length === 1 ? revenueAccounts[0] : undefined)
			if (!revenueAccountId || !revenueAccounts.includes(revenueAccountId)) {
				throw new LedgerError('Choose the account of an Invoice Line for the credit: its Revenue account, or its Liability account for revenue that is not earned yet')
			}
			// The credits of an Invoice together stay within its subtotal and its tax, using the tax account credited at issue.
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

/**
 * Writes off part or all of the balance due of an Invoice. The direct method
 * debits an Expense account, such as bad debt. The allowance method debits
 * the allowance for credit losses, an Asset account with a credit balance,
 * so the loss stays in the period of its estimate. See
 * docs/decisions/credit-loss-allowance.md.
 */
export async function writeOffInvoice(db: D1Database, input: z.infer<typeof writeOffInvoiceSchema>) {
	const debitAccountId = input.allowanceAccountId ?? input.expenseAccountId
	if (!debitAccountId) throw new LedgerError('Give expenseAccountId or allowanceAccountId for the write-off')
	if (input.allowanceAccountId) await requireAccount(db, input.allowanceAccountId, 'asset', 'the allowance for credit losses')
	else await requireAccount(db, debitAccountId, 'expense', 'the write-off')
	return settle(
		db,
		input,
		'invoice_write_off',
		(entry, invoice) =>
			entry.postingDate === input.postingDate
			&& entry.memo === `Write-off of Invoice ${invoice.number}: ${input.reason}`
			&& entry.lines.some((line) =>
				line.accountId === debitAccountId
				&& BigInt(line.amount) > 0n
				&& (input.amount === undefined || line.amount === input.amount)
				&& sameCoding(line.coding, input.coding)),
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

/** Uses the credit of a customer from an earlier overpayment to lower the balance due of an Invoice. */
export async function applyCustomerCredit(db: D1Database, input: z.infer<typeof applyCustomerCreditSchema>) {
	return settle(
		db,
		input,
		'customer_credit_application',
		(entry, invoice) =>
			entry.postingDate === input.postingDate
			&& entry.memo === `Customer credit for Invoice ${invoice.number}`
			&& entry.lines.some((line) => line.source?.type === 'customer_credit' && line.amount === input.amount),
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
				lines: [{
					accountId: books.customerCreditAccountId,
					amount: used.toString(),
					source: { type: 'customer_credit', id: invoice.contactId },
				}],
				memo: `Customer credit for Invoice ${invoice.number}`,
			}
		},
	)
}

type OpenInvoiceRow = {
	id: string; number: string; contactId: string; contactName: string
	date: string; dueDate: string | null; balance: string
}

/**
 * The open Invoices at the end of `asOf` by days past due, any payments posted
 * on or before `asOf` for Invoices issued after `asOf` (`prepayments`), and the
 * unapplied credit of each customer. `unlinkedBalance` is the part of the
 * receivable accounts that no Invoice explains. It is zero when each receivable
 * line names an Invoice.
 */
export async function getReceivablesAging(db: D1Database, input: z.infer<typeof agingSchema> = {}) {
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before running reports.', 409)
	const asOf = input.asOf ?? dayIn(books.timeZone)
	const through = `FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND entry.posting_date <= ?1`
	const [open, credits, control] = await db.batch<OpenInvoiceRow | { contactId: string; contactName: string; amount: string } | { balance: string }>([
		db.prepare(`
			SELECT * FROM (
				SELECT i.id, i.number, i.contact_id AS contactId,
					COALESCE(json_extract(i.billing_contact, '$.name'), c.name) AS contactName,
					i.issue_date AS date, i.due_date AS dueDate,
					(SELECT CAST(COALESCE(SUM(line.amount), 0) AS TEXT) ${through}
						AND line.source_type = 'invoice' AND line.source_id = i.id
						AND line.account_id = i.receivable_account_id) AS balance
				FROM invoices i JOIN contacts c ON c.id = i.contact_id
				WHERE i.status != 'draft'
			) WHERE balance != '0' ORDER BY COALESCE(dueDate, date), number
		`).bind(asOf),
		db.prepare(`
			SELECT c.id AS contactId, c.name AS contactName, CAST(-SUM(line.amount) AS TEXT) AS amount
			FROM contacts c JOIN journal_lines AS line ON line.source_id = c.id
			JOIN journal_entries AS entry ON entry.id = line.entry_id
			WHERE entry.posted = 1 AND entry.posting_date <= ?1
				AND line.source_type = 'customer_credit' AND line.account_id = ?2
			GROUP BY c.id HAVING SUM(line.amount) != 0 ORDER BY c.name COLLATE NOCASE, c.id
		`).bind(asOf, books.customerCreditAccountId),
		db.prepare(`
			SELECT CAST(COALESCE(SUM(line.amount), 0) AS TEXT) AS balance ${through}
				AND line.account_id IN (
					SELECT receivable_account_id FROM books WHERE receivable_account_id IS NOT NULL
					UNION SELECT receivable_account_id FROM invoices WHERE receivable_account_id IS NOT NULL
				)
		`).bind(asOf),
	])
	const allOpen = open.results as OpenInvoiceRow[]
	const issued = allOpen.filter((row) => row.date <= asOf)
	const preIssue = allOpen.filter((row) => row.date > asOf)
	const { rows, totals, total } = ageDocuments(
		issued.map((row) => ({ ...row, balance: BigInt(row.balance) })), asOf,
	)
	const prepayments = preIssue.map((row) => ({
		id: row.id,
		number: row.number,
		contactId: row.contactId,
		contactName: row.contactName,
		issueDate: row.date,
		amount: (-BigInt(row.balance)).toString(),
	}))
	const prepaymentsTotal = preIssue.reduce((sum, row) => sum - BigInt(row.balance), 0n)
	const receivableBalance = BigInt((control.results[0] as { balance: string }).balance)
	return {
		currency: books.currency,
		asOf,
		invoices: rows,
		totals,
		prepayments,
		prepaymentsTotal: prepaymentsTotal.toString(),
		customerCredits: credits.results,
		receivableBalance: receivableBalance.toString(),
		unlinkedBalance: (receivableBalance - total + prepaymentsTotal).toString(),
	}
}
