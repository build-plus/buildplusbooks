import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { checkScenarioDocument } from './accounting-scenarios.mjs'

const agentToken = 'test-only-agent-58c9a91059d44c16'
const viewToken = 'test-only-view-4dff69c35e914010'
const taxKey = Buffer.alloc(32, 51).toString('base64')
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

async function startWorker(t) {
	const storage = await mkdtemp(join(tmpdir(), 'build-plus-ledger-test-'))
	const port = await unusedPort()
	const migration = spawnSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', storage], { env: localEnv, encoding: 'utf8' })
	assert.equal(migration.status, 0, migration.stdout + migration.stderr)
	const process = spawn(wrangler, [
		'dev', '--ip', '127.0.0.1', '--port', String(port),
		'--persist-to', storage, '--show-interactive-dev-session', 'false',
		'--var', 'LEDGER_AGENT_TOKEN:' + agentToken,
		'--var', 'LEDGER_VIEW_TOKEN:' + viewToken,
		'--var', 'LEDGER_TAX_KEY:' + taxKey,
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
			if (response.ok) return url
		} catch {
			// Workers may need time to start the local runtime.
		}
		await delay(150)
	}
	assert.fail('Wrangler did not start.\n' + logs)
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
]

test('Agent posts the reference scenario and the read-only browser shows the same journal', { timeout: 60_000 }, async (t) => {
	const url = await startWorker(t)
	const denied = await fetch(url + '/mcp', { method: 'POST' })
	assert.equal(denied.status, 401)
	const viewerDenied = await fetch(url + '/mcp', {
		method: 'POST', headers: { Authorization: 'Bearer ' + viewToken },
	})
	assert.equal(viewerDenied.status, 401)
	const client = new Client({ name: 'ledger-d1-test', version: '0.1.0' })
	await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
		requestInit: { headers: { Authorization: 'Bearer ' + agentToken } },
	}))
	t.after(() => client.close())
	async function call(name, args = {}) {
		const result = await client.callTool({ name, arguments: args })
		assert.equal(Boolean(result.isError), false, name + ': ' + result.content[0]?.text)
		return result.structuredContent.result
	}
	const chart = await call('configure_books', {
		name: 'Reference Books',
		currency: 'USD',
		currencyScale: 2,
		receivableAccountId: 'receivables',
		taxPayableAccountId: 'sales-tax',
		accounts,
		dimensions: [{ id: 'project', name: 'Project', values: ['Office'] }],
		requiredCoding: [{ accountId: 'supplies', dimensionId: 'project' }],
	})
	assert.equal(chart.accounts.length, 8)
	const coding = { project: 'Office' }
	function post(postingDate, idempotencyKey, lines) {
		return call('post_journal_entry', { postingDate, idempotencyKey, memo: idempotencyKey, lines })
	}
	function line(accountId, amount, lineCoding) {
		return { accountId, amount, coding: lineCoding }
	}
	const invalid = await client.callTool({
		name: 'post_journal_entry',
		arguments: {
			postingDate: '2026-12-31',
			idempotencyKey: 'invalid',
			lines: [line('cash', '50'), line('capital', '-49')],
		},
	})
	assert.equal(invalid.isError, true)
	const invalidCoding = await client.callTool({
		name: 'post_journal_entry',
		arguments: {
			postingDate: '2027-01-31',
			idempotencyKey: 'missing-coding',
			lines: [line('supplies', '4000'), line('payables', '-4000')],
		},
	})
	assert.equal(invalidCoding.isError, true)
	const opening = [line('cash', '10000'), line('capital', '-10000')]
	const [first, retry] = await Promise.all([
		post('2026-12-31', 'opening', opening),
		post('2026-12-31', 'opening', opening),
	])
	assert.equal(first.id, retry.id)
	const sale = await post('2026-12-31', 'Cash sale', [line('cash', '2000'), line('sales', '-2000')])
	const contact = await call('save_contact', {
		name: 'Warehouse Customer',
		billingAddress: { line1: '1 Market Street', city: 'Albany', country: 'US' },
		tax: { registrationNumber: '123456789' },
	})
	assert.equal(JSON.stringify(contact).includes('123456789'), false)
	const draft = await call('save_invoice', {
		contactId: contact.id,
		number: 'INV-01',
		issueDate: '2027-01-10',
		lines: [{ description: 'Service', quantity: '1', revenueAccountId: 'sales', unitPrice: '12000', taxAmount: '800' }],
	})
	const invoice = await call('issue_invoice', { invoiceId: draft.id })
	assert.equal(invoice.total, '12800')
	assert.equal((await call('issue_invoice', { invoiceId: draft.id })).journalEntryId, invoice.journalEntryId)
	const invoiceEntry = await call('get_journal_entry', { entryId: invoice.journalEntryId })
	assert.ok(invoiceEntry.lines.some((entry) => entry.accountId === 'sales' && entry.source.id === invoice.lines[0].id))
	await call('save_contact', {
		id: contact.id, revision: contact.revision, name: 'New Customer Name',
	})
	const issued = await call('get_invoice', { invoiceId: draft.id })
	assert.equal(issued.contact.name, 'Warehouse Customer')

	const csv = 'Date,Details,Amount,Id\n2027-01-20,"Receipt, invoice 1",128.00,bank-1\n'
	const mapping = { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } }
	const csvInput = { csv, accountId: 'cash', mapping }
	const preview = await call('import_bank_csv', { ...csvInput, mode: 'preview' })
	assert.equal(preview.rows[0].amount, '12800')
	const receipt = { ...csvInput, mode: 'post', rows: [{ rowNumber: 2, invoiceId: invoice.id }] }
	const postedReceipt = (await call('import_bank_csv', receipt)).rows[0]
	const repeatedReceipt = (await call('import_bank_csv', receipt)).rows[0]
	assert.equal(postedReceipt.status, 'posted')
	assert.equal(repeatedReceipt.status, 'already_posted')
	assert.equal(repeatedReceipt.journalEntryId, postedReceipt.journalEntryId)

	const cost = await post('2027-01-31', 'Supplier cost', [line('supplies', '4000', coding), line('payables', '-4000')])
	const reversal = await call('reverse_journal_entry', { entryId: cost.id, postingDate: '2027-02-01', idempotencyKey: 'cost-reversal' })
	const profitReports = await Promise.all([
		{ from: '2026-12-31', to: '2026-12-31' },
		{ from: '2027-01-01', to: '2027-01-31' },
		{ from: '2027-02-01', to: '2027-02-01' },
	].map((range) => call('get_profit_and_loss', range)))
	assert.deepEqual(profitReports.map(({ revenue, expenses, netProfit }) => [revenue, expenses, netProfit]), [
		['2000', '0', '2000'],
		['12000', '4000', '8000'],
		['0', '-4000', '4000'],
	])
	const balanceSheets = await Promise.all(
		['2027-01-19', '2027-01-20', '2027-01-31', '2027-02-01']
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
	const januaryEnd = balanceSheets[2]
	assert.deepEqual([januaryEnd.postedEquity, januaryEnd.earnings], ['10000', '10000'])
	assert.deepEqual(
		januaryEnd.accounts.map(({ accountId, signedAmount }) => [accountId, signedAmount]).sort(),
		[['capital', '-10000'], ['cash', '24800'], ['payables', '-4000'], ['receivables', '0'], ['sales-tax', '-800']],
	)

	const checking = await call('list_journal_entries', { accountId: 'cash', limit: 1 })
	assert.ok(checking.nextCursor)
	assert.equal(checking.entries[0].debit, '12800')
	const second = await call('list_journal_entries', { accountId: 'cash', limit: 1, cursor: checking.nextCursor })
	assert.notEqual(second.entries[0].id, checking.entries[0].id)

	// Equal-looking rows in one export can be real, separate payments.
	const overlapMapping = { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } }
	const equalPayments = 'Date,Details,Amount\n2027-02-04,Two supplies,-2.00\n2027-02-04,Two supplies,-2.00'
	const matched = await call('import_bank_csv', {
		mode: 'post', csv: equalPayments, accountId: 'cash', mapping: overlapMapping,
		rows: [2, 3].map((rowNumber) => ({ rowNumber, offsetAccountId: 'supplies', coding })),
	})
	assert.deepEqual(matched.rows.map((row) => row.status), ['posted', 'posted'])
	const overlap = await call('import_bank_csv', {
		mode: 'preview', csv: equalPayments + '\n', accountId: 'cash', mapping: overlapMapping,
	})
	assert.deepEqual(overlap.rows.map((row) => row.status), ['possible_duplicate', 'possible_duplicate'])

	const home = await fetch(url, { redirect: 'manual' })
	assert.equal(home.status, 303)
	assert.equal(home.headers.get('location'), '/ledger')
	const instructions = await fetch(url + '/llms.txt')
	assert.equal(instructions.status, 200)
	assert.match(instructions.headers.get('content-type'), /^text\/plain/)
	assert.equal(await instructions.text(), await readFile(new URL('../llms.txt', import.meta.url), 'utf8'))
	const login = await fetch(url + '/ledger/login', {
		redirect: 'manual',
		method: 'POST',
		headers: { Origin: url },
		body: new URLSearchParams({ token: viewToken }),
	})
	assert.equal(login.status, 303)
	const cookie = login.headers.get('set-cookie').split(';')[0]
	const ledger = await fetch(url + '/ledger?accountId=cash&entryId=' + checking.entries[0].id, {
		headers: { Cookie: cookie },
	})
	assert.equal(ledger.status, 200)
	const html = await ledger.text()
	assert.match(html, /Reference Books/)
	assert.match(html, /Checking/)
	assert.match(html, /Customer Balances/)
	assert.match(html, /Receipt, invoice 1/)
	assert.match(html, /128\.00/)
	assert.equal((await fetch(url + '/ledger', { method: 'POST', headers: { Cookie: cookie } })).status, 405)

	async function trace(title, explanation, id, date, expectedLines) {
		const entry = await call('get_journal_entry', { entryId: id })
		assert.equal(entry.postingDate, date)
		assert.deepEqual(entry.lines.map(({ accountId, amount }) => [accountId, amount]), expectedLines)
		assert.equal(entry.lines.reduce((sum, { amount }) => sum + BigInt(amount), 0n), 0n)
		return { title, explanation, entry }
	}
	const sales = await Promise.all([
		trace('Record the owner contribution', 'The owner contributes 100.00 in cash.', first.id,
			'2026-12-31', [['cash', '10000'], ['capital', '-10000']]),
		trace('Record the cash sale', 'The customer pays 20.00 on the sale date.', sale.id,
			'2026-12-31', [['cash', '2000'], ['sales', '-2000']]),
		trace('Issue the Invoice', 'The business bills 120.00 for services and 8.00 in tax.', invoice.journalEntryId,
			'2027-01-10', [['receivables', '12800'], ['sales', '-12000'], ['sales-tax', '-800']]),
		trace('Collect the Invoice', 'The CSV receipt applies 128.00 to the issued Invoice.', postedReceipt.journalEntryId,
			'2027-01-20', [['cash', '12800'], ['receivables', '-12800']]),
		trace('Record the supplier cost', 'The business records a 40.00 cost and a matching liability.', cost.id,
			'2027-01-31', [['supplies', '4000'], ['payables', '-4000']]),
		trace('Reverse the supplier cost', 'The reversal posts on February 1 and keeps the January cost in its original period.', reversal.id,
			'2027-02-01', [['supplies', '-4000'], ['payables', '4000']]),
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
	assert.notEqual(matched.rows[0].journalEntryId, matched.rows[1].journalEntryId)
	const payments = await Promise.all(matched.rows.map(({ rowNumber, journalEntryId }) =>
		trace('Post CSV row ' + rowNumber, 'The business pays 2.00 for supplies.', journalEntryId, '2027-02-04',
			[['cash', '-200'], ['supplies', '200']]),
	))
	const journal = await call('list_journal_entries')
	assert.equal(journal.nextCursor, null)
	assert.deepEqual(journal.entries.map(({ id }) => id).sort(), [...sales, ...payments].map(({ entry }) => entry.id).sort())
	const references = new Map([
		[contact.id, issued.contact.name],
		[invoice.id, issued.number],
		[invoice.lines[0].id, issued.number + ' line 1'],
		[receiptAction.entry.source.id, 'receipt row 2'],
		[cost.id, 'of the January 31 supplier cost'],
		...payments.map(({ entry }, index) => [entry.source.id, 'row ' + matched.rows[index].rowNumber]),
	])
	await checkScenarioDocument({
		sales, invoice: issued, profitReports, balanceSheets, references,
		csv: {
			payments,
			first: { label: 'First export', rows: matched.rows },
			overlap: { label: 'Overlapping export', rows: overlap.rows },
			receiptRetry: repeatedReceipt,
		},
	})
})
