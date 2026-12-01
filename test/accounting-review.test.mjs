import assert from 'node:assert/strict'
import test from 'node:test'
import { agentToken, connect, startWorker } from './worker.mjs'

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
