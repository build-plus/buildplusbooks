import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// Starts the Worker with Wrangler on a fresh local D1 database, as
// test/ledger.test.mjs does, for the tests of the exports.

export const agentToken = 'test-only-agent-58c9a91059d44c16'
export const viewToken = 'test-only-view-4dff69c35e914010'
export const taxKey = Buffer.alloc(32, 51).toString('base64')
const wrangler = './node_modules/.bin/wrangler'
const localEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false' }

function unusedPort() {
	const socket = createServer()
	return new Promise((resolve, reject) => {
		socket.once('error', reject)
		socket.listen(0, '127.0.0.1', () => {
			const { port } = socket.address()
			socket.close((error) => error ? reject(error) : resolve(port))
		})
	})
}

/**
 * A Wrangler configuration of the Worker with no bucket for documents, in
 * `directory`. Its paths point at this repository.
 */
export async function configWithoutDocuments(directory) {
	const { r2_buckets: _buckets, build: _build, assets, ...base } = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, ''))
	const path = join(directory, 'wrangler-no-documents.json')
	await writeFile(path, JSON.stringify({
		...base,
		$schema: undefined,
		main: resolve(base.main),
		d1_databases: base.d1_databases.map((database) => ({ ...database, migrations_dir: resolve(database.migrations_dir) })),
		// The browser app, when a test before this one built it.
		...(existsSync(assets.directory) ? { assets: { ...assets, directory: resolve(assets.directory) } } : {}),
	}))
	return path
}

/** LEDGER_TEST_NO_DOCUMENTS=1 runs each test on a Worker with no bucket, as a deployment from before document storage. */
export const documentsByDefault = !globalThis.process.env.LEDGER_TEST_NO_DOCUMENTS

/**
 * Starts the Worker. `storage` runs it on the database of an earlier Worker,
 * `ownerToken` gives it another owner token, `withTaxKey: false` leaves
 * LEDGER_TAX_KEY out, `documents: false` leaves the DOCUMENTS bucket out,
 * and `script` runs another entry. `stop` ends it before the test ends.
 */
export async function startWorker(t, { storage: given, ownerToken = agentToken, withTaxKey = true, documents = documentsByDefault, script } = {}) {
	const storage = given ?? await mkdtemp(join(tmpdir(), 'build-plus-ledger-export-test-'))
	const port = await unusedPort()
	const config = documents ? [] : ['--config', await configWithoutDocuments(storage)]
	const migration = spawnSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', storage, ...config], { env: localEnv, encoding: 'utf8' })
	assert.equal(migration.status, 0, migration.stdout + migration.stderr)
	const process = spawn(wrangler, [
		'dev', ...(script ? [script] : []), ...config, '--ip', '127.0.0.1', '--port', String(port),
		'--persist-to', storage, '--show-interactive-dev-session', 'false',
		'--var', 'LEDGER_AGENT_TOKEN:' + ownerToken,
		'--var', 'LEDGER_VIEW_TOKEN:' + viewToken,
		...(withTaxKey ? ['--var', 'LEDGER_TAX_KEY:' + taxKey] : []),
	], { env: localEnv, stdio: ['ignore', 'pipe', 'pipe'] })
	let logs = ''
	process.stdout.on('data', (data) => { logs += data })
	process.stderr.on('data', (data) => { logs += data })
	const exited = new Promise((resolve) => process.once('close', resolve))
	const stop = async () => {
		if (process.exitCode === null && process.signalCode === null) {
			process.kill('SIGTERM')
			await Promise.race([exited, delay(3000, undefined, { ref: false })])
			if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL')
		}
	}
	t.after(async () => {
		await stop()
		// The Worker that made the storage removes it.
		if (!given) await rm(storage, { recursive: true, force: true })
	})
	const url = 'http://127.0.0.1:' + port
	for (let attempt = 0; attempt < 100; attempt++) {
		if (process.exitCode !== null) break
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(300) })
			if (response.ok) return { url, storage, stop, logs: () => logs }
		} catch {
			// Workers may need time to start the local runtime.
		}
		await delay(150)
	}
	assert.fail('Wrangler did not start.\n' + logs)
}

/** The SQLite file of the local D1 database of the Worker. */
export async function databaseFile(storage) {
	const directory = join(storage, 'v3', 'd1', 'miniflare-D1DatabaseObject')
	const files = (await readdir(directory)).filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite')
	assert.equal(files.length, 1, 'Expected one local D1 database file.')
	return join(directory, files[0])
}

/**
 * The keys of the objects in the local R2 bucket of the Worker. The local
 * runtime keeps them in a SQLite file. A blob file is no object: a put that
 * failed its checksum leaves one behind.
 */
export async function bucketFiles(storage) {
	const directory = join(storage, 'v3', 'r2', 'miniflare-R2BucketObject')
	if (!existsSync(directory)) return []
	const keys = []
	for (const name of (await readdir(directory)).filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite')) {
		const db = new DatabaseSync(join(directory, name), { timeout: 5000 })
		try {
			keys.push(...db.prepare('SELECT key FROM _mf_objects ORDER BY key').all().map(({ key }) => key))
		} finally {
			db.close()
		}
	}
	return keys
}

/** An MCP client with the token of one person or agent. `call` fails on a tool error. */
export async function connect(t, url, token) {
	const mcp = new Client({ name: 'ledger-export-test', version: '0.1.0' })
	await mcp.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
		requestInit: { headers: { Authorization: 'Bearer ' + token } },
	}))
	t.after(() => mcp.close())
	return {
		async call(name, args = {}) {
			const result = await mcp.callTool({ name, arguments: args })
			assert.equal(Boolean(result.isError), false, name + ': ' + result.content[0]?.text)
			return result.structuredContent.result
		},
		async refused(name, args, expected) {
			const result = await mcp.callTool({ name, arguments: args })
			assert.equal(result.isError, true, name + ' was accepted: ' + result.content[0]?.text)
			assert.match(result.content[0].text, expected)
			return result.content[0].text
		},
	}
}

/** Changes the local R2 bucket behind the Worker, as a person with the Cloudflare account could change a real one. */
export async function tamperBucket(storage, use) {
	const directory = join(storage, 'v3', 'r2', 'miniflare-R2BucketObject')
	const [name] = (await readdir(directory)).filter((file) => file.endsWith('.sqlite') && file !== 'metadata.sqlite')
	const db = new DatabaseSync(join(directory, name), { timeout: 5000 })
	try {
		return use(db)
	} finally {
		db.close()
	}
}
