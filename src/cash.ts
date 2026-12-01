/**
 * The cash basis of the reports, worked out from the accrual Journal.
 *
 * The Journal stays accrual. A cash-basis report reads the same lines and
 * adds adjustments. Where SlowBooks Pro and QuickBooks agree, the rules
 * follow them. The rules and the choices are in
 * docs/decisions/cash-basis-reports.md.
 *
 * - The issue of an Invoice and the approval of a Bill count for nothing.
 *   Their other lines (revenue, tax, cost, assets) are the lines of the
 *   document.
 * - Any entry with a control line of the document that is not a credit or a
 *   write-off is a payment: a payment, a bank CSV row, a use of customer
 *   credit, or a manual entry. The cash basis counts each line of the
 *   document in proportion to the amount paid over the document total, on
 *   the date of the payment. The other lines of the entry count as posted.
 * - A credit and a write-off count for nothing, and they leave the total
 *   that payments are measured against. The part that they take off the
 *   balance due never counts.
 * - A payment beyond the document total, and every customer credit line,
 *   counts as Unapplied Cash Payment Income (or Unapplied Cash Bill Payment
 *   Expense for a Bill). Applying a customer credit moves it to the lines of
 *   the Invoice on the date of the application.
 * - A reversal of an issue, a credit, or a write-off undoes it. A reversal of
 *   a payment is a payment of the opposite amount, which takes back what the
 *   payment counted.
 * - The lines that count take the Contact of the document, as its issue does.
 *
 * The cash view of an entry depends only on that entry and the entries
 * posted before it, so a later entry never changes an earlier date.
 */

export type Basis = 'accrual' | 'cash'

/** The accounts that only the cash basis reports, as QuickBooks names them. */
export const unappliedAccounts = {
	invoice: {
		accountId: 'cash-basis:unapplied-payment-income',
		accountName: 'Unapplied Cash Payment Income',
		normalBalance: 'credit',
		classification: 'revenue',
		section: 'operating',
	},
	bill: {
		accountId: 'cash-basis:unapplied-bill-payment-expense',
		accountName: 'Unapplied Cash Bill Payment Expense',
		normalBalance: 'debit',
		classification: 'expense',
		section: 'operating',
	},
} as const

/**
 * A line of a posted entry that has the control line of an Invoice or a
 * Bill, or a customer credit line, in posting order.
 */
export type DocumentEntryLine = {
	entryId: string
	postingDate: string
	entrySourceType: string | null
	entrySourceId: string | null
	reversesEntryId: string | null
	contactId: string | null
	lineId: string
	accountId: string
	amount: string
	/** `invoice` or `bill` when the line is the receivable or payable line of that document. */
	documentType: string | null
	documentId: string | null
	/** The Contact of the document of the line. */
	documentContactId: string | null
	/** 1 when the entry is the issue or approval entry of the document of the line. */
	isIssue: number | null
	/** 1 when the line is a customer credit: a line of a Liability account that names a Contact as a customer credit. */
	isCustomerCredit: number | null
	/** A JSON array: the value of each dimension that the report reads, at its coding time. */
	coding: string
}

/** A line that a cash-basis report adds to the posted lines. A negative of a posted line takes it out. */
export type CashLine = {
	postingDate: string
	accountId: string
	amount: bigint
	contactId: string | null
	coding: (string | null)[]
}

type Amounts = Map<string, bigint>

type DocumentState = {
	/** The lines of the issue or approval entry, by the ID of the Journal Line. */
	issued: Amounts
	/** The sum of the control lines of the payments, in the sign of the control line of a payment. */
	paid: bigint
	/** The lines that counted on the cash basis. */
	counted: Amounts
}

type DocumentChange = { issued: Amounts; paid: bigint; counted: Amounts; unapplied: bigint }

type EntryEffect = {
	/** True when the cash view takes out every line of the entry. Otherwise it takes out its control lines. */
	removeAll: boolean
	/** Documents whose control lines stay in the cash view, because the document has no lines to count. */
	kept: Set<string>
	documents: Map<string, DocumentChange>
}

