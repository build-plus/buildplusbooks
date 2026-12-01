/**
 * The Journal as a Beancount file. The year-end package of the Worker and the
 * accounting scenario test write their files with this module, so the test
 * checks the same code that users run. It has no runtime imports, so Node
 * loads it from the tests as it is.
 *
 * Beancount is the reference for the accounting of the Worker: each balance
 * that the Worker reports becomes a balance assertion, and bean-check
 * computes each balance on its own and fails on a difference.
 */

type Classification = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'

export type BeancountAccount = { id: string; name: string; classification: Classification }

export type BeancountBooks = { name: string; currency: string; currencyScale: number }

export type BeancountEntry = {
	postingDate: string
	sequence: number
	memo: string | null
	eventDate?: string | null
	source?: { type: string; id: string } | null
	lines: { accountId: string; amount: string; coding: Record<string, string> }[]
	/** Written as the payee when present: the Contact of the entry. */
	payee?: string | null
	/** Written as `entry` metadata when present: the entry number. */
	entryNumber?: number
	/** Written as `posted-by` metadata when present. */
	postedByName?: string
}

export type BeancountBalance = { accountId: string; signedAmount: string }

const roots: Record<Classification, string> = {
	asset: 'Assets', liability: 'Liabilities', equity: 'Equity', revenue: 'Income', expense: 'Expenses',
}

/** A signed amount in minor units as a decimal, such as `-1280.50` for -128050 at scale 2. */
export function decimal(amount: string | bigint, scale: number) {
	const value = BigInt(amount)
	const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0')
	const whole = digits.slice(0, digits.length - scale)
	return (value < 0n ? '-' : '') + whole + (scale ? '.' + digits.slice(-scale) : '')
}

export function nextDay(day: string) {
	const next = new Date(day + 'T00:00:00.000Z')
	next.setUTCDate(next.getUTCDate() + 1)
	return next.toISOString().slice(0, 10)
}

/** Beancount account names by Ledger Account ID, such as `Assets:Checking`. */
export function beancountAccountNames(accounts: BeancountAccount[]) {
	const names = new Map<string, string>()
	for (const { id, name, classification } of accounts) {
		const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean)
			.map((word) => word[0]!.toUpperCase() + word.slice(1))
		let path = roots[classification] + ':' + (words.join('-') || 'Account')
		if ([...names.values()].includes(path)) path += '-' + id.replace(/[^A-Za-z0-9]+/g, '-')
		names.set(id, path)
	}
	return names
}

const quote = (text: string) => '"' + String(text).replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'

/** A metadata key starts with a lowercase letter. A dimension ID such as `2026-grant` takes a prefix. */
const metadataKey = (dimension: string) => {
	const key = dimension.toLowerCase()
	return /^[a-z]/.test(key) ? key : 'dim-' + key
}

/**
 * Writes a Beancount file in parts, so a large Journal streams: the header,
 * then each entry, then balance assertions.
 */
export class BeancountWriter {
	readonly names: Map<string, string>
	private readonly width: number
	private readonly books: BeancountBooks

	constructor(books: BeancountBooks, accounts: BeancountAccount[]) {
		this.books = books
		this.names = beancountAccountNames(accounts)
		this.width = Math.max(0, ...[...this.names.values()].map((path) => path.length)) + 2
	}

	private number(amount: string | bigint) {
		return decimal(amount, this.books.currencyScale).padStart(12)
	}

	private account(accountId: string) {
		const path = this.names.get(accountId)
		if (!path) throw new Error('The Beancount file has no account ' + accountId + '.')
		return path
	}

	/** The comments, the options, and an `open` directive for each account on `openDate`. */
	header(comments: string[], openDate: string) {
		const { name, currency } = this.books
		return [
			...comments.map((comment) => ';; ' + comment),
			'option "title" ' + quote(name),
			'option "operating_currency" ' + quote(currency),
			'',
			...[...this.names.values()].sort().map((path) => openDate + ' open ' + path + ' ' + currency),
		].join('\n') + '\n'
	}

	/** One transaction, with a blank line before it. */
	entry(entry: BeancountEntry) {
		const { currency } = this.books
		const narration = quote(entry.memo ?? 'Journal Entry')
		const lines = ['', entry.postingDate + ' * ' + (entry.payee ? quote(entry.payee) + ' ' : '') + narration]
		if (entry.entryNumber !== undefined) lines.push('  entry: ' + entry.entryNumber)
		if (entry.eventDate) lines.push('  event-date: ' + entry.eventDate)
		if (entry.source) lines.push('  source: ' + quote(entry.source.type))
		if (entry.postedByName) lines.push('  posted-by: ' + quote(entry.postedByName))
		for (const line of entry.lines) {
			lines.push('  ' + this.account(line.accountId).padEnd(this.width) + this.number(line.amount) + ' ' + currency)
			for (const [dimension, value] of Object.entries(line.coding)) {
				lines.push('    ' + metadataKey(dimension) + ': ' + quote(value))
			}
		}
		return lines.join('\n') + '\n'
	}

	/**
	 * Exact balance assertions at the end of `asOf`. Beancount checks a
	 * balance at the start of its date, so each one is dated the next day.
	 */
	balances(asOf: string, accounts: BeancountBalance[], comment = 'Balances that the Worker reports at the end of ' + asOf + '.') {
		const { currency } = this.books
		// Beancount accepts a small difference by default. `~ 0` makes each assertion exact.
		const lines = ['', ';; ' + comment]
		for (const { accountId, signedAmount } of accounts) {
			lines.push(nextDay(asOf) + ' balance ' + this.account(accountId).padEnd(this.width) + this.number(signedAmount) + ' ~ 0 ' + currency)
		}
		return lines.join('\n') + '\n'
	}
}

/**
 * The Journal of the Worker as one Beancount file.
 *
 * @param input.config The result of `get_books_config`.
 * @param input.entries Each posted entry, as `get_journal_entry` returns it.
 * @param input.balances Balances that the Worker reports at the end of each `asOf` day.
 * @param input.comments The comments at the top of the file.
 */
export function beancountLedger({ config, entries, balances, comments = [] }: {
	config: { books: BeancountBooks; accounts: BeancountAccount[] }
	entries: BeancountEntry[]
	balances: { asOf: string; accounts: BeancountBalance[] }[]
	comments?: string[]
}) {
	const writer = new BeancountWriter(config.books, config.accounts)
	const ordered = [...entries].sort((left, right) =>
		left.postingDate.localeCompare(right.postingDate) || left.sequence - right.sequence)
	const openDate = ordered[0]?.postingDate ?? balances[0]?.asOf
	if (!openDate) throw new Error('A Beancount file needs an entry or a balance.')
	let text = writer.header(comments, openDate)
	for (const entry of ordered) text += writer.entry(entry)
	for (const { asOf, accounts } of balances) text += writer.balances(asOf, accounts)
	return text
}
