import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { agentToken, connect, databaseFile, startWorker } from './worker.mjs'
import { statementRowsBetween } from '../scripts/statement-file.mjs'
import { compileStatementMatchSql, matchStatementRow, payeeKey, statementMatchSchema } from '../src/statement-match.ts'

// The accounting rules of the decisions in docs/decisions: the allowance for
// credit losses, contract liabilities, the statements, and the guards of the
// Journal. Each test runs the Worker on a fresh local D1 database.

const account = (id, name, classification, normalBalance, more = {}) => ({ id, name, classification, normalBalance, ...more })
const line = (accountId, amount, more = {}) => ({ accountId, amount, ...more })

const chart = [
	account('cash', 'Checking', 'asset', 'debit'),
	account('receivables', 'Accounts Receivable', 'asset', 'debit'),
	account('allowance', 'Allowance for Credit Losses', 'asset', 'credit'),
	account('equipment', 'Equipment', 'asset', 'debit'),
	account('payables', 'Accounts Payable', 'liability', 'credit'),
	account('sales-tax', 'Sales Tax Payable', 'liability', 'credit'),
	account('customer-credits', 'Customer Credits', 'liability', 'credit'),
	account('deferred-revenue', 'Deferred Revenue', 'liability', 'credit'),
	account('loan', 'Bank Loan', 'liability', 'credit'),
	account('capital', 'Owner Capital', 'equity', 'credit'),
	account('sales', 'Sales', 'revenue', 'credit'),
	account('interest-income', 'Interest Income', 'revenue', 'credit'),
	account('materials', 'Materials', 'expense', 'debit'),
	account('rent', 'Rent', 'expense', 'debit'),
	account('credit-losses', 'Credit Loss Expense', 'expense', 'debit'),
	account('interest', 'Interest Expense', 'expense', 'debit'),
]

/** A Worker with Books, and the calls of the owner token. */
async function books(t, settings = {}) {
	const { url, storage } = await startWorker(t)
	const owner = await connect(t, url, agentToken)
	await owner.call('configure_books', {
		name: 'Review Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
		receivableAccountId: 'receivables', taxPayableAccountId: 'sales-tax', payableAccountId: 'payables',
		customerCreditAccountId: 'customer-credits', accounts: chart, ...settings,
	})
	let keys = 0
	const key = () => 'review-' + ++keys
	const post = (postingDate, lines, more = {}) => owner.call('post_journal_entry', { postingDate, idempotencyKey: key(), lines, ...more })
	const contact = async (name) => (await owner.call('save_contact', { name })).id
	const invoice = async (contactId, number, issueDate, lines) => {
		const draft = await owner.call('save_invoice', { contactId, number, issueDate, lines })
		return owner.call('issue_invoice', { invoiceId: draft.id })
	}
	return { url, storage, owner, key, post, contact, invoice }
}

test('A write-off takes the allowance for credit losses or an Expense account', async (t) => {
	const { owner, key, post, contact, invoice } = await books(t)
	const customer = await contact('Elm')
	const work = { description: 'Work', revenueAccountId: 'sales', unitPrice: '10000' }
	const first = await invoice(customer, 'INV-1', '2026-03-02', [work])
	const second = await invoice(customer, 'INV-2', '2026-03-03', [work])
	// The estimate of the credit losses is a manual entry in the period of the revenue.
	await post('2026-03-31', [line('credit-losses', '4000'), line('allowance', '-4000')], { memo: 'Allowance for credit losses' })
	const march = await owner.call('get_profit_and_loss', { from: '2026-03-01', to: '2026-03-31' })
	assert.equal(march.expenses, '4000')

	const writeOff = { invoiceId: first.id, postingDate: '2026-06-15', reason: 'Customer closed' }
	await owner.refused('write_off_invoice', { ...writeOff, idempotencyKey: key() }, /expenseAccountId|allowanceAccountId/)
	await owner.refused('write_off_invoice', { ...writeOff, idempotencyKey: key(), expenseAccountId: 'credit-losses', allowanceAccountId: 'allowance' }, /not both/)
	await owner.refused('write_off_invoice', { ...writeOff, idempotencyKey: key(), allowanceAccountId: 'credit-losses' }, /Asset account/)
	await owner.refused('write_off_invoice', { ...writeOff, idempotencyKey: key(), allowanceAccountId: 'receivables' }, /not the receivable account/)
	await owner.refused('write_off_invoice', { ...writeOff, idempotencyKey: key(), expenseAccountId: 'allowance' }, /Expense account/)

	// The allowance method: the write-off lowers the allowance and the receivable, and the P&L of June has no loss.
	const written = await owner.call('write_off_invoice', { ...writeOff, idempotencyKey: key(), amount: '3000', allowanceAccountId: 'allowance' })
	const entry = await owner.call('get_journal_entry', { entryId: written.journalEntryId })
	assert.deepEqual(entry.lines.map(({ accountId, amount }) => [accountId, amount]), [['allowance', '3000'], ['receivables', '-3000']])
	assert.equal(written.invoice.balanceDue, '7000')
	const june = await owner.call('get_profit_and_loss', { from: '2026-06-01', to: '2026-06-30' })
	assert.equal(june.expenses, '0')
	const sheet = await owner.call('get_balance_sheet', { asOf: '2026-06-30' })
	const balance = (id) => sheet.accounts.find(({ accountId }) => accountId === id).signedAmount
	// Receivables of 170.00 less the allowance of 10.00.
	assert.deepEqual([balance('receivables'), balance('allowance'), sheet.assets], ['17000', '-1000', '16000'])

	// The direct method: an Expense account takes the loss on the posting date.
	await owner.call('write_off_invoice', { invoiceId: second.id, postingDate: '2026-07-10', reason: 'Dispute', idempotencyKey: key(), amount: '2000', expenseAccountId: 'credit-losses' })
	const july = await owner.call('get_profit_and_loss', { from: '2026-07-01', to: '2026-07-31' })
	assert.equal(july.expenses, '2000')

	// On the cash basis a write-off counts for nothing with either method.
	const cash = await owner.call('get_profit_and_loss', { from: '2026-06-01', to: '2026-07-31', basis: 'cash' })
	assert.deepEqual([cash.revenue, cash.expenses], ['0', '0'])
})

test('An Invoice Line credits a contract liability until the revenue is earned', async (t) => {
	const { owner, key, post, contact, invoice } = await books(t)
	const customer = await contact('Gale')
	const draft = { contactId: customer, number: 'INV-10', issueDate: '2026-01-05' }
	const lineOn = (revenueAccountId) => [{ description: 'Support for 12 months', revenueAccountId, unitPrice: '120000' }]
	// A control account of the Books, an Asset account, and an Equity account are not line accounts.
	for (const id of ['payables', 'sales-tax', 'customer-credits', 'cash', 'capital']) {
		await owner.refused('save_invoice', { ...draft, lines: lineOn(id) }, /Revenue account, or a Liability account/)
	}
	// Billed in advance: the issue posts a receivable and a contract liability, and no revenue.
	const issued = await invoice(customer, 'INV-10', '2026-01-05', [
		{ description: 'Support for 12 months', revenueAccountId: 'deferred-revenue', unitPrice: '120000', taxAmount: '6000' },
		{ description: 'Setup, done', revenueAccountId: 'sales', unitPrice: '30000' },
	])
	const entry = await owner.call('get_journal_entry', { entryId: issued.journalEntryId })
	assert.deepEqual(entry.lines.map(({ accountId, amount }) => [accountId, amount]),
		[['receivables', '156000'], ['deferred-revenue', '-120000'], ['sales', '-30000'], ['sales-tax', '-6000']])
	const january = { from: '2026-01-01', to: '2026-01-31' }
	assert.equal((await owner.call('get_profit_and_loss', january)).revenue, '30000')
	// One month of the support is earned: a Journal Entry moves it from the liability to Revenue.
	await post('2026-01-31', [line('deferred-revenue', '10000'), line('sales', '-10000')], { memo: 'Support earned in January', contactId: customer })
	assert.equal((await owner.call('get_profit_and_loss', january)).revenue, '40000')
	const sheet = await owner.call('get_balance_sheet', { asOf: '2026-01-31' })
	assert.equal(sheet.accounts.find(({ accountId }) => accountId === 'deferred-revenue').amount, '110000')
	assert.equal(sheet.liabilities, '116000')

	// A credit of the part that is not earned yet lowers the liability, not Revenue.
	await owner.refused('credit_invoice', { invoiceId: issued.id, postingDate: '2026-02-01', idempotencyKey: key(), amount: '1000', revenueAccountId: 'interest-income', reason: 'x' },
		/account of an Invoice Line/)
	const credit = await owner.call('credit_invoice', {
		invoiceId: issued.id, postingDate: '2026-02-01', idempotencyKey: key(), amount: '20000', taxAmount: '1000',
		revenueAccountId: 'deferred-revenue', reason: 'Two months cancelled',
	})
	assert.equal(credit.invoice.balanceDue, '135000')
	assert.equal((await owner.call('get_profit_and_loss', { from: '2026-02-01', to: '2026-02-28' })).revenue, '0')

	// On the cash basis the payment counts each line in its own account: the liability stays a liability.
	await owner.call('record_invoice_payment', { invoiceId: issued.id, postingDate: '2026-02-10', idempotencyKey: key(), amount: '135000', accountId: 'cash' })
	const cashSheet = await owner.call('get_balance_sheet', { asOf: '2026-02-28', basis: 'cash' })
	assert.equal(cashSheet.assets, BigInt(cashSheet.liabilities) + BigInt(cashSheet.equity) + '')
	assert.equal(cashSheet.accounts.find(({ accountId }) => accountId === 'receivables').amount, '0')
})

test('The sections of the accounts give the classified Balance Sheet, the multi-step P&L, and the statement of cash flows', async (t) => {
	const { url, owner, post } = await books(t)
	// Without a cash account the statement of cash flows has nothing to explain.
	await owner.refused('get_cash_flow', { from: '2026-01-01', to: '2026-12-31' }, /no cash account/)
	// A section fits the class of its account, and a cash account has no activity.
	const cash = chart.find(({ id }) => id === 'cash')
	await owner.refused('configure_books', { accounts: [{ ...cash, section: 'operating' }] }, /does not fit the class/)
	await owner.refused('configure_books', { accounts: [{ ...cash, section: 'cash', cashFlow: 'investing' }] }, /does not fit the class/)
	const sections = {
		cash: { section: 'cash' }, equipment: { section: 'noncurrent' }, loan: { section: 'noncurrent' },
		materials: { section: 'cost_of_sales' }, 'interest-income': { section: 'other' }, interest: { section: 'other' },
		// The allowance is a current asset by default. Deferred revenue is a current liability by default.
	}
	const config = await owner.call('configure_books', { accounts: chart.map((item) => ({ ...item, ...sections[item.id] })) })
	assert.equal(config.accounts.find(({ id }) => id === 'cash').section, 'cash')
	assert.equal('section' in config.accounts.find(({ id }) => id === 'rent'), false)
	// A save that leaves the section out keeps it, and the change log has the change.
	await owner.call('configure_books', { accounts: [{ ...cash, name: 'Checking account' }] })
	assert.equal((await owner.call('get_books_config')).accounts.find(({ id }) => id === 'cash').section, 'cash')
	const { changes } = await owner.call('list_changes', { entityType: 'books' })
	assert.equal(changes.at(-2).after.accounts.cash.section, 'cash')

	// The year before: capital, and a profit of 50.00 that is retained earnings in 2026.
	await post('2025-12-01', [line('cash', '100000'), line('capital', '-100000')])
	await post('2025-12-15', [line('cash', '5000'), line('sales', '-5000')])
	// 2026: sales on credit, materials on credit, rent, a loan, equipment, interest, and a collection.
	await post('2026-02-01', [line('receivables', '80000'), line('sales', '-80000')])
	await post('2026-02-05', [line('materials', '30000'), line('payables', '-30000')])
	await post('2026-02-10', [line('rent', '12000'), line('cash', '-12000')])
	await post('2026-03-01', [line('cash', '200000'), line('loan', '-200000')])
	await post('2026-03-05', [line('equipment', '150000'), line('cash', '-150000')])
	await post('2026-03-31', [line('interest', '1000'), line('cash', '-1000')])
	await post('2026-04-01', [line('cash', '300'), line('interest-income', '-300')])
	await post('2026-04-15', [line('cash', '50000'), line('receivables', '-50000')])
	await post('2026-05-01', [line('loan', '20000'), line('cash', '-20000')])

	const year = { from: '2026-01-01', to: '2026-12-31' }
	const profit = await owner.call('get_profit_and_loss', year)
	assert.deepEqual({
		operatingRevenue: profit.operatingRevenue, costOfSales: profit.costOfSales, grossProfit: profit.grossProfit,
		operatingExpenses: profit.operatingExpenses, operatingIncome: profit.operatingIncome,
		otherIncome: profit.otherIncome, otherExpenses: profit.otherExpenses, netProfit: profit.netProfit,
	}, {
		operatingRevenue: '80000', costOfSales: '30000', grossProfit: '50000', operatingExpenses: '12000',
		operatingIncome: '38000', otherIncome: '300', otherExpenses: '1000', netProfit: '37300',
	})
	assert.deepEqual([profit.revenue, profit.expenses], ['80300', '43000'])
	assert.equal(profit.accounts.find(({ accountId }) => accountId === 'materials').section, 'cost_of_sales')

	const sheet = await owner.call('get_balance_sheet', { asOf: '2026-12-31' })
	assert.deepEqual({
		cash: sheet.cash, currentAssets: sheet.currentAssets, noncurrentAssets: sheet.noncurrentAssets, assets: sheet.assets,
		currentLiabilities: sheet.currentLiabilities, noncurrentLiabilities: sheet.noncurrentLiabilities, liabilities: sheet.liabilities,
		equity: sheet.equity,
	}, {
		cash: '172300', currentAssets: '202300', noncurrentAssets: '150000', assets: '352300',
		currentLiabilities: '30000', noncurrentLiabilities: '180000', liabilities: '210000', equity: '142300',
	})

	const flow = await owner.call('get_cash_flow', year)
	const items = (list) => list.map(({ accountId, amount }) => [accountId, amount])
	assert.deepEqual([flow.method, flow.operating.netProfit, flow.operating.total], ['indirect', '37300', '37300'])
	// The receivables use 300.00 of cash and the payables provide 300.00.
	assert.deepEqual(items(flow.operating.adjustments).sort(), [['payables', '30000'], ['receivables', '-30000']])
	assert.deepEqual([items(flow.investing.items), flow.investing.total], [[['equipment', '-150000']], '-150000'])
	assert.deepEqual([items(flow.financing.items), flow.financing.total], [[['loan', '180000']], '180000'])
	assert.deepEqual([flow.cashAtStart, flow.netChange, flow.cashAtEnd], ['105000', '67300', '172300'])
	assert.equal(flow.cashAtEnd, sheet.cash)
	// The year before: the capital is financing, and the profit is operating.
	const before = await owner.call('get_cash_flow', { from: '2025-01-01', to: '2025-12-31' })
	assert.deepEqual([before.operating.total, before.financing.total, before.cashAtStart, before.cashAtEnd], ['5000', '100000', '0', '105000'])

	// cashFlow moves an account to another activity: depreciation is an operating adjustment, not an investing inflow.
	await owner.call('configure_books', { accounts: [
		account('depreciation', 'Depreciation', 'expense', 'debit'),
		account('accumulated-depreciation', 'Accumulated Depreciation', 'asset', 'credit', { section: 'noncurrent', cashFlow: 'operating' }),
	] })
	await post('2026-12-31', [line('depreciation', '15000'), line('accumulated-depreciation', '-15000')])
	const after = await owner.call('get_cash_flow', year)
	assert.deepEqual([after.operating.netProfit, after.operating.total, after.investing.total, after.cashAtEnd], ['22300', '37300', '-150000', '172300'])
	assert.ok(after.operating.adjustments.some(({ accountId, amount }) => accountId === 'accumulated-depreciation' && amount === '15000'))

	// The CSV files hold the same steps, and the year-end package has the statement and checks it.
	const csv = async (args) => (await owner.call('export_csv', args)).csv.split('\r\n').map((row) => row.split(','))
	const cell = (rows, type, section) => rows.find(([rowType, rowSection]) => rowType === type && rowSection === section).at(-1)
	const profitCsv = await csv({ report: 'profit-and-loss', ...year })
	assert.deepEqual([cell(profitCsv, 'subtotal', 'gross_profit'), cell(profitCsv, 'subtotal', 'operating_income'), cell(profitCsv, 'total', 'net_profit')],
		['500.00', '230.00', '223.00'])
	assert.deepEqual(profitCsv.find(([, , , id]) => id === 'materials').slice(0, 3), ['account', 'expense', 'cost_of_sales'])
	const sheetCsv = await csv({ report: 'balance-sheet', asOf: '2026-12-31' })
	assert.deepEqual([cell(sheetCsv, 'subtotal', 'current_assets'), cell(sheetCsv, 'subtotal', 'noncurrent_assets'), cell(sheetCsv, 'subtotal', 'noncurrent_liabilities')],
		['2023.00', '1350.00', '1800.00'])
	const flowCsv = await csv({ report: 'cash-flow', ...year })
	assert.deepEqual([cell(flowCsv, 'total', 'operating'), cell(flowCsv, 'total', 'investing'), cell(flowCsv, 'total', 'financing'), cell(flowCsv, 'cash', 'end')],
		['373.00', '-1500.00', '1800.00', '1723.00'])
	const { manifest } = await owner.call('export_year_end_package', { fiscalYear: 2026, threshold: '0' })
	assert.ok(manifest.files.some(({ name }) => name === 'cash-flow.csv'))
	assert.deepEqual(manifest.checks.filter(({ passed }) => !passed), [])
	assert.ok(manifest.checks.some(({ check }) => check === 'cash_flow_matches_balance_sheet'))
	assert.equal(manifest.totals.cashFlow.netChange, '67300')
	assert.equal((await fetch(url + '/exports/csv/cash-flow?from=2026-01-01&to=2026-12-31', { headers: { Authorization: 'Bearer ' + agentToken } })).status, 200)
})

test('A posting date with a mistyped year is refused', async (t) => {
	const { owner, key, post } = await books(t)
	const entry = (postingDate, more = {}) => ({ postingDate, idempotencyKey: key(), lines: [line('cash', '100'), line('capital', '-100')], ...more })
	await owner.refused('post_journal_entry', entry('2206-01-01'), /more than one year after today/)
	await owner.refused('post_journal_entry', entry('0001-01-01'), /before 1900/)
	await owner.refused('post_journal_entry', entry('2026-01-01', { eventDate: '2062-01-01' }), /more than one year after today/)
	// A date within a year from today posts, such as an entry of next month.
	const nextMonth = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)
	assert.equal((await post(nextMonth, [line('cash', '100'), line('capital', '-100')])).postingDate, nextMonth)
	assert.equal((await post('1999-12-31', [line('cash', '100'), line('capital', '-100')], { eventDate: '1999-12-30' })).eventDate, '1999-12-30')
	assert.equal((await owner.call('list_journal_entries', {})).entries.length, 2)
})