function add(amounts: Amounts, id: string, amount: bigint) {
	const sum = (amounts.get(id) ?? 0n) + amount
	if (sum === 0n) amounts.delete(id)
	else amounts.set(id, sum)
}

const total = (amounts: Amounts) => [...amounts.values()].reduce((sum, amount) => sum + amount, 0n)

/**
 * Splits `amount` over `base` in proportion to each part, in whole minor
 * units that add up to `amount` exactly. Each part takes the whole units of
 * its exact share. The units left over go one each to the parts with the
 * largest remainders, and to the earlier line on a tie. When `amount` is
 * the whole of `base`, each part is its own amount.
 */
export function share(base: Amounts, amount: bigint): Amounts {
	// Credits split as their opposites do, so a unit left over goes to the same line on both sides.
	if (amount < 0n) {
		const opposite = (amounts: Amounts) => new Map([...amounts].map(([id, value]) => [id, -value]))
		return opposite(share(opposite(base), -amount))
	}
	const parts = [...base].filter(([, value]) => value !== 0n)
	const sum = parts.reduce((result, [, value]) => result + value, 0n)
	if (sum === 0n) throw new Error('A share needs a base with a nonzero total.')
	if (sum === amount) return new Map(parts)
	const sign = sum < 0n ? -1n : 1n
	const divisor = sum * sign
	const shares = parts.map(([id, value], index) => {
		const numerator = value * amount * sign
		let whole = numerator / divisor
		let remainder = numerator - whole * divisor
		if (remainder < 0n) {
			whole -= 1n
			remainder += divisor
		}
		return { id, whole, remainder, index }
	})
	let left = amount - shares.reduce((result, part) => result + part.whole, 0n)
	const order = [...shares].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)
	for (let index = 0; left > 0n; index++, left--) order[index].whole += 1n
	return new Map(shares.filter(({ whole }) => whole !== 0n).map(({ id, whole }) => [id, whole]))
}

const emptyChange = (): DocumentChange => ({ issued: new Map(), paid: 0n, counted: new Map(), unapplied: 0n })

function negate(effect: EntryEffect): EntryEffect {
	const opposite = (amounts: Amounts) => new Map([...amounts].map(([id, amount]) => [id, -amount]))
	return {
		removeAll: effect.removeAll,
		kept: effect.kept,
		documents: new Map([...effect.documents].map(([key, change]) => [key, {
			issued: opposite(change.issued),
			paid: -change.paid,
			counted: opposite(change.counted),
			unapplied: -change.unapplied,
		}])),
	}
}

/** `value` within zero and `limit`, which can be negative. */
const clamp = (value: bigint, limit: bigint) => {
	const [low, high] = limit < 0n ? [limit, 0n] : [0n, limit]
	return value < low ? low : value > high ? high : value
}

/**
 * The lines that turn the posted lines into the cash view, for every entry
 * in `rows`. `rows` holds each line of each entry that has the control line
 * of a document or a customer credit line, in posting order and line order.
 */
