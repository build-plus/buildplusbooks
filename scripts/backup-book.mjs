import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// Writes a D1 export of one set of Books: one SQL file with the schema, the
// triggers, and each row. The file holds the accounting records, the contact
// details, and the hashes of the access tokens. Keep it with your secrets.

const root = fileURLToPath(new URL('../', import.meta.url))
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
const usage = 'Usage: npm run backup -- --book <slug> [--output <file.sql>]\n       npm run backup -- --local [--output <file.sql>]'

function main() {
	const { values } = parseArgs({ options: {
		book: { type: 'string' }, local: { type: 'boolean' }, output: { type: 'string' }, help: { type: 'boolean', short: 'h' },
	} })
	if (values.help || (!values.book && !values.local) || (values.book && values.local)) {
		console.log(usage)
		process.exitCode = values.help ? 0 : 1
		return
	}
	if (!existsSync(wrangler)) throw new Error('Run npm ci before a backup.')
	let args
	if (values.local) args = ['d1', 'export', 'DB', '--local']
	else {
		if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(values.book)) throw new Error(usage)
		const path = join(root, '.books', `${values.book}.json`)
		if (!existsSync(path)) throw new Error(`No Books configuration at ${relative(root, path)}. Deploy the Books first.`)
		const config = JSON.parse(readFileSync(path, 'utf8'))
		const database = config.d1_databases?.[0]?.database_name
		if (!database || !config.account_id) throw new Error('The Books configuration has no D1 database.')
		process.env.CLOUDFLARE_ACCOUNT_ID = config.account_id
		args = ['d1', 'export', database, '--remote', '--config', path]
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const output = resolve(values.output ?? join(root, 'backups', `${values.book ?? 'local'}-${stamp}.sql`))
	mkdirSync(dirname(output), { recursive: true })
	if (existsSync(output)) throw new Error('The output file already exists.')
	const result = spawnSync(process.execPath, [wrangler, ...args, '--output', output], { cwd: root, stdio: 'inherit' })
	if (result.error) throw result.error
	if (result.status !== 0 || !existsSync(output) || !statSync(output).size) throw new Error('The export failed.')
	console.log(`Backup ${relative(process.cwd(), output)}`)
}

try {
	main()
} catch (error) {
	console.error(error instanceof Error ? error.message : error)
	process.exitCode = 1
}