test('A credit, a write-off, and the use of a customer credit are dated on or after the issue of the Invoice', async (t) => {
	const { owner, key, contact, invoice } = await books(t)
	const customer = await contact('Hale')
	const work = { description: 'Work', revenueAccountId: 'sales', unitPrice: '10000' }
	const first = await invoice(customer, 'INV-20', '2026-03-01', [work])
	// An overpayment gives the customer a credit for the second Invoice.
	await owner.call('record_invoice_payment', { invoiceId: first.id, postingDate: '2026-03-05', idempotencyKey: key(), amount: '12000', accountId: 'cash' })
	const second = await invoice(customer, 'INV-21', '2026-06-10', [work])
	const early = { invoiceId: second.id, postingDate: '2026-06-09', reason: 'Too early' }
	await owner.refused('credit_invoice', { ...early, idempotencyKey: key(), amount: '1000' }, /issued on 2026-06-10/)
	await owner.refused('write_off_invoice', { ...early, idempotencyKey: key(), amount: '1000', expenseAccountId: 'credit-losses' }, /issued on 2026-06-10/)
	await owner.refused('apply_customer_credit', { invoiceId: second.id, postingDate: '2026-06-09', idempotencyKey: key(), amount: '1000' }, /issued on 2026-06-10/)
	// The receivables of a day before the issue hold no line of the Invoice.
	const aging = await owner.call('get_receivables_aging', { asOf: '2026-06-09' })
	assert.deepEqual([aging.receivableBalance, aging.unlinkedBalance], ['0', '0'])
	// On the issue date each one posts.
	const onTheDay = { invoiceId: second.id, postingDate: '2026-06-10' }
	await owner.call('credit_invoice', { ...onTheDay, idempotencyKey: key(), amount: '1000', reason: 'Discount' })
	await owner.call('apply_customer_credit', { ...onTheDay, idempotencyKey: key(), amount: '2000' })
	const written = await owner.call('write_off_invoice', { ...onTheDay, idempotencyKey: key(), amount: '500', expenseAccountId: 'credit-losses', reason: 'Small balance' })
	assert.equal(written.invoice.balanceDue, '6500')
	// A payment can come before its Invoice, as a deposit does.
	const paid = await owner.call('record_invoice_payment', { invoiceId: second.id, postingDate: '2026-06-01', idempotencyKey: key(), amount: '6500', accountId: 'cash' })
	assert.equal(paid.invoice.settlement, 'settled')
})

test('A reversal has no reversal', async (t) => {
	const { owner, key, post } = await books(t)
	const sale = await post('2026-06-01', [line('cash', '50000'), line('sales', '-50000')], { memo: 'Cash sale' })
	const reversal = await owner.call('reverse_journal_entry', { entryId: sale.id, postingDate: '2026-06-02', idempotencyKey: key() })
	await owner.refused('reverse_journal_entry', { entryId: reversal.id, postingDate: '2026-06-03', idempotencyKey: key() }, /a reversal has no reversal/)
	// The entry posts again as a new entry, which a statement row can link.
	const again = await post('2026-06-03', [line('cash', '50000'), line('sales', '-50000')], { memo: 'Cash sale' })
	assert.deepEqual([again.reversesEntryId, again.reversedByEntryId], [null, null])
	assert.equal((await owner.call('get_profit_and_loss', { from: '2026-06-01', to: '2026-06-30' })).revenue, '50000')
})

test('The database checks the balance due and the customer credit in the posting', async (t) => {
	const { owner, key, post, contact, invoice } = await books(t)
	const customer = await contact('Ivy')
	const work = { description: 'Work', revenueAccountId: 'sales', unitPrice: '10000' }
	const issued = await invoice(customer, 'INV-30', '2026-03-01', [work])
	const control = (id, amount) => line('receivables', amount, { source: { type: 'invoice', id } })
	// The entry that a second payment posts when two calls read the same balance due: the tool refuses it
	// before the posting, so the test posts it with the source of the tool.
	const payment = (id, amount, type = 'invoice_payment') => ({
		postingDate: '2026-03-10', idempotencyKey: key(), source: { type, id }, contactId: customer,
		lines: [line('cash', amount), control(id, '-' + amount)],
	})
	await owner.call('post_journal_entry', payment(issued.id, '6000'))
	await owner.refused('post_journal_entry', payment(issued.id, '6000'), /balance due of the document/)
	await owner.refused('post_journal_entry', payment(issued.id, '6000', 'bank_csv'), /balance due of the document/)
	assert.equal((await owner.call('get_invoice', { invoiceId: issued.id })).balanceDue, '4000')
	// A manual entry of an accountant has no such source and can pay beyond the total.
	const manual = await owner.call('post_journal_entry', { ...payment(issued.id, '6000'), source: undefined })
	assert.equal((await owner.call('get_invoice', { invoiceId: issued.id })).balanceDue, '-2000')
	await owner.call('reverse_journal_entry', { entryId: manual.id, postingDate: '2026-03-10', idempotencyKey: key() })

	// A payment of a void Invoice, and of a draft, is refused.
	const cancelled = await invoice(customer, 'INV-31', '2026-03-02', [work])
	await owner.call('void_invoice', { invoiceId: cancelled.id, postingDate: '2026-03-03' })
	await owner.refused('post_journal_entry', payment(cancelled.id, '1000'), /balance due of the document/)
	const draft = await owner.call('save_invoice', { contactId: customer, number: 'INV-32', issueDate: '2026-03-04', lines: [work] })
	await owner.refused('post_journal_entry', payment(draft.id, '1000'), /balance due of the document/)

	// The use of a customer credit leaves the credit at zero or more.
	const overpaid = await invoice(customer, 'INV-33', '2026-03-05', [work])
	await owner.call('record_invoice_payment', { invoiceId: overpaid.id, postingDate: '2026-03-06', idempotencyKey: key(), amount: '11500', accountId: 'cash' })
	const use = (amount) => ({
		postingDate: '2026-03-11', idempotencyKey: key(), source: { type: 'customer_credit_application', id: issued.id }, contactId: customer,
		lines: [line('customer-credits', amount, { source: { type: 'customer_credit', id: customer } }), control(issued.id, '-' + amount)],
	})
	await owner.refused('post_journal_entry', use('2000'), /credit of the customer/)
	await owner.call('post_journal_entry', use('1500'))
	const aging = await owner.call('get_receivables_aging', { asOf: '2026-03-31' })
	assert.deepEqual(aging.customerCredits, [])

	// A Bill: a payment beyond the balance due and a payment of a void Bill are refused.
	const supplier = await contact('Supply Co')
	const bill = async (number) => owner.call('approve_bill', { billId: (await owner.call('save_bill', {
		contactId: supplier, number, billDate: '2026-03-01', lines: [{ description: 'Paper', unitPrice: '8000', accountId: 'materials' }],
	})).id })
	const first = await bill('B-1')
	const billPayment = (id, amount) => ({
		postingDate: '2026-03-12', idempotencyKey: key(), source: { type: 'bill_payment', id }, contactId: supplier,
		lines: [line('payables', amount, { source: { type: 'bill', id } }), line('cash', '-' + amount)],
	})
	await owner.call('post_journal_entry', billPayment(first.id, '5000'))
	await owner.refused('post_journal_entry', billPayment(first.id, '5000'), /balance due of the document/)
	const second = await bill('B-2')
	await owner.call('void_bill', { billId: second.id, postingDate: '2026-03-13' })
	await owner.refused('post_journal_entry', billPayment(second.id, '1000'), /balance due of the document/)
	// The tools still work to the cent.
	const settled = await owner.call('record_bill_payment', { billId: first.id, postingDate: '2026-03-14', amount: '3000', accountId: 'cash', idempotencyKey: key() })
	assert.equal(settled.bill.settlement, 'settled')
	const rest = await owner.call('record_invoice_payment', { invoiceId: issued.id, postingDate: '2026-03-15', idempotencyKey: key(), amount: '2500', accountId: 'cash' })
	assert.equal(rest.invoice.settlement, 'settled')
	await post('2026-03-16', [line('cash', '100'), line('sales', '-100')])
})

test('The customer credit account changes only when no customer holds a credit in it', async (t) => {
	const { owner, key, contact, invoice } = await books(t)
	const customer = await contact('Jay')
	const work = { description: 'Work', revenueAccountId: 'sales', unitPrice: '10000' }
	const first = await invoice(customer, 'INV-40', '2026-03-01', [work])
	await owner.call('record_invoice_payment', { invoiceId: first.id, postingDate: '2026-03-05', idempotencyKey: key(), amount: '13000', accountId: 'cash' })
	await owner.refused('configure_books', { customerCreditAccountId: 'deferred-revenue' }, /Customers hold credits/)
	await owner.refused('configure_books', { customerCreditAccountId: null }, /Customers hold credits/)
	// Other settings still save, and the credit stays where the tools read it.
	await owner.call('configure_books', { name: 'Review Books 2' })
	const second = await invoice(customer, 'INV-41', '2026-03-10', [work])
	await owner.call('apply_customer_credit', { invoiceId: second.id, postingDate: '2026-03-11', idempotencyKey: key(), amount: '3000' })
	const config = await owner.call('configure_books', { customerCreditAccountId: 'deferred-revenue' })
	assert.equal(config.books.customerCreditAccountId, 'deferred-revenue')
})

test('A seal shows a change to a posted entry that went around the Worker', async (t) => {
	const { storage, owner, post } = await books(t)
	assert.deepEqual(await owner.call('seal_journal', {}), { sealed: false, seal: null, sealedThrough: 0, lastEntryNumber: 0, unsealedEntries: 0 })
	await post('2026-01-05', [line('cash', '100000'), line('capital', '-100000')])
	const sale = await post('2026-01-10', [line('cash', '5000'), line('sales', '-5000')], { memo: 'Cash sale' })
	const first = await owner.call('seal_journal', { note: 'January' })
	assert.deepEqual([first.sealed, first.seal.fromSequence, first.seal.throughSequence, first.unsealedEntries], [true, 1, 2, 0])
	assert.match(first.seal.hash, /^[0-9a-f]{64}$/)
	// A second call with nothing new writes nothing.
	assert.deepEqual([(await owner.call('seal_journal', {})).sealed, (await owner.call('verify_journal')).seals], [false, 1])
	await post('2026-02-01', [line('rent', '2000'), line('cash', '-2000')])
	assert.equal((await owner.call('verify_journal')).unsealedEntries, 1)
	const second = await owner.call('seal_journal', {})
	assert.deepEqual([second.seal.fromSequence, second.seal.throughSequence, second.seal.previousHash], [3, 3, first.seal.hash])
	// A change of coding leaves the seal, since coding is not part of it.
	const fine = await owner.call('verify_journal')
	assert.deepEqual([fine.verified, fine.seals, fine.sealedThrough, fine.failures], [true, 2, 3, []])
	const { manifest } = await owner.call('export_year_end_package', { fiscalYear: 2026, threshold: '0' })
	assert.deepEqual([manifest.journalSeal.sealedThrough, manifest.journalSeal.hash], [3, second.seal.hash])

	// The database keeps a seal as it is.
	const { DatabaseSync } = await import('node:sqlite')
	const { databaseFile } = await import('./worker.mjs')
	const database = new DatabaseSync(await databaseFile(storage), { timeout: 10_000 })
	t.after(() => database.close())
	assert.throws(() => database.exec("UPDATE journal_seals SET hash = hash"), /journal_seal_fixed/)
	assert.throws(() => database.exec('DELETE FROM journal_seals'), /journal_seal_fixed/)
	assert.throws(() => database.exec(`INSERT INTO journal_seals (from_sequence, through_sequence, previous_hash, hash, sealed_at, sealed_by)
		VALUES (5, 5, NULL, '${'0'.repeat(64)}', '2026-03-01T00:00:00.000Z', 'root')`), /journal_seal_not_latest/)
	// A person with direct access drops a trigger and changes the amount of the sale. The Journal still balances.
	database.exec(`
		DROP TRIGGER journal_line_keep_update;
		UPDATE journal_lines SET amount = amount * 2 WHERE entry_id = '${sale.id}';
	`)
	assert.equal((await owner.call('get_profit_and_loss', { from: '2026-01-01', to: '2026-01-31' })).revenue, '10000')
	const changed = await owner.call('verify_journal')
	assert.equal(changed.verified, false)
	assert.deepEqual(changed.failures.map(({ fromSequence, throughSequence, reason }) => [fromSequence, throughSequence, reason]),
		[[1, 2, 'An entry of the run differs from the entry that was sealed.']])
})

test('Tax registration numbers move to LEDGER_TAX_KEY before the owner token changes', { timeout: 120_000 }, async (t) => {
	// A deployment with no LEDGER_TAX_KEY encrypts with a key from the owner token.
	const first = await startWorker(t, { withTaxKey: false })
	const setup = await connect(t, first.url, agentToken)
	await setup.call('configure_books', { name: 'Key Books', currency: 'USD', accounts: chart })
	const supplier = await setup.call('save_contact', { name: 'Ada Contractor', tax: { registrationNumber: '987654321' } })
	await setup.call('post_journal_entry', {
		postingDate: '2026-02-01', idempotencyKey: 'paid', contactId: supplier.id, lines: [line('rent', '90000'), line('cash', '-90000')],
	})
	const before = (await setup.call('get_books_config')).taxIds
	assert.deepEqual([before.key, before.stored, before.withOwnerToken], ['owner_token', 1, 1])
	assert.match(before.warning, /cannot be read after the owner token changes/)
	await setup.refused('reencrypt_tax_ids', {}, /Set the LEDGER_TAX_KEY secret/)
	await first.stop()

	// The owner sets LEDGER_TAX_KEY, and the numbers move to it while the owner token is the same.
	const second = await startWorker(t, { storage: first.storage })
	const owner = await connect(t, second.url, agentToken)
	const moved = await owner.call('reencrypt_tax_ids', {})
	assert.deepEqual([moved.reencrypted, moved.alreadyCurrent, moved.unreadable, moved.status.withOwnerToken], [1, 0, 0, 0])
	assert.equal('warning' in moved.status, false)
	assert.deepEqual((await owner.call('reencrypt_tax_ids', {})).alreadyCurrent, 1)
	const contact = await owner.call('get_contact', { contactId: supplier.id })
	assert.deepEqual([contact.revision, contact.maskedTaxId], [2, '••••4321'])
	assert.deepEqual(contact.changes.at(-1).after, { revision: 2, taxId: 'encrypted', taxIdKey: 'tax_key' })
	await second.stop()

	// After a change of the owner token, the year-end package still reads the number.
	const newToken = 'test-only-agent-rotated-7f3b21c4'
	const third = await startWorker(t, { storage: first.storage, ownerToken: newToken })
	const response = await fetch(third.url + '/exports/csv/journal?from=2026-01-01&to=2026-12-31', { headers: { Authorization: 'Bearer ' + agentToken } })
	assert.equal(response.status, 401)
	const rotated = await connect(t, third.url, newToken)
	const { manifest } = await rotated.call('export_year_end_package', { fiscalYear: 2026, threshold: '0' })
	assert.equal(manifest.contactsPaid.taxIds, 'included')
	const zip = Buffer.from(await (await fetch(third.url + '/exports/year-end?fiscalYear=2026&threshold=0', { headers: { Authorization: 'Bearer ' + newToken } })).arrayBuffer())
	// The files of the package are stored or deflated. The contacts-paid file is small, so look for the status and the number.
	const { inflateRawSync } = await import('node:zlib')
	const start = zip.indexOf('year-end-2026/contacts-paid.csv')
	assert.ok(start > 0)
	const header = start - 30
	const method = zip.readUInt16LE(header + 8)
	const nameLength = zip.readUInt16LE(header + 26)
	const extraLength = zip.readUInt16LE(header + 28)
	const data = zip.subarray(header + 30 + nameLength + extraLength)
	const text = method === 0 ? data.toString('utf8') : inflateRawSync(data, { finishFlush: 2 }).toString('utf8')
	assert.match(text, /987654321,present/)
})

