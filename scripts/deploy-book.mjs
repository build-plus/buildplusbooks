import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
const usage = 'Usage: npm run deploy:book -- --book <slug> --account <Cloudflare account ID> [--secrets-file <path>] [--no-documents] [--email]'
const databaseId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function runWrangler(args, env, capture = false) {
	const result = spawnSync(process.execPath, [wrangler, ...args], {
		cwd: root,
		env,
		encoding: 'utf8',
		stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
	})
	if (result.error) throw result.error
	return result
}

function requireSuccess(result, operation) {
	if (result.status === 0) return
	const reason = (result.stderr || result.stdout || '').trim()
	throw new Error(`${operation} failed${reason ? `. ${reason}` : '.'}`)
}

function jsonOutput(args, env) {
	const result = runWrangler([...args, '--json'], env, true)
	requireSuccess(result, `wrangler ${args.slice(0, 2).join(' ')}`)
	return JSON.parse(result.stdout)
}

function findDatabase(name, env) {
	const matches = jsonOutput(['d1', 'list'], env).filter((item) => item.name === name)
	if (matches.length > 1 || (matches.length === 1 && !databaseId.test(matches[0].uuid ?? ''))) {
		throw new Error(`Cloudflare did not return one valid D1 ID for ${name}.`)
	}
	return matches[0]?.uuid
}

/**
 * Makes the R2 bucket of the documents if it is missing. The result is false
 * when the Cloudflare account has no R2: the Books then deploy with no bucket
 * and store no file, and a later run adds it.
 */
function ensureBucket(bucket, env) {
	if (runWrangler(['r2', 'bucket', 'info', bucket], env, true).status === 0) return true
	const created = runWrangler(['r2', 'bucket', 'create', bucket], env, true)
	if (created.status === 0) return true
	const output = `${created.stdout}\n${created.stderr}`
	// The bucket exists and `info` could not read it, for example in another jurisdiction.
	if (/\[code:\s*10004\]|already exists/i.test(output)) return true
	// 10042: R2 is not turned on for the account. Cloudflare may ask for a payment method first, even for the free tier.
	if (/\[code:\s*10042\]|enable R2|purchase R2/i.test(output)) {
		console.warn(`R2 is not turned on for this Cloudflare account, so these Books deploy with no bucket and store no file.
Turn on R2 in the Cloudflare dashboard (it has a free tier), and run this command again to add the bucket ${bucket}.`)
		return false
	}
	requireSuccess(created, `Creating the R2 bucket ${bucket}`)
	return true
}

function requireNewWorker(name, env) {
	const result = runWrangler(['deployments', 'list', '--name', name, '--json'], env, true)
	if (result.status === 0) throw new Error(`A Worker named ${name} already exists. Select another Books slug.`)
	if (/\[code:\s*(10007|10090)\]/.test(`${result.stdout}\n${result.stderr}`)) return
	requireSuccess(result, `Checking the Worker named ${name}`)
}

function initialConfig(account, name, dbName) {
	const base = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''))
	const binding = base.d1_databases.find((item) => item.binding === 'DB')
	const fromBookConfig = (path) => relative(join(root, '.books'), resolve(root, path))
	// The bucket of the documents joins the configuration once it exists.
	const { r2_buckets: _buckets, ...rest } = base
	return {
		...rest,
		$schema: fromBookConfig(base.$schema),
		account_id: account,
		name,
		main: fromBookConfig(base.main),
		d1_databases: [{ binding: 'DB', database_name: dbName, migrations_dir: fromBookConfig(binding.migrations_dir) }],
	}
}

/**
 * Points a Books configuration at the browser app that this script builds.
 * The script runs the build itself, so the configuration has no build step.
 * Saved configurations also pick up the browser assets and required text modules.
 */
function withBrowserApp(config) {
	const base = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''))
	const { build: _build, ...rest } = config
	const textGlobs = base.rules.flatMap((rule) => rule.type === 'Text' ? rule.globs : [])
	const customRules = (rest.rules ?? []).flatMap((rule) => {
		if (rule.type !== 'Text') return [rule]
		const customGlobs = rule.globs.filter((glob) => !textGlobs.includes(glob))
		return customGlobs.length ? [{ ...rule, globs: customGlobs }] : []
	})
	return {
		...rest,
		rules: [...base.rules, ...customRules],
		assets: { ...base.assets, directory: relative(join(root, '.books'), resolve(root, base.assets.directory)) },
	}
}

function writeConfig(path, config) {
	const temporary = `${path}.${randomUUID()}.tmp`
	try {
		writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' })
		renameSync(temporary, path)
	} finally {
		rmSync(temporary, { force: true })
	}
}

function buildBrowserApp() {
	const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:web'], { cwd: root, stdio: 'inherit' })
	if (result.error) throw result.error
	requireSuccess(result, 'Building the browser app')
}

function saveDatabaseId(path, config, id) {
	config.d1_databases[0].database_id = id
	writeConfig(path, config)
}

function showWorkerUrls(output, workerName) {
	let targets
	try {
		targets = readFileSync(output, 'utf8').trim().split('\n')
			.map((line) => JSON.parse(line))
			.find((event) => event.type === 'deploy' && event.worker_name === workerName)?.targets
	} catch {
		// Wrangler prints the Worker URL even if its structured output is unavailable.
	}
	const host = targets?.find((target) => typeof target === 'string' && /^(https:\/\/)?[a-z0-9.-]+\.workers\.dev\/?$/i.test(target))
	if (!host) {
		console.log('Open the Worker URL shown by Wrangler. Add /mcp for the agent endpoint.')
		return
	}
	const origin = new URL(host.startsWith('https://') ? host : `https://${host}`).origin
	console.log(`Agent endpoint ${origin}/mcp\nBrowser ${origin}/ledger\nOwner account ${origin}/ledger/setup`)
}