export function cashAdjustments(rows: DocumentEntryLine[]): CashLine[] {
	const result: CashLine[] = []
	const lines = new Map<string, { accountId: string; coding: (string | null)[] }>()
	const entries: DocumentEntryLine[][] = []
	const contacts = new Map<string, string | null>()
	for (const row of rows) {
		lines.set(row.lineId, { accountId: row.accountId, coding: JSON.parse(row.coding) })
		if (row.documentType && row.documentId) contacts.set(row.documentType + ':' + row.documentId, row.documentContactId)
		const last = entries.at(-1)
		if (last && last[0].entryId === row.entryId) last.push(row)
		else entries.push([row])
	}
	const states = new Map<string, DocumentState>()
	const stateOf = (key: string) => {
		if (!states.has(key)) states.set(key, { issued: new Map(), paid: 0n, counted: new Map() })
		return states.get(key)!
	}
	const effects = new Map<string, EntryEffect>()
	const documentOf = (line: DocumentEntryLine) => line.documentType && line.documentId ? line.documentType + ':' + line.documentId : null
	const unappliedOf = (key: string) => unappliedAccounts[key.startsWith('bill:') ? 'bill' : 'invoice'].accountId

	for (const entry of entries) {
		const head = entry[0]
		const push = (accountId: string, amount: bigint, coding: (string | null)[], contactId = head.contactId) =>
			result.push({ postingDate: head.postingDate, accountId, amount, contactId, coding })
		const apply = (key: string, change: DocumentChange) => {
			const state = stateOf(key)
			const contactId = contacts.get(key) ?? null
			for (const [id, amount] of change.issued) add(state.issued, id, amount)
			for (const [id, amount] of change.counted) {
				add(state.counted, id, amount)
				push(lines.get(id)!.accountId, amount, lines.get(id)!.coding, contactId)
			}
			state.paid += change.paid
			if (change.unapplied) push(unappliedOf(key), change.unapplied, [], contactId)
		}
		/** Takes out the lines that the effect replaces. A customer credit line that stays moves to Unapplied Cash Payment Income. */
		const replace = (effect: EntryEffect) => {
			for (const line of entry) {
				const key = documentOf(line)
				const removed = effect.removeAll || (key !== null && !effect.kept.has(key))
				if (!removed && !line.isCustomerCredit) continue
				const { coding } = lines.get(line.lineId)!
				push(line.accountId, -BigInt(line.amount), coding)
				if (!removed) push(unappliedAccounts.invoice.accountId, BigInt(line.amount), coding)
			}
			for (const [key, change] of effect.documents) apply(key, change)
			effects.set(head.entryId, effect)
		}

		// A reversal of a payment goes on as a payment, so the lines that count stay the share of the payments so far.
		const original = head.reversesEntryId ? effects.get(head.reversesEntryId) : undefined
		if (original?.removeAll) {
			replace(negate(original))
			continue
		}

		const documents = [...new Set(entry.map(documentOf).filter((key): key is string => key !== null))]
		const issue = entry.find((line) => line.isIssue)
		const only = documents.length === 1 ? entry.find((line) => documentOf(line) === documents[0])! : null
		const ownEntry = (...types: string[]) => only !== null && types.includes(head.entrySourceType ?? '')
			&& only.documentType === 'invoice' && head.entrySourceId === only.documentId
		const effect: EntryEffect = { removeAll: false, kept: new Set(), documents: new Map() }

		if (issue) {
			// The document: its lines count as it is paid.
			const change = emptyChange()
			for (const line of entry) if (documentOf(line) === null) add(change.issued, line.lineId, BigInt(line.amount))
			effect.removeAll = true
			effect.documents.set(documentOf(issue)!, change)
		} else if (ownEntry('invoice_credit', 'invoice_write_off')) {
			// No money moves. The part that it takes off the balance due never counts.
			effect.removeAll = true
		} else {
			for (const key of documents) {
				const amount = entry.filter((line) => documentOf(line) === key).reduce((sum, line) => sum + BigInt(line.amount), 0n)
				const state = stateOf(key)
				// The lines of the document sum to the opposite of its control line, which a payment pays.
				const limit = total(state.issued)
				if (limit === 0n) {
					// The document has no lines to count: the line stays on the control account.
					effect.kept.add(key)
					continue
				}
				const change = emptyChange()
				const paid = state.paid + amount
				// Each line counts its share of the payments so far, less what has counted.
				for (const [id, part] of share(state.issued, clamp(paid, limit))) add(change.counted, id, part)
				for (const [id, part] of state.counted) add(change.counted, id, -part)
				change.paid = amount
				change.unapplied = (paid - clamp(paid, limit)) - (state.paid - clamp(state.paid, limit))
				effect.documents.set(key, change)
			}
		}
		replace(effect)
	}
	return result
}
