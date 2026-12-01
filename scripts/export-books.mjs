import { createWriteStream } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

// Downloads an export of the Books with the token in LEDGER_AGENT_TOKEN, the
// owner token or the token of a grant with the role viewer or higher.
//
//   npm run export -- csv journal --from 2026-01-01 --to 2026-12-31
//   npm run export -- csv trial-balance --as-of 2026-12-31
//   npm run export -- csv profit-and-loss --from 2026-01-01 --to 2026-12-31 --basis cash
//   npm run export -- year-end --fiscal-year 2026 --threshold 200000 --basis cash
//
// Add --out <file> to choose the file. The default is exports/<name>.

const usage = 'Set LEDGER_URL and LEDGER_AGENT_TOKEN. Run npm run export -- csv <report> [--from D --to D | --as-of D] [--basis cash] or npm run export -- year-end --fiscal-year YYYY --threshold <minor units> [--basis cash].'

function options(args) {
	const values = {}
	for (let index = 0; index < args.length; index += 2) {
		const flag = args[index]
		if (!flag?.startsWith('--') || args[index + 1] === undefined) throw new Error(usage)
		values[flag.slice(2)] = args[index + 1]
	}
	return values
}

/** A zip that ends early has no end record. */
async function checkZip(path) {
	const file = await open(path)
	try {
		const { size } = await file.stat()
		const tail = Buffer.alloc(Math.min(size, 22))
		await file.read(tail, 0, tail.length, size - tail.length)
		if (tail.readUInt32LE(0) !== 0x06054b50) throw new Error('The download ended early. Run the command again.')
	} finally {
		await file.close()
	}
}

async function run() {
	const [kind, ...rest] = process.argv.slice(2)
	if (!process.env.LEDGER_URL || !process.env.LEDGER_AGENT_TOKEN || !['csv', 'year-end'].includes(kind)) throw new Error(usage)
	const report = kind === 'csv' ? rest.shift() : null
	const { out, ...flags } = options(rest)
	const query = new URLSearchParams()
	for (const [flag, value] of Object.entries(flags)) {
		const name = { 'as-of': 'asOf', 'fiscal-year': 'fiscalYear' }[flag] ?? flag
		if (!['from', 'to', 'asOf', 'fiscalYear', 'threshold', 'basis'].includes(name)) throw new Error('Unknown option --' + flag + '. ' + usage)
		query.set(name, value)
	}
	const url = new URL('/exports/' + (kind === 'csv' ? 'csv/' + encodeURIComponent(report ?? '') : 'year-end'), process.env.LEDGER_URL)
	if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use an HTTPS Ledger URL.')
	url.search = query.toString()
	let response
	// An export of a closed period is stored at its first download. While another request builds it, the
	// Books answer 202 with the progress of the build.
	for (let attempt = 0; ; attempt++) {
		response = await fetch(url, { headers: { Authorization: 'Bearer ' + process.env.LEDGER_AGENT_TOKEN } })
		if (response.status !== 202) break
		const build = await response.json()
		if (attempt >= 300) throw new Error('The export still builds. Run the command again later.')
		process.stderr.write(`The export builds: ${build.rowsWritten}${build.expectedRows ? ' of about ' + build.expectedRows : ''} rows written.\n`)
		await new Promise((resolve) => setTimeout(resolve, (build.retryAfterSeconds ?? 2) * 1000))
	}
	if (!response.ok) {
		const body = await response.json().catch(() => ({}))
		throw new Error(body.error ?? 'The export failed with status ' + response.status + '.')
	}
	const name = response.headers.get('content-disposition')?.match(/filename="([^"/\\]+)"/)?.[1] ?? 'export'
	const path = out ?? join('exports', name)
	await mkdir(dirname(path), { recursive: true })
	try {
		await pipeline(Readable.fromWeb(response.body), createWriteStream(path, { mode: 0o600 }))
		if (kind === 'year-end') await checkZip(path)
	} catch (error) {
		await rm(path, { force: true })
		throw error
	}
	process.stdout.write(path + '\n')
}

run().catch((error) => {
	process.stderr.write(error.message + '\n')
	process.exitCode = 1
})
