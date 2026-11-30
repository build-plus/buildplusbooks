import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'

const document = new URL('../docs/accounting-scenarios.md', import.meta.url)

function dollars(cents) {
	const amount = BigInt(cents)
	const absolute = amount < 0n ? -amount : amount
	return (amount < 0n ? '-' : '') + (absolute / 100n) + '.' + String(absolute % 100n).padStart(2, '0')
}

function table(columns, rows) {
	const row = (cells) => '| ' + cells.join(' | ') + ' |'
	return [row(columns), row(columns.map(() => '---')), ...rows.map(row)].join('\n')
}

const sourceTypes = {
	bank_csv: 'Bank CSV',
	bill: 'Bill',
	bill_line: 'Bill Line',
	bill_payment: 'Payment of Bill',
	customer_credit: 'Credit of customer',
	customer_credit_application: 'Customer credit for Invoice',
	invoice: 'Invoice',
	invoice_credit: 'Credit for Invoice',
	invoice_line: 'Invoice Line',
	invoice_payment: 'Payment for Invoice',
	invoice_write_off: 'Write-off of Invoice',
	reversal: 'Reversal',
}

function sourceText(source, references) {
	if (!source) return ''
	const type = sourceTypes[source.type] ?? source.type.replaceAll('_', ' ')
	const label = references.get(source.id)
	return label ? type + ' ' + label : type
}

function showEntry({ title, explanation, entry }, references) {
	const header = ['Entry ' + entry.sequence, entry.postingDate, sourceText(entry.source, references) || 'Manual entry']
	if (entry.eventDate) header.push('Event date ' + entry.eventDate)
	if (entry.contactId) header.push('Contact ' + references.get(entry.contactId))
	header.push('Posted by ' + entry.postedBy.name)
	const rows = entry.lines.map(({ accountName, amount, source, coding }) => {
		const cents = BigInt(amount)
		return [
			accountName,
			cents > 0n ? dollars(cents) : '',
			cents < 0n ? dollars(-cents) : '',
			sourceText(source, references),
			Object.entries(coding).map(([key, value]) => key + ' = ' + value).join(', '),
		]
	})
	return [
		'### ' + title,
		explanation,
		header.join('. ') + '.',
		table(['Ledger Account', 'Debit', 'Credit', 'Source', 'Coding'], rows),
	].join('\n\n')
}

function accountAmount(report, accountId) {
	return report.accounts.find((account) => account.accountId === accountId).amount
}

const checkNames = {
	journal_balances: 'the Journal balances',
	draft_invoices: 'no draft Invoice has a date in the period',
	draft_bills: 'no draft Bill has a date in the period',
	receivables_match_invoices: 'the receivable lines with no Invoice net to zero',
	payables_match_bills: 'the payable lines with no Bill net to zero',
}

function closeRow({ periodEnd, note, snapshot, checks, reopenReason }) {
	return [
		periodEnd, note, snapshot.periodStart ?? 'First entry', snapshot.periodEntryCount,
		dollars(snapshot.netProfit), dollars(snapshot.assets), dollars(snapshot.liabilities), dollars(snapshot.equity),
		checks.every(({ passed }) => passed) ? 'All passed' : 'Accepted with failed checks',
		reopenReason ? 'Reopened: ' + reopenReason : 'In effect',
	]
}

const agingRow = (label) => ({ asOf, totals }) => [
	label, asOf, dollars(totals.current), dollars(totals.days1To30), dollars(totals.days31To60),
	dollars(totals.days61To90), dollars(totals.over90), dollars(totals.total),
]
const side = (amount) => amount === '0' ? '' : dollars(amount)

const code = (text) => '`' + text.replaceAll('|', '\\|') + '`'

