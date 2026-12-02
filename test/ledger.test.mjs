import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { checkScenarioDocument } from './accounting-scenarios.mjs'
import { beanCheck, beanCheckCommand, beancountLedger } from './beancount.mjs'
import { acceptInvite, Authenticator, cookieOf, enrollSession, ownerSession, passkeySignIn, personSession, postJson } from './webauthn.mjs'
import { configWithoutDocuments, connect as connectWorker, documentsByDefault } from './worker.mjs'

const agentToken = 'test-only-agent-58c9a91059d44c16'
const taxKey = Buffer.alloc(32, 51).toString('base64')
const wrangler = './node_modules/.bin/wrangler'
const localEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false' }
const updateDocuments = process.env.UPDATE_SCENARIOS === '1'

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

/** Starts the Worker on a new local database. `script` runs another entry, such as test/count-queries.ts. */
async function startWorker(t, { withTaxKey = true, script, testMail = true } = {}) {
	const storage = await mkdtemp(join(tmpdir(), 'build-plus-ledger-test-'))
	const port = await unusedPort()
	// LEDGER_TEST_NO_DOCUMENTS=1 runs the Worker with no bucket for documents.
	const config = documentsByDefault ? [] : ['--config', await configWithoutDocuments(storage)]
	const migration = spawnSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', storage, ...config], { env: localEnv, encoding: 'utf8' })
	assert.equal(migration.status, 0, migration.stdout + migration.stderr)
	const process = spawn(wrangler, [
		'dev', ...(script ? [script] : []), ...config, '--ip', '127.0.0.1', '--port', String(port),
		'--persist-to', storage, '--show-interactive-dev-session', 'false',
		'--var', 'LEDGER_AGENT_TOKEN:' + agentToken,
		// A test run keeps each email of the Books in the test_mail table.
		...(testMail ? ['--var', 'LEDGER_TEST_MAIL:1'] : []),
		...(withTaxKey ? ['--var', 'LEDGER_TAX_KEY:' + taxKey] : []),
	], { env: localEnv, stdio: ['ignore', 'pipe', 'pipe'] })
	let logs = ''
	process.stdout.on('data', (data) => { logs += data })
	process.stderr.on('data', (data) => { logs += data })
	const exited = new Promise((resolve) => process.once('close', resolve))
	t.after(async () => {
		if (process.exitCode === null) {
			process.kill('SIGTERM')
			await Promise.race([exited, delay(3000, undefined, { ref: false })])
			if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL')
		}
		await rm(storage, { recursive: true, force: true })
	})
	const url = 'http://127.0.0.1:' + port
	for (let attempt = 0; attempt < 100; attempt++) {
		if (process.exitCode !== null) break
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(300) })
			if (response.ok) return { url, storage }
		} catch {
			// Workers may need time to start the local runtime.
		}
		await delay(150)
	}
	assert.fail('Wrangler did not start.\n' + logs)
}

/** The SQLite file of the local D1 database of the Worker. */
async function databaseFile(storage) {
	const directory = join(storage, 'v3', 'd1', 'miniflare-D1DatabaseObject')
	const files = (await readdir(directory)).filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite')
	assert.equal(files.length, 1, 'Expected one local D1 database file.')
	return join(directory, files[0])
}

function account(id, name, classification, normalBalance) {
	return { id, name, classification, normalBalance }
}

const accounts = [
	account('cash', 'Checking', 'asset', 'debit'),
	account('receivables', 'Customer Balances', 'asset', 'debit'),
	account('payables', 'Supplier Balances', 'liability', 'credit'),
	account('sales-tax', 'Tax Payable', 'liability', 'credit'),
	account('capital', 'Contributed Capital', 'equity', 'credit'),
	account('sales', 'Service Revenue', 'revenue', 'credit'),
	account('supplies', 'Office Expense', 'expense', 'debit'),
	account('adjustments', 'Expense Credits', 'expense', 'credit'),
	account('trade-payables', 'Bills Payable', 'liability', 'credit'),
	account('customer-credits', 'Customer Credits', 'liability', 'credit'),
	account('bad-debt', 'Bad Debt Expense', 'expense', 'debit'),
]
const coding = { project: 'Office' }

function line(accountId, amount, lineCoding) {
	return { accountId, amount, coding: lineCoding }
}

/** The D1 export of the database of a Worker: one SQL file with the schema, the triggers, and each row. */
async function exportSql(storage) {
	const project = join(storage, 'export')
	await mkdir(join(project, '.wrangler'), { recursive: true })
	await symlink(storage, join(project, '.wrangler', 'state'))
	const config = join(project, 'wrangler.json')
	await writeFile(config, JSON.stringify({
		name: 'ledger-export', compatibility_date: '2026-11-29',
		d1_databases: [{ binding: 'DB', database_name: 'build-plus-ledger' }],
	}))
	const file = join(storage, 'backup.sql')
	const exported = spawnSync(wrangler, ['d1', 'export', 'DB', '--local', '--config', config, '--output', file], { env: localEnv, encoding: 'utf8' })
	assert.equal(exported.status, 0, exported.stdout + exported.stderr)
	return readFile(file, 'utf8')
}

/**
 * The rulebook of a second set of Books: a custom scenario holds a treatment
 * that the owner confirmed, and a statement rule checks each statement row
 * against it. These Books are synthetic and apart from the Books of the test
 * below, so its Journal and its Beancount file stay as they are. The result
 * goes in the scenario document.
 */
