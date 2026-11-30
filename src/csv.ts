import { z } from 'zod'
import { databaseError, getBooksConfig, getJournalEntry, LedgerError, postJournalEntry, postJournalEntrySchema, replaceJournalEntry } from './core'
import { currentActor } from './actor'
import { getBillPayable } from './bills'
import { getInvoiceReceivable } from './documents'
import { overpaymentLine } from './receivables'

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
		billId: label.optional(),
		coding: z.record(label, label).optional(),
		postingDate: z.iso.date().optional(),
		acceptPossibleDuplicate: z.boolean().optional(),
		postAsSeparate: z.boolean().optional(),
		matchJournalLineId: label.optional(),
		replaceJournalEntryId: label.optional(),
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
	row_number: number
	bank_identity: string | null
	row_fingerprint: string | null
	occurrence: number | null
	journal_entry_id: string
	journal_line_id: string
	supersedes_source_key: string | null
	is_reversed: 0 | 1
}

type Candidate = {
	kind: 'duplicate' | 'correction' | 'match'
	journalEntryId: string
	journalLineId: string
	date: string
	description: string | null
	amount: string
}

type ValidRow = {
	rowNumber: number
	postingDate: string
	description: string
	amount: string
	sourceKey: string
	bankIdentity: string | null
	rowFingerprint: string
	occurrence: number
	status: 'ready' | 'already_posted' | 'possible_duplicate' | 'changed_transaction' | 'possible_match' | 'reversed_transaction'
	candidates: Candidate[]
	previous?: ImportedRow
	journalEntryId?: string
}

type PreviewRow = ValidRow | { rowNumber: number; error: string }

function importedCandidate(kind: 'duplicate' | 'correction', row: ImportedRow): Candidate {
	return {
		kind, journalEntryId: row.journal_entry_id, journalLineId: row.journal_line_id,
		date: row.bank_date, description: row.description, amount: row.amount,
	}
}

function addDays(date: string, days: number) {
	return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10)
}

async function classifyRows(db: D1Database, accountId: string, fingerprint: string, rows: ValidRow[]) {
	if (!rows.length) return
	const dates = rows.map((row) => row.postingDate).sort()
	const first = dates[0]
	const last = dates[dates.length - 1]
	const { results } = await db.prepare(`
		SELECT bank_import_rows.*, EXISTS (
			SELECT 1 FROM journal_entries WHERE reverses_entry_id = bank_import_rows.journal_entry_id AND posted = 1
		) AS is_reversed FROM bank_import_rows WHERE account_id = ? AND (
			bank_date BETWEEN ? AND ? OR file_fingerprint = ?
			OR bank_identity IN (SELECT value FROM json_each(?))
		)
	`).bind(accountId, first, last, fingerprint, JSON.stringify(rows.flatMap((row) => row.bankIdentity ?? []))).all<ImportedRow>()
	const uploaded = new Map(results.filter((row) => row.file_fingerprint === fingerprint).map((row) => [row.row_number, row]))
	const superseded = new Set(results.map((row) => row.supersedes_source_key))
	const live = results.filter((row) => !superseded.has(row.source_key))
	const identities = new Map(live.map((row) => [row.bank_identity, row]))
	const content = new Map(live.filter((row) => !row.bank_identity && row.row_fingerprint)
		.map((row) => [JSON.stringify([row.row_fingerprint, row.occurrence]), row]))
	const byDescription = new Map<string, ImportedRow[]>()
	const key = (date: string, amount: string, description: string) => JSON.stringify([date, amount, descriptionKey(description)])
	for (const row of live) {
		if (row.file_fingerprint === fingerprint) continue
		const candidateKey = key(row.bank_date, row.amount, row.description)
		const candidates = byDescription.get(candidateKey) ?? []
		candidates.push(row)
		byDescription.set(candidateKey, candidates)
	}
	const { results: lines } = await db.prepare(`
		SELECT journal_entry_id AS journalEntryId, journal_line_id AS journalLineId,
			match_date AS date, memo AS description, CAST(amount AS TEXT) AS amount
		FROM unmatched_statement_lines
		WHERE account_id = ? AND match_date BETWEEN ? AND ?
			AND amount IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
		ORDER BY match_date, journal_line_id
	`).bind(accountId, addDays(first, -7), addDays(last, 7), JSON.stringify(rows.map((row) => row.amount)))
		.all<Omit<Candidate, 'kind'>>()
	const linesByAmount = new Map<string, typeof lines>()
	for (const line of lines) {
		const matches = linesByAmount.get(line.amount) ?? []
		matches.push(line)
		linesByAmount.set(line.amount, matches)
	}
	const seenBankIds = new Set<string>()
	for (const row of rows) {
		const uploadedRow = uploaded.get(row.rowNumber)
		const exact = uploadedRow ?? (row.bankIdentity ? identities.get(row.bankIdentity) :
			content.get(JSON.stringify([row.rowFingerprint, row.occurrence])))
		const repeatedId = row.bankIdentity && seenBankIds.has(row.bankIdentity)
		if (row.bankIdentity) seenBankIds.add(row.bankIdentity)
		if (exact) {
			row.previous = exact
			row.journalEntryId = exact.journal_entry_id
			if (exact.bank_date === row.postingDate && exact.amount === row.amount) {
				row.status = exact.is_reversed && !superseded.has(exact.source_key) ? 'reversed_transaction' : 'already_posted'
				row.candidates.push(importedCandidate('duplicate', exact))
			} else {
				row.status = row.bankIdentity && !uploadedRow && !repeatedId ? 'changed_transaction' : 'possible_duplicate'
				row.candidates.push(importedCandidate(row.status === 'changed_transaction' ? 'correction' : 'duplicate', exact))
			}
			// A correction posts a new amount, so it also shows the lines that the new amount can match.
			if (row.status !== 'changed_transaction') continue
		}
		const overlaps = exact ? [] : byDescription.get(key(row.postingDate, row.amount, row.description)) ?? []
		for (const candidate of overlaps) {
			if (!row.bankIdentity || !candidate.bank_identity) row.candidates.push(importedCandidate('duplicate', candidate))
		}
		const hasDuplicate = !exact && (repeatedId || row.candidates.length > 0)
		const after = addDays(row.postingDate, -7)
		const before = addDays(row.postingDate, 7)
		for (const line of linesByAmount.get(row.amount) ?? []) {
			if (line.date >= after && line.date <= before) {
				row.candidates.push({ kind: 'match', ...line })
			}
		}
		if (exact) continue
		if (hasDuplicate) row.status = 'possible_duplicate'
		else if (row.candidates.length) row.status = 'possible_match'
	}
}

