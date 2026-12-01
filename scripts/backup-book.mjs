import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// Writes a D1 export of one set of Books: one SQL file with the schema, the
// triggers, and each row. The file holds the accounting records, the contact
// details, and the hashes of the access tokens. Keep it with your secrets.
//
// With --documents it also copies each stored file from the R2 bucket to a
// folder beside the SQL file, named by its hash, and skips those the folder
// has. A backup without the files is still a whole set of records, with the
// hashes of the files it lacks.

const root = fileURLToPath(new URL('../', import.meta.url))
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
const usage = 'Usage: npm run backup -- --book <slug> [--output <file.sql>] [--documents]\n       npm run backup -- --local [--output <file.sql>] [--documents] [--config <wrangler file>]'

function run(args, capture = false) {
	const result = spawnSync(process.execPath, [wrangler, ...args], { cwd: root, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' })
	if (result.error) throw result.error
	return result
}

/**
 * Copies each document of the Books that is not purged from the bucket to
 * `folder`, as a file named by its SHA-256. A file that the folder has is
 * skipped, and each new file is checked against its hash.
 */
function backupDocuments({ database, bucket, target, folder }) {
	const listed = run(['d1', 'execute', database, ...target, '--json', '--command', 'SELECT sha256 FROM documents WHERE purged_at IS NULL ORDER BY sha256'], true)
	if (listed.status !== 0) throw new Error('Reading the documents of the Books failed. ' + (listed.stderr || listed.stdout).trim())
	const hashes = JSON.parse(listed.stdout).flatMap((result) => result.results ?? []).map((row) => row.sha256)
		.filter((hash) => /^[0-9a-f]{64}$/.test(hash))
	mkdirSync(folder, { recursive: true })
	let copied = 0
	const failed = []
	for (const hash of hashes) {
		const path = join(folder, hash)
		if (existsSync(path)) continue
		const part = path + '.part'
		rmSync(part, { force: true })
		const fetched = run(['r2', 'object', 'get', `${bucket}/sha256/${hash}`, '--file', part, ...target], true)
		if (fetched.status !== 0 || !existsSync(part)) {
			failed.push(hash + ' (missing from the bucket)')
			rmSync(part, { force: true })
		} else if (createHash('sha256').update(readFileSync(part)).digest('hex') !== hash) {
			failed.push(hash + ' (the bytes in the bucket do not match the hash)')
			rmSync(part, { force: true })
		} else {
			renameSync(part, path)
			copied++
		}
	}
	console.log(`Documents ${relative(process.cwd(), folder)}: ${copied} copied, ${hashes.length - copied - failed.length} already there.`)
	if (failed.length) throw new Error(`These documents were not copied:\n${failed.join('\n')}\nRun verify_documents as an accountant.`)
}

function main() {
	const { values } = parseArgs({ options: {
		book: { type: 'string' }, local: { type: 'boolean' }, output: { type: 'string' }, help: { type: 'boolean', short: 'h' },
		documents: { type: 'boolean' }, config: { type: 'string' },
	} })
	if (values.help || (!values.book && !values.local) || (values.book && values.local)) {
		console.log(usage)
		process.exitCode = values.help ? 0 : 1
		return
	}
	if (!existsSync(wrangler)) throw new Error('Run npm ci before a backup.')
	let args
	// Where the documents are: the database, the bucket, and the flags that point Wrangler at them.
	let documents
	if (values.local) {
		// Another Wrangler file names the local state beside it, in .wrangler/state.
		const file = values.config ? resolve(values.config) : join(root, 'wrangler.jsonc')
		const local = ['--local', ...(values.config ? ['--config', file] : [])]
		args = ['d1', 'export', 'DB', ...local]
		const base = JSON.parse(readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''))
		documents = { database: 'DB', bucket: base.r2_buckets?.[0]?.bucket_name, target: local }
	} else {
		if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(values.book)) throw new Error(usage)
		const path = join(root, '.books', `${values.book}.json`)
		if (!existsSync(path)) throw new Error(`No Books configuration at ${relative(root, path)}. Deploy the Books first.`)
		const config = JSON.parse(readFileSync(path, 'utf8'))
		const database = config.d1_databases?.[0]?.database_name
		if (!database || !config.account_id) throw new Error('The Books configuration has no D1 database.')
		process.env.CLOUDFLARE_ACCOUNT_ID = config.account_id
		args = ['d1', 'export', database, '--remote', '--config', path]
		documents = { database, bucket: config.r2_buckets?.[0]?.bucket_name, target: ['--remote', '--config', path] }
	}
	if (values.documents && !documents.bucket) {
		throw new Error('These Books have no documents bucket. Run npm run deploy:book to add it, or back up without --documents.')
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const output = resolve(values.output ?? join(root, 'backups', `${values.book ?? 'local'}-${stamp}.sql`))
	mkdirSync(dirname(output), { recursive: true })
	if (existsSync(output)) throw new Error('The output file already exists.')
	const result = spawnSync(process.execPath, [wrangler, ...args, '--output', output], { cwd: root, stdio: 'inherit' })
	if (result.error) throw result.error
	if (result.status !== 0 || !existsSync(output) || !statSync(output).size) throw new Error('The export failed.')
	console.log(`Backup ${relative(process.cwd(), output)}`)
	if (values.documents) backupDocuments({ ...documents, folder: join(dirname(output), `${values.book ?? 'local'}-documents`) })
}

try {
	main()
} catch (error) {
	console.error(error instanceof Error ? error.message : error)
	process.exitCode = 1
}