async function scenarioRulebook(t) {
	// This Worker counts the D1 statements of each request.
	const { url, storage } = await startWorker(t, { script: 'test/count-queries.ts' })
	async function connect(token) {
		const mcp = new Client({ name: 'ledger-rulebook-test', version: '0.1.0' })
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
	const owner = await connect(agentToken)
	await owner.call('configure_books', {
		name: 'Rulebook Studio', currency: 'USD', timeZone: 'UTC',
		accounts: [
			account('checking', 'Operating Checking', 'asset', 'debit'),
			account('capital', 'Member Capital', 'equity', 'credit'),
			account('guaranteed-payments', 'Guaranteed Payments', 'expense', 'debit'),
			account('supplies', 'Office Supplies', 'expense', 'debit'),
			account('software', 'Software', 'expense', 'debit'),
		],
	})
	const grant = (name, kind, role) => owner.call('grant_access', { name, kind, role })
	const grants = {
		accountant: await grant('Agent of the owner', 'agent', 'accountant'),
		viewer: await grant('Outside accountant', 'person', 'viewer'),
	}
	const agent = await connect(grants.accountant.token)
	const viewer = await connect(grants.viewer.token)

	const rulebook = { statementRows: [], entries: [], references: [], runs: [], refusals: [], guards: [], close: null }
	const refuse = async (who, action, name, args, expected) => {
		rulebook.refusals.push([action, await who.refused(name, args, expected)])
	}
	const mapping = { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } }
	const statement = (rows) => ({ accountId: 'checking', mapping, csv: 'Date,Details,Amount\n' + rows.map((row) => row.join(',')).join('\n') })
	const id = 'member-transfers'
	const rule = {
		kind: 'statement_rule', label: 'Each transfer to the account ending 3495 is a guaranteed payment',
		accountId: 'checking', match: { descriptionIncludes: ['chk 3495'] }, allowedAccountIds: ['guaranteed-payments'], minRows: 2,
	}
	const scenario = {
		id,
		title: 'Transfers to the member are guaranteed payments',
		rule: 'Transfers to the account ending 3495 are guaranteed payments to the member.',
		rationale: 'The operating agreement pays the member a fixed amount each month for services. It is not a draw of capital.',
		confirmedBy: 'Dana Whitfield',
		confirmedOn: '2026-02-02',
		tags: ['classification', 'member'],
		checks: [
			rule,
			{ kind: 'account_activity', label: 'Guaranteed payments of January', accountId: 'guaranteed-payments', from: '2026-01-01', to: '2026-01-31', expected: '200000' },
			{ kind: 'account_balance', label: 'Checking agrees with the January statement', accountId: 'checking', asOf: '2026-01-31', expected: '295000' },
		],
	}
	/** Runs the scenario, checks the result of each check, and keeps a row for the document. */
	async function run(step, expected, who = viewer) {
		const result = await who.call('run_accounting_scenarios', { id })
		assert.deepEqual(result.results.map(({ passed }) => passed), expected, step)
		assert.equal(result.passed, expected.every(Boolean), step)
		rulebook.runs.push({ step, result })
		return result
	}
	let january, wrongEntryId

	await t.test('A scenario keeps the rule, its confirmation, and its checks', async () => {
		// The January statement. The agent sends the second transfer to Office Supplies by mistake.
		const rows = [
			['2026-01-05', 'Member contribution', '5000.00', 'capital'],
			['2026-01-15', 'Online transfer to CHK 3495', '-1000.00', 'guaranteed-payments'],
			['2026-01-20', 'ONLINE TRANSFER TO CHK 3495', '-1000.00', 'supplies'],
			['2026-01-25', 'Cloud Host subscription', '-50.00', 'software'],
		]
		january = await agent.call('import_bank_csv', {
			...statement(rows.map((row) => row.slice(0, 3))), mode: 'post',
			rows: rows.map(([, , , offsetAccountId], index) => ({ rowNumber: index + 2, offsetAccountId })),
		})
		assert.deepEqual(january.rows.map(({ status }) => status), ['posted', 'posted', 'posted', 'posted'])
		// No scenario has a rule yet, so the import names none.
		assert.equal(january.scenarioRuns, undefined)
		wrongEntryId = january.rows[2].journalEntryId
		rulebook.statementRows.push(...rows.map(([date, description, amount, accountId]) => [date, description, amount.replace('.', ''), accountId]))

		// A scenario saved with the fields of the first release stays valid, and takes the new fields later.
		const plain = await agent.call('upsert_accounting_scenario', {
			id: 'january-software', title: 'Software cost of January',
			checks: [{ kind: 'profit_and_loss', from: '2026-01-01', to: '2026-01-31', metric: 'expenses', expected: '205000' }],
		})
		assert.deepEqual([plain.revision, plain.tags, plain.rule, plain.confirmedBy, plain.checks[0].label], [1, [], undefined, undefined, undefined])

		await viewer.refused('upsert_accounting_scenario', scenario, /role accountant/)
		await agent.refused('upsert_accounting_scenario', { ...scenario, confirmedOn: undefined }, /Give confirmedBy with confirmedOn/)
		await refuse(agent, 'Save a statement rule that names an account outside the chart', 'upsert_accounting_scenario',
			{ ...scenario, checks: [{ ...rule, allowedAccountIds: ['guaranteed-payment'] }] }, /has no account guaranteed-payment\./)
		const saved = await agent.call('upsert_accounting_scenario', scenario)
		assert.deepEqual(
			[saved.revision, saved.rule, saved.rationale, saved.confirmedBy, saved.confirmedOn, saved.tags, saved.updatedBy],
			[1, scenario.rule, scenario.rationale, 'Dana Whitfield', '2026-02-02', ['classification', 'member'], grants.accountant.grant.id],
		)
		assert.deepEqual(saved.checks, scenario.checks)
		// The same definition again changes nothing.
		assert.equal((await agent.call('upsert_accounting_scenario', scenario)).revision, 1)
		assert.deepEqual((await viewer.call('list_accounting_scenarios')).scenarios.map(({ id: listed, tags, revision }) => [listed, tags, revision]),
			[['january-software', [], 1], [id, ['classification', 'member'], 1]])
	})

	await t.test('A statement rule fails for a row sent to another account and passes after a reclass', async () => {
		// The rule finds both transfers in any case, and the one in Office Supplies breaks it.
		const first = await run('The second transfer is in Office Supplies', [false, false, true])
		assert.deepEqual(first.results[0].actual, { rows: 2, violations: 1, violatingRows: [{
			bankDate: '2026-01-20', description: 'ONLINE TRANSFER TO CHK 3495', amount: '-100000', entryId: wrongEntryId,
			sequence: 3, counterparts: [{ accountId: 'supplies', amount: '100000' }],
		}] })
		assert.equal(first.results[1].actual, '100000')

		// The corrective entry names the imported entry, which stays in place.
		const reclass = (more) => ({
			postingDate: '2026-01-31', idempotencyKey: 'reclass-january-transfer', memo: 'Move the transfer of January 20 to Guaranteed Payments',
			source: { type: 'reclass', id: wrongEntryId },
			lines: [line('guaranteed-payments', '100000'), line('supplies', '-100000')], ...more,
		})
		await refuse(agent, 'Post a reclass that names no posted entry', 'post_journal_entry',
			reclass({ source: { type: 'reclass', id: 'missing-entry' } }), /not a posted Journal Entry/)
		await refuse(agent, 'Post a reclass dated before the entry that it corrects', 'post_journal_entry',
			reclass({ postingDate: '2026-01-19' }), /on or after the date of the entry that it corrects, 2026-01-20/)
		const moved = await agent.call('post_journal_entry', reclass())
		assert.deepEqual(moved.source, { type: 'reclass', id: wrongEntryId })
		assert.deepEqual(moved.lines.map(({ source }) => source), [moved.source, moved.source])
		const original = await viewer.call('get_journal_entry', { entryId: wrongEntryId })
		assert.deepEqual(original.reclassedBy, [{ id: moved.id, sequence: moved.sequence, postingDate: '2026-01-31' }])
		assert.equal(original.reversedByEntryId, null)
		assert.deepEqual(moved.reclassedBy, [])
		rulebook.entries.push(
			{ title: 'The transfer of January 20 as imported', explanation: 'The agent sends the row to Office Supplies. The statement rule lists the row.', entry: original },
			{ title: 'Move the transfer to Guaranteed Payments', explanation: 'The corrective entry has the source reclass and names the imported entry, which stays in place.', entry: moved },
		)
		rulebook.references.push([wrongEntryId, 'of Entry ' + original.sequence], [original.source.id, 'row 4'])
		await run('After the reclass', [true, true, true])
		// The browser shows the link on the first entry.
		const { cookie } = await personSession(url, owner.call, { name: 'Reader of the entry' })
		const read = async (entryId) => (await fetch(url + '/ledger/api/entries/' + entryId, { headers: { Cookie: cookie } })).json()
		assert.deepEqual((await read(wrongEntryId)).reclassedBy, [{ id: moved.id, sequence: moved.sequence, postingDate: '2026-01-31' }])
		assert.deepEqual((await read(moved.id)).document, { kind: 'reclass', id: wrongEntryId, label: String(original.sequence) })

		// A reversal of the reclass takes the row back to Office Supplies, and a new reclass moves it again.
		const undone = await agent.call('reverse_journal_entry', { entryId: moved.id, postingDate: '2026-01-31', idempotencyKey: 'undo-reclass' })
		assert.deepEqual((await viewer.call('run_accounting_scenario', { id })).results.map(({ passed }) => passed), [false, false, true])
		// One corrective entry can name the imported entry on its lines only. The rule counts those lines and no other line of it.
		const onLines = await agent.call('post_journal_entry', {
			postingDate: '2026-01-31', idempotencyKey: 'reclass-january-transfer-on-lines', memo: 'Move the transfer of January 20 and a software cost',
			lines: [
				{ ...line('guaranteed-payments', '100000'), source: { type: 'reclass', id: wrongEntryId } },
				{ ...line('supplies', '-100000'), source: { type: 'reclass', id: wrongEntryId } },
				line('software', '700'), line('supplies', '-700'),
			],
		})
		assert.equal(onLines.source, null)
		assert.deepEqual((await viewer.call('run_accounting_scenario', { id })).results.map(({ passed }) => passed), [true, true, true])
		// The first entry lists each corrective entry, with or without a reversal.
		assert.deepEqual((await viewer.call('get_journal_entry', { entryId: wrongEntryId })).reclassedBy.map((entry) => entry.id), [moved.id, onLines.id])
		// Its reversal takes the row back again.
		await agent.call('reverse_journal_entry', { entryId: onLines.id, postingDate: '2026-01-31', idempotencyKey: 'undo-reclass-on-lines' })
		const back = await viewer.call('run_accounting_scenario', { id })
		assert.deepEqual(back.results.map(({ passed }) => passed), [false, false, true])
		assert.deepEqual(back.results[0].actual.violatingRows[0].counterparts, [{ accountId: 'supplies', amount: '100000' }])
		await agent.call('post_journal_entry', reclass({ idempotencyKey: 'reclass-january-transfer-again' }))
		assert.deepEqual((await viewer.call('run_accounting_scenario', { id })).results.map(({ passed }) => passed), [true, true, true])
		void undone
	})

	await t.test('An import refuses a row outside a statement rule unless the request accepts the mismatch', async () => {
		const february = statement([['2026-02-10', 'Online transfer to CHK 3495', '-500.00'], ['2026-02-12', 'Online Transfer to Chk 3495', '-700.00'], ['2026-02-14', 'Paper and toner', '-30.00']])
		// The preview names the scenario and its accounts for each row of the rule, and for no other row.
		const preview = await viewer.call('import_bank_csv', { ...february, mode: 'preview' })
		const named = [{ scenarioId: id, title: scenario.title, allowedAccountIds: ['guaranteed-payments'] }]
		assert.deepEqual(preview.rows.map(({ scenarioRules }) => scenarioRules), [named, named, undefined])
		const post = (rows) => agent.call('import_bank_csv', { ...february, mode: 'post', rows })
		const stopped = await post([{ rowNumber: 2, offsetAccountId: 'supplies' }, { rowNumber: 4, offsetAccountId: 'supplies' }])
		assert.deepEqual(stopped.rows.map(({ status }) => status), ['needs_review', 'posted'])
		assert.match(stopped.rows[0].error, /scenario member-transfers sends this row to guaranteed-payments, not supplies/)
		assert.deepEqual(stopped.rows[0].scenarioRules, named)
		// Only a row of a rule that posted runs the scenario.
		assert.equal(stopped.scenarioRuns, undefined)
		rulebook.refusals.push(['Import the transfer of February 10 to Office Supplies', stopped.rows[0].error])
		// Another scenario ID does not accept the mismatch.
		assert.equal((await post([{ rowNumber: 2, offsetAccountId: 'supplies', acceptScenarioMismatch: 'january-software' }])).rows[0].status, 'needs_review')
		const accepted = await post([{ rowNumber: 2, offsetAccountId: 'supplies', acceptScenarioMismatch: id }, { rowNumber: 3, offsetAccountId: 'guaranteed-payments' }])
		assert.deepEqual(accepted.rows.map(({ status }) => status), ['posted', 'posted'])
		// The scenario runs after the post, and its run is recorded.
		assert.deepEqual(accepted.scenarioRuns.map(({ id: ran, passed, failedChecks }) => [ran, passed, failedChecks.map(({ index, kind }) => [index, kind])]),
			[[id, false, [[0, 'statement_rule']]]])
		rulebook.statementRows.push(
			['2026-02-10', 'Online transfer to CHK 3495', '-50000', 'supplies'],
			['2026-02-12', 'Online Transfer to Chk 3495', '-70000', 'guaranteed-payments'],
			['2026-02-14', 'Paper and toner', '-3000', 'supplies'],
		)
		// The rule covers a row that is imported after it was saved.
		const later = await run('A later transfer is imported to Office Supplies', [false, true, true])
		assert.deepEqual([later.results[0].actual.rows, later.results[0].actual.violatingRows.map(({ bankDate }) => bankDate)], [4, ['2026-02-10']])
		rulebook.februaryEntryId = accepted.rows[0].journalEntryId
	})

	await t.test('A failed scenario stops a close, and an accepted close records it', async () => {
		const review = (await agent.call('get_close_status', { periodEnd: '2026-01-31' })).review
		const scenariosCheck = review.checks.find(({ check }) => check === 'scenarios_pass')
		assert.deepEqual([scenariosCheck.severity, scenariosCheck.passed, scenariosCheck.count, scenariosCheck.amount, scenariosCheck.scenarioIds, scenariosCheck.ruleKeys], ['blocking', false, 1, '0', [id], [id + '/#0']])
		assert.equal(scenariosCheck.items.length, 1)
		assert.equal(review.checksPass, false)
		await refuse(agent, 'Close January while a scenario fails', 'close_period', { periodEnd: '2026-01-31' }, /These checks failed: scenarios_pass/)
		const count = async () => (await database((db) => db.prepare("SELECT COUNT(*) AS runs FROM accounting_scenario_runs WHERE started_by = 'close'").get())).runs
		// A close that is refused, and a review of a close, record no run.
		assert.equal(await count(), 0)
		const closed = await agent.call('close_period', { periodEnd: '2026-01-31', acceptFailedChecks: true, note: 'The owner moves the February transfer next week' })
		const closedScenarios = closed.checks.find(({ check }) => check === 'scenarios_pass')
		assert.deepEqual([closedScenarios.severity, closedScenarios.passed, closedScenarios.count, closedScenarios.amount, closedScenarios.scenarioIds, closedScenarios.ruleKeys], ['blocking', false, 1, '0', [id], [id + '/#0']])
		// Each scenario keeps the run of the close.
		assert.deepEqual(await database((db) => db.prepare(`
			SELECT scenario_id AS scenario, revision, ran_by AS ranBy, passed, ran_at = (SELECT closed_at FROM period_closes) AS atClose
			FROM accounting_scenario_runs WHERE started_by = 'close' ORDER BY scenario_id
		`).all().map((row) => ({ ...row }))), [
			{ scenario: 'january-software', revision: 1, ranBy: grants.accountant.grant.id, passed: 1, atClose: 1 },
			{ scenario: id, revision: 1, ranBy: grants.accountant.grant.id, passed: 0, atClose: 1 },
		])
		rulebook.close = closed

		// The agent moves the transfer of February with a reclass, and February closes with each scenario passing.
		const moved = await agent.call('post_journal_entry', {
			postingDate: '2026-02-10', idempotencyKey: 'reclass-february-transfer', memo: 'Move the transfer of February 10 to Guaranteed Payments',
			source: { type: 'reclass', id: rulebook.februaryEntryId },
			lines: [line('guaranteed-payments', '50000'), line('supplies', '-50000')],
		})
		assert.equal(moved.sequence > 0, true)
		await run('After the reclass of the later transfer', [true, true, true])
		const february = await agent.call('close_period', { periodEnd: '2026-02-28' })
		assert.deepEqual(february.checks.find(({ check }) => check === 'scenarios_pass'), { check: 'scenarios_pass', severity: 'blocking', passed: true, count: 0, amount: '0', scenarioIds: [] })
		assert.equal(await count(), 4)
	})

	await t.test('Each save of a scenario keeps its revision, and a rule fails with too few rows', async () => {
		// The owner expects at least ten transfers by now. The rule has four rows, so it fails with no row outside it.
		const strict = { ...scenario, confirmedOn: '2026-03-02', checks: [{ ...rule, minRows: 10 }, ...scenario.checks.slice(1)] }
		await agent.refused('upsert_accounting_scenario', strict, /current revision/)
		assert.equal((await agent.call('upsert_accounting_scenario', { ...strict, expectedRevision: 1 })).revision, 2)
		const few = await run('The rule asks for at least ten rows', [false, true, true])
		assert.deepEqual(few.results[0].actual, { rows: 4, violations: 0, violatingRows: [] })
		assert.equal((await agent.call('upsert_accounting_scenario', { ...scenario, confirmedOn: '2026-03-02', expectedRevision: 2 })).revision, 3)
		await run('The rule asks for at least two rows again', [true, true, true])

		// One call runs each scenario and records each run.
		await viewer.refused('run_accounting_scenarios', { id: 'missing-scenario' }, /scenario not found/)
		const all = await viewer.call('run_accounting_scenarios')
		assert.deepEqual([all.scenarioCount, all.passedCount, all.failedScenarioIds], [2, 2, []])
		assert.deepEqual(all.scenarios.map(({ id: ran, revision, passed, failedChecks }) => [ran, revision, passed, failedChecks]),
			[['january-software', 1, true, []], [id, 3, true, []]])
		assert.deepEqual(await database((db) => db.prepare(`
			SELECT started_by AS startedBy, COUNT(*) AS runs FROM accounting_scenario_runs GROUP BY started_by ORDER BY started_by
		`).all().map((row) => ({ ...row }))), [{ startedBy: 'close', runs: 4 }, { startedBy: 'import', runs: 1 }, { startedBy: 'mcp', runs: 12 }])
		// The change log names what each save changed.
		const changes = (await viewer.call('list_changes', { entityType: 'accounting_scenario', entityId: id })).changes
		assert.deepEqual(changes.map(({ action, before }) => [action, before && Object.keys(before).sort()]),
			[['update', ['checks', 'revision']], ['update', ['checks', 'confirmedOn', 'revision']], ['create', null]])
		assert.deepEqual([changes.at(-1).after.rule, changes.at(-1).after.tags], [scenario.rule, ['classification', 'member']])
	})

	await t.test('The Scenarios page lists each rule with its latest run, and records a check only when asked', async () => {
		// The page and its reads need a session. Sign-in opens the page.
		const signedOut = await fetch(url + '/ledger/scenarios/' + id)
		assert.equal(signedOut.status, 200)
		const form = await signedOut.text()
		assert.match(form, new RegExp('data-next="/ledger/scenarios/' + id + '"'))
		assert.equal(form.includes(scenario.title), false)
		assert.equal((await (await fetch(url + '/ledger/scenarios.md')).text()).includes(scenario.title), false)
		assert.equal((await fetch(url + '/ledger/api/scenarios')).status, 401)
		assert.equal((await postJson(url, '/ledger/api/scenario-checks')).status, 401)
		// The outside accountant has a viewer grant with a token. The token opens the browser once, to
		// register a passkey. The passkey then signs in to the grant and opens the page that was asked for.
		const outside = await enrollSession(url, grants.viewer.token, { name: 'Outside accountant' })
		// The address of the earlier page still opens after sign-in. The app sends it to the scenario.
		const login = await passkeySignIn(url, outside.authenticator, { next: '/ledger/scenarios?scenario=' + id })
		assert.equal(login.next, '/ledger/scenarios?scenario=' + id)
		const cookie = login.cookie
		const get = (path) => fetch(url + path, { headers: { Cookie: cookie } })
		/** A read of the page, with the number of D1 statements that it ran. */
		const read = async (path, status = 200) => {
			const response = await get('/ledger/api/' + path)
			assert.equal(response.status, status, path)
			return { body: await response.json(), statements: Number(response.headers.get('x-d1-statements')) }
		}
		/** A check from the page: a POST of this origin with the session. */
		const check = async (path, status = 200) => {
			const response = await postJson(url, '/ledger/api/scenario-checks' + path, {}, { cookie })
			assert.equal(response.status, status, path)
			return { body: await response.json(), statements: Number(response.headers.get('x-d1-statements')) }
		}
		const tableCounts = () => database((db) => Object.fromEntries(
			db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all()
				.map(({ name }) => [name, db.prepare(`SELECT COUNT(*) AS rows FROM "${name}"`).get().rows])))
		const before = await tableCounts()
		assert.equal(before.accounting_scenario_revisions, 4)

		// The page is the app, at the list and at one scenario.
		for (const path of ['/ledger/scenarios', '/ledger/scenarios/' + id]) {
			const page = await get(path)
			assert.equal(page.status, 200, path)
			assert.match(await page.text(), /<div id="root">/)
		}

		// The list runs no check: the session and one statement, however many checks the scenarios have.
		const list = await read('scenarios')
		assert.equal(list.statements, 2)
		assert.deepEqual(list.body.scenarios.map(({ id: listed, title, tags, revision, checkCount }) => [listed, title, tags, revision, checkCount]), [
			['january-software', 'Software cost of January', [], 1, 1],
			[id, scenario.title, ['classification', 'member'], 3, scenario.checks.length],
		])
		// Each row has the latest recorded run of a tool, a close, or an import.
		const latest = list.body.scenarios.find((row) => row.id === id).lastRun
		assert.deepEqual([latest.startedBy, latest.revision, latest.passed, latest.failedChecks, latest.ranBy], ['mcp', 3, true, 0, 'Outside accountant'])

		// One scenario: its rule, its checks with the results of its latest run, its revisions, and its runs.
		const { body: one, statements: oneStatements } = await read('scenarios/' + id)
		assert.ok(oneStatements <= 8, 'The details ran ' + oneStatements + ' D1 statements.')
		assert.deepEqual([one.rule, one.rationale, one.confirmedBy, one.confirmedOn, one.revision, one.updatedBy], [scenario.rule, scenario.rationale, 'Dana Whitfield', '2026-03-02', 3, 'Agent of the owner'])
		assert.deepEqual([one.resultsOf.startedBy, one.resultsOf.revision, one.resultsOf.passed], ['mcp', 3, true])
		assert.deepEqual(one.checks.map(({ label, passed }) => [label, passed]), [
			[rule.label, true], ['Guaranteed payments of January', true], ['Checking agrees with the January statement', true],
		])
		assert.deepEqual(one.checks[0].expected, ['Other side in Guaranteed Payments', 'At least 2 rows'])
		assert.deepEqual(one.checks[0].actual, ['4 rows', '0 outside the rule'])
		assert.deepEqual(one.revisions.map(({ revision, changed }) => [revision, changed]), [[3, ['checks']], [2, ['confirmed on', 'checks']], [1, null]])
		assert.deepEqual([...new Set(one.runs.map(({ startedBy }) => startedBy))].sort(), ['close', 'import', 'mcp'])
		assert.equal((await read('scenarios/no-such-scenario', 404)).body.error, 'The Books have no scenario no-such-scenario.')

		// No read of the list or of a scenario wrote a row.
		assert.deepEqual(await tableCounts(), before)

		// A check runs only when the reader asks. It checks each scenario against the Journal now and
		// records each run with the grant of the person, so the list shows it after a reload.
		assert.equal((await fetch(url + '/ledger/api/scenario-checks', { headers: { Cookie: cookie } })).status, 404)
		assert.equal((await postJson(url, '/ledger/api/scenario-checks', {}, { cookie, origin: 'https://example.com' })).status, 403)
		const checked = await check('')
		// It costs a few D1 statements and about one for each check, so Books with many checks stay within the limit of a request.
		assert.ok(checked.statements <= 14, 'The check ran ' + checked.statements + ' D1 statements.')
		assert.deepEqual(checked.body.scenarios.map(({ id: ran, revision, passed, failedChecks }) => [ran, revision, passed, failedChecks]), [['january-software', 1, true, 0], [id, 3, true, 0]])
		assert.deepEqual(checked.body.scenarios[1].checks, one.checks)
		assert.deepEqual((await check('/' + id)).body.scenarios.map(({ id: ran }) => ran), [id])
		assert.equal((await check('/no-such-scenario', 404)).body.error, 'The Books have no scenario no-such-scenario.')
		assert.equal((await tableCounts()).accounting_scenario_runs, before.accounting_scenario_runs + 3)
		const recheck = await read('scenarios')
		assert.deepEqual(recheck.body.scenarios.map(({ lastRun }) => [lastRun.startedBy, lastRun.ranBy, lastRun.passed]), [['browser', 'Outside accountant', true], ['browser', 'Outside accountant', true]])
		const rechecked = (await read('scenarios/' + id)).body
		assert.deepEqual([rechecked.resultsOf.startedBy, rechecked.runs[0].startedBy, rechecked.checks], ['browser', 'browser', one.checks])
		const counted = await tableCounts()

		// The Markdown file has the same checks and results as the page, and writes nothing.
		const file = await get('/ledger/scenarios.md')
		assert.match(file.headers.get('content-type'), /^text\/markdown/)
		const markdown = await file.text()
		assert.match(markdown, /^# Scenarios of Rulebook Studio\n/)
		assert.match(markdown, /Checked against the Journal on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\./)
		assert.equal(markdown.includes('**2 of 2 scenarios pass.**'), true)
		const checksOfFile = (text) => text.split('\n').filter((row) => /^\| (?!Check \||Bank date \||Item key \||---|Revision \||Run \|)/.test(row))
			.map((row) => row.slice(2, -2).split(' | '))
		const checksOfPage = (checks) => checks.scenarios.flatMap(({ checks: rows }) => rows.map((row) =>
			[row.label, row.kind, row.severity, [...row.expected, ...(row.code ?? [])].join('; '), row.actual.join('; '), row.passed ? 'Pass' : 'Fail']))
		// The file groups the scenarios by their first tag, and the check lists them by ID.
		const sorted = (rows) => rows.map((row) => row.join('\t')).sort()
		assert.deepEqual(sorted(checksOfFile(markdown)), sorted(checksOfPage(checked.body)))
		const bundled = await (await get('/ledger/scenarios.md?bundled=1')).text()
		assert.match(bundled, /^### Issue, collect, and reverse$/m)
		if (!updateDocuments) assert.match(bundled, /^### Accrue payroll across a period close$/m)
		const oneFile = await (await get('/ledger/scenarios.md?scenario=' + id)).text()
		for (const text of ['1 of 1 scenario passes', '## Revisions', 'Changed the confirmed on, checks', 'First revision', '## Recorded runs', 'Period close', 'Statement import', 'Outside accountant']) {
			assert.equal(oneFile.includes(text), true, text)
		}
		assert.equal((await get('/ledger/scenarios.md?scenario=no-such-scenario')).status, 404)
		// A request with another method is refused.
		assert.equal((await fetch(url + '/ledger/scenarios.md', { method: 'POST', headers: { Cookie: cookie, Origin: url } })).status, 405)
		assert.deepEqual(await tableCounts(), counted)

		// A failed rule lists its rows. The list still shows the latest recorded run, and a check shows the failure.
		const march = await agent.call('import_bank_csv', {
			...statement([['2026-03-05', 'Transfer to CHK 3495 <March>', '-250.00']]), mode: 'post',
			rows: [{ rowNumber: 2, offsetAccountId: 'software', acceptScenarioMismatch: [id] }],
		})
		assert.deepEqual(march.rows.map(({ status }) => status), ['posted'])
		const imported = await tableCounts()
		const afterImport = (await read('scenarios')).body.scenarios.find((row) => row.id === id).lastRun
		assert.deepEqual([afterImport.startedBy, afterImport.passed, afterImport.failedChecks], ['import', false, 1])
		const failing = (await check('/' + id)).body.scenarios[0]
		assert.deepEqual([failing.passed, failing.failedChecks], [false, 1])
		assert.deepEqual(failing.checks[0].violations, {
			count: 1,
			rows: [{ entryId: march.rows[0].journalEntryId, sequence: failing.checks[0].violations.rows[0].sequence, bankDate: '2026-03-05', description: 'Transfer to CHK 3495 <March>', amount: '-250.00', otherSide: 'Software 250.00' }],
		})
		const failingFile = await (await get('/ledger/scenarios.md')).text()
		assert.equal(failingFile.includes('| 2026-03-05 | Transfer to CHK 3495 <March> | -250.00 |'), true)

		// The check recorded its run, and the reads and the Markdown file wrote nothing.
		assert.deepEqual(await tableCounts(), { ...imported, accounting_scenario_runs: imported.accounting_scenario_runs + 1 })
		const failedRun = (await read('scenarios')).body.scenarios.find((row) => row.id === id).lastRun
		assert.deepEqual([failedRun.startedBy, failedRun.passed, failedRun.failedChecks], ['browser', false, 1])
		// The post of March added its entry, its statement row, the run of the rule, and the document of its CSV.
		const posted = { journal_entries: 0, journal_lines: 0, bank_import_rows: 0, accounting_scenario_runs: 0, documents: 0, document_links: 0 }
		assert.deepEqual({ ...imported, ...posted }, { ...before, ...posted })
	})

	await t.test('The database keeps each revision and each run of a scenario without the Worker', async () => {
		const attempts = [
			['Change the definition of a revision of a scenario', `UPDATE accounting_scenario_revisions SET definition = '{}'`, /scenario_revision_fixed/],
			['Delete the revisions of a scenario', 'DELETE FROM accounting_scenario_revisions', /scenario_revision_fixed/],
			['Add a revision that the scenario does not have', `INSERT INTO accounting_scenario_revisions (scenario_id, revision, definition, saved_at, saved_by) VALUES ('member-transfers', 9, '{}', '2026-03-01T00:00:00.000Z', 'root')`, /scenario_revision_invalid/],
			['Change a scenario and keep its revision number', `UPDATE accounting_scenarios SET title = 'Direct' WHERE id = 'member-transfers'`, /scenario_revision_invalid/],
			['Delete a scenario', `DELETE FROM accounting_scenarios WHERE id = 'member-transfers'`, /scenario_revision_fixed/],
			['Change the result of a recorded run', 'UPDATE accounting_scenario_runs SET passed = 1', /scenario_run_fixed/],
			['Delete the recorded runs', 'DELETE FROM accounting_scenario_runs', /scenario_run_fixed/],
			['Record a run as a grant with no access', `INSERT INTO accounting_scenario_runs (scenario_id, revision, ran_at, ran_by, started_by, passed, results) VALUES ('member-transfers', 1, '2026-03-01T00:00:00.000Z', 'nobody', 'mcp', 1, '[]')`, /scenario_run_actor_invalid|FOREIGN KEY constraint failed/],
			['Post a reclass that names no posted entry', `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, source_type, source_id) VALUES ('direct-reclass', '2026-03-10', 'direct-reclass', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', 'reclass', 'missing-entry'); INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount, source_type, source_id) VALUES ('direct-reclass-a', 'direct-reclass', 1, 'supplies', 100, 'reclass', 'missing-entry'), ('direct-reclass-b', 'direct-reclass', 2, 'software', -100, 'reclass', 'missing-entry'); UPDATE journal_entries SET posted = 1, sequence = (SELECT MAX(sequence) + 1 FROM journal_entries) WHERE id = 'direct-reclass'`, /reclass_target_invalid/],
		]
		await database((db) => {
			for (const [action, sql, expected] of attempts) {
				db.exec('BEGIN')
				let response = 'accepted'
				try {
					db.exec(sql)
				} catch (error) {
					response = error.message
				} finally {
					db.exec('ROLLBACK')
				}
				assert.match(response, expected, action)
				rulebook.guards.push([action, sql, response.match(expected)[0]])
			}
		})
		// The Worker still saves and runs after the attempts.
		assert.equal((await viewer.call('run_accounting_scenario', { id: 'january-software' })).passed, true)

		// A backup holds each scenario, revision, and run, and the restored database keeps them the same way.
		const restored = new DatabaseSync(':memory:')
		restored.exec(await exportSql(storage))
		const content = (db) => JSON.stringify([
			'SELECT * FROM accounting_scenarios ORDER BY id',
			'SELECT * FROM accounting_scenario_revisions ORDER BY scenario_id, revision',
			'SELECT * FROM accounting_scenario_runs ORDER BY id',
			"SELECT id, entity_id, action, before, after FROM change_log WHERE entity_type = 'accounting_scenario' ORDER BY id",
		].map((query) => db.prepare(query).all()))
		assert.equal(content(restored), await database(content))
		assert.equal(restored.prepare('SELECT COUNT(*) AS revisions FROM accounting_scenario_revisions').get().revisions, 4)
		assert.throws(() => restored.exec('DELETE FROM accounting_scenario_runs'), /scenario_run_fixed/)
		assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), [])
		restored.close()
	})

	/** Opens the D1 file of the Worker with SQLite for one read or one set of attempts. */
	async function database(use) {
		const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
		try {
			return use(db)
		} finally {
			db.close()
		}
	}
	return rulebook
}

// Each step below sends the requests of an agent to one Worker with one D1
// database. A later step reads the records of an earlier step. The last step
// compares docs/accounting-scenarios.md with the results.
test('Accounting scenarios on the Worker and its D1 database', { timeout: 300_000 }, async (t) => {
	const { url, storage } = await startWorker(t)
	const client = new Client({ name: 'ledger-d1-test', version: '0.1.0' })
	t.after(() => client.close())

	/** The tool calls of one MCP client. Each client has the token of one person or agent. */
	function agent(mcp) {
		return {
			async call(name, args = {}) {
				const result = await mcp.callTool({ name, arguments: args })
				assert.equal(Boolean(result.isError), false, name + ': ' + result.content[0]?.text)
				return result.structuredContent.result
			},
			/** Sends a request that the Worker must refuse. Returns the response text. */
			async refused(name, args, expected) {
				const result = await mcp.callTool({ name, arguments: args })
				assert.equal(result.isError, true, name + ' was accepted: ' + result.content[0]?.text)
				assert.match(result.content[0].text, expected)
				return result.content[0].text
			},
		}
	}
	async function connect(token) {
		const mcp = new Client({ name: 'ledger-d1-test', version: '0.1.0' })
		await mcp.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
			requestInit: { headers: { Authorization: 'Bearer ' + token } },
		}))
		t.after(() => mcp.close())
		return agent(mcp)
	}
	// `call` and `refused` use the owner token of the deployment.
	const { call, refused } = agent(client)
	function post(postingDate, memo, lines, more = {}) {
		return call('post_journal_entry', { postingDate, idempotencyKey: memo, memo, lines, ...more })
	}
	/** Reads a posted entry and checks its date, its lines, and that it balances. */
	async function trace(title, explanation, id, date, expectedLines) {
		const entry = await call('get_journal_entry', { entryId: id })
		assert.equal(entry.postingDate, date)
		assert.deepEqual(entry.lines.map(({ accountId, amount }) => [accountId, amount]), expectedLines)
		assert.equal(entry.lines.reduce((sum, { amount }) => sum + BigInt(amount), 0n), 0n)
		return { title, explanation, entry }
	}
	const totals = ({ assets, liabilities, equity }) => [assets, liabilities, equity]

	let first, sale, contact, invoice, issued, postedReceipt, repeatedReceipt, cost, reversal
	let profitReports, balanceSheets, matched, overlap, sales, payments, voided
	let access, accountant, bookkeeper, viewer, bills, settlement, statements
	const bank = { entries: [], results: [], references: [] }
	const reconciliation = { runs: [], refusals: [], guards: [], entries: [], references: [] }
	const close = { refusals: [] }
	const guards = []
	let rulebook, payroll, automatedClose

	await t.test('Only the agent token opens the tools', async () => {
		assert.equal((await fetch(url + '/mcp', { method: 'POST' })).status, 401)
		const wrong = await fetch(url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer not-the-owner-token' } })
		assert.equal(wrong.status, 401)
		await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
			requestInit: { headers: { Authorization: 'Bearer ' + agentToken } },
		}))
		assert.match(client.getInstructions(), /append-only/)
	})

	await t.test('The agent sets up the Books and the chart of accounts', async () => {
		const chart = await call('configure_books', {
			name: 'Reference Books',
			currency: 'USD',
			currencyScale: 2,
			receivableAccountId: 'receivables',
			taxPayableAccountId: 'sales-tax',
			payableAccountId: 'trade-payables',
			customerCreditAccountId: 'customer-credits',
			timeZone: 'America/New_York',
			fiscalYearStartMonth: 1,
			business: {
				legalName: 'Reference Books LLC',
				address: { line1: '10 Main Street', city: 'Albany', region: 'NY', postalCode: '12207', country: 'US' },
				taxRegistrationNumber: '00-0000000',
			},
			accounts,
			dimensions: [{ id: 'project', name: 'Project', values: ['Office'] }],
			requiredCoding: [{ accountId: 'supplies', dimensionId: 'project' }],
		})
		assert.equal(chart.accounts.length, 11)
		assert.equal(chart.closedThrough, null)
		assert.deepEqual([chart.books.timeZone, chart.books.fiscalYearStartMonth], ['America/New_York', 1])
		// A later change of one setting keeps the other settings.
		const renamed = await call('configure_books', { business: { ...chart.books.business, email: 'books@example.com' } })
		assert.deepEqual(
			[renamed.books.name, renamed.books.payableAccountId, renamed.books.business.legalName, renamed.books.business.email],
			['Reference Books', 'trade-payables', 'Reference Books LLC', 'books@example.com'],
		)
		await refused('configure_books', { timeZone: 'Mars/Olympus' }, /IANA time zone/)
		await refused('configure_books', { payableAccountId: 'cash' }, /Liability accounts/)
	})

	await t.test('Each person and agent has a grant with a role', async () => {
		const grant = (name, kind, role) => call('grant_access', { name, kind, role })
		access = {
			accountant: await grant('Ana Reyes', 'person', 'accountant'),
			bookkeeper: await grant('Bookkeeping agent of Ana Reyes', 'agent', 'bookkeeper'),
			viewer: await grant('Sam Okafor', 'person', 'viewer'),
			refusals: [],
		}
		assert.match(access.bookkeeper.token, /^bpb_[0-9a-f]{64}$/)
		accountant = await connect(access.accountant.token)
		bookkeeper = await connect(access.bookkeeper.token)
		viewer = await connect(access.viewer.token)
		assert.deepEqual(await bookkeeper.call('get_my_access'), {
			id: access.bookkeeper.grant.id, name: 'Bookkeeping agent of Ana Reyes', kind: 'agent', role: 'bookkeeper',
		})
		const config = await viewer.call('get_books_config')
		assert.equal(config.books.name, 'Reference Books')
		assert.ok(config.accounts.length > 0)
		const summary = await viewer.call('get_books_config', { view: 'summary' })
		assert.deepEqual(summary, {
			books: config.books, closedThrough: config.closedThrough, taxIds: config.taxIds, documents: config.documents,
			deployment: config.deployment,
		})
		// The agent reads the running version and where the latest release is published.
		const { deployment } = summary
		assert.equal(deployment.version, JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version)
		assert.match(deployment.latestRelease, /^https:\/\/api\.github\.com\/repos\/.+\/releases\/latest$/)
		const refuse = async (who, action, name, args, expected) => {
			access.refusals.push([action, await who.refused(name, args, expected)])
		}
		const entry = { postingDate: '2026-02-01', idempotencyKey: 'viewer-entry', lines: [line('cash', '100'), line('capital', '-100')] }
		await refuse(viewer, 'The viewer posts a Journal Entry', 'post_journal_entry', entry, /needs the role bookkeeper/)
		await refuse(bookkeeper, 'The bookkeeping agent closes a period', 'close_period', { periodEnd: '2025-12-31' }, /needs the role accountant/)
		await refuse(bookkeeper, 'The bookkeeping agent changes the chart of accounts', 'configure_books', { name: 'Other Books' }, /needs the role accountant/)
		await refuse(accountant, 'The accountant grants access', 'grant_access', { name: 'Friend', kind: 'person', role: 'owner' }, /needs the role owner/)
		await refuse(accountant, 'The accountant reads the access records', 'list_access', {}, /needs the role owner/)
		const unknown = await fetch(url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer bpb_' + '0'.repeat(64) } })
		assert.equal(unknown.status, 401)
		// The Worker keeps the hash of a token and shows the token once.
		assert.equal(JSON.stringify(await call('list_access')).includes(access.bookkeeper.token), false)
	})

	await t.test('The Worker refuses an entry that does not balance or lacks required coding', async () => {
		await refused('post_journal_entry', {
			postingDate: '2025-12-31', idempotencyKey: 'invalid', lines: [line('cash', '50'), line('capital', '-49')],
		}, /sum to zero/)
		await refused('post_journal_entry', {
			postingDate: '2026-01-31', idempotencyKey: 'missing-coding',
			lines: [line('supplies', '4000'), line('payables', '-4000')],
		}, /missing required coding/)
		await refused('post_journal_entry', {
			postingDate: '2026-02-30', idempotencyKey: 'no-such-day', lines: [line('cash', '50'), line('capital', '-50')],
		}, /date/i)
		assert.deepEqual((await call('list_journal_entries')).entries, [])
	})

	await t.test('A retry with the same idempotency key returns the first entry', async () => {
		const opening = [line('cash', '10000'), line('capital', '-10000')]
		const [one, two] = await Promise.all([
			post('2025-12-31', 'Owner contribution', opening),
			post('2025-12-31', 'Owner contribution', opening),
		])
		assert.equal(one.id, two.id)
		first = one
		await refused('post_journal_entry', {
			postingDate: '2025-12-31', idempotencyKey: 'Owner contribution', memo: 'Owner contribution',
			lines: [line('cash', '99999'), line('capital', '-99999')],
		}, /already belongs to a different Journal Entry/)
		sale = await post('2025-12-31', 'Cash sale', [line('cash', '2000'), line('sales', '-2000')])
	})

	await t.test('Issuing an Invoice posts the receivable, revenue, and tax once', async () => {
		contact = await call('save_contact', {
			name: 'Warehouse Customer',
			billingAddress: { line1: '1 Market Street', city: 'Albany', country: 'US' },
			tax: { registrationNumber: '123456789' },
		})
		assert.equal(JSON.stringify(contact).includes('123456789'), false)
		const draft = await call('save_invoice', {
			contactId: contact.id,
			number: 'INV-01',
			issueDate: '2026-01-10',
			lines: [{ description: 'Service', quantity: '1', revenueAccountId: 'sales', unitPrice: '12000', taxAmount: '800' }],
		})
		assert.equal(draft.balanceDue, null)
		invoice = await call('issue_invoice', { invoiceId: draft.id })
		assert.equal(invoice.total, '12800')
		assert.equal(invoice.balanceDue, '12800')
		assert.equal((await call('issue_invoice', { invoiceId: draft.id })).journalEntryId, invoice.journalEntryId)
		const invoiceEntry = await call('get_journal_entry', { entryId: invoice.journalEntryId })
		assert.ok(invoiceEntry.lines.some((entry) => entry.accountId === 'sales' && entry.source.id === invoice.lines[0].id))
		await refused('save_invoice', {
			id: draft.id, revision: invoice.revision, contactId: contact.id, number: 'INV-01', issueDate: '2026-01-11',
			lines: [{ description: 'Service', revenueAccountId: 'sales', unitPrice: '1' }],
		}, /Issued and void Invoices are fixed/)

		// The issued Invoice keeps the billing details of its issue date.
		await call('save_contact', { id: contact.id, revision: contact.revision, name: 'New Customer Name' })
		issued = await call('get_invoice', { invoiceId: draft.id })
		assert.equal(issued.contact.name, 'Warehouse Customer')
		const open = await call('list_invoices', { openOnly: true })
		assert.deepEqual(open.invoices.map(({ number, total, balanceDue }) => [number, total, balanceDue]), [['INV-01', '12800', '12800']])
	})

	await t.test('A bank CSV receipt settles the Invoice once', async () => {
		const csv = 'Date,Details,Amount,Id\n2026-01-20,"Receipt, invoice 1",128.00,bank-1\n'
		const mapping = { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } }
		const csvInput = { csv, accountId: 'cash', mapping }
		const preview = await call('import_bank_csv', { ...csvInput, mode: 'preview' })
		assert.equal(preview.rows[0].amount, '12800')
		const receipt = { ...csvInput, mode: 'post', rows: [{ rowNumber: 2, invoiceId: invoice.id }] }
		postedReceipt = (await call('import_bank_csv', receipt)).rows[0]
		repeatedReceipt = (await call('import_bank_csv', receipt)).rows[0]
		assert.equal(postedReceipt.status, 'posted')
		assert.equal(repeatedReceipt.status, 'already_posted')
		assert.equal(repeatedReceipt.journalEntryId, postedReceipt.journalEntryId)
		assert.equal((await call('get_invoice', { invoiceId: invoice.id })).balanceDue, '0')
		assert.deepEqual((await call('list_invoices', { openOnly: true })).invoices, [])

		// A second receipt for the paid Invoice does not post.
		const second = await call('import_bank_csv', {
			...csvInput, mode: 'post', csv: 'Date,Details,Amount,Id\n2026-01-21,Second receipt,128.00,bank-2\n',
			rows: [{ rowNumber: 2, invoiceId: invoice.id }],
		})
		assert.equal(second.rows[0].status, 'needs_review')
		assert.match(second.rows[0].error, /more than the balance due/)
	})

	await t.test('A reversal corrects a posted entry on its own date', async () => {
		cost = await post('2026-01-31', 'Supplier cost', [line('supplies', '4000', coding), line('payables', '-4000')])
		await refused('reverse_journal_entry', {
			entryId: cost.id, postingDate: '2026-01-30', idempotencyKey: 'early-reversal',
		}, /on or after the date of the original/)
		reversal = await call('reverse_journal_entry', { entryId: cost.id, postingDate: '2026-02-01', idempotencyKey: 'cost-reversal' })
		await refused('reverse_journal_entry', {
			entryId: cost.id, postingDate: '2026-02-02', idempotencyKey: 'second-reversal',
		}, /already has a reversal/)
	})

	await t.test('The P&L and Balance Sheet agree with the posted lines at each cutoff', async () => {
		profitReports = await Promise.all([
			{ from: '2025-12-31', to: '2025-12-31' },
			{ from: '2026-01-01', to: '2026-01-31' },
			{ from: '2026-02-01', to: '2026-02-01' },
		].map((range) => call('get_profit_and_loss', range)))
		assert.deepEqual(profitReports.map(({ revenue, expenses, netProfit }) => [revenue, expenses, netProfit]), [
			['2000', '0', '2000'],
			['12000', '4000', '8000'],
			['0', '-4000', '4000'],
		])
		balanceSheets = await Promise.all(
			['2026-01-19', '2026-01-20', '2026-01-31', '2026-02-01']
				.map((asOf) => call('get_balance_sheet', { asOf })),
		)
		assert.deepEqual(balanceSheets.map(({ accounts, assets, liabilities, equity }) => [
			accounts.find((account) => account.accountId === 'cash').amount,
			accounts.find((account) => account.accountId === 'receivables').amount,
			assets, liabilities, equity,
		]), [
			['12000', '12800', '24800', '800', '24000'],
			['24800', '0', '24800', '800', '24000'],
			['24800', '0', '24800', '4800', '20000'],
			['24800', '0', '24800', '800', '24000'],
		])
		for (const { assets, liabilities, equity } of balanceSheets) {
			assert.equal(BigInt(assets), BigInt(liabilities) + BigInt(equity))
		}
		const januaryEnd = balanceSheets[2]
		assert.deepEqual([januaryEnd.postedEquity, januaryEnd.earnings], ['10000', '10000'])
		assert.deepEqual(
			januaryEnd.accounts.map(({ accountId, signedAmount }) => [accountId, signedAmount]).sort(),
			[['capital', '-10000'], ['cash', '24800'], ['customer-credits', '0'], ['payables', '-4000'], ['receivables', '0'], ['sales-tax', '-800'], ['trade-payables', '0']],
		)
		// Profit before the fiscal year of the cutoff is retained earnings.
		assert.deepEqual(
			[januaryEnd.fiscalYearStart, januaryEnd.retainedEarnings, januaryEnd.currentYearEarnings],
			['2026-01-01', '2000', '8000'],
		)
	})

	await t.test('Two equal bank payments post once each across overlapping exports', async () => {
		const mapping = { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } }
		const equalPayments = 'Date,Details,Amount\n2026-02-04,Two supplies,-2.00\n2026-02-04,Two supplies,-2.00'
		matched = await call('import_bank_csv', {
			mode: 'post', csv: equalPayments, accountId: 'cash', mapping,
			rows: [2, 3].map((rowNumber) => ({ rowNumber, offsetAccountId: 'supplies', coding })),
		})
		assert.deepEqual(matched.rows.map((row) => row.status), ['posted', 'posted'])
		assert.notEqual(matched.rows[0].journalEntryId, matched.rows[1].journalEntryId)
		const anotherExport = 'Amount,Details,Date\n-2.00,Two supplies,2026-02-04\n-2.00,Two supplies,2026-02-04'
		overlap = await call('import_bank_csv', { mode: 'preview', csv: anotherExport, accountId: 'cash', mapping })
		assert.deepEqual(overlap.rows.map((row) => row.status), ['already_posted', 'already_posted'])
		assert.deepEqual(overlap.rows.map((row) => row.journalEntryId), matched.rows.map((row) => row.journalEntryId))
		const retry = await call('import_bank_csv', {
			mode: 'post', csv: anotherExport, accountId: 'cash', mapping,
			rows: [2, 3].map((rowNumber) => ({ rowNumber, offsetAccountId: 'supplies', coding })),
		})
		assert.deepEqual(retry.rows.map((row) => row.status), ['already_posted', 'already_posted'])
		const ambiguous = await call('import_bank_csv', {
			mode: 'preview', csv: 'Date,Details,Amount,Other\n2026-02-04,Two supplies,-2.00,changed',
			accountId: 'cash', mapping,
		})
		assert.equal(ambiguous.rows[0].status, 'possible_duplicate')
		assert.equal(ambiguous.rows[0].candidates.length, 2)
	})

	await t.test('Each posted entry keeps its lines, sources, and coding', async () => {
		sales = await Promise.all([
			trace('Record the owner contribution', 'The owner contributes 100.00 in cash.', first.id,
				'2025-12-31', [['cash', '10000'], ['capital', '-10000']]),
			trace('Record the cash sale', 'The customer pays 20.00 on the sale date.', sale.id,
				'2025-12-31', [['cash', '2000'], ['sales', '-2000']]),
			trace('Issue the Invoice', 'The business bills 120.00 for services and 8.00 in tax.', invoice.journalEntryId,
				'2026-01-10', [['receivables', '12800'], ['sales', '-12000'], ['sales-tax', '-800']]),
			trace('Collect the Invoice', 'The CSV receipt applies 128.00 to the issued Invoice.', postedReceipt.journalEntryId,
				'2026-01-20', [['cash', '12800'], ['receivables', '-12800']]),
			trace('Record the supplier cost', 'The business records a 40.00 cost and a matching liability.', cost.id,
				'2026-01-31', [['supplies', '4000'], ['payables', '-4000']]),
			trace('Reverse the supplier cost', 'The reversal posts on February 1 and keeps the January cost in its original period.', reversal.id,
				'2026-02-01', [['supplies', '-4000'], ['payables', '4000']]),
		])
		const [, , invoiceAction, receiptAction, costAction, reversalAction] = sales
		assert.deepEqual(invoiceAction.entry.source, { type: 'invoice', id: invoice.id })
		assert.deepEqual(invoiceAction.entry.lines[1].source, { type: 'invoice_line', id: invoice.lines[0].id })
		assert.equal(receiptAction.entry.source.type, 'bank_csv')
		assert.deepEqual(receiptAction.entry.lines[1].source, { type: 'invoice', id: invoice.id })
		assert.equal(receiptAction.entry.contactId, contact.id)
		assert.deepEqual(costAction.entry.lines[0].coding, coding)
		assert.deepEqual(reversalAction.entry.lines[0].coding, coding)
		assert.equal(costAction.entry.reversedByEntryId, reversal.id)
		assert.equal(reversalAction.entry.reversesEntryId, cost.id)
		assert.deepEqual(reversalAction.entry.source, { type: 'reversal', id: cost.id })
		payments = await Promise.all(matched.rows.map(({ rowNumber, journalEntryId }) =>
			trace('Post CSV row ' + rowNumber, 'The business pays 2.00 for supplies.', journalEntryId, '2026-02-04',
				[['cash', '-200'], ['supplies', '200']]),
		))
		const journal = await call('list_journal_entries')
		assert.equal(journal.nextCursor, null)
		assert.deepEqual(journal.entries.map(({ id }) => id).sort(), [...sales, ...payments].map(({ entry }) => entry.id).sort())
		// Each entry has the next entry number. Entries of one date list by number, latest first.
		assert.deepEqual(journal.entries.map(({ sequence }) => sequence), [8, 7, 6, 5, 4, 3, 2, 1])
		assert.deepEqual(journal.entries.map(({ memo }) => memo), [
			'Two supplies', 'Two supplies', 'Reversal of Supplier cost', 'Supplier cost',
			'Receipt, invoice 1', 'Invoice INV-01', 'Cash sale', 'Owner contribution',
		])
		assert.equal(journal.entries[0].id, matched.rows[1].journalEntryId)

		const checking = await call('list_journal_entries', { accountId: 'cash', limit: 1 })
		assert.ok(checking.nextCursor)
		assert.equal(checking.entries[0].credit, '200')
		const second = await call('list_journal_entries', { accountId: 'cash', limit: 1, cursor: checking.nextCursor })
		assert.equal(second.entries[0].id, matched.rows[0].journalEntryId)
	})

	await t.test('A period close locks the Journal through its date', async () => {
		const januaryBefore = await call('get_balance_sheet', { asOf: '2026-01-31' })
		const refuse = async (action, name, args, expected) => {
			close.refusals.push([action, await refused(name, args, expected)])
		}

		// A period closes after it ends, and December closes first.
		await refuse('Close a period that has not ended', 'close_period', { periodEnd: '2999-12-31' }, /has not ended/)
		close.december = await accountant.call('close_period', { periodEnd: '2025-12-31', note: 'Year end' })
		assert.equal(close.december.closedByName, 'Ana Reyes')
		assert.deepEqual(close.december.checks.map(({ check, passed }) => [check, passed]), [
			['journal_balances', true], ['draft_invoices', true], ['draft_bills', true],
			['receivables_match_invoices', true], ['payables_match_bills', true], ['bank_accounts_reconciled', true],
			['scenarios_pass', true],
			// A Worker with a bucket also compares the stored files of the period with the bucket, as a review check.
			...(documentsByDefault ? [['documents_verified', true]] : []),
		])
		assert.deepEqual(close.december.snapshot, {
			currency: 'USD', periodStart: null, periodEnd: '2025-12-31', entryCount: 2, periodEntryCount: 2,
			assets: '12000', liabilities: '0', equity: '12000', revenue: '2000', expenses: '0', netProfit: '2000',
		})

		// A draft Invoice dated in January holds the January close.
		const draft = await call('save_invoice', {
			contactId: contact.id, number: 'INV-02', issueDate: '2026-01-25',
			lines: [{ description: 'Follow-up service', revenueAccountId: 'sales', unitPrice: '5000' }],
		})
		const review = (await call('get_close_status', { periodEnd: '2026-01-31' })).review
		assert.equal(review.checksPass, false)
		assert.deepEqual(review.checks.find(({ check }) => check === 'draft_invoices'), {
			check: 'draft_invoices', severity: 'blocking', passed: false, count: 1, amount: '0',
			items: [{ key: `draft_invoices/invoice:${draft.id}`, detail: 'Draft invoice dated in period' }],
		})
		await refuse('Close January with a draft Invoice dated January 25', 'close_period', { periodEnd: '2026-01-31' }, /draft_invoices/)
		await call('save_invoice', {
			id: draft.id, revision: draft.revision, contactId: contact.id, number: 'INV-02', issueDate: '2026-02-10',
			lines: [{ description: 'Follow-up service', revenueAccountId: 'sales', unitPrice: '5000' }],
		})

		close.january = await call('close_period', { periodEnd: '2026-01-31', note: 'January close' })
		assert.deepEqual(close.january.snapshot, {
			currency: 'USD', periodStart: '2026-01-01', periodEnd: '2026-01-31', entryCount: 5, periodEntryCount: 3,
			assets: '24800', liabilities: '4800', equity: '20000', revenue: '12000', expenses: '4000', netProfit: '8000',
		})
		assert.deepEqual(totals(close.january.snapshot), totals(januaryBefore))
		assert.equal((await call('close_period', { periodEnd: '2026-01-31' })).id, close.january.id)
		assert.equal((await call('get_books_config')).closedThrough, '2026-01-31')

		// The closed period refuses a new entry, a reversal, an Invoice, and a bank row.
		const bill = [line('supplies', '1500', coding), line('payables', '-1500')]
		await refuse('Post an entry dated January 28', 'post_journal_entry', {
			postingDate: '2026-01-28', idempotencyKey: 'January utilities bill', lines: bill,
		}, /closed through 2026-01-31/)
		await refuse('Reverse the cash sale on January 15', 'reverse_journal_entry', {
			entryId: sale.id, postingDate: '2026-01-15', idempotencyKey: 'late-reversal',
		}, /closed through 2026-01-31/)
		await refuse('Close December again', 'close_period', { periodEnd: '2025-12-31' }, /already closed through 2026-01-31/)
		await refuse('Reopen December while January is closed', 'reopen_period', {
			periodEnd: '2025-12-31', reason: 'Wrong period',
		}, /Only the latest closed period can reopen/)
		const lateInvoice = await call('save_invoice', {
			contactId: contact.id, number: 'INV-03', issueDate: '2026-01-30',
			lines: [{ description: 'Late service', revenueAccountId: 'sales', unitPrice: '100' }],
		})
		await refuse('Issue an Invoice dated January 30', 'issue_invoice', { invoiceId: lateInvoice.id }, /closed through 2026-01-31/)
		await call('save_invoice', {
			id: lateInvoice.id, revision: lateInvoice.revision, contactId: contact.id, number: 'INV-03', issueDate: '2026-02-07',
			lines: [{ description: 'Late service', revenueAccountId: 'sales', unitPrice: '100' }],
		})

		// A late event posts in the open period and keeps its event date.
		const lateBill = await post('2026-02-05', 'January utilities bill', bill, { eventDate: '2026-01-28' })
		const courier = {
			csv: 'Date,Details,Amount,Id\n2026-01-30,Courier,-3.00,bank-3\n', accountId: 'cash',
			mapping: { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } },
		}
		const courierRow = { rowNumber: 2, offsetAccountId: 'supplies', coding }
		const held = (await call('import_bank_csv', { ...courier, mode: 'post', rows: [courierRow] })).rows[0]
		assert.equal(held.status, 'needs_review')
		assert.match(held.error, /closed through 2026-01-31/)
		close.refusals.push(['Post a bank CSV row dated January 30', held.error])
		const lateRow = (await call('import_bank_csv', {
			...courier, mode: 'post', rows: [{ ...courierRow, postingDate: '2026-02-06' }],
		})).rows[0]
		assert.equal(lateRow.status, 'posted')
		close.late = [
			await trace('Post a late bill in the open period', 'A January utilities bill of 15.00 arrives after the close. It posts on February 5 with January 28 as its event date.',
				lateBill.id, '2026-02-05', [['supplies', '1500'], ['payables', '-1500']]),
			await trace('Post a late bank row in the open period', 'A bank export shows a 3.00 courier payment dated January 30. The row posts on February 6 with the bank date as its event date.',
				lateRow.journalEntryId, '2026-02-06', [['cash', '-300'], ['supplies', '300']]),
		]
		assert.deepEqual(close.late.map(({ entry }) => entry.eventDate), ['2026-01-28', '2026-01-30'])
		assert.deepEqual(totals(await call('get_balance_sheet', { asOf: '2026-01-31' })), totals(januaryBefore))

		// A reopen needs a reason. The first record stays, and the next close writes a new one.
		const reopened = await call('reopen_period', { periodEnd: '2026-01-31', reason: 'Record a missed January bank fee' })
		assert.equal(reopened.closedThrough, '2025-12-31')
		const fee = await post('2026-01-31', 'January bank fee', [line('supplies', '500', coding), line('cash', '-500')])
		close.fee = await trace('Record a fee after the reopen', 'The owner reopens January to record a 5.00 bank fee dated January 31.',
			fee.id, '2026-01-31', [['supplies', '500'], ['cash', '-500']])
		close.januaryAgain = await call('close_period', { periodEnd: '2026-01-31', note: 'January close after the bank fee' })
		assert.notEqual(close.januaryAgain.id, close.january.id)
		assert.deepEqual(close.januaryAgain.snapshot, {
			currency: 'USD', periodStart: '2026-01-01', periodEnd: '2026-01-31', entryCount: 6, periodEntryCount: 4,
			assets: '24300', liabilities: '4800', equity: '19500', revenue: '12000', expenses: '4500', netProfit: '7500',
		})

		close.status = await call('get_close_status')
		assert.equal(close.status.closedThrough, '2026-01-31')
		assert.equal(close.status.openFrom, '2026-02-01')
		assert.deepEqual(close.status.closes.map(({ periodEnd, note, reopenReason }) => [periodEnd, note, reopenReason]), [
			['2026-01-31', 'January close after the bank fee', null],
			['2026-01-31', 'January close', 'Record a missed January bank fee'],
			['2025-12-31', 'Year end', null],
		])
	})

	await t.test('A void reverses an issued Invoice and keeps the document', async () => {
		const [draft] = (await call('list_invoices', { number: 'INV-03' })).invoices
		assert.equal(draft.status, 'draft')
		const second = await call('issue_invoice', { invoiceId: draft.id })
		assert.deepEqual([second.status, second.issueDate, second.balanceDue], ['issued', '2026-02-07', '100'])
		const refusals = [
			['Reverse the issue entry with reverse_journal_entry', await refused('reverse_journal_entry', {
				entryId: second.journalEntryId, postingDate: '2026-02-08', idempotencyKey: 'direct-invoice-reversal',
			}, /Use void_invoice/)],
			['Void the paid Invoice INV-01', await refused('void_invoice', { invoiceId: invoice.id, postingDate: '2026-02-08' }, /has receipts/)],
			['Void the draft Invoice INV-02', await refused('void_invoice', {
				invoiceId: (await call('list_invoices', { number: 'INV-02' })).invoices[0].id, postingDate: '2026-02-08',
			}, /draft Invoice has no posting/)],
			['Void INV-03 on a date before its issue', await refused('void_invoice', { invoiceId: draft.id, postingDate: '2026-02-06' }, /on or after the date of the original/)],
		]
		const result = await call('void_invoice', { invoiceId: draft.id, postingDate: '2026-02-08' })
		assert.deepEqual([result.status, result.balanceDue, result.total], ['void', '0', '100'])
		assert.deepEqual(result.journalEntryIds.sort(), [result.journalEntryId, result.voidJournalEntryId].sort())
		assert.equal((await call('void_invoice', { invoiceId: draft.id, postingDate: '2026-02-09' })).voidJournalEntryId, result.voidJournalEntryId)
		refusals.push(
			['Reverse the void entry of INV-03', await refused('reverse_journal_entry', {
				entryId: result.voidJournalEntryId, postingDate: '2026-02-09', idempotencyKey: 'unvoid',
			}, /A void document stays void/)],
			['Save a change to the void Invoice', await refused('save_invoice', {
				id: draft.id, revision: result.revision, contactId: contact.id, number: 'INV-03', issueDate: '2026-02-07',
				lines: [{ description: 'Late service', revenueAccountId: 'sales', unitPrice: '200' }],
			}, /Issued and void Invoices are fixed/)],
		)
		const receipt = await call('import_bank_csv', {
			mode: 'post', csv: 'Date,Details,Amount,Id\n2026-02-09,Receipt for void invoice,1.00,bank-4\n', accountId: 'cash',
			mapping: { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } },
			rows: [{ rowNumber: 2, invoiceId: draft.id }],
		})
		assert.match(receipt.rows[0].error, /Only an issued Invoice takes a bank receipt/)
		refusals.push(['Match a bank receipt to the void Invoice', receipt.rows[0].error])
		assert.deepEqual(
			(await call('list_invoices')).invoices.map(({ number, status, balanceDue }) => [number, status, balanceDue]),
			[['INV-02', 'draft', null], ['INV-03', 'void', '0'], ['INV-01', 'issued', '0']],
		)
		voided = {
			refusals,
			entries: [
				await trace('Issue the second Invoice', 'The business bills 1.00 for a late service.', result.journalEntryId,
					'2026-02-07', [['receivables', '100'], ['sales', '-100']]),
				await trace('Void the second Invoice', 'The Invoice was a mistake. The void posts the opposite entry on February 8 and sets the status to void.', result.voidJournalEntryId,
					'2026-02-08', [['receivables', '-100'], ['sales', '100']]),
			],
			references: [[draft.id, 'INV-03'], [result.lines[0].id, 'INV-03 line 1'], [result.journalEntryId, 'of the issue of INV-03']],
		}
		assert.equal(voided.entries[1].entry.reversesEntryId, result.journalEntryId)
	})

	await t.test('A supplier Bill posts the cost and the payable, and takes payments in parts', async () => {
		// The bookkeeping agent does this work. Each entry records its grant.
		const { call, refused } = bookkeeper
		const supplier = await call('save_contact', { name: 'Paper Supplier' })
		const draft = await call('save_bill', {
			contactId: supplier.id, number: 'B-100', billDate: '2026-02-10', dueDate: '2026-03-12',
			lines: [{ description: 'Paper', quantity: '2', unitPrice: '3000', accountId: 'supplies', coding }],
		})
		assert.deepEqual([draft.status, draft.total, draft.balanceDue], ['draft', '6000', null])
		const approved = await call('approve_bill', { billId: draft.id })
		assert.deepEqual([approved.status, approved.balanceDue, approved.settlement], ['approved', '6000', 'open'])
		assert.equal((await call('approve_bill', { billId: draft.id })).journalEntryId, approved.journalEntryId)
		const refusals = [
			['Reverse the approval entry with reverse_journal_entry', await refused('reverse_journal_entry', {
				entryId: approved.journalEntryId, postingDate: '2026-02-11', idempotencyKey: 'direct-bill-reversal',
			}, /Use void_bill/)],
			['Change the approved Bill', await refused('save_bill', {
				id: draft.id, revision: approved.revision, contactId: supplier.id, number: 'B-100', billDate: '2026-02-10',
				lines: [{ description: 'Paper', unitPrice: '1', accountId: 'supplies', coding }],
			}, /Approved and void Bills are fixed/)],
		]
		const bank = await call('import_bank_csv', {
			mode: 'post', csv: 'Date,Details,Amount,Id\n2026-02-12,Paper Supplier,-25.00,bank-5\n', accountId: 'cash',
			mapping: { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } },
			rows: [{ rowNumber: 2, billId: draft.id }],
		})
		assert.equal(bank.rows[0].status, 'posted')
		const aging = await call('get_payables_aging', { asOf: '2026-02-15' })
		assert.deepEqual(aging.bills.map(({ number, balance, bucket }) => [number, balance, bucket]), [['B-100', '3500', 'current']])
		assert.deepEqual([aging.payableBalance, aging.unlinkedBalance], ['3500', '0'])
		refusals.push(['Pay 99.99 on a Bill with 35.00 due', await refused('record_bill_payment', {
			billId: draft.id, postingDate: '2026-02-20', amount: '9999', accountId: 'cash', idempotencyKey: 'B-100 too much',
		}, /more than the balance due/)])
		const final = { billId: draft.id, postingDate: '2026-02-20', amount: '3500', accountId: 'cash', idempotencyKey: 'B-100 final payment' }
		const paid = await call('record_bill_payment', final)
		assert.deepEqual([paid.bill.balanceDue, paid.bill.settlement], ['0', 'settled'])
		assert.equal((await call('record_bill_payment', final)).journalEntryId, paid.journalEntryId)
		assert.deepEqual(paid.bill.applications.map(({ type, amount }) => [type, amount]), [['bank_csv', '2500'], ['bill_payment', '3500']])
		refusals.push(['Void the paid Bill', await refused('void_bill', { billId: draft.id, postingDate: '2026-02-21' }, /has payments/)])
		assert.deepEqual((await call('list_bills', { openOnly: true })).bills, [])
		bills = {
			refusals,
			entries: [
				await trace('Approve the Bill', 'The supplier bills 60.00 for paper, due on March 12.', approved.journalEntryId,
					'2026-02-10', [['supplies', '6000'], ['trade-payables', '-6000']]),
				await trace('Pay part of the Bill', 'A bank row of 25.00 pays part of the Bill.', bank.rows[0].journalEntryId,
					'2026-02-12', [['cash', '-2500'], ['trade-payables', '2500']]),
				await trace('Pay the rest of the Bill', 'A payment of 35.00 settles the Bill.', paid.journalEntryId,
					'2026-02-20', [['trade-payables', '3500'], ['cash', '-3500']]),
			],
			references: [
				[supplier.id, 'Paper Supplier'], [draft.id, 'B-100'], [approved.lines[0].id, 'B-100 line 1'],
				[(await call('get_journal_entry', { entryId: bank.rows[0].journalEntryId })).source.id, 'supplier row 2'],
			],
		}
		assert.deepEqual(bills.entries.map(({ entry }) => entry.postedBy.name), Array(3).fill('Bookkeeping agent of Ana Reyes'))
	})

	await t.test('An Invoice takes a partial payment, a credit, an overpayment, and a write-off', async () => {
		const { call, refused } = bookkeeper
		const invoiceFor = async (number, unitPrice) => {
			const draft = await call('save_invoice', {
				contactId: contact.id, number, issueDate: '2026-02-10', dueDate: '2026-02-20',
				lines: [{ description: 'Consulting', revenueAccountId: 'sales', unitPrice }],
			})
			return call('issue_invoice', { invoiceId: draft.id })
		}
		const large = await invoiceFor('INV-04', '50000')
		const small = await invoiceFor('INV-05', '8000')
		assert.equal(large.seller.legalName, 'Reference Books LLC')
		const balance = async (invoiceId) => {
			const { balanceDue, settlement } = await call('get_invoice', { invoiceId })
			return [balanceDue, settlement]
		}

		const payment = await call('record_invoice_payment', {
			invoiceId: large.id, postingDate: '2026-02-12', amount: '20000', accountId: 'cash', idempotencyKey: 'INV-04 first payment',
		})
		assert.deepEqual(await balance(large.id), ['30000', 'partial'])
		const credit = await call('credit_invoice', {
			invoiceId: large.id, postingDate: '2026-02-13', amount: '5000', reason: 'Late delivery', idempotencyKey: 'INV-04 credit',
		})
		assert.deepEqual(await balance(large.id), ['25000', 'partial'])
		const refusals = [['Credit 300.00 on an Invoice with 250.00 due', await refused('credit_invoice', {
			invoiceId: large.id, postingDate: '2026-02-13', amount: '30000', reason: 'Too much', idempotencyKey: 'INV-04 large credit',
		}, /more than the balance due/)]]
		refusals.push(
			['Use the key of the first payment for a payment of INV-05', await refused('record_invoice_payment', {
				invoiceId: small.id, postingDate: '2026-02-13', amount: '8000', accountId: 'cash', idempotencyKey: 'INV-04 first payment',
			}, /already belongs to a different Journal Entry/)],
			['Record a payment in the receivable account', await refused('record_invoice_payment', {
				invoiceId: large.id, postingDate: '2026-02-13', amount: '100', accountId: 'receivables', idempotencyKey: 'INV-04 no money',
			}, /not the receivable account/)],
			['The bookkeeping agent posts an entry with the source of INV-05', await refused('post_journal_entry', {
				postingDate: '2026-02-13', idempotencyKey: 'INV-05 by hand', memo: 'Settle by hand',
				lines: [line('bad-debt', '8000', coding), { accountId: 'receivables', amount: '-8000', source: { type: 'invoice', id: small.id } }],
			}, /needs the role accountant/)],
		)
		assert.equal((await call('record_invoice_payment', {
			invoiceId: large.id, postingDate: '2026-02-12', amount: '20000', accountId: 'cash', idempotencyKey: 'INV-04 first payment',
		})).journalEntryId, payment.journalEntryId)
		const early = await call('get_receivables_aging', { asOf: '2026-02-14' })
		assert.deepEqual(early.invoices.map(({ number, balance, bucket }) => [number, balance, bucket]),
			[['INV-04', '25000', 'current'], ['INV-05', '8000', 'current']])

		// The customer pays 275.00 on a balance of 250.00. The Worker keeps 25.00 as a credit of the customer.
		const receipt = await call('import_bank_csv', {
			mode: 'post', csv: 'Date,Details,Amount,Id\n2026-02-15,Customer transfer,275.00,bank-6\n', accountId: 'cash',
			mapping: { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } },
			rows: [{ rowNumber: 2, invoiceId: large.id }],
		})
		assert.equal(receipt.rows[0].status, 'posted')
		assert.deepEqual(await balance(large.id), ['0', 'settled'])
		const held = await call('get_receivables_aging', { asOf: '2026-02-15' })
		assert.deepEqual(held.customerCredits, [{ contactId: contact.id, contactName: 'New Customer Name', amount: '2500' }])
		refusals.push(['Use a credit of 30.00 when the customer has 25.00', await refused('apply_customer_credit', {
			invoiceId: small.id, postingDate: '2026-02-16', amount: '3000', idempotencyKey: 'INV-05 large credit',
		}, /The amount is more than that/)])
		const applied = await call('apply_customer_credit', {
			invoiceId: small.id, postingDate: '2026-02-16', amount: '2500', idempotencyKey: 'INV-05 customer credit',
		})
		assert.deepEqual(await balance(small.id), ['5500', 'partial'])
		refusals.push(
			['Record a payment on the settled Invoice INV-04', await refused('record_invoice_payment', {
				invoiceId: large.id, postingDate: '2026-02-17', amount: '100', accountId: 'cash', idempotencyKey: 'INV-04 extra',
			}, /no balance due/)],
			['Void the partly paid Invoice INV-05', await refused('void_invoice', { invoiceId: small.id, postingDate: '2026-02-17' }, /has receipts/)],
		)

		// INV-05 was due on February 20. One week later it is 7 days past due.
		const late = await call('get_receivables_aging', { asOf: '2026-02-27' })
		assert.deepEqual(late.invoices.map(({ number, balance, daysPastDue, bucket }) => [number, balance, daysPastDue, bucket]),
			[['INV-05', '5500', 7, 'days1To30']])
		assert.deepEqual([late.totals.days1To30, late.totals.total, late.receivableBalance, late.unlinkedBalance], ['5500', '5500', '5500', '0'])
		const writeOff = { invoiceId: small.id, postingDate: '2026-02-28', expenseAccountId: 'bad-debt', reason: 'Customer closed', idempotencyKey: 'INV-05 write-off' }
		refusals.push(['The bookkeeping agent writes off the rest of INV-05', await refused('write_off_invoice', writeOff, /needs the role accountant/)])
		const written = await accountant.call('write_off_invoice', writeOff)
		assert.deepEqual([written.invoice.balanceDue, written.invoice.settlement], ['0', 'settled'])
		assert.deepEqual((await call('get_invoice', { invoiceId: large.id })).applications.map(({ type, amount }) => [type, amount]),
			[['invoice_payment', '20000'], ['invoice_credit', '5000'], ['bank_csv', '25000']])
		assert.deepEqual((await call('get_receivables_aging', { asOf: '2026-02-28' })).invoices, [])

		settlement = {
			refusals,
			aging: [early, late],
			entries: [
				await trace('Issue Invoice INV-04', 'The business bills 500.00, due on February 20.', large.journalEntryId,
					'2026-02-10', [['receivables', '50000'], ['sales', '-50000']]),
				await trace('Issue Invoice INV-05', 'The business bills the same customer 80.00, due on February 20.', small.journalEntryId,
					'2026-02-10', [['receivables', '8000'], ['sales', '-8000']]),
				await trace('Record a partial payment', 'The customer pays 200.00 of INV-04. The balance due is 300.00.', payment.journalEntryId,
					'2026-02-12', [['cash', '20000'], ['receivables', '-20000']]),
				await trace('Credit part of the Invoice', 'The business credits 50.00 for a late delivery. The balance due is 250.00.', credit.journalEntryId,
					'2026-02-13', [['sales', '5000'], ['receivables', '-5000']]),
				await trace('Receive an overpayment', 'A bank row shows 275.00 for INV-04. 250.00 settles the Invoice and 25.00 becomes a credit of the customer.', receipt.rows[0].journalEntryId,
					'2026-02-15', [['cash', '27500'], ['receivables', '-25000'], ['customer-credits', '-2500']]),
				await trace('Use the customer credit', 'The 25.00 credit lowers the balance due of INV-05 to 55.00.', applied.journalEntryId,
					'2026-02-16', [['customer-credits', '2500'], ['receivables', '-2500']]),
				await trace('Write off the rest as bad debt', 'The customer closed. The accountant writes off the 55.00 that is left on INV-05.', written.journalEntryId,
					'2026-02-28', [['bad-debt', '5500'], ['receivables', '-5500']]),
			],
			references: [
				[large.id, 'INV-04'], [small.id, 'INV-05'], [large.lines[0].id, 'INV-04 line 1'], [small.lines[0].id, 'INV-05 line 1'],
				[(await call('get_journal_entry', { entryId: receipt.rows[0].journalEntryId })).source.id, 'customer row 2'],
			],
		}
		assert.equal(settlement.entries.at(-1).entry.postedBy.name, 'Ana Reyes')
	})

	await t.test('The trial balance and the account ledger agree with the Journal', async () => {
		const trial = await viewer.call('get_trial_balance', { asOf: '2026-02-28' })
		assert.deepEqual([trial.totalDebit, trial.totalCredit], ['79300', '79300'])
		assert.deepEqual(
			trial.accounts.filter(({ debit, credit }) => debit !== '0' || credit !== '0').map(({ accountId, debit, credit }) => [accountId, debit, credit]).sort(),
			[['bad-debt', '5500', '0'], ['capital', '0', '10000'], ['cash', '65100', '0'], ['payables', '0', '1500'],
				['sales', '0', '65000'], ['sales-tax', '0', '800'], ['supplies', '8700', '0']],
		)
		// Revenue and Expense rows hold the fiscal year. The profit of the year before is retained earnings.
		assert.deepEqual([trial.fiscalYearStart, trial.retainedEarnings], ['2026-01-01', { debit: '0', credit: '2000' }])
		const sheet = await viewer.call('get_balance_sheet', { asOf: '2026-02-28' })
		assert.deepEqual([sheet.assets, sheet.liabilities, sheet.retainedEarnings, sheet.currentYearEarnings, sheet.equity],
			['65100', '2300', '2000', '50800', '62800'])
		// The account ledger of the receivables for February, in two pages.
		const range = { accountId: 'receivables', from: '2026-02-09', to: '2026-02-28' }
		const firstPage = await viewer.call('get_account_ledger', { ...range, limit: 3 })
		assert.equal(firstPage.openingBalance, '0')
		assert.deepEqual(firstPage.lines.map(({ amount, balance }) => [amount, balance]), [['50000', '50000'], ['8000', '58000'], ['-20000', '38000']])
		const secondPage = await viewer.call('get_account_ledger', { ...range, cursor: firstPage.nextCursor })
		assert.equal(secondPage.openingBalance, '38000')
		assert.deepEqual(secondPage.lines.map(({ balance }) => balance), ['33000', '8000', '5500', '0'])
		assert.equal(secondPage.nextCursor, null)
		const ledger = await viewer.call('get_account_ledger', range)
		assert.equal(ledger.closingBalance, '0')
		// Each closing balance of an account ledger is the balance of the trial balance.
		// A Revenue or Expense account has the lines of the fiscal year.
		for (const { accountId, classification, debit, credit } of trial.accounts) {
			const from = ['revenue', 'expense'].includes(classification) ? trial.fiscalYearStart : undefined
			const { openingBalance, closingBalance } = await viewer.call('get_account_ledger', { accountId, from, to: '2026-02-28', limit: 500 })
			assert.equal(BigInt(closingBalance) - (from ? BigInt(openingBalance) : 0n), BigInt(debit) - BigInt(credit), accountId)
		}
		statements = { trial, ledger }
	})

	await t.test('A revoke ends the access and stays in the access records', async () => {
		const revoked = await call('revoke_access', { grantId: access.bookkeeper.grant.id, reason: 'The engagement ended' })
		assert.equal(revoked.revokedByName, 'Owner token of the deployment')
		const closed = await fetch(url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + access.bookkeeper.token } })
		assert.equal(closed.status, 401)
		await assert.rejects(bookkeeper.call('get_my_access'))
		access.refusals.push(['Revoke the owner token of the deployment', await refused('revoke_access', { grantId: 'root', reason: 'Test' }, /has no revoke/)])
		access.records = (await call('list_access')).grants
		assert.deepEqual(access.records.map(({ name, role, grantedByName, revokeReason }) => [name, role, grantedByName, revokeReason]), [
			['Owner token of the deployment', 'owner', null, null],
			['Ana Reyes', 'accountant', 'Owner token of the deployment', null],
			['Bookkeeping agent of Ana Reyes', 'bookkeeper', 'Owner token of the deployment', 'The engagement ended'],
			['Sam Okafor', 'viewer', 'Owner token of the deployment', null],
		])
		// The entries of the revoked agent keep its name.
		assert.equal((await call('get_journal_entry', { entryId: bills.entries[0].entry.id })).postedBy.name, 'Bookkeeping agent of Ana Reyes')
	})

	await t.test('Card and HELOC rows can settle against one transfer entry', async () => {
		await call('configure_books', { accounts: [
			account('card', 'Credit Card', 'liability', 'credit'),
			account('heloc', 'HELOC', 'liability', 'credit'),
		] })
		const mapping = { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } }
		const cashInput = { csv: 'Date,Details,Amount\n2026-03-01,Card payment,-500.00', accountId: 'cash', mapping }
		const cardInput = { csv: 'Date,Details,Amount\n2026-03-03,Payment received,500.00', accountId: 'card', mapping }
		const transfer = (await call('import_bank_csv', {
			...cashInput, mode: 'post', rows: [{ rowNumber: 2, offsetAccountId: 'card' }],
		})).rows[0]
		assert.equal(transfer.status, 'posted')
		const candidate = (await call('import_bank_csv', { ...cardInput, mode: 'preview' })).rows[0]
		assert.equal(candidate.status, 'possible_match')
		assert.equal(candidate.candidates[0].journalEntryId, transfer.journalEntryId)
		bank.results.push(['Preview the card statement row', candidate.status.replaceAll('_', ' ')])
		const second = (await call('import_bank_csv', {
			...cardInput, mode: 'post', rows: [{ rowNumber: 2, offsetAccountId: 'cash' }],
		})).rows[0]
		assert.equal(second.status, 'needs_review')
		bank.results.push(['Post the card row as a new entry with no decision on the match', second.error])
		const match = (await call('import_bank_csv', {
			...cardInput, mode: 'post', rows: [{ rowNumber: 2, matchJournalLineId: candidate.candidates[0].journalLineId }],
		})).rows[0]
		assert.equal(match.status, 'matched')
		assert.equal(match.journalEntryId, transfer.journalEntryId)
		bank.results.push(['Match the card row to the line of the transfer', match.status])
		bank.entries.push(await trace('A card payment from Checking posts once',
			'The Checking statement shows the payment on March 1. The card statement shows the same payment on March 3. The card row links to the card line of the entry, and no second entry posts.',
			transfer.journalEntryId, '2026-03-01', [['cash', '-50000'], ['card', '50000']]))
		const entry = await call('get_journal_entry', { entryId: transfer.journalEntryId })
		bank.references.push([entry.source.id, 'row 2 of the Checking statement'])
		bank.statementRows = entry.statementRows
		assert.deepEqual(entry.statementRows.map(({ accountId, bankDate }) => [accountId, bankDate]),
			[['cash', '2026-03-01'], ['card', '2026-03-03']])
		assert.deepEqual(entry.lines.map(({ accountId, amount }) => [accountId, amount]),
			[['cash', '-50000'], ['card', '50000']])
		const again = (await call('import_bank_csv', { ...cardInput, mode: 'preview' })).rows[0]
		assert.equal(again.status, 'already_posted')
		bank.results.push(['Preview the card statement again', again.status.replaceAll('_', ' ')])

		const draw = (await call('import_bank_csv', {
			mode: 'post', csv: 'Date,Details,Amount\n2026-03-04,Draw,250.00', accountId: 'heloc',
			mapping: { ...mapping, amount: { ...mapping.amount, inflowsPositive: false } },
			rows: [{ rowNumber: 2, offsetAccountId: 'cash' }],
		})).rows[0]
		assert.equal(draw.status, 'posted')
		assert.deepEqual((await call('get_journal_entry', { entryId: draw.journalEntryId })).lines
			.map(({ accountId, amount }) => [accountId, amount]), [['heloc', '-25000'], ['cash', '25000']])
	})



	await t.test('The CLI previews as a Viewer and submits decisions as a Bookkeeper', async () => {
		const grant = await call('grant_access', { name: 'Import reviewer', kind: 'person', role: 'viewer' })
		const reviewer = await connect(grant.token)
		const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
		const csv = 'Date,Description,Amount\n2026-03-06,New purchase,-17.00'
		const input = { accountId: 'cash', csv, mapping }
		const rows = [{ rowNumber: 2, offsetAccountId: 'supplies', coding }]
		await reviewer.refused('import_bank_csv', { ...input, mode: 'post', rows }, /role bookkeeper/)
		const csvPath = join(storage, 'statement.csv')
		const optionsPath = join(storage, 'options.json')
		await writeFile(csvPath, csv)
		const cli = (token) => {
			const run = spawnSync(process.execPath, ['./scripts/import-bank.mjs', csvPath, optionsPath], {
				env: { ...localEnv, LEDGER_URL: url, LEDGER_AGENT_TOKEN: token }, encoding: 'utf8', timeout: 15_000,
			})
			assert.equal(run.status, 0, run.stderr || String(run.error))
			return JSON.parse(run.stdout)
		}
		const options = { accountId: 'cash', mapping }
		await writeFile(optionsPath, JSON.stringify({ ...options, reviewOnly: true }))
		const preview = cli(grant.token)
		assert.deepEqual(preview.counts, { ready: 1 })
		assert.deepEqual(preview.rows, [])
		await writeFile(optionsPath, JSON.stringify({ ...options, previewRows: [2] }))
		const direct = await reviewer.call('import_bank_csv', { ...input, mode: 'preview' })
		const selected = cli(grant.token)
		assert.equal(selected.fingerprint, direct.fingerprint)
		assert.deepEqual(selected.rows, direct.rows)
		await writeFile(optionsPath, JSON.stringify({ ...options, rows }))
		const poster = await call('grant_access', { name: 'Import agent', kind: 'agent', role: 'bookkeeper' })
		const result = cli(poster.token)
		assert.equal(result.rows[0].status, 'posted')
		assert.equal((await call('get_journal_entry', { entryId: result.rows[0].journalEntryId })).statementRows[0].linkedBy, 'Import agent')

		// A file of 1,002 rows goes in two parts. Two coffees of one day at rows 1001 and 1002 stay in one part,
		// so they are occurrences 1 and 2 as in the whole file.
		const large = Array.from({ length: 1000 }, (_, index) => `2025-07-${String(index % 31 + 1).padStart(2, '0')},Trade ${index},-${index + 1}.07`)
		large.splice(999, 0, '2025-07-31,Coffee,-5.00', '2025-07-31,Coffee,-5.00')
		await writeFile(csvPath, 'Date,Description,Amount\n' + large.join('\n') + '\n')
		await writeFile(optionsPath, JSON.stringify(options))
		const split = cli(grant.token)
		assert.deepEqual(split.chunks.map(({ firstRow, lastRow }) => [firstRow, lastRow]), [[2, 1000], [1001, 1003]])
		assert.equal(split.fingerprint, undefined)
		assert.deepEqual(split.rows.map(({ rowNumber }) => rowNumber), Array.from({ length: 1002 }, (_, index) => index + 2))
		assert.deepEqual(split.rows.slice(998).map(({ rowNumber, description, occurrence }) => [rowNumber, description, occurrence]),
			[[1000, 'Trade 998', 1], [1001, 'Coffee', 1], [1002, 'Coffee', 2], [1003, 'Trade 999', 1]])
		const second = await call('import_bank_csv', {
			mode: 'preview', accountId: 'cash', mapping, csv: 'Date,Description,Amount\n' + large.slice(999).join('\n') + '\n',
		})
		assert.equal(second.fingerprint, split.chunks[1].fingerprint)
	})

	await t.test('An explicit bank ID correction reverses and replaces in one batch', async () => {
		const mapping = { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } }
		const imported = (amount, mode, rows) => call('import_bank_csv', {
			mode, rows, csv: 'Date,Details,Amount,Id\n2026-03-05,Monthly fee,' + amount + ',fee-1',
			accountId: 'cash', mapping,
		}).then((result) => result.rows[0])
		const original = await imported('-10.00', 'post', [{ rowNumber: 2, offsetAccountId: 'supplies', coding }])
		assert.equal(original.status, 'posted')
		const preview = await imported('-12.00', 'preview')
		assert.equal(preview.status, 'changed_transaction')
		assert.equal(preview.candidates[0].journalEntryId, original.journalEntryId)
		const correction = { rowNumber: 2, replaceJournalEntryId: original.journalEntryId, offsetAccountId: 'supplies' }
		const refused = await imported('-12.00', 'post', [correction])
		assert.equal(refused.status, 'needs_review')
		assert.match(refused.error, /missing required coding/)
		assert.equal((await call('get_journal_entry', { entryId: original.journalEntryId })).reversedByEntryId, null)
		const updated = await imported('-12.00', 'post', [{ ...correction, coding }])
		assert.equal(updated.status, 'corrected')
		assert.equal(updated.replacedJournalEntryId, original.journalEntryId)
		const previous = await call('get_journal_entry', { entryId: original.journalEntryId })
		const reverse = await call('get_journal_entry', { entryId: previous.reversedByEntryId })
		const replacement = await call('get_journal_entry', { entryId: updated.journalEntryId })
		assert.deepEqual(reverse.lines.map((line) => line.amount), ['1000', '-1000'])
		assert.deepEqual(replacement.lines.map((line) => line.amount), ['-1200', '1200'])
		assert.equal(replacement.sequence, reverse.sequence + 1)
		bank.results.push(['Preview the fee with the same bank ID and the amount 12.00', preview.status.replaceAll('_', ' ')])
		bank.results.push(['Correct the fee with no coding', refused.error])
		bank.results.push(['Correct the fee and name the entry to replace', updated.status])
		bank.entries.push(
			await trace('The bank reports a fee of 10.00', 'The row has the bank ID fee-1.',
				original.journalEntryId, '2026-03-05', [['cash', '-1000'], ['supplies', '1000']]),
			await trace('The correction reverses the first fee entry', 'A later export has the same bank ID with the amount 12.00. The reversal and the new entry post in one batch.',
				reverse.id, '2026-03-05', [['cash', '1000'], ['supplies', '-1000']]),
			await trace('The correction posts the fee of 12.00', 'The statement row of the new entry supersedes the first row.',
				replacement.id, '2026-03-05', [['cash', '-1200'], ['supplies', '1200']]),
		)
		bank.references.push([previous.source.id, 'row 2 of the first export'], [replacement.source.id, 'row 2 of the later export'],
			[original.journalEntryId, 'of the first fee entry'])
		assert.equal((await imported('-10.00', 'preview')).status, 'already_posted')
		assert.equal((await imported('-12.00', 'post', [{ ...correction, coding }])).status, 'already_posted')
		assert.equal((await imported('-13.00', 'post', [{ ...correction, coding }])).status, 'needs_review')
		// A correction to an amount that a line with no statement row already has also needs a decision.
		await post('2026-03-06', 'Fee entered by hand', [line('cash', '-1300'), line('supplies', '1300', coding)])
		const second = await imported('-13.00', 'preview')
		assert.deepEqual([second.status, ...second.candidates.map(({ kind }) => kind)], ['changed_transaction', 'correction', 'match'])
		const undecided = await imported('-13.00', 'post', [{ ...correction, replaceJournalEntryId: updated.journalEntryId, coding }])
		assert.equal(undecided.status, 'needs_review')
		assert.match(undecided.error, /Match this row/)
	})

	await t.test('A corrected bank receipt can replace a payment on a settled Invoice', async () => {
		const draft = await call('save_invoice', {
			contactId: contact.id, number: 'INV-CORRECTION', issueDate: '2026-03-06', dueDate: '2026-03-30',
			lines: [{ description: 'Consulting', revenueAccountId: 'sales', unitPrice: '1000' }],
		})
		await call('issue_invoice', { invoiceId: draft.id })
		const receipt = (amount, options = {}) => call('import_bank_csv', {
			mode: 'post', csv: 'Date,Description,Amount,Id\n2026-03-07,Invoice payment,' + amount + ',receipt-id',
			mapping: { date: 'Date', description: 'Description', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } },
			accountId: 'cash', rows: [{ rowNumber: 2, invoiceId: draft.id, ...options }],
		}).then((result) => result.rows[0])
		const first = await receipt('10.00')
		assert.equal(first.status, 'posted')
		assert.equal((await call('get_invoice', { invoiceId: draft.id })).balanceDue, '0')
		const corrected = await receipt('9.00', { replaceJournalEntryId: first.journalEntryId })
		assert.equal(corrected.status, 'corrected')
		assert.equal((await call('get_invoice', { invoiceId: draft.id })).balanceDue, '100')
		bank.receipt = { number: 'INV-CORRECTION', before: '0', after: '100' }
	})

	await t.test('The credits of an Invoice stay within its subtotal and its tax', async () => {
		const draft = await call('save_invoice', {
			contactId: contact.id, number: 'INV-CREDITS', issueDate: '2026-03-10', dueDate: '2026-03-30',
			lines: [{ description: 'Service', revenueAccountId: 'sales', unitPrice: '1000', taxAmount: '100' }],
		})
		await call('issue_invoice', { invoiceId: draft.id })
		const credit = (amount, taxAmount, key) => ({
			invoiceId: draft.id, postingDate: '2026-03-11', amount, taxAmount, reason: 'Price correction', idempotencyKey: 'INV-CREDITS ' + key,
		})
		await call('credit_invoice', credit('100', '60', 'first'))
		// Each credit alone is within the tax of 1.00. Together they are not.
		await refused('credit_invoice', credit('100', '60', 'second tax'), /tax of the credit is more than the tax of the Invoice/)
		await call('credit_invoice', credit('900', '0', 'rest of the subtotal'))
		assert.equal((await call('get_invoice', { invoiceId: draft.id })).balanceDue, '40')
		// The 0.40 that is left is tax. A credit to Revenue would be more than the Revenue of the Invoice.
		await refused('credit_invoice', credit('40', '0', 'tax as revenue'), /more than the subtotal/)
	})

	await t.test('Coding is the one part of a posted entry that can change', async () => {
		await call('configure_books', {
			dimensions: [{ id: 'project', name: 'Project', values: ['Studio'] }, { id: 'phase', name: 'Phase', values: ['Design'] }],
		})
		const journal = await call('list_journal_entries', { limit: 100 })
		const fee = await call('get_journal_entry', { entryId: journal.entries.find(({ memo }) => memo === 'Fee entered by hand').id })
		const expense = fee.lines.find(({ accountId }) => accountId === 'supplies')
		const cash = fee.lines.find(({ accountId }) => accountId === 'cash')
		assert.deepEqual([expense.coding, cash.coding, fee.codingChanges], [coding, {}, []])
		const recode = (lines, entryId = fee.id) => ({ entryId, lines })
		const change = recode([
			{ lineId: expense.id, coding: { project: 'Studio', phase: 'Design' } },
			{ lineId: cash.id, coding: { project: 'Office' } },
		])
		await viewer.refused('recode_journal_entry', change, /needs the role bookkeeper/)
		const recoded = await accountant.call('recode_journal_entry', change)
		assert.deepEqual(recoded.lines.map((line) => line.coding), [{ project: 'Office' }, { phase: 'Design', project: 'Studio' }])
		// Only the coding changes. The entry, its lines, and its amounts stay.
		// get_journal_entry also lists the stored documents of the entry.
		const { documents: _documents, ...read } = fee
		assert.deepEqual({ ...recoded, lines: recoded.lines.map(({ coding: _, ...rest }) => rest), codingChanges: [] },
			{ ...read, lines: fee.lines.map(({ coding: _, ...rest }) => rest) })
		assert.deepEqual(
			recoded.codingChanges.map(({ lineId, dimensionId, previousValue, value, changedBy }) => [lineId, dimensionId, previousValue, value, changedBy]).sort(),
			[
				[cash.id, 'project', null, 'Office', 'Ana Reyes'],
				[expense.id, 'phase', null, 'Design', 'Ana Reyes'],
				[expense.id, 'project', 'Office', 'Studio', 'Ana Reyes'],
			].sort(),
		)
		// A retry finds each value in place and records nothing.
		assert.deepEqual(await call('recode_journal_entry', change), recoded)

		await refused('recode_journal_entry', recode([{ lineId: expense.id, coding: { project: null } }]), /missing required coding/)
		await refused('recode_journal_entry', recode([{ lineId: expense.id, coding: { project: 'Unknown' } }]), /coding value does not exist/)
		await refused('recode_journal_entry', recode([{ lineId: expense.id, coding: { project: 'Office' } }], cost.id), /not part of this Journal Entry/)
		// A close also fixes the coding of its entries.
		assert.ok(cost.postingDate <= (await call('get_books_config')).closedThrough)
		await refused('recode_journal_entry', recode([{ lineId: cost.lines[0].id, coding: { project: 'Studio' } }], cost.id), /closed period/)
		assert.deepEqual(await call('get_journal_entry', { entryId: fee.id }), { ...recoded, documents: [] })

		// The reversal of the cost is in the open period. By default its change also goes to the closed original.
		const reversed = await call('get_journal_entry', { entryId: reversal.id })
		const studio = (entry, value = 'Studio', more = {}) => ({ ...recode([{ lineId: entry.lines[0].id, coding: { project: value } }], entry.id), ...more })
		await refused('recode_journal_entry', studio(reversed), /closed period/)
		const alone = await call('recode_journal_entry', studio(reversed, 'Studio', { includeReversal: false }))
		assert.deepEqual(alone.lines[0].coding, { project: 'Studio' })
		assert.deepEqual((await call('get_journal_entry', { entryId: cost.id })).lines[0].coding, coding)
		await call('recode_journal_entry', studio(reversed, 'Office', { includeReversal: false }))

		// The Books decide when posted coding can change.
		assert.equal((await call('get_books_config')).books.postedCoding, 'open_periods')
		assert.equal((await call('configure_books', { postedCoding: 'fixed' })).books.postedCoding, 'fixed')
		await refused('recode_journal_entry', recode([{ lineId: cash.id, coding: { project: 'Studio' } }]), /keep the coding of posted entries fixed/)
		await call('configure_books', { postedCoding: 'any_period' })
		const closedCost = await call('recode_journal_entry', studio(cost))
		assert.deepEqual(closedCost.lines[0].coding, { project: 'Studio' })
		// The reversal takes the change of its original.
		const reversalChanges = (await call('get_journal_entry', { entryId: reversal.id })).codingChanges
		assert.deepEqual([reversalChanges.at(-1).previousValue, reversalChanges.at(-1).value], ['Office', 'Studio'])
		await call('recode_journal_entry', studio(reversed, 'Office'))
		assert.deepEqual((await call('get_journal_entry', { entryId: cost.id })).lines[0].coding, coding)
		await call('configure_books', { postedCoding: 'open_periods' })
		await refused('recode_journal_entry', studio(cost), /closed period/)

		// The line of an Invoice follows its Journal Line, and so does the void of the Invoice.
		const lineCoding = async (tool, key, id) => (await call(tool, { [key]: id })).lines.map((line) => line.coding)
		const [issue, voidEntry] = voided.entries.map(({ entry }) => entry)
		const voidedInvoice = issue.source.id
		const revenue = issue.lines.findIndex(({ source }) => source.type === 'invoice_line')
		const revenueCoding = (value) => recode([{ lineId: issue.lines[revenue].id, coding: { project: value } }], issue.id)
		await call('recode_journal_entry', revenueCoding('Studio'))
		assert.deepEqual(await lineCoding('get_invoice', 'invoiceId', voidedInvoice), [{ project: 'Studio' }])
		assert.deepEqual((await call('get_journal_entry', { entryId: voidEntry.id })).lines[revenue].coding, { project: 'Studio' })
		await call('recode_journal_entry', revenueCoding(null))
		assert.deepEqual(await lineCoding('get_invoice', 'invoiceId', voidedInvoice), [{}])
		assert.deepEqual((await call('get_journal_entry', { entryId: voidEntry.id })).lines[revenue].coding, {})

		// The line of a Bill follows its Journal Line.
		const bill = (await call('list_bills', { number: 'B-100' })).bills[0]
		const approval = await call('get_journal_entry', { entryId: (await call('get_bill', { billId: bill.id })).journalEntryId })
		await call('recode_journal_entry', studio(approval))
		assert.deepEqual(await lineCoding('get_bill', 'billId', bill.id), [{ project: 'Studio' }])
		await call('recode_journal_entry', studio(approval, 'Office'))
		assert.deepEqual(await lineCoding('get_bill', 'billId', bill.id), [coding])

		// The entry returns to its first coding and keeps the record of each change.
		const restored = await call('recode_journal_entry', recode([
			{ lineId: expense.id, coding: { project: 'Office', phase: null } },
			{ lineId: cash.id, coding: { project: null } },
		]))
		assert.deepEqual(restored.lines, fee.lines)
		assert.equal(restored.codingChanges.length, 6)
		assert.deepEqual(restored.codingChanges.at(-1).changedBy, 'Owner token of the deployment')
	})

	await t.test('A database export holds the Books and their guards', async () => {
		// The backup of the Books is a D1 export: one SQL file with the schema, the triggers, and each row.
		// A local export reads the state next to its Wrangler configuration, so the test gives it one.
		const restored = new DatabaseSync(':memory:')
		restored.exec(await exportSql(storage))
		const live = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
		const content = (database) => JSON.stringify([
			'SELECT sequence, posting_date, memo, posted_by FROM journal_entries ORDER BY sequence',
			'SELECT entry_id, line_number, account_id, amount, source_type, source_id FROM journal_lines ORDER BY entry_id, line_number',
			'SELECT number, status FROM invoices ORDER BY number', 'SELECT number, status FROM bills ORDER BY number',
			'SELECT period_end, snapshot, reopen_reason FROM period_closes ORDER BY closed_at',
			'SELECT name, role, revoke_reason FROM access_grants ORDER BY granted_at, name',
			'SELECT account_id, bank_date, amount, journal_line_id, supersedes_source_key, linked_by FROM bank_import_rows ORDER BY source_key',
			'SELECT id, changed_at, changed_by, entity_type, entity_id, action, before, after FROM change_log ORDER BY id',
		].map((query) => database.prepare(query).all()))
		assert.equal(content(restored), content(live))
		assert.equal(restored.prepare('SELECT COUNT(*) AS entries FROM journal_entries').get().entries, 37)
		assert.throws(() => restored.exec("UPDATE journal_lines SET amount = amount + 1"), /Posted Journal Lines are read-only/)
		assert.ok(restored.prepare('SELECT COUNT(*) AS changes FROM change_log').get().changes > 0)
		assert.throws(() => restored.exec('DELETE FROM change_log'), /change_log_fixed/)
		assert.equal(restored.prepare('SELECT COUNT(*) AS lines FROM unmatched_statement_lines').get().lines,
			live.prepare('SELECT COUNT(*) AS lines FROM unmatched_statement_lines').get().lines)
		live.close()
		restored.close()
	})

	await t.test('The database refuses a change to a posted record without the Worker', async () => {
		// These statements go to the D1 file of the Worker with SQLite and skip
		// each check in the Worker. Each one must fail, and each one rolls back.
		const database = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
		t.after(() => database.close())
		const fingerprint = () => JSON.stringify(database.prepare(`
			SELECT (SELECT COUNT(*) FROM journal_entries) AS entries, (SELECT COUNT(*) FROM journal_lines) AS lines,
				(SELECT group_concat(id || ':' || account_id || ':' || amount, ',' ORDER BY id) FROM journal_lines) AS detail,
				(SELECT group_concat(line_id || ':' || dimension_id || ':' || value, ',' ORDER BY line_id, dimension_id) FROM journal_line_coding) AS coding,
				(SELECT group_concat(id || ':' || coding, ',' ORDER BY id) FROM invoice_lines) AS invoiceCoding,
				(SELECT group_concat(id || ':' || coding, ',' ORDER BY id) FROM bill_lines) AS billCoding,
				(SELECT group_concat(id || ':' || line_id || ':' || COALESCE(value, '') || ':' || changed_by, ',' ORDER BY id) FROM journal_coding_changes) AS codingChanges,
				(SELECT group_concat(id || ':' || posting_date || ':' || posted, ',' ORDER BY id) FROM journal_entries) AS headers,
				(SELECT group_concat(id || ':' || snapshot || ':' || COALESCE(reopened_at, ''), ',' ORDER BY id) FROM period_closes) AS closes,
				(SELECT group_concat(id || ':' || role || ':' || COALESCE(revoked_at, ''), ',' ORDER BY id) FROM access_grants) AS grants,
				(SELECT group_concat(source_key || ':' || amount || ':' || journal_line_id, ',' ORDER BY source_key) FROM bank_import_rows) AS statementRows,
				(SELECT group_concat(id || ':' || changed_by || ':' || entity_id || ':' || COALESCE(before, '') || ':' || after, ',' ORDER BY id) FROM change_log) AS changes
		`).get())
		const before = fingerprint()
		const cashSale = "(SELECT id FROM journal_entries WHERE memo = 'Cash sale')"
		const directEntry = (id, date, posted = 0, actor = "'root'") => `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, posted) VALUES ('${id}', '${date}', '${id}', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ${actor}, ${posted})`
		const directPost = (id, number = '(SELECT MAX(sequence) + 1 FROM journal_entries)') => `UPDATE journal_entries SET posted = 1, sequence = ${number} WHERE id = '${id}'`
		const balanced = (id, date, actor) => [directEntry(id, date, 0, actor), directLine(id + 'a', id, 1, 'cash', 100), directLine(id + 'b', id, 2, 'capital', -100)]
		const directLine = (id, entry, number, accountId, amount) => `INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES ('${id}', '${entry}', ${number}, '${accountId}', ${amount})`
		const codedLine = (memo) => `(SELECT line.id FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id WHERE entry.memo = '${memo}' AND line.account_id = 'supplies')`
		const directChange = (actor, entityType = 'contact') => `INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after) SELECT '2026-03-10T00:00:00.000Z', ${actor}, '${entityType}', id, 'update', '{"name":null}', '{"name":"Direct"}' FROM contacts LIMIT 1`
		const directBookkeeper = `INSERT INTO access_grants (id, name, kind, role, token_hash, granted_at, granted_by) VALUES ('direct-bookkeeper', 'Direct bookkeeper', 'agent', 'bookkeeper', 'direct-hash', '2026-03-10T00:00:00.000Z', 'root')`
		const directRecode = (memo, previous, actor = "'root'") => `INSERT INTO journal_coding_changes (line_id, dimension_id, previous_value, value, changed_at, changed_by) VALUES (${codedLine(memo)}, 'project', ${previous}, 'Studio', '2026-03-10T00:00:00.000Z', ${actor})`
		const attempts = [
			['Change the amount of a posted line', `UPDATE journal_lines SET amount = amount * 2 WHERE entry_id = ${cashSale}`, /Posted Journal Lines are read-only/],
			['Delete the lines of a posted entry', `DELETE FROM journal_lines WHERE entry_id = ${cashSale}`, /Posted Journal Lines are read-only/],
			['Add a line to a posted entry', `INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) SELECT 'extra', id, 3, 'cash', 100 FROM journal_entries WHERE memo = 'Cash sale'`, /Posted Journal Lines are read-only/],
			['Change the coding of a posted line with no change record', `UPDATE journal_line_coding SET value = 'Studio'`, /Posted Journal Line coding needs a change record/],
			['Delete the coding of a posted line with no change record', 'DELETE FROM journal_line_coding', /Posted Journal Line coding needs a change record/],
			['Add coding to a posted line with no change record', `INSERT INTO journal_line_coding (line_id, dimension_id, value) SELECT id, 'project', 'Office' FROM journal_lines WHERE entry_id = ${cashSale}`, /Posted Journal Line coding needs a change record/],
			['Record a coding change in the closed period', directRecode('Supplier cost', "'Office'"), /coding_closed/],
			['Record a coding change as a viewer', directRecode('Fee entered by hand', "'Office'", "(SELECT id FROM access_grants WHERE role = 'viewer')"), /coding_actor_invalid/],
			['Record a coding change with another old value', directRecode('Fee entered by hand', 'NULL'), /coding_change_stale/],
			['Change a coding change record', `UPDATE journal_coding_changes SET changed_by = 'root'`, /coding_change_fixed/],
			['Delete the coding change records', 'DELETE FROM journal_coding_changes', /coding_change_fixed/],
			['Move a posted entry to another date', `UPDATE journal_entries SET posting_date = '2026-03-01' WHERE memo = 'Cash sale'`, /Posted Journal Entries are read-only/],
			['Mark a posted entry as not posted', `UPDATE journal_entries SET posted = 0 WHERE memo = 'Cash sale'`, /Posted Journal Entries are read-only/],
			['Delete a posted entry', `DELETE FROM journal_entries WHERE memo = 'Cash sale'`, /Posted Journal Entries are read-only/],
			['Replace a posted entry', `INSERT OR REPLACE INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by) SELECT id, '2026-03-01', idempotency_key, request_hash, recorded_at, posted_by FROM journal_entries WHERE memo = 'Cash sale'`, /Posted Journal Entries are read-only/],
			['Insert an entry that is already posted', directEntry('direct-0', '2026-03-01', 1), /Add the Journal Lines before posting/],
			['Post an entry with one side', [directEntry('direct-1', '2026-03-01'), directLine('direct-1a', 'direct-1', 1, 'cash', 100), directLine('direct-1b', 'direct-1', 2, 'capital', -99), directPost('direct-1')].join('; '), /at least two nonzero lines that sum to zero/],
			['Post a balanced entry dated in the closed period', [...balanced('direct-2', '2026-01-15'), directPost('direct-2')].join('; '), /books_closed/],
			['Post a balanced entry with a skipped entry number', [...balanced('direct-4', '2026-03-01'), directPost('direct-4', 500)].join('; '), /journal_sequence_invalid/],
			['Post a balanced entry dated in the year 2206', [...balanced('direct-7', '2206-03-01'), directPost('direct-7')].join('; '), /journal_date_out_of_range/],
			['Post a balanced entry with an earlier time of posting', [directEntry('direct-8', '2026-03-01').replace("strftime('%Y-%m-%dT%H:%M:%fZ', 'now')", "'2026-03-01T00:00:00.000Z'"), directLine('direct-8a', 'direct-8', 1, 'cash', 100), directLine('direct-8b', 'direct-8', 2, 'capital', -100), directPost('direct-8')].join('; '), /journal_recorded_at_invalid/],
			['Reverse a reversal', `INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, reverses_entry_id) SELECT 'direct-9', posting_date, 'direct-9', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', id FROM journal_entries WHERE reverses_entry_id IS NOT NULL AND posting_date > '2026-01-31' LIMIT 1; INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) SELECT 'direct-9-' || line.line_number, 'direct-9', line.line_number, line.account_id, -line.amount FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id WHERE entry.id = (SELECT reverses_entry_id FROM journal_entries WHERE id = 'direct-9'); ${directPost('direct-9')}`, /reversal_of_reversal/],
			['Change the totals of a close record', `UPDATE period_closes SET snapshot = '{}'`, /period_close_fixed/],
			['Delete the close records', 'DELETE FROM period_closes', /period_close_fixed/],
			['Insert a close for a period that has not ended', `INSERT INTO period_closes (id, period_end, closed_at, closed_by, checks, snapshot) VALUES ('direct', '2999-12-31', '2026-03-01T00:00:00.000Z', 'root', '[]', '{}')`, /period_not_ended/],
			['Change the coding of an issued Invoice line', `UPDATE invoice_lines SET coding = '{"project":"Studio"}'`, /invoice_is_issued/],
			['Change the coding of an approved Bill line', `UPDATE bill_lines SET coding = '{"project":"Studio"}' WHERE bill_id IN (SELECT id FROM bills WHERE status != 'draft')`, /bill_is_approved/],
			['Change the number of an issued Invoice', `UPDATE invoices SET number = 'INV-99', revision = revision + 1 WHERE status = 'issued'`, /invoice_is_issued/],
			['Return a void Invoice to issued', `UPDATE invoices SET status = 'issued', void_journal_entry_id = NULL, revision = revision + 1 WHERE status = 'void'`, /invoice_is_void/],
			['Void an issued Invoice with no reversal', `UPDATE invoices SET status = 'void', void_journal_entry_id = journal_entry_id, revision = revision + 1 WHERE status = 'issued'`, /invoice_is_issued/],
			['Change an approved Bill', `UPDATE bills SET number = 'B-999', revision = revision + 1 WHERE status = 'approved'`, /bill_is_approved/],
			['Post an entry as a grant with no access', [...balanced('direct-5', '2026-03-01', '(SELECT id FROM access_grants WHERE revoked_at IS NOT NULL)'), directPost('direct-5')].join('; '), /journal_actor_invalid/],
			['Post an entry as a viewer', [...balanced('direct-6', '2026-03-01', "(SELECT id FROM access_grants WHERE role = 'viewer')"), directPost('direct-6')].join('; '), /journal_actor_invalid/],
			['Give access back to a revoked grant', 'UPDATE access_grants SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL WHERE revoked_at IS NOT NULL', /access_grant_fixed/],
			['Change the role of a grant', `UPDATE access_grants SET role = 'owner' WHERE role = 'viewer'`, /access_grant_fixed/],
			['Delete the access records', 'DELETE FROM access_grants', /access_grant_fixed/],
			['Change the amount of a statement row', `UPDATE bank_import_rows SET amount = '1'`, /bank_import_fixed/],
			['Set a post date and change the amount of a statement row', `UPDATE bank_import_rows SET post_date = bank_date, post_date_recorded_by = 'root', amount = '1'`, /bank_import_fixed/],
			['Set the post date of a statement row with no grant', `UPDATE bank_import_rows SET post_date = bank_date, post_date_recorded_by = 'nobody'`, /bank_import_access_denied/],
			['Delete the statement rows', 'DELETE FROM bank_import_rows', /bank_import_fixed/],
			['Change who made a change to a Contact', `UPDATE change_log SET changed_by = 'root' WHERE entity_type = 'contact'`, /change_log_fixed/],
			['Change the old values of a change to the Books settings', `UPDATE change_log SET before = '{}' WHERE entity_type = 'books'`, /change_log_fixed/],
			['Delete the change records', 'DELETE FROM change_log', /change_log_fixed/],
			['Record a change as a grant with no access', directChange('(SELECT id FROM access_grants WHERE revoked_at IS NOT NULL)'), /change_actor_invalid/],
			['Record a change to a Contact as a viewer', directChange("(SELECT id FROM access_grants WHERE role = 'viewer')"), /change_actor_invalid/],
			['Record a change to the Books settings as a bookkeeper', [directBookkeeper, directChange("'direct-bookkeeper'", 'books')].join('; '), /change_actor_invalid/],
			['Link a statement row to a line with another amount', `INSERT INTO bank_import_rows (source_key, account_id, bank_date, description, amount, file_fingerprint, row_number, journal_entry_id, journal_line_id, linked_by) SELECT 'direct', line.account_id, '2026-03-01', 'Direct', '1', 'direct', 2, line.entry_id, line.id, 'root' FROM journal_lines AS line WHERE line.entry_id = ${cashSale} AND line.line_number = 1`, /bank_import_line_unavailable/],
			['Replace an issued Invoice with a draft', `INSERT OR REPLACE INTO invoices (id, contact_id, number, issue_date, currency, currency_scale) SELECT id, contact_id, number, issue_date, currency, currency_scale FROM invoices WHERE status = 'issued' LIMIT 1`, /invoice_is_issued/],
			['Replace an approved Bill with a draft', `INSERT OR REPLACE INTO bills (id, contact_id, number, bill_date, currency, currency_scale) SELECT id, contact_id, number, bill_date, currency, currency_scale FROM bills WHERE status = 'approved' LIMIT 1`, /bill_is_approved/],
			['Replace a grant through its token', `INSERT OR REPLACE INTO access_grants (id, name, kind, role, token_hash, granted_at, granted_by) SELECT 'direct', 'Direct', 'person', 'owner', token_hash, granted_at, 'root' FROM access_grants WHERE token_hash IS NOT NULL LIMIT 1`, /access_grant_invalid/],
			['Delete an account with postings', `DELETE FROM accounts WHERE id = 'cash'`, /account_in_use/],
		]
		for (const [action, sql, expected] of attempts) {
			database.exec('BEGIN')
			let response = 'accepted'
			try {
				database.exec(sql)
			} catch (error) {
				response = error.message
			} finally {
				database.exec('ROLLBACK')
			}
			assert.match(response, expected, action)
			guards.push([action, sql, response])
		}
		assert.equal(fingerprint(), before)
		// The same statements pass on a balanced entry in the open period, so the guards are the cause of each refusal.
		database.exec('BEGIN')
		database.exec([...balanced('direct-3', '2026-03-01'), directPost('direct-3')].join('; '))
		database.exec('ROLLBACK')
		// A change record of a grant with access is accepted, so the grant is the cause of each refusal above.
		database.exec('BEGIN')
		database.exec([directBookkeeper, directChange("'direct-bookkeeper'")].join('; '))
		database.exec('ROLLBACK')
		// A change record of a grant that posts, in the open period, sets the coding of the posted line.
		database.exec('BEGIN')
		database.exec(directRecode('Fee entered by hand', "'Office'"))
		assert.equal(database.prepare(`SELECT value FROM journal_line_coding WHERE line_id = ${codedLine('Fee entered by hand')}`).get().value, 'Studio')
		database.exec('ROLLBACK')
		assert.equal(fingerprint(), before)
	})

	await t.test('The browser shows the same Journal to a person who signs in', async () => {
		const home = await fetch(url, { redirect: 'manual' })
		assert.equal(home.status, 303)
		assert.equal(home.headers.get('location'), '/ledger')
		const skill = await fetch(url + '/skill.md')
		assert.equal(skill.status, 200)
		assert.match(skill.headers.get('content-type'), /^text\/markdown/)
		assert.equal(await skill.text(), await readFile(new URL('../.agents/skills/build-plus-books/SKILL.md', import.meta.url), 'utf8'))
		// Before a person signs in to the Books, the sign-in page is the setup page of the owner token.
		const first = await fetch(url + '/ledger', { redirect: 'manual' })
		assert.deepEqual([first.status, first.headers.get('location')], [303, '/ledger/setup'])
		assert.match(await (await fetch(url + '/ledger/setup')).text(), /Set up the owner account/)
		// Sam Okafor has a viewer grant with a token from before sign-in with a passkey. The token opens
		// the browser once, to register a passkey. After that it opens the browser no more.
		const enroll = (token, ip) => fetch(url + '/ledger/enroll', {
			method: 'POST', redirect: 'manual', headers: { Origin: url, 'CF-Connecting-IP': ip }, body: new URLSearchParams({ token }),
		})
		const sam = await enrollSession(url, access.viewer.token, { name: 'Sam Okafor' })
		const cookie = sam.cookie
		// The token of a grant with a person, of an agent, of a revoked grant, and the owner token open nothing here.
		for (const token of [access.viewer.token, access.bookkeeper.token, agentToken, 'bpb_' + '0'.repeat(64)]) {
			const refusedToken = await enroll(token, '203.0.113.30')
			assert.equal(refusedToken.status, 401)
			assert.match(await refusedToken.text(), /This token does not open the browser/)
		}
		// The sign-in page offers a passkey and loads one script from this origin.
		const signInPage = await fetch(url + '/ledger/invoices/inv-1?q=a')
		assert.match(signInPage.headers.get('content-security-policy'), /^default-src 'none'; script-src 'self'; connect-src 'self';/)
		const signInHtml = await signInPage.text()
		assert.match(signInHtml, /Sign in with a passkey/)
		assert.match(signInHtml, /data-next="\/ledger\/invoices\/inv-1\?q=a"/)
		assert.match(signInHtml, /<script type="module" src="\/ledger\/assets\/auth\.js">/)
		assert.equal((await fetch(url + '/ledger/assets/auth.js')).status, 200)
		// Sign-in opens the page that was asked for, on this origin only.
		const signIn = async (next) => (await passkeySignIn(url, sam.authenticator, { next })).next
		assert.equal(await signIn('/ledger/invoices/inv-1?q=a'), '/ledger/invoices/inv-1?q=a')
		assert.equal(await signIn('//example.com/ledger'), '/ledger')
		assert.equal(await signIn('/ledger/../admin'), '/ledger')
		// A malformed escape in an API path is a bad request, and an error is not cached.
		const malformed = await fetch(url + '/ledger/api/invoices/%E0%A4%A', { headers: { Cookie: cookie } })
		assert.deepEqual([malformed.status, malformed.headers.get('cache-control')], [400, 'no-store'])
		// The browser app opens only with a session, and its page loads scripts from this origin only.
		const page = await fetch(url + '/ledger/contacts', { headers: { Cookie: cookie } })
		assert.equal(page.status, 200)
		assert.match(page.headers.get('content-security-policy'), /script-src 'self'/)
		// Product feedback is off until an owner turns it on, and the page then allows no connection to the inbox.
		assert.equal((await call('get_books_config')).books.productFeedback, false)
		assert.doesNotMatch(page.headers.get('content-security-policy'), /buildplusbooks\.com/)
		const html = await page.text()
		assert.match(html, /<div id="root">/)
		const script = html.match(/src="(\/ledger\/assets\/[^"]+\.js)"/)?.[1]
		assert.ok(script, 'The app page names its script.')
		// Its scripts hold no data of the Books, so they need no session.
		assert.equal((await fetch(url + script)).status, 200)
		assert.equal((await fetch(url + '/ledger/api/config')).status, 401)
		const read = async (path) => {
			const response = await fetch(url + '/ledger/api/' + path, { headers: { Cookie: cookie } })
			assert.equal(response.status, 200, path)
			return response.json()
		}
		const config = await read('config')
		assert.equal(config.books.name, 'Reference Books')
		assert.equal(config.closedThrough, '2026-01-31')
		// The session runs as the grant of the person.
		assert.deepEqual([config.viewer, config.role], ['Sam Okafor', 'viewer'])
		assert.ok(config.accounts.some(({ name }) => name === 'Checking'))
		// The rows of an account view carry the amounts on the account and its balance after each entry.
		const cash = await read('entries?account=cash')
		const receiptRow = cash.rows.find(({ id }) => id === postedReceipt.journalEntryId)
		assert.equal(receiptRow.memo, 'Receipt, invoice 1')
		assert.equal(receiptRow.debit, '12800')
		const cashLedger = await viewer.call('get_account_ledger', { accountId: 'cash', limit: 500 })
		assert.equal(cash.rows[0].balance, cashLedger.closingBalance)
		const summary = await read('summary?account=cash')
		assert.equal(summary.count, cash.rows.length)
		assert.equal(summary.closingBalance, cashLedger.closingBalance)
		// A page and its cursor give each entry once, newest first.
		const firstPage = await read('entries?limit=5')
		const second = await read('entries?limit=5&cursor=' + encodeURIComponent(firstPage.nextCursor))
		assert.equal(new Set([...firstPage.rows, ...second.rows].map(({ id }) => id)).size, 10)
		assert.ok(firstPage.rows[4].postingDate >= second.rows[0].postingDate)
		assert.equal((await fetch(url + '/ledger/api/entries?account=cash&cursor=' + encodeURIComponent(firstPage.nextCursor), { headers: { Cookie: cookie } })).status, 400)
		assert.ok((await read('entries?q=' + encodeURIComponent('Receipt, invoice 1'))).rows.some(({ id }) => id === postedReceipt.journalEntryId))
		const entry = await read('entries/' + postedReceipt.journalEntryId)
		assert.equal(entry.postedBy.name, 'Owner token of the deployment')
		assert.ok(entry.lines.some(({ accountName }) => accountName === 'Customer Balances'))
		assert.deepEqual([entry.statementRows[0].rowNumber, entry.statementRows[0].bankDate], [2, '2026-01-20'])
		const invoices = await read('invoices')
		assert.ok(invoices.rows.length > 0)
		assert.equal((await read('invoices/' + invoices.rows[0].id)).number, invoices.rows[0].number)
		const contacts = await read('contacts')
		assert.ok((await read('contacts/' + contacts.rows[0].id)).name)
		// The detail of a document and of a Contact carries each change and its grant.
		assert.deepEqual((await read('invoices/' + invoice.id)).changes.map(({ action, after, changedBy }) => [action, after.status ?? null, changedBy.name]),
			[['create', null, 'Owner token of the deployment'], ['update', 'issued', 'Owner token of the deployment']])
		assert.deepEqual((await read('contacts/' + contact.id)).changes.map(({ action }) => action), ['create', 'update'])
		assert.ok((await read('changes?entityType=books&limit=2')).changes.every(({ entityType }) => entityType === 'books'))
		assert.equal((await fetch(url + '/ledger/api/changes?entityType=journal', { headers: { Cookie: cookie } })).status, 400)
		assert.ok(Array.isArray((await read('bills')).rows))
		// A viewer reads their own sign-in and not the access of the Books.
		assert.equal((await read('account')).person.name, 'Sam Okafor')
		assert.equal((await fetch(url + '/ledger/api/access', { headers: { Cookie: cookie } })).status, 403)

		// A write of the browser runs as the grant of the person: an accountant changes the coding of posted entries.
		const settings = (session, body, headers = {}) => fetch(url + '/ledger/api/settings', {
			method: 'POST', body: JSON.stringify(body),
			headers: { Origin: url, 'Content-Type': 'application/json', Cookie: session, ...headers },
		})
		assert.equal((await settings(cookie, { postedCoding: 'fixed' })).status, 403)
		assert.equal((await settings('', { postedCoding: 'fixed' })).status, 401)
		const browserAccountant = await personSession(url, call, { name: 'Browser accountant', role: 'accountant' })
		const accountantCookie = browserAccountant.cookie
		// A POST needs the Origin of the Worker. With no Origin, the browser must say that the request is from this origin.
		assert.equal((await settings(accountantCookie, { postedCoding: 'fixed' }, { Origin: 'https://example.com' })).status, 403)
		assert.equal((await settings(accountantCookie, { postedCoding: 'fixed' }, { Origin: '' })).status, 403)
		const noOrigin = (headers) => fetch(url + '/ledger/api/settings', {
			method: 'POST', body: JSON.stringify({ postedCoding: 'fixed', name: 'Renamed Books' }),
			headers: { 'Content-Type': 'application/json', Cookie: accountantCookie, ...headers },
		})
		assert.equal((await noOrigin({})).status, 403)
		assert.equal((await noOrigin({ 'Sec-Fetch-Site': 'cross-site' })).status, 403)
		assert.equal((await noOrigin({ 'Sec-Fetch-Site': 'same-origin' })).status, 400)
		assert.equal((await settings(accountantCookie, { postedCoding: 'fixed' }, { 'Content-Type': 'text/plain' })).status, 415)
		assert.equal((await settings(accountantCookie, { postedCoding: 'fixed', name: 'Renamed Books' })).status, 400)
		const before = (await call('get_books_config')).books.postedCoding
		const saved = await settings(accountantCookie, { postedCoding: 'any_period' })
		assert.equal(saved.status, 200)
		assert.deepEqual([(await saved.json()).books.postedCoding, (await call('get_books_config')).books.postedCoding], ['any_period', 'any_period'])
		const [change] = (await viewer.call('list_changes', { entityType: 'books', grantId: browserAccountant.grant.id })).changes
		assert.deepEqual([change.before, change.after], [{ postedCoding: before }, { postedCoding: 'any_period' }])
		assert.equal((await settings(accountantCookie, { postedCoding: before })).status, 200)
		// Only an owner turns product feedback on. The page then allows the inbox, and the change log records it.
		assert.equal((await settings(accountantCookie, {})).status, 400)
		assert.equal((await settings(accountantCookie, { productFeedback: true })).status, 403)
		assert.equal((await call('get_books_config')).books.productFeedback, false)
		assert.equal((await call('configure_books', { productFeedback: true })).books.productFeedback, true)
		const feedbackPage = await fetch(url + '/ledger/contacts', { headers: { Cookie: accountantCookie } })
		assert.match(feedbackPage.headers.get('content-security-policy'), /connect-src [^;]*https:\/\/buildplusbooks\.com\/api\/feedback(?:;| )/)
		assert.equal((await (await fetch(url + '/ledger/api/config', { headers: { Cookie: accountantCookie } })).json()).books.productFeedback, true)
		assert.equal((await call('configure_books', { productFeedback: false })).books.productFeedback, false)
		assert.doesNotMatch((await fetch(url + '/ledger/contacts', { headers: { Cookie: accountantCookie } })).headers.get('content-security-policy'), /buildplusbooks\.com/)
		// A revoke ends the sessions of the grant, and the passkey of the person opens nothing.
		await call('revoke_access', { grantId: browserAccountant.grant.id, reason: 'The browser settings test ended' })
		assert.equal((await settings(accountantCookie, { postedCoding: 'fixed' })).status, 401)
		const options = await (await postJson(url, '/ledger/auth/passkey/options', {}, { headers: { 'CF-Connecting-IP': '203.0.113.31' } })).json()
		const closed = await postJson(url, '/ledger/auth/passkey/verify', { response: browserAccountant.authenticator.authenticate(options) }, { headers: { 'CF-Connecting-IP': '203.0.113.31' } })
		assert.equal(closed.status, 401)
		// The browser has no other write on these paths.
		for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
			assert.equal((await fetch(url + '/ledger', { method, headers: { Cookie: cookie, Origin: url } })).status, 405)
			assert.equal((await fetch(url + '/ledger/api/entries', { method, headers: { Cookie: cookie, Origin: url } })).status, 405)
		}
		// The tools take a bearer token and no cookie.
		assert.equal((await fetch(url + '/mcp', { method: 'POST', headers: { Cookie: cookie } })).status, 401)
	})

	await t.test('A person signs in with a passkey, and an owner invites the others', async () => {
		const database = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
		t.after(() => database.close())
		const hash = (value) => createHash('sha256').update(value).digest('hex')
		const opens = async (cookie) => (await fetch(url + '/ledger/api/config', { headers: { Cookie: cookie } })).status === 200
		const secrets = []
		const setup = (token, name, ip = '203.0.113.40') => fetch(url + '/ledger/setup', {
			method: 'POST', redirect: 'manual', headers: { Origin: url, 'CF-Connecting-IP': ip }, body: new URLSearchParams({ token, name }),
		})

		// The owner sets up their account with the owner token, and registers a passkey.
		const wrongToken = await setup('not-the-owner-token', 'Olivia Owner')
		assert.equal(wrongToken.status, 401)
		assert.match(await wrongToken.text(), /The owner token is incorrect/)
		const olivia = await ownerSession(url, agentToken, { name: 'Olivia Owner', email: 'olivia@example.com' })
		// The cookie holds a random token. Lax keeps the session on a link from another site into the Ledger.
		assert.match(olivia.setCookie, /^ledger_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800$/)
		secrets.push(olivia.cookie.split('=')[1])
		const ownerGrants = () => call('list_access').then(({ grants }) => grants.filter(({ role, revokedAt, id }) => role === 'owner' && !revokedAt && id !== 'root'))
		const [ownerGrant] = await ownerGrants()
		assert.deepEqual([ownerGrant.name, ownerGrant.kind, ownerGrant.grantedByName, ownerGrant.personName, ownerGrant.personEmail],
			['Olivia Owner', 'person', 'Owner token of the deployment', 'Olivia Owner', 'olivia@example.com'])
		// A second setup makes no second owner. With the name of the owner, the owner token is the way back in:
		// it registers one more passkey for the same person.
		const second = await setup(agentToken, 'Someone Else')
		assert.equal(second.status, 409)
		assert.match(await second.text(), /An owner already signs in to these Books/)
		const recovery = await setup(agentToken, 'olivia owner')
		assert.equal(recovery.status, 303)
		const spare = await acceptInvite(url, url + recovery.headers.get('location'), { name: 'Ignored' })
		assert.equal((await ownerGrants()).length, 1)
		const account = async (cookie) => (await fetch(url + '/ledger/api/account', { headers: { Cookie: cookie } })).json()
		const ownerAccount = await account(spare.cookie)
		assert.deepEqual([ownerAccount.person.name, ownerAccount.passkeys.length, ownerAccount.grant.id, ownerAccount.passkeyCheck], ['Olivia Owner', 2, ownerGrant.id, true])

		// A sign-in passes once, on this origin and this host, with a counter that does not go down.
		const attempt = async (sign, ip = '203.0.113.41') => {
			const headers = { 'CF-Connecting-IP': ip }
			const options = await (await postJson(url, '/ledger/auth/passkey/options', {}, { headers })).json()
			const response = sign(options)
			return { response, result: await postJson(url, '/ledger/auth/passkey/verify', { response }, { headers }) }
		}
		const good = await attempt((options) => olivia.authenticator.authenticate(options, { counter: 50 }))
		assert.equal(good.result.status, 200)
		secrets.push(cookieOf(good.result).split('=')[1])
		const replay = await postJson(url, '/ledger/auth/passkey/verify', { response: good.response }, { headers: { 'CF-Connecting-IP': '203.0.113.41' } })
		assert.equal(replay.status, 401)
		assert.equal((await attempt((options) => olivia.authenticator.authenticate(options, { origin: 'https://example.com' }))).result.status, 401)
		assert.equal((await attempt((options) => olivia.authenticator.authenticate(options, { rpId: 'example.com' }))).result.status, 401)
		assert.equal((await attempt((options) => olivia.authenticator.authenticate(options, { counter: 10 }))).result.status, 401)
		const stranger = new Authenticator(url)
		stranger.register({ challenge: 'none', user: { id: 'none' } })
		const unknown = await attempt((options) => stranger.authenticate(options))
		assert.equal(unknown.result.status, 401)
		assert.equal((await unknown.result.json()).error, 'This passkey does not open these Books.')
		assert.equal((await attempt((options) => olivia.authenticator.authenticate(options, { counter: 51 }))).result.status, 200)

		// The owner invites a person in the browser. The invite runs as the grant of the owner, not as the owner token.
		const invite = (cookie, body) => postJson(url, '/ledger/api/access/invite', body, { cookie })
		const invitedResponse = await invite(olivia.cookie, { name: 'Ines Invited', role: 'bookkeeper', email: 'Ines@Example.com' })
		assert.equal(invitedResponse.status, 200)
		const invited = await invitedResponse.json()
		assert.deepEqual([invited.grant.role, invited.grant.grantedByName, invited.grant.personId, invited.emailed], ['bookkeeper', 'Olivia Owner', null, true])
		assert.match(invited.invite.link, new RegExp('^' + url + '/ledger/invite/[a-f0-9]{64}$'))
		secrets.push(invited.invite.link.split('/').at(-1))
		// The Books send the link to the address of the invite.
		const mail = (address) => database.prepare('SELECT subject, body FROM test_mail WHERE recipient = ? ORDER BY id').all(address)
		assert.equal(mail('ines@example.com')[0].body.includes(invited.invite.link), true)
		const listed = await call('list_access')
		assert.deepEqual(listed.invites.map(({ grantId, name, role, email }) => [grantId, name, role, email]), [[invited.grant.id, 'Ines Invited', 'bookkeeper', 'ines@example.com']])
		// A bookkeeper and a viewer do not invite, and the tool needs an owner.
		await viewer.refused('invite_person', { name: 'Friend', role: 'owner' }, /needs the role owner/)
		// The link shows a page with one script. The person confirms their name and registers a passkey.
		const invitePage = await fetch(invited.invite.link)
		assert.equal(invitePage.status, 200)
		assert.match(await invitePage.text(), /Join these Books[\s\S]*role bookkeeper[\s\S]*value="Ines Invited"/)
		// A passkey needs user verification.
		const code = invited.invite.link.split('/').at(-1)
		const weak = new Authenticator(url)
		const weakOptions = await (await postJson(url, '/ledger/auth/invite/options', { code, name: 'Ines Invited' })).json()
		assert.equal(weakOptions.authenticatorSelection.userVerification, 'required')
		assert.equal((await postJson(url, '/ledger/auth/invite/verify', { code, name: 'Ines Invited', response: weak.register(weakOptions, { userVerified: false }) })).status, 400)
		const ines = await acceptInvite(url, invited.invite.link, { name: 'Ines Invited' })
		const inesConfig = await (await fetch(url + '/ledger/api/config', { headers: { Cookie: ines.cookie } })).json()
		assert.deepEqual([inesConfig.viewer, inesConfig.role], ['Ines Invited', 'bookkeeper'])
		assert.equal((await account(ines.cookie)).person.email, 'ines@example.com')
		assert.equal((await call('list_access')).invites.length, 0)
		// An invite opens once.
		assert.equal((await fetch(invited.invite.link)).status, 404)
		assert.equal((await postJson(url, '/ledger/auth/invite/options', { code, name: 'Ines Invited' }, { headers: { 'CF-Connecting-IP': '203.0.113.42' } })).status, 404)
		// An invite ends after its time, and at a revoke of its grant.
		const expiredCode = 'e'.repeat(64)
		const expiring = await call('invite_person', { name: 'Late Reader', role: 'viewer' })
		database.prepare(`
			INSERT INTO verifications (id, type, target, code_hash, grant_id, created_at, created_by, expires_at)
			VALUES ('expired-invite', 'invite', ?, ?, ?, '2026-01-01T00:00:00.000Z', 'root', '2026-01-08T00:00:00.000Z')
		`).run('grant:' + expiring.grant.id, hash(expiredCode), expiring.grant.id)
		assert.equal((await fetch(url + '/ledger/invite/' + expiredCode)).status, 404)
		assert.equal((await fetch(expiring.invite.link)).status, 200)
		await call('revoke_access', { grantId: expiring.grant.id, reason: 'The invite went to the wrong person' })
		assert.equal((await fetch(expiring.invite.link)).status, 404)
		assert.equal((await call('list_access')).invites.length, 0)

		// A role change is a revoke and a new grant for the same person, with no new invite.
		assert.match(await refused('invite_person', { name: 'Ines Invited', role: 'viewer', personId: inesConfig.viewer }, /does not exist/), /person/)
		const inesPerson = (await call('list_access')).grants.find(({ id }) => id === invited.grant.id).personId
		await refused('invite_person', { name: 'Ines Invited', role: 'viewer', personId: inesPerson }, /has a grant with access/)
		await call('revoke_access', { grantId: invited.grant.id, reason: 'Ines moves to the role viewer' })
		assert.equal(await opens(ines.cookie), false)
		const regrant = await call('invite_person', { name: 'Ines Invited', role: 'viewer', personId: inesPerson })
		assert.deepEqual([regrant.invite, regrant.grant.personId, regrant.grant.role], [null, inesPerson, 'viewer'])
		const inesAgain = await passkeySignIn(url, ines.authenticator)
		assert.equal((await (await fetch(url + '/ledger/api/config', { headers: { Cookie: inesAgain.cookie } })).json()).role, 'viewer')
		assert.equal((await invite(inesAgain.cookie, { name: 'Friend', role: 'owner' })).status, 403)

		// A page of another site cannot sign out, and a request with no Origin is not from a page of the Worker.
		const logout = (cookie, headers) => fetch(url + '/ledger/logout', { redirect: 'manual', method: 'POST', headers: { Cookie: cookie, ...headers } })
		assert.equal((await logout(inesAgain.cookie, { Origin: 'https://example.com' })).status, 403)
		assert.equal((await logout(inesAgain.cookie, {})).status, 403)
		assert.equal(await opens(inesAgain.cookie), true)
		// Sign-out ends the session in the database. A copy of the cookie no longer opens the Ledger.
		const signedOut = await logout(inesAgain.cookie, { Origin: url })
		assert.equal(signedOut.status, 303)
		assert.match(signedOut.headers.get('set-cookie'), /^ledger_session=; .*Max-Age=0/)
		assert.equal(await opens(inesAgain.cookie), false)
		assert.match(await (await fetch(url + '/ledger', { headers: { Cookie: inesAgain.cookie } })).text(), /Sign in with a passkey/)
		secrets.push(inesAgain.cookie.split('=')[1])
		assert.ok(database.prepare('SELECT ended_at FROM browser_sessions WHERE token_hash = ?').get(hash(inesAgain.cookie.split('=')[1])).ended_at)
		// A cookie of the earlier sign-in with a pasted token opens nothing.
		assert.equal(await opens('ledger_view=' + 'a'.repeat(64)), false)

		// A session ends 7 days after sign-in and 12 hours after its last request.
		const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString()
		const session = database.prepare(`
			INSERT INTO browser_sessions (token_hash, grant_id, person_id, created_at, expires_at, last_seen_at, passkey_at) VALUES (?, ?, ?, ?, ?, ?, ?)
		`)
		const stored = (token, { created = 60, expiresIn = 3600, seen = 30, passkey = created }) => {
			session.run(hash(token), ownerGrant.id, ownerAccount.person.id, ago(created), ago(-expiresIn), ago(seen), passkey === null ? null : ago(passkey))
			return 'ledger_session=' + token
		}
		assert.equal(await opens(stored('1'.repeat(64), {})), true)
		assert.equal(await opens(stored('2'.repeat(64), { created: 8 * 86400, expiresIn: -60, seen: 30 })), false)
		assert.equal(await opens(stored('3'.repeat(64), { created: 14 * 3600, seen: 13 * 3600 })), false)
		const quiet = stored('4'.repeat(64), { created: 14 * 3600, seen: 11 * 3600 })
		assert.equal(await opens(quiet), true)
		// The request moved the time of the last request forward.
		assert.ok(database.prepare('SELECT last_seen_at FROM browser_sessions WHERE token_hash = ?').get(hash('4'.repeat(64))).last_seen_at > ago(120))
		// A change of access needs a passkey check in the last 10 minutes. The check gives a new session.
		const stale = await invite(quiet, { name: 'Friend', role: 'viewer' })
		assert.deepEqual([stale.status, await stale.json()], [403, { error: 'Confirm with your passkey to continue.', reauth: true }])
		const checked = await passkeySignIn(url, olivia.authenticator, { cookie: quiet })
		assert.equal(await opens(quiet), false)
		const friend = await invite(checked.cookie, { name: 'Friend', role: 'viewer' })
		assert.equal(friend.status, 200)
		// The owner revokes in the browser, with a reason.
		const friendGrant = (await friend.json()).grant
		assert.equal((await postJson(url, '/ledger/api/access/revoke', { grantId: friendGrant.id }, { cookie: checked.cookie })).status, 400)
		const revoked = await (await postJson(url, '/ledger/api/access/revoke', { grantId: friendGrant.id, reason: 'The invite was a test' }, { cookie: checked.cookie })).json()
		assert.deepEqual([revoked.revokedByName, revoked.revokeReason], ['Olivia Owner', 'The invite was a test'])
		const accessView = await (await fetch(url + '/ledger/api/access', { headers: { Cookie: checked.cookie } })).json()
		assert.equal(accessView.current.id, ownerGrant.id)
		assert.ok(accessView.grants.some(({ id, revokedAt }) => id === friendGrant.id && revokedAt))

		// The person manages their passkeys: one more, another name, and a removal. The last passkey stays.
		const write = (path, body, cookie = checked.cookie) => postJson(url, '/ledger/api/account/' + path, body, { cookie })
		const third = new Authenticator(url)
		const added = await write('passkeys', { response: third.register(await (await write('passkeys/options')).json()), name: 'Office laptop' })
		assert.equal(added.status, 200)
		const passkeys = (await added.json()).passkeys
		assert.deepEqual(passkeys.map(({ name }) => name).slice(2), ['Office laptop'])
		assert.equal((await (await write('passkeys/rename', { id: passkeys[2].id, name: 'Old laptop' })).json()).passkeys[2].name, 'Old laptop')
		assert.equal((await write('passkeys/rename', { id: 'no-such-passkey', name: 'Mine' })).status, 404)
		assert.equal((await (await write('passkeys/remove', { id: passkeys[2].id })).json()).passkeys.length, 2)
		// A removed passkey signs no one in.
		assert.equal((await attempt((options) => third.authenticate(options))).result.status, 401)
		const sam = await (async () => {
			const person = await personSession(url, call, { name: 'One Passkey' })
			const mine = (await account(person.cookie)).passkeys
			const last = await write('passkeys/remove', { id: mine[0].id }, person.cookie)
			assert.deepEqual([last.status, (await last.json()).error], [409, 'This is your only passkey. Add another passkey first, then remove this one.'])
			return person
		})()
		// A passkey of another person is not theirs to remove.
		assert.equal((await write('passkeys/remove', { id: passkeys[0].id }, sam.cookie)).status, 404)

		// A person holds 10 sessions. One more ends the oldest.
		const oldest = await passkeySignIn(url, sam.authenticator)
		await postJson(url, '/ledger/api/account/sign-out-everywhere', {}, { cookie: sam.cookie })
		assert.equal(await opens(oldest.cookie), false)
		const kept = []
		for (let count = 0; count < 11; count++) kept.push((await passkeySignIn(url, sam.authenticator)).cookie)
		assert.deepEqual(await Promise.all([kept[0], kept[1], kept[10]].map(opens)), [false, true, true])
		// Sign out everywhere ends each session of the person, and no session of another person.
		assert.equal((await postJson(url, '/ledger/api/account/sign-out-everywhere', {}, { cookie: kept[10] })).status, 200)
		assert.deepEqual(await Promise.all([kept[1], kept[10], checked.cookie].map(opens)), [false, false, true])

		// A code by email signs a person in on a device with no passkey. The answer is the same for an unknown address.
		const waitForMail = async (address, count) => {
			for (let attempt = 0; attempt < 50 && mail(address).length < count; attempt++) await delay(100)
			return mail(address)
		}
		const codeOf = (message) => message.body.match(/^([A-Z2-9]{4}-[A-Z2-9]{4})$/m)[1]
		const ask = (email) => postJson(url, '/ledger/auth/code', { email })
		const verify = (email, code, ip = '203.0.113.43') => postJson(url, '/ledger/auth/code/verify', { email, code }, { headers: { 'CF-Connecting-IP': ip } })
		assert.match(await (await fetch(url + '/ledger')).text(), /Email me a code/)
		const known = await ask('Olivia@example.com')
		const stranger2 = await ask('nobody@example.com')
		assert.deepEqual([known.status, await known.json()], [stranger2.status, await stranger2.json()])
		const [firstMail] = await waitForMail('olivia@example.com', 1)
		assert.equal(mail('nobody@example.com').length, 0)
		secrets.push(codeOf(firstMail).replace('-', ''))
		assert.equal((await verify('olivia@example.com', 'AAAA-AAAA')).status, 401)
		const byCode = await verify('olivia@example.com', codeOf(firstMail).toLowerCase())
		assert.equal(byCode.status, 200)
		const codeCookie = cookieOf(byCode)
		assert.equal((await account(codeCookie)).passkeyCheck, false)
		// A session of a code changes no access, and can register a passkey for the new device in its first 10 minutes.
		assert.equal((await invite(codeCookie, { name: 'Friend', role: 'viewer' })).status, 403)
		assert.equal((await write('email', { email: 'other@example.com' }, codeCookie)).status, 403)
		const newDevice = new Authenticator(url)
		assert.equal((await write('passkeys', { response: newDevice.register(await (await write('passkeys/options', {}, codeCookie)).json()) }, codeCookie)).status, 200)
		// A code works once, and 5 wrong tries end it.
		assert.equal((await verify('olivia@example.com', codeOf(firstMail))).status, 401)
		await ask('olivia@example.com')
		const [, secondMail] = await waitForMail('olivia@example.com', 2)
		for (let attempt = 0; attempt < 5; attempt++) assert.equal((await verify('olivia@example.com', 'BBBB-BBBB', '203.0.113.44')).status, 401)
		assert.equal((await verify('olivia@example.com', codeOf(secondMail), '203.0.113.45')).status, 401)
		// At most 5 codes go to one address in an hour.
		for (let count = 3; count <= 5; count++) {
			await ask('olivia@example.com')
			assert.equal((await waitForMail('olivia@example.com', count)).length, count)
		}
		await ask('olivia@example.com')
		await delay(500)
		assert.equal(mail('olivia@example.com').length, 5)
		// A new person joins with a code to the address of the invite, and registers no passkey.
		const mailed = await call('invite_person', { name: 'Emil Mailer', role: 'owner', email: 'emil@example.com' })
		const joinCode = mailed.invite.link.split('/').at(-1)
		assert.match(await (await fetch(mailed.invite.link)).text(), /Email a code to e•••@example\.com/)
		const join = (path, body) => postJson(url, '/ledger/auth/invite/' + path, { code: joinCode, name: 'Emil Mailer', ...body }, { headers: { 'CF-Connecting-IP': '203.0.113.46' } })
		assert.deepEqual(await (await join('code')).json(), { sent: true, to: 'e•••@example.com' })
		// The first email is the invite link, and the second is the code.
		const joinMail = (await waitForMail('emil@example.com', 2)).at(-1)
		assert.equal(joinMail.subject, 'Your code to join the Books')
		assert.equal((await join('code/verify', { emailCode: 'CCCC-CCCC' })).status, 401)
		const joined = await join('code/verify', { emailCode: codeOf(joinMail) })
		assert.equal(joined.status, 200)
		const emil = cookieOf(joined)
		const emilAccount = await account(emil)
		assert.deepEqual([emilAccount.person.name, emilAccount.person.email, emilAccount.passkeys.length, emilAccount.grant.role, emilAccount.passkeyCheck],
			['Emil Mailer', 'emil@example.com', 0, 'owner', false])
		// The invite opened once, and its code works once.
		assert.equal((await fetch(mailed.invite.link)).status, 404)
		assert.equal((await join('code/verify', { emailCode: codeOf(joinMail) })).status, 404)
		// An owner with no passkey works in the Books and changes no access: that needs a passkey.
		assert.equal(await opens(emil), true)
		const noPasskey = await invite(emil, { name: 'Friend', role: 'viewer' })
		assert.deepEqual([noPasskey.status, await noPasskey.json()], [403, { error: 'This change needs a passkey. Add a passkey under Sign-in, sign in with it, and try again.' }])
		// They add a passkey in the first 10 minutes of the session, sign in with it, and change the access.
		const emilKey = new Authenticator(url)
		assert.equal((await write('passkeys', { response: emilKey.register(await (await write('passkeys/options', {}, emil)).json()) }, emil)).status, 200)
		const emilSigned = await passkeySignIn(url, emilKey)
		assert.equal((await invite(emilSigned.cookie, { name: 'Friend of Emil', role: 'viewer' })).status, 200)
		// Later sign-ins of a person with no passkey are codes to the same address.
		const lone = await call('invite_person', { name: 'Lone Reader', role: 'viewer', email: 'lone@example.com' })
		const loneCode = lone.invite.link.split('/').at(-1)
		await postJson(url, '/ledger/auth/invite/code', { code: loneCode, name: 'Lone Reader' })
		const loneJoined = await postJson(url, '/ledger/auth/invite/code/verify', { code: loneCode, name: 'Lone Reader', emailCode: codeOf((await waitForMail('lone@example.com', 2)).at(-1)) })
		assert.equal(loneJoined.status, 200)
		await ask('lone@example.com')
		const loneAgain = await verify('lone@example.com', codeOf((await waitForMail('lone@example.com', 3)).at(-1)), '203.0.113.47')
		assert.equal(loneAgain.status, 200)
		assert.equal((await account(cookieOf(loneAgain))).person.name, 'Lone Reader')
		// A session of a code that is older than 10 minutes adds no passkey: the person signs in again first.
		const lonePerson = (await account(cookieOf(loneAgain))).person.id
		const oldCode = 'ledger_session=' + '5'.repeat(64)
		session.run(hash('5'.repeat(64)), lone.grant.id, lonePerson, ago(3600), ago(-3600), ago(30), null)
		const tooLate = await write('passkeys/options', {}, oldCode)
		assert.deepEqual([tooLate.status, (await tooLate.json()).reauth], [403, undefined])
		// An invite with no address, and one whose address a person already has, need a passkey.
		const plain = await call('invite_person', { name: 'No Address', role: 'viewer' })
		assert.equal((await (await fetch(plain.invite.link)).text()).includes('Email a code'), false)
		assert.equal((await postJson(url, '/ledger/auth/invite/code', { code: plain.invite.link.split('/').at(-1), name: 'No Address' })).status, 404)
		const taken = await call('invite_person', { name: 'Second Emil', role: 'viewer', email: 'emil@example.com' })
		assert.equal((await (await fetch(taken.invite.link)).text()).includes('Email a code'), false)
		assert.equal((await postJson(url, '/ledger/auth/invite/code', { code: taken.invite.link.split('/').at(-1), name: 'Second Emil' })).status, 404)

		// An owner changes the role of a person in Settings. The role of a grant is fixed, so the Books end
		// the grant and give a new one in one step. The person keeps their sign-in and signs in again.
		const post = (path, body, cookie = checked.cookie) => postJson(url, '/ledger/api/' + path, body, { cookie })
		const loneCookie = cookieOf(loneAgain)
		assert.equal((await post('access/role', { grantId: lone.grant.id, role: 'bookkeeper' }, loneCookie)).status, 403)
		const promoted = await post('access/role', { grantId: lone.grant.id, role: 'bookkeeper' })
		assert.equal(promoted.status, 200)
		const promotion = await promoted.json()
		assert.deepEqual([promotion.grant.role, promotion.grant.personId, promotion.grant.grantedByName, promotion.invite], ['bookkeeper', lonePerson, 'Olivia Owner', null])
		assert.equal(await opens(loneCookie), false)
		const grantsNow = (await call('list_access')).grants
		assert.deepEqual(grantsNow.filter(({ personId }) => personId === lonePerson).map(({ role, revokeReason }) => [role, revokeReason]),
			[['viewer', 'The role changed from viewer to bookkeeper.'], ['bookkeeper', null]])
		await ask('lone@example.com')
		const loneBookkeeper = await verify('lone@example.com', codeOf((await waitForMail('lone@example.com', 4)).at(-1)), '203.0.113.47')
		assert.equal((await (await fetch(url + '/ledger/api/config', { headers: { Cookie: cookieOf(loneBookkeeper) } })).json()).role, 'bookkeeper')
		// An owner does not change their own role, the same role is no change, and an agent keeps its role.
		const refusedRole = async (body, expected) => {
			const response = await post('access/role', body)
			assert.deepEqual([response.status, (await response.json()).error], [409, expected], JSON.stringify(body))
		}
		await refusedRole({ grantId: ownerGrant.id, role: 'viewer' }, 'You do not change your own role. Ask another owner.')
		await refusedRole({ grantId: promotion.grant.id, role: 'bookkeeper' }, 'This person has the role bookkeeper already.')
		await refusedRole({ grantId: access.accountant.grant.id, role: 'viewer' }, 'This person has a token and no sign-in. Revoke the grant, then invite them with the new role.')
		assert.equal((await post('access/role', { grantId: 'no-such-grant', role: 'viewer' })).status, 404)
		// A person who has not opened their invite gets a new invite with the new role, and the old link ends.
		const changedInvite = await (await post('access/role', { grantId: plain.grant.id, role: 'accountant' })).json()
		assert.deepEqual([changedInvite.grant.name, changedInvite.grant.role, changedInvite.grant.personId], ['No Address', 'accountant', null])
		assert.deepEqual([(await fetch(plain.invite.link)).status, (await fetch(changedInvite.invite.link)).status], [404, 200])
		// A new link replaces an invite that was lost. It keeps the name, the role, and the address.
		const renewed = await (await post('access/renew', { grantId: taken.grant.id })).json()
		assert.deepEqual([renewed.grant.name, renewed.grant.role, renewed.emailed], ['Second Emil', 'viewer', true])
		assert.deepEqual([(await fetch(taken.invite.link)).status, (await fetch(renewed.invite.link)).status], [404, 200])
		assert.equal((await post('access/renew', { grantId: promotion.grant.id })).status, 409)
		// An agent with an owner grant does the same with change_role.
		const byTool = await call('change_role', { grantId: renewed.grant.id, role: 'bookkeeper' })
		assert.deepEqual([byTool.grant.role, (await fetch(renewed.invite.link)).status, (await fetch(byTool.invite.link)).status], ['bookkeeper', 404, 200])
		await viewer.refused('change_role', { grantId: byTool.grant.id, role: 'owner' }, /needs the role owner/)

		// An owner sees how the Books send email, and sends a test to their own address.
		assert.equal((await fetch(url + '/ledger/api/mail', { headers: { Cookie: cookieOf(loneBookkeeper) } })).status, 403)
		const mailView = async () => (await fetch(url + '/ledger/api/mail', { headers: { Cookie: checked.cookie } })).json()
		assert.deepEqual(await mailView(), { provider: 'cloudflare', from: null, source: 'default', binding: false, resendKey: 'none', ready: true, problem: null })
		const tested = await post('mail/test', {})
		assert.deepEqual([tested.status, await tested.json()], [200, { sent: true, to: 'olivia@example.com' }])
		assert.equal(mail('olivia@example.com').at(-1).subject, 'Test email from the Books')
		// With email off, the sign-in page offers no code, no code goes out, and an invite needs a passkey.
		assert.equal((await post('mail', { provider: 'off', from: null }, cookieOf(loneBookkeeper))).status, 403)
		assert.deepEqual(await (await post('mail', { provider: 'off', from: null })).json(), { provider: 'off', from: null, source: 'settings', binding: false, resendKey: 'none', ready: false, problem: null })
		assert.equal((await (await fetch(url + '/ledger')).text()).includes('Email me a code'), false)
		assert.equal((await ask('olivia@example.com')).status, 404)
		assert.equal((await (await fetch(byTool.invite.link)).text()).includes('Email a code'), false)
		assert.equal((await post('mail/test', {})).status, 409)
		assert.equal((await (await post('mail', { provider: 'cloudflare', from: 'Books@Example.com' })).json()).from, 'books@example.com')
		assert.match(await (await fetch(url + '/ledger')).text(), /Email me a code/)

		// The person sets the address that takes their codes, with a passkey check. Two people do not share one.
		assert.equal((await write('email', { email: 'ines@example.com' })).status, 409)
		assert.equal((await write('email', { email: 'not an address' })).status, 400)
		assert.equal((await (await write('email', { email: 'Olivia.Owner@Example.com' })).json()).person.email, 'olivia.owner@example.com')
		assert.equal((await (await write('email', { email: null })).json()).person.email, null)

		// Ten failures from one client in 15 minutes stop its sign-in, even with a correct proof.
		const ip = '203.0.113.7'
		for (let attemptNumber = 1; attemptNumber <= 10; attemptNumber++) {
			assert.equal((await setup('wrong-token-' + attemptNumber, 'Olivia Owner', ip)).status, 401, 'attempt ' + attemptNumber)
		}
		const limited = await setup(agentToken, 'Olivia Owner', ip)
		assert.equal(limited.status, 429)
		const retryAfter = Number(limited.headers.get('retry-after'))
		assert.ok(retryAfter > 0 && retryAfter <= 900, String(retryAfter))
		assert.match(await limited.text(), /Too many sign-ins failed\. Try again in 1[45] minutes\./)
		assert.equal((await postJson(url, '/ledger/auth/passkey/options', {}, { headers: { 'CF-Connecting-IP': ip } })).status, 429)
		// A page of another site still cannot sign in, and another client still can.
		assert.equal((await postJson(url, '/ledger/auth/passkey/options', {}, { origin: 'https://example.com', headers: { 'CF-Connecting-IP': ip } })).status, 403)
		assert.equal(await opens((await passkeySignIn(url, olivia.authenticator, { ip: '198.51.100.4' })).cookie), true)
		// Once the failures leave the window, the client can sign in again.
		database.prepare("UPDATE browser_login_failures SET failed_at = '2000-01-01T00:00:00.000Z'").run()
		assert.equal(await opens((await passkeySignIn(url, olivia.authenticator, { ip })).cookie), true)
		assert.equal(database.prepare('SELECT COUNT(*) AS count FROM browser_login_failures').get().count, 0)

		// The tables hold hashes and public keys only: no session token, no invite code, no sign-in code,
		// no token of access, and no IP address.
		const rows = JSON.stringify(['browser_sessions', 'browser_login_failures', 'verifications', 'passkeys', 'people', 'person_grants']
			.map((table) => database.prepare(`SELECT * FROM ${table}`).all()))
		for (const secret of [...secrets, agentToken, ip, '198.51.100.4', '203.0.113.41', '127.0.0.1']) {
			assert.equal(rows.includes(secret), false, secret)
		}
		for (const token of secrets.slice(0, 2)) assert.ok(database.prepare('SELECT 1 FROM browser_sessions WHERE token_hash = ?').get(hash(token)))

		// The database keeps these records without the Worker.
		const fails = (sql, expected) => assert.throws(() => database.exec(sql), expected, sql)
		fails(`UPDATE browser_sessions SET ended_at = NULL WHERE token_hash = '${hash(inesAgain.cookie.split('=')[1])}'`, /browser_session_fixed/)
		fails(`UPDATE browser_sessions SET passkey_at = '2030-01-01T00:00:00.000Z' WHERE token_hash = '${hash('1'.repeat(64))}'`, /browser_session_fixed/)
		fails(`INSERT INTO browser_sessions (token_hash, grant_id, person_id, created_at, expires_at, last_seen_at)
			VALUES ('${'9'.repeat(64)}', 'root', '${ownerAccount.person.id}', '2026-01-01', '2026-01-02', '2026-01-01')`, /browser_session_invalid/)
		fails("UPDATE people SET name = 'Someone Else'", /person_fixed/)
		fails('DELETE FROM people', /person_fixed/)
		fails('DELETE FROM person_grants', /person_grant_fixed/)
		fails(`INSERT INTO person_grants (grant_id, person_id, linked_at, linked_by) VALUES ('root', '${ownerAccount.person.id}', '2026-01-01', 'root')`, /person_grant_invalid/)
		fails(`INSERT INTO person_grants (grant_id, person_id, linked_at, linked_by) VALUES ('${access.bookkeeper.grant.id}', '${ownerAccount.person.id}', '2026-01-01', 'root')`, /person_grant_invalid/)
		fails(`INSERT INTO person_grants (grant_id, person_id, linked_at, linked_by) VALUES ('${access.accountant.grant.id}', '${ownerAccount.person.id}', '2026-01-01', 'root')`, /person_has_grant/)
		fails('DELETE FROM passkeys', /passkey_fixed/)
		fails("UPDATE passkeys SET public_key = 'other'", /passkey_fixed/)
		fails('UPDATE passkeys SET counter = counter - 1 WHERE counter > 0', /passkey_fixed/)
		fails("UPDATE verifications SET used_at = NULL WHERE type = 'invite' AND used_at IS NOT NULL", /verification_used/)
		fails("UPDATE verifications SET expires_at = '2099-01-01T00:00:00.000Z' WHERE id = 'expired-invite'", /verification_(?:used|fixed)/)
		fails("DELETE FROM verifications WHERE type = 'invite'", /verification_fixed/)
	})


	let ledgerFile
	await t.test('A bank reconciliation accounts for each difference and guards the close', async () => {
		const refuse = async (who, action, name, args, expected) => {
			reconciliation.refusals.push([action, await who.refused(name, args, expected)])
		}
		// The bookkeeping agent of this step has its own grant. The first one is revoked above.
		const clerk = await connect((await call('grant_access', { name: 'Reconciliation agent', kind: 'agent', role: 'bookkeeper' })).token)
		// An account to reconcile is an Asset or Liability account.
		await refuse({ refused }, 'Mark the Office Expense account to reconcile', 'configure_books', {
			accounts: [{ ...accounts.find(({ id }) => id === 'supplies'), reconcile: true }],
		}, /Only an Asset or Liability account/)
		const marked = await call('configure_books', { accounts: [{ ...account('operating', 'Operating Account', 'asset', 'debit'), reconcile: true }] })
		assert.equal(marked.accounts.find(({ id }) => id === 'operating').reconcile, true)
		// A later save of the account that leaves out reconcile keeps it.
		const saved = await call('configure_books', { accounts: [account('operating', 'Operating Account', 'asset', 'debit')] })
		assert.equal(saved.accounts.find(({ id }) => id === 'operating').reconcile, true)

		const bankCheck = async () => (await call('get_close_status', { periodEnd: '2026-04-30' })).review.checks
			.find(({ check }) => check === 'bank_accounts_reconciled')
		assert.deepEqual(await bankCheck(), {
			check: 'bank_accounts_reconciled', severity: 'blocking', passed: false, count: 1, amount: '0', accountIds: ['operating'],
			items: [{ key: 'bank_accounts_reconciled/account:operating', accountId: 'operating', amount: '0' }],
		})

		// The bookkeeping agent enters two deposits and a check by hand.
		const book = (postingDate, memo, lines) => clerk.call('post_journal_entry', { postingDate, memo, idempotencyKey: memo, lines })
		const firstDeposit = await book('2026-04-13', 'Deposit for job 14', [line('operating', '20000'), line('sales', '-20000')])
		const secondDeposit = await book('2026-04-18', 'Deposit for job 15', [line('operating', '20000'), line('sales', '-20000')])
		const check = await book('2026-04-28', 'Check 1001 for supplies', [line('operating', '-6000'), line('supplies', '6000', coding)])

		const statement = {
			accountId: 'operating',
			mapping: { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } },
			csv: [
				'Date,Details,Amount,Id',
				'2026-04-01,Owner deposit,1000.00,op-1',
				'2026-04-06,Office supplies,-45.00,op-2',
				'2026-04-14,Customer deposit,200.00,op-3',
				'2026-04-30,Monthly fee,-5.00,op-4',
			].join('\n'),
		}
		const importRows = (rows) => clerk.call('import_bank_csv', { ...statement, mode: 'post', rows })
		const posted = await importRows([
			{ rowNumber: 2, offsetAccountId: 'capital' },
			{ rowNumber: 3, offsetAccountId: 'supplies', coding },
		])
		assert.deepEqual(posted.rows.map(({ status }) => status), ['posted', 'posted'])
		const preview = await clerk.call('import_bank_csv', { ...statement, mode: 'preview' })
		const deposit = preview.rows.find(({ rowNumber }) => rowNumber === 4)
		assert.equal(deposit.status, 'possible_match')
		assert.deepEqual(deposit.candidates.map(({ journalEntryId }) => journalEntryId), [firstDeposit.id, secondDeposit.id])
		// Mistake: the deposit of April 14 is the deposit of April 13, but the agent matches it to the deposit of April 18.
		const wrong = deposit.candidates.find(({ journalEntryId }) => journalEntryId === secondDeposit.id)
		assert.equal((await importRows([{ rowNumber: 4, matchJournalLineId: wrong.journalLineId }])).rows[0].status, 'matched')
		// Mistake: the agent enters the supplies payment again by hand. It also skips the fee of April 30.
		const duplicate = await book('2026-04-06', 'Office supplies entered by hand', [line('operating', '-4500'), line('supplies', '4500', coding)])

		const balance = { accountId: 'operating', statementDate: '2026-04-30', closingBalance: '115000', periodStart: '2026-04-01', openingBalance: '0' }
		await refuse(viewer, 'The viewer records a statement balance', 'record_statement_balance', balance, /needs the role bookkeeper/)
		const recorded = await clerk.call('record_statement_balance', balance)
		assert.equal(recorded.recordedBy.name, 'Reconciliation agent')
		assert.equal((await clerk.call('record_statement_balance', balance)).id, recorded.id)

		const reconcile = (who, more = {}) => who.call('reconcile_account', { accountId: 'operating', through: '2026-04-30', ...more })
		const run = async (step, more = {}) => {
			const result = await reconcile(viewer, more)
			reconciliation.runs.push({ step, result })
			if (result.difference !== null) {
				const parts = Object.values(result.differenceExplained).filter((amount) => amount !== null)
					.reduce((sum, amount) => sum + BigInt(amount), 0n)
				assert.equal(parts, BigInt(result.difference))
			}
			return result
		}
		const codes = (findings) => findings.map(({ code }) => code)
		const lines = (result) => result.outstandingJournalLines.map(({ journalEntryId, amount }) => [journalEntryId, amount])

		const first = await run('After the import with three mistakes')
		assert.deepEqual([first.status, first.ledgerBalance, first.statementBalance, first.difference], ['not_reconciled', '125000', '115000', '-10000'])
		assert.deepEqual(first.differenceExplained, {
			statementRowsWithoutJournalLine: '0', outstandingJournalLines: '-9500', statementRowsNotImported: null, statementRowsMissing: '-500', openingDifference: '0',
		})
		assert.deepEqual(codes(first.exceptions), ['statement_rows_missing'])
		assert.deepEqual(codes(first.warnings), ['possible_wrong_match', 'possible_duplicate'])
		assert.deepEqual(lines(first), [[duplicate.id, '-4500'], [firstDeposit.id, '20000'], [check.id, '-6000']])
		const [wrongMatch, twice] = first.warnings
		assert.deepEqual([wrongMatch.matchedJournalLineId, wrongMatch.closerJournalLineIds], [wrong.journalLineId, [first.outstandingJournalLines[1].journalLineId]])
		assert.deepEqual(twice.duplicateOf.map(({ journalEntryId, statementRowDate }) => [journalEntryId, statementRowDate]),
			[[posted.rows[1].journalEntryId, '2026-04-06']])
		// The daily balance of April 14 from online banking shows the wrong match as a row with no line through that date.
		await clerk.call('record_statement_balance', { accountId: 'operating', statementDate: '2026-04-14', closingBalance: '115500' })
		const midMonth = await run('Through April 14, with the daily balance', { through: '2026-04-14' })
		assert.deepEqual([midMonth.status, midMonth.ledgerBalance, midMonth.difference], ['not_reconciled', '111000', '4500'])
		assert.deepEqual(midMonth.differenceExplained, {
			statementRowsWithoutJournalLine: '20000', outstandingJournalLines: '-15500', statementRowsNotImported: null, statementRowsMissing: '0', openingDifference: '0',
		})
		assert.deepEqual(midMonth.statementRowsWithoutJournalLine.map(({ reason, bankDate, lineDate, journalEntryId }) => [reason, bankDate, lineDate, journalEntryId]),
			[['journal_line_after_through_date', '2026-04-14', '2026-04-18', secondDeposit.id]])
		assert.deepEqual(codes(midMonth.exceptions), ['statement_rows_without_journal_line'])
		// With the statement file, the reconciliation names the skipped row.
		const statementFile = { csv: statement.csv, mapping: statement.mapping }
		const named = await run('After the import, with the statement file', { statementFile })
		assert.deepEqual(named.differenceExplained, {
			statementRowsWithoutJournalLine: '0', outstandingJournalLines: '-9500', statementRowsNotImported: '-500',
			statementRowsMissing: '0', openingDifference: '0',
		})
		assert.deepEqual(codes(named.exceptions), ['statement_rows_not_imported'])
		assert.deepEqual(named.statementRowsNotImported.map(({ rowNumber, bankDate, description, amount, status }) => [rowNumber, bankDate, description, amount, status]),
			[[5, '2026-04-30', 'Monthly fee', '-500', 'ready']])
		assert.deepEqual(named.statementFile.rowsInPeriod, 4)
		await refuse(viewer, 'The viewer completes the reconciliation', 'reconcile_account',
			{ accountId: 'operating', through: '2026-04-30', complete: true }, /needs the role bookkeeper/)
		await refuse(clerk, 'Complete the reconciliation with the fee missing', 'reconcile_account',
			{ accountId: 'operating', through: '2026-04-30', complete: true, acceptWarnings: true }, /statement_rows_missing/)

		// The agent imports the fee and reverses the payment that it entered twice.
		const feeImport = (await importRows([{ rowNumber: 5, offsetAccountId: 'supplies', coding }])).rows[0]
		assert.equal(feeImport.status, 'posted')
		const reversal = await clerk.call('reverse_journal_entry', {
			entryId: duplicate.id, postingDate: '2026-04-06', idempotencyKey: 'Reverse the supplies entered by hand',
		})
		const second = await run('After the fee import and the reversal')
		assert.deepEqual([second.status, second.ledgerBalance, second.difference], ['reconciled', '129000', '-14000'])
		assert.deepEqual(codes(second.exceptions), [])
		assert.deepEqual(codes(second.warnings), ['possible_wrong_match'])
		assert.deepEqual(lines(second), [[firstDeposit.id, '20000'], [check.id, '-6000']])
		await refuse(clerk, 'Complete the reconciliation with the wrong match unreviewed', 'reconcile_account',
			{ accountId: 'operating', through: '2026-04-30', complete: true }, /possible_wrong_match/)
		const note = 'The deposits of April 13 and April 18 are both 200.00. The other one clears in May.'
		const done = await reconcile(clerk, { complete: true, acceptWarnings: true, note })
		assert.equal(done.reconciliation.completedBy.name, 'Reconciliation agent')
		assert.deepEqual([done.reconciliation.statementBalance, done.reconciliation.ledgerBalance, done.reconciliation.stale],
			['115000', '129000', false])
		assert.deepEqual(done.reconciliation.outstandingLineIds, second.outstandingJournalLines.map(({ journalLineId }) => journalLineId))
		reconciliation.completed = done
		// A second request returns the same reconciliation.
		assert.equal((await reconcile(clerk, { complete: true })).reconciliation.id, done.reconciliation.id)
		assert.deepEqual(await bankCheck(), { check: 'bank_accounts_reconciled', severity: 'blocking', passed: true, count: 0, amount: '0', accountIds: [] })

		// Mistake: after the reconciliation, the agent enters the April fee again by hand.
		const handFee = await book('2026-04-30', 'Monthly fee entered by hand', [line('operating', '-500'), line('supplies', '500', coding)])
		assert.equal((await bankCheck()).passed, false)
		const third = await run('After a fee entered by hand on April 30')
		assert.equal(third.reconciliation.stale, true)
		assert.deepEqual(codes(third.warnings), ['possible_wrong_match', 'possible_duplicate', 'reconciliation_stale'])
		await refuse(clerk, 'Complete the stale reconciliation again', 'reconcile_account',
			{ accountId: 'operating', through: '2026-04-30', complete: true, acceptWarnings: true }, /Reopen it with a reason/)

		// The close check fails. The accountant can still close with acceptFailedChecks, and the record keeps the failed check.
		await refuse(accountant, 'Close April while the reconciliation is stale', 'close_period', { periodEnd: '2026-04-30' }, /bank_accounts_reconciled/)
		const accepted = await accountant.call('close_period', { periodEnd: '2026-04-30', acceptFailedChecks: true, note: 'Close with the stale reconciliation' })
		assert.deepEqual(accepted.checks.find(({ check }) => check === 'bank_accounts_reconciled'), {
			check: 'bank_accounts_reconciled', severity: 'blocking', passed: false, count: 1, amount: '128500', accountIds: ['operating'],
			items: [{ key: 'bank_accounts_reconciled/account:operating', accountId: 'operating', amount: '128500' }],
		})
		const reopen = { accountId: 'operating', through: '2026-04-30', reason: 'Remove the fee entered by hand and reconcile again' }
		await refuse(accountant, 'Reopen the reconciliation while April is closed', 'reopen_reconciliation', reopen, /closed through 2026-04-30/)
		assert.equal((await accountant.call('reopen_period', { periodEnd: '2026-04-30', reason: 'Reconcile April again' })).closedThrough, '2026-01-31')
		await refuse(clerk, 'The bookkeeping agent reopens the reconciliation', 'reopen_reconciliation', reopen, /needs the role accountant/)
		await refuse(accountant, 'Reopen the reconciliation with no reason', 'reopen_reconciliation', { ...reopen, reason: ' ' }, /reason/i)
		const reopened = await accountant.call('reopen_reconciliation', reopen)
		assert.deepEqual([reopened.reconciledThrough, reopened.reopened.reopenReason, reopened.reopened.reopenedBy.name],
			[null, reopen.reason, 'Ana Reyes'])

		const feeReversal = await clerk.call('reverse_journal_entry', {
			entryId: handFee.id, postingDate: '2026-04-30', idempotencyKey: 'Reverse the fee entered by hand',
		})
		const fourth = await run('After the reopen and the reversal of the fee')
		assert.deepEqual([fourth.status, fourth.ledgerBalance, fourth.difference, fourth.reconciliation], ['reconciled', '129000', '-14000', null])
		const again = await reconcile(clerk, { complete: true, acceptWarnings: true, note })
		assert.notEqual(again.reconciliation.id, done.reconciliation.id)
		assert.equal((await bankCheck()).passed, true)
		const status = await viewer.call('list_reconciliations')
		assert.deepEqual(status.accounts, [{ accountId: 'operating', name: 'Operating Account', reconcile: true, reconciledThrough: '2026-04-30', stale: false }])
		assert.deepEqual(status.reconciliations.map(({ id, reopenReason }) => [id, reopenReason]),
			[[again.reconciliation.id, null], [done.reconciliation.id, reopen.reason]])
		reconciliation.status = status

		// A corrected statement balance makes the reconciliation of its date stale, and the close check fails.
		await clerk.call('record_statement_balance', { ...balance, closingBalance: '115100' })
		assert.equal((await viewer.call('list_reconciliations')).accounts[0].stale, true)
		assert.equal((await bankCheck()).passed, false)
		// The statement shows 1,150.00 after all. The latest record counts, so the reconciliation is current again.
		await clerk.call('record_statement_balance', balance)
		assert.equal((await viewer.call('list_reconciliations')).accounts[0].stale, false)
		assert.equal((await bankCheck()).passed, true)
		// The same values with another note make a new record.
		const noted = await clerk.call('record_statement_balance', { ...balance, note: 'Checked against the PDF statement' })
		assert.notEqual(noted.id, recorded.id)
		assert.equal(noted.note, 'Checked against the PDF statement')
		assert.deepEqual(codes((await reconcile(viewer)).warnings), ['statement_balance_changed', 'possible_wrong_match'])

		// Mistake: in May the agent reverses the imported fee. Its statement row of April 30 then has no journal line.
		const feeMistake = await clerk.call('reverse_journal_entry', { entryId: feeImport.journalEntryId, postingDate: '2026-05-04', idempotencyKey: 'Reverse the imported fee' })
		const may = await run('Through May 31, after the imported fee is reversed', { through: '2026-05-31' })
		assert.deepEqual(codes(may.exceptions), ['no_statement_balance', 'statement_rows_without_journal_line'])
		assert.deepEqual(may.statementRowsWithoutJournalLine.map(({ reason, bankDate, amount, reversalEntryId }) => [reason, bankDate, amount, reversalEntryId]),
			[['entry_reversed', '2026-04-30', '-500', feeMistake.id]])
		assert.equal(may.start.from, 'previous_reconciliation')
		// The April reconciliation stays current: the reversal posts after April 30.
		assert.equal((await reconcile(viewer)).reconciliation.stale, false)

		// The agent imports the fee row again. A new statement row replaces the row of the reversed entry.
		const feeRow = { rowNumber: 5, offsetAccountId: 'supplies', coding, postingDate: '2026-05-04' }
		const rowNumber5 = async () => (await clerk.call('import_bank_csv', { ...statement, mode: 'preview' })).rows.find(({ rowNumber }) => rowNumber === 5)
		assert.equal((await rowNumber5()).status, 'reversed_transaction')
		const unconfirmed = (await importRows([feeRow])).rows[0]
		assert.equal(unconfirmed.status, 'needs_review')
		reconciliation.refusals.push(['Import the reversed fee row again with no confirmation', unconfirmed.error])
		const reposted = (await importRows([{ ...feeRow, repostReversed: true }])).rows[0]
		assert.equal(reposted.status, 'reposted')
		assert.deepEqual([(await rowNumber5()).status, (await rowNumber5()).journalEntryId], ['already_posted', reposted.journalEntryId])

		// The bank corrects the supplies payment of April 6 to 46.00 with the same bank ID. The correction posts in May.
		const correction = { ...statement, csv: 'Date,Details,Amount,Id\n2026-04-06,Office supplies,-46.00,op-2' }
		assert.equal((await clerk.call('import_bank_csv', { ...correction, mode: 'preview' })).rows[0].status, 'changed_transaction')
		const corrected = (await clerk.call('import_bank_csv', { ...correction, mode: 'post', rows: [{
			rowNumber: 2, replaceJournalEntryId: posted.rows[1].journalEntryId, offsetAccountId: 'supplies', coding, postingDate: '2026-05-05',
		}] })).rows[0]
		assert.equal(corrected.status, 'corrected')

		// The May statement shows check 1001. An export of the banking app shows it again, and the agent posts it twice.
		const mayStatement = { ...statement, csv: 'Date,Details,Amount,Id\n2026-05-03,Check 1001,-60.00,op-5' }
		const clearing = (await clerk.call('import_bank_csv', { ...mayStatement, mode: 'preview' })).rows[0]
		assert.deepEqual([clearing.status, clearing.candidates[0].journalEntryId], ['possible_match', check.id])
		const cleared = await clerk.call('import_bank_csv', { ...mayStatement, mode: 'post', rows: [{ rowNumber: 2, matchJournalLineId: clearing.candidates[0].journalLineId }] })
		assert.equal(cleared.rows[0].status, 'matched')
		const appExport = {
			accountId: 'operating', csv: 'Date,Details,Amount\n2026-05-03,Check 1001,-60.00',
			mapping: { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } },
		}
		assert.equal((await clerk.call('import_bank_csv', { ...appExport, mode: 'preview' })).rows[0].status, 'possible_duplicate')
		const checkTwice = (await clerk.call('import_bank_csv', { ...appExport, mode: 'post', rows: [{
			rowNumber: 2, offsetAccountId: 'supplies', coding, acceptPossibleDuplicate: true,
		}] })).rows[0]
		assert.equal(checkTwice.status, 'posted')

		await clerk.call('record_statement_balance', {
			accountId: 'operating', statementDate: '2026-05-31', closingBalance: '108900', periodStart: '2026-05-01', openingBalance: '115000',
		})
		const mayTwice = await run('Through May 31, with check 1001 imported twice', { through: '2026-05-31' })
		assert.deepEqual([mayTwice.status, mayTwice.ledgerBalance, mayTwice.difference], ['not_reconciled', '122900', '-14000'])
		assert.deepEqual(mayTwice.differenceExplained, {
			statementRowsWithoutJournalLine: '0', outstandingJournalLines: '-20000', statementRowsNotImported: null, statementRowsMissing: '6000', openingDifference: '0',
		})
		assert.deepEqual(codes(mayTwice.exceptions), ['statement_rows_missing'])
		assert.deepEqual(codes(mayTwice.warnings), ['duplicate_statement_rows'])
		// The fee imported again and the bank correction each net to zero: the old row leaves with the reversal of its entry.
		assert.deepEqual(mayTwice.changesBeforeStart.map(({ change, bankDate, amount }) => [change, bankDate, amount]), [
			['row_added', '2026-04-06', '-4600'], ['row_added', '2026-04-30', '-500'],
			['row_replaced', '2026-04-06', '-4500'], ['row_replaced', '2026-04-30', '-500'],
		])
		assert.deepEqual(lines(mayTwice), [[firstDeposit.id, '20000']])

		// The agent reverses the second entry and records its row as a duplicate of the row of the bank statement.
		await clerk.call('reverse_journal_entry', { entryId: checkTwice.journalEntryId, postingDate: '2026-05-03', idempotencyKey: 'Reverse check 1001 posted twice' })
		// Before the duplicate record, the reversed row repeats a row that stands. The reconciliation says to record it, not to import it again.
		const reversedTwice = await run('Through May 31, after the second check is reversed', { through: '2026-05-31' })
		assert.deepEqual(codes(reversedTwice.exceptions), ['statement_rows_without_journal_line', 'statement_rows_missing'])
		assert.deepEqual(reversedTwice.statementRowsWithoutJournalLine.map(({ reason, bankDate, amount, repeatsRow }) => [reason, bankDate, amount, repeatsRow]),
			[['entry_reversed', '2026-05-03', '-6000', true]])
		assert.match(reversedTwice.exceptions[0].message, /mark_duplicate_statement_row/)
		// A second charge of the same amount is a separate transaction, so the message keeps both choices.
		assert.match(reversedTwice.exceptions[0].message, /separate transaction.*repostReversed/)
		assert.equal((await clerk.call('import_bank_csv', { ...appExport, mode: 'preview' })).rows[0].status, 'reversed_transaction')
		await refuse(clerk, 'Record the row of the bank statement as the duplicate', 'mark_duplicate_statement_row',
			{ accountId: 'operating', journalEntryId: check.id, duplicateOfJournalEntryId: checkTwice.journalEntryId }, /whose entry is reversed/)
		const withdrawn = await clerk.call('mark_duplicate_statement_row', {
			accountId: 'operating', journalEntryId: checkTwice.journalEntryId, duplicateOfJournalEntryId: check.id,
			note: 'The export of the banking app repeats the statement row.',
		})
		assert.deepEqual([withdrawn.row.bankDate, withdrawn.duplicateOf.journalEntryId], ['2026-05-03', check.id])
		const again5 = (await clerk.call('import_bank_csv', { ...appExport, mode: 'preview' })).rows[0]
		assert.deepEqual([again5.status, again5.journalEntryId], ['already_posted', check.id])

		const mayDone = await run('Through May 31, after the duplicate is recorded', { through: '2026-05-31' })
		assert.deepEqual([mayDone.status, mayDone.ledgerBalance, mayDone.difference], ['reconciled', '128900', '-20000'])
		assert.deepEqual([codes(mayDone.exceptions), codes(mayDone.warnings)], [[], []])
		assert.deepEqual(lines(mayDone), [[firstDeposit.id, '20000']])
		const mayRecord = await reconcile(clerk, { through: '2026-05-31', complete: true })
		assert.equal(mayRecord.reconciliation.through, '2026-05-31')

		// The rows of April changed after the April reconciliation, so it is stale. The May reconciliation
		// covers April 30, so the April close check passes.
		const afterMay = await viewer.call('list_reconciliations')
		assert.deepEqual(afterMay.reconciliations.slice(0, 2).map(({ through, stale }) => [through, stale]),
			[['2026-05-31', false], ['2026-04-30', true]])
		assert.equal((await bankCheck()).passed, true)
		// A fee dated May 20 that posts after the May reconciliation changes May, not April.
		await book('2026-05-20', 'Card terminal fee', [line('operating', '-1500'), line('supplies', '1500', coding)])
		const bankCheckAt = async (periodEnd, field = 'passed') => (await call('get_close_status', { periodEnd })).review.checks
			.find(({ check: name }) => name === 'bank_accounts_reconciled')[field]
		assert.deepEqual([await bankCheckAt('2026-04-30'), await bankCheckAt('2026-05-31')], [true, false])
		assert.equal((await call('get_close_status', { periodEnd: '2026-04-30' })).review.unreconciledAccounts, undefined)
		// No reconciliation starts early enough to cover February.
		assert.equal(await bankCheckAt('2026-02-28'), false)

		// The totals can hide a skipped row. The agent skips the interest of June 30 and imports the refund of
		// June 15 twice, the second time from an export with another description.
		await call('configure_books', { accounts: [account('savings', 'Savings Account', 'asset', 'debit')] })
		const savingsMapping = { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } }
		const savingsCsv = 'Date,Details,Amount\n2026-06-01,Transfer in,500.00\n2026-06-15,Refund,2.00\n2026-06-30,Interest,2.00'
		const savingsRows = await clerk.call('import_bank_csv', {
			accountId: 'savings', mapping: savingsMapping, csv: savingsCsv, mode: 'post',
			rows: [{ rowNumber: 2, offsetAccountId: 'capital' }, { rowNumber: 3, offsetAccountId: 'supplies', coding }],
		})
		assert.deepEqual(savingsRows.rows.map(({ status }) => status), ['posted', 'posted'])
		const appRefund = await clerk.call('import_bank_csv', {
			accountId: 'savings', mapping: savingsMapping, csv: 'Date,Details,Amount\n2026-06-15,REFUND 123,2.00', mode: 'post',
			rows: [{ rowNumber: 2, offsetAccountId: 'supplies', coding }],
		})
		assert.equal(appRefund.rows[0].status, 'posted')
		await clerk.call('record_statement_balance', {
			accountId: 'savings', statementDate: '2026-06-30', closingBalance: '50400', periodStart: '2026-06-01', openingBalance: '0',
		})
		const totalsOnly = await run('Savings through June 30, with the totals alone', { accountId: 'savings', through: '2026-06-30' })
		assert.deepEqual([totalsOnly.status, totalsOnly.difference, codes(totalsOnly.exceptions), codes(totalsOnly.warnings)],
			['reconciled', '0', [], []])
		// The CLI sends the statement file. The viewer can run it, and it names the skipped row.
		const savingsCsvPath = join(storage, 'savings.csv')
		const savingsOptionsPath = join(storage, 'savings-options.json')
		await writeFile(savingsCsvPath, savingsCsv)
		await writeFile(savingsOptionsPath, JSON.stringify({ accountId: 'savings', through: '2026-06-30', mapping: savingsMapping }))
		const cli = spawnSync(process.execPath, ['./scripts/reconcile-bank.mjs', savingsCsvPath, savingsOptionsPath], {
			env: { ...localEnv, LEDGER_URL: url, LEDGER_AGENT_TOKEN: access.viewer.token }, encoding: 'utf8', timeout: 15_000,
		})
		assert.equal(cli.status, 2, cli.stderr || String(cli.error))
		const withFile = JSON.parse(cli.stdout)
		reconciliation.runs.push({ step: 'Savings through June 30, with the statement file', result: withFile })
		assert.deepEqual(codes(withFile.exceptions), ['statement_rows_not_imported', 'statement_rows_missing'])
		assert.deepEqual(withFile.statementRowsNotImported.map(({ rowNumber, bankDate, description, amount, status }) => [rowNumber, bankDate, description, amount, status]),
			[[4, '2026-06-30', 'Interest', '200', 'ready']])
		assert.deepEqual(withFile.differenceExplained, {
			statementRowsWithoutJournalLine: '0', outstandingJournalLines: '0', statementRowsNotImported: '200',
			statementRowsMissing: '-200', openingDifference: '0',
		})
		// A file too large for one call sends the rows of the statement period. The result names the rows of the whole file.
		const earlier = Array.from({ length: 1000 }, (_, index) => `2026-05-${String(index % 31 + 1).padStart(2, '0')},Earlier ${index},1.00`)
		const largePath = join(storage, 'savings-large.csv')
		await writeFile(largePath, savingsCsv.replace('\n', '\n' + earlier.join('\n') + '\n'))
		const largeCli = spawnSync(process.execPath, ['./scripts/reconcile-bank.mjs', largePath, savingsOptionsPath], {
			env: { ...localEnv, LEDGER_URL: url, LEDGER_AGENT_TOKEN: access.viewer.token }, encoding: 'utf8', timeout: 15_000,
		})
		assert.equal(largeCli.status, 2, largeCli.stderr || String(largeCli.error))
		const fromLarge = JSON.parse(largeCli.stdout)
		assert.deepEqual(fromLarge.statementRowsNotImported.map(({ rowNumber, description }) => [rowNumber, description]), [[1004, 'Interest']])
		assert.match(fromLarge.exceptions[0].message, /: row 1004 \(2026-06-30, Interest/)
		assert.deepEqual(fromLarge.statementFile.rowsSent, { from: '2026-06-01', through: '2026-06-30', count: 3 })
		assert.deepEqual(fromLarge.differenceExplained, withFile.differenceExplained)

		// Some banks end each row with a comma that the header does not have. The row reads with the columns of the header.
		const trailing = await viewer.call('import_bank_csv', {
			accountId: 'savings', mapping: savingsMapping, mode: 'preview', csv: 'Date,Details,Amount\n2026-06-30,Interest,2.00,\n',
		})
		assert.deepEqual(trailing.rows.map(({ status, amount, error }) => [status, amount, error]), [['ready', '200', undefined]])

		// The first reconciliation of an account starts from the opening balance of its statement, and a line
		// before the start is part of the opening. A check of May that the bank shows after June waits instead.
		await call('configure_books', { accounts: [account('payroll', 'Payroll Account', 'asset', 'debit')] })
		await book('2026-05-01', 'Fund the payroll account', [line('payroll', '100000'), line('capital', '-100000')])
		const wages = await book('2026-05-28', 'Check 2001 for wages', [line('payroll', '-10000'), line('supplies', '10000', coding)])
		await clerk.call('record_statement_balance', {
			accountId: 'payroll', statementDate: '2026-06-30', closingBalance: '100000', periodStart: '2026-06-01', openingBalance: '100000',
		})
		const payroll = { accountId: 'payroll', through: '2026-06-30' }
		const payrollOpening = await run('Payroll through June 30, with a check of May that has not cleared', payroll)
		assert.deepEqual([payrollOpening.status, codes(payrollOpening.exceptions), payrollOpening.differenceExplained.openingDifference],
			['not_reconciled', ['opening_difference'], '10000'])
		assert.match(payrollOpening.exceptions[0].message, /outstandingAtStart/)
		// The response names the entry, so it stays out of the scenario document.
		await clerk.refused('reconcile_account', { ...payroll, outstandingAtStart: [appRefund.rows[0].journalEntryId] }, /has no line of Payroll Account/)
		const namedAtStart = await run('Payroll through June 30, with the check outstanding at the start', { ...payroll, outstandingAtStart: [wages.id] })
		assert.deepEqual([namedAtStart.status, namedAtStart.difference, namedAtStart.differenceExplained.openingDifference, lines(namedAtStart)],
			['reconciled', '10000', '0', [[wages.id, '-10000']]])
		const payrollDone = await reconcile(clerk, { ...payroll, outstandingAtStart: [wages.id], complete: true })
		assert.deepEqual(payrollDone.reconciliation.outstandingLineIds, [namedAtStart.outstandingJournalLines[0].journalLineId])
		// A later read of the date keeps the outstanding lines of the completed reconciliation.
		assert.deepEqual([(await reconcile(viewer, payroll)).status, lines(await reconcile(viewer, payroll))], ['reconciled', [[wages.id, '-10000']]])
		// The check clears in July, seven weeks after it was written. The outstanding line is a match at any date.
		const july = { accountId: 'payroll', mapping: savingsMapping, csv: 'Date,Details,Amount\n2026-07-15,Check 2001,-100.00' }
		const clears = (await clerk.call('import_bank_csv', { ...july, mode: 'preview' })).rows[0]
		assert.deepEqual([clears.status, clears.candidates.map(({ journalEntryId, outstanding }) => [journalEntryId, outstanding])],
			['possible_match', [[wages.id, true]]])
		const matchedLate = await clerk.call('import_bank_csv', { ...july, mode: 'post', rows: [{ rowNumber: 2, matchJournalLineId: clears.candidates[0].journalLineId }] })
		assert.equal(matchedLate.rows[0].status, 'matched')
		// One call names each account once.
		await refused('configure_books', { accounts: [account('payroll', 'Payroll Account', 'asset', 'debit'), account('payroll', 'Payroll', 'asset', 'debit')] },
			/List payroll once in accounts/)

		// A card that opens on July 1 is reconciled from that day. A close of June needs no reconciliation of it,
		// and its first reconciliation starts from the day and its opening balance, 0 unless the owner gives one.
		const card = { ...account('company-card', 'Company Card', 'liability', 'credit'), reconcile: true, reconcileFrom: '2026-07-01' }
		await call('configure_books', { accounts: [card] })
		assert.deepEqual((await call('get_books_config')).accounts.find(({ id }) => id === 'company-card'),
			{ ...card, description: null, reconcileOpeningBalance: '0' })
		const unreconciledAt = async (periodEnd) => (await bankCheckAt(periodEnd, 'accountIds')).includes('company-card')
		assert.deepEqual([await unreconciledAt('2026-06-30'), await unreconciledAt('2026-07-31')], [false, true])
		const charge = await clerk.call('import_bank_csv', {
			accountId: 'company-card', mapping: savingsMapping, csv: 'Date,Details,Amount\n2026-07-10,Paper supplies,-25.00', mode: 'post',
			rows: [{ rowNumber: 2, offsetAccountId: 'supplies', coding }],
		})
		assert.equal(charge.rows[0].status, 'posted')
		await clerk.call('record_statement_balance', { accountId: 'company-card', statementDate: '2026-07-31', closingBalance: '-2500' })
		await clerk.refused('reconcile_account', { accountId: 'company-card', through: '2026-06-30' }, /Company Card is reconciled from 2026-07-01/)
		const cardRun = await run('Company card through July 31, from the day it opens', { accountId: 'company-card', through: '2026-07-31' })
		assert.deepEqual([cardRun.status, cardRun.difference, cardRun.start],
			['reconciled', '0', { from: 'account_start', periodStart: '2026-07-01', openingBalance: '0' }])
		await reconcile(clerk, { accountId: 'company-card', through: '2026-07-31', complete: true })
		assert.equal(await unreconciledAt('2026-07-31'), false)
		// The completed reconciliation keeps its start, so the start stays until the reconciliation is reopened.
		await call('configure_books', { accounts: [card] })
		await refused('configure_books', { accounts: [{ ...card, reconcileFrom: '2026-06-01' }] }, /Reopen it before you change them/)
		await refused('configure_books', { accounts: [{ ...card, reconcileOpeningBalance: '-100' }] }, /Reopen it before you change them/)

		reconciliation.statementRows = [
			['2026-04-01', 'Owner deposit', '100000', 'Posted against Contributed Capital'],
			['2026-04-06', 'Office supplies', '-4500', 'Posted, then entered again by hand'],
			['2026-04-14', 'Customer deposit', '20000', 'Matched to the deposit of April 18, not April 13'],
			['2026-04-30', 'Monthly fee', '-500', 'Skipped, then posted'],
		]
		reconciliation.entries.push(
			await trace('Enter the supplies payment again by hand', 'The bookkeeping agent posts the payment of row 3 a second time. The entry has no statement row.',
				duplicate.id, '2026-04-06', [['operating', '-4500'], ['supplies', '4500']]),
			await trace('Reverse the payment entered twice', 'The possible duplicate warning names the imported entry. The agent reverses the entry it entered by hand.',
				reversal.id, '2026-04-06', [['operating', '4500'], ['supplies', '-4500']]),
		)
		reconciliation.references.push([duplicate.id, 'of the supplies entered by hand'])
		void feeReversal

		// The database keeps each statement balance and reconciliation without the Worker.
		const database = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
		try {
			const attempts = [
				['Change the statement balance of a reconciliation', 'UPDATE bank_reconciliations SET statement_balance = ledger_balance', /reconciliation_fixed/],
				['Delete a reconciliation', 'DELETE FROM bank_reconciliations', /reconciliation_fixed/],
				['Change a recorded statement balance', 'UPDATE bank_statement_balances SET closing_balance = 129000', /bank_statement_balance_fixed/],
				['Delete the statement balances', 'DELETE FROM bank_statement_balances', /bank_statement_balance_fixed/],
				['Move the reconcile start of an account that a reconciliation starts from', "UPDATE accounts SET reconcile_from = '2026-06-01' WHERE id = 'company-card'", /account_reconcile_start_used/],
				['Reopen the reconciliation with no reason', "UPDATE bank_reconciliations SET reopened_at = '2026-05-01T00:00:00.000Z', reopened_by = 'root', reopen_reason = '' WHERE reopened_at IS NULL", /reconciliation_fixed/],
			]
			for (const [action, sql, expected] of attempts) {
				let message = ''
				try {
					database.exec(sql)
				} catch (error) {
					message = error.message
				}
				assert.match(message, expected, action)
				reconciliation.guards.push([action, sql, message.match(expected)[0]])
			}
		} finally {
			database.close()
		}
	})

	await t.test('A custom scenario keeps a rule of the Books and guards the import and the close', async (step) => {
		rulebook = await scenarioRulebook(step)
	})

	await t.test('Payroll that spans a close records each period’s cost and clears the accrual on payday', async (step) => {
		const { url } = await startWorker(step)
		const { call, refused } = await connectWorker(step, url, agentToken)
		await call('configure_books', {
			name: 'Payroll Cutoff Books', currency: 'USD', timeZone: 'UTC',
			accounts: [
				account('checking', 'Checking', 'asset', 'debit'),
				account('capital', 'Contributed Capital', 'equity', 'credit'),
				account('field-payroll', 'Field Payroll', 'expense', 'debit'),
				account('accrued-payroll', 'Accrued Payroll', 'liability', 'credit'),
			],
			dimensions: [{ id: 'project', name: 'Project', values: ['Workshop'] }],
		})
		const project = { project: 'Workshop' }
		const post = (postingDate, memo, lines) => call('post_journal_entry', { postingDate, idempotencyKey: memo, memo, lines })
		const mayEnd = '2026-05-31'
		const payday = '2026-06-05'
		const mayRange = { from: '2026-05-01', to: mayEnd }
		await post('2026-05-01', 'Fund checking', [line('checking', '200000'), line('capital', '-200000')])
		const accrual = await post(mayEnd, 'Accrue May field payroll', [
			line('field-payroll', '60000', project), line('accrued-payroll', '-60000'),
		])
		const closed = await call('close_period', { periodEnd: mayEnd, note: 'May payroll accrual recorded' })
		assert.equal(closed.periodEnd, mayEnd)
		assert.ok(closed.checks.every(({ passed }) => passed))
		assert.deepEqual([closed.snapshot.expenses, closed.snapshot.liabilities], ['60000', '60000'])
		await refused('post_journal_entry', {
			postingDate: mayEnd, idempotencyKey: 'Backdated payroll', lines: [
				line('accrued-payroll', '60000'), line('field-payroll', '40000', project), line('checking', '-100000'),
			],
		}, /closed through 2026-05-31/)

		const payment = await post(payday, 'Pay field payroll', [
			line('accrued-payroll', '60000'), line('field-payroll', '40000', project), line('checking', '-100000'),
		])
		const input = {
			accountId: 'checking', csv: 'Date,Details,Amount\n2026-06-05,Workshop payroll,-1000.00\n',
			mapping: { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } },
		}
		const preview = (await call('import_bank_csv', { ...input, mode: 'preview' })).rows[0]
		const match = preview.candidates.find(({ kind, journalEntryId }) => kind === 'match' && journalEntryId === payment.id)
		assert.ok(match, 'The bank row should match the payroll payment already in the Journal.')
		const imported = (await call('import_bank_csv', {
			...input, mode: 'post', rows: [{ rowNumber: 2, matchJournalLineId: match.journalLineId }],
		})).rows[0]
		assert.deepEqual([imported.status, imported.journalEntryId], ['matched', payment.id])
		assert.equal((await call('list_journal_entries')).entries.length, 3)

		const [accruedEntry, paidEntry] = await Promise.all([accrual, payment].map(({ id }) => call('get_journal_entry', { entryId: id })))
		const [mayProfit, juneProfit, maySheet, juneSheet] = await Promise.all([
			call('get_profit_and_loss', mayRange), call('get_profit_and_loss', { from: '2026-06-01', to: payday }),
			call('get_balance_sheet', { asOf: mayEnd }), call('get_balance_sheet', { asOf: payday }),
		])
		assert.deepEqual([mayProfit.expenses, juneProfit.expenses], ['60000', '40000'])
		assert.deepEqual([maySheet.liabilities, juneSheet.liabilities], ['60000', '0'])
		assert.deepEqual([maySheet.assets, juneSheet.assets], ['200000', '100000'])
		assert.equal((await call('get_close_status')).closedThrough, mayEnd)
		payroll = {
			entries: [
				{ title: 'Accrue the May work', explanation: 'Post 600.00 to Field Payroll for the Workshop and credit Accrued Payroll. Checking has no payroll payment in May.', entry: accruedEntry },
				{ title: 'Clear the liability on payday', explanation: 'Debit Accrued Payroll for the May amount and Field Payroll for the June work. Credit Checking for the full payment.', entry: paidEntry },
			],
			periods: [[mayProfit, maySheet], [juneProfit, juneSheet]], closed, bankStatus: imported.status,
		}
	})

	await t.test('Automated close: coding rules, import tiers, flux review, and item acknowledgment', async (step) => {
		const { url } = await startWorker(step)
		const { call, refused } = await connectWorker(step, url, agentToken)
		await call('configure_books', {
			name: 'Automated Close Books', currency: 'USD', timeZone: 'UTC',
			accounts: [
				account('checking', 'Checking', 'asset', 'debit', { section: 'cash' }),
				account('capital', 'Contributed Capital', 'equity', 'credit'),
				account('sales', 'Sales', 'revenue', 'credit', { section: 'operating' }),
				account('software', 'Software', 'expense', 'debit', { section: 'operating' }),
				account('supplies', 'Office Supplies', 'expense', 'debit', { section: 'operating' }),
				account('meals', 'Meals', 'expense', 'debit', { section: 'operating' }),
			],
		})
		const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
		await call('post_journal_entry', {
			postingDate: '2026-01-01', idempotencyKey: 'ac-capital', memo: 'Fund checking',
			lines: [line('checking', '500000'), line('capital', '-500000')],
		})
		// January statement history: 3 agreeing coffee rows (history_high), 1 office row (history_medium), and 500.00 of meals.
		const janCsv = [
			'Date,Description,Amount',
			'2026-01-05,SQ *BLUE BOTTLE COFFEE #1,-10.00',
			'2026-01-12,SQ *BLUE BOTTLE COFFEE #2,-10.00',
			'2026-01-19,SQ *BLUE BOTTLE COFFEE #3,-10.00',
			'2026-01-22,STAPLES OFFICE #401,-40.00',
			'2026-01-25,TEAM LUNCH BISTRO,-500.00',
		].join('\n')
		await call('import_bank_csv', {
			mode: 'post', accountId: 'checking', csv: janCsv, mapping,
			rows: [
				{ rowNumber: 2, offsetAccountId: 'supplies' },
				{ rowNumber: 3, offsetAccountId: 'supplies' },
				{ rowNumber: 4, offsetAccountId: 'supplies' },
				{ rowNumber: 5, offsetAccountId: 'supplies' },
				{ rowNumber: 6, offsetAccountId: 'meals' },
			],
		})
		await call('close_period', { periodEnd: '2026-01-31', note: 'January baseline closed' })

		// Save a coding check for Figma and a review-severity flux check for Meals.
		const codingScenario = await call('upsert_accounting_scenario', {
			id: 'coding-policy', expectedRevision: 0, title: 'Software coding rules',
			rule: 'Figma charges post to Software automatically.',
			confirmedBy: 'Owner', confirmedOn: '2026-01-31', tags: ['coding'],
			checks: [{
				key: 'figma', kind: 'statement_rule', accountId: 'checking', label: 'Figma subscriptions',
				match: { payeeKeys: ['figma inc'], direction: 'out' },
				code: { offsetAccountId: 'software', priority: 10, autoPost: true },
			}],
		})
		const reviewScenario = await call('upsert_accounting_scenario', {
			id: 'month-end-review', expectedRevision: 0, title: 'Month-end review',
			rule: 'Flag Meals when period activity changes by at least 200.00 and 50%.',
			confirmedBy: 'Owner', confirmedOn: '2026-01-31', tags: ['close'],
			checks: [{
				key: 'meals-flux', severity: 'review', kind: 'flux', label: 'Meals period-over-period flux',
				scope: { accountIds: ['meals'] }, amount: '20000', percent: 50,
			}],
		})

		// Post an unmatched manual deposit so February's CSV exercises every tier: match, rule, history_high, history_medium, needs_review.
		const manualDeposit = await call('post_journal_entry', {
			postingDate: '2026-02-01', idempotencyKey: 'ac-deposit', memo: 'Client wire deposit',
			lines: [line('checking', '100000'), line('sales', '-100000')],
		})
		const febCsv = [
			'Date,Description,Amount',
			'2026-02-01,Client Wire Deposit,1000.00',
			'2026-02-03,FIGMA INC #8841,-15.00',
			'2026-02-06,SQ *BLUE BOTTLE COFFEE #4,-12.00',
			'2026-02-10,STAPLES OFFICE #402,-35.00',
			'2026-02-14,OFFSITE CATERING CO,-840.00',
		].join('\n')
		const preview = await call('import_bank_csv', { mode: 'preview', accountId: 'checking', csv: febCsv, mapping })
		assert.deepEqual(preview.rows.map((row) => row.suggestion.tier), ['match', 'rule', 'history_high', 'history_medium', 'needs_review'])

		const matchCandidate = preview.rows[0].candidates.find(({ kind, journalEntryId }) => kind === 'match' && journalEntryId === manualDeposit.id)
		const posted = await call('import_bank_csv', {
			mode: 'post', accountId: 'checking', csv: febCsv, mapping,
			rows: [
				{ rowNumber: 2, matchJournalLineId: matchCandidate.journalLineId },
				{ rowNumber: 3, acceptSuggestion: 'rule' },
				{ rowNumber: 4, acceptSuggestion: 'history_high' },
				{ rowNumber: 5, acceptSuggestion: 'history_medium' },
				{ rowNumber: 6, offsetAccountId: 'meals' },
			],
		})
		assert.deepEqual(posted.rows.map((row) => row.status), ['matched', 'posted', 'posted', 'posted', 'posted'])

		// Close preview flags meals-flux (+68.0%). acceptFailedChecks does not bypass review items.
		const reviewBefore = (await call('get_close_status', { periodEnd: '2026-02-28' })).review
		const fluxItem = reviewBefore.checks.find(({ check }) => check === 'review_items').items[0]
		assert.equal(fluxItem.key, 'month-end-review/meals-flux/account:meals')
		assert.equal(fluxItem.detail, '+68.0%')
		const refusal = await refused('close_period', {
			periodEnd: '2026-02-28', acceptFailedChecks: true, note: 'Attempt to skip review item',
		}, /review items need a current acknowledgment/)

		// Acknowledge the flux item with an explanation and close February.
		const note = 'Team offsite dinner in February increased meals by 340.00 over January.'
		await call('acknowledge_close_items', { periodEnd: '2026-02-28', items: [{ key: fluxItem.key, note }] })
		const closed = await call('close_period', { periodEnd: '2026-02-28' })
		const closedReview = closed.checks.find(({ check }) => check === 'review_items')
		assert.equal(closedReview.passed, true)
		assert.equal(closedReview.items[0].acknowledgment.note, note)

		automatedClose = {
			codingScenario,
			reviewScenario,
			previewRows: preview.rows,
			postedRows: posted.rows,
			fluxItem,
			refusal,
			note,
			closed,
		}
	})

	await t.test('The scenario documents match the Journal and reports of the Worker', async () => {
		const config = await call('get_books_config')
		const journal = await call('list_journal_entries', { limit: 100 })
		assert.equal(journal.nextCursor, null)
		assert.equal(journal.entries.length, 60)
		const entries = await Promise.all(journal.entries.map(({ id }) => call('get_journal_entry', { entryId: id })))
		// Each balance comes from the reports of the Worker, with debits positive.
		const cutoffs = ['2025-12-31', '2026-01-31', '2026-02-06', '2026-02-28', '2026-03-31']
		const balances = await Promise.all(cutoffs.map(async (asOf) => {
			const [sheet, profit] = await Promise.all([
				call('get_balance_sheet', { asOf }),
				call('get_profit_and_loss', { from: '2025-12-31', to: asOf }),
			])
			const reported = [...sheet.accounts, ...profit.accounts]
			assert.equal(reported.reduce((sum, { signedAmount }) => sum + BigInt(signedAmount), 0n), 0n)
			return { asOf, accounts: reported }
		}))
		assert.deepEqual(
			balances[2].accounts.filter(({ signedAmount }) => signedAmount !== '0')
				.map(({ accountId, signedAmount }) => [accountId, signedAmount]).sort(),
			[['capital', '-10000'], ['cash', '23600'], ['payables', '-1500'], ['sales', '-14000'], ['sales-tax', '-800'], ['supplies', '2700']],
		)
		ledgerFile = beancountLedger({ config, entries, balances })
		const beancountDocument = new URL('../docs/accounting-scenarios.beancount', import.meta.url)
		if (updateDocuments) await writeFile(beancountDocument, ledgerFile)
		else {
			assert.equal(await readFile(beancountDocument, 'utf8'), ledgerFile,
				'The Beancount export changed. Review the postings and run npm run docs:scenarios.')
		}

		const references = new Map([
			[contact.id, 'New Customer Name'],
			[invoice.id, issued.number],
			[invoice.lines[0].id, issued.number + ' line 1'],
			[sales[3].entry.source.id, 'receipt row 2'],
			[cost.id, 'of the January 31 supplier cost'],
			[close.late[1].entry.source.id, 'courier row 2'],
			...payments.map(({ entry }, index) => [entry.source.id, 'row ' + matched.rows[index].rowNumber]),
			...voided.references, ...bills.references, ...settlement.references, ...bank.references,
			...reconciliation.references,
		])
		await checkScenarioDocument({
			sales, invoice: issued, profitReports, balanceSheets, references, close, guards, voided, access, bills, settlement, statements, bank,
			reconciliation, rulebook, payroll, automatedClose,
			csv: {
				payments,
				first: { label: 'First export', rows: matched.rows },
				overlap: { label: 'Overlapping export', rows: overlap.rows },
				receiptRetry: repeatedReceipt,
			},
		})
	})

	await t.test('Beancount computes the same balances from the same Journal', async (step) => {
		const command = beanCheckCommand()
		if (!command) {
			assert.notEqual(process.env.REQUIRE_BEANCOUNT, '1', 'Install Beancount or uv to run the cross-check.')
			step.skip('Install Beancount or uv to run this check.')
			return
		}
		assert.ok(ledgerFile, 'The Beancount export is missing.')
		assert.equal(beanCheck(command, ledgerFile), '')
		// A difference of one cent in a reported balance fails the check.
		const wrong = ledgerFile.replace('236.00 ~ 0 USD', '236.01 ~ 0 USD')
		assert.notEqual(wrong, ledgerFile)
		assert.match(beanCheck(command, wrong), /Balance failed for 'Assets:Checking'/)
		// An entry that does not balance fails the check.
		const unbalanced = ledgerFile.replace(/(Equity:Contributed-Capital\s+)-100\.00 USD/, '$1-99.00 USD')
		assert.notEqual(unbalanced, ledgerFile)
		assert.match(beanCheck(command, unbalanced), /does not balance/)
		// The reference fixture has the same events, written by hand.
		const fixture = await readFile(new URL('./fixtures/cloudflare-ledger-baseline.beancount', import.meta.url), 'utf8')
		assert.equal(beanCheck(command, fixture), '')
	})

	// This step is last. Either request can post first, so its entry stays out of the scenario documents.
	await t.test('Opposite statement imports cannot both post the same transfer', async () => {
		const mapping = { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } }
		const postFrom = (accountId, offsetAccountId, amount) => call('import_bank_csv', {
			mode: 'post', csv: 'Date,Details,Amount\n2026-04-01,Card payment,' + amount,
			accountId, mapping, rows: [{ rowNumber: 2, offsetAccountId }],
		}).then((result) => result.rows[0])
		const results = await Promise.all([postFrom('cash', 'card', '-700.00'), postFrom('card', 'cash', '700.00')])
		assert.deepEqual(results.map((row) => row.status).sort(), ['needs_review', 'posted'])
		assert.match(results.find((row) => row.status === 'needs_review').error, /match|Journal Line/i)
	})


	await t.test('Custom scenarios check posted work without changing it', async () => {
		const id = 'reference-receipt-and-month'
		const title = 'Review the January receipt and earlier profit'
		const checks = [
			{ kind: 'profit_and_loss', from: '2025-12-31', to: '2025-12-31', metric: 'netProfit', expected: '2000' },
			{ kind: 'balance_sheet', asOf: '2026-01-20', metric: 'assets', expected: '24800' },
			{ kind: 'journal_entry', entryId: postedReceipt.journalEntryId, expected: {
				postingDate: '2026-01-20', lines: [line('cash', '12800'), line('receivables', '-12800')],
			} },
		]
		const input = { id, title, checks }
		await viewer.refused('upsert_accounting_scenario', input, /role accountant/)
		const saved = await accountant.call('upsert_accounting_scenario', input)
		assert.equal(saved.revision, 1)
		assert.equal(saved.updatedBy, access.accountant.grant.id)
		assert.equal((await accountant.call('upsert_accounting_scenario', input)).revision, 1)
		assert.deepEqual((await viewer.call('list_accounting_scenarios')).scenarios.map(({ id, revision }) => [id, revision]), [[id, 1]])
		const checked = await viewer.call('run_accounting_scenario', { id })
		assert.equal(checked.passed, true)
		assert.deepEqual(checked.results.map(({ passed }) => passed), [true, true, true])

		const changed = [
			{ ...checks[0], expected: '1999' }, checks[1],
			{ ...checks[2], entryId: 'missing-entry' },
		]
		await accountant.refused('upsert_accounting_scenario', { ...input, checks: changed }, /current revision/)
		const updated = await accountant.call('upsert_accounting_scenario', { ...input, checks: changed, expectedRevision: 1 })
		assert.equal(updated.revision, 2)
		const failed = await viewer.call('run_accounting_scenario', { id })
		assert.equal(failed.passed, false)
		assert.deepEqual(failed.results.map(({ passed, actual }) => [passed, actual]), [
			[false, '2000'], [true, '24800'], [false, null],
		])
		assert.equal(failed.scenario.checks[0].expected, '1999')
		assert.equal((await viewer.call('list_accounting_scenarios')).scenarios[0].revision, 2)
	})

	await t.test('Each change outside the Journal records its grant, its time, and what changed', async () => {
		const clerk = await connect((await call('grant_access', { name: 'Front desk', kind: 'person', role: 'bookkeeper' })).token)
		const clerkId = (await clerk.call('get_my_access')).id
		const started = new Date().toISOString()
		const summary = (changes) => changes.map(({ action, changedBy, before, after }) => [action, changedBy.id, before, after])

		// A Contact: the tax ID shows only that it is stored, never the number or its last digits.
		const supplier = await clerk.call('save_contact', { name: 'Courier Co', email: 'ops@courier.example' })
		const changed = await clerk.call('save_contact', {
			id: supplier.id, revision: supplier.revision, name: 'Courier Company', email: 'ops@courier.example',
			tax: { registrationNumber: '555443333' },
		})
		await clerk.refused('save_contact', { id: supplier.id, revision: supplier.revision, name: 'Stale' }, /changed/)
		const contactHistory = (await viewer.call('get_contact', { contactId: supplier.id })).changes
		assert.equal(changed.maskedTaxId, '••••3333')
		assert.deepEqual(summary(contactHistory), [
			['create', clerkId, null, {
				billingAddress: null, businessName: null, email: 'ops@courier.example', name: 'Courier Co', phone: null,
				revision: 1, tax: null, taxId: null,
			}],
			['update', clerkId, { name: 'Courier Co', revision: 1, tax: null, taxId: null }, { name: 'Courier Company', revision: 2, tax: {}, taxId: 'encrypted' }],
		])
		assert.ok(contactHistory.every(({ changedAt }) => changedAt >= started))
		assert.equal(JSON.stringify(contactHistory).includes('3333'), false)

		// A draft Invoice and its edit.
		const lines = [{ description: 'Delivery', revenueAccountId: 'sales', unitPrice: '5000' }]
		const draft = await clerk.call('save_invoice', { contactId: supplier.id, number: 'INV-LOG', issueDate: '2026-04-02', lines })
		await clerk.call('save_invoice', {
			id: draft.id, revision: draft.revision, contactId: supplier.id, number: 'INV-LOG', issueDate: '2026-04-02',
			dueDate: '2026-05-02', lines: [{ ...lines[0], id: draft.lines[0].id, unitPrice: '5500' }],
		})
		const invoiceHistory = (await viewer.call('get_invoice', { invoiceId: draft.id })).changes
		assert.deepEqual(invoiceHistory.map(({ action, changedBy }) => [action, changedBy.name]), [['create', 'Front desk'], ['update', 'Front desk']])
		assert.deepEqual(Object.keys(invoiceHistory[1].after).sort(), ['dueDate', 'lines', 'revision'])
		assert.deepEqual([invoiceHistory[1].before.dueDate, invoiceHistory[1].after.dueDate], [null, '2026-05-02'])
		assert.deepEqual([invoiceHistory[1].before.lines[0].unitPrice, invoiceHistory[1].after.lines[0].unitPrice], ['5000', '5500'])

		// A draft Bill and its edit.
		const bill = await clerk.call('save_bill', {
			contactId: supplier.id, number: 'C-1', billDate: '2026-04-02', lines: [{ description: 'Courier', accountId: 'supplies', unitPrice: '900', coding }],
		})
		await clerk.call('save_bill', {
			id: bill.id, revision: bill.revision, contactId: supplier.id, number: 'C-1A', billDate: '2026-04-02',
			lines: [{ id: bill.lines[0].id, description: 'Courier', accountId: 'supplies', unitPrice: '900', coding }],
		})
		assert.deepEqual(summary((await viewer.call('get_bill', { billId: bill.id })).changes).at(-1),
			['update', clerkId, { number: 'C-1', revision: 1 }, { number: 'C-1A', revision: 2 }])

		// The issue and the void of a document are changes too. The Journal Entry of each also names its grant.
		const issueChange = (await call('get_invoice', { invoiceId: invoice.id })).changes.at(-1)
		assert.deepEqual([issueChange.before.status, issueChange.after.status, issueChange.after.journalEntryId], ['draft', 'issued', invoice.journalEntryId])
		const voids = (await viewer.call('list_changes', { entityType: 'invoice', limit: 100 })).changes.filter(({ after }) => after.status === 'void')
		assert.ok(voids.length > 0)

		// The settings and the chart: the record holds what changed, not the whole configuration.
		await clerk.refused('configure_books', { name: 'Clerk Books' }, /needs the role accountant/)
		const configured = await accountant.call('configure_books', {
			fiscalYearStartMonth: 4,
			accounts: [account('courier', 'Courier Expense', 'expense', 'debit')],
			dimensions: [{ id: 'project', name: 'Project', values: ['Courier'] }],
			requiredCoding: [...(await viewer.call('get_books_config')).requiredCoding, { accountId: 'courier', dimensionId: 'project' }],
		})
		assert.equal(configured.books.fiscalYearStartMonth, 4)
		const settings = (await viewer.call('list_changes', { entityType: 'books', grantId: access.accountant.grant.id })).changes
		assert.equal(settings.length, 1)
		assert.deepEqual([settings[0].action, settings[0].entityId], ['configure', 'books'])
		assert.deepEqual(settings[0].before, {
			accounts: { courier: null },
			dimensions: { project: { id: 'project', name: 'Project', values: ['Office', 'Studio'] } },
			fiscalYearStartMonth: 1,
			requiredCoding: [],
		})
		assert.deepEqual(settings[0].after, {
			accounts: { courier: { classification: 'expense', description: null, id: 'courier', name: 'Courier Expense', normalBalance: 'debit', reconcile: false } },
			dimensions: { project: { id: 'project', name: 'Project', values: ['Courier', 'Office', 'Studio'] } },
			fiscalYearStartMonth: 4,
			requiredCoding: [{ accountId: 'courier', dimensionId: 'project' }],
		})
		// A call that changes nothing records nothing.
		await accountant.call('configure_books', { fiscalYearStartMonth: 4 })
		assert.equal((await viewer.call('list_changes', { entityType: 'books', grantId: access.accountant.grant.id })).changes.length, 1)
		await accountant.call('configure_books', { fiscalYearStartMonth: 1 })

		// Each save of a scenario keeps its earlier checks.
		const scenario = (await viewer.call('list_changes', { entityType: 'accounting_scenario', entityId: 'reference-receipt-and-month' })).changes
		assert.deepEqual(scenario.map(({ action, changedBy }) => [action, changedBy.id]), [['update', access.accountant.grant.id], ['create', access.accountant.grant.id]])
		assert.deepEqual([scenario[0].before.checks[0].expected, scenario[0].after.checks[0].expected], ['2000', '1999'])

		// The records of one grant, a page at a time, latest first.
		const first = await viewer.call('list_changes', { grantId: clerkId, limit: 3 })
		const second = await viewer.call('list_changes', { grantId: clerkId, limit: 3, cursor: first.nextCursor })
		assert.deepEqual([...first.changes, ...second.changes].map(({ entityType, action }) => [entityType, action]), [
			['bill', 'update'], ['bill', 'create'], ['invoice', 'update'], ['invoice', 'create'], ['contact', 'update'], ['contact', 'create'],
		])
		assert.equal(second.nextCursor, null)
		await viewer.refused('list_changes', { grantId: access.accountant.grant.id, cursor: first.nextCursor }, /cursor is invalid/)
		assert.deepEqual((await viewer.call('list_changes', { grantId: clerkId, from: '2000-01-01', to: '2000-12-31' })).changes, [])
	})

})

