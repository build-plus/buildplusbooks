import { z } from 'zod'
import { controlAccountError, controlAccounts, databaseError, getBooksConfig, getJournalEntry, LedgerError, postJournalEntry, postJournalEntrySchema, replaceJournalEntry } from './core'
import { currentActor, hasRole } from './actor'
import { getBillPayable } from './bills'
import { getInvoiceReceivable } from './documents'
import { overpaymentLine } from './receivables'
import { ruleCovers, runAccountingScenarios, statementRules } from './scenarios'

const label = z.string().trim().min(1).max(128)
const scenarioRef = z.string().min(1).max(64)
/** The text of a statement CSV. */
export const statementCsvSchema = z.string().min(1).max(150_000)
/** The columns of a statement CSV. */
export const statementMappingSchema = z.object({
	date: label,
	description: label,
	transactionId: label.optional(),
	dateFormat: z.enum(['iso', 'mdy', 'dmy']).optional(),
	amount: z.discriminatedUnion('kind', [
		z.object({ kind: z.literal('signed'), column: label, inflowsPositive: z.boolean().optional() }),
		z.object({ kind: z.literal('separate'), moneyIn: label, moneyOut: label }),
	]),
})
export const importBankCsvSchema = z.object({
	mode: z.enum(['preview', 'post']),
	csv: statementCsvSchema,
	accountId: label,
	mapping: statementMappingSchema,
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
		/** Post or match a row again after a reversal of its entry. A new statement row replaces the old one. */
		repostReversed: z.boolean().optional(),
		/**
		 * Post the row to an account outside a statement rule of a custom scenario. Name the scenario, or each
		 * scenario, whose rule the owner agreed to break for this row.
		 */
		acceptScenarioMismatch: z.union([scenarioRef, z.array(scenarioRef).min(1).max(10)]).optional(),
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
	id: number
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
	/** A duplicate record withdraws this row. It repeats the row of this Journal Entry. */
	is_duplicate: 0 | 1
	duplicate_of_entry: string | null
}

type Candidate = {
	kind: 'duplicate' | 'correction' | 'match'
	journalEntryId: string
	journalLineId: string
	date: string
	description: string | null
	amount: string
	/** The line waited for the bank at the latest reconciliation of the account, so it can match at any date. */
	outstanding?: true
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

/** A statement rule of a custom scenario that covers a row, with the accounts that the row can post to. */
type RowRule = { scenarioId: string; title: string; allowedAccountIds: string[] }

/** A selected row posts to an account outside the rules of these scenarios. */
class ScenarioMismatchError extends LedgerError {
	constructor(offsetAccountId: string, public readonly rules: RowRule[]) {
		super(rules.map(({ scenarioId, allowedAccountIds }) =>
			`The statement rule of scenario ${scenarioId} sends this row to ${allowedAccountIds.join(' or ')}, not ${offsetAccountId}.`).join(' ')
			+ ' Post it to an allowed account. To post it as selected, get the approval of the owner and set acceptScenarioMismatch to the scenario ID.', 409)
	}
}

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
		) AS is_reversed,
		EXISTS (SELECT 1 FROM bank_import_duplicates WHERE source_key = bank_import_rows.source_key) AS is_duplicate,
		(SELECT kept.journal_entry_id FROM bank_import_duplicates AS duplicate
			JOIN bank_import_rows AS kept ON kept.source_key = duplicate.duplicate_of
			WHERE duplicate.source_key = bank_import_rows.source_key) AS duplicate_of_entry
		FROM bank_import_rows WHERE account_id = ? AND (
			bank_date BETWEEN ? AND ? OR file_fingerprint = ?
			OR bank_identity IN (SELECT value FROM json_each(?))
		)
	`).bind(accountId, first, last, fingerprint, JSON.stringify(rows.flatMap((row) => row.bankIdentity ?? []))).all<ImportedRow>()
	const superseded = new Set(results.map((row) => row.supersedes_source_key))
	// The row that replaced each row. A posted row of an earlier file points to the entry of the latest row.
	const successor = new Map(results.filter((row) => row.supersedes_source_key).map((row) => [row.supersedes_source_key, row]))
	const latest = (row: ImportedRow) => {
		let current = row
		for (let next = successor.get(current.source_key); next; next = successor.get(current.source_key)) current = next
		return current
	}
	// A row of this file that was imported again has a later row with the same row number. The later one counts.
	const uploaded = new Map<number, ImportedRow>()
	for (const row of results) {
		if (row.file_fingerprint !== fingerprint) continue
		const current = uploaded.get(row.row_number)
		if (!current || superseded.has(current.source_key)) uploaded.set(row.row_number, row)
	}
	const live = results.filter((row) => !superseded.has(row.source_key))
	const identities = new Map(live.map((row) => [row.bank_identity, row]))
	const content = new Map(live.filter((row) => !row.bank_identity && row.row_fingerprint)
		.map((row) => [JSON.stringify([row.row_fingerprint, row.occurrence]), row]))
	const byDescription = new Map<string, ImportedRow[]>()
	const key = (date: string, amount: string, description: string) => JSON.stringify([date, amount, descriptionKey(description)])
	for (const row of live) {
		if (row.file_fingerprint === fingerprint || row.is_duplicate) continue
		const candidateKey = key(row.bank_date, row.amount, row.description)
		const candidates = byDescription.get(candidateKey) ?? []
		candidates.push(row)
		byDescription.set(candidateKey, candidates)
	}
	const { results: lines } = await db.prepare(`
		SELECT journal_entry_id AS journalEntryId, journal_line_id AS journalLineId,
			match_date AS date, memo AS description, CAST(amount AS TEXT) AS amount,
			journal_line_id IN (SELECT value FROM json_each(?5)) AS waiting
		FROM unmatched_statement_lines
		WHERE account_id = ?1 AND amount IN (SELECT CAST(value AS INTEGER) FROM json_each(?4))
			AND (match_date BETWEEN ?2 AND ?3 OR journal_line_id IN (SELECT value FROM json_each(?5)))
		ORDER BY match_date, journal_line_id
	`).bind(accountId, addDays(first, -7), addDays(last, 7), JSON.stringify(rows.map((row) => row.amount)),
		// The lines that waited for the bank at the latest reconciliation, such as a check that clears weeks later.
		(await db.prepare(`
			SELECT outstanding FROM bank_reconciliations WHERE account_id = ? AND reopened_at IS NULL
			ORDER BY through_date DESC LIMIT 1
		`).bind(accountId).first<{ outstanding: string }>())?.outstanding ?? '[]')
		.all<Omit<Candidate, 'kind' | 'outstanding'> & { waiting: number }>()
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
			if (exact.is_duplicate) {
				// The row repeats another row, so the transaction is posted with that row.
				row.status = 'already_posted'
				row.journalEntryId = exact.duplicate_of_entry ?? exact.journal_entry_id
				row.candidates.push(importedCandidate('duplicate', exact))
				continue
			}
			if (exact.bank_date === row.postingDate && exact.amount === row.amount) {
				if (exact.is_reversed && !superseded.has(exact.source_key)) row.status = 'reversed_transaction'
				else {
					row.status = 'already_posted'
					row.journalEntryId = latest(exact).journal_entry_id
					row.candidates.push(importedCandidate('duplicate', exact))
				}
			} else {
				row.status = row.bankIdentity && !uploadedRow && !repeatedId ? 'changed_transaction' : 'possible_duplicate'
				row.candidates.push(importedCandidate(row.status === 'changed_transaction' ? 'correction' : 'duplicate', exact))
			}
			// A correction posts a new amount, and a row whose entry was reversed can post again, so both
			// also show the rows that it may repeat and the lines that it can match.
			if (row.status !== 'changed_transaction' && row.status !== 'reversed_transaction') continue
		}
		const overlaps = !exact || row.status === 'reversed_transaction'
			? (byDescription.get(key(row.postingDate, row.amount, row.description)) ?? [])
				.filter((candidate) => candidate.source_key !== exact?.source_key)
			: []
		for (const candidate of overlaps) {
			if (!row.bankIdentity || !candidate.bank_identity) row.candidates.push(importedCandidate('duplicate', candidate))
		}
		const hasDuplicate = !exact && (repeatedId || row.candidates.length > 0)
		const after = addDays(row.postingDate, -7)
		const before = addDays(row.postingDate, 7)
		for (const line of linesByAmount.get(row.amount) ?? []) {
			const { waiting, ...candidate } = line
			if ((line.date >= after && line.date <= before) || (waiting && line.date <= row.postingDate)) {
				row.candidates.push({ kind: 'match', ...candidate, ...(waiting ? { outstanding: true as const } : {}) })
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
			// Some banks end each row with a comma that the header does not have. Empty fields after the header's columns are left out.
			if (record.length > names.length && record.slice(names.length).every((value) => !value.trim())) {
				record.length = names.length
			}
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
	// The statement rules of the custom scenarios that cover each row: the accounts that the owner confirmed for it.
	const rules = await statementRules(db, input.accountId)
	const rulesOf = (row: ValidRow): RowRule[] => rules
		.filter(({ check }) => ruleCovers(check, { bankDate: row.postingDate, description: row.description }))
		.map(({ scenarioId, title, check }) => ({ scenarioId, title, allowedAccountIds: check.allowedAccountIds }))
	if (input.mode === 'preview') return { currency: books.currency, fingerprint, rows: preview.map((row) => {
		if ('error' in row) return row
		const { sourceKey, bankIdentity, previous, ...visible } = row
		const scenarioRules = rulesOf(row)
		return { ...visible, hasBankId: Boolean(bankIdentity), ...(scenarioRules.length ? { scenarioRules } : {}) }
	}) }

	const byNumber = new Map(preview.map((row) => [row.rowNumber, row]))
	const outcomes = []
	// The scenarios with a rule for a row that this call linked to the Journal. Each one runs after the rows.
	const touched = new Set<string>()
	for (const selection of input.rows ?? []) {
		const row = byNumber.get(selection.rowNumber)
		try {
			if (!row) throw new LedgerError('The selected row is not in this CSV.')
			if ('error' in row) throw new LedgerError(row.error)
			if (row.status === 'already_posted') {
				outcomes.push({ rowNumber: row.rowNumber, status: 'already_posted', journalEntryId: row.journalEntryId })
				continue
			}
			if (row.status === 'reversed_transaction' && !selection.repostReversed) {
				throw new LedgerError('A reversal changed the Journal Entry of this row. To post or match the row again, set repostReversed. If the row repeats another row, record it with mark_duplicate_statement_row.')
			}
			if (row.status === 'possible_duplicate' && (!selection.acceptPossibleDuplicate || row.previous)) {
				throw new LedgerError('Review the existing or possible duplicate before posting.')
			}
			// A row whose entry was reversed links again with a new statement row that replaces the old one.
			const reposted = row.status === 'reversed_transaction' ? row.previous : undefined
			if (reposted && row.candidates.some(({ kind }) => kind === 'duplicate') && !selection.acceptPossibleDuplicate) {
				throw new LedgerError('Review the possible duplicate before posting the row again.')
			}
			if (reposted) {
				row.sourceKey = await hash(JSON.stringify([input.accountId, ['row', fingerprint, row.rowNumber], ['after', reposted.source_key]]))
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
					await saveStatementRow(db, row, input.accountId, fingerprint, match.journalEntryId, match.journalLineId, reposted).run()
				} catch (error) {
					await databaseError(db, error)
				}
				row.status = 'already_posted'
				row.journalEntryId = match.journalEntryId
				for (const { scenarioId } of rulesOf(row)) touched.add(scenarioId)
				outcomes.push({ rowNumber: row.rowNumber, status: reposted ? 'rematched' : 'matched', journalEntryId: match.journalEntryId })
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
			// A line of a control account with no document needs the role that posts such a line by hand.
			if (!receipt && !payment && controlAccounts(books).includes(offsetAccountId) && !hasRole(currentActor(), 'accountant')) {
				throw new LedgerError(controlAccountError, 403)
			}
			// A row of a statement rule posts to an account of the rule, unless the request names the scenario to break.
			const rowRules = rulesOf(row)
			const accepted = [selection.acceptScenarioMismatch ?? []].flat()
			const mismatched = rowRules.filter(({ scenarioId, allowedAccountIds }) =>
				!allowedAccountIds.includes(offsetAccountId) && !accepted.includes(scenarioId))
			if (mismatched.length) throw new ScenarioMismatchError(offsetAccountId, mismatched)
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
					saveStatementRow(db, row, input.accountId, fingerprint, entryId, null, previous ?? reposted, !selection.postAsSeparate),
				],
			}
			const entry = previous
				? await replaceJournalEntry(db, previous.journal_entry_id, journal, options)
				: await postJournalEntry(db, journal, options)
			row.status = 'already_posted'
			row.journalEntryId = entry.id
			for (const { scenarioId } of rowRules) touched.add(scenarioId)
			outcomes.push({
				rowNumber: row.rowNumber, status: previous ? 'corrected' : reposted ? 'reposted' : 'posted', journalEntryId: entry.id,
				...(previous ? { replacedJournalEntryId: previous.journal_entry_id } : {}),
			})
		} catch (error) {
			if (!(error instanceof LedgerError || error instanceof z.ZodError)) throw error
			outcomes.push({
				rowNumber: selection.rowNumber, status: 'needs_review', error: error.message,
				candidates: row && 'candidates' in row ? row.candidates : [],
				...(error instanceof ScenarioMismatchError ? { scenarioRules: error.rules } : {}),
			})
		}
	}
	// The scenarios of the rows that posted run against the Books, and each run is recorded.
	const scenarioRuns = touched.size ? (await runAccountingScenarios(db, 'import', [...touched])).scenarios : []
	return { currency: books.currency, fingerprint, rows: outcomes, ...(scenarioRuns.length ? { scenarioRuns } : {}) }
}

export const markDuplicateStatementRowSchema = z.strictObject({
	accountId: label,
	/** The reversed Journal Entry of the statement row that repeats another row. */
	journalEntryId: label,
	/** The Journal Entry of the row that it repeats. */
	duplicateOfJournalEntryId: label,
	note: z.string().trim().min(1).max(2000).optional(),
})

type StatementRowRef = { sourceKey: string; bankDate: string; description: string; amount: string; journalEntryId: string }

/**
 * Records that a statement row repeats another row of the same account, such
 * as one transaction in two overlapping exports. The entry of the repeated
 * row is reversed first. The record is permanent: the row leaves the
 * statement, and the importer shows it as posted with the other row.
 */
export async function markDuplicateStatementRow(db: D1Database, input: z.infer<typeof markDuplicateStatementRowSchema>) {
	// The current row of an entry in the account: the one that no later row replaces.
	const current = (entryId: string) => db.prepare(`
		SELECT source_key AS sourceKey, bank_date AS bankDate, description, amount, journal_entry_id AS journalEntryId
		FROM bank_import_rows AS row WHERE row.account_id = ? AND row.journal_entry_id = ?
			AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = row.source_key)
		ORDER BY row.id DESC LIMIT 1
	`).bind(input.accountId, entryId).first<StatementRowRef>()
	const [row, kept] = await Promise.all([current(input.journalEntryId), current(input.duplicateOfJournalEntryId)])
	if (!row) throw new LedgerError('No statement row of this account links Journal Entry ' + input.journalEntryId + '.', 404)
	if (!kept) throw new LedgerError('No statement row of this account links Journal Entry ' + input.duplicateOfJournalEntryId + '.', 404)
	const recorded = await db.prepare(`
		SELECT duplicate.duplicate_of AS duplicateOf, duplicate.note, duplicate.recorded_at AS recordedAt, grant.name AS recordedBy
		FROM bank_import_duplicates AS duplicate JOIN access_grants AS grant ON grant.id = duplicate.recorded_by
		WHERE duplicate.source_key = ?
	`).bind(row.sourceKey).first<{ duplicateOf: string; note: string | null; recordedAt: string; recordedBy: string }>()
	if (recorded && recorded.duplicateOf !== kept.sourceKey) {
		throw new LedgerError('This statement row is already recorded as a duplicate of another row.', 409)
	}
	if (!recorded) {
		try {
			await db.prepare(`
				INSERT INTO bank_import_duplicates (source_key, duplicate_of, note, recorded_at, recorded_by) VALUES (?, ?, ?, ?, ?)
			`).bind(row.sourceKey, kept.sourceKey, input.note ?? null, new Date().toISOString(), currentActor().id).run()
		} catch (error) {
			if (error instanceof Error && error.message.includes('bank_import_duplicate_invalid')) {
				throw new LedgerError('Record a duplicate for a row whose entry is reversed, of a row with the same date and amount whose entry is not reversed.', 409)
			}
			if (error instanceof Error && error.message.includes('UNIQUE constraint failed: bank_import_duplicates')) {
				throw new LedgerError('This statement row is already recorded as a duplicate.', 409)
			}
			await databaseError(db, error)
		}
	}
	const { sourceKey: _row, ...shownRow } = row
	const { sourceKey: _kept, ...shownKept } = kept
	return { row: shownRow, duplicateOf: shownKept }
}
