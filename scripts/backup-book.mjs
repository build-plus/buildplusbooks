import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// Writes a D1 export of one set of Books: one SQL file with the schema, the
// triggers, and each row. The file holds the accounting records, the contact
// details, and the hashes of the access tokens. Keep it with your secrets.
//
// With --documents it also copies each stored file referenced by the exported
// snapshot from the R2 bucket to a folder beside the SQL file, named by its
// hash. Existing local files are verified by SHA-256 and re-downloaded if
// corrupt; missing files are fetched with bounded concurrency. A backup
// without the files is still a whole set of records, with the hashes of the
// files it lacks.

const root = fileURLToPath(new URL('../', import.meta.url))
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
const usage = 'Usage: npm run backup -- --book <slug> [--output <file.sql>] [--documents]\n       npm run backup -- --local [--output <file.sql>] [--documents] [--config <wrangler file>]'
const downloadConcurrency = 4

function runAsync(args) {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(process.execPath, [wrangler, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
		let stdout = ''
		let stderr = ''
		child.stdout.on('data', (chunk) => { stdout += chunk })
		child.stderr.on('data', (chunk) => { stderr += chunk })
		child.on('error', rejectPromise)
		child.on('close', (status) => resolvePromise({ status, stdout, stderr }))
	})
}

async function sha256File(path) {
	const hash = createHash('sha256')
	for await (const chunk of createReadStream(path)) hash.update(chunk)
	return hash.digest('hex')
}

/**
 * Reads the non-purged document SHA-256 list directly from the exported SQL
 * snapshot so the backed-up R2 objects match the exact point-in-time dump.
 */
function snapshotDocumentHashes(sqlFile) {
	const db = new DatabaseSync(':memory:')
	try {
		db.exec(readFileSync(sqlFile, 'utf8'))
		return db.prepare('SELECT sha256 FROM documents WHERE purged_at IS NULL ORDER BY sha256')
			.all()
			.map((row) => row.sha256)
			.filter((hash) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))
	} catch (error) {
		throw new Error('Reading the documents from the exported SQL snapshot failed. ' + (error instanceof Error ? error.message : String(error)))
	} finally {
		db.close()
	}
}

/**
 * Copies each document of the exported snapshot that is not purged from the
 * bucket to `folder`, as a file named by its SHA-256. Existing local files
 * are checked against their hash before skipping, and missing or corrupt files
 * are downloaded with bounded concurrency.
 */
async function backupDocuments({ bucket, target, folder, sqlFile }) {
	const hashes = snapshotDocumentHashes(sqlFile)
	mkdirSync(folder, { recursive: true })
	let copied = 0
	let alreadyThere = 0
	const failed = []
	let next = 0
	const worker = async () => {
		while (next < hashes.length) {
			const hash = hashes[next++]
			const path = join(folder, hash)
			if (existsSync(path)) {
				if (await sha256File(path) === hash) {
					alreadyThere++
					continue
				}
				rmSync(path, { force: true })
			}
			const part = path + '.part'
			rmSync(part, { force: true })
			const fetched = await runAsync(['r2', 'object', 'get', `${bucket}/sha256/${hash}`, '--file', part, ...target])
			if (fetched.status !== 0 || !existsSync(part)) {
				failed.push(hash + ' (missing from the bucket)')
				rmSync(part, { force: true })
			} else if (await sha256File(part) !== hash) {
				failed.push(hash + ' (the bytes in the bucket do not match the hash)')
				rmSync(part, { force: true })
			} else {
				renameSync(part, path)
				copied++
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(downloadConcurrency, hashes.length) }, worker))
	console.log(`Documents ${relative(process.cwd(), folder)}: ${copied} copied, ${alreadyThere} already there.`)
	if (failed.length) throw new Error(`These documents were not copied:\n${failed.join('\n')}\nRun verify_documents as an accountant.`)
}

async function main() {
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
	if (values.documents) {
		await backupDocuments({ ...documents, folder: join(dirname(output), `${values.book ?? 'local'}-documents`), sqlFile: output })
	}
}

try {
	await main()
} catch (error) {
	console.error(error instanceof Error ? error.message : error)
	process.exitCode = 1
}