// Migration 0015 gives a scenario saved before it the new columns with no
// value, and its current revision as the first row of the revision table.
test('The migration of the scenario rulebook keeps each saved scenario and starts its revisions', async () => {
	const directory = new URL('../migrations/', import.meta.url)
	const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort()
	const database = new DatabaseSync(':memory:')
	const migrate = async (name) => {
		database.exec('BEGIN')
		database.exec(await readFile(new URL(name, directory), 'utf8'))
		database.exec('COMMIT')
	}
	for (const name of names.filter((name) => name < '0015')) await migrate(name)
	const checks = JSON.stringify([{ kind: 'balance_sheet', asOf: '2025-12-31', metric: 'assets', expected: '12000' }])
	// Two saves before the migration: the scenario is at revision 2.
	database.prepare(`
		INSERT INTO accounting_scenarios (id, title, checks, revision, updated_at, updated_by)
		VALUES ('year-end-totals', 'Totals at the year end', ?, 1, '2026-01-02T00:00:00.000Z', 'root')
	`).run(checks)
	database.exec("UPDATE accounting_scenarios SET title = 'Totals of 2025', revision = 2, updated_at = '2026-01-03T00:00:00.000Z'")
	// An entry with the source reclass from before the migration stays as it is.
	database.exec(`
		INSERT INTO accounts (id, name, normal_balance, classification) VALUES ('cash', 'Checking', 'debit', 'asset'), ('fees', 'Fees', 'debit', 'expense');
		INSERT INTO books (id, name, currency, currency_scale) VALUES (1, 'Migration Books', 'USD', 2);
	`)
	const post = (id, sequence, source) => database.exec(`
		INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, source_type, source_id)
			VALUES ('${id}', date('now'), '${id}', 'direct', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'root', ${source ? `'reclass', '${source}'` : 'NULL, NULL'});
		INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount, source_type, source_id) VALUES
			('${id}-1', '${id}', 1, 'cash', 100, ${source ? `'reclass', '${source}'` : 'NULL, NULL'}),
			('${id}-2', '${id}', 2, 'fees', -100, ${source ? `'reclass', '${source}'` : 'NULL, NULL'});
		UPDATE journal_entries SET posted = 1, sequence = ${sequence} WHERE id = '${id}';
	`)
	post('imported', 1)
	post('moved', 2, 'imported')

	await migrate('0015_scenario_guardrails.sql')
	for (const name of names.filter((name) => name > '0015_scenario_guardrails.sql')) await migrate(name)
	assert.deepEqual({ ...database.prepare('SELECT title, checks, rule, rationale, confirmed_by, confirmed_on, tags, revision FROM accounting_scenarios').get() },
		{ title: 'Totals of 2025', checks, rule: null, rationale: null, confirmed_by: null, confirmed_on: null, tags: '[]', revision: 2 })
	const revisions = () => database.prepare('SELECT revision, definition, saved_at, saved_by FROM accounting_scenario_revisions ORDER BY revision').all()
		.map(({ definition, ...row }) => ({ ...row, definition: JSON.parse(definition) }))
	const definition = { title: 'Totals of 2025', rule: null, rationale: null, confirmedBy: null, confirmedOn: null, tags: [], checks: JSON.parse(checks) }
	assert.deepEqual(revisions(), [{ revision: 2, definition, saved_at: '2026-01-03T00:00:00.000Z', saved_by: 'root' }])
	// The next save is revision 3, with the words of the rule.
	database.exec(`
		UPDATE accounting_scenarios SET rule = 'The year-end totals agree with the filed return.', tags = '["close"]', revision = 3,
			updated_at = '2026-03-01T00:00:00.000Z'
	`)
	assert.deepEqual(revisions().map(({ revision, definition: saved }) => [revision, saved.rule, saved.tags]),
		[[2, null, []], [3, 'The year-end totals agree with the filed return.', ['close']]])
	assert.deepEqual(JSON.parse(database.prepare('SELECT after FROM change_log ORDER BY id DESC LIMIT 1').get().after),
		{ rule: 'The year-end totals agree with the filed return.', tags: ['close'], revision: 3 })
	assert.throws(() => database.exec("UPDATE accounting_scenarios SET title = 'Other', revision = 5"), /scenario_revision_invalid/)
	assert.throws(() => database.exec("INSERT OR REPLACE INTO accounting_scenarios (id, title, checks, revision, updated_at, updated_by) VALUES ('year-end-totals', 'Other', '[]', 1, '2026-03-02T00:00:00.000Z', 'root')"), /scenario_revision_fixed/)
	// The entries of before stay, and a new reclass names a posted entry.
	assert.equal(database.prepare("SELECT COUNT(*) AS entries FROM journal_entries WHERE source_type = 'reclass' AND posted = 1").get().entries, 1)
	post('moved-again', 3, 'imported')
	assert.throws(() => post('moved-nowhere', 4, 'no-entry'), /reclass_target_invalid/)
	assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
	database.close()
})

