import { readFile } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fitsOneCall, MAX_CHARS, MAX_ROWS, readStatementCsv, statementRowsBetween } from './statement-file.mjs'

// Reconciles a bank or card account with its statement file. The options file
// gives accountId, the mapping of the import, and through (the statement date),
// and can give complete, acceptWarnings, and note. The CSV goes to the Books,
// not to the chat. The result lists each row of the statement period that is
// not imported. A file too large for one call sends only the rows of the
// statement period: after the previous reconciliation, through the date.
async function run() {
	const [csvPath, optionsPath] = process.argv.slice(2)
	if (!csvPath || !optionsPath || !process.env.LEDGER_URL || !process.env.LEDGER_AGENT_TOKEN) {
		throw new Error('Set LEDGER_URL and LEDGER_AGENT_TOKEN. Run npm run reconcile -- statement.csv options.json.')
	}
	const url = new URL('/mcp', process.env.LEDGER_URL)
	if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
		throw new Error('Use an HTTPS Ledger URL.')
	}
	const [csv, optionsText] = await Promise.all([readFile(csvPath, 'utf8'), readFile(optionsPath, 'utf8')])
	const { mapping, ...options } = JSON.parse(optionsText)
	const client = new Client({ name: 'ledger-reconcile', version: '0.1.0' })
	await client.connect(new StreamableHTTPClientTransport(url, {
		requestInit: { headers: { Authorization: 'Bearer ' + process.env.LEDGER_AGENT_TOKEN } },
	}))
	const reconcile = async (args) => {
		const response = await client.callTool({ name: 'reconcile_account', arguments: args })
		if (response.isError) throw new Error(response.content[0]?.text ?? 'The reconciliation failed.')
		return response.structuredContent?.result
	}
	try {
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
	} finally {
		await client.close()
	}
}

run().catch((error) => {
	process.stderr.write(error.message + '\n')
	process.exitCode = 1
})
