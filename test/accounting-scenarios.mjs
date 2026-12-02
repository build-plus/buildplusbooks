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
	reclass: 'Reclass',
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
	bank_accounts_reconciled: 'each account marked to reconcile has a current reconciliation through the period end',
	scenarios_pass: 'each blocking custom scenario check passes',
	review_items: 'each item of a failing review scenario check has a current acknowledgment',
	scenario_info: 'each info scenario check (does not stop a close)',
	documents_verified: 'the stored files of the records of the period are in the bucket as they were stored (an info check, which does not stop a close)',
}

const scenarioCheckKinds = {
	statement_rule: 'Statement rule',
	account_activity: 'Account activity',
	account_balance: 'Account balance',
}

/** What a check of the rulebook scenario expects, in words. */
function expectedOf(check) {
	if (check.kind !== 'statement_rule') return dollars(check.expected)
	return 'Rows with ' + check.match.descriptionIncludes.map((part) => '"' + part + '"').join(' or ') + ' go to '
		+ check.allowedAccountIds.join(', ') + ', and at least ' + check.minRows + ' rows match'
}

function rulebookRunRow({ step, result }) {
	const [rule, activity, balance] = result.results
	return [
		step, 'Revision ' + result.scenario.revision, rule.actual.rows, rule.actual.violations, 'At least ' + rule.check.minRows,
		dollars(activity.actual), dollars(balance.actual), result.passed ? 'Pass' : 'Fail',
	]
}

const findings = (items) => items.map(({ code }) => code.replaceAll('_', ' ')).join(', ') || 'None'

