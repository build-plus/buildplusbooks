import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { crc32, inflateRawSync } from 'node:zlib'
import { beanCheck, beanCheckCommand } from './beancount.mjs'
import { personSession } from './webauthn.mjs'
import { agentToken, connect, databaseFile, startWorker } from './worker.mjs'

// Each export is read back with a parser of its own here, not with the code
// that wrote it, and each amount is compared with the live report of the
// same dates that an agent reads through MCP.

/** The rows of a CSV file (RFC 4180) as objects by header. */
function parseCsv(text) {
	assert.ok(text.startsWith('\uFEFF'), 'A CSV export starts with a byte order mark.')
	const rows = []
	let row = []
	let cell = ''
	let quoted = false
	for (let index = 1; index < text.length; index++) {
		const character = text[index]
		if (quoted) {
			if (character === '"' && text[index + 1] === '"') { cell += '"'; index++ }
			else if (character === '"') quoted = false
			else cell += character
		} else if (character === '"') quoted = true
		else if (character === ',') { row.push(cell); cell = '' }
		else if (character === '\r' && text[index + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; index++ }
		else cell += character
	}
	assert.ok(cell === '' && row.length === 0, 'The last row ends with CRLF.')
	const [header, ...body] = rows
	for (const values of body) assert.equal(values.length, header.length, 'Each row has a cell for each column.')
	return body.map((values) => Object.fromEntries(header.map((name, index) => [name, values[index]])))
}

/** A decimal of the CSV in minor units of a scale of 2. An empty cell is zero. */
function minor(value) {
	if (value === '' || value === undefined) return 0n
	const match = /^(-?)(\d+)\.(\d{2})$/.exec(value)
	assert.ok(match, 'An amount is a plain decimal with two places: ' + value)
	return (match[1] ? -1n : 1n) * BigInt(match[2] + match[3])
}

/** The files of a zip archive by name, read from its central directory, with each checksum verified. */
function unzip(bytes) {
	const buffer = Buffer.from(bytes)
	const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
	assert.ok(end >= 0, 'The archive has an end record.')
	const count = buffer.readUInt16LE(end + 10)
	let offset = buffer.readUInt32LE(end + 16)
	const files = new Map()
	for (let index = 0; index < count; index++) {
		assert.equal(buffer.readUInt32LE(offset), 0x02014b50)
		const crc = buffer.readUInt32LE(offset + 16)
		const compressed = buffer.readUInt32LE(offset + 20)
		const size = buffer.readUInt32LE(offset + 24)
		const nameLength = buffer.readUInt16LE(offset + 28)
		const local = buffer.readUInt32LE(offset + 42)
		const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
		assert.equal(buffer.readUInt32LE(local), 0x04034b50)
		const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28)
		const data = inflateRawSync(buffer.subarray(start, start + compressed))
		assert.equal(data.length, size, name + ' has its size.')
		assert.equal(crc32(data), crc, name + ' has its checksum.')
		files.set(name, data.toString('utf8'))
		offset += 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32)
	}
	return files
}

/** Runs `unzip -t` when it is installed, a second reader of the archive. */
async function systemUnzipCheck(bytes) {
	if (spawnSync('unzip', ['-v'], { encoding: 'utf8' }).status !== 0) return
	const directory = await mkdtemp(join(tmpdir(), 'ledger-export-zip-'))
	try {
		const file = join(directory, 'package.zip')
		await writeFile(file, bytes)
		const result = spawnSync('unzip', ['-t', file], { encoding: 'utf8' })
		assert.equal(result.status, 0, result.stdout + result.stderr)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}

/** The text of a download with its byte order mark, which Response.text() drops. */
const textOf = async (response) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer())

const signedOf = ({ debit, credit }) => BigInt(debit) - BigInt(credit)

/** Compares a trial balance CSV with the trial balance tool. */
function checkTrialBalance(rows, report) {
	const accounts = rows.filter(({ row_type }) => row_type === 'account')
	assert.deepEqual(accounts.map(({ account_id }) => account_id), report.accounts.map(({ accountId }) => accountId))
	for (const [index, account] of report.accounts.entries()) {
		assert.equal(minor(accounts[index].debit), BigInt(account.debit), account.accountId)
		assert.equal(minor(accounts[index].credit), BigInt(account.credit), account.accountId)
	}
	const retained = rows.find(({ row_type }) => row_type === 'retained_earnings')
	assert.deepEqual([minor(retained.debit), minor(retained.credit)],
		[BigInt(report.retainedEarnings.debit), BigInt(report.retainedEarnings.credit)])
	const total = rows.find(({ row_type }) => row_type === 'total')
	assert.deepEqual([minor(total.debit), minor(total.credit)], [BigInt(report.totalDebit), BigInt(report.totalCredit)])
	// The rows add up to the totals.
	const listed = [...accounts, retained]
	assert.equal(listed.reduce((sum, { debit }) => sum + minor(debit), 0n), minor(total.debit))
	assert.equal(listed.reduce((sum, { credit }) => sum + minor(credit), 0n), minor(total.credit))
}

const isProfit = ({ classification }) => classification === 'revenue' || classification === 'expense'

/**
 * Compares the balance of each account from the first entry with the trial
 * balance: an Asset, Liability, or Equity row is that balance, and the
 * Revenue and Expense balances before the fiscal year add up to retained earnings.
 */
