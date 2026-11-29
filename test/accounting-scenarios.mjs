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
	invoice: 'Invoice',
	invoice_line: 'Invoice Line',
	reversal: 'Reversal',
}

function sourceText(source, references) {
	if (!source) return ''
	const type = sourceTypes[source.type] ?? source.type.replaceAll('_', ' ')
	const label = references.get(source.id)
	return label ? type + ' ' + label : type
}

function showEntry({ title, explanation, entry }, references) {
	const header = [entry.postingDate, sourceText(entry.source, references) || 'Manual entry']
	if (entry.contactId) header.push('Contact ' + references.get(entry.contactId))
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

export async function checkScenarioDocument({ sales, csv, profitReports, balanceSheets, invoice, references }) {
	const january = balanceSheets.find(({ asOf }) => asOf === '2027-01-31')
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
		'The January 19 report shows the open Invoice in Accounts Receivable. The January 20 report shows the receipt in Checking.',
		table(['As of', 'Checking', 'Accounts Receivable', 'Assets', 'Liabilities', 'Equity'], balanceSheets.map((report) => [
			report.asOf, dollars(accountAmount(report, 'cash')), dollars(accountAmount(report, 'receivables')),
			dollars(report.assets), dollars(report.liabilities), dollars(report.equity),
		])),
		'The January 31 Balance Sheet includes unclosed earnings in Equity. The amounts below follow each account’s normal side.',
		table(['Ledger Account', 'Class', 'Balance'], balanceRows),
		'## Import bank CSVs with equal amounts',
		'Two supplier payments have the same date, description, and amount. Their source rows are distinct, so each row posts once. A second export with the same values returns a possible duplicate for each row.',
		...csv.payments.map((action) => showEntry(action, references)),
		table(['CSV action', 'Row', 'Result'], importRows),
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