test('Control accounts, close overrides, and dual control limit what one grant does alone', { timeout: 120_000 }, async (t) => {
	const { url, owner, key, post, contact } = await books(t)
	const grant = async (name, role) => connect(t, url, (await owner.call('grant_access', { name, kind: 'agent', role })).token)
	const bookkeeper = await grant('Bookkeeping Agent', 'bookkeeper')
	const accountant = await grant('Ana Reyes', 'accountant')
	const entry = (postingDate, lines, more = {}) => ({ postingDate, idempotencyKey: key(), lines, ...more })
	await post('2025-12-31', [line('cash', '100000'), line('capital', '-100000')])

	// A line on a control account of the Books needs an accountant. The tax payable account does not.
	for (const id of ['receivables', 'payables', 'customer-credits']) {
		await bookkeeper.refused('post_journal_entry', entry('2026-01-10', [line('cash', '100'), line(id, '-100')]), /needs the role accountant/)
	}
	await bookkeeper.call('post_journal_entry', entry('2026-01-10', [line('sales-tax', '100'), line('cash', '-100')]))
	const csv = 'Date,Details,Amount\n2026-01-12,Deposit,250.00\n'
	const mapping = { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } }
	const row = (offsetAccountId) => ({ mode: 'post', csv, accountId: 'cash', mapping, rows: [{ rowNumber: 2, offsetAccountId }] })
	const refusedRow = await bookkeeper.call('import_bank_csv', row('receivables'))
	assert.deepEqual([refusedRow.rows[0].status, /needs the role accountant/.test(refusedRow.rows[0].error)], ['needs_review', true])
	assert.equal((await bookkeeper.call('import_bank_csv', row('sales'))).rows[0].status, 'posted')

	// A close over a failed check names its reason.
	const customer = await contact('Kay')
	await owner.call('save_invoice', { contactId: customer, number: 'INV-50', issueDate: '2026-01-20', lines: [{ description: 'Work', revenueAccountId: 'sales', unitPrice: '10000' }] })
	await accountant.refused('close_period', { periodEnd: '2026-01-31' }, /draft_invoices/)
	await accountant.refused('close_period', { periodEnd: '2026-01-31', acceptFailedChecks: true }, /Give the reason in note/)
	const january = await accountant.call('close_period', { periodEnd: '2026-01-31', acceptFailedChecks: true, note: 'The draft is a quote for March' })
	assert.deepEqual(january.checks.filter(({ passed }) => !passed).map(({ check }) => check), ['draft_invoices'])
	assert.equal(january.checks.some(({ check }) => check === 'manual_entries_reviewed'), false)

	// Only an owner turns dual control on or off.
	await accountant.refused('configure_books', { dualControl: true }, /Only an owner/)
	assert.equal((await owner.call('configure_books', { dualControl: true })).books.dualControl, true)
	await accountant.call('configure_books', { name: 'Review Books' })

	// With dual control, each manual entry of the period needs the review of a grant that did not post it.
	const byAgent = await bookkeeper.call('post_journal_entry', entry('2026-02-05', [line('rent', '12000'), line('cash', '-12000')], { memo: 'Rent' }))
	const byAccountant = await accountant.call('post_journal_entry', entry('2026-02-28', [line('interest', '300'), line('loan', '-300')], { memo: 'Interest accrued' }))
	const waiting = (await accountant.call('get_close_status', { periodEnd: '2026-02-28' })).review.checks.find(({ check }) => check === 'manual_entries_reviewed')
	assert.deepEqual([waiting.passed, waiting.count, waiting.entryIds], [false, 2, [byAgent.id, byAccountant.id]])
	await accountant.refused('close_period', { periodEnd: '2026-02-28' }, /manual_entries_reviewed/)
	await accountant.refused('close_period', { periodEnd: '2026-02-28', acceptFailedChecks: true, note: 'No time' }, /needs an owner/)
	await bookkeeper.refused('review_journal_entries', { entryIds: [byAgent.id] }, /needs the role accountant/)
	await accountant.refused('review_journal_entries', { entryIds: [byAgent.id, byAccountant.id] }, /does not review it/)
	assert.deepEqual(await accountant.call('review_journal_entries', { entryIds: [byAgent.id], note: 'Lease, page 2' }), { reviewed: 1, alreadyReviewed: 0 })
	assert.deepEqual(await accountant.call('review_journal_entries', { entryIds: [byAgent.id] }), { reviewed: 0, alreadyReviewed: 1 })
	assert.deepEqual(await owner.call('review_journal_entries', { entryIds: [byAccountant.id] }), { reviewed: 1, alreadyReviewed: 0 })
	const reviewed = await owner.call('get_journal_entry', { entryId: byAgent.id })
	assert.deepEqual([reviewed.review.reviewedBy.name, reviewed.review.note], ['Ana Reyes', 'Lease, page 2'])

	// With dual control, the grant that posted to an account in the period does not complete its reconciliation.
	// The bank has not shown the rent of February yet, so the statement does not move and the rent waits.
	await owner.call('record_statement_balance', { accountId: 'cash', statementDate: '2026-02-28', closingBalance: '124900', periodStart: '2026-02-01', openingBalance: '124900' })
	const reconcile = { accountId: 'cash', through: '2026-02-28', complete: true, acceptWarnings: true }
	await bookkeeper.refused('reconcile_account', reconcile, /You posted 1 entries of Checking/)
	const done = await accountant.call('reconcile_account', reconcile)
	assert.equal(done.reconciliation.completedBy.name, 'Ana Reyes')

	// The draft of January still waits, so the close of February is an override, and an owner makes it.
	const override = { periodEnd: '2026-02-28', acceptFailedChecks: true, note: 'The draft is a quote for March' }
	await accountant.refused('close_period', override, /needs an owner/)
	const february = await owner.call('close_period', override)
	assert.deepEqual(february.checks.filter(({ passed }) => !passed).map(({ check }) => check), ['draft_invoices'])
	assert.equal(february.checks.find(({ check }) => check === 'manual_entries_reviewed').passed, true)
})

test('A bank row posted to an offset account names its Contact for the P&L by Contact', async (t) => {
	const { owner, post, contact } = await books(t)
	await post('2025-12-31', [line('cash', '100000'), line('capital', '-100000')])
	const supplier = await contact('Ridge Lumber')
	const csv = 'Date,Details,Amount,Id\n2026-04-03,Ridge Lumber,-450.00,r-1\n2026-04-04,Ridge Lumber,-90.00,r-2\n2026-04-05,Hardware,-20.00,r-3\n'
	const mapping = { date: 'Date', description: 'Details', transactionId: 'Id', amount: { kind: 'signed', column: 'Amount' } }
	const statement = async (row) => (await owner.call('import_bank_csv', { mode: 'post', csv, accountId: 'cash', mapping, rows: [row] })).rows[0]

	// A card or bank charge for job materials shows under its supplier. A row with no Contact stays Unassigned.
	const charge = await statement({ rowNumber: 2, offsetAccountId: 'materials', contactId: supplier })
	assert.equal(charge.status, 'posted')
	assert.equal((await owner.call('get_journal_entry', { entryId: charge.journalEntryId })).contactId, supplier)
	assert.equal((await statement({ rowNumber: 4, offsetAccountId: 'materials' })).status, 'posted')
	const april = await owner.call('get_profit_and_loss', { from: '2026-04-01', to: '2026-04-30', groupBy: 'contact' })
	assert.deepEqual(april.contacts.map(({ contactId, contactName, expenses }) => [contactId, contactName, expenses]), [
		[supplier, 'Ridge Lumber', '45000'],
		[null, 'Unassigned', '2000'],
	])
	// The same row again posts nothing.
	assert.equal((await statement({ rowNumber: 2, offsetAccountId: 'materials', contactId: supplier })).status, 'already_posted')

	// A Bill or a matched entry gives the Contact, and an unknown Contact is refused.
	const draft = await owner.call('save_bill', { contactId: supplier, number: 'RL-7', billDate: '2026-04-01', lines: [{ description: 'Studs', unitPrice: '9000', accountId: 'materials' }] })
	const bill = await owner.call('approve_bill', { billId: draft.id })
	const withBill = await statement({ rowNumber: 3, billId: bill.id, contactId: supplier })
	assert.deepEqual([withBill.status, withBill.error], ['needs_review', 'A row with an Invoice or a Bill takes the Contact of the document. Leave out contactId.'])
	const matched = await statement({ rowNumber: 3, matchJournalLineId: 'any-line', contactId: supplier })
	assert.match(matched.error, /keeps the Contact of the Journal Entry that it matches/)
	const unknown = await statement({ rowNumber: 3, offsetAccountId: 'materials', contactId: 'no-such-contact' })
	assert.deepEqual([unknown.status, unknown.error], ['needs_review', 'Contact does not exist'])
	assert.equal((await statement({ rowNumber: 3, billId: bill.id })).status, 'posted')
})

test('A retried create of a Contact with its idempotency key returns the first Contact', async (t) => {
	const { owner } = await books(t)
	const create = { name: 'Ridge Lumber', email: 'ap@ridge.example', tax: { registrationNumber: '12-3456789' }, idempotencyKey: 'contact-ridge' }
	const first = await owner.call('save_contact', create)
	const retry = await owner.call('save_contact', create)
	assert.deepEqual(retry, first)
	const ridge = async () => (await owner.call('list_contacts', { query: 'Ridge' })).contacts
	const changesOf = async (entityId) => (await owner.call('list_changes', { entityType: 'contact', entityId })).changes
	assert.equal((await ridge()).length, 1)
	assert.deepEqual((await changesOf(first.id)).map(({ action }) => action), ['create'])

	// A retry after an update returns the Contact as it is now.
	const updated = await owner.call('save_contact', { id: first.id, revision: first.revision, name: 'Ridge Lumber Co' })
	assert.deepEqual(await owner.call('save_contact', create), updated)
	assert.deepEqual((await changesOf(first.id)).map(({ action }) => action), ['update', 'create'])

	// The same key with another name or tax ID is refused, and an update takes no key.
	await owner.refused('save_contact', { ...create, name: 'Ridge Supply' }, /belongs to a different Contact/)
	await owner.refused('save_contact', { ...create, tax: { registrationNumber: '98-7654321' } }, /belongs to a different Contact/)
	await owner.refused('save_contact', { id: first.id, revision: updated.revision, name: 'Ridge', idempotencyKey: 'other' }, /Only a save that creates a Contact/)

	// Two creates with one key at once make one Contact.
	const both = { name: 'Birch Concrete', idempotencyKey: 'contact-birch' }
	const [left, right] = await Promise.all([owner.call('save_contact', both), owner.call('save_contact', both)])
	assert.equal(left.id, right.id)
	assert.equal((await owner.call('list_contacts', { query: 'Birch' })).contacts.length, 1)
	assert.equal((await changesOf(left.id)).length, 1)
})

test('Contacts, Invoices, and Bills page with a cursor in a total order', { timeout: 180_000 }, async (t) => {
	const { owner, contact } = await books(t)
	const supplier = await contact('Ridge Lumber')
	const other = await contact('Ash Supply')

	// 120 open Bills of one supplier on two dates. Bills of two suppliers share a date and a number.
	for (let start = 0; start < 120; start += 10) {
		await Promise.all(Array.from({ length: 10 }, async (_, offset) => {
			const index = start + offset
			const draft = await owner.call('save_bill', {
				contactId: supplier, number: 'B-' + String(index).padStart(3, '0'), billDate: index % 2 ? '2026-05-02' : '2026-05-01',
				lines: [{ description: 'Lumber', unitPrice: '1000', accountId: 'materials' }],
			})
			await owner.call('approve_bill', { billId: draft.id })
		}))
	}
	for (const contactId of [supplier, other]) {
		await owner.call('save_bill', { contactId, number: 'TIE', billDate: '2026-05-01', lines: [{ description: 'Nails', unitPrice: '100', accountId: 'materials' }] })
	}
	const open = { contactId: supplier, openOnly: true }
	const first = await owner.call('list_bills', { ...open, limit: 100 })
	assert.equal(first.bills.length, 100)
	assert.ok(first.nextCursor)
	const second = await owner.call('list_bills', { ...open, limit: 100, cursor: first.nextCursor })
	assert.deepEqual([second.bills.length, second.nextCursor], [20, null])
	const paged = [...first.bills, ...second.bills]
	assert.equal(new Set(paged.map(({ id }) => id)).size, 120)
	const order = (bills) => bills.map(({ billDate, number }) => billDate + ' ' + number)
	assert.deepEqual(order(paged), [...order(paged)].sort((a, b) => a.slice(0, 10) === b.slice(0, 10) ? a.localeCompare(b) : b.localeCompare(a)))
	// A cursor with other filters is refused.
	await owner.refused('list_bills', { contactId: supplier, limit: 100, cursor: first.nextCursor }, /cursor is invalid for these filters/)
	await owner.refused('list_bills', { ...open, limit: 100, cursor: 'not a cursor' }, /cursor is invalid for these filters/)

	// Pages of one row each walk the two drafts with the same date and number in the order of their IDs.
	const ties = []
	let cursor
	do {
		const page = await owner.call('list_bills', { number: 'TIE', limit: 1, ...(cursor ? { cursor } : {}) })
		ties.push(...page.bills)
		cursor = page.nextCursor
	} while (cursor)
	assert.deepEqual(ties.map(({ id }) => id), ties.map(({ id }) => id).sort())
	assert.deepEqual(ties.map(({ contactId }) => contactId).sort(), [supplier, other].sort())

	// Contacts page by name, and Invoices by issue date.
	await Promise.all(['beam', 'Birch', 'brick', 'Bolt'].map((name) => contact(name)))
	const names = []
	cursor = undefined
	do {
		const page = await owner.call('list_contacts', { query: 'b', limit: 2, ...(cursor ? { cursor } : {}) })
		names.push(...page.contacts.map(({ name }) => name))
		cursor = page.nextCursor
	} while (cursor)
	assert.deepEqual(names, ['beam', 'Birch', 'Bolt', 'brick', 'Ridge Lumber'])
	const work = [{ description: 'Work', revenueAccountId: 'sales', unitPrice: '5000' }]
	for (const [number, issueDate] of [['INV-1', '2026-05-01'], ['INV-2', '2026-05-03'], ['INV-3', '2026-05-03']]) {
		await owner.call('save_invoice', { contactId: other, number, issueDate, lines: work })
	}
	const invoices = await owner.call('list_invoices', { limit: 2 })
	assert.deepEqual(invoices.invoices.map(({ number }) => number), ['INV-2', 'INV-3'])
	const rest = await owner.call('list_invoices', { limit: 2, cursor: invoices.nextCursor })
	assert.deepEqual([rest.invoices.map(({ number }) => number), rest.nextCursor], [['INV-1'], null])
})

test('configure_books removes an account that nothing uses and refuses one in use', async (t) => {
	const { url, storage, owner, post, contact } = await books(t)
	const extra = (id, name) => account(id, name, 'expense', 'debit')
	await owner.call('configure_books', { accounts: [extra('typo', 'Job Matrials'), extra('fuel', 'Fuel'), extra('tools', 'Tools'), extra('permits', 'Permits')] })
	await post('2026-02-01', [line('fuel', '500'), line('cash', '-500')])
	const supplier = await contact('Ridge Lumber')
	await owner.call('save_bill', { contactId: supplier, number: 'T-1', billDate: '2026-02-02', lines: [{ description: 'Saw', unitPrice: '900', accountId: 'tools' }] })
	await owner.call('upsert_accounting_scenario', {
		id: 'permits-by-card', title: 'Permits', expectedRevision: 0,
		checks: [{ kind: 'account_balance', accountId: 'permits', asOf: '2026-12-31', expected: '0' }],
	})

	// An account in use stays, and the call changes nothing else.
	const accountant = await connect(t, url, (await owner.call('grant_access', { name: 'Ana Reyes', kind: 'agent', role: 'accountant' })).token)
	const bookkeeper = await connect(t, url, (await owner.call('grant_access', { name: 'Clerk', kind: 'agent', role: 'bookkeeper' })).token)
	await bookkeeper.refused('configure_books', { removeAccounts: ['typo'] }, /needs the role accountant/)
	const refusal = await accountant.refused('configure_books', { name: 'Renamed', removeAccounts: ['typo', 'fuel', 'tools', 'permits', 'payables'] }, /An account in use stays in the chart/)
	assert.match(refusal, /fuel \(Journal Lines\)/)
	assert.match(refusal, /tools \(Bill Lines\)/)
	assert.match(refusal, /permits \(scenario permits-by-card\)/)
	assert.match(refusal, /payables \(the payable account of the Books\)/)
	assert.doesNotMatch(refusal, /typo/)
	const config = await owner.call('get_books_config')
	assert.equal(config.books.name, 'Review Books')
	assert.ok(config.accounts.some(({ id }) => id === 'typo'))
	await accountant.refused('configure_books', { removeAccounts: ['nothing'] }, /has no account nothing/)
	await accountant.refused('configure_books', { accounts: [extra('typo', 'Typo')], removeAccounts: ['typo'] }, /in accounts or in removeAccounts, not both/)
	await accountant.refused('configure_books', { requiredCoding: [{ accountId: 'typo', dimensionId: 'job' }], dimensions: [{ id: 'job', name: 'Job', values: ['A'] }], removeAccounts: ['typo'] }, /typo \(required coding\)/)

	// An unused account goes, and the change record keeps its definition.
	const removed = await accountant.call('configure_books', { removeAccounts: ['typo'] })
	assert.equal(removed.accounts.some(({ id }) => id === 'typo'), false)
	const [change] = (await owner.call('list_changes', { entityType: 'books', limit: 1 })).changes
	assert.equal(change.action, 'configure')
	assert.deepEqual(change.before.accounts.typo, { classification: 'expense', description: null, id: 'typo', name: 'Job Matrials', normalBalance: 'debit', reconcile: false })
	assert.equal(change.after.accounts.typo, null)
	await owner.refused('post_journal_entry', { postingDate: '2026-02-03', idempotencyKey: 'after-removal', lines: [line('typo', '100'), line('cash', '-100')] }, /does not exist/)

	// A DELETE around the Worker stops at the trigger.
	const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	try {
		assert.throws(() => db.prepare("DELETE FROM accounts WHERE id = 'fuel'").run(), /account_in_use/)
		// An account that only a scenario names, and a scenario that names an account that is gone.
		assert.throws(() => db.prepare("DELETE FROM accounts WHERE id = 'permits'").run(), /account_in_use/)
		const gone = JSON.stringify([{ kind: 'account_balance', accountId: 'typo', asOf: '2026-12-31', expected: '0' }])
		assert.throws(() => db.prepare("UPDATE accounting_scenarios SET checks = ? WHERE id = 'permits-by-card'").run(gone), /scenario_account_missing/)
	} finally {
		db.close()
	}
})

test('A statement rule follows a row that links a reclass line back to the entry that the reclass corrects', async (t) => {
	const { owner, key, post } = await books(t)
	await owner.call('configure_books', { accounts: [account('savings', 'Savings', 'asset', 'debit'), account('fees', 'Bank Fees', 'expense', 'debit')] })
	await post('2025-12-31', [line('cash', '500000'), line('capital', '-500000')])
	const mapping = { date: 'Date', description: 'Details', amount: { kind: 'signed', column: 'Amount' } }
	const statement = async (accountId, csv, row) => (await owner.call('import_bank_csv', { mode: 'post', csv, accountId, mapping, rows: [row] })).rows[0]
	const matchOf = async (accountId, csv) => (await owner.call('import_bank_csv', { mode: 'preview', csv, accountId, mapping })).rows[0]
		.candidates.find(({ kind }) => kind === 'match').journalLineId

	// A transfer to savings first posts to Materials, and a reclass as a whole moves it to Savings.
	const checkingCsv = 'Date,Details,Amount\n2026-03-02,Transfer to Savings,-100.00\n'
	const wrong = await statement('cash', checkingCsv, { rowNumber: 2, offsetAccountId: 'materials' })
	await post('2026-03-03', [line('materials', '-10000'), line('savings', '10000')], { source: { type: 'reclass', id: wrong.journalEntryId } })
	// The savings statement matches the Savings line of the reclass.
	const savingsCsv = 'Date,Details,Amount\n2026-03-03,Transfer from Checking,100.00\n'
	assert.equal((await statement('savings', savingsCsv, { rowNumber: 2, matchJournalLineId: await matchOf('savings', savingsCsv) })).status, 'matched')

	// The other side of each row is the net of the first entry and its reclass.
	const rule = (accountId, allowedAccountIds) => ({ kind: 'statement_rule', accountId, match: { descriptionIncludes: ['Transfer'] }, allowedAccountIds, minRows: 1 })
	await owner.call('upsert_accounting_scenario', {
		id: 'transfers', title: 'Transfers between checking and savings', expectedRevision: 0,
		checks: [rule('savings', ['cash', 'fees']), rule('cash', ['savings'])],
	})
	const run = async () => (await owner.call('run_accounting_scenario', { id: 'transfers' })).results
	assert.deepEqual((await run()).map(({ passed, actual }) => [passed, actual.rows, actual.violations]), [[true, 1, 0], [true, 1, 0]])

	// A reclass that names the first entry on its lines only, with the fee of the transfer on a line that names nothing.
	const secondCsv = 'Date,Details,Amount\n2026-03-09,Transfer to Savings,-40.00\n'
	// The rule of checking allows only Savings, so the owner accepts the mismatch until the reclass.
	const second = await statement('cash', secondCsv, { rowNumber: 2, offsetAccountId: 'materials', acceptScenarioMismatch: 'transfers' })
	assert.equal(second.status, 'posted')
	const moved = { type: 'reclass', id: second.journalEntryId }
	await owner.call('post_journal_entry', {
		postingDate: '2026-03-10', idempotencyKey: key(), lines: [
			{ ...line('materials', '-4000'), source: moved }, { ...line('savings', '3900'), source: moved }, line('fees', '100'),
		],
	})
	const secondSavings = 'Date,Details,Amount\n2026-03-10,Transfer from Checking,39.00\n'
	assert.equal((await statement('savings', secondSavings, { rowNumber: 2, matchJournalLineId: await matchOf('savings', secondSavings) })).status, 'matched')
	assert.deepEqual((await run()).map(({ passed, actual }) => [passed, actual.rows, actual.violations]), [[true, 2, 0], [true, 2, 0]])
	// The fee is part of the other side of the savings row, so a rule that leaves out Bank Fees shows it.
	await owner.call('upsert_accounting_scenario', {
		id: 'transfers-no-fees', title: 'Transfers into savings with no fee', expectedRevision: 0, checks: [rule('savings', ['cash'])],
	})
	const [noFees] = (await owner.call('run_accounting_scenario', { id: 'transfers-no-fees' })).results
	assert.deepEqual(noFees.actual.violatingRows.map(({ amount, counterparts }) => [amount, counterparts]),
		[['3900', [{ accountId: 'cash', amount: '-4000' }, { accountId: 'fees', amount: '100' }]]])

	// A reversal of the first reclass takes its checking row back to Materials, and the savings row of the reclass leaves the rule.
	const [firstReclass] = (await owner.call('get_journal_entry', { entryId: wrong.journalEntryId })).reclassedBy
	await owner.call('reverse_journal_entry', { entryId: firstReclass.id, postingDate: '2026-03-31', idempotencyKey: key() })
	const [savingsRule, checkingRule] = await run()
	assert.deepEqual([savingsRule.passed, savingsRule.actual.rows], [true, 1])
	assert.deepEqual([checkingRule.passed, checkingRule.actual.violations], [false, 1])
	assert.deepEqual(checkingRule.actual.violatingRows[0].counterparts, [{ accountId: 'materials', amount: '10000' }])
})