function saveStatementRow(
	db: D1Database, row: ValidRow, accountId: string, fingerprint: string, entryId: string,
	lineId: string | null, prior: ImportedRow | undefined, enforceMatchReview = false,
) {
	return db.prepare(`
		INSERT INTO bank_import_rows (
			source_key, account_id, bank_date, description, amount, file_fingerprint, row_number,
			bank_identity, row_fingerprint, occurrence, journal_entry_id, journal_line_id,
			supersedes_source_key, linked_by
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
			CASE WHEN ? AND EXISTS (
				SELECT 1 FROM unmatched_statement_lines
				WHERE account_id = ? AND amount = CAST(? AS INTEGER) AND match_date BETWEEN ? AND ?
					AND journal_entry_id != ?
			) THEN NULL ELSE
				COALESCE(?, (SELECT id FROM journal_lines WHERE entry_id = ? AND line_number = 1))
			END, ?, ?)
	`).bind(row.sourceKey, accountId, row.postingDate, row.description, row.amount, fingerprint, row.rowNumber,
		row.bankIdentity, row.rowFingerprint, row.occurrence, entryId,
		enforceMatchReview ? 1 : 0, accountId, row.amount, addDays(row.postingDate, -7), addDays(row.postingDate, 7), entryId,
		lineId, entryId, prior?.source_key ?? null, currentActor().id)
}

