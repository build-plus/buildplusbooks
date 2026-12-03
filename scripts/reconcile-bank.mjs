import { readFile } from 'node:fs/promises'
import { callTool, runCli, withMcp } from './cli.mjs'
import { fitsOneCall, MAX_CHARS, MAX_ROWS, readStatementCsv, statementRowsBetween } from './statement-file.mjs'

// Reconciles a bank or card account with its statement file. A file too large for one call sends only
// the rows of the statement period (after the previous reconciliation, through the date).
runCli(async () => {
	const [csvPath, optionsPath] = process.argv.slice(2)
	if (!csvPath || !optionsPath || !process.env.LEDGER_URL || !process.env.LEDGER_AGENT_TOKEN) {
		throw new Error('Set LEDGER_URL and LEDGER_AGENT_TOKEN. Run npm run reconcile -- statement.csv options.json.')
	}
	const [csv, optionsText] = await Promise.all([readFile(csvPath, 'utf8'), readFile(optionsPath, 'utf8')])
	const { mapping, ...options } = JSON.parse(optionsText)
	await withMcp('ledger-reconcile', async (client) => {
		const reconcile = (args) => callTool(client, 'reconcile_account', args, 'The reconciliation failed.')
		let file = { csv, rowNumbers: null }
		let period
		if (!fitsOneCall(csv, readStatementCsv(csv).rows.length)) {
			// A review without the file writes nothing and gives the start of the statement period.
			const { complete, acceptWarnings, note, ...review } = options
			const { start } = await reconcile(review)
			period = { from: start.periodStart, through: options.through }
			file = statementRowsBetween(csv, mapping, period)
			const dates = (period.from ? 'from ' + period.from + ' ' : '') + 'through ' + period.through
			if (!file.rowNumbers.length) throw new Error('The statement file has no rows dated ' + dates + '.')
			if (!fitsOneCall(file.csv, file.rowNumbers.length)) {
				throw new Error('The rows of the statement file dated ' + dates + ' are more than ' + MAX_ROWS.toLocaleString('en-US') +
					' transactions or ' + MAX_CHARS.toLocaleString('en-US') + ' characters. Reconcile through an earlier statement date first.')
			}
		}
		const result = await reconcile({ ...options, statementFile: { csv: file.csv, mapping } })
		if (file.rowNumbers) {
			// Row numbers in the result are rows of the whole file.
			const rowOf = (rowNumber) => file.rowNumbers[rowNumber - 2] ?? rowNumber
			const renumber = (value) => {
				if (Array.isArray(value)) value.forEach(renumber)
				else if (value && typeof value === 'object') {
					if (typeof value.rowNumber === 'number') value.rowNumber = rowOf(value.rowNumber)
					if (value.code === 'statement_rows_not_imported') {
						value.message = value.message.replace(/\brow (\d+) \(/g, (_, rowNumber) => 'row ' + rowOf(Number(rowNumber)) + ' (')
					}
					Object.values(value).forEach(renumber)
				}
			}
			renumber(result)
			result.statementFile.rowsSent = { ...period, count: file.rowNumbers.length }
		}
		process.stdout.write(JSON.stringify(result, null, 2) + '\n')
		if (result.status !== 'reconciled') process.exitCode = 2
	})
})