// A deployment with no LEDGER_TAX_KEY in its secrets file.
// The Worker then encrypts with a key derived from the owner token.
// D1 keeps no planner statistics, so SQLite plans the statement rule of a
// scenario from the indexes alone. This test loads each migration with no
// ANALYZE and reads the plan of the query in src/scenarios.ts. Each step of the chain finds the reclasses of an
// entry by the source index. The unique index of reverses_entry_id, where IS
// NULL matches almost every entry, made each step scan the Journal, and a rule
// of a few hundred rows overloaded D1.
test('A statement rule finds each reclass by the source index with no planner statistics', async () => {
	const directory = new URL('../migrations/', import.meta.url)
	const database = new DatabaseSync(':memory:')
	for (const name of (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort()) {
		database.exec(await readFile(new URL(name, directory), 'utf8'))
	}
	const source = await readFile(new URL('../src/scenarios.ts', import.meta.url), 'utf8')
	const start = source.indexOf('async function readStatementRule')
	const ctePos = source.indexOf('WITH RECURSIVE matched', start)
	const prepStart = source.lastIndexOf('db.prepare(`', ctePos)
	const sql = source.slice(prepStart + 'db.prepare(`'.length, source.indexOf('`).bind(', ctePos))
		.replace('${matchedFilterSql}', `row.account_id IN (SELECT value FROM json_each(?1))
				AND EXISTS (SELECT 1 FROM json_each(?3) AS part WHERE instr(lower(row.description), lower(part.value)) > 0)
				AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = row.source_key)
				AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates AS duplicate WHERE duplicate.source_key = row.source_key)
				AND NOT EXISTS (SELECT 1 FROM journal_entries AS reversal
					WHERE reversal.reverses_entry_id = row.journal_entry_id AND reversal.posted = 1)`)
		.replace('${MAX_CHECK_ITEMS}', '500')
	assert.match(sql, /WITH RECURSIVE matched/)
	const plan = database.prepare('EXPLAIN QUERY PLAN ' + sql)
		.all(JSON.stringify(['cash']), JSON.stringify(['savings']), JSON.stringify(['Transfer']))
		.map(({ detail }) => detail)
	const reclassSteps = plan.filter((detail) => /^SEARCH reclass /.test(detail))
	assert.ok(reclassSteps.includes('SEARCH reclass USING INDEX journal_entry_source (source_type=? AND source_id=?)'), plan.join('\n'))
	assert.deepEqual(plan.filter((detail) => /^(SCAN|SEARCH) (reclass|reversal|journal_entries|entry|corrected)\b/.test(detail) && !/ USING (INDEX|PRIMARY KEY)/.test(detail)), [])
	assert.deepEqual(reclassSteps.filter((detail) => detail.includes('reverses_entry_id')), [])
})


// loads the migrations before it, adds rows in SQLite, and runs it.
test('The migration that orders statement rows keeps each row and its guards', async () => {
	const directory = new URL('../migrations/', import.meta.url)
	const database = new DatabaseSync(':memory:')
	const migrate = async (name) => {
		database.exec('BEGIN')
		database.exec(await readFile(new URL(name, directory), 'utf8'))
		database.exec('COMMIT')
	}
	for (const name of ['0001_schema.sql', '0002_change_log.sql', '0003_bank_reconciliation.sql']) await migrate(name)
	database.exec(`
		INSERT INTO accounts (id, name, normal_balance, classification, reconcile) VALUES
			('cash', 'Checking', 'debit', 'asset', 1), ('fees', 'Fees', 'debit', 'expense', 0);
		INSERT INTO books (id, name, currency, currency_scale) VALUES (1, 'Migration Books', 'USD', 2);
	`)
	let sequence = 0
	const post = (id, amount, reverses = null) => database.exec(`
		INSERT INTO journal_entries (id, posting_date, idempotency_key, request_hash, recorded_at, posted_by, reverses_entry_id)
			VALUES ('${id}', '2026-01-05', '${id}', 'direct', '2026-01-05T00:00:00.000Z', 'root', ${reverses ? `'${reverses}'` : 'NULL'});
		INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES
			('${id}-1', '${id}', 1, 'cash', ${amount}), ('${id}-2', '${id}', 2, 'fees', ${-amount});
		UPDATE journal_entries SET posted = 1, sequence = ${++sequence} WHERE id = '${id}';
	`)
	const link = (key, entry, amount, more = {}) => database.prepare(`
		INSERT INTO bank_import_rows (source_key, account_id, bank_date, description, amount, file_fingerprint, row_number,
			bank_identity, row_fingerprint, occurrence, journal_entry_id, journal_line_id, supersedes_source_key, linked_by)
		VALUES (?, 'cash', '2026-01-05', 'Fee', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'root')
	`).run(key, String(amount), more.file ?? 'file-1', more.row ?? 2, more.identity ?? null,
		more.identity ? null : more.fingerprint ?? 'row-' + key, more.identity ? null : 1, entry, entry + '-1', more.supersedes ?? null)
	// A fee with a bank ID that the bank corrects, and a row with no bank ID.
	post('fee', -1000)
	link('first', 'fee', -1000, { identity: 'bank-1' })
	post('fee-reversal', 1000, 'fee')
	post('fee-corrected', -1200)
	link('second', 'fee-corrected', -1200, { identity: 'bank-1', supersedes: 'first', file: 'file-2' })
	post('charge', -300)
	link('third', 'charge', -300, { row: 3, fingerprint: 'charge-row' })
	const rows = () => database.prepare(`
		SELECT source_key, account_id, bank_date, description, amount, file_fingerprint, row_number, bank_identity,
			row_fingerprint, occurrence, journal_entry_id, journal_line_id, supersedes_source_key, linked_by
		FROM bank_import_rows ORDER BY rowid
	`).all()
	const before = rows()
	await migrate('0004_statement_row_order.sql')
	assert.deepEqual(rows(), before)
	assert.deepEqual(database.prepare('SELECT id, source_key FROM bank_import_rows ORDER BY id').all()
		.map(({ id, source_key }) => [id, source_key]), [[1, 'first'], [2, 'second'], [3, 'third']])
	assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
	assert.throws(() => database.exec("UPDATE bank_import_rows SET amount = '0'"), /bank_import_fixed/)
	assert.throws(() => database.exec('DELETE FROM bank_import_rows'), /bank_import_fixed/)
	assert.equal(database.prepare("SELECT COUNT(*) AS count FROM unmatched_statement_lines WHERE account_id = 'cash'").get().count, 0)
	// A row with no bank ID links again after a reversal of its entry. Before the reversal it does not.
	post('charge-again', -300)
	assert.throws(() => link('fourth', 'charge-again', -300, { row: 3, fingerprint: 'charge-row', supersedes: 'third' }), /bank_import_correction_conflict/)
	post('charge-reversal', 300, 'charge')
	link('fourth', 'charge-again', -300, { row: 3, fingerprint: 'charge-row', supersedes: 'third' })
	assert.equal(database.prepare("SELECT id FROM bank_import_rows WHERE source_key = 'fourth'").get().id, 4)
	database.close()
})

test('Without LEDGER_TAX_KEY a tax registration number is encrypted with the owner token', { timeout: 120_000 }, async (t) => {
	const { url, storage } = await startWorker(t, { withTaxKey: false })
	const mcp = new Client({ name: 'ledger-d1-test', version: '0.1.0' })
	await mcp.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
		requestInit: { headers: { Authorization: 'Bearer ' + agentToken } },
	}))
	t.after(() => mcp.close())
	const result = await mcp.callTool({ name: 'save_contact', arguments: {
		name: 'Supplier Without Key',
		tax: { registrationNumber: '987654321' },
	} })
	assert.equal(Boolean(result.isError), false, result.content[0]?.text)
	const contact = result.structuredContent.result
	assert.equal(JSON.stringify(contact).includes('987654321'), false)
	const database = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	t.after(() => database.close())
	const row = database.prepare('SELECT encrypted_tax_id, tax_last_four FROM contacts WHERE id = ?').get(contact.id)
	assert.match(row.encrypted_tax_id, /^v1o\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/)
	assert.equal(row.encrypted_tax_id.includes('987654321'), false)
	assert.equal(row.tax_last_four, '4321')
})