export async function importBankCsv(db: D1Database, input: ImportInput) {
	const { books, accounts } = await getBooksConfig(db)
	if (!books) throw new LedgerError('Set up the Books before importing a bank CSV.')
	if (!accounts.some((account) => account.id === input.accountId && ['asset', 'liability'].includes(account.classification))) {
		throw new LedgerError('Choose an Asset or Liability account for the statement CSV.')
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
	const columnOrder = names.map((name, index) => ({ name, index }))
		.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))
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
			const [sourceKey, bankIdentity, rowFingerprint] = await Promise.all([
				hash(JSON.stringify([input.accountId, ['row', fingerprint, rowNumber]])),
				bankId ? hash(JSON.stringify([input.accountId, ['id', bankId]])) : null,
				hash(JSON.stringify(columnOrder.map(({ name, index }) => [name, record[index].trim()]))),
			])
			return {
				rowNumber, postingDate: date, description, amount: String(amount), sourceKey, bankIdentity,
				rowFingerprint, occurrence: 1, status: 'ready', candidates: [],
			}
		} catch (error) {
			if (!(error instanceof LedgerError)) throw error
			return { rowNumber, error: error.message }
		}
	}))

	const valid = preview.filter((row) => 'sourceKey' in row)
	const occurrences = new Map<string, number>()
	for (const row of valid) {
		row.occurrence = (occurrences.get(row.rowFingerprint) ?? 0) + 1
		occurrences.set(row.rowFingerprint, row.occurrence)
	}
	await classifyRows(db, input.accountId, fingerprint, valid)
	if (input.mode === 'preview') return { currency: books.currency, fingerprint, rows: preview.map((row) => {
		if ('error' in row) return row
		const { sourceKey, bankIdentity, previous, ...visible } = row
		return { ...visible, hasBankId: Boolean(bankIdentity) }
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
			if (row.status === 'reversed_transaction') {
				throw new LedgerError('A reversal changed the Journal Entry linked to this row. Review the statement and the reversal.')
			}
			if (row.status === 'possible_duplicate' && (!selection.acceptPossibleDuplicate || row.previous)) {
				throw new LedgerError('Review the existing or possible duplicate before posting.')
			}
			const previous = row.status === 'changed_transaction' ? row.previous : undefined
			if (selection.replaceJournalEntryId !== previous?.journal_entry_id) {
				throw new LedgerError('Review the changed bank transaction and confirm the current Journal Entry to replace.')
			}
			if (selection.matchJournalLineId) {
				if (selection.invoiceId || selection.billId || selection.offsetAccountId || previous) {
					throw new LedgerError('Choose an existing Journal Line or a new posting.')
				}
				const match = row.candidates.find((candidate) =>
					candidate.kind === 'match' && candidate.journalLineId === selection.matchJournalLineId)
				if (!match) throw new LedgerError('Preview again and choose a current match.')
				try {
					await saveStatementRow(db, row, input.accountId, fingerprint, match.journalEntryId, match.journalLineId, undefined).run()
				} catch (error) {
					await databaseError(db, error)
				}
				row.status = 'already_posted'
				row.journalEntryId = match.journalEntryId
				outcomes.push({ rowNumber: row.rowNumber, status: 'matched', journalEntryId: match.journalEntryId })
				continue
			}
			if (row.candidates.some((candidate) => candidate.kind === 'match') && !selection.postAsSeparate) {
				throw new LedgerError('Match this row to the existing Journal Line or confirm that this is a separate transaction.')
			}
			if ([selection.invoiceId, selection.billId, selection.offsetAccountId].filter(Boolean).length > 1) {
				throw new LedgerError('Choose one of an Invoice, a Bill, or an offset account.')
			}

			const amount = BigInt(row.amount)
			if (selection.invoiceId && amount < 0n) throw new LedgerError('Match an Invoice to a money-in transaction.')
			if (selection.billId && amount > 0n) throw new LedgerError('Match a Bill to a money-out transaction.')
			const receipt = selection.invoiceId ? await getInvoiceReceivable(db, selection.invoiceId) : undefined
			const payment = selection.billId ? await getBillPayable(db, selection.billId) : undefined
			const priorEntry = previous ? await getJournalEntry(db, previous.journal_entry_id) : undefined
			const priorApplication = priorEntry?.lines.reduce((sum, line) => {
				if ((selection.invoiceId && line.source?.type === 'invoice' && line.source.id === selection.invoiceId) ||
					(selection.billId && line.source?.type === 'bill' && line.source.id === selection.billId)) {
					return sum + BigInt(line.amount)
				}
				return sum
			}, 0n) ?? 0n
			const receivableDue = receipt ? receipt.balanceDue - priorApplication : 0n
			const payableDue = payment ? payment.balanceDue + priorApplication : 0n
			if (receipt && receivableDue <= 0n) {
				throw new LedgerError('The receipt is more than the balance due on the Invoice.')
			}
			if (payment && -amount > payableDue) {
				throw new LedgerError('The payment is more than the balance due on the Bill.')
			}
			const offsetAccountId = receipt?.accountId ?? payment?.accountId ?? selection.offsetAccountId
			if (!offsetAccountId || offsetAccountId === input.accountId) throw new LedgerError('Choose a different offset account.')
			// The part of a receipt above the balance due of its Invoice is a credit of the customer.
			const excess = receipt && amount > receivableDue ? amount - receivableDue : 0n
			const document = selection.invoiceId
				? { type: 'invoice', id: selection.invoiceId }
				: selection.billId ? { type: 'bill', id: selection.billId } : undefined
			const journal = postJournalEntrySchema.parse({
				postingDate: selection.postingDate ?? row.postingDate,
				eventDate: selection.postingDate ? row.postingDate : undefined,
				memo: row.description,
				idempotencyKey: 'bank-csv:' + row.sourceKey,
				source: { type: 'bank_csv', id: row.sourceKey },
				contactId: receipt?.contactId ?? payment?.contactId,
				lines: [
					{ accountId: input.accountId, amount: row.amount, coding: selection.coding },
					{ accountId: offsetAccountId, amount: String(excess - amount), coding: selection.coding, source: document },
					...(excess && receipt ? [await overpaymentLine(db, receipt.contactId, excess)] : []),
				],
			})
			const options = {
				after: (entryId: string) => [
					saveStatementRow(db, row, input.accountId, fingerprint, entryId, null, previous, !selection.postAsSeparate),
				],
			}
			const entry = previous
				? await replaceJournalEntry(db, previous.journal_entry_id, journal, options)
				: await postJournalEntry(db, journal, options)
			row.status = 'already_posted'
			row.journalEntryId = entry.id
			outcomes.push({
				rowNumber: row.rowNumber, status: previous ? 'corrected' : 'posted', journalEntryId: entry.id,
				...(previous ? { replacedJournalEntryId: previous.journal_entry_id } : {}),
			})
		} catch (error) {
			if (!(error instanceof LedgerError || error instanceof z.ZodError)) throw error
			outcomes.push({
				rowNumber: selection.rowNumber, status: 'needs_review', error: error.message,
				candidates: row && 'candidates' in row ? row.candidates : [],
			})
		}
	}
	return { currency: books.currency, fingerprint, rows: outcomes }
}