test('A card statement reconciles by post date while each row posts on its transaction date', async (t) => {
	const { owner } = await books(t)
	await owner.call('configure_books', { accounts: [account('card', 'Business Card', 'liability', 'credit', { section: 'current' })] })
	const csv = [
		'Transaction Date,Post Date,Description,Amount',
		'2025-10-26,2025-10-27,Lumber,50.00',
		'2025-11-10,2025-11-11,Fuel,30.00',
		'2025-11-26,2025-11-27,Hardware,20.00',
		'2025-11-28,2025-11-29,Paint,10.00',
	].join('\n') + '\n'
	const byTransaction = { date: 'Transaction Date', description: 'Description', amount: { kind: 'signed', column: 'Amount', inflowsPositive: false } }
	const withPostDate = { ...byTransaction, postDate: 'Post Date' }
	const rows = (numbers, more = {}) => numbers.map((rowNumber) => ({ rowNumber, offsetAccountId: 'materials', ...more }))
	const imported = async (mapping, numbers) => (await owner.call('import_bank_csv', { mode: 'post', csv, accountId: 'card', mapping, rows: rows(numbers) })).rows
	const reconcile = (through, more = {}) => owner.call('reconcile_account', { accountId: 'card', through, ...more })

	// Imported by transaction date alone, the charge of October 26 falls before the statement and the one of November 26 in it.
	assert.deepEqual((await imported(byTransaction, [2, 3, 4, 5])).map(({ status }) => status), ['posted', 'posted', 'posted', 'posted'])
	await owner.call('record_statement_balance', { accountId: 'card', statementDate: '2025-11-26', closingBalance: '-8000', periodStart: '2025-10-27', openingBalance: '0' })
	const before = await reconcile('2025-11-26')
	assert.equal(before.status, 'not_reconciled')
	assert.deepEqual([before.differenceExplained.openingDifference, before.differenceExplained.statementRowsMissing], ['5000', '-3000'])

	// A preview with the post date column marks the rows that take it. A post records it on rows 2 to 4.
	const preview = await owner.call('import_bank_csv', { mode: 'preview', csv, accountId: 'card', mapping: withPostDate })
	assert.deepEqual(preview.rows.map(({ status, postDate, postDateToRecord }) => [status, postDate, postDateToRecord ?? false]), [
		['already_posted', '2025-10-27', true], ['already_posted', '2025-11-11', true],
		['already_posted', '2025-11-27', true], ['already_posted', '2025-11-29', true],
	])
	const recorded = await imported(withPostDate, [2, 3, 4])
	assert.deepEqual(recorded.map(({ status, postDate }) => [status, postDate]), [
		['post_date_recorded', '2025-10-27'], ['post_date_recorded', '2025-11-11'], ['post_date_recorded', '2025-11-27'],
	])
	assert.deepEqual((await imported(withPostDate, [2])).map(({ status }) => status), ['already_posted'])
	const hardware = await owner.call('get_journal_entry', { entryId: recorded[2].journalEntryId })
	assert.deepEqual([hardware.postingDate, hardware.statementRows[0].bankDate, hardware.statementRows[0].postDate], ['2025-11-26', '2025-11-26', '2025-11-27'])

	// The charge of November 26 waits as an outstanding line, and the statement reconciles.
	const november = await reconcile('2025-11-26', { complete: true })
	assert.equal(november.status, 'reconciled', JSON.stringify(november.exceptions))
	assert.deepEqual([november.ledgerBalance, november.statementBalance, november.differenceExplained.openingDifference], ['-10000', '-8000', '0'])
	assert.deepEqual(november.outstandingJournalLines.map(({ amount, postingDate, statementRowDate }) => [amount, postingDate, statementRowDate]),
		[['-2000', '2025-11-26', '2025-11-27']])
	// The next statement clears it. Paint has no post date and counts by its transaction date.
	await owner.call('record_statement_balance', { accountId: 'card', statementDate: '2025-12-26', closingBalance: '-11000', periodStart: '2025-11-27', openingBalance: '-8000' })
	const december = await reconcile('2025-12-26', { complete: true })
	assert.equal(december.status, 'reconciled', JSON.stringify(december.exceptions))
	assert.deepEqual(december.outstandingJournalLines, [])

	// A completed reconciliation covers the paint row, so its post date waits for a reopen.
	const covered = await imported(withPostDate, [5])
	assert.equal(covered[0].status, 'needs_review')
	assert.match(covered[0].error, /completed reconciliation of the account covers this statement row/)
	// A post date before the transaction date is a row error.
	const early = await owner.call('import_bank_csv', {
		mode: 'preview', accountId: 'card', mapping: withPostDate, csv: 'Transaction Date,Post Date,Description,Amount\n2025-12-02,2025-12-01,Tape,4.00\n',
	})
	assert.equal(early.rows[0].error, 'The post date comes before the transaction date.')
})

test('Document payment, credit, write-off, and customer credit retries reject differing payloads', async (t) => {
	const { owner } = await books(t)
	await owner.call('configure_books', {
		accounts: [
			account('savings', 'Savings', 'asset', 'debit', { section: 'cash' }),
			account('bad-debt', 'Bad Debt Expense', 'expense', 'debit', { section: 'operating' }),
		],
	})
	const customer = await owner.call('save_contact', { name: 'Retry Customer' })
	const supplier = await owner.call('save_contact', { name: 'Retry Supplier' })
	const inv1 = await owner.call('save_invoice', {
		contactId: customer.id, number: 'INV-R1', issueDate: '2026-01-10',
		lines: [{ description: 'Work', quantity: '1', unitPrice: '10000', taxAmount: '1000', revenueAccountId: 'sales' }],
	})
	await owner.call('issue_invoice', { invoiceId: inv1.id })
	const inv2 = await owner.call('save_invoice', {
		contactId: customer.id, number: 'INV-R2', issueDate: '2026-01-10',
		lines: [{ description: 'Work 2', quantity: '1', unitPrice: '5000', revenueAccountId: 'sales' }],
	})
	await owner.call('issue_invoice', { invoiceId: inv2.id })
	const bill = await owner.call('save_bill', {
		contactId: supplier.id, number: 'BILL-R1', billDate: '2026-01-10',
		lines: [{ description: 'Materials', quantity: '1', unitPrice: '8000', accountId: 'materials' }],
	})
	await owner.call('approve_bill', { billId: bill.id })

	// 1. record_invoice_payment: identical retry succeeds; differing amount/date/account/memo conflicts.
	const pay = await owner.call('record_invoice_payment', {
		invoiceId: inv1.id, amount: '3000', postingDate: '2026-01-15', accountId: 'cash', idempotencyKey: 'inv-pay-1',
	})
	const payRetry = await owner.call('record_invoice_payment', {
		invoiceId: inv1.id, amount: '3000', postingDate: '2026-01-15', accountId: 'cash', idempotencyKey: 'inv-pay-1',
	})
	assert.equal(payRetry.journalEntryId, pay.journalEntryId)
	await owner.refused('record_invoice_payment', {
		invoiceId: inv1.id, amount: '4000', postingDate: '2026-01-15', accountId: 'cash', idempotencyKey: 'inv-pay-1',
	}, /idempotency key already belongs/)
	await owner.refused('record_invoice_payment', {
		invoiceId: inv1.id, amount: '3000', postingDate: '2026-01-16', accountId: 'cash', idempotencyKey: 'inv-pay-1',
	}, /idempotency key already belongs/)
	await owner.refused('record_invoice_payment', {
		invoiceId: inv1.id, amount: '3000', postingDate: '2026-01-15', accountId: 'savings', idempotencyKey: 'inv-pay-1',
	}, /idempotency key already belongs/)

	// 2. credit_invoice: identical retry succeeds; differing net/tax/reason conflicts.
	const cred = await owner.call('credit_invoice', {
		invoiceId: inv1.id, amount: '1000', taxAmount: '100', postingDate: '2026-01-16', reason: 'Discount', idempotencyKey: 'inv-cred-1',
	})
	assert.equal((await owner.call('credit_invoice', {
		invoiceId: inv1.id, amount: '1000', taxAmount: '100', postingDate: '2026-01-16', reason: 'Discount', idempotencyKey: 'inv-cred-1',
	})).journalEntryId, cred.journalEntryId)
	await owner.refused('credit_invoice', {
		invoiceId: inv1.id, amount: '1000', taxAmount: '200', postingDate: '2026-01-16', reason: 'Discount', idempotencyKey: 'inv-cred-1',
	}, /idempotency key already belongs/)
	await owner.refused('credit_invoice', {
		invoiceId: inv1.id, amount: '1000', taxAmount: '100', postingDate: '2026-01-16', reason: 'Other reason', idempotencyKey: 'inv-cred-1',
	}, /idempotency key already belongs/)

	// 3. Overpayment retry still works after Invoice is settled (balanceDue === 0), and differing amount conflicts.
	const over = await owner.call('record_invoice_payment', {
		invoiceId: inv1.id, amount: '9000', postingDate: '2026-01-17', accountId: 'cash', idempotencyKey: 'inv-over-1',
	})
	assert.equal(over.invoice.balanceDue, '0')
	assert.equal((await owner.call('record_invoice_payment', {
		invoiceId: inv1.id, amount: '9000', postingDate: '2026-01-17', accountId: 'cash', idempotencyKey: 'inv-over-1',
	})).journalEntryId, over.journalEntryId)
	await owner.refused('record_invoice_payment', {
		invoiceId: inv1.id, amount: '8000', postingDate: '2026-01-17', accountId: 'cash', idempotencyKey: 'inv-over-1',
	}, /idempotency key already belongs/)

	// 4. apply_customer_credit & write_off_invoice retries.
	const app = await owner.call('apply_customer_credit', {
		invoiceId: inv2.id, amount: '1000', postingDate: '2026-01-18', idempotencyKey: 'cc-1',
	})
	assert.equal((await owner.call('apply_customer_credit', {
		invoiceId: inv2.id, amount: '1000', postingDate: '2026-01-18', idempotencyKey: 'cc-1',
	})).journalEntryId, app.journalEntryId)
	await owner.refused('apply_customer_credit', {
		invoiceId: inv2.id, amount: '500', postingDate: '2026-01-18', idempotencyKey: 'cc-1',
	}, /idempotency key already belongs/)

	const wo = await owner.call('write_off_invoice', {
		invoiceId: inv2.id, amount: '1500', postingDate: '2026-01-19', expenseAccountId: 'bad-debt', reason: 'Uncollectible', idempotencyKey: 'wo-1',
	})
	assert.equal((await owner.call('write_off_invoice', {
		invoiceId: inv2.id, amount: '1500', postingDate: '2026-01-19', expenseAccountId: 'bad-debt', reason: 'Uncollectible', idempotencyKey: 'wo-1',
	})).journalEntryId, wo.journalEntryId)
	await owner.refused('write_off_invoice', {
		invoiceId: inv2.id, amount: '2000', postingDate: '2026-01-19', expenseAccountId: 'bad-debt', reason: 'Uncollectible', idempotencyKey: 'wo-1',
	}, /idempotency key already belongs/)

	// 5. record_bill_payment: identical retry succeeds; differing amount/account conflicts.
	const bp = await owner.call('record_bill_payment', {
		billId: bill.id, amount: '3000', postingDate: '2026-01-20', accountId: 'cash', idempotencyKey: 'bill-pay-1',
	})
	assert.equal((await owner.call('record_bill_payment', {
		billId: bill.id, amount: '3000', postingDate: '2026-01-20', accountId: 'cash', idempotencyKey: 'bill-pay-1',
	})).journalEntryId, bp.journalEntryId)
	await owner.refused('record_bill_payment', {
		billId: bill.id, amount: '5000', postingDate: '2026-01-20', accountId: 'cash', idempotencyKey: 'bill-pay-1',
	}, /idempotency key already belongs/)
	await owner.refused('record_bill_payment', {
		billId: bill.id, amount: '3000', postingDate: '2026-01-20', accountId: 'savings', idempotencyKey: 'bill-pay-1',
	}, /idempotency key already belongs/)
})

test('Statement of cash flows reclassifies asset disposal gains, losses, and derecognized accumulated depreciation (ASC 230)', async (t) => {
	const { owner, post } = await books(t)
	await owner.call('configure_books', {
		accounts: [
			account('cash', 'Checking', 'asset', 'debit', { section: 'cash' }),
			account('equipment', 'Equipment', 'asset', 'debit', { section: 'noncurrent', cashFlow: 'investing' }),
			account('accum-depr', 'Accumulated Depreciation', 'asset', 'credit', { section: 'noncurrent', cashFlow: 'operating' }),
			account('depr-exp', 'Depreciation Expense', 'expense', 'debit', { section: 'operating' }),
			account('gain-disposal', 'Gain on Disposal', 'revenue', 'credit', { section: 'other' }),
			account('loss-disposal', 'Loss on Disposal', 'expense', 'debit', { section: 'other' }),
			account('interest-income', 'Interest Income', 'revenue', 'credit', { section: 'other' }),
			account('capital', 'Owner Capital', 'equity', 'credit', { cashFlow: 'financing' }),
			account('loan', 'Bank Loan', 'liability', 'credit', { section: 'noncurrent', cashFlow: 'financing' }),
		],
	})
	// Capital +20,000, buy Equipment -10,000, depreciate 4,000, sell Equipment for 7,500 (+1,500 gain).
	await post('2026-01-01', [line('cash', '2000000'), line('capital', '-2000000')])
	await post('2026-01-02', [line('equipment', '1000000'), line('cash', '-1000000')])
	await post('2026-01-31', [line('depr-exp', '400000'), line('accum-depr', '-400000')])
	await post('2026-02-01', [
		line('cash', '750000'), line('accum-depr', '400000'), line('equipment', '-1000000'), line('gain-disposal', '-150000'),
	])
	// Regular other-section Interest Income (+500) must stay in Operating (ASC 230-10-45-16).
	await post('2026-02-15', [line('cash', '50000'), line('interest-income', '-50000')])

	const cfGain = await owner.call('get_cash_flow', { from: '2026-01-01', to: '2026-02-28' })
	// Operating = netProfit (-4000 + 1500 + 500 = -2000) + depr (+4000) - gain (-1500) = +500 (interest income).
	assert.equal(cfGain.operating.total, '50000')
	// Investing = -10,000 buy + 7,500 sale proceeds = -2,500.
	assert.equal(cfGain.investing.total, '-250000')
	assert.equal(cfGain.financing.total, '2000000')
	assert.equal(cfGain.netChange, '1800000')

	// Now buy a second asset (-6,000), depreciate 1,000, and sell at a loss for 4,200 (-800 loss).
	await post('2026-03-01', [line('equipment', '600000'), line('cash', '-600000')])
	await post('2026-03-15', [line('depr-exp', '100000'), line('accum-depr', '-100000')])
	await post('2026-03-20', [
		line('cash', '420000'), line('accum-depr', '100000'), line('loss-disposal', '80000'), line('equipment', '-600000'),
	])
	const cfMarch = await owner.call('get_cash_flow', { from: '2026-03-01', to: '2026-03-31' })
	// Operating = netProfit (-1000 - 800 = -1800) + depr (+1000) + loss (+800) = 0.
	assert.equal(cfMarch.operating.total, '0')
	// Investing = -6,000 buy + 4,200 sale proceeds = -1,800.
	assert.equal(cfMarch.investing.total, '-180000')
	assert.equal(cfMarch.netChange, '-180000')

	// Debt extinguishment at a gain: draw loan +5,000, settle for 4,600 (+400 gain) -> Financing = +400, Operating = 0.
	await post('2026-04-01', [line('cash', '500000'), line('loan', '-500000')])
	await post('2026-04-15', [line('loan', '500000'), line('cash', '-460000'), line('gain-disposal', '-40000')])
	const cfApril = await owner.call('get_cash_flow', { from: '2026-04-01', to: '2026-04-30' })
	assert.equal(cfApril.operating.total, '0')
	assert.equal(cfApril.financing.total, '40000')
	assert.equal(cfApril.netChange, '40000')
})