// The views of a P&L add up to the plain P&L of the same lines. This test has
// its own Books, so the scenario documents above stay as they are.
test('Reports break the P&L down by coding, Contact, and period, and each view ties to the plain reports', { timeout: 120_000 }, async (t) => {
	const { url } = await startWorker(t)
	const mcp = new Client({ name: 'ledger-d1-test', version: '0.1.0' })
	await mcp.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
		requestInit: { headers: { Authorization: 'Bearer ' + agentToken } },
	}))
	t.after(() => mcp.close())
	async function call(name, args = {}) {
		const result = await mcp.callTool({ name, arguments: args })
		assert.equal(Boolean(result.isError), false, name + ': ' + result.content[0]?.text)
		return result.structuredContent.result
	}
	async function refused(name, args, expected) {
		const result = await mcp.callTool({ name, arguments: args })
		assert.equal(result.isError, true, name + ' was accepted: ' + result.content[0]?.text)
		assert.match(result.content[0].text, expected)
	}
	const zone = 'America/New_York'
	await call('configure_books', {
		name: 'Report Books', currency: 'USD', currencyScale: 2, timeZone: zone,
		accounts: [
			account('cash', 'Checking', 'asset', 'debit'),
			account('capital', 'Owner Capital', 'equity', 'credit'),
			account('sales', 'Sales', 'revenue', 'credit'),
			account('rent', 'Rent', 'expense', 'debit'),
			account('supplies', 'Supplies', 'expense', 'debit'),
		],
		dimensions: [
			{ id: 'project', name: 'Project', values: ['Alpha', 'Beta'] },
			{ id: 'department', name: 'Department', values: ['East', 'West'] },
		],
	})
	const [acme, birch, landlord, supplier] = await Promise.all(['Acme Builders', 'Birch Homes', 'Landlord', 'Supply Co']
		.map(async (name) => (await call('save_contact', { name })).id))
	const post = (postingDate, memo, lines, contactId) =>
		call('post_journal_entry', { postingDate, memo, idempotencyKey: memo, lines, ...(contactId ? { contactId } : {}) })
	const alphaEast = { project: 'Alpha', department: 'East' }
	await post('2026-09-15', 'Owner capital', [line('cash', '100000'), line('capital', '-100000')])
	await post('2026-10-05', 'Acme job', [line('cash', '30000'), line('sales', '-30000', alphaEast)], acme)
	await post('2026-10-20', 'October rent', [line('rent', '8000', { department: 'East' }), line('cash', '-8000')], landlord)
	await post('2026-11-03', 'Birch job', [
		line('cash', '50000'),
		line('sales', '-20000', { project: 'Alpha', department: 'West' }),
		line('sales', '-30000', { project: 'Beta', department: 'East' }),
	], birch)
	const supplies = await post('2026-11-10', 'Beta supplies', [line('supplies', '6000', { project: 'Beta', department: 'West' }), line('cash', '-6000')], supplier)
	await post('2026-11-12', 'Counter sale', [line('cash', '5000'), line('sales', '-5000')])
	const mistaken = await post('2026-11-20', 'Duplicate supplies', [line('supplies', '1500', alphaEast), line('cash', '-1500')], supplier)
	await call('reverse_journal_entry', { entryId: mistaken.id, postingDate: '2026-11-25', idempotencyKey: 'reverse duplicate supplies' })

	const november = { from: '2026-11-01', to: '2026-11-30' }
	const october = { from: '2026-10-01', to: '2026-10-31' }
	const plain = await call('get_profit_and_loss', november)
	assert.deepEqual([plain.revenue, plain.expenses, plain.netProfit], ['55000', '6000', '49000'])
	assert.equal(plain.columns, undefined)
	const profitTotals = ({ revenue, expenses, netProfit }) => [revenue, expenses, netProfit]
	const accountAmounts = (report) => report.accounts.map(({ accountId, amount }) => [accountId, amount])
	const columnsOf = (report) => report.columns.map((column) => [column.label, ...profitTotals(column)])
	const sum = (amounts) => amounts.reduce((total, amount) => total + BigInt(amount), 0n).toString()
	const signed = ({ normalBalance }, amount) => normalBalance === 'debit' ? BigInt(amount) : -BigInt(amount)

	/** Each total of a grouped report is the plain P&L, and each account is the sum of its columns. */
	function assertTies(grouped, reference) {
		assert.deepEqual(profitTotals(grouped), profitTotals(reference))
		assert.deepEqual(accountAmounts(grouped), accountAmounts(reference))
		for (const { accountId, amount, amounts } of grouped.accounts) assert.equal(sum(amounts), amount, accountId)
		for (const key of ['revenue', 'expenses', 'netProfit']) assert.equal(sum(grouped.columns.map((column) => column[key])), grouped[key], key)
	}
	/** The lines that get_account_ledger lists for each cell add up to that cell. */
	async function assertLedgerCells(report, filterOf) {
		const cells = report.accounts.flatMap((row) => report.columns.map((column, index) => ({ row, column, amount: row.amounts[index] })))
		for (const { row, column, amount } of cells) {
			const ledger = await call('get_account_ledger', { accountId: row.accountId, ...filterOf(column), limit: 500 })
			assert.equal(ledger.nextCursor, null)
			assert.equal(sum(ledger.lines.map((ledgerLine) => ledgerLine.amount)), signed(row, amount).toString(), row.accountId + ' ' + column.label)
		}
	}

	// A column for each project and one for lines with no project. The total is the plain P&L.
	const byProject = await call('get_profit_and_loss', { ...november, groupBy: 'dimension', dimensionId: 'project' })
	assert.deepEqual(byProject.groupBy, { dimensionId: 'project', dimensionName: 'Project' })
	assert.deepEqual(columnsOf(byProject), [
		['Alpha', '20000', '0', '20000'],
		['Beta', '30000', '6000', '24000'],
		['Uncoded', '5000', '0', '5000'],
	])
	assert.deepEqual(byProject.accounts.map(({ accountId, amounts }) => [accountId, amounts]), [
		['rent', ['0', '0', '0']], ['sales', ['20000', '30000', '5000']], ['supplies', ['0', '6000', '0']],
	])
	assertTies(byProject, plain)
	assert.deepEqual(byProject.columns[2].ledgerFilter, { ...november, coding: { project: [null] } })
	await assertLedgerCells(byProject, (column) => column.ledgerFilter)

	// A filter on another dimension keeps the lines of East. The totals are the plain P&L of the same filter.
	const east = { department: ['East'] }
	const eastByProject = await call('get_profit_and_loss', { ...november, groupBy: 'dimension', dimensionId: 'project', coding: east })
	assert.deepEqual(columnsOf(eastByProject), [['Alpha', '0', '0', '0'], ['Beta', '30000', '0', '30000'], ['Uncoded', '0', '0', '0']])
	const plainEast = await call('get_profit_and_loss', { ...november, coding: east })
	assert.deepEqual(profitTotals(plainEast), ['30000', '0', '30000'])
	assertTies(eastByProject, plainEast)
	assert.deepEqual(eastByProject.columns[1].ledgerFilter.coding, { department: ['East'], project: ['Beta'] })
	await assertLedgerCells(eastByProject, (column) => column.ledgerFilter)
	// null selects the lines with no value. East, West, and no department make up the whole P&L.
	const departments = await Promise.all([['East'], ['West'], [null]].map((values) =>
		call('get_profit_and_loss', { ...november, coding: { department: values } })))
	assert.deepEqual(departments.map(profitTotals), [['30000', '0', '30000'], ['20000', '6000', '14000'], ['5000', '0', '5000']])
	assert.equal(sum(departments.map(({ netProfit }) => netProfit)), plain.netProfit)

	// A row for each Contact and one for entries with no Contact, for revenue by customer and expenses by supplier.
	const byContact = await call('get_profit_and_loss', { ...november, groupBy: 'contact' })
	assert.deepEqual(byContact.contacts.map(({ contactId, contactName, ...totals }) => [contactId, contactName, ...profitTotals(totals)]), [
		[birch, 'Birch Homes', '50000', '0', '50000'],
		[supplier, 'Supply Co', '0', '6000', '-6000'],
		[null, 'Unassigned', '5000', '0', '5000'],
	])
	assert.deepEqual(byContact.contacts[1].accounts.map(({ accountId, amount }) => [accountId, amount]), [['supplies', '6000']])
	assert.deepEqual(profitTotals(byContact), profitTotals(plain))
	assert.deepEqual(accountAmounts(byContact), accountAmounts(plain))
	for (const key of ['revenue', 'expenses', 'netProfit']) assert.equal(sum(byContact.contacts.map((row) => row[key])), plain[key])
	for (const row of byContact.contacts) {
		for (const { accountId, amount } of row.accounts) {
			const ledger = await call('get_account_ledger', { accountId, ...row.ledgerFilter })
			const reportAccount = plain.accounts.find((reported) => reported.accountId === accountId)
			assert.equal(sum(ledger.lines.map(({ amount: lineAmount }) => lineAmount)), signed(reportAccount, amount).toString())
		}
	}
	const octoberByContact = await call('get_profit_and_loss', { ...october, groupBy: 'contact' })
	assert.deepEqual(octoberByContact.contacts.map(({ contactName, revenue, expenses }) => [contactName, revenue, expenses]),
		[['Acme Builders', '30000', '0'], ['Landlord', '0', '8000'], ['Unassigned', '0', '0']])

	// A recode moves the amount between columns. The total stays.
	const before = new Date(Date.now() - 1).toISOString()
	await delay(20)
	const suppliesLine = supplies.lines.find(({ accountId }) => accountId === 'supplies')
	await call('recode_journal_entry', { entryId: supplies.id, lines: [{ lineId: suppliesLine.id, coding: { project: 'Alpha' } }] })
	await delay(20)
	const recoded = await call('get_profit_and_loss', { ...november, groupBy: 'dimension', dimensionId: 'project' })
	assert.deepEqual(columnsOf(recoded), [
		['Alpha', '20000', '6000', '14000'],
		['Beta', '30000', '0', '30000'],
		['Uncoded', '5000', '0', '5000'],
	])
	assertTies(recoded, plain)
	await assertLedgerCells(recoded, (column) => column.ledgerFilter)
	// The coding as of a time before the change gives the columns before it.
	const asBefore = await call('get_profit_and_loss', { ...november, groupBy: 'dimension', dimensionId: 'project', codingAsOf: before })
	assert.deepEqual(columnsOf(asBefore), columnsOf(byProject))
	assert.equal(asBefore.columns[0].ledgerFilter.codingAsOf, before)
	await assertLedgerCells(asBefore, (column) => column.ledgerFilter)
	// A date means the end of that day in the time zone of the Books.
	const dayOf = (offsetDays) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
		.format(new Date(Date.now() + offsetDays * 86_400_000))
	const yesterday = await call('get_profit_and_loss', { ...november, groupBy: 'dimension', dimensionId: 'project', codingAsOf: dayOf(-1) })
	assert.deepEqual(columnsOf(yesterday), columnsOf(byProject))
	const today = await call('get_profit_and_loss', { ...november, groupBy: 'dimension', dimensionId: 'project', codingAsOf: dayOf(0) })
	assert.deepEqual(columnsOf(today), columnsOf(recoded))
	// A coding filter reads the same coding time.
	const betaThen = await call('get_profit_and_loss', { ...november, coding: { project: ['Beta'] }, codingAsOf: before })
	const betaNow = await call('get_profit_and_loss', { ...november, coding: { project: ['Beta'] } })
	assert.deepEqual([profitTotals(betaThen), profitTotals(betaNow)], [['30000', '6000', '24000'], ['30000', '0', '30000']])

	// A column for each period, and the difference to each compared period.
	const months = await call('get_profit_and_loss', { ...november, compareWith: [october, { from: '2026-09-01', to: '2026-09-30' }], difference: true })
	assert.deepEqual(columnsOf(months), [
		['2026-11-01 to 2026-11-30', '55000', '6000', '49000'],
		['2026-10-01 to 2026-10-31', '30000', '8000', '22000'],
		['2026-09-01 to 2026-09-30', '0', '0', '0'],
		['2026-11-01 to 2026-11-30 minus 2026-10-01 to 2026-10-31', '25000', '-2000', '27000'],
		['2026-11-01 to 2026-11-30 minus 2026-09-01 to 2026-09-30', '55000', '6000', '49000'],
	])
	assert.deepEqual(months.accounts.map(({ accountId, amounts }) => [accountId, amounts]), [
		['rent', ['0', '8000', '0', '-8000', '0']],
		['sales', ['55000', '30000', '0', '25000', '55000']],
		['supplies', ['6000', '0', '0', '6000', '6000']],
	])
	assert.deepEqual(profitTotals(months), profitTotals(plain))
	for (const column of months.columns.filter(({ kind }) => kind === 'period')) {
		const reference = await call('get_profit_and_loss', { from: column.from, to: column.to })
		assert.deepEqual(profitTotals(column), profitTotals(reference))
	}
	await assertLedgerCells({ ...months, columns: months.columns.slice(0, 3) }, (column) => column.ledgerFilter)

	// This year against last year on the Balance Sheet. Each column is the Balance Sheet and trial balance of its date.
	const sheets = await call('get_balance_sheet', { asOf: '2026-11-30', compareWith: ['2026-10-31', '2025-11-30'], difference: true })
	const sheetTotals = ({ assets, liabilities, equity, currentYearEarnings }) => [assets, liabilities, equity, currentYearEarnings]
	assert.deepEqual(sheets.columns.map((column) => [column.label, ...sheetTotals(column)]), [
		['2026-11-30', '171000', '0', '171000', '71000'],
		['2026-10-31', '122000', '0', '122000', '22000'],
		['2025-11-30', '0', '0', '0', '0'],
		['2026-11-30 minus 2026-10-31', '49000', '0', '49000', '49000'],
		['2026-11-30 minus 2025-11-30', '171000', '0', '171000', '71000'],
	])
	// The change in equity over November is the net profit of November.
	assert.equal(sheets.columns[3].equity, plain.netProfit)
	assert.deepEqual(sheets.accounts.map(({ accountId, amounts }) => [accountId, amounts]), [
		['cash', ['171000', '122000', '0', '49000', '171000']],
		['capital', ['100000', '100000', '0', '0', '100000']],
	])
	for (const [index, asOf] of ['2026-11-30', '2026-10-31', '2025-11-30'].entries()) {
		const [sheet, trial] = await Promise.all([call('get_balance_sheet', { asOf }), call('get_trial_balance', { asOf })])
		assert.deepEqual(sheetTotals(sheets.columns[index]), sheetTotals(sheet))
		assert.equal(trial.totalDebit, trial.totalCredit)
		for (const row of sheets.accounts) {
			const balance = trial.accounts.find(({ accountId }) => accountId === row.accountId)
			assert.equal(signed(row, row.amounts[index]), BigInt(balance.debit) - BigInt(balance.credit), row.accountId + ' ' + asOf)
		}
	}
	assert.equal((await call('get_balance_sheet', { asOf: '2026-11-30' })).columns, undefined)

	// A ledger cursor keeps the filters of its first page.
	const firstPage = await call('get_account_ledger', { accountId: 'sales', coding: { project: ['Alpha'] }, limit: 1 })
	assert.equal(firstPage.lines.length, 1)
	await refused('get_account_ledger', { accountId: 'sales', cursor: firstPage.nextCursor }, /cursor is invalid/)
	const secondPage = await call('get_account_ledger', { accountId: 'sales', coding: { project: ['Alpha'] }, cursor: firstPage.nextCursor })
	assert.deepEqual([secondPage.openingBalance, secondPage.closingBalance], ['-30000', '-50000'])
	// The cursor keeps a hash of the filters, so a long filter still reads its next page.
	const longFilter = { project: ['Alpha', ...Array.from({ length: 30 }, (_, index) => 'A project with a long name, number ' + index)] }
	const longFirst = await call('get_account_ledger', { accountId: 'sales', coding: longFilter, limit: 1 })
	assert.ok(longFirst.nextCursor.length < 400)
	assert.equal((await call('get_account_ledger', { accountId: 'sales', coding: longFilter, cursor: longFirst.nextCursor })).closingBalance, '-50000')

	await refused('get_profit_and_loss', { ...november, groupBy: 'dimension' }, /Give dimensionId/)
	await refused('get_profit_and_loss', { ...november, dimensionId: 'project' }, /with groupBy dimension/)
	await refused('get_profit_and_loss', { ...november, groupBy: 'dimension', dimensionId: 'phase' }, /no dimension phase/)
	await refused('get_profit_and_loss', { ...november, coding: { phase: ['Design'] } }, /no dimension phase/)
	await refused('get_profit_and_loss', { ...november, groupBy: 'dimension', dimensionId: 'project', coding: { project: ['Alpha'] } }, /other than the dimensionId/)
	await refused('get_profit_and_loss', { ...november, groupBy: 'contact', compareWith: [october] }, /groupBy or compareWith/)
	await refused('get_profit_and_loss', { ...november, difference: true }, /difference needs compareWith/)
	await refused('get_profit_and_loss', { ...november, compareWith: [{ from: '2026-10-31', to: '2026-10-01' }] }, /start date/)
	await refused('get_balance_sheet', { asOf: '2026-11-30', difference: true }, /difference needs compareWith/)
})

