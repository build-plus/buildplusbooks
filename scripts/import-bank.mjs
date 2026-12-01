import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { MAX_POST_ROWS, splitStatementCsv, statementFingerprint } from './statement-file.mjs'
import { uploadDocument } from './upload.mjs'

async function run() {
	const [csvPath, optionsPath] = process.argv.slice(2)
	if (!csvPath || !optionsPath || !process.env.LEDGER_URL || !process.env.LEDGER_AGENT_TOKEN) {
		throw new Error('Set LEDGER_URL and LEDGER_AGENT_TOKEN. Run npm run import:bank -- file.csv options.json.')
	}
	const url = new URL('/mcp', process.env.LEDGER_URL)
	if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
		throw new Error('Use an HTTPS Ledger URL.')
	}
	const [csv, optionsText] = await Promise.all([readFile(csvPath, 'utf8'), readFile(optionsPath, 'utf8')])
	const options = JSON.parse(optionsText)
	const selectedPreviewRows = new Set(options.previewRows ?? [])
	const isPreview = !options.rows?.length
	// A file too large for one call goes in parts. Row numbers in the options and the output are rows of the file.
	const parts = splitStatementCsv(csv, { mapping: options.mapping })
	const split = parts.length > 1
	const place = new Map(parts.flatMap((part, index) =>
		part.rowNumbers.map((rowNumber, offset) => [rowNumber, { index, rowNumber: offset + 2 }])))
	const calls = []
	const rows = []
	if (options.rows?.length) {
		const selections = parts.map(() => [])
		for (const selection of options.rows) {
			const target = split ? place.get(selection.rowNumber) : { index: 0, rowNumber: selection.rowNumber }
			if (target) selections[target.index].push({ ...selection, rowNumber: target.rowNumber })
			else rows.push({ rowNumber: selection.rowNumber, status: 'needs_review', error: 'The selected row is not in this CSV.', candidates: [] })
		}
		selections.forEach((group, index) => {
			for (let start = 0; start < group.length; start += MAX_POST_ROWS) calls.push({ part: parts[index], rows: group.slice(start, start + MAX_POST_ROWS) })
		})
	} else calls.push(...parts.map((part) => ({ part, rows: undefined })))
	const client = new Client({ name: 'ledger-csv-import', version: '0.1.0' })
	await client.connect(new StreamableHTTPClientTransport(url, {
		requestInit: { headers: { Authorization: 'Bearer ' + process.env.LEDGER_AGENT_TOKEN } },
	}))
	try {
		let currency
		let fingerprint
		const results = []
		// The custom scenarios with a statement rule for a posted row, each with its latest result.
		const scenarioRuns = new Map()
		for (let batchIndex = 0; batchIndex < calls.length; batchIndex++) {
			const { part, rows: group } = calls[batchIndex]
			try {
				const response = await client.callTool({
					name: 'import_bank_csv',
					arguments: {
						mode: group ? 'post' : 'preview',
						csv: part.csv,
						accountId: options.accountId,
						mapping: options.mapping,
						rows: group,
					},
				})
				if (response.isError) throw new Error(response.content[0]?.text ?? 'CSV import failed.')
				const result = response.structuredContent?.result
				currency = result.currency
				fingerprint = result.fingerprint
				for (const run of result.scenarioRuns ?? []) scenarioRuns.set(run.id, run)
				results.push(...split ? result.rows.map((row) => ({ ...row, rowNumber: part.rowNumbers[row.rowNumber - 2] })) : result.rows)
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error)
				if (!isPreview && results.length > 0) {
					const committed = results.filter((row) => !['needs_review', 'already_posted'].includes(row.status))
					const rowNums = committed.map((row) => row.rowNumber)
					const previewNums = rowNums.length <= 20 ? rowNums.join(', ') : `${rowNums.slice(0, 20).join(', ')} (+${rowNums.length - 20} more)`
					throw new Error(
						`Batch ${batchIndex + 1} of ${calls.length} failed: ${detail}\n`
						+ `Already committed before this failure: ${committed.length} row(s)${rowNums.length ? ` (CSV rows: ${previewNums})` : ''}.\n`
						+ `Re-running this command is safe: committed rows are skipped as already_posted.`,
					)
				}
				throw error
			}
		}
		rows.unshift(...results)
		const counts = Object.create(null)
		for (const row of rows) {
			const status = row.status ?? 'invalid'
			counts[status] = (counts[status] ?? 0) + 1
			if (row.postDateToRecord) counts.post_date_to_record = (counts.post_date_to_record ?? 0) + 1
		}
		const visible = !isPreview ? rows : selectedPreviewRows.size
			? rows.filter((row) => selectedPreviewRows.has(row.rowNumber))
			: options.reviewOnly ? rows.filter((row) => row.postDateToRecord || !['ready', 'already_posted'].includes(row.status)) : rows
		const file = !split ? { fingerprint } : {
			chunks: await Promise.all(parts.map(async ({ csv: text, firstRow, lastRow }) => ({ fingerprint: await statementFingerprint(text), firstRow, lastRow }))),
		}
		// The Books keep the text of each part that posts. A file that went in parts is also kept whole, as it
		// came from the bank, with a link to the fingerprint of each part.
		if (split && !isPreview && rows.some((row) => !['needs_review', 'already_posted'].includes(row.status))) {
			try {
				const document = await uploadDocument(client, {
					bytes: Buffer.from(csv, 'utf8'), kind: 'statement_csv', fileName: basename(csvPath), contentType: 'text/csv',
					links: file.chunks.map((chunk) => ({ type: 'statement_file', id: chunk.fingerprint })),
				})
				file.document = { id: document.id, sha256: document.sha256 }
			} catch (error) {
				// The rows are posted. Books with no bucket keep no file, and a file above 25 MB is not kept whole.
				file.documentNotStored = error.message
			}
		}
		process.stdout.write(JSON.stringify({
			currency, ...file, counts, rows: visible, ...(scenarioRuns.size ? { scenarioRuns: [...scenarioRuns.values()] } : {}),
		}, null, 2) + '\n')
		if (rows.some((row) => row.status === 'needs_review')) process.exitCode = 2
	} finally {
		await client.close()
	}
}

run().catch((error) => {
	process.stderr.write(error.message + '\n')
	process.exitCode = 1
})