export async function checkScenarioDocument({ sales, csv, profitReports, balanceSheets, invoice, references, close, guards, voided, access, bills, settlement, statements, bank }) {
	const january = balanceSheets.find(({ asOf }) => asOf === '2026-01-31')
	const balanceRows = january.accounts.map(({ accountName, classification, amount }) => [
		accountName, classification, dollars(amount),
	])
	balanceRows.push(['Unclosed earnings', 'equity', dollars(january.earnings)])

	const importRows = [csv.first, csv.overlap].flatMap(({ label, rows }) =>
		rows.map(({ rowNumber, status }) => [label, rowNumber, status.replaceAll('_', ' ')]),
	)
	const content = [
		'# Accounting scenarios',
		'The integration test sends MCP requests to the Worker, then reads the Journal Entries and reports from a temporary D1 database. It checks the results against the expected postings before it writes this document.',
		'All amounts are in USD. The Debit and Credit columns show the side of each amount. The sources use readable labels for synthetic record IDs.',
		'To update this document after a change, run `npm run docs:scenarios`. The normal test checks that the document matches the Worker output.',
		'## Issue, collect, and reverse',
		'The Books have an owner contribution and a cash sale in December. The January Invoice, receipt, and supplier cost affect different accounts. A February reversal corrects the January cost in the next reporting period.',
		...sales.map((action) => showEntry(action, references)),
		'Issued Invoice **' + invoice.number + '** for **' + invoice.contact.name + '**. The line subtotal is ' + dollars(invoice.subtotal) + ', tax is ' + dollars(invoice.taxTotal) + ', and the total due is ' + dollars(invoice.total) + '.',
		'The receipt CSV retry returns **' + csv.receiptRetry.status.replaceAll('_', ' ') + '** and links to the same Journal Entry.',
		'### Profit and loss',
		table(['From', 'Through', 'Revenue', 'Expenses', 'Net profit'], profitReports.map((report) => [
			report.from, report.to, dollars(report.revenue), dollars(report.expenses), dollars(report.netProfit),
		])),
		'### Balance Sheet',
		'The January 19 report shows the open Invoice in Customer Balances. The January 20 report shows the receipt in Checking.',
		table(['As of', 'Checking', 'Customer Balances', 'Assets', 'Liabilities', 'Equity'], balanceSheets.map((report) => [
			report.asOf, dollars(accountAmount(report, 'cash')), dollars(accountAmount(report, 'receivables')),
			dollars(report.assets), dollars(report.liabilities), dollars(report.equity),
		])),
		'The January 31 Balance Sheet includes unclosed earnings in Equity. The amounts below follow each account’s normal side.',
		table(['Ledger Account', 'Class', 'Balance'], balanceRows),
		'## Import bank CSVs with equal amounts',
		'Two supplier payments have the same date, description, and amount. Their occurrence numbers keep the rows distinct. Reordering the columns in a second export still returns already posted for both rows.',
		...csv.payments.map((action) => showEntry(action, references)),
		table(['CSV action', 'Row', 'Result'], importRows),
		'## Close a period',
		'A close locks the Journal through its period end. The Worker runs these checks before a close: ' + close.december.checks.map(({ check }) => checkNames[check]).join(', ') + '. The close record keeps the result of each check and the totals at the period end. The reports above come from before the first close.',
		'December closes first. A draft Invoice dated January 25 holds the January close. January closes after the draft moves to February. Then the closed period refuses each action below.',
		table(['Action', 'Response of the Worker'], close.refusals),
		...close.late.map((action) => showEntry(action, references)),
		'The January 31 Balance Sheet is the same before and after the two late events.',
		showEntry(close.fee, references),
		'The first January record stays with the reason of its reopen. The second January close records the lower profit and the lower cash balance.',
		table(
			['Period end', 'Note', 'Period start', 'Entries', 'Net profit', 'Assets', 'Liabilities', 'Equity', 'Checks', 'Status'],
			[...close.status.closes].reverse().map(closeRow),
		),
		'The Books are closed through ' + close.status.closedThrough + '. The open period starts on ' + close.status.openFrom + '.',
		'## Void an Invoice',
		'An issued Invoice is fixed. A void reverses its issue entry and keeps the Invoice with the status void. The balance due of the void Invoice is 0.00.',
		...voided.entries.map((action) => showEntry(action, references)),
		table(['Action', 'Response of the Worker'], voided.refusals),
		'## Give access by role',
		'The owner token of the deployment grants access to a person or an agent. Each grant has one role and its own token. A viewer reads. A bookkeeper also posts entries and works with Contacts, Invoices, Bills, and bank files. An accountant also changes the settings, closes and reopens periods, and writes off Invoices. An owner also grants and revokes access.',
		table(['Name', 'Kind', 'Role', 'Granted by', 'Status'], access.records.map((grant) => [
			grant.name, grant.kind, grant.role, grant.grantedByName ?? 'Worker secret',
			grant.revokeReason ? 'Revoked by ' + grant.revokedByName + ': ' + grant.revokeReason : 'Has access',
		])),
		'The access records keep each grant and each revoke. The token of the revoked agent no longer opens the tools or the browser. Its entries keep its name.',
		table(['Action', 'Response of the Worker'], access.refusals),
		'## Enter and pay a Bill',
		'The bookkeeping agent enters a supplier Bill. The approval posts the cost and the payable. Each payment names the Bill, so the balance due comes from the Journal.',
		...bills.entries.map((action) => showEntry(action, references)),
		table(['Action', 'Response of the Worker'], bills.refusals),
		'## Settle an Invoice in parts',
		'Two Invoices of 500.00 and 80.00 are due on February 20. The first takes a partial payment, a credit, and an overpayment. The second takes the customer credit and a write-off. Each entry credits the receivable and names its Invoice.',
		...settlement.entries.map((action) => showEntry(action, references)),
		table(['Action', 'Response of the Worker'], settlement.refusals),
		'### Receivables aging',
		table(['Report', 'As of', 'Current', '1 to 30 days', '31 to 60 days', '61 to 90 days', 'Over 90 days', 'Total'],
			settlement.aging.map((report, index) => agingRow(index ? 'After the due date' : 'Before the due date')(report))),
		'## Trial balance and account ledger',
		'The trial balance at ' + statements.trial.asOf + ' lists each account with a balance. The debit total equals the credit total.',
		table(['Ledger Account', 'Class', 'Debit', 'Credit'], [
			...statements.trial.accounts.filter(({ debit, credit }) => debit !== '0' || credit !== '0')
				.map(({ accountName, classification, debit, credit }) => [accountName, classification, side(debit), side(credit)]),
			['**Total**', '', '**' + dollars(statements.trial.totalDebit) + '**', '**' + dollars(statements.trial.totalCredit) + '**'],
		]),
		'The account ledger of ' + statements.ledger.account.name + ' from ' + statements.ledger.from + ' through ' + statements.ledger.to + ' starts at ' + dollars(statements.ledger.openingBalance) + ' and shows the balance after each line.',
		table(['Entry', 'Date', 'Memo', 'Debit', 'Credit', 'Balance'], statements.ledger.lines.map(({ sequence, postingDate, memo, amount, balance }) => [
			sequence, postingDate, memo, BigInt(amount) > 0n ? dollars(amount) : '', BigInt(amount) < 0n ? dollars(-BigInt(amount)) : '', dollars(balance),
		])),
		'## Match and correct statement rows',
		'A statement row is evidence for one Journal Line. A row posts a new entry, or it links to a line of an entry that exists. The Worker shows a line with the same amount within seven days as a possible match and asks for a decision.',
		showEntry(bank.entries[0], references),
		table(['Statement of', 'Bank date', 'Amount', 'Description', 'Linked by'], bank.statementRows.map((row) => [
			row.accountName, row.bankDate, dollars(row.amount), row.description, row.linkedBy,
		])),
		'A bank can change a transaction and keep its ID. The correction names the entry to replace. No tool edits the first entry.',
		...bank.entries.slice(1).map((action) => showEntry(action, references)),
		table(['Action', 'Response of the Worker'], bank.results),
		'A corrected receipt changes the balance due of its Invoice. The receipt for ' + bank.receipt.number + ' first posts as 10.00, and the balance due is ' + dollars(bank.receipt.before) + '. The bank corrects it to 9.00, and the balance due is ' + dollars(bank.receipt.after) + '.',
		'## Back up the database',
		'The backup of the Books is a D1 export: one SQL file with the schema, the triggers, and each row. The test exports the database of the Worker, loads the file in an empty SQLite database, and compares the Journal, the Invoices, the Bills, the close records, the access records, and the statement rows. The triggers of the restored database refuse a change to a posted line.',
		'## Change a posted record without the Worker',
		'The test opens the D1 database file with SQLite and sends each statement below. No statement goes through the Worker. The database refuses each one, and the Journal and the close records are the same after the attempts. A balanced entry in the open period with the next entry number posts with the same statements.',
		table(['Attempt', 'Statement', 'Response of the database'], guards.map(([action, sql, response]) => [action, code(sql), response])),
		'## Check the Journal with Beancount',
		'The test writes each posted entry to [accounting-scenarios.beancount](./accounting-scenarios.beancount). It also writes each account balance from the P&L and the Balance Sheet of the Worker as a Beancount balance assertion at five dates. `bean-check` computes the balances from the entries and fails on a difference of one cent. The test also checks that Beancount refuses an entry that does not balance.',
	].join('\n\n') + '\n'

	if (process.env.UPDATE_SCENARIOS === '1') {
		await writeFile(document, content)
		return
	}
	assert.equal(
		await readFile(document, 'utf8'),
		content,
		'Accounting scenarios changed. Review the postings and run npm run docs:scenarios.',
	)
}