function checkLedgerBalances(balanceOf, openingOf, trial) {
	let earlier = 0n
	for (const account of trial.accounts) {
		if (isProfit(account)) {
			earlier += openingOf(account.accountId)
			assert.equal(balanceOf(account.accountId) - openingOf(account.accountId), signedOf(account), account.accountId)
		} else assert.equal(balanceOf(account.accountId), signedOf(account), account.accountId)
	}
	assert.equal(earlier, signedOf(trial.retainedEarnings), 'retained earnings')
}

function checkProfitAndLoss(rows, report) {
	for (const account of report.accounts) {
		const found = rows.find(({ row_type, account_id }) => row_type === 'account' && account_id === account.accountId)
		const sign = account.classification === 'revenue' ? -1n : 1n
		assert.equal(minor(found.amount), BigInt(account.signedAmount) * sign, account.accountId)
	}
	const total = (section) => minor(rows.find((row) => row.row_type === 'total' && row.section === section).amount)
	assert.deepEqual([total('revenue'), total('expense'), total('net_profit')], [report.revenue, report.expenses, report.netProfit].map(BigInt))
	// Each section adds up to its total.
	for (const section of ['revenue', 'expense']) {
		const sum = rows.filter((row) => row.row_type === 'account' && row.section === section).reduce((sum, row) => sum + minor(row.amount), 0n)
		assert.equal(sum, total(section))
	}
}

function checkBalanceSheet(rows, report) {
	for (const account of report.accounts) {
		const found = rows.find(({ row_type, account_id }) => row_type === 'account' && account_id === account.accountId)
		assert.equal(minor(found.amount), BigInt(account.signedAmount) * (account.classification === 'asset' ? 1n : -1n), account.accountId)
	}
	const total = (section) => minor(rows.find((row) => row.row_type === 'total' && row.section === section).amount)
	assert.deepEqual([total('asset'), total('liability'), total('equity')], [report.assets, report.liabilities, report.equity].map(BigInt))
	const earnings = rows.filter(({ row_type }) => row_type === 'earnings').map(({ amount }) => minor(amount))
	assert.deepEqual(earnings, [BigInt(report.retainedEarnings), BigInt(report.currentYearEarnings)])
	assert.equal(total('liabilities_and_equity'), total('asset'))
}

function checkAging(rows, report, kind) {
	const documents = report[kind === 'invoice' ? 'invoices' : 'bills']
	const listed = rows.filter(({ row_type }) => row_type === kind)
	assert.deepEqual(listed.map(({ document_id, balance }) => [document_id, minor(balance)]), documents.map(({ id, balance }) => [id, BigInt(balance)]))
	const total = rows.find(({ row_type }) => row_type === 'total')
	const columns = { current: 'current', days1To30: 'days_1_30', days31To60: 'days_31_60', days61To90: 'days_61_90', over90: 'over_90' }
	for (const [bucket, column] of Object.entries(columns)) assert.equal(minor(total[column]), BigInt(report.totals[bucket]), bucket)
	assert.equal(minor(total.balance), BigInt(report.totals.total))
	assert.equal(minor(rows.find(({ row_type }) => row_type === 'unlinked').balance), BigInt(report.unlinkedBalance))
}

/** The signed sum of the lines of each account in a Journal CSV. */
function journalBalances(rows) {
	const balances = new Map()
	for (const row of rows) balances.set(row.account_id, (balances.get(row.account_id) ?? 0n) + minor(row.debit) - minor(row.credit))
	return balances
}

const accounts = [
	['cash', 'Checking', 'asset', 'debit'],
	['equipment', 'Equipment', 'asset', 'debit'],
	['receivables', 'Receivables', 'asset', 'debit'],
	['card', 'Company Card', 'liability', 'credit'],
	['payables', 'Payables', 'liability', 'credit'],
	['sales-tax', 'Sales Tax Payable', 'liability', 'credit'],
	['customer-credits', 'Customer Credits', 'liability', 'credit'],
	['capital', 'Owner Capital', 'equity', 'credit'],
	['sales', 'Sales', 'revenue', 'credit'],
	['contractors', 'Contract Labor', 'expense', 'debit'],
	['supplies', 'Supplies', 'expense', 'debit'],
].map(([id, name, classification, normalBalance]) => ({ id, name, classification, normalBalance }))

const books = {
	name: 'Export Books',
	currency: 'USD',
	currencyScale: 2,
	timeZone: 'America/New_York',
	fiscalYearStartMonth: 1,
	receivableAccountId: 'receivables',
	taxPayableAccountId: 'sales-tax',
	payableAccountId: 'payables',
	customerCreditAccountId: 'customer-credits',
	accounts,
	dimensions: [{ id: 'project', name: 'Project', values: ['Kitchen', 'Office'] }],
}