function main() {
	const { values } = parseArgs({ options: {
		book: { type: 'string' }, account: { type: 'string' },
		'secrets-file': { type: 'string' }, 'no-documents': { type: 'boolean' }, email: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
	} })
	if (values.help) {
		console.log(usage)
		return
	}
	const account = values.account?.toLowerCase()
	if (!values.book || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(values.book) || !account || !/^[a-f0-9]{32}$/.test(account)) {
		throw new Error(`${usage}\nUse a 1 to 40 character Books slug and a 32-character Cloudflare account ID.`)
	}
	const secretPath = values['secrets-file'] ? resolve(values['secrets-file']) : null
	if (secretPath && (!existsSync(secretPath) || !statSync(secretPath).isFile())) throw new Error('The supplied secrets file does not exist.')
	// LEDGER_TEST_MAIL keeps the email of a test run in a table. A deployment sends its email or sends none.
	if (secretPath && /^\s*(?:export\s+)?["']?LEDGER_TEST_MAIL\b/m.test(readFileSync(secretPath, 'utf8'))) {
		throw new Error('The secrets file sets LEDGER_TEST_MAIL, which is for test runs only. Remove it and deploy again.')
	}
	if (!existsSync(wrangler)) throw new Error('Run npm ci before deployment.')

	const name = `ledger-${values.book}`
	const dbName = `${name}-db`
	const bucketName = `${name}-documents`
	const path = join(root, '.books', `${values.book}.json`)
	const existing = existsSync(path)
	const config = withBrowserApp(existing ? JSON.parse(readFileSync(path, 'utf8')) : initialConfig(account, name, dbName))
	if (config.vars && 'LEDGER_TEST_MAIL' in config.vars) {
		throw new Error(`The Books configuration at ${relative(root, path)} sets LEDGER_TEST_MAIL, which is for test runs only. Remove it and deploy again.`)
	}
	// --email adds the binding that Cloudflare sends email through. The configuration keeps it for later deploys.
	// It needs a domain on Cloudflare DNS that is set up for Email Sending: see Settings > Email in the Books.
	if (values.email && !config.send_email?.some((item) => item.name === 'EMAIL')) {
		config.send_email = [...(config.send_email ?? []), { name: 'EMAIL' }]
	}
	const binding = config.d1_databases?.[0]
	if (config.account_id !== account || config.name !== name || config.d1_databases?.length !== 1 || binding?.binding !== 'DB' || binding.database_name !== dbName) {
		throw new Error(`The saved Books configuration at ${relative(root, path)} points to different resources.`)
	}
	const savedBucket = config.r2_buckets?.[0]
	if (config.r2_buckets && (config.r2_buckets.length !== 1 || savedBucket.binding !== 'DOCUMENTS' || savedBucket.bucket_name !== bucketName)) {
		throw new Error(`The saved Books configuration at ${relative(root, path)} points to a different R2 bucket.`)
	}
	const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: account }
	const identity = jsonOutput(['whoami', '--account', account], env)
	if (!identity.accounts?.some((member) => member.id === account)) {
		throw new Error('The active Wrangler login does not list the selected Cloudflare account.')
	}
	let remoteId = findDatabase(dbName, env)
	if (!existing && remoteId) throw new Error(`A D1 database named ${dbName} already exists. Select another Books slug.`)
	if (!binding.database_id) requireNewWorker(name, env)
	if (binding.database_id && binding.database_id !== remoteId) {
		throw new Error('The saved D1 ID does not match the database in this Cloudflare account.')
	}
	if (!existing) {
		mkdirSync(join(root, '.books'), { recursive: true })
		writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' })
	} else writeConfig(path, config)
	const configArgs = ['--config', path]
	if (!remoteId) {
		requireSuccess(runWrangler(['d1', 'create', dbName, '--no-update-config', ...configArgs], env), 'Creating the D1 database')
		remoteId = findDatabase(dbName, env)
		if (!remoteId) throw new Error('Cloudflare has not listed the new D1 database yet. Run the same command again.')
	}
	if (!binding.database_id) saveDatabaseId(path, config, remoteId)
	// The bucket of the documents. Books deployed before document storage get it on the next run.
	if (!config.r2_buckets && !values['no-documents'] && ensureBucket(bucketName, env)) {
		config.r2_buckets = [{ binding: 'DOCUMENTS', bucket_name: bucketName }]
		writeConfig(path, config)
	}

	buildBrowserApp()
	requireSuccess(runWrangler(['d1', 'migrations', 'apply', dbName, '--remote', ...configArgs], env), 'Applying D1 migrations')
	const directory = mkdtempSync(join(tmpdir(), 'ledger-worker-deploy-'))
	try {
		const output = join(directory, 'wrangler.ndjson')
		const secrets = secretPath ? ['--secrets-file', secretPath] : []
		const deployed = runWrangler(['deploy', '--no-experimental-provision', ...configArgs, ...secrets],
			{ ...env, WRANGLER_OUTPUT_FILE_PATH: output })
		if (deployed.status !== 0) {
			throw new Error(
				`Deploying the Worker failed after remote D1 migrations for ${dbName} were already applied. `
				+ `Re-run this deploy:book command to finish deploying the Worker (already-applied migrations will be skipped), `
				+ `or inspect Cloudflare logs if the deploy error persists.`,
			)
		}
		console.log(`Books configuration ${relative(root, path)}`)
		console.log(config.r2_buckets ? `Documents bucket ${bucketName}` : 'No documents bucket: the Books store no file.')
		showWorkerUrls(output, name)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}

try {
	main()
} catch (error) {
	console.error(error instanceof Error ? error.message : error)
	process.exitCode = 1
}