test('Expired invites remain visible and renewable, and email-only invite join rejects a taken email', async (t) => {
	const { url, storage, owner } = await books(t)
	// Insert an expired unopened invite directly into local D1.
	const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	const expiredGrantId = 'expired-grant-1'
	try {
		db.prepare(`INSERT INTO access_grants (id, kind, name, role, token_hash, granted_by, granted_at) VALUES (?, 'person', 'Expired Invite User', 'bookkeeper', '1111111111111111111111111111111111111111111111111111111111111111', 'root', '2020-01-01T00:00:00.000Z')`).run(expiredGrantId)
		db.prepare(`INSERT INTO verifications (id, type, target, code_hash, grant_id, email, created_at, created_by, expires_at) VALUES ('expired-ver-1', 'invite', ?, '2222222222222222222222222222222222222222222222222222222222222222', ?, 'expired@example.com', '2020-01-01T00:00:00.000Z', 'root', '2020-01-08T00:00:00.000Z')`).run('grant:' + expiredGrantId, expiredGrantId)
	} finally {
		db.close()
	}

	const listed = await owner.call('list_access')
	const expiredInvite = listed.invites.find((inv) => inv.grantId === expiredGrantId)
	assert.ok(expiredInvite, 'Expired unopened invite should stay in list_access().invites')
	assert.equal(expiredInvite.expired, true)
	assert.equal(expiredInvite.email, 'expired@example.com')

	// change_role succeeds atomically on the expired invite and issues a fresh link.
	const replaced = await owner.call('change_role', { grantId: expiredGrantId, role: 'accountant' })
	assert.equal(replaced.grant.role, 'accountant')
	assert.ok(replaced.invite?.link)
	const after = await owner.call('list_access')
	assert.ok(after.grants.find((g) => g.id === expiredGrantId)?.revokedAt)
	const freshInvite = after.invites.find((inv) => inv.grantId === replaced.grant.id)
	assert.equal(freshInvite?.expired, false)

	// Email-only join race: send invite code, then another person claims the same email before verify.
	const joinCode = replaced.invite.link.split('/').pop()
	const sendCode = await fetch(url + '/ledger/auth/invite/code', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: url },
		body: JSON.stringify({ code: joinCode, name: 'Expired Invite User' }),
	})
	assert.equal(sendCode.status, 200)
	const db2 = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	let codeText = ''
	try {
		const mail = db2.prepare("SELECT body FROM test_mail WHERE recipient = 'expired@example.com' ORDER BY id DESC LIMIT 1").get()
		codeText = mail.body.match(/\b([A-Z2-9]{4}-[A-Z2-9]{4})\b/)?.[1] ?? ''
		assert.ok(codeText, 'Expected 8-char email code in test_mail: ' + mail.body)
		db2.prepare("INSERT INTO people (id, name, email, created_at, created_by) VALUES ('racer-person', 'Racer', 'expired@example.com', '2026-01-01T00:00:00.000Z', 'root')").run()
	} finally {
		db2.close()
	}
	const verify = await fetch(url + '/ledger/auth/invite/code/verify', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: url },
		body: JSON.stringify({ code: joinCode, name: 'Expired Invite User', emailCode: codeText }),
	})
	assert.equal(verify.status, 404)
	const db3 = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	try {
		assert.equal(db3.prepare('SELECT COUNT(*) AS n FROM people WHERE email IS NULL').get().n, 0)
	} finally {
		db3.close()
	}
})

