import { z } from 'zod'
import { getBooksConfig, LedgerError, postJournalEntry, postJournalEntrySchema } from './core'
import { getInvoiceReceivable } from './documents'

const label = z.string().trim().min(1).max(128)
export const importBankCsvSchema = z.object({
	mode: z.enum(['preview', 'post']),
	csv: z.string().min(1).max(150_000),
	accountId: label,
	mapping: z.object({
		date: label,
		description: label,
		transactionId: label.optional(),
		dateFormat: z.enum(['iso', 'mdy', 'dmy']).optional(),
		amount: z.discriminatedUnion('kind', [
			z.object({ kind: z.literal('signed'), column: label, inflowsPositive: z.boolean().optional() }),
			z.object({ kind: z.literal('separate'), moneyIn: label, moneyOut: label }),
		]),
	}),
	rows: z.array(z.object({
		rowNumber: z.number().int().min(2).max(1001),
		offsetAccountId: label.optional(),
		invoiceId: label.optional(),
		coding: z.record(label, label).optional(),
		acceptPossibleDuplicate: z.boolean().optional(),
	})).max(5).optional(),
}).superRefine(({ mode, rows }, ctx) => {
	if (mode === 'post' && !rows?.length) {
		ctx.addIssue({ code: 'custom', path: ['rows'], message: 'Select one to five preview rows to post.' })
	}
})

type ImportInput = z.infer<typeof importBankCsvSchema>

function readCsv(csv: string) {
	const table: string[][] = []
	let record: string[] = []
	let field = ''
	let state: 'open' | 'quoted' | 'closed' = 'open'
	const endField = () => {
		record.push(field)
		field = ''
		state = 'open'
	}
	const endRecord = () => {
		endField()
		if (record.some((value) => value.trim())) table.push(record)
		record = []
		if (table.length > 1001) throw new LedgerError('Split the CSV into files of at most 1,000 transactions.')
	}

	const source = csv.replace(/^\uFEFF/, '')
	for (let index = 0; index < source.length; index++) {
		const character = source[index]
		if (state === 'quoted') {
			if (character !== '"') field += character
			else if (source[index + 1] === '"') {
				field += '"'
				index++
			} else state = 'closed'
			continue
		}
		if (character === ',') endField()
		else if (character === '\r' || character === '\n') {
			if (character === '\r' && source[index + 1] === '\n') index++
			endRecord()
		} else if (character === '"' && state === 'open' && !field) state = 'quoted'
		else if (state === 'closed' || character === '"') throw new LedgerError('Check the quote marks in the CSV.')
		else field += character
	}
	if (state === 'quoted') throw new LedgerError('A quoted CSV field is incomplete.')
	endRecord()
	const [header, ...rows] = table
	if (!header?.length || !rows.length) throw new LedgerError('The CSV needs a header and at least one transaction.')
	const names = header.map((name) => name.trim())
	if (new Set(names).size !== names.length) throw new LedgerError('The CSV has duplicate column names.')
	return { names, rows }
}

function postingDate(value: string, format: 'iso' | 'mdy' | 'dmy') {
	let iso = value.trim()
	if (format !== 'iso') {
		const match = iso.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/)
		if (!match) throw new LedgerError('The transaction date does not match the selected format.')
		const [, first, second, year] = match
		const [month, day] = format === 'mdy' ? [first, second] : [second, first]
		iso = year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0')
	}
	const time = Date.parse(iso)
	if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(time) ||
		new Date(time).toISOString().slice(0, 10) !== iso) {
		throw new LedgerError('The transaction date is invalid.')
	}
	return iso
}