test('Cash-basis reports follow the payments of each Invoice and Bill, and tie to the accrual reports', { timeout: 180_000 }, async (t) => {
	// This Worker counts the D1 statements of each request.
	const { url } = await startWorker(t, { script: 'test/count-queries.ts' })
	let statements = null
	const mcp = new Client({ name: 'ledger-d1-test', version: '0.1.0' })
	await mcp.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
		requestInit: { headers: { Authorization: 'Bearer ' + agentToken } },
		fetch: async (input, init) => {
			const response = await fetch(input, init)
			statements = response.headers.get('x-d1-statements')
			return response
		},
	}))
	t.after(() => mcp.close())
	async function call(name, args = {}) {
		const result = await mcp.callTool({ name, arguments: args })
		assert.equal(Boolean(result.isError), false, name + ': ' + result.content[0]?.text)
		return result.structuredContent.result
	}
	/** One tool call, with the number of D1 statements that it ran. Run it alone, not with other calls. */
	async function counted(name, args) {
		const result = await call(name, args)
		assert.notEqual(statements, null)
		return { result, statements: Number(statements) }
	}
	await call('configure_books', {
		name: 'Cash Basis Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
		receivableAccountId: 'receivables', taxPayableAccountId: 'sales-tax', payableAccountId: 'payables',
		customerCreditAccountId: 'customer-credits',
		accounts: [
			account('cash', 'Checking', 'asset', 'debit'),
			account('receivables', 'Accounts Receivable', 'asset', 'debit'),
			account('equipment', 'Equipment', 'asset', 'debit'),
			account('payables', 'Accounts Payable', 'liability', 'credit'),
			account('sales-tax', 'Sales Tax Payable', 'liability', 'credit'),
			account('customer-credits', 'Customer Credits', 'liability', 'credit'),
			account('capital', 'Owner Capital', 'equity', 'credit'),
			account('sales', 'Sales', 'revenue', 'credit'),
			account('consulting', 'Consulting', 'revenue', 'credit'),
			account('supplies', 'Supplies', 'expense', 'debit'),
			account('bad-debt', 'Bad Debt', 'expense', 'debit'),
		],
		dimensions: [{ id: 'project', name: 'Project', values: ['Alpha', 'Beta'] }],
	})
	const names = ['Acme', 'Birch', 'Cedar', 'Dover', 'Elm', 'Fir', 'Gale', 'Hale', 'Ivy', 'Supply Co']
	const contacts = Object.fromEntries(await Promise.all(names.map(async (name) => [name, (await call('save_contact', { name })).id])))
	const nameOf = new Map(Object.entries(contacts).map(([name, id]) => [id, name]))
	let keys = 0
	const key = () => 'cash-basis-' + ++keys
	/** The nonzero accounts of each Contact in a P&L grouped by Contact. */
	const byContact = (report) => Object.fromEntries(report.contacts
		.map(({ contactId, accounts }) => [contactId === null ? 'Unassigned' : nameOf.get(contactId), accounts.map(({ accountId, amount }) => [accountId, amount])])
		.filter(([, accounts]) => accounts.length))
	const unappliedIncome = 'cash-basis:unapplied-payment-income'
	const unappliedExpense = 'cash-basis:unapplied-bill-payment-expense'
	async function invoice(contact, number, issueDate, lines) {
		const draft = await call('save_invoice', { contactId: contacts[contact], number, issueDate, lines })
		return call('issue_invoice', { invoiceId: draft.id })
	}
	const pay = (invoiceId, postingDate, amount) =>
		call('record_invoice_payment', { invoiceId, postingDate, amount, accountId: 'cash', idempotencyKey: key() })
	const service = (revenueAccountId, unitPrice, extra = {}) => ({ description: 'Work', revenueAccountId, unitPrice, ...extra })

	await call('post_journal_entry', { postingDate: '2025-12-31', idempotencyKey: key(), lines: [line('cash', '1000000'), line('capital', '-1000000')] })

	// Partial payments: each payment counts its share of every line, with the tax and coding of the line.
	const acme = await invoice('Acme', 'INV-1', '2026-01-05', [
		service('sales', '60000', { taxAmount: '3000', coding: { project: 'Alpha' } }),
		service('consulting', '40000', { taxAmount: '2000', coding: { project: 'Beta' } }),
	])
	await pay(acme.id, '2026-01-20', '42000')
	await pay(acme.id, '2026-02-10', '31500')
	await pay(acme.id, '2026-03-05', '31500')

	// Rounding: a share is in whole cents, and the payment that settles the Invoice counts the rest of each line.
	const birch = await invoice('Birch', 'INV-2', '2026-01-08', [service('sales', '10000'), service('sales', '10000'), service('consulting', '10000')])
	await pay(birch.id, '2026-01-25', '10000')
	await pay(birch.id, '2026-02-25', '20000')

	// A credit counts for nothing, and payments still count their share of the Invoice total, so the credited part never counts.
	const cedar = await invoice('Cedar', 'INV-3', '2026-02-03', [
		service('sales', '50000', { taxAmount: '5000' }), service('consulting', '50000', { taxAmount: '5000' }),
	])
	await pay(cedar.id, '2026-02-15', '55000')
	await call('credit_invoice', {
		invoiceId: cedar.id, postingDate: '2026-02-20', idempotencyKey: key(), amount: '10000', taxAmount: '1000',
		revenueAccountId: 'sales', reason: 'Discount on the sales line',
	})
	await pay(cedar.id, '2026-03-10', '44000')

	// An overpayment counts as Unapplied Cash Payment Income. Applied to another Invoice, it moves to that Invoice on that day.
	const dover = await invoice('Dover', 'INV-4', '2026-03-02', [service('sales', '20000')])
	await pay(dover.id, '2026-03-12', '25000')
	const dover2 = await invoice('Dover', 'INV-5', '2026-04-01', [service('consulting', '12000')])
	await call('apply_customer_credit', { invoiceId: dover2.id, postingDate: '2026-04-10', idempotencyKey: key(), amount: '5000' })
	await pay(dover2.id, '2026-05-05', '7000')

	// A write-off counts for nothing: neither the revenue nor the tax that was never paid, nor the bad debt.
	const elm = await invoice('Elm', 'INV-6', '2026-04-03', [service('sales', '10000', { taxAmount: '1000' })])
	await pay(elm.id, '2026-04-20', '5500')
	await call('write_off_invoice', {
		invoiceId: elm.id, postingDate: '2026-05-15', idempotencyKey: key(), expenseAccountId: 'bad-debt', reason: 'Customer closed',
	})

	// A void counts for nothing. A reversed payment takes back what it counted, on the date of the reversal.
	const fir = await invoice('Fir', 'INV-7', '2026-05-04', [service('sales', '8000')])
	await call('void_invoice', { invoiceId: fir.id, postingDate: '2026-05-06' })
	const fir2 = await invoice('Fir', 'INV-8', '2026-06-01', [service('sales', '30000')])
	const firPayment = await pay(fir2.id, '2026-06-10', '12000')
	await call('reverse_journal_entry', { entryId: firPayment.journalEntryId, postingDate: '2026-07-02', idempotencyKey: key() })
	await call('void_invoice', { invoiceId: fir2.id, postingDate: '2026-07-03' })

	// A Bill: an expense line and an asset line, each counted as paid, once by payment and once by a bank CSV row.
	const billDraft = await call('save_bill', {
		contactId: contacts['Supply Co'], number: 'B-1', billDate: '2026-06-05',
		lines: [{ description: 'Paper', unitPrice: '8000', accountId: 'supplies' }, { description: 'Printer', unitPrice: '32000', accountId: 'equipment' }],
	})
	const bill = await call('approve_bill', { billId: billDraft.id })
	await call('record_bill_payment', { billId: bill.id, postingDate: '2026-06-15', amount: '10000', accountId: 'cash', idempotencyKey: key() })
	const bankRow = await call('import_bank_csv', {
		mode: 'post', csv: 'Date,Details,Amount,Id\n2026-07-15,Supply Co,-300.00,bank-b1\n', accountId: 'cash',
		mapping: { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } },
		rows: [{ rowNumber: 2, billId: bill.id }],
	})
	assert.equal(bankRow.rows[0].status, 'posted')
	const voidDraft = await call('save_bill', {
		contactId: contacts['Supply Co'], number: 'B-2', billDate: '2026-07-01', lines: [{ description: 'Ink', unitPrice: '5000', accountId: 'supplies' }],
	})
	await call('approve_bill', { billId: voidDraft.id })
	await call('void_bill', { billId: voidDraft.id, postingDate: '2026-07-07' })

	// Manual entries. With no document line they count the same on both bases, even on the receivable account.
	await call('post_journal_entry', { postingDate: '2026-08-01', idempotencyKey: key(), lines: [line('supplies', '1500'), line('cash', '-1500')] })
	await call('post_journal_entry', { postingDate: '2026-08-02', idempotencyKey: key(), lines: [line('receivables', '2500'), line('sales', '-2500')] })
	// A manual entry with the receivable line of an Invoice settles it like a payment.
	const gale = await invoice('Gale', 'INV-9', '2026-08-03', [service('sales', '10000'), service('consulting', '10000')])
	await call('post_journal_entry', {
		postingDate: '2026-08-20', idempotencyKey: key(), contactId: contacts.Gale,
		lines: [line('cash', '5000'), { accountId: 'receivables', amount: '-5000', source: { type: 'invoice', id: gale.id } }],
	})
	// A refund of a customer credit takes back Unapplied Cash Payment Income.
	const hale = await invoice('Hale', 'INV-10', '2026-08-10', [service('sales', '10000')])
	await pay(hale.id, '2026-08-12', '12000')
	await call('post_journal_entry', {
		postingDate: '2026-09-03', idempotencyKey: key(), contactId: contacts.Hale,
		lines: [{ accountId: 'customer-credits', amount: '2000', source: { type: 'customer_credit', id: contacts.Hale } }, line('cash', '-2000')],
	})
	// A manual payment beyond the total of a Bill counts the excess as Unapplied Cash Bill Payment Expense.
	const overpaidDraft = await call('save_bill', {
		contactId: contacts['Supply Co'], number: 'B-3', billDate: '2026-09-01', lines: [{ description: 'Toner', unitPrice: '1000', accountId: 'supplies' }],
	})
	const overpaid = await call('approve_bill', { billId: overpaidDraft.id })
	await call('post_journal_entry', {
		postingDate: '2026-09-05', idempotencyKey: key(), contactId: contacts['Supply Co'],
		lines: [{ accountId: 'payables', amount: '1500', source: { type: 'bill', id: overpaid.id } }, line('cash', '-1500')],
	})

	// Payments beyond the total, then a reversal, then a payment. A manual entry with no Contact counts for the Contact of the Invoice.
	const ivy = await invoice('Ivy', 'INV-11', '2026-10-01', [service('sales', '10000')])
	const ivyPayment = await pay(ivy.id, '2026-10-02', '10000')
	await call('post_journal_entry', {
		postingDate: '2026-10-03', idempotencyKey: key(),
		lines: [line('cash', '2000'), { accountId: 'receivables', amount: '-2000', source: { type: 'invoice', id: ivy.id } }],
	})
	const ivyOver = await call('get_profit_and_loss', { from: '2026-10-03', to: '2026-10-03', groupBy: 'contact', basis: 'cash' })
	assert.deepEqual(byContact(ivyOver), { Ivy: [[unappliedIncome, '2000']] })
	await call('reverse_journal_entry', { entryId: ivyPayment.journalEntryId, postingDate: '2026-10-04', idempotencyKey: key() })
	await pay(ivy.id, '2026-10-05', '8000')

	const months = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'].map((month) => {
		const end = new Date(Date.UTC(2026, Number(month), 0)).toISOString().slice(0, 10)
		return { from: `2026-${month}-01`, to: end }
	})
	const cashMonths = await Promise.all(months.map((month) => call('get_profit_and_loss', { ...month, groupBy: 'contact', basis: 'cash' })))
	assert.deepEqual(cashMonths.map(byContact), [
		{ Acme: [['consulting', '16000'], ['sales', '24000']], Birch: [['consulting', '3333'], ['sales', '6667']] },
		{ Acme: [['consulting', '12000'], ['sales', '18000']], Birch: [['consulting', '6667'], ['sales', '13333']], Cedar: [['consulting', '25000'], ['sales', '25000']] },
		{ Acme: [['consulting', '12000'], ['sales', '18000']], Cedar: [['consulting', '20000'], ['sales', '20000']], Dover: [['sales', '20000'], [unappliedIncome, '5000']] },
		{ Dover: [['consulting', '5000'], [unappliedIncome, '-5000']], Elm: [['sales', '5000']] },
		{ Dover: [['consulting', '7000']] },
		{ Fir: [['sales', '12000']], 'Supply Co': [['supplies', '2000']] },
		{ Fir: [['sales', '-12000']], 'Supply Co': [['supplies', '6000']] },
		{ Gale: [['consulting', '2500'], ['sales', '2500']], Hale: [['sales', '10000'], [unappliedIncome, '2000']], Unassigned: [['sales', '2500'], ['supplies', '1500']] },
		{ Hale: [[unappliedIncome, '-2000']], 'Supply Co': [['supplies', '1000'], [unappliedExpense, '500']] },
		{ Ivy: [['sales', '10000']] },
	])
	for (const report of cashMonths) {
		assert.equal(report.basis, 'cash')
		assert.equal(report.contacts.some((row) => 'ledgerFilter' in row), false)
	}

	// A fully paid document with no credit counts the same on both bases. A credit, a write-off, an overpayment, and an open Invoice do not.
	const year = { from: '2026-01-01', to: '2026-12-31' }
	const [cashYear, accrualYear] = await Promise.all(['cash', 'accrual'].map((basis) => call('get_profit_and_loss', { ...year, groupBy: 'contact', basis })))
	const cashTotals = byContact(cashYear)
	const accrualTotals = byContact(accrualYear)
	for (const name of ['Acme', 'Birch', 'Dover', 'Hale', 'Ivy', 'Unassigned']) assert.deepEqual(cashTotals[name], accrualTotals[name], name)
	// The credit of 10,000 on the sales line lowers both lines on the cash basis, by the share of the total that was never paid.
	assert.deepEqual([cashTotals.Cedar, accrualTotals.Cedar], [[['consulting', '45000'], ['sales', '45000']], [['consulting', '50000'], ['sales', '40000']]])
	assert.deepEqual([cashTotals['Supply Co'], accrualTotals['Supply Co']], [[['supplies', '9000'], [unappliedExpense, '500']], [['supplies', '9000']]])
	assert.deepEqual(cashTotals.Elm, [['sales', '5000']])
	assert.deepEqual(accrualTotals.Elm, [['bad-debt', '5500'], ['sales', '10000']])
	assert.equal(cashTotals.Fir, undefined)
	assert.deepEqual([cashTotals.Gale, accrualTotals.Gale], [[['consulting', '2500'], ['sales', '2500']], [['consulting', '10000'], ['sales', '10000']]])

	// The basis applies to the coding columns and the period columns too, and each view ties to the plain cash P&L.
	const january = months[0]
	const plainJanuary = await call('get_profit_and_loss', { ...january, basis: 'cash' })
	assert.deepEqual([plainJanuary.revenue, plainJanuary.expenses], ['50000', '0'])
	const byProject = await call('get_profit_and_loss', { ...january, groupBy: 'dimension', dimensionId: 'project', basis: 'cash' })
	assert.deepEqual(byProject.columns.map(({ label, revenue }) => [label, revenue]), [['Alpha', '24000'], ['Beta', '16000'], ['Uncoded', '10000']])
	assert.equal(byProject.revenue, plainJanuary.revenue)
	const alpha = await call('get_profit_and_loss', { ...january, coding: { project: ['Alpha'] }, basis: 'cash' })
	assert.equal(alpha.revenue, '24000')
	// A recode of an Invoice line moves its cash amounts. codingAsOf reads the coding before the change.
	const beforeRecode = new Date(Date.now() - 1).toISOString()
	await delay(20)
	const acmeIssue = await call('get_journal_entry', { entryId: acme.journalEntryId })
	const alphaLine = acmeIssue.lines.find(({ coding: lineCoding }) => lineCoding.project === 'Alpha')
	await call('recode_journal_entry', { entryId: acme.journalEntryId, lines: [{ lineId: alphaLine.id, coding: { project: 'Beta' } }] })
	await delay(20)
	const projectColumns = async (extra) => (await call('get_profit_and_loss', { ...january, groupBy: 'dimension', dimensionId: 'project', basis: 'cash', ...extra }))
		.columns.map(({ label, revenue }) => [label, revenue])
	assert.deepEqual(await projectColumns({}), [['Alpha', '0'], ['Beta', '40000'], ['Uncoded', '10000']])
	assert.deepEqual(await projectColumns({ codingAsOf: beforeRecode }), [['Alpha', '24000'], ['Beta', '16000'], ['Uncoded', '10000']])
	const compared = await call('get_profit_and_loss', { ...january, compareWith: [months[1]], basis: 'cash' })
	assert.deepEqual(compared.columns.map(({ netProfit }) => netProfit), [cashMonths[0].netProfit, cashMonths[1].netProfit])
	assert.equal(compared.columns.some((column) => 'ledgerFilter' in column), false)
	assert.equal((await call('get_profit_and_loss', january)).basis, 'accrual')

	// Each cash Balance Sheet balances and has no receivable or payable balance from a document.
	// Its receivable account keeps the manual line with no Invoice, which the aging report shows as unlinked.
	const cutoffs = ['2025-12-31', ...months.map(({ to }) => to)]
	const signedOf = (sheet) => Object.fromEntries(sheet.accounts.map(({ accountId, normalBalance, amount }) =>
		[accountId, normalBalance === 'debit' ? BigInt(amount) : -BigInt(amount)]))
	const sheets = await Promise.all(cutoffs.map(async (asOf) => {
		const [cash, accrual, receivables, payables] = await Promise.all([
			call('get_balance_sheet', { asOf, basis: 'cash' }),
			call('get_balance_sheet', { asOf }),
			call('get_receivables_aging', { asOf }),
			call('get_payables_aging', { asOf }),
		])
		assert.equal(cash.basis, 'cash')
		assert.equal(BigInt(cash.assets), BigInt(cash.liabilities) + BigInt(cash.equity), asOf)
		assert.equal(signedOf(cash).receivables.toString(), receivables.unlinkedBalance, asOf)
		assert.equal(signedOf(cash).payables, 0n, asOf)
		// Cash and capital do not depend on the basis. A customer credit is income on the cash basis.
		for (const accountId of ['cash', 'capital']) assert.equal(signedOf(cash)[accountId], signedOf(accrual)[accountId], accountId + ' ' + asOf)
		assert.equal(signedOf(cash)['customer-credits'], 0n, asOf)
		assert.equal(cash.accounts.some(({ accountId }) => accountId.startsWith('cash-basis:')), false)
		return { asOf, cash, accrual, receivables: BigInt(receivables.totals.total), payables: BigInt(payables.totals.total) }
	}))

	// Cash net income is accrual net income, less the change in the receivables of Invoices, plus the change in the payables of Bills,
	// plus the change in the other Balance Sheet accounts that differ: the unpaid tax and asset lines of documents, the tax of a
	// written-off or credited part, and customer credits.
	/** The cash balance less the accrual balance of each other Balance Sheet account, signed. */
	const deferred = ({ cash, accrual }) => {
		const cashBalances = signedOf(cash)
		const accrualBalances = signedOf(accrual)
		return Object.fromEntries(Object.keys(accrualBalances)
			.filter((accountId) => !['receivables', 'payables'].includes(accountId))
			.map((accountId) => [accountId, cashBalances[accountId] - accrualBalances[accountId]])
			.filter(([, difference]) => difference !== 0n))
	}
	const deferredTotal = (sheet) => Object.values(deferred(sheet)).reduce((sum, amount) => sum + amount, 0n)
	const accrualMonths = await Promise.all(months.map((month) => call('get_profit_and_loss', month)))
	for (const [index, month] of months.entries()) {
		const [start, end] = [sheets[index], sheets[index + 1]]
		const expected = BigInt(accrualMonths[index].netProfit)
			- (end.receivables - start.receivables)
			+ (end.payables - start.payables)
			+ (deferredTotal(end) - deferredTotal(start))
		assert.equal(BigInt(cashMonths[index].netProfit), expected, month.from)
	}
	assert.deepEqual(sheets.map(deferred).map((accounts) => Object.fromEntries(Object.entries(accounts).map(([id, amount]) => [id, amount.toString()]))), [
		{},
		{ 'sales-tax': '3000' }, // INV-1: 3,000 of its 5,000 tax is unpaid.
		{ 'sales-tax': '5500' }, // INV-1: 1,500 unpaid. INV-3: 10,000 less 1,000 credited, less 5,000 counted on February 15.
		{ 'customer-credits': '5000' }, // The overpayment of INV-4.
		{ 'sales-tax': '500' }, // INV-6: half its tax is unpaid.
		{ 'sales-tax': '500' }, // The written-off half stays out of the cash basis.
		{ 'sales-tax': '500', equipment: '-24000' }, // B-1: 24,000 of the printer is unpaid.
		{ 'sales-tax': '500' },
		{ 'customer-credits': '2000', 'sales-tax': '500' }, // The overpayment of INV-10.
		{ 'sales-tax': '500' },
		{ 'sales-tax': '500' },
	])

	// A Balance Sheet of 12 dates, or a P&L of 12 periods, runs as many D1 statements as the report of one date or one period.
	// The D1 Free plan allows 50 queries in each request. Each column is the report of its date or period.
	const dates = [...cutoffs, '2026-12-31']
	const periods = [...months, { from: '2026-11-01', to: '2026-12-31' }, year]
	const sheetTotals = ['assets', 'liabilities', 'postedEquity', 'retainedEarnings', 'currentYearEarnings', 'earnings', 'equity']
	const counts = {}
	for (const basis of ['accrual', 'cash']) {
		const one = await counted('get_balance_sheet', { asOf: dates[0], basis })
		const all = await counted('get_balance_sheet', { asOf: dates[0], compareWith: dates.slice(1), difference: true, basis })
		const singles = await Promise.all(dates.map((asOf) => call('get_balance_sheet', { asOf, basis })))
		assert.deepEqual({ ...all.result, columns: undefined, accounts: undefined }, { ...one.result, columns: undefined, accounts: undefined })
		for (const [index, single] of singles.entries()) {
			const column = all.result.columns[index]
			assert.deepEqual([column.asOf, column.fiscalYearStart, ...sheetTotals.map((key) => column[key])],
				[single.asOf, single.fiscalYearStart, ...sheetTotals.map((key) => single[key])], basis + ' ' + single.asOf)
			assert.deepEqual(all.result.accounts.map(({ accountId, amounts }) => [accountId, amounts[index]]),
				single.accounts.map(({ accountId, amount }) => [accountId, amount]), basis + ' ' + single.asOf)
		}
		const onePeriod = await counted('get_profit_and_loss', { ...periods[0], basis })
		const allPeriods = await counted('get_profit_and_loss', { ...periods[0], compareWith: periods.slice(1), difference: true, basis })
		const plainPeriods = await Promise.all(periods.map((period) => call('get_profit_and_loss', { ...period, basis })))
		for (const [index, plain] of plainPeriods.entries()) {
			const column = allPeriods.result.columns[index]
			assert.deepEqual([column.from, column.to, column.revenue, column.expenses, column.netProfit],
				[plain.from, plain.to, plain.revenue, plain.expenses, plain.netProfit], basis + ' ' + plain.from)
			assert.deepEqual(allPeriods.result.accounts.map(({ accountId, amounts }) => [accountId, amounts[index]]),
				plain.accounts.map(({ accountId, amount }) => [accountId, amount]), basis + ' ' + plain.from)
		}
		counts[basis] = { sheet: [one.statements, all.statements], profit: [onePeriod.statements, allPeriods.statements] }
	}
	// The Balance Sheet reads the Books once, then sums every date in one batch. The cash basis adds the read of the document lines.
	assert.deepEqual(counts, { accrual: { sheet: [3, 3], profit: [2, 2] }, cash: { sheet: [4, 4], profit: [3, 3] } })

	// The Books keep the basis the owner files taxes on, as context. A report without basis stays accrual.
	assert.equal((await call('get_books_config')).books.reportBasis, null)
	assert.equal((await call('configure_books', { reportBasis: 'cash' })).books.reportBasis, 'cash')
	const unnamed = await call('get_profit_and_loss', january)
	assert.deepEqual([unnamed.basis, unnamed.revenue], ['accrual', '130000'])
	assert.equal((await call('get_balance_sheet', { asOf: january.to })).basis, 'accrual')
	assert.equal((await call('list_changes', { entityType: 'books' })).changes[0].after.reportBasis, 'cash')
	// The trial balance stays accrual: the receivables of open Invoices are on it.
	const trial = await call('get_trial_balance', { asOf: january.to })
	assert.equal(trial.accounts.find(({ accountId }) => accountId === 'receivables').debit, '83000')

	// A new customer credit account for the Books leaves the earlier cash reports as they were.
	await call('configure_books', {
		accounts: [account('deposits', 'Customer Deposits', 'liability', 'credit')], customerCreditAccountId: 'deposits',
	})
	assert.deepEqual(byContact(await call('get_profit_and_loss', { ...months[2], groupBy: 'contact', basis: 'cash' })), byContact(cashMonths[2]))
	const march = await call('get_balance_sheet', { asOf: months[2].to, basis: 'cash' })
	assert.deepEqual([march.assets, march.liabilities, march.equity], [sheets[3].cash.assets, sheets[3].cash.liabilities, sheets[3].cash.equity])

	// A custom scenario can check a cash-basis figure.
	await call('upsert_accounting_scenario', {
		id: 'cash-january', title: 'January on the cash basis',
		checks: [{ kind: 'profit_and_loss', from: january.from, to: january.to, metric: 'revenue', expected: '50000', basis: 'cash' }],
	})
	const run = await call('run_accounting_scenario', { id: 'cash-january' })
	assert.equal(run.passed, true, JSON.stringify(run))
})