function reconciliationRow({ step, result }) {
	const parts = result.differenceExplained
	const shown = (amount) => amount === null ? 'None' : dollars(amount)
	return [
		step, result.through, dollars(result.ledgerBalance), shown(result.statementBalance), shown(result.difference),
		dollars(parts.outstandingJournalLines), dollars(parts.statementRowsWithoutJournalLine),
		parts.statementRowsNotImported === null ? 'No file' : dollars(parts.statementRowsNotImported), shown(parts.statementRowsMissing),
		result.status.replaceAll('_', ' '), findings(result.exceptions), findings(result.warnings),
	]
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

export async function checkScenarioDocument({ sales, csv, profitReports, balanceSheets, invoice, references, close, guards, voided, access, bills, settlement, statements, bank, reconciliation, rulebook, payroll, automatedClose }) {
	const ruleScenario = rulebook.runs[0].result.scenario
	const rulebookReferences = new Map(rulebook.references)
	const failedAtClose = rulebook.close.checks.find(({ check }) => check === 'scenarios_pass')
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
		'## Accrue payroll across a period close',
		'The Workshop crew earns 600.00 in May and 400.00 in June. The company pays 1,000.00 in June. This example includes wages only. The payroll register gives the cost of the work in each period.',
		showEntry(payroll.entries[0], references),
		'The May close records an expense and a liability of ' + dollars(payroll.closed.snapshot.liabilities) + '. The Worker refuses a payment entry dated on the May cutoff after the close.',
		showEntry(payroll.entries[1], references),
		'The bank CSV returns **' + payroll.bankStatus + '** for the payment. It links the statement row to the Journal Entry already posted. The May reports stay the same.',
		table(['Period start', 'Through', 'Payroll expense for the period', 'Accrued Payroll at cutoff', 'Checking at cutoff'],
			payroll.periods.map(([profit, sheet]) => [profit.from, profit.to, dollars(profit.expenses),
				dollars(accountAmount(sheet, 'accrued-payroll')), dollars(accountAmount(sheet, 'checking'))])),
		'A manual accrual such as this counts as posted on both report bases today. See [Cash-basis reports](./decisions/cash-basis-reports.md#the-rules).',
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
		'The trial balance at ' + statements.trial.asOf + ' lists each account with a balance. Revenue and Expense accounts show the fiscal year from ' + statements.trial.fiscalYearStart + ', and the profit of the earlier years is retained earnings. The debit total equals the credit total.',
		table(['Ledger Account', 'Class', 'Debit', 'Credit'], [
			...statements.trial.accounts.filter(({ debit, credit }) => debit !== '0' || credit !== '0')
				.map(({ accountName, classification, debit, credit }) => [accountName, classification, side(debit), side(credit)]),
			['Retained earnings', 'equity', side(statements.trial.retainedEarnings.debit), side(statements.trial.retainedEarnings.credit)],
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
		'## Reconcile a bank account',
		'A reconciliation compares the balance of a bank or card statement with the Ledger balance of the account on the statement date, and gives an account of the whole difference. Its parts are the posted lines with no statement row through the date, the statement rows with no journal line through the date, the statement rows missing from the import, and the difference at the start. The parts add up to the difference. A reconciliation writes nothing until a bookkeeper completes it, and it completes only when the only part left is outstanding lines that wait for the bank.',
		'The Operating Account is marked to reconcile, so each close needs a current reconciliation of it through the period end. The April statement opens at 0.00 and closes at 1,150.00. The bookkeeping agent enters two deposits of 200.00 and a check of 60.00 by hand, imports the statement, and makes three mistakes.',
		table(['Bank date', 'Description', 'Amount', 'What the agent did'], reconciliation.statementRows.map(([date, description, amount, action]) => [
			date, description, dollars(amount), action,
		])),
		'Each reconciliation below reads the Journal at a later step. The difference is the statement balance less the ledger balance. An outstanding line counts against the difference, because the Ledger has it and the statement does not yet.',
		table(['Step', 'Through', 'Ledger', 'Statement', 'Difference', 'Outstanding lines', 'Rows with no line', 'Rows not imported', 'Rows missing', 'Status', 'Exceptions', 'Warnings'],
			reconciliation.runs.map(reconciliationRow)),
		'The first reconciliation shows each mistake. The skipped fee is 5.00 of statement movement with no imported row. With the statement file, the reconciliation names it: row 5, the monthly fee of April 30, is not imported. The payment entered twice is an outstanding line with the amount of an imported line within seven days. The wrong match is a statement row matched to a line four days away while an outstanding line of the same amount is one day away. Through April 14, with the daily balance from online banking, the same wrong match is a statement row whose line is dated after the date. To move the match, the agent would reverse the deposit of April 18, import the row again and match it to the deposit of April 13, and post the deposit of April 18 again. Both deposits are 200.00, so the agent accepts the warning with a note.',
		...reconciliation.entries.map((action) => showEntry(action, references)),
		'The completed reconciliation keeps its outstanding lines. Their sum is the ledger balance less the statement balance, and the database refuses a reconciliation where it is not. A line or statement row dated through April 30 that posts later makes the reconciliation stale, and a stale reconciliation fails the close check. The latest reconciliation of an account reopens with a reason, after its period reopens.',
		table(['Account', 'Reconciled through', 'Completed by', 'Note', 'Status'], [...reconciliation.status.reconciliations].reverse().map((record) => [
			'Operating Account', record.through, record.completedBy.name, record.note ?? '',
			record.reopenReason ? 'Reopened by ' + record.reopenedBy.name + ': ' + record.reopenReason : 'In effect',
		])),
		'In May the agent reverses the imported fee by mistake. The reconciliation through May 31 shows the statement row of April 30 with no journal line, and it names the reversal. The agent imports the fee row again: a new statement row replaces the row of the reversed entry. The bank also corrects the supplies payment of April 6 to 46.00 with the same bank ID, and the correction posts in May.',
		'Check 1001 clears on May 3. An export of the banking app shows it a second time, and the agent posts it twice. The reconciliation shows 60.00 of rows imported twice and the two rows with the same date, amount, and description. The agent reverses the second entry and records its row as a duplicate of the statement row. A duplicate record is permanent, and the importer then shows the row of the app export as posted with the statement row.',
		'Before the duplicate record, the reconciliation shows the row of the reversed entry with no journal line. The row has the date and amount of the statement row, so it is marked repeatsRow, and the message says to record it as a duplicate rather than to import it again.',
		'The May reconciliation starts from the April reconciliation. Each change after it to a row dated in April nets to zero with the reversal of the old entry and the new entry:',
		table(['Change', 'Bank date', 'Amount'], reconciliation.runs.at(-1).result.changesBeforeStart.map(({ change, bankDate, amount }) => [
			change.replaceAll('_', ' '), bankDate, dollars(amount),
		])),
		'The totals can hide a skipped row. On the Savings Account in June, the agent skips the interest of 2.00 and imports a refund of 2.00 twice, the second time from an export that describes it another way. The imported rows add up to the statement balance, so the totals alone reconcile. With the statement file, which the CLI sends with `npm run reconcile`, the reconciliation names row 4, the interest, as not imported, and shows 2.00 of rows imported twice.',
		'The first reconciliation of an account starts from the opening balance of its statement, and a line before the start with no statement row is part of the opening. On the Payroll Account, check 2001 of May 28 has not cleared by June 30, so the June statement opens 100.00 above the Ledger. The agent names the check in outstandingAtStart, and it waits like any other outstanding line until a statement row clears it.',
		'The May reconciliation completes with the deposit of April 13 outstanding. The April reconciliation is stale, because rows dated in April changed after it. The April close check passes with the May reconciliation, which covers April 30. No reconciliation starts early enough to cover February, so that check fails. A fee dated May 20 that posts after the May reconciliation fails the May close check and leaves the April check as it was.',
		table(['Action', 'Response of the Worker'], reconciliation.refusals),
		'The database keeps each statement balance and each reconciliation without the Worker.',
		table(['Attempt', 'Statement', 'Response of the database'], reconciliation.guards.map(([action, sql, response]) => [action, code(sql), response])),
		'## Keep a rule of the Books as a scenario',
		'A custom scenario holds a treatment that the owner confirmed: the rule in plain language, who confirmed it and when, and the checks that prove it against the Journal. The scenarios above prove the Ledger code. A custom scenario proves one set of Books against its own records. This section uses a second set of Books, Rulebook Studio, so its entry numbers start at 1.',
		table(['Field', 'Value'], [
			['Scenario', code(ruleScenario.id)], ['Title', ruleScenario.title], ['Rule', ruleScenario.rule], ['Rationale', ruleScenario.rationale],
			['Confirmed', ruleScenario.confirmedBy + ' on ' + ruleScenario.confirmedOn], ['Tags', ruleScenario.tags.join(', ')],
		]),
		table(['Check', 'Kind', 'Expected'], ruleScenario.checks.map((check) => [check.label, scenarioCheckKinds[check.kind], expectedOf(check)])),
		'A statement rule reads each statement row of the account whose description has one of its texts, in any case. The other side of the row must be an allowed account. The rule also covers a row that is imported after the scenario is saved. The agent of the owner imports these rows of the checking statement:',
		table(['Bank date', 'Description', 'Amount', 'Posted to'], rulebook.statementRows.map(([date, description, amount, accountId]) => [
			date, description, dollars(amount), accountId,
		])),
		'To move an imported amount, the agent posts a corrective entry between the two accounts with the source `reclass` and the ID of the imported entry. The imported entry stays in place and lists the corrective entry in `reclassedBy`. The statement rule adds the lines of the corrective entry to the other side of the row.',
		...rulebook.entries.map((action) => showEntry(action, rulebookReferences)),
		'Each run below reads the Journal at a later step. Each run of a scenario tool, a close, or an import is recorded with its grant and its results. A read of the page in the browser records nothing.',
		table(['Step', 'Scenario', 'Rows of the rule', 'Rows outside the rule', 'Rows needed', 'January guaranteed payments', 'Checking on January 31', 'Result'],
			rulebook.runs.map(rulebookRunRow)),
		'The import names the scenario for each row that a statement rule covers, and refuses a row that posts to another account unless the request names the scenario in `acceptScenarioMismatch`. A close runs each custom scenario in the check `scenarios_pass`. January closes with the failed scenario accepted, and the close record keeps the failed scenario: ' + failedAtClose.scenarioIds.map(code).join(', ') + '. The note of the close is "' + rulebook.close.note + '". February closes after the second reclass with each scenario passing.',
		table(['Action', 'Response of the Worker'], rulebook.refusals),
		'Each save of a scenario keeps its revision, and each recorded run stays. The database refuses a change to either without the Worker, and a reclass that names no posted entry.',
		table(['Attempt', 'Statement', 'Response of the database'], rulebook.guards.map(([action, sql, response]) => [action, code(sql), response])),
		'The **Scenarios** page of the browser at `/ledger/scenarios` lists each custom scenario with the result of its latest recorded run, and shows its rule, its checks, its revisions, and its runs at the right. It checks the scenarios against the Journal only when the reader asks, and records each of those runs with the grant of the reader. The Markdown file at `/ledger/scenarios.md` checks each scenario at the time of the request, lists the rows that break a statement rule, and adds this document with `?bundled=1`.',
		'## Code bank rows by tier and close with a flux acknowledgment',
		'A `statement_rule` check with `code` makes the scenario rulebook suggest and post matching rows on import, while review-severity checks such as `flux` flag period variances that require per-item accountant acknowledgments before a close.',
		'After closing January with three Blue Bottle Coffee rows to `supplies`, one Staples row to `supplies`, and 500.00 in `meals`, the Books hold two scenarios: `' + automatedClose.codingScenario.id + '` (a coding rule sending `figma inc` outflows to `software` at priority 10) and `' + automatedClose.reviewScenario.id + '` (a `review` severity `flux` check flagging `meals` when it moves by at least 200.00 and 50%).',
		table(['Row', 'Description', 'Amount', 'Tier', 'Suggested lines / rule', 'Post status'],
			automatedClose.previewRows.map((row, index) => [
				row.rowNumber,
				row.description,
				dollars(row.amount),
				code(row.suggestion.tier),
				row.suggestion.rule
					? code(row.suggestion.rule) + ' -> ' + row.suggestion.lines.map((l) => `${l.accountId} ${dollars(l.amount)}`).join(', ')
					: row.suggestion.lines
						? row.suggestion.lines.map((l) => `${l.accountId} ${dollars(l.amount)}`).join(', ')
						: row.suggestion.tier === 'match' ? 'Match existing entry' : 'Manual review',
				automatedClose.postedRows[index].status,
			])),
		'In February, `meals` rises from ' + dollars(automatedClose.fluxItem.prior) + ' to ' + dollars(automatedClose.fluxItem.current) + ' (' + automatedClose.fluxItem.detail + '). `get_close_status` flags ' + code(automatedClose.fluxItem.key) + ' under `review_items`. Attempting to close with `acceptFailedChecks: true` is refused: "' + automatedClose.refusal + '"',
		'After acknowledging ' + code(automatedClose.fluxItem.key) + ' with the note "' + automatedClose.note + '", February closes on ' + automatedClose.closed.periodEnd + ' with `review_items` passing and the acknowledgment copied into the close record.',
		'## Back up the database',
		'The backup of the Books is a D1 export: one SQL file with the schema, the triggers, and each row. The test exports the database of the Worker, loads the file in an empty SQLite database, and compares the Journal, the Invoices, the Bills, the close records, the access records, and the statement rows. The triggers of the restored database refuse a change to a posted line.',
		'## Change a posted record without the Worker',
		'The test opens the D1 database file with SQLite and sends each statement below. No statement goes through the Worker. The database refuses each one, and the Journal and the close records are the same after the attempts. A balanced entry in the open period with the next entry number posts with the same statements.',
		table(['Attempt', 'Statement', 'Response of the database'], guards.map(([action, sql, response]) => [action, code(sql), response])),
		'## Check the Journal with Beancount',
		'The test writes each posted entry of the reference Books to [accounting-scenarios.beancount](./accounting-scenarios.beancount). It also writes each account balance from the P&L and the Balance Sheet of the Worker as a Beancount balance assertion at five dates. `bean-check` computes the balances from the entries and fails on a difference of one cent. The test also checks that Beancount refuses an entry that does not balance.',
	].join('\n\n') + '\n'

	if (process.env.UPDATE_SCENARIOS === '1') {
		await writeFile(document, content)
		return
	}
	// The document is of a Worker with a bucket for documents. A Worker without one runs a close with one check less.
	if (process.env.LEDGER_TEST_NO_DOCUMENTS) return
	assert.equal(
		await readFile(document, 'utf8'),
		content,
		'Accounting scenarios changed. Review the postings and run npm run docs:scenarios.',
	)
}