function minorUnits(value: string, scale: number, allowEmpty = false) {
	const text = value.trim()
	if (allowEmpty && !text) return 0n
	const match = text.match(/^([+-]?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/)
	if (!match || (match[3]?.length ?? 0) > scale) {
		throw new LedgerError('Enter a decimal amount in the Books currency.')
	}
	return BigInt(match[2].replaceAll(',', '') + (match[3] ?? '').padEnd(scale, '0')) *
		(match[1] === '-' ? -1n : 1n)
}

async function hash(value: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function descriptionKey(value: string) {
	return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

interface ImportedRow {
	source_key: string
	bank_date: string
	description: string
	amount: string
	file_fingerprint: string
	has_bank_id: 0 | 1
	journal_entry_id: string
}

type PreviewRow =
	| { rowNumber: number; error: string }
	| {
			rowNumber: number
			postingDate: string
			description: string
			amount: string
			sourceKey: string
			bankId: string
			status: 'ready' | 'already_posted' | 'possible_duplicate'
			journalEntryId?: string
	  }

export async function importBankCsv(db: D1Database, input: ImportInput) {
	const { books, accounts } = await getBooksConfig(db)
	if (!books) throw new LedgerError('Set up the Books before importing a bank CSV.')
	if (!accounts.some((account) => account.id === input.accountId && account.classification === 'asset')) {
		throw new LedgerError('Choose an Asset account for the bank CSV.')
	}
	const { mapping } = input
	const { names, rows } = readCsv(input.csv)
	function column(name: string) {
		const index = names.indexOf(name)
		if (index < 0) throw new LedgerError('CSV column "' + name + '" is missing.')
		return index
	}
	const dateColumn = column(mapping.date)
	const descriptionColumn = column(mapping.description)
	const transactionColumn = mapping.transactionId ? column(mapping.transactionId) : undefined
	const amountColumns: { kind: 'signed'; signed: number; sign: bigint } | { kind: 'separate'; moneyIn: number; moneyOut: number } = mapping.amount.kind === 'signed'
		? { kind: 'signed', signed: column(mapping.amount.column), sign: mapping.amount.inflowsPositive === false ? -1n : 1n }
		: { kind: 'separate', moneyIn: column(mapping.amount.moneyIn), moneyOut: column(mapping.amount.moneyOut) }
	const fingerprint = await hash(input.csv)
	const preview = await Promise.all(rows.map(async (record, index): Promise<PreviewRow> => {
		const rowNumber = index + 2
		try {
			if (record.length !== names.length) throw new LedgerError('The column count differs from the header.')
			const date = postingDate(record[dateColumn], mapping.dateFormat ?? 'iso')
			const description = record[descriptionColumn].trim().slice(0, 300)
			const amount = amountColumns.kind === 'signed'
				? minorUnits(record[amountColumns.signed], books.currencyScale) * amountColumns.sign
				: minorUnits(record[amountColumns.moneyIn], books.currencyScale, true) -
				  minorUnits(record[amountColumns.moneyOut], books.currencyScale, true)
			if (!amount) throw new LedgerError('The transaction amount must be nonzero.')
			const bankId = transactionColumn === undefined ? '' : record[transactionColumn].trim()
			const identity = bankId ? ['id', bankId] : ['row', fingerprint, rowNumber]
			const sourceKey = await hash(JSON.stringify([input.accountId, identity]))
			return { rowNumber, postingDate: date, description, amount: String(amount), sourceKey, bankId, status: 'ready' }
		} catch (error) {
			if (!(error instanceof LedgerError)) throw error
			return { rowNumber, error: error.message }
		}
	}))

	const valid = preview.filter((row) => 'sourceKey' in row)
	if (valid.length) {
		const dates = valid.map((row) => row.postingDate).sort()
		const { results } = await db.prepare(
			'SELECT * FROM bank_import_rows WHERE account_id = ? AND (bank_date BETWEEN ? AND ? OR source_key IN (SELECT value FROM json_each(?)))',
		).bind(input.accountId, dates[0], dates[dates.length - 1], JSON.stringify(valid.map((row) => row.sourceKey))).all<ImportedRow>()
		const existing = new Map(results.map((row) => [row.source_key, row]))
		const byDescription = new Map<string, ImportedRow[]>()
		const seen = new Set<string>()
		const key = (date: string, amount: string, description: string) =>
			JSON.stringify([date, amount, descriptionKey(description)])
		for (const row of results) {
			if (row.file_fingerprint === fingerprint) continue
			const candidateKey = key(row.bank_date, row.amount, row.description)
			const candidates = byDescription.get(candidateKey) ?? []
			candidates.push(row)
			byDescription.set(candidateKey, candidates)
		}
		for (const row of valid) {
			const exact = existing.get(row.sourceKey)
			if (exact) {
				row.status = exact.bank_date === row.postingDate && exact.amount === row.amount
					? 'already_posted' : 'possible_duplicate'
				row.journalEntryId = exact.journal_entry_id
			} else if (seen.has(row.sourceKey) || byDescription.get(key(row.postingDate, row.amount, row.description))?.some((entry) =>
				!row.bankId || !entry.has_bank_id,
			)) {
				row.status = 'possible_duplicate'
			}
			seen.add(row.sourceKey)
		}
	}
	if (input.mode === 'preview') return { currency: books.currency, fingerprint, rows: preview.map((row) => {
		if ('error' in row) return row
		const { sourceKey, bankId, ...visible } = row
		return { ...visible, hasBankId: Boolean(bankId) }
	}) }

	const byNumber = new Map(preview.map((row) => [row.rowNumber, row]))
	const outcomes = []
	for (const selection of input.rows ?? []) {
		const row = byNumber.get(selection.rowNumber)
		try {
			if (!row) throw new LedgerError('The selected row is not in this CSV.')
			if ('error' in row) throw new LedgerError(row.error)
			if (row.status === 'already_posted') {
				outcomes.push({ rowNumber: row.rowNumber, status: 'already_posted', journalEntryId: row.journalEntryId })
				continue
			}
			if (row.status === 'possible_duplicate' && (!selection.acceptPossibleDuplicate || row.journalEntryId)) {
				throw new LedgerError('Review the existing or possible duplicate before posting.')
			}
			if (selection.invoiceId && selection.offsetAccountId) throw new LedgerError('Choose either an Invoice or an offset account.')
			if (selection.invoiceId && BigInt(row.amount) < 0n) throw new LedgerError('Match an Invoice to a money-in transaction.')
			const receipt = selection.invoiceId ? await getInvoiceReceivable(db, selection.invoiceId) : undefined
			const offsetAccountId = receipt?.accountId ?? selection.offsetAccountId
			if (!offsetAccountId || offsetAccountId === input.accountId) throw new LedgerError('Choose a different offset account.')
			const entry = await postJournalEntry(db, postJournalEntrySchema.parse({
				postingDate: row.postingDate,
				memo: row.description,
				idempotencyKey: 'bank-csv:' + row.sourceKey,
				source: { type: 'bank_csv', id: row.sourceKey },
				contactId: receipt?.contactId,
				lines: [
					{ accountId: input.accountId, amount: row.amount, coding: selection.coding },
					{
						accountId: offsetAccountId,
						amount: String(-BigInt(row.amount)),
						coding: selection.coding,
						source: selection.invoiceId ? { type: 'invoice', id: selection.invoiceId } : undefined,
					},
				],
			}), {
				after: (entryId) => [db.prepare(
					'INSERT INTO bank_import_rows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
				).bind(row.sourceKey, input.accountId, row.postingDate, row.description, row.amount, fingerprint,
					row.rowNumber, row.bankId ? 1 : 0, entryId)],
			})
			row.status = 'already_posted'
			row.journalEntryId = entry.id
			outcomes.push({ rowNumber: row.rowNumber, status: 'posted', journalEntryId: entry.id })
		} catch (error) {
			if (!(error instanceof LedgerError || error instanceof z.ZodError)) throw error
			outcomes.push({ rowNumber: selection.rowNumber, status: 'needs_review', error: error.message })
		}
	}
	return { currency: books.currency, fingerprint, rows: outcomes }
}