test('statementRowsBetween slices large card CSVs by postDate when mapped', () => {
	const lines = ['Transaction Date,Post Date,Description,Amount']
	lines.push('2026-01-31,2026-02-01,Cross-period dinner,-50.00')
	lines.push('2026-02-28,2026-03-01,Next-period hotel,-120.00')
	for (let i = 0; i < 1050; i++) lines.push(`2026-01-15,2026-01-16,Filler ${i},-1.00`)
	const bigCsv = lines.join('\n') + '\n'
	const mapping = { date: 'Transaction Date', postDate: 'Post Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
	const feb = statementRowsBetween(bigCsv, mapping, { from: '2026-02-01', through: '2026-02-28' })
	assert.deepEqual(feb.rowNumbers, [2])
	assert.match(feb.csv, /Cross-period dinner/)
	assert.doesNotMatch(feb.csv, /Next-period hotel/)
})

test('compareWith P&L and Balance Sheet columns include multi-step and classified subtotals', async (t) => {
	const { owner, post } = await books(t)
	await owner.call('configure_books', {
		accounts: [
			account('cash', 'Checking', 'asset', 'debit', { section: 'cash' }),
			account('equipment', 'Equipment', 'asset', 'debit', { section: 'noncurrent' }),
			account('loan', 'Bank Loan', 'liability', 'credit', { section: 'noncurrent' }),
			account('sales', 'Sales', 'revenue', 'credit', { section: 'operating' }),
			account('materials', 'Materials', 'expense', 'debit', { section: 'cost_of_sales' }),
			account('rent', 'Rent', 'expense', 'debit', { section: 'operating' }),
			account('interest-income', 'Interest Income', 'revenue', 'credit', { section: 'other' }),
			account('interest', 'Interest Expense', 'expense', 'debit', { section: 'other' }),
		],
	})
	await post('2026-01-10', [line('cash', '100000'), line('sales', '-100000')])
	await post('2026-01-12', [line('materials', '40000'), line('cash', '-40000')])
	await post('2026-01-15', [line('rent', '20000'), line('cash', '-20000')])
	await post('2026-01-20', [line('equipment', '30000'), line('loan', '-30000')])
	await post('2026-02-10', [line('cash', '150000'), line('sales', '-150000')])
	await post('2026-02-12', [line('materials', '50000'), line('cash', '-50000')])
	await post('2026-02-15', [line('cash', '2000'), line('interest-income', '-2000')])
	await post('2026-02-18', [line('interest', '1000'), line('cash', '-1000')])

	const pnl = await owner.call('get_profit_and_loss', {
		from: '2026-02-01', to: '2026-02-28',
		compareWith: [{ from: '2026-01-01', to: '2026-01-31' }],
		difference: true,
	})
	assert.equal(pnl.columns[0].grossProfit, '100000')
	assert.equal(pnl.columns[0].operatingIncome, '100000')
	assert.equal(pnl.columns[0].otherIncome, '2000')
	assert.equal(pnl.columns[0].otherExpenses, '1000')
	assert.equal(pnl.columns[1].grossProfit, '60000')
	assert.equal(pnl.columns[1].operatingIncome, '40000')
	assert.equal(pnl.columns[2].grossProfit, '40000')
	assert.equal(pnl.columns[2].operatingIncome, '60000')

	const bs = await owner.call('get_balance_sheet', {
		asOf: '2026-02-28',
		compareWith: ['2026-01-31'],
		difference: true,
	})
	assert.equal(bs.columns[0].cash, '141000')
	assert.equal(bs.columns[0].currentAssets, '141000')
	assert.equal(bs.columns[0].noncurrentAssets, '30000')
	assert.equal(bs.columns[0].noncurrentLiabilities, '30000')
	assert.equal(bs.columns[1].cash, '40000')
	assert.equal(bs.columns[2].cash, '101000')
	assert.equal(bs.columns[2].currentAssets, '101000')
})

test('Receivables and payables aging report pre-issue and pre-bill payments as prepayments instead of unlinkedBalance', async (t) => {
	const { owner, contact, invoice } = await books(t)
	const cust = await contact('Retainer Customer')
	const supp = await contact('Deposit Supplier')
	const inv = await invoice(cust, 'INV-PRE', '2026-05-15', [{ description: 'Retainer', revenueAccountId: 'sales', unitPrice: '100000' }])
	await owner.call('record_invoice_payment', {
		invoiceId: inv.id, amount: '40000', postingDate: '2026-05-10', accountId: 'cash', idempotencyKey: 'pre-inv-pay',
	})
	const billDraft = await owner.call('save_bill', {
		contactId: supp, number: 'BILL-PRE', billDate: '2026-05-15',
		lines: [{ description: 'Deposit', accountId: 'materials', unitPrice: '60000' }],
	})
	const bill = await owner.call('approve_bill', { billId: billDraft.id })
	await owner.call('record_bill_payment', {
		billId: bill.id, amount: '25000', postingDate: '2026-05-10', accountId: 'cash', idempotencyKey: 'pre-bill-pay',
	})

	const ar = await owner.call('get_receivables_aging', { asOf: '2026-05-12' })
	assert.equal(ar.invoices.length, 0)
	assert.equal(ar.unlinkedBalance, '0')
	assert.equal(ar.prepaymentsTotal, '40000')
	assert.deepEqual(ar.prepayments.map(({ number, issueDate, amount }) => [number, issueDate, amount]), [['INV-PRE', '2026-05-15', '40000']])

	const ap = await owner.call('get_payables_aging', { asOf: '2026-05-12' })
	assert.equal(ap.bills.length, 0)
	assert.equal(ap.unlinkedBalance, '0')
	assert.equal(ap.prepaymentsTotal, '25000')
	assert.deepEqual(ap.prepayments.map(({ number, billDate, amount }) => [number, billDate, amount]), [['BILL-PRE', '2026-05-15', '25000']])
})

test('Database triggers enforce invoice credit caps, dual-control close overrides, and reconciliation segregation', async (t) => {
	const { storage, owner, contact, invoice, post } = await books(t)
	const { grant: accountant } = await owner.call('grant_access', { kind: 'agent', name: 'Review Accountant', role: 'accountant' })
	await owner.call('configure_books', {
		accounts: [
			account('sales-tax-2', 'Sales Tax 2', 'liability', 'credit', { section: 'current' }),
		],
	})
	const cust = await contact('Credit Cap Customer')
	const inv = await invoice(cust, 'INV-CAP', '2026-01-10', [
		{ description: 'Goods', revenueAccountId: 'sales', unitPrice: '10000', taxAmount: '1000' },
	])

	// Changing books.taxPayableAccountId after issue still credits the original sales-tax account.
	await owner.call('configure_books', { taxPayableAccountId: 'sales-tax-2' })
	const cred = await owner.call('credit_invoice', {
		invoiceId: inv.id, amount: '6000', taxAmount: '600', postingDate: '2026-01-12', reason: 'Partial return', idempotencyKey: 'cap-cred-1',
	})
	const credEntry = await owner.call('get_journal_entry', { entryId: cred.journalEntryId })
	assert.ok(credEntry.lines.some((l) => l.accountId === 'sales-tax' && l.amount === '600'))
	assert.ok(!credEntry.lines.some((l) => l.accountId === 'sales-tax-2'))
	// Further tax credit exceeding 1000 is refused even though total balance due (4400) could absorb it.
	await owner.refused('credit_invoice', {
		invoiceId: inv.id, amount: '1000', taxAmount: '500', postingDate: '2026-01-13', reason: 'Too much tax', idempotencyKey: 'cap-cred-tax-over',
	}, /more than the tax/)

	// Direct SQL bypass attempts are blocked by migration 0024 triggers.
	await owner.call('configure_books', { dualControl: true })
	await post('2026-01-15', [line('cash', '5000'), line('capital', '-5000')], { memo: 'Capital' })
	const stmt = await owner.call('record_statement_balance', {
		accountId: 'cash', statementDate: '2026-01-31', closingBalance: '5000',
	})
	const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	try {
		const now = new Date().toISOString()
		// 1a. Invoice credit subtotal cap trigger: trying to credit 4200 net (6000+4200=10200 > 10000) while balance due stays 200 >= 0.
		db.prepare(`INSERT INTO journal_entries (id, posting_date, memo, idempotency_key, request_hash, recorded_at, source_type, source_id, posted_by) VALUES ('raw-sub', '2026-01-14', 'Raw sub', 'raw-sub', 'h1', ?, 'invoice_credit', ?, 'root')`).run(now, inv.id)
		db.prepare(`INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount, source_type, source_id) VALUES ('rl-1', 'raw-sub', 1, 'sales', 4200, 'invoice_credit', ?), ('rl-2', 'raw-sub', 2, 'receivables', -4200, 'invoice', ?)`).run(inv.id, inv.id)
		assert.throws(() => db.prepare(`UPDATE journal_entries SET posted = 1, sequence = 999 WHERE id = 'raw-sub'`).run(), /invoice_credit_subtotal_exceeded/)

		// 1b. Invoice credit tax cap trigger: trying to credit 500 tax (600+500=1100 > 1000) while balance due stays >= 0.
		db.prepare(`INSERT INTO journal_entries (id, posting_date, memo, idempotency_key, request_hash, recorded_at, source_type, source_id, posted_by) VALUES ('raw-tax', '2026-01-14', 'Raw tax', 'raw-tax', 'h2', ?, 'invoice_credit', ?, 'root')`).run(now, inv.id)
		db.prepare(`INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount, source_type, source_id) VALUES ('rl-3', 'raw-tax', 1, 'sales-tax', 500, 'invoice_credit', ?), ('rl-4', 'raw-tax', 2, 'receivables', -500, 'invoice', ?)`).run(inv.id, inv.id)
		assert.throws(() => db.prepare(`UPDATE journal_entries SET posted = 1, sequence = 999 WHERE id = 'raw-tax'`).run(), /invoice_credit_tax_exceeded/)

		// 2. Dual-control period close override trigger: accountant cannot insert a close with non-review failed check.
		assert.throws(() => db.prepare(`
			INSERT INTO period_closes (id, period_end, closed_at, closed_by, note, checks, snapshot)
			VALUES ('raw-close', '2026-01-31', ?, ?, 'Override attempt', '[{"check":"draft_invoices","passed":false,"count":1,"amount":"0"}]', '{}')
		`).run(now, accountant.id), /close_dual_control_owner_required/)

		// 3. Dual-control reconciliation segregation trigger: root posted to cash in Jan 2026 so root cannot complete reconciliation.
		const cashLine = db.prepare(`SELECT l.id FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.posted = 1 AND l.account_id = 'cash'`).all()
		const lastSeq = db.prepare(`SELECT MAX(sequence) AS s FROM journal_entries WHERE posted = 1`).get().s
		assert.throws(() => db.prepare(`
			INSERT INTO bank_reconciliations (id, account_id, through_date, statement_balance_id, statement_balance, ledger_balance, line_count, row_count, last_sequence, last_row_id, last_duplicate_id, outstanding, result, completed_at, completed_by)
			VALUES ('raw-rec', 'cash', '2026-01-31', ?, 5000, 5000, ?, 0, ?, 0, 0, '[]', '{}', ?, 'root')
		`).run(stmt.id, cashLine.length, lastSeq, now), /reconciliation_dual_control_poster/)
	} finally {
		db.close()
	}
})

test('D1 statement counts stay within Workers Free limits on 5-row bank import and cash-basis year-end export', async (t) => {
	let lastStatements = 0
	const realFetch = globalThis.fetch
	t.after(() => { globalThis.fetch = realFetch })
	const { url } = await startWorker(t, { script: 'test/count-queries.ts' })
	const owner = await connect(t, url, agentToken)
	globalThis.fetch = async (...args) => {
		const response = await realFetch(...args)
		const count = response.headers.get('X-D1-Statements')
		if (count !== null) lastStatements = Number(count)
		return response
	}
	await owner.call('configure_books', {
		name: 'Perf Books',
		currency: 'USD',
		timeZone: 'America/New_York',
		receivableAccountId: 'ar',
		payableAccountId: 'ap',
		customerCreditAccountId: 'cust-credits',
		taxPayableAccountId: 'tax-payable',
		accounts: [
			account('cash', 'Checking', 'asset', 'debit', { section: 'cash', reconcile: true, reconcileFrom: '2025-01-01', reconcileOpeningBalance: '0' }),
			account('ar', 'Receivables', 'asset', 'debit', { section: 'current' }),
			account('ap', 'Payables', 'liability', 'credit', { section: 'current' }),
			account('cust-credits', 'Customer Credits', 'liability', 'credit', { section: 'current' }),
			account('tax-payable', 'Tax Payable', 'liability', 'credit', { section: 'current' }),
			account('sales', 'Sales', 'revenue', 'credit', { section: 'operating' }),
			account('software', 'Software', 'expense', 'debit', { section: 'operating' }),
			account('office', 'Office', 'expense', 'debit', { section: 'operating' }),
		],
	})
	const cust = await owner.call('save_contact', { name: 'Perf Customer' })
	const supp = await owner.call('save_contact', { name: 'Perf Supplier', tax: { registrationNumber: '12-3456789' } })
	await owner.call('upsert_accounting_scenario', {
		id: 'cloud-rule', expectedRevision: 0, title: 'Cloud to software',
		rule: 'Cloud charges go to software.', confirmedBy: 'Owner', confirmedOn: '2025-01-01',
		checks: [{ label: 'Cloud', kind: 'statement_rule', accountId: 'cash', match: { descriptionIncludes: ['cloud'] }, allowedAccountIds: ['software'], minRows: 1 }],
	})
	const csv = [
		'Date,Description,Amount',
		'2025-02-01,Cloud Sub,-100.00',
		'2025-02-02,Office Paper,-50.00',
		'2025-02-03,Office Pens,-25.00',
		'2025-02-04,Office Ink,-30.00',
		'2025-02-05,Client Wire,500.00',
	].join('\n')
	const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
	lastStatements = 0
	await owner.call('import_bank_csv', {
		mode: 'post', accountId: 'cash', csv, mapping,
		rows: [
			{ rowNumber: 2, offsetAccountId: 'software', contactId: supp.id },
			{ rowNumber: 3, offsetAccountId: 'office', contactId: supp.id },
			{ rowNumber: 4, offsetAccountId: 'office', contactId: supp.id },
			{ rowNumber: 5, offsetAccountId: 'office', contactId: supp.id },
			{ rowNumber: 6, offsetAccountId: 'sales', contactId: cust.id },
		],
	})
	const importStatements = lastStatements
	assert.ok(importStatements <= 45, `5-row import_bank_csv post used ${importStatements} D1 statements (expected <= 45)`)

	// Cash-basis reports for 2025 stay unaffected by 2026 invoices/payments and year-end export stays <= 45 statements.
	const inv2025 = await owner.call('save_invoice', {
		contactId: cust.id, number: 'INV-2025', issueDate: '2025-06-01',
		lines: [{ description: 'Work', revenueAccountId: 'sales', unitPrice: '40000' }],
	})
	await owner.call('issue_invoice', { invoiceId: inv2025.id })
	await owner.call('record_invoice_payment', {
		invoiceId: inv2025.id, amount: '40000', postingDate: '2025-06-15', accountId: 'cash', idempotencyKey: 'p-2025',
	})
	const pnl2025Before = await owner.call('get_profit_and_loss', { from: '2025-01-01', to: '2025-12-31', basis: 'cash' })
	const inv2026 = await owner.call('save_invoice', {
		contactId: cust.id, number: 'INV-2026', issueDate: '2026-03-01',
		lines: [{ description: 'Future', revenueAccountId: 'sales', unitPrice: '90000' }],
	})
	await owner.call('issue_invoice', { invoiceId: inv2026.id })
	await owner.call('record_invoice_payment', {
		invoiceId: inv2026.id, amount: '90000', postingDate: '2026-03-10', accountId: 'cash', idempotencyKey: 'p-2026',
	})
	const pnl2025After = await owner.call('get_profit_and_loss', { from: '2025-01-01', to: '2025-12-31', basis: 'cash' })
	assert.deepEqual(pnl2025After.netProfit, pnl2025Before.netProfit)

	lastStatements = 0
	await owner.call('export_year_end_package', { fiscalYear: 2025, basis: 'cash', threshold: '60000' })
	const exportStatements = lastStatements
	t.diagnostic(`5-row import_bank_csv post: ${importStatements} D1 statements; cash-basis export_year_end_package: ${exportStatements} D1 statements`)
	assert.ok(exportStatements <= 45, `cash-basis export_year_end_package used ${exportStatements} D1 statements (expected <= 45)`)
})

test('configure_books rejects reconcileOpeningBalance without reconcileFrom and reconcile_account deduplicates repeated warning codes', async (t) => {
	const { owner, post } = await books(t)
	await owner.refused('configure_books', {
		accounts: [account('cash', 'Checking', 'asset', 'debit', { reconcile: true, reconcileOpeningBalance: '10000' })],
	}, /Give reconcileFrom with reconcileOpeningBalance/)

	// Create 3 unlinked entries of the same amount on the same day -> 3 possible_duplicate warnings.
	await post('2026-01-10', [line('cash', '2500'), line('sales', '-2500')], { memo: 'Deposit 1' })
	await post('2026-01-10', [line('cash', '2500'), line('sales', '-2500')], { memo: 'Deposit 2' })
	await post('2026-01-10', [line('cash', '2500'), line('sales', '-2500')], { memo: 'Deposit 3' })
	await owner.call('record_statement_balance', {
		accountId: 'cash', statementDate: '2026-01-31', closingBalance: '0',
	})
	await owner.refused('reconcile_account', {
		accountId: 'cash', through: '2026-01-31', complete: true,
	}, /possible_duplicate \(3\)/)
})

test('Rulebook check keys, severities, inactive checks, legacy close records, and item acknowledgments', async (t) => {
	const { url, storage, owner, post } = await books(t, { dualControl: true })
	const acc1Grant = await owner.call('grant_access', { name: 'Accountant One', kind: 'person', role: 'accountant' })
	const acc2Grant = await owner.call('grant_access', { name: 'Accountant Two', kind: 'person', role: 'accountant' })
	const acc1 = await connect(t, url, acc1Grant.token)
	const acc2 = await connect(t, url, acc2Grant.token)

	// Duplicate keys within a scenario are refused.
	await owner.refused('upsert_accounting_scenario', {
		id: 'dup-keys', expectedRevision: 0, title: 'Duplicate keys',
		checks: [
			{ key: 'same', kind: 'account_balance', accountId: 'cash', asOf: '2026-01-31', expected: '0' },
			{ key: 'same', kind: 'account_balance', accountId: 'sales', asOf: '2026-01-31', expected: '0' },
		],
	}, /Duplicate check key/)

	// Import a row as acc1 that violates a review-severity statement_rule, plus an inactive check and an info check.
	const csv = 'Date,Description,Amount\n2026-01-15,Cloud Host,-400.00\n'
	const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
	const imported = await acc1.call('import_bank_csv', {
		mode: 'post', accountId: 'cash', csv, mapping,
		rows: [{ rowNumber: 2, offsetAccountId: 'materials' }],
	})
	assert.equal(imported.rows[0].status, 'posted')
	const rowEntryId = imported.rows[0].journalEntryId
	await acc2.call('record_statement_balance', { accountId: 'cash', statementDate: '2026-01-31', periodStart: '2026-01-01', openingBalance: '0', closingBalance: '-40000' })
	await acc2.call('reconcile_account', { accountId: 'cash', through: '2026-01-31', complete: true })

	await owner.call('upsert_accounting_scenario', {
		id: 'close-controls', expectedRevision: 0, title: 'Close controls',
		rule: 'Cloud charges normally go to rent.', confirmedBy: 'Owner', confirmedOn: '2026-01-31',
		checks: [
			{
				key: 'cloud-coding', severity: 'review', kind: 'statement_rule', accountId: 'cash',
				match: { descriptionIncludes: ['cloud'] }, allowedAccountIds: ['rent'],
			},
			{
				key: 'disabled-check', severity: 'blocking', active: false, kind: 'account_balance',
				accountId: 'cash', asOf: '2026-01-31', expected: '999999',
			},
			{
				key: 'info-note', severity: 'info', kind: 'account_balance',
				accountId: 'cash', asOf: '2026-01-31', expected: '0',
			},
		],
	})

	// Preview close: blocking passes (disabled check skipped), review fails with 1 item, info fails without blocking.
	const beforeAck = (await owner.call('get_close_status', { periodEnd: '2026-01-31' })).review
	assert.equal(beforeAck.checksPass, true)
	assert.equal(beforeAck.acknowledgedChecksPass, false)
	assert.equal(beforeAck.infoChecksPass, false)
	assert.equal(beforeAck.reviewChecksPass, beforeAck.infoChecksPass)
	const reviewCheck = beforeAck.checks.find(({ check }) => check === 'review_items')
	assert.equal(reviewCheck.severity, 'review')
	assert.equal(reviewCheck.passed, false)
	assert.equal(reviewCheck.count, 1)
	assert.equal(reviewCheck.items.length, 1)
	const itemKey = reviewCheck.items[0].key
	assert.match(itemKey, /^close-controls\/cloud-coding\/row:/)
	assert.equal(reviewCheck.items[0].acknowledged, false)
	assert.equal(reviewCheck.items[0].stale, false)

	// acceptFailedChecks NEVER bypasses review_items, even for an owner.
	await owner.refused('close_period', {
		periodEnd: '2026-01-31', acceptFailedChecks: true, note: 'Trying to skip review items',
	}, /review items need a current acknowledgment/)

	// Unknown item key is refused, and note < 10 chars is refused.
	await acc2.refused('acknowledge_close_items', {
		periodEnd: '2026-01-31', items: [{ key: 'close-controls/cloud-coding/row:nonexistent', note: 'This key does not exist in review.' }],
	}, /not current review items/)
	await acc2.refused('acknowledge_close_items', {
		periodEnd: '2026-01-31', items: [{ key: itemKey, note: 'Too short' }],
	}, /at least 10 characters/)

	// Dual control: acc1 posted the entry, so acc1 cannot acknowledge its review item; acc2 can.
	await acc1.refused('acknowledge_close_items', {
		periodEnd: '2026-01-31', items: [{ key: itemKey, note: 'One-off hardware setup booked to office supplies.' }],
	}, /dual control.*cannot acknowledge/i)
	const acked = await acc2.call('acknowledge_close_items', {
		periodEnd: '2026-01-31', items: [{ key: itemKey, note: 'One-off hardware setup booked to office supplies.' }],
	})
	assert.deepEqual(acked.remainingUnacknowledged, [])

	// Now review_items passes and close succeeds (even with failing info check).
	const afterAck = (await owner.call('get_close_status', { periodEnd: '2026-01-31' })).review
	assert.equal(afterAck.checksPass, true)
	assert.equal(afterAck.acknowledgedChecksPass, true)
	assert.equal(afterAck.infoChecksPass, false)
	const closed = await acc2.call('close_period', { periodEnd: '2026-01-31' })
	const closedReview = closed.checks.find(({ check }) => check === 'review_items')
	assert.equal(closedReview.passed, true)
	assert.equal(closedReview.items[0].acknowledgment.note, 'One-off hardware setup booked to office supplies.')

	// Reopen preserves acknowledgments: re-closing immediately reuses the matching fingerprint.
	await owner.call('reopen_period', { periodEnd: '2026-01-31', reason: 'Inspecting partial reclass' })
	const reopenedStatus = (await owner.call('get_close_status', { periodEnd: '2026-01-31' })).review
	assert.equal(reopenedStatus.acknowledgedChecksPass, true)

	// A partial reclass changes the item's counterparts -> fingerprint changes -> acknowledgment becomes stale!
	const partial = await post('2026-01-20', [line('rent', '10000'), line('materials', '-10000')], {
		memo: 'Partial reclass to rent', source: { type: 'reclass', id: rowEntryId },
	})
	await acc2.call('review_journal_entries', { entryIds: [partial.id], note: 'Reviewed partial reclass' })
	const staleStatus = (await owner.call('get_close_status', { periodEnd: '2026-01-31' })).review
	assert.equal(staleStatus.acknowledgedChecksPass, false)
	const staleItem = staleStatus.checks.find(({ check }) => check === 'review_items').items[0]
	assert.equal(staleItem.acknowledged, false)
	assert.equal(staleItem.stale, true)
	await owner.refused('close_period', { periodEnd: '2026-01-31' }, /review items need a current acknowledgment/)

	// Re-acknowledging replaces the stale acknowledgment and allows close.
	await acc2.call('acknowledge_close_items', {
		periodEnd: '2026-01-31', items: [{ key: itemKey, note: 'Remaining 300 USD confirmed as office supplies after partial reclass.' }],
	})
	const reclosed = await acc2.call('close_period', { periodEnd: '2026-01-31' })
	assert.equal(reclosed.checks.find(({ check }) => check === 'review_items').passed, true)

	// Direct SQLite checks: close_acknowledgments refuses UPDATE and DELETE; legacy close records normalize severity.
	const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	try {
		assert.throws(() => db.prepare("UPDATE close_acknowledgments SET note = 'edited note text'").run(), /close_acknowledgment_fixed/)
		assert.throws(() => db.prepare('DELETE FROM close_acknowledgments').run(), /close_acknowledgment_fixed/)
		// Insert a legacy close record shape (no severity, review: true on documents_verified) into a closed period row via trigger-free check:
		// Test via a reopened legacy record inserted before 2026-01-31 (we'll insert for 2025-12-31 using SQLite? No, period_close_insert blocks <= closedThrough;
		// instead verify directly on a fresh period_end 2025-11-30 before any close, or verify trigger blocks unacknowledged review check!).
		assert.throws(() => db.prepare(`
			INSERT INTO period_closes (id, period_end, closed_at, closed_by, note, checks, snapshot)
			VALUES ('bad-review-close', '2026-02-28', '2026-03-01T00:00:00.000Z', 'root', NULL,
				'[{"check":"review_items","severity":"review","passed":false,"count":1,"amount":"0"}]',
				'{"currency":"USD","periodStart":"2026-02-01","periodEnd":"2026-02-28","entryCount":0,"periodEntryCount":0,"assets":"0","liabilities":"0","equity":"0","revenue":"0","expenses":"0","netProfit":"0"}')
		`).run(), /close_review_items_unacknowledged/)
		// Insert a legacy-format close record (no severity field, review: true on documents_verified) for 2026-02-28 and confirm get_close_status normalizes it.
		db.prepare(`
			INSERT INTO period_closes (id, period_end, closed_at, closed_by, note, checks, snapshot)
			VALUES ('legacy-close', '2026-02-28', '2026-03-01T00:00:00.000Z', 'root', NULL,
				'[{"check":"journal_balances","passed":true,"count":0,"amount":"0"},{"check":"documents_verified","review":true,"passed":false,"count":1,"amount":"0","documentIds":["doc_1"]}]',
				'{"currency":"USD","periodStart":"2026-02-01","periodEnd":"2026-02-28","entryCount":0,"periodEntryCount":0,"assets":"0","liabilities":"0","equity":"0","revenue":"0","expenses":"0","netProfit":"0"}')
		`).run()
	} finally {
		db.close()
	}
	const afterLegacy = await owner.call('get_close_status')
	const legacy = afterLegacy.closes.find(({ id }) => id === 'legacy-close')
	assert.equal(legacy.checks.find(({ check }) => check === 'journal_balances').severity, 'blocking')
	assert.equal(legacy.checks.find(({ check }) => check === 'documents_verified').severity, 'info')
})

test('Shared statement match: payeeKey fixtures and predicate-vs-SQL parity', async () => {
	// Payee key fixtures: clean-up + first three words.
	const payeeCases = [
		['FIGMA INC #4821 SAN FRANCISCO CA', 'figma inc san'],
		['FIGMA*2K4L89M0 SUBSCRIPTION', 'figma subscription'],
		['SQ *BLUE BOTTLE COFFEE #412 SF CA', 'sq blue bottle'],
		['SQ *TARTINE BAKERY SF', 'sq tartine bakery'],
		['PAYPAL *GITHUB INC 4029357733', 'paypal github inc'],
		['1PASSWORD.COM 2026-01-15', '1password com'],
		['  INTEREST   PAYMENT  ', 'interest payment'],
		['12345 67890', '12345 67890'],
	]
	for (const [description, expected] of payeeCases) {
		assert.equal(payeeKey(description), expected, `payeeKey(${JSON.stringify(description)})`)
	}

	// Empty match and non-narrowing direction: 'any' alone are refused.
	assert.throws(() => statementMatchSchema.parse({}))
	assert.throws(() => statementMatchSchema.parse({ direction: 'any' }))
	assert.throws(() => statementMatchSchema.parse({ any: [{ direction: 'any' }] }))

	// Fixture table in in-memory SQLite to verify predicate and SQL match the exact same rows.
	const db = new DatabaseSync(':memory:')
	db.exec(`
		CREATE TABLE bank_import_rows (
			id INTEGER PRIMARY KEY,
			bank_date TEXT NOT NULL,
			description TEXT NOT NULL,
			amount TEXT NOT NULL
		) STRICT;
	`)
	const fixtures = [
		{ id: 1, bankDate: '2026-01-31', description: 'INTEREST PAYMENT', amount: '245' },
		{ id: 2, bankDate: '2026-02-28', description: 'INTEREST PAYMENT', amount: '310' },
		{ id: 3, bankDate: '2024-02-28', description: 'INTEREST PAYMENT', amount: '200' },
		{ id: 4, bankDate: '2024-02-29', description: 'INTEREST PAYMENT', amount: '215' },
		{ id: 5, bankDate: '2026-04-30', description: 'Monthly Rent ACH', amount: '-250000' },
		{ id: 6, bankDate: '2026-01-10', description: 'FIGMA INC #4821', amount: '-1500' },
		{ id: 7, bankDate: '2026-01-12', description: 'FIGMA REFUND #9912', amount: '1500' },
		{ id: 8, bankDate: '2026-01-15', description: 'SQ *BLUE BOTTLE COFFEE #412', amount: '-650' },
		{ id: 9, bankDate: '2026-01-16', description: 'SQ *TARTINE BAKERY SF', amount: '-1450' },
		{ id: 10, bankDate: '2026-02-05', description: 'Client Wire Acme', amount: '500000' },
		{ id: 11, bankDate: '2026-03-01', description: 'FIGMA INC #7777', amount: '-1500' },
	]
	const ins = db.prepare('INSERT INTO bank_import_rows (id, bank_date, description, amount) VALUES (?, ?, ?, ?)')
	for (const row of fixtures) ins.run(row.id, row.bankDate, row.description, row.amount)

	const matchSpecs = [
		{ name: 'includes + excludes', match: { descriptionIncludes: ['figma'], descriptionExcludes: ['refund'] }, expect: [6, 11] },
		{ name: 'direction in + amount max', match: { direction: 'in', amount: { max: '500' } }, expect: [1, 2, 3, 4] },
		{ name: 'direction out + amount equals', match: { direction: 'out', amount: { equals: '1500' } }, expect: [6, 11] },
		{ name: 'amount min + max', match: { amount: { min: '600', max: '2000' } }, expect: [6, 7, 8, 9, 11] },
		{ name: 'dayOfMonth 31 handles short months and leap year', match: { dayOfMonth: { from: 31, to: 31 } }, expect: [1, 2, 4, 5] },
		{ name: 'dayOfMonth range', match: { dayOfMonth: { from: 10, to: 15 } }, expect: [6, 7, 8] },
		{ name: 'payeeKeys exact vs prefix', match: { payeeKeys: ['sq blue bottle', 'figma inc'] }, expect: [6, 8, 11] },
		{ name: 'from/to date bounds', match: { descriptionIncludes: ['figma'], from: '2026-01-01', to: '2026-01-31' }, expect: [6, 7] },
		{ name: 'sources csv matches', match: { sources: ['csv'], direction: 'in', amount: { min: '100000' } }, expect: [10] },
		{ name: 'sources other plugin matches none', match: { sources: ['plugin:mercury'], direction: 'in' }, expect: [] },
		{
			name: 'top-level AND any groups',
			match: {
				direction: 'out',
				any: [
					{ payeeKeys: ['sq blue bottle'] },
					{ descriptionIncludes: ['rent'], amount: { min: '100000' } },
				],
			},
			expect: [5, 8],
		},
	]

	for (const { name, match, expect } of matchSpecs) {
		const parsed = statementMatchSchema.parse(match)
		const jsIds = fixtures.filter((row) => matchStatementRow(parsed, { ...row, source: 'csv' })).map((row) => row.id)
		const compiled = compileStatementMatchSql(parsed, 'row', 1)
		const sqlRows = db.prepare(`SELECT row.id, row.bank_date AS bankDate, row.description, row.amount FROM bank_import_rows AS row WHERE ${compiled.sql} ORDER BY row.id`)
			.all(...compiled.params)
		const refinedSqlIds = (compiled.needsPayeeRefinement
			? sqlRows.filter((row) => matchStatementRow(parsed, { ...row, source: 'csv' }))
			: sqlRows
		).map((row) => row.id)
		assert.deepEqual(jsIds, expect, `${name} (JS)`)
		assert.deepEqual(refinedSqlIds, expect, `${name} (SQL${compiled.needsPayeeRefinement ? '+refine' : ''})`)
	}
	db.close()
})

test('statement_rule supports accountIds, descriptionExcludes, payeeKeys, direction, amount, and dayOfMonth end-to-end', async (t) => {
	const { owner } = await books(t)
	await owner.call('configure_books', {
		accounts: [account('card', 'Business Card', 'liability', 'credit')],
	})
	const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
	const cashCsv = [
		'Date,Description,Amount',
		'2026-01-31,Interest Credit,2.50',
		'2026-01-15,FIGMA INC #100,-15.00',
		'2026-01-20,FIGMA REFUND #100,15.00',
	].join('\n')
	const cardCsv = [
		'Date,Description,Amount',
		'2026-01-18,FIGMA INC #200,-15.00',
	].join('\n')
	await owner.call('import_bank_csv', {
		mode: 'post', accountId: 'cash', csv: cashCsv, mapping,
		rows: [
			{ rowNumber: 2, offsetAccountId: 'interest-income' },
			{ rowNumber: 3, offsetAccountId: 'materials' },
			{ rowNumber: 4, offsetAccountId: 'materials' },
		],
	})
	await owner.call('import_bank_csv', {
		mode: 'post', accountId: 'card', csv: cardCsv, mapping,
		rows: [{ rowNumber: 2, offsetAccountId: 'rent' }],
	})
	await owner.call('upsert_accounting_scenario', {
		id: 'rich-rules', expectedRevision: 0, title: 'Richer statement rules',
		rule: 'Small month-end deposits are interest; Figma charges across cash and card go to materials.',
		confirmedBy: 'Owner', confirmedOn: '2026-01-31',
		checks: [
			{
				key: 'small-interest', kind: 'statement_rule', accountId: 'cash',
				match: { direction: 'in', amount: { max: '500' }, dayOfMonth: { from: 31, to: 31 } },
				allowedAccountIds: ['interest-income'], minRows: 1,
			},
			{
				key: 'figma-multi-account', kind: 'statement_rule', accountIds: ['cash', 'card'],
				match: { payeeKeys: ['figma inc'], descriptionExcludes: ['refund'], direction: 'out' },
				allowedAccountIds: ['materials'], minRows: 2,
			},
		],
	})
	const run = await owner.call('run_accounting_scenarios', { id: 'rich-rules' })
	assert.equal(run.results[0].passed, true)
	assert.equal(run.results[0].actual.rows, 1)
	assert.equal(run.results[1].passed, false)
	assert.equal(run.results[1].actual.rows, 2)
	assert.equal(run.results[1].actual.violations, 1)
	assert.equal(run.results[1].actual.violatingRows[0].description, 'FIGMA INC #200')
})

test('Review check kinds, flux, dryRun, acknowledgment staleness, EXPLAIN QUERY PLAN, and 10-check close D1 budget', async (t) => {
	let lastStatements = 0
	const realFetch = globalThis.fetch
	t.after(() => { globalThis.fetch = realFetch })
	const { url, storage } = await startWorker(t, { script: 'test/count-queries.ts' })
	const owner = await connect(t, url, agentToken)
	globalThis.fetch = async (...args) => {
		const response = await realFetch(...args)
		const count = response.headers.get('X-D1-Statements')
		if (count !== null) lastStatements = Number(count)
		return response
	}
	await owner.call('configure_books', {
		name: 'Review Kinds Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
		receivableAccountId: 'receivables', taxPayableAccountId: 'sales-tax', payableAccountId: 'payables',
		customerCreditAccountId: 'customer-credits',
		accounts: [
			...chart,
			account('clearing', 'Stripe Clearing', 'asset', 'debit', { section: 'current' }),
			account('meals', 'Meals', 'expense', 'debit', { section: 'operating' }),
		],
	})
	const acc2Grant = await owner.call('grant_access', { name: 'Reviewer', kind: 'person', role: 'accountant' })
	const acc2 = await connect(t, url, acc2Grant.token)
	const vendor = (await owner.call('save_contact', { name: 'Acme Vendor' })).id
	const post = (postingDate, lines, more = {}) => owner.call('post_journal_entry', {
		postingDate, idempotencyKey: 'rk-' + crypto.randomUUID(), lines, ...more,
	})

	// January baseline: 3 prior entries for Acme Vendor in materials, plus rent, meals, and a clearing cycle that zeroes.
	await post('2026-01-05', [line('cash', '500000'), line('capital', '-500000')], { memo: 'Capital' })
	await post('2026-01-10', [line('materials', '10000'), line('cash', '-10000')], { contactId: vendor, memo: 'Acme 1' })
	await post('2026-01-15', [line('materials', '10000'), line('cash', '-10000')], { contactId: vendor, memo: 'Acme 2' })
	await post('2026-01-20', [line('materials', '10000'), line('cash', '-10000')], { contactId: vendor, memo: 'Acme 3' })
	await post('2026-01-25', [line('rent', '100000'), line('cash', '-100000')], { memo: 'Jan rent' })
	await post('2026-01-26', [line('meals', '50000'), line('cash', '-50000')], { memo: 'Jan meals' })
	await post('2026-01-27', [line('credit-losses', '5000'), line('allowance', '-5000')], { memo: 'Contra asset credit balance' })
	await post('2026-01-28', [line('clearing', '20000'), line('sales', '-20000')], { memo: 'Stripe batch' })
	await post('2026-01-30', [line('cash', '20000'), line('clearing', '-20000')], { memo: 'Stripe payout' })

	// First close (January): flux passes because there is no prior period.
	const starterChecks = [
		{ key: 'large-manual', severity: 'review', kind: 'large_entries', amount: '200000' },
		{ key: 'new-acct', severity: 'review', kind: 'new_counterpart', minRows: 3, lookbackMonths: 12 },
		{ key: 'bad-sign', severity: 'review', kind: 'unusual_balance' },
		{ key: 'stripe-clearing', severity: 'review', kind: 'clearing_account', accountIds: ['clearing'], tolerance: '0', maxAgeDays: 7 },
		{ key: 'rent-flux', severity: 'review', kind: 'flux', scope: { accountIds: ['rent'] }, amount: '10000', percent: 10 },
		{ key: 'meals-flux', severity: 'review', kind: 'flux', scope: { accountIds: ['meals'] }, amount: '20000', percent: 50 },
	]
	// dryRun writes nothing and previews open period items.
	const dry = await owner.call('upsert_accounting_scenario', {
		id: 'month-end-review', expectedRevision: 0, title: 'Month-end review',
		rule: 'Standard review checks.', confirmedBy: 'Owner', confirmedOn: '2026-01-31',
		checks: starterChecks, dryRun: true,
	})
	assert.equal(dry.dryRun, true)
	assert.equal(dry.changedChecks.length, 6)
	assert.equal((await owner.call('list_accounting_scenarios')).scenarios.length, 0)

	// Close January first (so February has a prior period).
	await owner.call('close_period', { periodEnd: '2026-01-31' })

	// February entries triggering EVERY review check kind!
	// 1) Large manual entry (>= 200000) that IS reviewed via journal_entry_reviews -> should NOT flag!
	const reviewedLarge = await post('2026-02-02', [line('equipment', '250000'), line('cash', '-250000')], { memo: 'Reviewed equipment' })
	await acc2.call('review_journal_entries', { entryIds: [reviewedLarge.id], note: 'Approved equipment purchase' })
	// 2) Large manual entry NOT reviewed -> flags large_entries!
	const unreviewedLarge = await post('2026-02-05', [line('equipment', '300000'), line('cash', '-300000')], { memo: 'Unreviewed equipment' })
	// 3) New counterpart: Acme Vendor (3 prior entries in materials) now posts to rent -> flags new_counterpart!
	await post('2026-02-10', [line('rent', '115000'), line('cash', '-115000')], { contactId: vendor, memo: 'Feb rent via Acme' })
	// 4) Meals jumps from 50000 to 84000 (+68% >= 50% and +34000 >= 20000) -> flags meals-flux (while rent +15% >= 10% flags rent-flux)!
	await post('2026-02-12', [line('meals', '84000'), line('cash', '-84000')], { memo: 'Feb team meals' })
	// 5) Unusual balance: cash went negative (credit balance on debit-normal asset), while allowance (contra asset, credit normal) stays valid!
	// 6) Clearing account: debit 15000 on Feb 15 with no payout -> flags clearing_account with open line!
	await post('2026-02-15', [line('clearing', '15000'), line('sales', '-15000')], { memo: 'Pending Stripe payout' })

	// Save the scenario now (plus 4 extra flux/review checks to reach 10 review checks total for the D1 budget test!).
	const tenChecks = [
		...starterChecks,
		{ key: 'materials-flux', severity: 'review', kind: 'flux', scope: { accountIds: ['materials'] }, amount: '100000', percent: 50 },
		{ key: 'sales-flux', severity: 'review', kind: 'flux', scope: { accountIds: ['sales'] }, amount: '100000', percent: 50 },
		{ key: 'interest-flux', severity: 'review', kind: 'flux', scope: { accountIds: ['interest'] }, amount: '10000', percent: 25 },
		{ key: 'large-bank', severity: 'review', kind: 'large_entries', amount: '9999999', sources: ['bank_csv'] },
	]
	await owner.call('upsert_accounting_scenario', {
		id: 'month-end-review', expectedRevision: 0, title: 'Month-end review',
		rule: 'Standard review checks.', confirmedBy: 'Owner', confirmedOn: '2026-02-28',
		checks: tenChecks,
	})

	const febStatus = (await owner.call('get_close_status', { periodEnd: '2026-02-28' })).review
	const rev = febStatus.checks.find(({ check }) => check === 'review_items')
	assert.equal(rev.passed, false)
	const keys = rev.items.map(({ key }) => key)
	assert.ok(keys.includes(`month-end-review/large-manual/entry:${unreviewedLarge.id}`), 'unreviewed large entry flagged')
	assert.ok(!keys.includes(`month-end-review/large-manual/entry:${reviewedLarge.id}`), 'reviewed large entry satisfied')
	assert.ok(keys.includes(`month-end-review/new-acct/contact:${vendor}:account:rent`), 'new counterpart flagged')
	assert.ok(keys.includes('month-end-review/bad-sign/account:cash'), 'negative cash flagged')
	assert.ok(!keys.includes('month-end-review/bad-sign/account:allowance'), 'contra asset allowance passes')
	assert.ok(keys.includes('month-end-review/stripe-clearing/account:clearing'), 'clearing account flagged')
	const clearingItem = rev.items.find(({ key }) => key === 'month-end-review/stripe-clearing/account:clearing')
	assert.equal(clearingItem.lines.length, 1)
	assert.ok(keys.includes('month-end-review/rent-flux/account:rent'), 'rent flux flagged')
	assert.ok(keys.includes('month-end-review/meals-flux/account:meals'), 'meals flux flagged')
	const mealsFlux = rev.items.find(({ key }) => key === 'month-end-review/meals-flux/account:meals')
	assert.equal(mealsFlux.current, '84000')
	assert.equal(mealsFlux.prior, '50000')
	assert.equal(mealsFlux.change, '34000')
	assert.equal(mealsFlux.detail, '+68.0%')

	// Acknowledge all review items as acc2.
	await acc2.call('acknowledge_close_items', {
		periodEnd: '2026-02-28',
		items: rev.items.map(({ key }) => ({ key, note: `Reviewed and explained item ${key} for February close.` })),
	})

	// Changing a flux threshold alone (from 50% to 40%) does NOT make the meals acknowledgment stale!
	await owner.call('upsert_accounting_scenario', {
		id: 'month-end-review', expectedRevision: 1, title: 'Month-end review',
		rule: 'Standard review checks.', confirmedBy: 'Owner', confirmedOn: '2026-02-28',
		checks: tenChecks.map((c) => c.key === 'meals-flux' ? { ...c, percent: 40 } : c),
	})
	const afterThresholdChange = (await owner.call('get_close_status', { periodEnd: '2026-02-28' })).review
	assert.equal(afterThresholdChange.acknowledgedChecksPass, true)

	// Posting a late meals entry changes the item's amount -> meals acknowledgment goes STALE!
	await post('2026-02-27', [line('meals', '5000'), line('cash', '-5000')], { memo: 'Late meals receipt' })
	const afterLate = (await owner.call('get_close_status', { periodEnd: '2026-02-28' })).review
	assert.equal(afterLate.acknowledgedChecksPass, false)
	const staleMeals = afterLate.checks.find(({ check }) => check === 'review_items').items
		.find(({ key }) => key === 'month-end-review/meals-flux/account:meals')
	assert.equal(staleMeals.stale, true)
	// Also cash balance changed, so cash unusual_balance went stale too. Re-acknowledge all unacknowledged items.
	const pending = afterLate.checks.find(({ check }) => check === 'review_items').items.filter((i) => !i.acknowledged)
	await acc2.call('acknowledge_close_items', {
		periodEnd: '2026-02-28',
		items: pending.map(({ key }) => ({ key, note: `Updated acknowledgment after late February receipt for ${key}.` })),
	})

	// Measure D1 statement count of closing February with 10 review checks!
	lastStatements = 0
	const febClosed = await acc2.call('close_period', { periodEnd: '2026-02-28' })
	const closeStatements = lastStatements
	assert.equal(febClosed.checks.find(({ check }) => check === 'review_items').passed, true)
	t.diagnostic(`Close with 10 review checks used ${closeStatements} D1 statements`)
	assert.ok(closeStatements <= 45, `Close with 10 review checks used ${closeStatements} D1 statements (expected <= 45)`)

	// EXPLAIN QUERY PLAN checks (without sqlite_stat1) confirming index usage on Part 2-3 queries.
	const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	try {
		const explain = (sql, ...params) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map((r) => r.detail).join(' | ')
		const fluxPlan = explain(`
			SELECT line.account_id, SUM(line.amount)
			FROM journal_entries AS entry
			CROSS JOIN journal_lines AS line ON line.entry_id = entry.id
			WHERE entry.posted = 1 AND entry.posting_date >= ?1 AND entry.posting_date <= ?2
				AND line.account_id IN (SELECT value FROM json_each(?3))
			GROUP BY line.account_id
		`, '2026-01-01', '2026-02-28', '["meals","rent"]')
		assert.match(fluxPlan, /journal_posting_order/, `flux plan: ${fluxPlan}`)

		const clearingPlan = explain(`
			SELECT line.account_id, entry.id, line.amount
			FROM json_each(?2) AS target
			CROSS JOIN journal_lines AS line ON line.account_id = target.value
			JOIN journal_entries AS entry ON entry.id = line.entry_id
			WHERE entry.posted = 1 AND entry.posting_date <= ?1
		`, '2026-02-28', '["clearing"]')
		assert.match(clearingPlan, /journal_account_entries/, `clearing_account plan: ${clearingPlan}`)

		const counterpartPlan = explain(`
			WITH active_contacts AS (SELECT ?1 AS contactId)
			SELECT hist.contact_id, line.account_id
			FROM active_contacts AS ac
			CROSS JOIN journal_entries AS hist
				ON hist.posted = 1 AND hist.contact_id = ac.contactId
					AND hist.posting_date >= ?2 AND hist.posting_date < ?3
					AND +hist.reverses_entry_id IS NULL
			JOIN journal_lines AS line ON line.entry_id = hist.id
		`, vendor, '2025-02-01', '2026-02-01')
		assert.match(counterpartPlan, /journal_entry_contact/, `new_counterpart lookback plan: ${counterpartPlan}`)
	} finally {
		db.close()
	}
})

test('Part 1: coding rules, splits, conflicts, history tiers, acceptSuggestion, provenance, dryRun overlap, query plan, and 5-row D1 budget', async (t) => {
	let lastStatements = 0
	const realFetch = globalThis.fetch
	t.after(() => { globalThis.fetch = realFetch })
	const { url, storage } = await startWorker(t, { script: 'test/count-queries.ts' })
	const owner = await connect(t, url, agentToken)
	globalThis.fetch = async (...args) => {
		const response = await realFetch(...args)
		const count = response.headers.get('X-D1-Statements')
		if (count !== null) lastStatements = Number(count)
		return response
	}
	await owner.call('configure_books', {
		name: 'Coding Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
		receivableAccountId: 'receivables', taxPayableAccountId: 'sales-tax', payableAccountId: 'payables',
		customerCreditAccountId: 'customer-credits',
		accounts: [
			...chart,
			account('software', 'Software', 'expense', 'debit', { section: 'operating' }),
			account('phone', 'Phone', 'expense', 'debit', { section: 'operating' }),
			account('personal', 'Owner Draw', 'equity', 'debit'),
		],
		dimensions: [{ id: 'project', name: 'Project', values: ['ops', 'shared'] }],
	})
	const figmaContact = (await owner.call('save_contact', { name: 'Figma Inc' })).id

	// Validation checks: control account, statement account, unknown dimension, bad split refused.
	await owner.refused('upsert_accounting_scenario', {
		id: 'bad-code', expectedRevision: 0, title: 'Bad code',
		checks: [{ key: 'ar-rule', kind: 'statement_rule', accountId: 'cash', match: { descriptionIncludes: ['acme'] }, code: { offsetAccountId: 'receivables' } }],
	}, /control account/)
	await owner.refused('upsert_accounting_scenario', {
		id: 'bad-self', expectedRevision: 0, title: 'Bad self',
		checks: [{ key: 'self-rule', kind: 'statement_rule', accountId: 'cash', match: { descriptionIncludes: ['acme'] }, code: { offsetAccountId: 'cash' } }],
	}, /statement account itself/)
	await owner.refused('upsert_accounting_scenario', {
		id: 'bad-dim', expectedRevision: 0, title: 'Bad dim',
		checks: [{ key: 'dim-rule', kind: 'statement_rule', accountId: 'cash', match: { descriptionIncludes: ['acme'] }, code: { offsetAccountId: 'software', coding: { project: 'nope' } } }],
	}, /unknown dimension or value/)

	// Seed history in January (before February import):
	// - Coffee Shop: 3 agreeing rows to materials (2 direct, 1 initially rent then reclassed to materials!) -> history_high
	// - Mixed Vendor: 2 rows materials, 1 row rent -> 2/3 -> history_medium
	// - Split Vendor: 3 rows posted as 3-line splits -> teaches NOTHING -> needs_review
	// - Reversed Vendor: 3 rows posted then reversed -> teaches NOTHING -> needs_review
	const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
	const janCsv = [
		'Date,Description,Amount',
		'2026-01-02,SQ *BLUE BOTTLE COFFEE #1,-6.00',
		'2026-01-05,SQ *BLUE BOTTLE COFFEE #2,-6.50',
		'2026-01-08,SQ *BLUE BOTTLE COFFEE #3,-7.00',
		'2026-01-10,MIXED SUPPLIES INC,-20.00',
		'2026-01-12,MIXED SUPPLIES INC,-25.00',
	].join('\n')
	const jan1 = await owner.call('import_bank_csv', {
		mode: 'post', accountId: 'cash', csv: janCsv, mapping,
		rows: [
			{ rowNumber: 2, offsetAccountId: 'materials' },
			{ rowNumber: 3, offsetAccountId: 'materials' },
			{ rowNumber: 4, offsetAccountId: 'rent' },
			{ rowNumber: 5, offsetAccountId: 'materials' },
			{ rowNumber: 6, offsetAccountId: 'materials' },
		],
	})
	// Reclass the 3rd Blue Bottle row from rent -> materials so all 3 agree in history!
	await owner.call('post_journal_entry', {
		postingDate: '2026-01-09', idempotencyKey: 'reclass-coffee-3', memo: 'Reclass coffee to materials',
		source: { type: 'reclass', id: jan1.rows[2].journalEntryId },
		lines: [line('materials', '700'), line('rent', '-700')],
	})
	// Add 3rd Mixed Vendor row to rent (2/3 materials -> history_medium), plus 1 reversed row to Reversed Vendor.
	const janCsv2 = [
		'Date,Description,Amount',
		'2026-01-14,MIXED SUPPLIES INC,-30.00',
		'2026-01-16,REVERSED VENDOR LLC,-40.00',
	].join('\n')
	const jan2 = await owner.call('import_bank_csv', {
		mode: 'post', accountId: 'cash', csv: janCsv2, mapping,
		rows: [
			{ rowNumber: 2, offsetAccountId: 'rent' },
			{ rowNumber: 3, offsetAccountId: 'materials' },
		],
	})
	await owner.call('reverse_journal_entry', { entryId: jan2.rows[1].journalEntryId, postingDate: '2026-01-17', idempotencyKey: 'rev-vendor-1', reason: 'Wrong entry' })

	// Create coding rules scenario:
	// - figma: single offset + contactId + coding + memo template, priority 10
	// - phone-split: 50% phone + remainder personal, priority 20
	// - tie-a & tie-b: same priority 50 with different offsets -> conflict -> needs_review
	// - inactive-rule: active: false -> matches nothing
	// - forbid-rule: non-coding rule forbidding software for "BLOCKED SOFTWARE" -> conflict -> needs_review
	await owner.call('upsert_accounting_scenario', {
		id: 'coding-rules', expectedRevision: 0, title: 'Coding rules',
		rule: 'Auto-code recurring vendors.', confirmedBy: 'Owner', confirmedOn: '2026-01-31',
		checks: [
			{
				key: 'figma', kind: 'statement_rule', accountId: 'cash',
				match: { payeeKeys: ['figma inc'], direction: 'out' },
				code: { offsetAccountId: 'software', contactId: figmaContact, coding: { project: 'ops' }, memo: 'SaaS: {description}', priority: 10, autoPost: true },
			},
			{
				key: 'phone-split', kind: 'statement_rule', accountId: 'cash',
				match: { descriptionIncludes: ['t-mobile'], direction: 'out' },
				code: {
					split: [
						{ accountId: 'phone', percent: 50, coding: { project: 'shared' } },
						{ accountId: 'personal', remainder: true },
					],
					priority: 20, autoPost: true,
				},
			},
			{
				key: 'tie-a', kind: 'statement_rule', accountId: 'cash',
				match: { descriptionIncludes: ['ambiguous'], direction: 'out' },
				code: { offsetAccountId: 'materials', priority: 50 },
			},
			{
				key: 'tie-b', kind: 'statement_rule', accountId: 'cash',
				match: { descriptionIncludes: ['ambiguous'], direction: 'out' },
				code: { offsetAccountId: 'rent', priority: 50 },
			},
			{
				key: 'inactive-rule', active: false, kind: 'statement_rule', accountId: 'cash',
				match: { descriptionIncludes: ['reversed vendor'], direction: 'out' },
				code: { offsetAccountId: 'software', priority: 1 },
			},
			{
				key: 'blocked-code', kind: 'statement_rule', accountId: 'cash',
				match: { descriptionIncludes: ['blocked soft'], direction: 'out' },
				code: { offsetAccountId: 'software', priority: 10 },
			},
			{
				key: 'forbid-soft', kind: 'statement_rule', accountId: 'cash',
				match: { descriptionIncludes: ['blocked soft'] },
				allowedAccountIds: ['materials'],
			},
		],
	})

	// list_accounting_scenarios({ accountId }) returns flattened active coding rules in priority order.
	const flat = await owner.call('list_accounting_scenarios', { accountId: 'cash' })
	assert.equal(flat.codingRules.length, 5)
	assert.deepEqual(flat.codingRules.map((r) => r.key), ['blocked-code', 'figma', 'phone-split', 'tie-a', 'tie-b'])

	// dryRun on a new coding rule overlapping an existing one reports wouldCode & overlappingCodingRules without saving.
	const dryOverlap = await owner.call('upsert_accounting_scenario', {
		id: 'overlap-check', expectedRevision: 0, title: 'Overlap test',
		checks: [{
			key: 'blue-bottle', kind: 'statement_rule', accountId: 'cash',
			match: { payeeKeys: ['sq blue bottle'] },
			code: { offsetAccountId: 'materials', priority: 30 },
		}],
		dryRun: true,
	})
	assert.equal(dryOverlap.dryRun, true)
	assert.equal(dryOverlap.changedChecks[0].matchedRows, 3)
	assert.equal(dryOverlap.changedChecks[0].wouldCode, 3)
	assert.deepEqual(dryOverlap.changedChecks[0].destinations, [{ accountId: 'materials', rows: 3 }])

	// Create an unmatched ledger entry so one February row gets tier 'match'.
	await owner.call('post_journal_entry', {
		postingDate: '2026-02-01', idempotencyKey: 'unmatched-feb', memo: 'Manual transfer',
		lines: [line('cash', '50000'), line('sales', '-50000')],
	})

	// Preview February CSV with EVERY tier and conflict!
	const febCsv = [
		'Date,Description,Amount',
		'2026-02-01,Transfer Deposit,500.00',             // row 2: match
		'2026-02-02,FIGMA INC #8841,-15.00',              // row 3: rule (single)
		'2026-02-03,T-MOBILE WIRELESS,-10.01',            // row 4: rule (split 50% + remainder -> 501 + 500)
		'2026-02-04,SQ *BLUE BOTTLE COFFEE #9,-8.00',     // row 5: history_high
		'2026-02-05,MIXED SUPPLIES INC,-12.00',           // row 6: history_medium
		'2026-02-06,AMBIGUOUS CHARGE,-20.00',             // row 7: needs_review (tie conflict)
		'2026-02-07,BLOCKED SOFT CORP,-30.00',            // row 8: needs_review (forbidden by forbid-soft)
		'2026-02-08,REVERSED VENDOR LLC,-40.00',          // row 9: needs_review (reversed history ignored, inactive rule ignored)
	].join('\n')
	const preview = await owner.call('import_bank_csv', { mode: 'preview', accountId: 'cash', csv: febCsv, mapping })
	const byRow = new Map(preview.rows.map((r) => [r.rowNumber, r]))
	assert.equal(byRow.get(2).suggestion.tier, 'match')
	assert.equal(byRow.get(3).suggestion.tier, 'rule')
	assert.equal(byRow.get(3).suggestion.rule, 'coding-rules/figma')
	assert.equal(byRow.get(3).suggestion.scenarioRevision, 1)
	assert.equal(byRow.get(3).suggestion.autoPost, true)
	assert.equal(byRow.get(3).suggestion.contactId, figmaContact)
	assert.equal(byRow.get(3).suggestion.memo, 'SaaS: FIGMA INC #8841')
	assert.deepEqual(byRow.get(3).suggestion.lines, [{ accountId: 'software', amount: '1500', coding: { project: 'ops' } }])
	assert.equal(byRow.get(4).suggestion.tier, 'rule')
	assert.deepEqual(byRow.get(4).suggestion.lines, [
		{ accountId: 'phone', amount: '501', coding: { project: 'shared' } },
		{ accountId: 'personal', amount: '500' },
	])
	assert.equal(byRow.get(5).suggestion.tier, 'history_high')
	assert.deepEqual(byRow.get(5).suggestion.lines, [{ accountId: 'materials', amount: '800' }])
	assert.equal(byRow.get(6).suggestion.tier, 'history_medium')
	assert.equal(byRow.get(7).suggestion.tier, 'needs_review')
	assert.equal(byRow.get(7).suggestion.conflicts.length, 2)
	assert.equal(byRow.get(8).suggestion.tier, 'needs_review')
	assert.equal(byRow.get(8).suggestion.conflicts[0].rule, 'coding-rules/forbid-soft')
	assert.equal(byRow.get(9).suggestion.tier, 'needs_review')
	assert.equal(byRow.get(9).suggestion.evidence.rows, 0)

	// Refusal when acceptSuggestion expects wrong tier or changed rule/lines -> includes current suggestion!
	const refusedPost = await owner.call('import_bank_csv', {
		mode: 'post', accountId: 'cash', csv: febCsv, mapping,
		rows: [{ rowNumber: 3, acceptSuggestion: { tier: 'rule', rule: 'coding-rules/wrong-rule' } }],
	})
	assert.equal(refusedPost.rows[0].status, 'needs_review')
	assert.equal(refusedPost.rows[0].suggestion.rule, 'coding-rules/figma')

	// Post 5 rows via acceptSuggestion in one call and verify D1 statement count <= 45!
	const fiveRowCsv = [
		'Date,Description,Amount',
		'2026-02-02,FIGMA INC #8841,-15.00',
		'2026-02-03,T-MOBILE WIRELESS,-10.01',
		'2026-02-04,SQ *BLUE BOTTLE COFFEE #9,-8.00',
		'2026-02-05,MIXED SUPPLIES INC,-12.00',
		'2026-02-06,FIGMA INC #8842,-15.00',
	].join('\n')
	lastStatements = 0
	const posted5 = await owner.call('import_bank_csv', {
		mode: 'post', accountId: 'cash', csv: fiveRowCsv, mapping,
		rows: [
			{ rowNumber: 2, acceptSuggestion: { tier: 'rule', rule: 'coding-rules/figma' } },
			{ rowNumber: 3, acceptSuggestion: 'rule' },
			{ rowNumber: 4, acceptSuggestion: 'history_high' },
			{ rowNumber: 5, acceptSuggestion: 'history_medium' },
			{ rowNumber: 6, acceptSuggestion: 'rule' },
		],
	})
	const acceptStatements = lastStatements
	assert.ok(posted5.rows.every((r) => r.status === 'posted'), JSON.stringify(posted5.rows))
	t.diagnostic(`5-row acceptSuggestion import_bank_csv post used ${acceptStatements} D1 statements`)
	assert.ok(acceptStatements <= 45, `5-row acceptSuggestion post used ${acceptStatements} D1 statements (expected <= 45)`)

	// Verify provenance recorded on bank_import_rows and returned by get_journal_entry!
	const figmaEntry = await owner.call('get_journal_entry', { entryId: posted5.rows[0].journalEntryId })
	assert.equal(figmaEntry.memo, 'SaaS: FIGMA INC #8841')
	assert.equal(figmaEntry.contactId, figmaContact)
	assert.equal(figmaEntry.statementRows[0].ruleScenarioId, 'coding-rules')
	assert.equal(figmaEntry.statementRows[0].ruleKey, 'figma')
	assert.equal(figmaEntry.statementRows[0].ruleRevision, 1)
	assert.equal(figmaEntry.statementRows[0].codingTier, 'rule')

	const splitEntry = await owner.call('get_journal_entry', { entryId: posted5.rows[1].journalEntryId })
	assert.equal(splitEntry.lines.length, 3)
	assert.deepEqual(splitEntry.lines.map(({ accountId, amount }) => [accountId, amount]), [
		['cash', '-1001'], ['phone', '501'], ['personal', '500'],
	])
	assert.equal(splitEntry.statementRows[0].ruleKey, 'phone-split')

	const histEntry = await owner.call('get_journal_entry', { entryId: posted5.rows[2].journalEntryId })
	assert.equal(histEntry.statementRows[0].ruleScenarioId, null)
	assert.equal(histEntry.statementRows[0].codingTier, 'history_high')

	// Split entry posted above (3 lines) must NOT teach history for future T-MOBILE rows!
	// Temporarily deactivate phone-split and preview a March T-MOBILE row -> history has 0 rows!
	await owner.call('upsert_accounting_scenario', {
		id: 'coding-rules', expectedRevision: 1, title: 'Coding rules',
		rule: 'Auto-code recurring vendors.', confirmedBy: 'Owner', confirmedOn: '2026-02-28',
		checks: [{ key: 'phone-split', active: false, kind: 'statement_rule', accountId: 'cash', match: { descriptionIncludes: ['t-mobile'] }, allowedAccountIds: ['phone', 'personal'] }],
	})
	const marchPreview = await owner.call('import_bank_csv', {
		mode: 'preview', accountId: 'cash',
		csv: 'Date,Description,Amount\n2026-03-03,T-MOBILE WIRELESS,-10.01\n',
		mapping,
	})
	assert.equal(marchPreview.rows[0].suggestion.tier, 'needs_review')
	assert.equal(marchPreview.rows[0].suggestion.evidence.rows, 0)

	// EXPLAIN QUERY PLAN check (without sqlite_stat1) for Part 1 history lookback.
	const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
	try {
		const histPlan = db.prepare(`
			EXPLAIN QUERY PLAN
			SELECT row.id, row.description, row.journal_entry_id
			FROM bank_import_rows AS row
			WHERE row.account_id = ?1 AND row.bank_date >= ?2 AND row.bank_date < ?3
		`).all('cash', '2025-02-01', '2026-02-01').map((r) => r.detail).join(' | ')
		assert.match(histPlan, /bank_import_account_date/, `Part 1 history plan: ${histPlan}`)
	} finally {
		db.close()
	}
})

test('Regression: closePeriod aborts on concurrent prior-close reopen and buildCodeLines preserves sign on small/fractional splits', async (t) => {
	const { url } = await startWorker(t, { script: 'test/close-race-entry.ts' })
	const owner = await connect(t, url, agentToken)
	await owner.call('configure_books', {
		name: 'Race and Split Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
		receivableAccountId: 'receivables', taxPayableAccountId: 'sales-tax', payableAccountId: 'payables',
		customerCreditAccountId: 'customer-credits',
		accounts: [
			...chart,
			account('split-a', 'Split A', 'expense', 'debit'),
			account('split-b', 'Split B', 'expense', 'debit'),
			account('split-c', 'Split C', 'expense', 'debit'),
			account('split-r', 'Split Remainder', 'expense', 'debit'),
		],
	})

	// 1) Post Jan & Feb activity, close January, then inject a concurrent reopen of January
	// right before February's conditional INSERT INTO period_closes runs.
	await owner.call('post_journal_entry', {
		postingDate: '2026-01-15', idempotencyKey: 'race-jan',
		lines: [line('cash', '10000'), line('sales', '-10000')],
	})
	await owner.call('post_journal_entry', {
		postingDate: '2026-02-15', idempotencyKey: 'race-feb',
		lines: [line('cash', '20000'), line('sales', '-20000')],
	})
	const janClose = await owner.call('close_period', { periodEnd: '2026-01-31' })
	assert.equal(janClose.periodEnd, '2026-01-31')

	const reopenRaceRes = await fetch(`${url}/test/close-race?mode=reopen&periodEnd=2026-02-28&reopenEnd=2026-01-31`)
	assert.equal(reopenRaceRes.status, 200)
	const reopenRace = await reopenRaceRes.json()
	assert.equal(reopenRace.injected, true)
	assert.equal(reopenRace.ok, false, 'February close must abort when January reopens mid-flight')
	assert.equal(reopenRace.status, 409)
	assert.match(reopenRace.message, /changed during the close/)

	// Verify January stayed reopened and no stale February close was written.
	const statusAfterReopenRace = await owner.call('get_close_status', {})
	assert.equal(statusAfterReopenRace.closedThrough, null)
	assert.equal(statusAfterReopenRace.closes.length, 1)
	assert.ok(statusAfterReopenRace.closes[0].reopenedAt)

	// Re-close January, then verify a concurrent same-date close of February stays idempotent.
	await owner.call('close_period', { periodEnd: '2026-01-31' })
	const sameCloseRes = await fetch(`${url}/test/close-race?mode=same_close&periodEnd=2026-02-28`)
	assert.equal(sameCloseRes.status, 200)
	const sameClose = await sameCloseRes.json()
	assert.equal(sameClose.injected, true)
	assert.equal(sameClose.ok, true, 'Concurrent same-date close should return the committed close idempotently')
	assert.equal(sameClose.record.periodEnd, '2026-02-28')
	assert.equal(sameClose.record.snapshot.periodStart, '2026-02-01')

	// 2) Verify buildCodeLines exact conservation and sign preservation across small amounts
	// and high-precision fractional splits (including cases where independent rounding overshoots).
	const splitConfigs = [
		{
			name: 'three-33-percent',
			code: {
				split: [
					{ accountId: 'split-a', percent: 33 },
					{ accountId: 'split-b', percent: 33 },
					{ accountId: 'split-c', percent: 33 },
					{ accountId: 'split-r', remainder: true },
				],
			},
		},
		{
			name: 'nine-fractional-near-100',
			code: {
				split: [
					{ accountId: 'split-a', percent: 11.115 },
					{ accountId: 'split-b', percent: 11.115 },
					{ accountId: 'split-c', percent: 11.115 },
					{ accountId: 'materials', percent: 11.115 },
					{ accountId: 'rent', percent: 11.115 },
					{ accountId: 'interest', percent: 11.115 },
					{ accountId: 'credit-losses', percent: 11.115 },
					{ accountId: 'equipment', percent: 11.115 },
					{ accountId: 'loan', percent: 11.075 },
					{ accountId: 'split-r', remainder: true },
				],
			},
		},
		{
			name: 'sixty-percent-remainder',
			code: {
				split: [
					{ accountId: 'split-a', percent: 60 },
					{ accountId: 'split-r', remainder: true },
				],
			},
		},
		{
			name: 'two-ten-percent-remainder',
			code: {
				split: [
					{ accountId: 'split-a', percent: 10 },
					{ accountId: 'split-b', percent: 10 },
					{ accountId: 'split-r', remainder: true },
				],
			},
		},
	]
	const amounts = ['-1', '-2', '-3', '-4', '-5', '-7', '-10', '-99', '-100', '-1001', '-1000000', '1', '2', '3', '100', '1000000']
	const cases = splitConfigs.flatMap(({ code }) => amounts.map((rowAmount) => ({ code, rowAmount })))
	const splitRes = await fetch(`${url}/test/split-invariants`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ cases }),
	})
	assert.equal(splitRes.status, 200)
	const { results } = await splitRes.json()
	assert.equal(results.length, cases.length)

	for (let i = 0; i < cases.length; i++) {
		const { rowAmount } = cases[i]
		const lines = results[i]
		const expectedTotal = -BigInt(rowAmount)
		assert.ok(lines.length >= 1, `case ${i} (${rowAmount}) produced no lines`)
		let sum = 0n
		for (const item of lines) {
			const amt = BigInt(item.amount)
			assert.notEqual(amt, 0n, `case ${i} (${rowAmount}) emitted zero line`)
			assert.equal(amt > 0n, expectedTotal > 0n, `case ${i} (${rowAmount}) flipped sign: ${JSON.stringify(lines)}`)
			sum += amt
		}
		assert.equal(sum, expectedTotal, `case ${i} (${rowAmount}) did not conserve total: ${JSON.stringify(lines)}`)
	}

	// Spot-check the two concrete counterexamples:
	// -2 with 33%/33%/33%/remainder -> [1, 1] (no -1 remainder!)
	const twoCentResult = results[amounts.indexOf('-2')]
	assert.deepEqual(twoCentResult, [
		{ accountId: 'split-a', amount: '1' },
		{ accountId: 'split-b', amount: '1' },
	])
	// -1000000 with 8x11.115% + 11.075% + remainder -> remainder is +50, not -400!
	const millionOffset = amounts.length + amounts.indexOf('-1000000')
	const millionRemainder = results[millionOffset].find((item) => item.accountId === 'split-r')
	assert.equal(millionRemainder.amount, '50')

	// End-to-end check: save the 33%/33%/33%/remainder rule and post a -$0.02 bank CSV row via acceptSuggestion.
	await owner.call('upsert_accounting_scenario', {
		id: 'small-split-rule', expectedRevision: 0, title: 'Small split rule',
		rule: 'Split tiny charges cleanly without sign flips.', confirmedBy: 'Owner', confirmedOn: '2026-03-01',
		checks: [{
			key: 'three-way', kind: 'statement_rule', accountId: 'cash',
			match: { descriptionIncludes: ['micro fee'] },
			code: {
				split: [
					{ accountId: 'split-a', percent: 33 },
					{ accountId: 'split-b', percent: 33 },
					{ accountId: 'split-c', percent: 33 },
					{ accountId: 'split-r', remainder: true },
				],
			},
		}],
	})
	const csv = 'Date,Description,Amount\n2026-03-05,MICRO FEE,-0.02\n'
	const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
	const preview = await owner.call('import_bank_csv', { mode: 'preview', accountId: 'cash', csv, mapping })
	assert.equal(preview.rows[0].suggestion.tier, 'rule')
	assert.deepEqual(preview.rows[0].suggestion.lines, [
		{ accountId: 'split-a', amount: '1' },
		{ accountId: 'split-b', amount: '1' },
	])
})
