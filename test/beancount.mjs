import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Beancount is the reference for the accounting of the Worker. The test
// writes the posted Journal as a Beancount file and writes each balance
// that the Worker reports as a Beancount balance assertion. bean-check then
// computes each balance on its own and fails on a difference.

const roots = { asset: 'Assets', liability: 'Liabilities', equity: 'Equity', revenue: 'Income', expense: 'Expenses' }
const pinned = ['--with', 'beancount==3.2.3']

function decimal(amount, scale) {
	const value = BigInt(amount)
	const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0')
	const whole = digits.slice(0, digits.length - scale)
	return (value < 0n ? '-' : '') + whole + (scale ? '.' + digits.slice(-scale) : '')
}

export function nextDay(day) {
	const next = new Date(day + 'T00:00:00.000Z')
	next.setUTCDate(next.getUTCDate() + 1)
	return next.toISOString().slice(0, 10)
}

/** Beancount account names by Ledger Account ID, such as `Assets:Checking`. */
function accountNames(accounts) {
	const names = new Map()
	for (const { id, name, classification } of accounts) {
		const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean)
			.map((word) => word[0].toUpperCase() + word.slice(1))
		let path = roots[classification] + ':' + (words.join('-') || 'Account')
		if ([...names.values()].includes(path)) path += '-' + id.replace(/[^A-Za-z0-9]+/g, '-')
		names.set(id, path)
	}
	return names
}

const quote = (text) => '"' + String(text).replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'

/**
 * The Journal of the Worker as a Beancount file.
 *
 * @param {object} input
 * @param {object} input.config The result of `get_books_config`.
 * @param {object[]} input.entries Each posted entry, as `get_journal_entry` returns it.
 * @param {{ asOf: string, accounts: { accountId: string, signedAmount: string }[] }[]} input.balances
 *   Balances that the Worker reports at the end of each `asOf` day.
 */
export function beancountLedger({ config, entries, balances }) {
	const { currency, currencyScale, name } = config.books
	const names = accountNames(config.accounts)
	const ordered = [...entries].sort((left, right) =>
		left.postingDate.localeCompare(right.postingDate) || left.sequence - right.sequence)
	const width = Math.max(...[...names.values()].map((path) => path.length)) + 2
	const number = (cents) => decimal(cents, currencyScale).padStart(12)
	const amount = (cents) => number(cents) + ' ' + currency
	const lines = [
		';; Written by the accounting scenario test from the Journal of the Worker.',
		';; Check it with: bean-check docs/accounting-scenarios.beancount',
		'option "title" ' + quote(name),
		'option "operating_currency" ' + quote(currency),
		'',
		...[...names.values()].sort().map((path) => ordered[0].postingDate + ' open ' + path + ' ' + currency),
	]
	for (const entry of ordered) {
		lines.push('', entry.postingDate + ' * ' + quote(entry.memo ?? 'Journal Entry'))
		if (entry.eventDate) lines.push('  event-date: ' + entry.eventDate)
		if (entry.source) lines.push('  source: ' + quote(entry.source.type))
		for (const line of entry.lines) {
			lines.push('  ' + names.get(line.accountId).padEnd(width) + amount(line.amount))
			for (const [dimension, value] of Object.entries(line.coding)) {
				lines.push('    ' + dimension.toLowerCase() + ': ' + quote(value))
			}
		}
	}
	for (const { asOf, accounts } of balances) {
		// Beancount accepts a small difference by default. `~ 0` makes each assertion exact.
		lines.push('', ';; Balances that the Worker reports at the end of ' + asOf + '.')
		for (const { accountId, signedAmount } of accounts) {
			lines.push(nextDay(asOf) + ' balance ' + names.get(accountId).padEnd(width) + number(signedAmount) + ' ~ 0 ' + currency)
		}
	}
	return lines.join('\n') + '\n'
}

/** The command that runs bean-check, or null when Beancount and uv are absent. */
export function beanCheckCommand() {
	const found = (command, args) => spawnSync(command, args, { encoding: 'utf8' }).status === 0
	if (found('bean-check', ['--version'])) return ['bean-check']
	if (found('uv', ['--version'])) return ['uv', 'run', '--quiet', '--no-project', ...pinned, 'bean-check']
	return null
}

/** Runs bean-check on the text of a Beancount file. Returns its errors, or '' when it passes. */
export function beanCheck(command, content) {
	const directory = mkdtempSync(join(tmpdir(), 'ledger-beancount-'))
	try {
		const file = join(directory, 'ledger.beancount')
		writeFileSync(file, content)
		const [program, ...args] = command
		const result = spawnSync(program, [...args, '--no-cache', file], { encoding: 'utf8', timeout: 180_000 })
		if (result.error) throw result.error
		return result.status === 0 ? '' : (result.stdout + result.stderr).trim() || 'bean-check failed.'
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}
