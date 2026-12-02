import { z } from 'zod'
import { controlAccountError, controlAccounts, databaseError, getBooksConfig, getJournalEntry, LedgerError, postJournalEntryId, postJournalEntrySchema, replaceJournalEntryId } from './core'
import { currentActor, hasRole } from './actor'
import { getBillPayable } from './bills'
import { type CodingTier, loadAccountHistory, type PayeeHistory, type RowSuggestion, suggestForRow } from './coding-suggestions'
import { getInvoiceReceivable } from './documents'
import { overpaymentLine } from './receivables'
import { ruleCovers, runAccountingScenarios, statementRules } from './scenarios'
import { payeeKey } from './statement-match'
import { hashStatementText, MAX_CHARS, MAX_POST_ROWS, MAX_ROWS, parseStatementDate, readStatementCsv, StatementFileError } from './statement-csv.mjs'
import { checkStatementSources, linkStatement, putStatementCsv, recordStatementCsv, requireBucket } from './storage'

const label = z.string().trim().min(1).max(128)
const scenarioRef = z.string().min(1).max(64)
/** The text of a statement CSV. */
export const statementCsvSchema = z.string().min(1).max(MAX_CHARS)
/** The columns of a statement CSV. */
export const statementMappingSchema = z.object({
	date: label,
	description: label,
	transactionId: label.optional(),
	/**
	 * The column of the date the bank posted each row, such as Post Date on a card export, when `date` maps the
	 * transaction date. Each row posts on its transaction date, and a reconciliation places it by the post date.
	 */
	postDate: label.optional(),
	dateFormat: z.enum(['iso', 'mdy', 'dmy']).optional(),
	amount: z.discriminatedUnion('kind', [
		z.object({ kind: z.literal('signed'), column: label, inflowsPositive: z.boolean().optional() }),
		z.object({ kind: z.literal('separate'), moneyIn: label, moneyOut: label }),
	]),
})
export const importBankCsvSchema = z.object({
	mode: z.enum(['preview', 'post']),
	csv: statementCsvSchema,
	sourceDocumentIds: z.array(z.string().regex(/^doc_[0-9a-f]{24}$/)).max(5).optional()
		.describe('Original statement CSV or PDF document IDs returned by create_upload. On post, link them to the imported CSV.'),
	accountId: label,
	mapping: statementMappingSchema,
	rows: z.array(z.object({
		rowNumber: z.number().int().min(2).max(MAX_ROWS + 1),
		offsetAccountId: label.optional(),
		invoiceId: label.optional(),
		billId: label.optional(),
		/** The Contact of a row posted to an offset account. An Invoice or a Bill gives its own Contact. */
		contactId: label.optional(),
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
		/**
		 * Accept the preview's coding suggestion in place of offsetAccountId, contactId, and coding.
		 * Pass the expected tier ('rule', 'history_high', or 'history_medium'), or an object pinning
		 * tier, rule, and/or lines; the post refuses the row if the suggestion changed.
		 */
		acceptSuggestion: z.union([
			z.enum(['rule', 'history_high', 'history_medium']),
			z.strictObject({
				tier: z.enum(['rule', 'history_high', 'history_medium']),
				rule: z.string().min(1).max(130).optional(),
				lines: z.array(z.strictObject({ accountId: label, amount: z.string() })).min(1).max(10).optional(),
			}),
		]).optional(),
	})).max(MAX_POST_ROWS).optional(),
}).superRefine(({ mode, rows }, ctx) => {
	if (mode === 'post' && !rows?.length) {
		ctx.addIssue({ code: 'custom', path: ['rows'], message: 'Select one to five preview rows to post.' })
	}
})

type ImportInput = z.infer<typeof importBankCsvSchema>

