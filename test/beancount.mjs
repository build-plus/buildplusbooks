import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beancountLedger as writeLedger, nextDay } from '../src/beancount.ts'

// Beancount is the reference for the accounting of the Worker. The test
// writes the posted Journal as a Beancount file with src/beancount.ts, the
// module that the year-end package of the Worker uses, and writes each
// balance that the Worker reports as a Beancount balance assertion.
// bean-check then computes each balance on its own and fails on a difference.

export { nextDay }

const pinned = ['--with', 'beancount==3.2.3']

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
	return writeLedger({
		config, entries, balances,
		comments: [
			'Written by the accounting scenario test from the Journal of the Worker.',
			'Check it with: bean-check docs/accounting-scenarios.beancount',
		],
	})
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