// The same events as the cash-basis case of test/fixtures/test_cloudflare_ledger_reference.py, which SlowBooks Pro passes.
test('Cash-basis reports match the SlowBooks Pro reference fixture', { timeout: 120_000 }, async (t) => {
	const { url } = await startWorker(t)
	const mcp = new Client({ name: 'ledger-d1-test', version: '0.1.0' })
	await mcp.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
		requestInit: { headers: { Authorization: 'Bearer ' + agentToken } },
	}))
	t.after(() => mcp.close())
	async function call(name, args = {}) {
		const result = await mcp.callTool({ name, arguments: args })
		assert.equal(Boolean(result.isError), false, name + ': ' + result.content[0]?.text)
		return result.structuredContent.result
	}
	await call('configure_books', {
		name: 'Reference Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
		receivableAccountId: 'receivables', taxPayableAccountId: 'sales-tax', payableAccountId: 'payables', accounts,
	})
	const customer = await call('save_contact', { name: 'Fixture Customer' })
	const vendor = await call('save_contact', { name: 'Fixture Vendor' })
	await call('post_journal_entry', { postingDate: '2025-12-31', idempotencyKey: 'capital', lines: [line('cash', '10000'), line('capital', '-10000')] })
	await call('post_journal_entry', { postingDate: '2025-12-31', idempotencyKey: 'cash sale', lines: [line('cash', '2000'), line('sales', '-2000')] })
	const draft = await call('save_invoice', {
		contactId: customer.id, number: 'INV-01', issueDate: '2026-01-10', dueDate: '2026-02-10',
		lines: [{ description: 'Service', revenueAccountId: 'sales', unitPrice: '12000', taxAmount: '800' }],
	})
	const invoice = await call('issue_invoice', { invoiceId: draft.id })
	const billDraft = await call('save_bill', {
		contactId: vendor.id, number: 'COST-01', billDate: '2026-01-15',
		lines: [{ description: 'Service supplies', unitPrice: '4000', accountId: 'supplies' }],
	})
	const bill = await call('approve_bill', { billId: billDraft.id })
	for (const [postingDate, amount] of [['2026-01-20', '6400'], ['2026-02-05', '6400']]) {
		await call('record_invoice_payment', { invoiceId: invoice.id, postingDate, amount, accountId: 'cash', idempotencyKey: 'receipt ' + postingDate })
	}
	for (const [postingDate, amount] of [['2026-01-25', '1000'], ['2026-02-10', '3000']]) {
		await call('record_bill_payment', { billId: bill.id, postingDate, amount, accountId: 'cash', idempotencyKey: 'payment ' + postingDate })
	}

	const profit = async (from, to, basis) => (await call('get_profit_and_loss', { from, to, basis })).netProfit
	const periods = [['2025-12-31', '2025-12-31'], ['2026-01-01', '2026-01-31'], ['2026-02-01', '2026-02-28']]
	assert.deepEqual(await Promise.all(periods.map(([from, to]) => profit(from, to, 'cash'))), ['2000', '5000', '3000'])
	assert.deepEqual(await Promise.all(periods.map(([from, to]) => profit(from, to, 'accrual'))), ['2000', '8000', '0'])
	const sheet = async (asOf, basis) => {
		const { assets, liabilities, equity } = await call('get_balance_sheet', { asOf, basis })
		return [assets, liabilities, equity]
	}
	assert.deepEqual(await sheet('2026-01-31', 'cash'), ['17400', '400', '17000'])
	assert.deepEqual(await sheet('2026-02-28', 'cash'), ['20800', '800', '20000'])
	assert.deepEqual(await sheet('2026-01-31', 'accrual'), ['23800', '3800', '20000'])
})