function readImportCsv(csv: string) {
	try {
		return readStatementCsv(csv, MAX_ROWS)
	} catch (error) {
		if (error instanceof StatementFileError) throw new LedgerError(error.message)
		throw error
	}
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
	post_date: string | null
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
	/** The post date of the row when the mapping has one and the row gives it. */
	postDate: string | null
	description: string
	amount: string
	sourceKey: string
	bankIdentity: string | null
	rowFingerprint: string
	occurrence: number
	status: 'ready' | 'already_posted' | 'possible_duplicate' | 'changed_transaction' | 'possible_match' | 'reversed_transaction'
	candidates: Candidate[]
	previous?: ImportedRow
	/** The live row of this transaction that a post records the post date on, when it has none yet. */
	postDateTarget?: ImportedRow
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

/** A selected row's coding suggestion changed between preview and post. */
class SuggestionChangedError extends LedgerError {
	constructor(public readonly suggestion: RowSuggestion, message: string) {
		super(message, 409)
	}
}

type RowProvenance = {
	scenarioId: string | null
	ruleKey: string | null
	revision: number | null
	codingTier: CodingTier | null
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
		WITH latest (outstanding) AS (
			SELECT COALESCE(
				(SELECT outstanding FROM bank_reconciliations WHERE account_id = ?1 AND reopened_at IS NULL
					ORDER BY through_date DESC LIMIT 1),
				'[]'
			)
		)
		SELECT journal_entry_id AS journalEntryId, journal_line_id AS journalLineId,
			match_date AS date, memo AS description, CAST(amount AS TEXT) AS amount,
			journal_line_id IN (SELECT value FROM json_each((SELECT outstanding FROM latest))) AS waiting
		FROM unmatched_statement_lines
		WHERE account_id = ?1 AND amount IN (SELECT CAST(value AS INTEGER) FROM json_each(?4))
			AND (match_date BETWEEN ?2 AND ?3 OR journal_line_id IN (SELECT value FROM json_each((SELECT outstanding FROM latest))))
		ORDER BY match_date, journal_line_id
	`).bind(accountId, addDays(first, -7), addDays(last, 7), JSON.stringify(rows.map((row) => row.amount)))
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
					const live = latest(exact)
					row.status = 'already_posted'
					row.previous = live
					row.journalEntryId = live.journal_entry_id
					row.candidates.push(importedCandidate('duplicate', exact))
					// A row that a later row replaced keeps no post date: the later row has its own file.
					if (!superseded.has(exact.source_key) && !exact.post_date) row.postDateTarget = exact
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
	provenance: RowProvenance = { scenarioId: null, ruleKey: null, revision: null, codingTier: null },
) {
	return db.prepare(`
		INSERT INTO bank_import_rows (
			source_key, account_id, bank_date, description, amount, file_fingerprint, row_number,
			bank_identity, row_fingerprint, occurrence, journal_entry_id, journal_line_id,
			supersedes_source_key, linked_by, post_date,
			rule_scenario_id, rule_key, rule_revision, coding_tier
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
			CASE WHEN ? AND EXISTS (
				SELECT 1 FROM unmatched_statement_lines
				WHERE account_id = ? AND amount = CAST(? AS INTEGER) AND match_date BETWEEN ? AND ?
					AND journal_entry_id != ?
			) THEN NULL ELSE
				COALESCE(?, (SELECT id FROM journal_lines WHERE entry_id = ? AND line_number = 1))
			END, ?, ?, ?, ?, ?, ?, ?)
	`).bind(row.sourceKey, accountId, row.postingDate, row.description, row.amount, fingerprint, row.rowNumber,
		row.bankIdentity, row.rowFingerprint, row.occurrence, entryId,
		enforceMatchReview ? 1 : 0, accountId, row.amount, addDays(row.postingDate, -7), addDays(row.postingDate, 7), entryId,
		lineId, entryId, prior?.source_key ?? null, currentActor().id, row.postDate,
		provenance.scenarioId, provenance.ruleKey, provenance.revision, provenance.codingTier)
}

/**
 * Records the post date of a live statement row imported with none. False
 * when a later row replaced it or a duplicate record withdrew it. The
 * database refuses it while a completed reconciliation covers the row.
 */
async function recordPostDate(db: D1Database, sourceKey: string, postDate: string) {
	try {
		const result = await db.prepare(`
			UPDATE bank_import_rows SET post_date = ?1, post_date_recorded_by = ?2
			WHERE source_key = ?3 AND post_date IS NULL
				AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = ?3)
				AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates WHERE source_key = ?3)
		`).bind(postDate, currentActor().id, sourceKey).run()
		return result.meta.changes === 1
	} catch (error) {
		return databaseError(db, error)
	}
}

/**
 * Previews a statement CSV or applies reviewed rows. Before a post changes a row,
 * keep the CSV and link the original documents to its fingerprint. Preview stores nothing.
 */
export async function importBankCsv(db: D1Database, input: ImportInput, bucket?: R2Bucket) {
	const { books, accounts } = await getBooksConfig(db)
	if (!books) throw new LedgerError('Set up the Books before importing a bank CSV.')
	if (!accounts.some((account) => account.id === input.accountId && ['asset', 'liability'].includes(account.classification))) {
		throw new LedgerError('Choose an Asset or Liability account for the statement CSV.')
	}
	const { mapping } = input
	const { names, rows } = readImportCsv(input.csv)
	function column(name: string) {
		const index = names.indexOf(name)
		if (index < 0) throw new LedgerError('CSV column "' + name + '" is missing.')
		return index
	}
	const dateColumn = column(mapping.date)
	const descriptionColumn = column(mapping.description)
	const transactionColumn = mapping.transactionId ? column(mapping.transactionId) : undefined
	const postDateColumn = mapping.postDate ? column(mapping.postDate) : undefined
	const amountColumns: { kind: 'signed'; signed: number; sign: bigint } | { kind: 'separate'; moneyIn: number; moneyOut: number } = mapping.amount.kind === 'signed'
		? { kind: 'signed', signed: column(mapping.amount.column), sign: mapping.amount.inflowsPositive === false ? -1n : 1n }
		: { kind: 'separate', moneyIn: column(mapping.amount.moneyIn), moneyOut: column(mapping.amount.moneyOut) }
	const fingerprint = await hashStatementText(input.csv)
	const columnOrder = names.map((name, index) => ({ name, index }))
		.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))
	const preview = await Promise.all(rows.map(async ({ rowNumber, values: record }): Promise<PreviewRow> => {
		try {
			if (record.length !== names.length) throw new LedgerError('The column count differs from the header.')
			const date = parseStatementDate(record[dateColumn], mapping.dateFormat)
			// A row with no post date yet, such as a pending charge, has none.
			const postText = postDateColumn === undefined ? '' : record[postDateColumn].trim()
			const postDate = postText ? parseStatementDate(postText, mapping.dateFormat) : null
			if (postDate && postDate < date) throw new LedgerError('The post date comes before the transaction date.')
			const description = record[descriptionColumn].trim().slice(0, 300)
			const amount = amountColumns.kind === 'signed'
				? minorUnits(record[amountColumns.signed], books.currencyScale) * amountColumns.sign
				: minorUnits(record[amountColumns.moneyIn], books.currencyScale, true) -
				  minorUnits(record[amountColumns.moneyOut], books.currencyScale, true)
			if (!amount) throw new LedgerError('The transaction amount must be nonzero.')
			const bankId = transactionColumn === undefined ? '' : record[transactionColumn].trim()
			const [sourceKey, bankIdentity, rowFingerprint] = await Promise.all([
				hashStatementText(JSON.stringify([input.accountId, ['row', fingerprint, rowNumber]])),
				bankId ? hashStatementText(JSON.stringify([input.accountId, ['id', bankId]])) : null,
				hashStatementText(JSON.stringify(columnOrder.map(({ name, index }) => [name, record[index].trim()]))),
			])
			return {
				rowNumber, postingDate: date, postDate, description, amount: String(amount), sourceKey, bankIdentity,
				rowFingerprint, occurrence: 1, status: 'ready', candidates: [],
			}
		} catch (error) {
			if (!(error instanceof LedgerError || error instanceof StatementFileError)) throw error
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
	const controls = controlAccounts(books)
	const rulesOf = (row: ValidRow): RowRule[] => rules
		.filter(({ check }) => ruleCovers(check, { bankDate: row.postingDate, description: row.description, amount: row.amount, source: 'csv' }))
		.map(({ scenarioId, title, allowedAccountIds }) => ({ scenarioId, title, allowedAccountIds }))
	const earliestDate = valid.length ? valid.map((row) => row.postingDate).sort()[0]! : null
	const suggestionOf = (row: ValidRow, history: PayeeHistory, ignoreMatches = false) => suggestForRow({
		statementAccountId: input.accountId,
		row: { bankDate: row.postingDate, description: row.description, amount: row.amount, source: 'csv' },
		matchCandidateCount: ignoreMatches ? 0 : row.candidates.filter((c) => c.kind === 'match').length,
		rules,
		history,
		controlAccountIds: controls,
	})
	if (input.mode === 'preview') {
		const needsSuggestions = valid.some((row) => row.status === 'ready' || row.status === 'reversed_transaction' || row.status === 'possible_match')
		const history = needsSuggestions && earliestDate ? await loadAccountHistory(db, input.accountId, earliestDate) : new Map()
		return { currency: books.currency, fingerprint, rows: preview.map((row) => {
			if ('error' in row) return row
			const { sourceKey, bankIdentity, previous, postDateTarget, ...visible } = row
			const scenarioRules = rulesOf(row)
			// A post of this row records the post date of the file on the row imported with none.
			const postDateToRecord = row.postDate && postDateTarget
			const includeSuggestion = row.status === 'ready' || row.status === 'reversed_transaction' || row.status === 'possible_match'
			const key = payeeKey(row.description)
			return {
				...visible, hasBankId: Boolean(bankIdentity),
				...(key ? { payeeKey: key } : {}),
				...(scenarioRules.length ? { scenarioRules } : {}),
				...(includeSuggestion ? { suggestion: suggestionOf(row, history) } : {}),
				...(postDateToRecord ? { postDateToRecord: true } : {}),
			}
		}) }
	}

	const byNumber = new Map(preview.map((row) => [row.rowNumber, row]))
	const outcomes = []
	const wantsSuggestions = (input.rows ?? []).some((selection) => selection.acceptSuggestion !== undefined)
	const history = wantsSuggestions && earliestDate ? await loadAccountHistory(db, input.accountId, earliestDate) : new Map()
	// Preload referenced Contacts (from selections and coding rules) in one query instead of one lookup per selected row.
	const contactIds = [...new Set([
		...(input.rows ?? []).flatMap((selection) => selection.contactId ? [selection.contactId] : []),
		...(wantsSuggestions ? rules.flatMap(({ check }) => check.code?.contactId ? [check.code.contactId] : []) : []),
	])]
	const knownContacts = contactIds.length
		? new Set((await db.prepare('SELECT id FROM contacts WHERE id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(contactIds)).all<{ id: string }>()).results.map(({ id }) => id))
		: new Set<string>()
	const store = requireBucket(bucket)
	const sources = [...new Set(input.sourceDocumentIds)]
	await checkStatementSources(db, store, sources)
	let kept: Promise<string> | undefined
	const keepFile = () => kept ??= putStatementCsv(db, store, input.csv)
		.then(file => recordStatementCsv(db, file, { type: 'statement_file', id: fingerprint }, books, sources))
	// The scenarios with a rule for a row that this call linked to the Journal. Each one runs after the rows.
	const touched = new Set<string>()
	for (const selection of input.rows ?? []) {
		const row = byNumber.get(selection.rowNumber)
		try {
			if (!row) throw new LedgerError('The selected row is not in this CSV.')
			if ('error' in row) throw new LedgerError(row.error)
			if (row.status === 'already_posted') {
				// A row imported with no post date takes the post date of the file, once.
				const stored = row.previous
				if (row.postDate && stored?.post_date && !stored.is_duplicate && stored.post_date !== row.postDate) {
					throw new LedgerError(`The Books have the post date ${stored.post_date} for this row, and the file has ${row.postDate}. A post date is recorded once.`)
				}
				if (row.postDate && row.postDateTarget) {
					const documentId = await keepFile()
					const link = { type: 'statement_row', id: row.postDateTarget.source_key } as const
					await db.batch([...new Set([documentId, ...sources])].map(id => linkStatement(db, id, link)))
					if (!await recordPostDate(db, row.postDateTarget.source_key, row.postDate)) {
						throw new LedgerError('A later row replaced this row, or it is recorded as a duplicate, so it takes no post date. Preview the file again.')
					}
					outcomes.push({ rowNumber: row.rowNumber, status: 'post_date_recorded', journalEntryId: row.journalEntryId, postDate: row.postDate })
					continue
				}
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
				row.sourceKey = await hashStatementText(JSON.stringify([input.accountId, ['row', fingerprint, row.rowNumber], ['after', reposted.source_key]]))
			}
			const previous = row.status === 'changed_transaction' ? row.previous : undefined
			if (selection.replaceJournalEntryId !== previous?.journal_entry_id) {
				throw new LedgerError('Review the changed bank transaction and confirm the current Journal Entry to replace.')
			}
			if (selection.acceptSuggestion !== undefined) {
				if (selection.matchJournalLineId || selection.invoiceId || selection.billId || selection.offsetAccountId || selection.contactId || selection.coding) {
					throw new LedgerError('Use acceptSuggestion in place of offsetAccountId, invoiceId, billId, contactId, coding, and matchJournalLineId.')
				}
				if (row.candidates.some((candidate) => candidate.kind === 'match') && !selection.postAsSeparate) {
					throw new LedgerError('Match this row to the existing Journal Line or confirm that this is a separate transaction.')
				}
				const current = suggestionOf(row, history, Boolean(selection.postAsSeparate))
				const requested = typeof selection.acceptSuggestion === 'string'
					? { tier: selection.acceptSuggestion }
					: selection.acceptSuggestion
				const actualSimpleLines = (current.lines ?? []).map(({ accountId: acct, amount: amt }) => ({ accountId: acct, amount: amt }))
				const tierChanged = current.tier !== requested.tier || !current.lines?.length
				const ruleChanged = requested.rule !== undefined && current.rule !== requested.rule
				const linesChanged = requested.lines !== undefined && JSON.stringify(actualSimpleLines) !== JSON.stringify(requested.lines)
				if (tierChanged || ruleChanged || linesChanged) {
					throw new SuggestionChangedError(
						current,
						`The suggestion for row ${row.rowNumber} changed (current tier: ${current.tier}${current.rule ? ', rule: ' + current.rule : ''}). Preview again before posting.`,
					)
				}
				if (current.contactId && !knownContacts.has(current.contactId)) {
					throw new LedgerError('Contact does not exist', 404)
				}
				const rowRules = rulesOf(row)
				const accepted = [selection.acceptScenarioMismatch ?? []].flat()
				for (const line of current.lines!) {
					if (line.accountId === input.accountId) throw new LedgerError('Choose a different offset account.')
					if (controls.includes(line.accountId) && !hasRole(currentActor(), 'accountant')) {
						throw new LedgerError(controlAccountError, 403)
					}
					const mismatched = rowRules.filter(({ scenarioId, allowedAccountIds }) =>
						!allowedAccountIds.includes(line.accountId) && !accepted.includes(scenarioId))
					if (mismatched.length) throw new ScenarioMismatchError(line.accountId, mismatched)
				}
				const journal = postJournalEntrySchema.parse({
					postingDate: selection.postingDate ?? row.postingDate,
					eventDate: selection.postingDate ? row.postingDate : undefined,
					memo: current.memo ?? row.description,
					idempotencyKey: 'bank-csv:' + row.sourceKey,
					source: { type: 'bank_csv', id: row.sourceKey },
					contactId: current.contactId,
					lines: [
						{ accountId: input.accountId, amount: row.amount, coding: current.coding },
						...current.lines!.map((line) => ({
							accountId: line.accountId,
							amount: line.amount,
							coding: line.coding ?? current.coding,
						})),
					],
				})
				const provenance: RowProvenance = {
					scenarioId: current.scenarioId ?? null,
					ruleKey: current.ruleKey ?? null,
					revision: current.scenarioRevision ?? null,
					codingTier: current.tier,
				}
				await keepFile()
				const options = {
					after: (entryId: string) => [
						saveStatementRow(db, row, input.accountId, fingerprint, entryId, null, previous ?? reposted, !selection.postAsSeparate, provenance),
					],
				}
				const entryId = previous
					? await replaceJournalEntryId(db, previous.journal_entry_id, journal, options)
					: await postJournalEntryId(db, journal, { ...options, skipPrecheck: true })
				row.status = 'already_posted'
				row.journalEntryId = entryId
				for (const { scenarioId } of rowRules) touched.add(scenarioId)
				outcomes.push({
					rowNumber: row.rowNumber, status: previous ? 'corrected' : reposted ? 'reposted' : 'posted', journalEntryId: entryId,
					codingTier: current.tier,
					...(current.rule ? { rule: current.rule, scenarioRevision: current.scenarioRevision } : {}),
					...(previous ? { replacedJournalEntryId: previous.journal_entry_id } : {}),
				})
				continue
			}
			if (selection.matchJournalLineId) {
				if (selection.invoiceId || selection.billId || selection.offsetAccountId || previous) {
					throw new LedgerError('Choose an existing Journal Line or a new posting.')
				}
				if (selection.contactId) {
					throw new LedgerError('A matched row keeps the Contact of the Journal Entry that it matches. Leave out contactId.')
				}
				const match = row.candidates.find((candidate) =>
					candidate.kind === 'match' && candidate.journalLineId === selection.matchJournalLineId)
				if (!match) throw new LedgerError('Preview again and choose a current match.')
				await keepFile()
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
			if (selection.contactId && (selection.invoiceId || selection.billId)) {
				throw new LedgerError('A row with an Invoice or a Bill takes the Contact of the document. Leave out contactId.')
			}
			if (selection.contactId && !knownContacts.has(selection.contactId)) {
				throw new LedgerError('Contact does not exist', 404)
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
				contactId: receipt?.contactId ?? payment?.contactId ?? selection.contactId,
				lines: [
					{ accountId: input.accountId, amount: row.amount, coding: selection.coding },
					{ accountId: offsetAccountId, amount: String(excess - amount), coding: selection.coding, source: document },
					...(excess && receipt ? [await overpaymentLine(db, receipt.contactId, excess)] : []),
				],
			})
			await keepFile()
			const options = {
				after: (entryId: string) => [
					saveStatementRow(db, row, input.accountId, fingerprint, entryId, null, previous ?? reposted, !selection.postAsSeparate),
				],
			}
			const entryId = previous
				? await replaceJournalEntryId(db, previous.journal_entry_id, journal, options)
				: await postJournalEntryId(db, journal, { ...options, skipPrecheck: true })
			row.status = 'already_posted'
			row.journalEntryId = entryId
			for (const { scenarioId } of rowRules) touched.add(scenarioId)
			outcomes.push({
				rowNumber: row.rowNumber, status: previous ? 'corrected' : reposted ? 'reposted' : 'posted', journalEntryId: entryId,
				...(previous ? { replacedJournalEntryId: previous.journal_entry_id } : {}),
			})
		} catch (error) {
			if (!(error instanceof LedgerError || error instanceof z.ZodError)) throw error
			outcomes.push({
				rowNumber: selection.rowNumber, status: 'needs_review', error: error.message,
				candidates: row && 'candidates' in row ? row.candidates : [],
				...(error instanceof ScenarioMismatchError ? { scenarioRules: error.rules } : {}),
				...(error instanceof SuggestionChangedError ? { suggestion: error.suggestion } : {}),
			})
		}
	}
	// The scenarios of the rows that posted run against the Books, and each run is recorded.
	const scenarioRuns = touched.size ? (await runAccountingScenarios(db, 'import', [...touched])).scenarios : []
	const documentId = kept && outcomes.some(({ status }) => !['needs_review', 'already_posted'].includes(status))
		? await kept : null
	return {
		currency: books.currency, fingerprint, rows: outcomes, ...(scenarioRuns.length ? { scenarioRuns } : {}),
		...(documentId ? { document: { id: documentId } } : {}),
	}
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