test('Each export matches the live reports, and the year-end package follows the role', { timeout: 300_000 }, async (t) => {
	const { url } = await startWorker(t)
	const owner = await connect(t, url, agentToken)
	await owner.call('configure_books', books)
	const grant = async (name, role) => {
		const { token } = await owner.call('grant_access', { name, kind: role === 'viewer' ? 'person' : 'agent', role })
		return { token, ...await connect(t, url, token) }
	}
	const accountant = await grant('Tax Accountant', 'accountant')
	const bookkeeper = await grant('Bookkeeping Agent', 'bookkeeper')
	const viewer = await grant('Reviewer', 'viewer')
	const { call } = bookkeeper
	const post = (postingDate, memo, lines, more = {}) =>
		call('post_journal_entry', { postingDate, idempotencyKey: memo + postingDate, memo, lines, ...more })

	const contractor = await call('save_contact', {
		name: 'Ada Contractor',
		businessName: 'Ada Builds LLC',
		billingAddress: { line1: '5 Elm Street', city: 'Troy', region: 'NY', postalCode: '12180', country: 'US' },
		tax: { registrationNumber: '123-45-6789', taxpayerName: 'Ada Lovelace', classification: 'Single-member LLC' },
	})
	const small = await call('save_contact', { name: 'Small Supplier', tax: { registrationNumber: '98-7654321' } })
	const cardSupplier = await call('save_contact', { name: 'Card Supplier', tax: { registrationNumber: '55-5555555' } })
	const customer = await call('save_contact', { name: '=Customer, "Quoted"' })

	// The year before: capital, a sale, and a cost, then the close of the year.
	await post('2025-01-05', 'Owner capital', [{ accountId: 'cash', amount: '5000000' }, { accountId: 'capital', amount: '-5000000' }])
	await post('2025-06-01', 'Cash sale', [{ accountId: 'cash', amount: '1000000' }, { accountId: 'sales', amount: '-1000000' }])
	await post('2025-07-01', 'Supplies', [
		{ accountId: 'supplies', amount: '120000', coding: { project: 'Office' } }, { accountId: 'cash', amount: '-120000' },
	])
	await accountant.call('close_period', { periodEnd: '2025-12-31', note: 'Year end' })

	// The fiscal year: an Invoice in part paid, Bills paid to the contractor, a direct payment and a refund,
	// a small supplier below the threshold, a card payment, and an open Bill at the year end.
	const draft = await call('save_invoice', {
		contactId: customer.id, number: 'INV-1', issueDate: '2026-02-01', dueDate: '2026-03-03',
		lines: [{ description: 'Kitchen work', revenueAccountId: 'sales', unitPrice: '100000', taxAmount: '8000', coding: { project: 'Kitchen' } }],
	})
	const invoice = await call('issue_invoice', { invoiceId: draft.id })
	await call('record_invoice_payment', { invoiceId: invoice.id, postingDate: '2026-03-10', amount: '30000', accountId: 'cash', idempotencyKey: 'inv-1-part' })
	const bill = async (contact, number, billDate, accountId, amount, paid) => {
		const saved = await call('save_bill', {
			contactId: contact.id, number, billDate, dueDate: billDate,
			lines: [{ description: number, unitPrice: amount, accountId, ...(accountId === 'equipment' ? {} : { coding: { project: 'Kitchen' } }) }],
		})
		await call('approve_bill', { billId: saved.id })
		if (paid) await call('record_bill_payment', { billId: saved.id, postingDate: paid, amount, accountId: 'cash', idempotencyKey: number + '-paid' })
		return saved
	}
	await bill(contractor, 'B-1', '2026-02-05', 'contractors', '250000', '2026-02-20')
	await bill(contractor, 'B-2', '2026-04-01', 'equipment', '150000', '2026-04-10')
	await bill(small, 'B-3', '2026-04-02', 'supplies', '30000', '2026-04-12')
	await bill(small, 'B-4', '2026-06-01', 'supplies', '20000', null)
	await post('2026-05-01', '=HYPERLINK("http://example.com"), with a comma\nand a second line', [
		{ accountId: 'contractors', amount: '40000', coding: { project: 'Office' } }, { accountId: 'cash', amount: '-40000' },
	], { contactId: contractor.id })
	await post('2026-05-15', 'Refund from the contractor', [
		{ accountId: 'cash', amount: '5000' }, { accountId: 'contractors', amount: '-5000', coding: { project: 'Office' } },
	], { contactId: contractor.id })
	await post('2026-06-10', 'Paid by card', [
		{ accountId: 'supplies', amount: '200000', coding: { project: 'Office' } }, { accountId: 'card', amount: '-200000' },
	], { contactId: cardSupplier.id })

	const yearEnd = '2026-12-31'
	const live = {
		trial: await viewer.call('get_trial_balance', { asOf: yearEnd }),
		opening: await viewer.call('get_trial_balance', { asOf: '2025-12-31' }),
		profit: await viewer.call('get_profit_and_loss', { from: '2026-01-01', to: yearEnd }),
		sheet: await viewer.call('get_balance_sheet', { asOf: yearEnd }),
		receivables: await viewer.call('get_receivables_aging', { asOf: yearEnd }),
		payables: await viewer.call('get_payables_aging', { asOf: yearEnd }),
	}
	assert.ok(live.receivables.invoices.length === 1 && live.payables.bills.length === 1)
	const csv = async (args) => {
		const result = await viewer.call('export_csv', args)
		assert.ok(result.csv, 'A small export comes back as text.')
		return { result, rows: parseCsv('\uFEFF' + result.csv) }
	}

	await t.test('Each CSV report has the amounts of the live report', async () => {
		const trialArgs = { report: 'trial-balance', asOf: yearEnd }
		const trial = await csv(trialArgs)
		checkTrialBalance(trial.rows, live.trial)
		assert.deepEqual(await viewer.call('export_csv', { ...trialArgs, includeText: false }), { ...trial.result, csv: null })
		checkProfitAndLoss((await csv({ report: 'profit-and-loss', from: '2026-01-01', to: yearEnd })).rows, live.profit)
		checkBalanceSheet((await csv({ report: 'balance-sheet', asOf: yearEnd })).rows, live.sheet)
		checkAging((await csv({ report: 'receivables-aging', asOf: yearEnd })).rows, live.receivables, 'invoice')
		checkAging((await csv({ report: 'payables-aging', asOf: yearEnd })).rows, live.payables, 'bill')
		await viewer.refused('export_csv', { report: 'trial-balance' }, /needs asOf/)
		await viewer.refused('export_csv', { report: 'journal', from: '2026-02-01', to: '2026-01-01' }, /start date/)
	})

	await t.test('The Journal CSV has one row for each line and adds up to the trial balance', async () => {
		const { result, rows } = await csv({ report: 'journal', from: '2025-01-01', to: yearEnd })
		const balances = journalBalances(rows)
		const before = journalBalances(rows.filter(({ posting_date }) => posting_date < live.trial.fiscalYearStart))
		// The year before has a profit, so the trial balance of 2026 has retained earnings.
		assert.equal(live.trial.fiscalYearStart, '2026-01-01')
		assert.ok(BigInt(live.trial.retainedEarnings.credit) > 0n)
		checkLedgerBalances((id) => balances.get(id) ?? 0n, (id) => before.get(id) ?? 0n, live.trial)
		const journal = await viewer.call('list_journal_entries', { limit: 100 })
		assert.equal(new Set(rows.map(({ entry_number }) => entry_number)).size, journal.entries.length)
		assert.equal(result.summary.entries, journal.entries.length)
		assert.equal(result.rows, rows.length)
		const direct = rows.filter(({ memo }) => memo.includes('HYPERLINK'))
		assert.deepEqual(direct.map(({ memo, contact, account_id, debit, credit, coding_project, posted_by }) =>
			[memo, contact, account_id, debit, credit, coding_project, posted_by]), [
			["'=HYPERLINK(\"http://example.com\"), with a comma\nand a second line", 'Ada Contractor', 'contractors', '400.00', '', 'Office', 'Bookkeeping Agent'],
			["'=HYPERLINK(\"http://example.com\"), with a comma\nand a second line", 'Ada Contractor', 'cash', '', '400.00', '', 'Bookkeeping Agent'],
		])
		// A text cell that a spreadsheet would run as a formula starts with an apostrophe.
		assert.ok(rows.filter(({ contact }) => contact.includes('Customer')).every(({ contact }) => contact === "'=Customer, \"Quoted\""))
		// The P&L accounts add up to the P&L of the year in a Journal CSV of the year.
		const year = journalBalances((await csv({ report: 'journal', from: '2026-01-01', to: yearEnd })).rows)
		for (const account of live.profit.accounts) assert.equal(year.get(account.accountId) ?? 0n, BigInt(account.signedAmount), account.accountId)
	})

	await t.test('The general ledger opens and closes at the trial balance', async () => {
		const { rows } = await csv({ report: 'general-ledger', from: '2026-01-01', to: yearEnd })
		for (const account of live.trial.accounts) {
			const opening = rows.find((row) => row.row_type === 'opening' && row.account_id === account.accountId)
			const closing = rows.find((row) => row.row_type === 'closing' && row.account_id === account.accountId)
			const before = live.opening.accounts.find(({ accountId }) => accountId === account.accountId)
			// The general ledger keeps each account from the first entry. The trial balance holds a Revenue or Expense account for one fiscal year.
			if (isProfit(account)) assert.equal(minor(closing.balance) - minor(opening.balance), signedOf(account), account.accountId)
			else {
				assert.equal(minor(opening.balance), signedOf(before), account.accountId)
				assert.equal(minor(closing.balance), signedOf(account), account.accountId)
			}
			const lines = rows.filter((row) => row.row_type === 'line' && row.account_id === account.accountId)
			assert.equal(lines.at(-1)?.balance ?? opening.balance, closing.balance)
		}
	})

	await t.test('A download needs a token or a session and gives the same file', async () => {
		const path = '/exports/csv/journal?from=2025-01-01&to=' + yearEnd
		assert.equal((await fetch(url + path)).status, 401)
		assert.equal((await fetch(url + path, { headers: { Authorization: 'Bearer wrong' } })).status, 401)
		const download = await fetch(url + path, { headers: { Authorization: 'Bearer ' + viewer.token } })
		assert.equal(download.status, 200)
		assert.match(download.headers.get('content-type'), /^text\/csv/)
		assert.equal(download.headers.get('content-disposition'), 'attachment; filename="journal-2025-01-01-to-2026-12-31.csv"')
		const { result } = await csv({ report: 'journal', from: '2025-01-01', to: yearEnd })
		assert.equal(await textOf(download), '\uFEFF' + result.csv)
		const invalid = await fetch(url + '/exports/csv/journal?from=2025-01-01', { headers: { Authorization: 'Bearer ' + viewer.token } })
		assert.equal(invalid.status, 400)
		assert.match((await invalid.json()).error, /needs from and to/)
		assert.equal((await fetch(url + '/exports/csv/ledger', { headers: { Authorization: 'Bearer ' + viewer.token } })).status, 400)
		assert.equal((await fetch(url + '/exports/csv/%E0', { headers: { Authorization: 'Bearer ' + viewer.token } })).status, 400)
		// The browser downloads with the session of a person, with the role of their grant.
		assert.equal((await fetch(url + '/ledger/api/exports/csv/trial-balance?asOf=' + yearEnd)).status, 401)
		const { cookie } = await personSession(url, owner.call, { name: 'Vera Viewer' })
		const browser = await fetch(url + '/ledger/api/exports/csv/trial-balance?asOf=' + yearEnd, { headers: { Cookie: cookie } })
		assert.equal(browser.status, 200)
		checkTrialBalance(parseCsv(await textOf(browser)), live.trial)
		assert.equal((await fetch(url + '/ledger/exports', { headers: { Cookie: cookie } })).status, 200)
	})

	/** Downloads the package of a fiscal year with a bearer token and reads each file. */
	async function yearEnd2026(headers) {
		const response = await fetch(url + '/exports/year-end?fiscalYear=2026&threshold=60000', { headers })
		assert.equal(response.status, 200, await response.clone().text())
		assert.equal(response.headers.get('content-type'), 'application/zip')
		assert.equal(response.headers.get('content-disposition'), 'attachment; filename="export-books-year-end-2026.zip"')
		const bytes = new Uint8Array(await response.arrayBuffer())
		await systemUnzipCheck(bytes)
		return { bytes, files: unzip(bytes) }
	}

	await t.test('The year-end package holds the reports of the year end, and its checks pass', async () => {
		const { files } = await yearEnd2026({ Authorization: 'Bearer ' + accountant.token })
		const names = [
			'trial-balance.csv', 'profit-and-loss.csv', 'balance-sheet.csv', 'general-ledger.csv', 'receivables-aging.csv',
			'payables-aging.csv', 'contacts-paid.csv', 'close-status.json', 'journal.beancount', 'README.txt', 'manifest.json',
		]
		assert.deepEqual([...files.keys()], names.map((name) => 'year-end-2026/' + name))
		const file = (name) => files.get('year-end-2026/' + name)
		checkTrialBalance(parseCsv(file('trial-balance.csv')), live.trial)
		checkProfitAndLoss(parseCsv(file('profit-and-loss.csv')), live.profit)
		checkBalanceSheet(parseCsv(file('balance-sheet.csv')), live.sheet)
		checkAging(parseCsv(file('receivables-aging.csv')), live.receivables, 'invoice')
		checkAging(parseCsv(file('payables-aging.csv')), live.payables, 'bill')
		const ledger = parseCsv(file('general-ledger.csv'))
		const ledgerBalance = (type) => (id) => minor(ledger.find((row) => row.row_type === type && row.account_id === id).balance)
		checkLedgerBalances(ledgerBalance('closing'), ledgerBalance('opening'), live.trial)

		const manifest = JSON.parse(file('manifest.json'))
		assert.deepEqual(manifest.checks.filter(({ passed }) => !passed), [])
		assert.deepEqual(manifest.fiscalYear, { year: 2026, from: '2026-01-01', to: yearEnd, ended: false, closed: false, closedThrough: '2025-12-31' })
		assert.deepEqual(manifest.totals.profitAndLoss, { revenue: live.profit.revenue, expenses: live.profit.expenses, netProfit: live.profit.netProfit })
		assert.deepEqual(manifest.files.map(({ name }) => name), names.slice(0, -1))
		for (const { name, bytes } of manifest.files) assert.equal(Buffer.byteLength(file(name)), bytes, name)
		assert.equal(manifest.files.find(({ name }) => name === 'general-ledger.csv').rows, ledger.length)
		assert.deepEqual(manifest.generatedBy, { name: 'Tax Accountant', role: 'accountant' })
		// The tool gives the same manifest without the download.
		const { manifest: counted, download } = await accountant.call('export_year_end_package', { fiscalYear: 2026, threshold: '60000' })
		assert.deepEqual({ ...counted, generatedAt: null }, { ...manifest, generatedAt: null })
		assert.equal(download.url, url + '/exports/year-end?fiscalYear=2026&threshold=60000&basis=accrual')
		assert.equal(manifest.basis, 'accrual')
		assert.match(file('README.txt'), /The year has not ended/)
		const close = JSON.parse(file('close-status.json'))
		assert.equal(close.yearClosed, false)
		assert.ok(close.review.checks.some(({ check }) => check === 'journal_balances'))
	})

	await t.test('The P&L and the Balance Sheet export on the cash basis, and the package adds them', async () => {
		const cashProfit = await viewer.call('get_profit_and_loss', { from: '2026-01-01', to: yearEnd, basis: 'cash' })
		const cashSheet = await viewer.call('get_balance_sheet', { asOf: yearEnd, basis: 'cash' })
		// The Invoice is in part paid, so the cash basis differs from the accrual basis.
		assert.notEqual(cashProfit.netProfit, live.profit.netProfit)
		const profit = await csv({ report: 'profit-and-loss', from: '2026-01-01', to: yearEnd, basis: 'cash' })
		checkProfitAndLoss(profit.rows, cashProfit)
		assert.deepEqual([profit.result.fileName, profit.result.summary.basis], ['cash-basis-profit-and-loss-2026-01-01-to-2026-12-31.csv', 'cash'])
		checkBalanceSheet((await csv({ report: 'balance-sheet', asOf: yearEnd, basis: 'cash' })).rows, cashSheet)
		await viewer.refused('export_csv', { report: 'journal', from: '2026-01-01', to: yearEnd, basis: 'cash' }, /journal export has no basis/)

		// On the cash basis the package adds the cash-basis P&L and Balance Sheet. Its other files stay accrual, so they tie to the Journal.
		const response = await fetch(url + '/exports/year-end?fiscalYear=2026&threshold=60000&basis=cash', {
			headers: { Authorization: 'Bearer ' + viewer.token },
		})
		assert.equal(response.status, 200, await response.clone().text())
		const files = unzip(new Uint8Array(await response.arrayBuffer()))
		const file = (name) => files.get('year-end-2026/' + name)
		assert.deepEqual([...files.keys()].slice(0, 5).map((name) => name.slice('year-end-2026/'.length)), [
			'trial-balance.csv', 'profit-and-loss.csv', 'balance-sheet.csv', 'cash-basis-profit-and-loss.csv', 'cash-basis-balance-sheet.csv',
		])
		checkProfitAndLoss(parseCsv(file('profit-and-loss.csv')), live.profit)
		checkProfitAndLoss(parseCsv(file('cash-basis-profit-and-loss.csv')), cashProfit)
		checkBalanceSheet(parseCsv(file('cash-basis-balance-sheet.csv')), cashSheet)
		const manifest = JSON.parse(file('manifest.json'))
		assert.equal(manifest.basis, 'cash')
		assert.deepEqual(manifest.checks.filter(({ passed }) => !passed), [])
		assert.ok(['cash_basis_balance_sheet_balances', 'cash_basis_profit_and_loss_matches_balance_sheet']
			.every((name) => manifest.checks.some(({ check }) => check === name)))
		assert.equal(manifest.totals.cashBasis.profitAndLoss.netProfit, cashProfit.netProfit)
		assert.match(file('README.txt'), /The owner files on the cash basis/)

		// Left out, the basis of the package is the reportBasis of the Books, and its download keeps that basis.
		await owner.call('configure_books', { reportBasis: 'cash' })
		const { manifest: counted, download } = await viewer.call('export_year_end_package', { fiscalYear: 2026, threshold: '60000' })
		assert.deepEqual([counted.basis, new URL(download.url).searchParams.get('basis')], ['cash', 'cash'])
		await owner.call('configure_books', { reportBasis: null })
	})

	await t.test('Contacts paid at or above the threshold show their tax IDs only to an owner or an accountant', async () => {
		const { files } = await yearEnd2026({ Authorization: 'Bearer ' + accountant.token })
		const paid = parseCsv(files.get('year-end-2026/contacts-paid.csv'))
		// The Bill payments and the direct payment count. The approval of the equipment Bill, the card payment,
		// the small supplier below the threshold, and the customer do not.
		assert.deepEqual(paid.map(({ contact_id, name, taxpayer_name, paid_out, money_back, net_paid, tax_id, tax_id_status }) =>
			[contact_id, name, taxpayer_name, paid_out, money_back, net_paid, tax_id, tax_id_status]), [
			[contractor.id, 'Ada Contractor', 'Ada Lovelace', '4400.00', '50.00', '4350.00', '123-45-6789', 'present'],
		])
		assert.equal(paid[0].address_line1, '5 Elm Street')
		// At the threshold counts: the small supplier was paid 300.00.
		const lowerPackage = await fetch(url + '/exports/year-end?fiscalYear=2026&threshold=30000', { headers: { Authorization: 'Bearer ' + viewer.token } })
		const lower = parseCsv(unzip(new Uint8Array(await lowerPackage.arrayBuffer())).get('year-end-2026/contacts-paid.csv'))
		assert.deepEqual(lower.map(({ name }) => name), ['Ada Contractor', 'Small Supplier'])
		assert.equal('tax_id' in lower[0], false)

		// A viewer, a bookkeeper, and a viewer in the browser get no tax ID, not even its last four characters.
		const { cookie } = await personSession(url, owner.call, { name: 'Tax viewer' })
		for (const [who, headers] of [
			['viewer', { Authorization: 'Bearer ' + viewer.token }],
			['bookkeeper', { Authorization: 'Bearer ' + bookkeeper.token }],
			['browser viewer', { Cookie: cookie }],
		]) {
			const response = who === 'browser viewer'
				? await fetch(url + '/ledger/api/exports/year-end?fiscalYear=2026&threshold=60000', { headers })
				: await fetch(url + '/exports/year-end?fiscalYear=2026&threshold=60000', { headers })
			assert.equal(response.status, 200, who)
			const files = unzip(new Uint8Array(await response.arrayBuffer()))
			const text = [...files.values()].join('\n')
			for (const secret of ['123-45-6789', '123456789', '••••']) assert.equal(text.includes(secret), false, who + ' sees ' + secret)
			const rows = parseCsv(files.get('year-end-2026/contacts-paid.csv'))
			assert.equal(rows.length, 1)
			assert.equal('tax_id' in rows[0], false)
			assert.equal(JSON.parse(files.get('year-end-2026/manifest.json')).contactsPaid.taxIds, 'omitted')
		}
		await viewer.refused('export_year_end_package', { fiscalYear: 2026, threshold: '-1' }, /minor units/)
	})

	await t.test('The Beancount Journal of the package checks against its reports', async (step) => {
		const { files } = await yearEnd2026({ Authorization: 'Bearer ' + viewer.token })
		const journal = files.get('year-end-2026/journal.beancount')
		assert.match(journal, /2026-01-01 \* "Opening balances"/)
		assert.match(journal, /2027-01-01 balance Equity:Earnings-Before-2026-01-01 +-8800\.00 ~ 0 USD/)
		assert.match(journal, /\* "Ada Contractor" "=HYPERLINK/)
		const command = beanCheckCommand()
		if (!command) {
			assert.notEqual(process.env.REQUIRE_BEANCOUNT, '1', 'Install Beancount or uv to run the cross-check.')
			step.skip('Install Beancount or uv to run this check.')
			return
		}
		assert.equal(beanCheck(command, journal), '')
		const wrong = journal.replace(/(balance Assets:Checking\s+)(\d+)/, (_, head, digits) => head + (BigInt(digits) + 1n))
		assert.notEqual(wrong, journal)
		assert.match(beanCheck(command, wrong), /Balance failed for 'Assets:Checking'/)
		// The package of the closed year checks the same way.
		const closed = unzip(new Uint8Array(await (await fetch(url + '/exports/year-end?fiscalYear=2025&threshold=60000', {
			headers: { Authorization: 'Bearer ' + viewer.token },
		})).arrayBuffer()))
		const manifest = JSON.parse(closed.get('year-end-2025/manifest.json'))
		assert.deepEqual([manifest.fiscalYear.closed, manifest.checks.every(({ passed }) => passed)], [true, true])
		assert.match(closed.get('year-end-2025/README.txt'), /closed through 2025-12-31/)
		assert.equal(beanCheck(command, closed.get('year-end-2025/journal.beancount')), '')
	})
})

// A ledger of 50,000 lines, written straight to the local D1 database through the same posting
// triggers as the Worker. The exports stream it in pages and still agree with the reports.
test('A ledger of 50,000 lines exports in one request', { timeout: 600_000 }, async (t) => {
	const { url, storage } = await startWorker(t)
	const owner = await connect(t, url, agentToken)
	await owner.call('configure_books', books)
	const database = new DatabaseSync(await databaseFile(storage), { timeout: 10_000 })
	t.after(() => database.close())
	// EXPORT_TEST_ENTRIES=62500 times the limit of one export, 250,000 lines.
	const entries = Number(process.env.EXPORT_TEST_ENTRIES ?? 12_500)
	const insertEntry = database.prepare(`
		INSERT INTO journal_entries (id, posting_date, memo, idempotency_key, request_hash, recorded_at, contact_id, posted_by)
		VALUES (?, ?, ?, ?, 'bulk', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, 'root')
	`)
	const insertLine = database.prepare('INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount) VALUES (?, ?, ?, ?, ?)')
	const insertCoding = database.prepare(`INSERT INTO journal_line_coding (line_id, dimension_id, value) VALUES (?, 'project', ?)`)
	const postEntry = database.prepare('UPDATE journal_entries SET posted = 1, sequence = ? WHERE id = ?')
	database.exec('BEGIN')
	for (let index = 0; index < entries; index++) {
		const id = 'bulk-' + index
		const day = new Date(Date.UTC(2026, 0, 1 + (index % 330))).toISOString().slice(0, 10)
		const amount = 1000 + (index % 977) * 13
		insertEntry.run(id, day, `Bulk entry ${index}, "quoted"`, id)
		const lines = [['cash', amount], ['sales', -amount], ['supplies', amount - 300], ['cash', 300 - amount]]
		lines.forEach(([account, value], line) => {
			insertLine.run(id + '-' + line, id, line + 1, account, value)
			if (account === 'supplies') insertCoding.run(id + '-' + line, index % 2 ? 'Kitchen' : 'Office')
		})
		postEntry.run(index + 1, id)
	}
	database.exec('COMMIT')
	const reader = await connect(t, url, agentToken)
	const trial = await reader.call('get_trial_balance', { asOf: '2026-12-31' })
	assert.equal(BigInt(trial.totalDebit) > 0n, true)

	const started = performance.now()
	const journal = await fetch(url + '/exports/csv/journal?from=2026-01-01&to=2026-12-31', { headers: { Authorization: 'Bearer ' + agentToken } })
	assert.equal(journal.status, 200)
	const rows = parseCsv(await textOf(journal))
	const journalSeconds = (performance.now() - started) / 1000
	assert.equal(rows.length, entries * 4)
	const balances = journalBalances(rows)
	checkLedgerBalances((id) => balances.get(id) ?? 0n, () => 0n, trial)

	const packageStarted = performance.now()
	const response = await fetch(url + '/exports/year-end?fiscalYear=2026&threshold=100', { headers: { Authorization: 'Bearer ' + agentToken } })
	assert.equal(response.status, 200)
	const bytes = new Uint8Array(await response.arrayBuffer())
	const packageSeconds = (performance.now() - packageStarted) / 1000
	const files = unzip(bytes)
	const manifest = JSON.parse(files.get('year-end-2026/manifest.json'))
	assert.deepEqual(manifest.checks.filter(({ passed }) => !passed), [])
	assert.deepEqual([manifest.totals.journal.entries, manifest.totals.generalLedger.lines], [entries, entries * 4])
	checkTrialBalance(parseCsv(files.get('year-end-2026/trial-balance.csv')), trial)
	const uncompressed = manifest.files.reduce((sum, { bytes }) => sum + bytes, 0)
	t.diagnostic(`Journal CSV of ${entries * 4} lines: ${journalSeconds.toFixed(1)} s. Year-end package: ${packageSeconds.toFixed(1)} s, ${(bytes.length / 1e6).toFixed(1)} MB zip of ${(uncompressed / 1e6).toFixed(1)} MB.`)

	const command = beanCheckCommand()
	if (command) assert.equal(beanCheck(command, files.get('year-end-2026/journal.beancount')), '')
	else assert.notEqual(process.env.REQUIRE_BEANCOUNT, '1', 'Install Beancount or uv to run the cross-check.')
})

test('contacts-paid.csv excludes non-cash assets and reversals and warns on non-calendar fiscal years', async (t) => {
	const { url } = await startWorker(t)
	const owner = await connect(t, url, agentToken)
	await owner.call('configure_books', {
		name: 'Fiscal Tax Books',
		currency: 'USD',
		currencyScale: 2,
		timeZone: 'America/New_York',
		fiscalYearStartMonth: 7,
		receivableAccountId: 'ar',
		payableAccountId: 'ap',
		taxPayableAccountId: 'tax',
		customerCreditAccountId: 'credits',
		accounts: [
			{ id: 'cash', name: 'Checking', classification: 'asset', normalBalance: 'debit', section: 'cash' },
			{ id: 'ar', name: 'AR', classification: 'asset', normalBalance: 'debit', section: 'current' },
			{ id: 'prepaid', name: 'Prepaid Insurance', classification: 'asset', normalBalance: 'debit', section: 'current' },
			{ id: 'ap', name: 'AP', classification: 'liability', normalBalance: 'credit', section: 'current' },
			{ id: 'tax', name: 'Tax Payable', classification: 'liability', normalBalance: 'credit', section: 'current' },
			{ id: 'credits', name: 'Customer Credits', classification: 'liability', normalBalance: 'credit', section: 'current' },
			{ id: 'rev', name: 'Revenue', classification: 'revenue', normalBalance: 'credit', section: 'operating' },
			{ id: 'exp', name: 'Contractor Expense', classification: 'expense', normalBalance: 'debit', section: 'operating' },
		],
	})
	const vendorPaid = await owner.call('save_contact', { name: 'Paid Contractor', tax: { registrationNumber: '11-1111111' } })
	const vendorReversed = await owner.call('save_contact', { name: 'Reversed Vendor', tax: { registrationNumber: '22-2222222' } })
	const vendorPrepaid = await owner.call('save_contact', { name: 'Prepaid Insurer', tax: { registrationNumber: '33-3333333' } })
	const customerReversed = await owner.call('save_contact', { name: 'Reversed Customer' })

	// Genuine contractor payment (1000.00) + genuine refund (100.00) -> included with paid_out=1000.00, money_back=100.00.
	await owner.call('post_journal_entry', {
		postingDate: '2025-08-01', idempotencyKey: 'vp-1', contactId: vendorPaid.id, memo: 'Pay contractor',
		lines: [{ accountId: 'exp', amount: '100000' }, { accountId: 'cash', amount: '-100000' }],
	})
	await owner.call('post_journal_entry', {
		postingDate: '2025-08-10', idempotencyKey: 'vp-refund', contactId: vendorPaid.id, memo: 'Refund',
		lines: [{ accountId: 'cash', amount: '10000' }, { accountId: 'exp', amount: '-10000' }],
	})
	// Reversed vendor payment (800.00) -> excluded completely.
	const revPay = await owner.call('post_journal_entry', {
		postingDate: '2025-08-15', idempotencyKey: 'vr-1', contactId: vendorReversed.id, memo: 'Mistaken pay',
		lines: [{ accountId: 'exp', amount: '80000' }, { accountId: 'cash', amount: '-80000' }],
	})
	await owner.call('reverse_journal_entry', { entryId: revPay.id, postingDate: '2025-08-16', idempotencyKey: 'vr-rev' })
	// Non-cash prepaid amortization (700.00) -> excluded because prepaid is not section='cash'.
	await owner.call('post_journal_entry', {
		postingDate: '2025-09-01', idempotencyKey: 'pre-1', contactId: vendorPrepaid.id, memo: 'Amortize prepaid',
		lines: [{ accountId: 'exp', amount: '70000' }, { accountId: 'prepaid', amount: '-70000' }],
	})
	// Reversed customer cash receipt (900.00) -> reversal credits cash but must NOT count as paid_out.
	const custRec = await owner.call('post_journal_entry', {
		postingDate: '2025-10-01', idempotencyKey: 'cr-1', contactId: customerReversed.id, memo: 'Cash sale',
		lines: [{ accountId: 'cash', amount: '90000' }, { accountId: 'rev', amount: '-90000' }],
	})
	await owner.call('reverse_journal_entry', { entryId: custRec.id, postingDate: '2025-10-02', idempotencyKey: 'cr-rev' })

	const pkg = await owner.call('export_year_end_package', { fiscalYear: 2026, threshold: '60000' })
	assert.equal(pkg.manifest.contactsPaid.calendarYear, false)
	assert.match(pkg.manifest.contactsPaid.warning, /IRC §6041/)
	assert.equal(pkg.manifest.contactsPaid.contacts, 1)

	const resp = await fetch(pkg.download.url, { headers: { Authorization: 'Bearer ' + agentToken } })
	assert.equal(resp.status, 200)
	const files = unzip(new Uint8Array(await resp.arrayBuffer()))
	const paidRows = parseCsv(files.get('year-end-2026/contacts-paid.csv'))
	assert.equal(paidRows.length, 1)
	assert.equal(paidRows[0].name, 'Paid Contractor')
	assert.equal(paidRows[0].paid_out, '1000.00')
	assert.equal(paidRows[0].money_back, '100.00')
	assert.equal(paidRows[0].net_paid, '900.00')
	assert.match(files.get('year-end-2026/README.txt'), /1099 CALENDAR-YEAR WARNING/)
})