test('npm run deploy:book refuses the mail variable of a test run', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'build-plus-ledger-deploy-test-'))
	t.after(() => rm(directory, { recursive: true, force: true }))
	const secrets = join(directory, 'secrets.env')
	await writeFile(secrets, 'LEDGER_AGENT_TOKEN=test-only\nLEDGER_TEST_MAIL=1\n')
	// The command stops before it reaches Cloudflare.
	const result = spawnSync(process.execPath, ['scripts/deploy-book.mjs', '--book', 'test-mail', '--account', 'a'.repeat(32), '--secrets-file', secrets], { encoding: 'utf8' })
	assert.equal(result.status, 1)
	assert.match(result.stderr, /LEDGER_TEST_MAIL, which is for test runs only/)
})

test('An owner chooses how the Books send email, and the Books say what is missing', { timeout: 120_000 }, async (t) => {
	// This Worker keeps no test mail, so it shows what a deployment shows.
	const { url, storage } = await startWorker(t, { testMail: false })
	const owner = await ownerSession(url, agentToken, { name: 'Olivia Owner', email: 'olivia@example.com' })
	const view = async () => (await fetch(url + '/ledger/api/mail', { headers: { Cookie: owner.cookie } })).json()
	const save = async (body) => {
		const response = await postJson(url, '/ledger/api/mail', body, { cookie: owner.cookie })
		return [response.status, await response.json()]
	}
	// Cloudflare is the default, and nothing is set: the Books send no email and say why.
	const none = { provider: 'cloudflare', from: null, source: 'default', binding: false, resendKey: 'none', ready: false, problem: 'Enter the sender address.' }
	assert.deepEqual(await view(), none)
	assert.equal((await (await fetch(url + '/ledger')).text()).includes('Email me a code'), false)
	const [, noBinding] = await save({ provider: 'cloudflare', from: 'books@example.com' })
	assert.deepEqual([noBinding.source, noBinding.ready], ['settings', false])
	assert.match(noBinding.problem, /no EMAIL binding\. Deploy it again with npm run deploy:book and the option --email/)
	// Resend needs a key. The Books keep it encrypted and show it in no answer.
	assert.deepEqual((await save({ provider: 'resend', from: 'books@example.com' }))[1].problem, 'Enter a Resend API key.')
	assert.equal((await save({ provider: 'resend', from: 'not an address' }))[0], 400)
	assert.equal((await save({ provider: 'pigeon', from: 'books@example.com' }))[0], 400)
	const key = 're_test_only_0123456789abcdef'
	const [status, withKey] = await save({ provider: 'resend', from: 'books@example.com', resendKey: key })
	assert.deepEqual([status, withKey], [200, { provider: 'resend', from: 'books@example.com', source: 'settings', binding: false, resendKey: 'saved', ready: true, problem: null }])
	assert.match(await (await fetch(url + '/ledger')).text(), /Email me a code/)
	const database = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	t.after(() => database.close())
	assert.equal(JSON.stringify([database.prepare('SELECT * FROM mail_secret').all(), database.prepare('SELECT * FROM mail_settings').all()]).includes(key), false)
	assert.match(database.prepare('SELECT resend_key FROM mail_secret').get().resend_key, /^v1\./)
	// A save with no key keeps the key, and null removes it.
	assert.equal((await save({ provider: 'resend', from: 'ledger@example.com' }))[1].resendKey, 'saved')
	assert.deepEqual((await save({ provider: 'resend', from: 'ledger@example.com', resendKey: null }))[1].problem, 'Enter a Resend API key.')
	assert.equal(database.prepare('SELECT COUNT(*) AS count FROM mail_secret').get().count, 0)
	// Each save is a revision with its owner, and the database keeps them.
	const revisions = database.prepare('SELECT revision, provider, from_address, saved_by FROM mail_settings ORDER BY revision').all()
	assert.deepEqual(revisions.map(({ revision, provider }) => [revision, provider]), [[1, 'cloudflare'], [2, 'resend'], [3, 'resend'], [4, 'resend'], [5, 'resend']])
	assert.ok(revisions.every(({ saved_by }) => saved_by !== 'root'))
	assert.throws(() => database.exec("UPDATE mail_settings SET provider = 'off'"), /mail_settings_fixed/)
	assert.throws(() => database.exec('DELETE FROM mail_settings'), /mail_settings_fixed/)
	assert.throws(() => database.exec("INSERT INTO mail_settings (revision, provider, saved_at, saved_by) VALUES (9, 'off', '2026-01-01', 'root')"), /mail_settings_revision/)
})

test('The search of the whole Books finds each kind of record, exact matches first, for each role', { timeout: 120_000 }, async (t) => {
	// This Worker counts the D1 statements of each request.
	const { url } = await startWorker(t, { script: 'test/count-queries.ts' })
	const mcp = new Client({ name: 'ledger-search-test', version: '0.1.0' })
	await mcp.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
		requestInit: { headers: { Authorization: 'Bearer ' + agentToken } },
	}))
	t.after(() => mcp.close())
	async function call(name, args = {}) {
		const result = await mcp.callTool({ name, arguments: args })
		assert.equal(Boolean(result.isError), false, name + ': ' + result.content[0]?.text)
		return result.structuredContent.result
	}
	await call('configure_books', {
		name: 'Search Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
		receivableAccountId: 'receivables', taxPayableAccountId: 'sales-tax', payableAccountId: 'payables', accounts,
	})
	const customer = await call('save_contact', { name: 'Acme Homes' })
	const drywaller = await call('save_contact', { name: 'Harbor Drywall', businessName: 'Harbor Interiors LLC', email: 'ap@harbor.example' })
	await call('post_journal_entry', { postingDate: '2026-01-02', idempotencyKey: 'capital', memo: 'Owner contribution', lines: [line('cash', '1000000'), line('capital', '-1000000')] })
	const issue = async (number, issueDate, description, unitPrice) => call('issue_invoice', {
		invoiceId: (await call('save_invoice', { contactId: customer.id, number, issueDate, lines: [{ description, revenueAccountId: 'sales', unitPrice }] })).id,
	})
	const invoice = await issue('INV-1042', '2026-01-10', 'Change order 3: drywall patch', '125000')
	// A newer Invoice whose number starts with the number of the first.
	const later = await issue('INV-10420', '2026-02-10', 'Trim carpentry', '30000')
	const billDraft = await call('save_bill', {
		contactId: drywaller.id, number: 'B-77', billDate: '2026-01-12', lines: [{ description: 'Hangers', unitPrice: '4000', accountId: 'supplies' }],
	})
	const bill = await call('approve_bill', { billId: billDraft.id })
	await call('upsert_accounting_scenario', {
		id: 'monthly-software', title: 'Software cost of January', tags: ['software'],
		checks: [{ kind: 'profit_and_loss', from: '2026-01-01', to: '2026-01-31', metric: 'expenses', expected: '4000' }],
	})
	if (documentsByDefault) {
		await call('import_bank_csv', {
			accountId: 'cash', mapping: { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } },
			csv: 'Date,Details,Amount\n2026-01-20,Deposit,100.00', mode: 'post', rows: [{ rowNumber: 2, offsetAccountId: 'capital' }],
		})
	}
	const invoiceEntry = await call('get_journal_entry', { entryId: invoice.journalEntryId })

	// Each role reads the whole Books, so a viewer searches them. Without a session the search is refused.
	const { cookie } = await personSession(url, call, { name: 'Vera Viewer' })
	const get = (path) => fetch(url + '/ledger/api/' + path, { headers: { Cookie: cookie } })
	assert.equal((await fetch(url + '/ledger/api/search?q=acme')).status, 401)
	const search = async (q) => {
		const response = await get('search?q=' + encodeURIComponent(q))
		assert.equal(response.status, 200, q)
		const body = await response.json()
		const group = (type) => body.groups.find((item) => item.type === type)
		return { body, group, ids: (type) => group(type).results.map(({ id }) => id), statements: Number(response.headers.get('x-d1-statements')) }
	}

	// The groups come in a fixed order. Books with no bucket have no documents to search.
	const words = await search('drywall patch')
	assert.deepEqual(words.body.groups.map(({ type }) => type), ['entry', 'invoice', 'bill', 'contact', ...(documentsByDefault ? ['document'] : []), 'scenario'])
	// One batch with a query for each kind, after the session. A search of words reads no currency scale.
	assert.equal(words.statements, 1 + words.body.groups.length)
	// A word that only a line of an Invoice holds finds the Invoice, and the list of Invoices finds it too.
	assert.deepEqual(words.ids('invoice'), [invoice.id])
	assert.deepEqual(words.group('invoice').results[0], {
		type: 'invoice', id: invoice.id, title: 'Invoice INV-1042', detail: 'Acme Homes · Issued', date: '2026-01-10', amount: '125000', href: '/invoices/' + invoice.id,
	})
	assert.deepEqual((await (await get('invoices?q=drywall%20patch')).json()).rows.map(({ id }) => id), [invoice.id])
	// A kind with no match has an empty group.
	assert.deepEqual([words.group('bill').total, words.group('bill').results, words.group('scenario').total], [0, [], 0])

	// An entry number, with or without #, is an exact match of its entry.
	for (const q of ['#' + invoiceEntry.sequence, String(invoiceEntry.sequence)]) {
		const found = await search(q)
		assert.equal(found.ids('entry')[0], invoice.journalEntryId, q)
		assert.equal(found.group('entry').results[0].href, '/?period=all&entry=' + invoice.journalEntryId)
	}

	// An amount with or without $ and commas finds the Invoice of that total and the entries with a line of it.
	for (const q of ['$1,250.00', '1250', '1,250']) {
		const found = await search(q)
		assert.equal(found.ids('invoice')[0], invoice.id, q)
		assert.ok(found.ids('entry').includes(invoice.journalEntryId), q)
		// An amount reads the scale of the currency once.
		assert.equal(found.statements, 2 + found.body.groups.length, q)
	}
	assert.deepEqual((await (await get('invoices?q=' + encodeURIComponent('$1,250.00'))).json()).rows.map(({ id }) => id), [invoice.id])
	assert.deepEqual((await search('1250.001')).ids('invoice'), [])

	// The number of an Invoice goes first, before a newer Invoice that holds it, and the entries of the Invoice match it.
	const number = await search('inv-1042')
	assert.deepEqual(number.ids('invoice'), [invoice.id, later.id])
	assert.equal(number.group('invoice').total, 2)
	assert.ok(number.ids('entry').includes(invoice.journalEntryId))

	// A Contact by email, in any case. Its Bill matches the name of the Contact.
	const email = await search('AP@harbor.example')
	assert.deepEqual(email.group('contact').results, [{
		type: 'contact', id: drywaller.id, title: 'Harbor Drywall', detail: 'Harbor Interiors LLC · ap@harbor.example', date: null, amount: null, href: '/contacts/' + drywaller.id,
	}])
	assert.deepEqual((await search('harbor')).ids('bill'), [bill.id])

	// A scenario by a tag, and a document by its file name or by the record it is linked to.
	assert.deepEqual((await search('software')).group('scenario').results.map(({ href }) => href), ['/scenarios/monthly-software'])
	if (documentsByDefault) {
		const [document] = (await search('statement-')).group('document').results
		assert.match(document.href, /^\/documents\/all\?document=doc_/)
		assert.deepEqual((await search('statement file')).ids('document'), [document.id])
		assert.equal((await (await get('documents/' + document.id)).json()).fileName, document.title)
	}

	// The search has 1 to 100 characters, after the spaces around it.
	for (const path of ['search', 'search?q=', 'search?q=%20%20', 'search?q=' + 'a'.repeat(101)]) {
		const refused = await get(path)
		assert.equal(refused.status, 400, path)
		assert.match((await refused.json()).error, /Type what to search for|at most 100 characters/)
	}
	assert.equal((await get('search?q=' + 'a'.repeat(100))).status, 200)
})
