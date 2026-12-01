import { z } from 'zod'
import { currentActor } from './actor'
import { currentBooks, databaseError, dayIn, getClosedThrough, LedgerError } from './core'
import { importBankCsv, statementCsvSchema, statementMappingSchema } from './csv'
import { putStatementCsv, statementCsvStatements } from './storage'

/**
 * Bank reconciliation. A statement balance is the balance that a bank or card
 * statement shows at the end of a day. A reconciliation compares it with the
 * Ledger balance of the account through that day and gives an account of the
 * whole difference:
 *
 *   statement balance - ledger balance
 *     = statement rows with no journal line through the date
 *     - outstanding journal lines (posted, with no statement row through the date)
 *     + statement rows missing from the import
 *     + the opening difference
 *
 * The statement rows are the live rows of bank_import_rows: no later row
 * replaces them and no duplicate record withdraws them.
 *
 * A reconciliation starts from the previous completed reconciliation of the
 * account. That reconciliation keeps the latest entry number, statement row
 * id, and duplicate record id at its completion, so each line and row that
 * came after it is known exactly. Its statement balance less its outstanding
 * lines is its ledger balance, and the database checked that at its insert.
 * A bank correction or a row imported again after the previous reconciliation
 * shows as a change before the start, and it nets to zero once the Journal has
 * its reversal and its new line.
 *
 * The first reconciliation of an account starts from the opening balance of
 * its statement: lines before that date with no statement row are part of the
 * opening. With no opening balance it starts from the reconcileFrom day and
 * opening balance of the account, and with neither from the first entry.
 *
 * A completed reconciliation is permanent. See
 * migrations/0003_bank_reconciliation.sql and migrations/0004_statement_row_order.sql.
 */

const date = z.iso.date()
const identifier = z.string().trim().min(1).max(160)
const text = z.string().trim().min(1).max(2000)
const maxBalance = 9_000_000_000_000_000n
const balance = z.string()
	.regex(/^(0|-?[1-9][0-9]{0,15})$/, 'Enter the balance in minor units as an integer string. Debits are positive.')
	.refine((value) => {
		const amount = BigInt(/^-?[0-9]+$/.test(value) ? value : '0')
		return amount >= -maxBalance && amount <= maxBalance
	}, 'The balance is outside the supported range.')

export const recordStatementBalanceSchema = z.strictObject({
	accountId: identifier,
	/** The last day of the statement. The closing balance is the balance at the end of this day. */
	statementDate: date,
	closingBalance: balance,
	/** The first day of the statement. The opening balance is the balance at the start of this day. */
	periodStart: date.optional(),
	openingBalance: balance.optional(),
	note: text.optional(),
}).superRefine(({ statementDate, periodStart, openingBalance }, ctx) => {
	if ((periodStart === undefined) !== (openingBalance === undefined)) {
		ctx.addIssue({ code: 'custom', path: ['openingBalance'], message: 'Give the opening balance with the periodStart of the statement.' })
	}
	if (periodStart && periodStart > statementDate) {
		ctx.addIssue({ code: 'custom', path: ['periodStart'], message: 'The statement starts on or before its statement date.' })
	}
})

export const reconcileAccountSchema = z.strictObject({
	accountId: identifier,
	/** The statement date to reconcile through. */
	through: date,
	/** Store the reconciliation. It needs the role bookkeeper or a higher role. */
	complete: z.boolean().optional(),
	acceptWarnings: z.boolean().optional(),
	note: text.optional(),
	/**
	 * The statement as a CSV, with the mapping of the import. The reconciliation
	 * lists each row of the statement period that is not imported, by name.
	 */
	statementFile: z.strictObject({ csv: statementCsvSchema, mapping: statementMappingSchema }).optional(),
	/**
	 * For the first reconciliation of an account: the Journal Entries before the
	 * start of the statement that the bank had not shown by the start, such as a
	 * check that clears later. Their lines wait instead of being part of the opening.
	 */
	outstandingAtStart: z.array(identifier).min(1).max(200).optional(),
})

type StatementFile = NonNullable<z.infer<typeof reconcileAccountSchema>['statementFile']>
type ReviewOptions = { file?: StatementFile; outstandingAtStart?: string[] }

export const reopenReconciliationSchema = z.strictObject({ accountId: identifier, through: date, reason: text })
export const listReconciliationsSchema = z.strictObject({ accountId: identifier.optional() })

/**
 * The SQL date of a statement row on the bank statement: the post date when
 * the import had one, else the bank date. A statement cycles by post date,
 * so a reconciliation places each row in its period by this date.
 */
export const statementDate = (alias: string) => `COALESCE(${alias}.post_date, ${alias}.bank_date)`

/** The SQL condition of a statement row that no later row replaces and no duplicate record withdraws. */
export const liveRow = (alias: string) => `(
	NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = ${alias}.source_key)
	AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates AS withdrawn WHERE withdrawn.source_key = ${alias}.source_key)
)`

/**
 * The SQL condition of a completed reconciliation (`alias`) that something
 * dated through `day` changed after: a posted line, a statement row that links
 * or is replaced, a duplicate record, or the statement balance of its date. A
 * reconciliation from before the import order of the rows is always stale.
 */
export const staleThrough = (alias: string, day: string) => `(
	EXISTS (SELECT 1 FROM journal_lines AS stale_line JOIN journal_entries AS stale_entry ON stale_entry.id = stale_line.entry_id
		WHERE stale_entry.posted = 1 AND stale_line.account_id = ${alias}.account_id
			AND stale_entry.posting_date <= ${day} AND stale_entry.sequence > ${alias}.last_sequence)
	OR EXISTS (SELECT 1 FROM bank_import_rows AS stale_row
		WHERE stale_row.account_id = ${alias}.account_id AND ${statementDate('stale_row')} <= ${day}
			AND stale_row.id > COALESCE(${alias}.last_row_id, -1))
	OR EXISTS (SELECT 1 FROM bank_import_rows AS stale_row
		JOIN bank_import_rows AS stale_later ON stale_later.supersedes_source_key = stale_row.source_key
		WHERE stale_row.account_id = ${alias}.account_id AND ${statementDate('stale_row')} <= ${day}
			AND stale_later.id > COALESCE(${alias}.last_row_id, -1))
	OR EXISTS (SELECT 1 FROM bank_import_duplicates AS stale_duplicate
		JOIN bank_import_rows AS stale_row ON stale_row.source_key = stale_duplicate.source_key
		WHERE stale_row.account_id = ${alias}.account_id AND ${statementDate('stale_row')} <= ${day}
			AND stale_duplicate.id > COALESCE(${alias}.last_duplicate_id, -1))
	OR EXISTS (SELECT 1 FROM bank_statement_balances AS used JOIN bank_statement_balances AS latest ON latest.id = (
			SELECT MAX(id) FROM bank_statement_balances
			WHERE account_id = ${alias}.account_id AND statement_date = ${alias}.through_date
		)
		WHERE used.id = ${alias}.statement_balance_id AND (latest.closing_balance IS NOT used.closing_balance
			OR latest.opening_balance IS NOT used.opening_balance OR latest.period_start IS NOT used.period_start))
)`

/**
 * The accounts that the close check finds unreconciled at a period end (the
 * SQL value `day`): each account with reconcile = 1 and no reconciliation that
 * covers that date. A reconciliation covers it when it starts on or before the
 * day after it, ends on or after it, and nothing dated through it changed
 * after the reconciliation. So a statement from January 15 to February 14
 * covers the January close, and a statement that starts in June does not
 * cover March. A first reconciliation with no opening balance starts at the
 * first entry. A period that ends before the reconcileFrom day of an account
 * needs no reconciliation of it.
 */
export const unreconciledAccounts = (day: string) => `
	SELECT json_group_array(json_object('accountId', account.id, 'balance', CAST((
		SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND line.account_id = account.id AND entry.posting_date <= ${day}
	) AS TEXT)))
	FROM (
		SELECT id FROM accounts WHERE reconcile = 1 AND (reconcile_from IS NULL OR reconcile_from <= ${day}) ORDER BY id
	) AS account
	WHERE NOT EXISTS (
		SELECT 1 FROM bank_reconciliations AS done
		WHERE done.account_id = account.id AND done.reopened_at IS NULL AND done.through_date >= ${day}
			AND COALESCE(json_extract(done.result, '$.start.periodStart'), '0000-01-01') <= date(${day}, '+1 day')
			AND NOT ${staleThrough('done', day)}
	)
`

/**
 * A text that changes when a posting, a statement row, a duplicate record, a
 * statement balance, a reconciliation, or the post date of a row is added.
 */
const versionSql = `
	SELECT (SELECT COALESCE(MAX(sequence), 0) FROM journal_entries WHERE posted = 1)
		|| '/' || (SELECT COALESCE(MAX(id), 0) FROM bank_import_rows)
		|| '/' || (SELECT COALESCE(MAX(id), 0) FROM bank_import_duplicates)
		|| '/' || (SELECT COALESCE(MAX(id), 0) FROM bank_statement_balances)
		|| '/' || (SELECT COUNT(*) || ':' || COUNT(reopened_at) FROM bank_reconciliations)
		-- A post date recorded on a statement row can move it to another statement.
		|| '/' || (SELECT COUNT(post_date_recorded_by) FROM bank_import_rows) AS version
`

type Account = {
	id: string
	name: string
	classification: string
	reconcile: number
	reconcileFrom: string | null
	reconcileOpeningBalance: string | null
}

type StatementRow = {
	id: number
	accountId: string
	statementDate: string
	closingBalance: string
	periodStart: string | null
	openingBalance: string | null
	note: string | null
	recordedAt: string
	recordedById: string
	recordedByName: string
}

const statementSelect = `
	SELECT balance.id, balance.account_id AS accountId, balance.statement_date AS statementDate,
		CAST(balance.closing_balance AS TEXT) AS closingBalance, balance.period_start AS periodStart,
		CAST(balance.opening_balance AS TEXT) AS openingBalance, balance.note, balance.recorded_at AS recordedAt,
		balance.recorded_by AS recordedById, grant.name AS recordedByName
	FROM bank_statement_balances AS balance JOIN access_grants AS grant ON grant.id = balance.recorded_by
`

function readStatement({ recordedById, recordedByName, ...row }: StatementRow) {
	return { ...row, recordedBy: { id: recordedById, name: recordedByName } }
}

type ReconciliationRow = {
	id: string
	accountId: string
	through: string
	statementBalanceId: number
	statementBalance: string
	ledgerBalance: string
	lastSequence: number
	lastRowId: number | null
	lastDuplicateId: number | null
	outstanding: string
	result: string
	note: string | null
	completedAt: string
	completedById: string
	completedByName: string
	reopenedAt: string | null
	reopenedById: string | null
	reopenedByName: string | null
	reopenReason: string | null
	stale: number
}

const reconciliationSelect = `
	SELECT done.id, done.account_id AS accountId, done.through_date AS through,
		done.statement_balance_id AS statementBalanceId, CAST(done.statement_balance AS TEXT) AS statementBalance,
		CAST(done.ledger_balance AS TEXT) AS ledgerBalance, done.last_sequence AS lastSequence,
		done.last_row_id AS lastRowId, done.last_duplicate_id AS lastDuplicateId,
		done.outstanding, done.result, done.note, done.completed_at AS completedAt,
		done.completed_by AS completedById, (SELECT name FROM access_grants WHERE id = done.completed_by) AS completedByName,
		done.reopened_at AS reopenedAt, done.reopened_by AS reopenedById,
		(SELECT name FROM access_grants WHERE id = done.reopened_by) AS reopenedByName, done.reopen_reason AS reopenReason,
		${staleThrough('done', 'done.through_date')} AS stale
	FROM bank_reconciliations AS done
`

function readReconciliation(row: ReconciliationRow) {
	const {
		completedById, completedByName, reopenedById, reopenedByName, outstanding, result, stale,
		lastSequence, lastRowId, lastDuplicateId, ...rest
	} = row
	return {
		...rest,
		outstandingLineIds: z.array(z.string()).parse(JSON.parse(outstanding)),
		result: JSON.parse(result) as unknown,
		completedBy: { id: completedById, name: completedByName },
		reopenedBy: reopenedById ? { id: reopenedById, name: reopenedByName } : null,
		/** Something dated through the date changed after the reconciliation. */
		stale: Boolean(stale),
	}
}

type Reconciliation = ReturnType<typeof readReconciliation>
type ActiveReconciliation = Reconciliation & { lastSequence: number; lastRowId: number | null; lastDuplicateId: number | null }

function addDays(day: string, days: number) {
	const next = new Date(day + 'T00:00:00.000Z')
	next.setUTCDate(next.getUTCDate() + days)
	return next.toISOString().slice(0, 10)
}

const dayGap = (left: string, right: string) => Math.abs(Date.parse(left) - Date.parse(right)) / 86_400_000

async function readAccount(db: D1Database, accountId: string) {
	const account = await db.prepare(`
		SELECT id, name, classification, reconcile, reconcile_from AS reconcileFrom,
			CAST(reconcile_opening_balance AS TEXT) AS reconcileOpeningBalance
		FROM accounts WHERE id = ?
	`)
		.bind(accountId).first<Account>()
	if (!account) throw new LedgerError('The Ledger Account does not exist.', 404)
	if (!['asset', 'liability'].includes(account.classification)) {
		throw new LedgerError('Reconcile an Asset or Liability account, such as a bank or card account.')
	}
	return account
}

async function today(db: D1Database) {
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before a reconciliation.', 409)
	return { day: dayIn(books.timeZone), timeZone: books.timeZone }
}

function activeReconciliationsStatement(db: D1Database, accountId: string) {
	return db.prepare(reconciliationSelect + `
		WHERE done.account_id = ? AND done.reopened_at IS NULL ORDER BY done.through_date DESC
	`).bind(accountId)
}

function readActive(rows: ReconciliationRow[]): ActiveReconciliation[] {
	return rows.map((row) => ({
		...readReconciliation(row), lastSequence: row.lastSequence, lastRowId: row.lastRowId, lastDuplicateId: row.lastDuplicateId,
	}))
}

/**
 * Records the balance of a bank or card statement. A second call with the same
 * values and note returns the first record. Another note adds a record with the
 * same values.
 */
export async function recordStatementBalance(db: D1Database, input: z.infer<typeof recordStatementBalanceSchema>) {
	await readAccount(db, input.accountId)
	const { day, timeZone } = await today(db)
	if (input.statementDate > day) {
		throw new LedgerError(`The statement date ${input.statementDate} is after the current day in ${timeZone}.`)
	}
	const same = await db.prepare(statementSelect + `
		WHERE balance.account_id = ?1 AND balance.statement_date = ?2 AND balance.closing_balance = CAST(?3 AS INTEGER)
			AND balance.period_start IS ?4 AND balance.opening_balance IS CAST(?5 AS INTEGER) AND balance.note IS ?6
			AND balance.id = (SELECT MAX(id) FROM bank_statement_balances WHERE account_id = ?1 AND statement_date = ?2)
	`).bind(
		input.accountId, input.statementDate, input.closingBalance, input.periodStart ?? null,
		input.openingBalance ?? null, input.note ?? null,
	).first<StatementRow>()
	if (same) return readStatement(same)
	try {
		const row = await db.prepare(`
			INSERT INTO bank_statement_balances
				(account_id, statement_date, closing_balance, period_start, opening_balance, note, recorded_at, recorded_by)
			VALUES (?, ?, CAST(? AS INTEGER), ?, CAST(? AS INTEGER), ?, ?, ?) RETURNING id
		`).bind(
			input.accountId, input.statementDate, input.closingBalance, input.periodStart ?? null,
			input.openingBalance ?? null, input.note ?? null, new Date().toISOString(), currentActor().id,
		).first<{ id: number }>()
		if (!row) throw new Error('The statement balance insert returned no ID.')
		const record = await db.prepare(statementSelect + ' WHERE balance.id = ?').bind(row.id).first<StatementRow>()
		if (!record) throw new Error('The statement balance is missing after the insert.')
		return readStatement(record)
	} catch (error) {
		await databaseError(db, error)
	}
}

type LineRow = {
	journalLineId: string
	journalEntryId: string
	lineNumber: number
	sequence: number
	postingDate: string
	eventDate: string | null
	memo: string | null
	amount: string
	reversesEntryId: string | null
	reversedOn: string | null
	statementRowDate: string | null
	reversedRow: string | null
}

type RowRow = {
	id: number
	sourceKey: string
	bankDate: string
	postDate: string | null
	/** The post date, else the bank date. */
	statementDate: string
	description: string
	amount: string
	fileFingerprint: string
	journalEntryId: string
	journalLineId: string
	sequence: number
	lineDate: string
	lineEventDate: string | null
	linkedBy: string
}

type RemovedRow = {
	bankDate: string
	postDate: string | null
	description: string
	amount: string
	journalEntryId: string
	journalLineId: string
	lineNumber: number
	sequence: number
	postingDate: string
	eventDate: string | null
	memo: string | null
	duplicate: number
}

type Totals = {
	ledgerBalance: string
	lineCount: number
	rowCount: number
	lastSequence: number
	lastRowId: number
	lastDuplicateId: number
	/** The rows of the account that took a post date after their import. */
	postDatesRecorded: number
	rowsBefore: string
	rowsInPeriod: string
	openingLines: string
	openingShift: string
}

type Finding = { code: string; message: string; [key: string]: unknown }

type Outstanding = {
	journalLineId: string
	journalEntryId: string
	sequence: number
	postingDate: string
	eventDate: string | null
	memo: string | null
	amount: string
	reversedOn?: string
	statementRowDate?: string
	/** The statement row of this line was replaced or withdrawn after the previous reconciliation. */
	statementRowRemoved?: true
}

type RowWithoutLine = {
	reason: 'journal_line_after_through_date' | 'entry_reversed' | 'journal_line_reconciled_before'
	bankDate: string
	/** The date the bank posted the row, when the import had it. The reconciliation dates the row by it. */
	postDate?: string
	description: string
	amount: string
	journalEntryId: string
	journalLineId: string
	lineDate?: string
	reversalEntryId?: string
	/** Another statement row with the same date and amount stands: this row may repeat it. */
	repeatsRow?: boolean
}

/** A change after the previous reconciliation to a statement row dated before the start. Each one nets to zero. */
type Change = {
	change: 'row_added' | 'row_replaced' | 'row_withdrawn_as_duplicate'
	bankDate: string
	description: string
	amount: string
	journalEntryId: string
}

const reversedRowSchema = z.object({
	bankDate: z.string(), postDate: z.string().nullable().transform((value) => value ?? undefined), description: z.string(), amount: z.string(), journalEntryId: z.string(), journalLineId: z.string(),
	repeatsRow: z.union([z.boolean(), z.number()]).transform(Boolean),
})

const money = (amount: bigint | string, scale: number) => {
	const value = BigInt(amount)
	const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0')
	return (value < 0n ? '-' : '') + digits.slice(0, digits.length - scale) + (scale ? '.' + digits.slice(-scale) : '')
}

const sum = (amounts: string[]) => amounts.reduce((total, amount) => total + BigInt(amount), 0n)

/** The lines of an account with their statement row and the statement row of the entry they reverse (through ?2). */
const lineColumns = `
	SELECT l.id AS journalLineId, l.entry_id AS journalEntryId, l.line_number AS lineNumber, e.sequence,
		e.posting_date AS postingDate, e.event_date AS eventDate, e.memo, CAST(l.amount AS TEXT) AS amount,
		e.reverses_entry_id AS reversesEntryId,
		(SELECT posting_date FROM journal_entries WHERE reverses_entry_id = e.id AND posted = 1) AS reversedOn,
		(SELECT MIN(${statementDate('r')}) FROM bank_import_rows AS r WHERE r.journal_line_id = l.id AND ${liveRow('r')}) AS statementRowDate,
		(SELECT json_object('bankDate', r.bank_date, 'postDate', r.post_date, 'description', r.description, 'amount', r.amount,
				'journalEntryId', r.journal_entry_id, 'journalLineId', r.journal_line_id,
				-- Another live row with the same date and amount whose entry stands: the reversed row may repeat it.
				'repeatsRow', EXISTS (SELECT 1 FROM bank_import_rows AS other
					WHERE other.account_id = r.account_id AND other.source_key != r.source_key
						AND other.bank_date = r.bank_date AND other.amount = r.amount AND ${liveRow('other')}
						AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE reverses_entry_id = other.journal_entry_id AND posted = 1)))
			FROM journal_lines AS original JOIN bank_import_rows AS r ON r.journal_line_id = original.id
			WHERE original.entry_id = e.reverses_entry_id AND original.line_number = l.line_number
				AND original.account_id = l.account_id AND ${statementDate('r')} <= ?2 AND ${liveRow('r')}) AS reversedRow
	FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
`

const rowColumns = `
	SELECT r.id, r.source_key AS sourceKey, r.bank_date AS bankDate, r.post_date AS postDate,
		${statementDate('r')} AS statementDate, r.description, r.amount,
		r.file_fingerprint AS fileFingerprint, r.journal_entry_id AS journalEntryId, r.journal_line_id AS journalLineId,
		e.sequence, e.posting_date AS lineDate, e.event_date AS lineEventDate,
		(SELECT name FROM access_grants WHERE id = r.linked_by) AS linkedBy
	FROM bank_import_rows AS r JOIN journal_entries AS e ON e.id = r.journal_entry_id
`

/**
 * The reconciliation of an account through a date. It writes nothing. Its
 * reads, with the preview of the statement file, come from one state of the
 * Books: when a write lands between them, it reads again.
 */
async function review(db: D1Database, accountId: string, through: string, options: ReviewOptions = {}) {
	const file = options.file
	for (let attempt = 0; attempt < 3; attempt++) {
		const before = file ? (await db.prepare(versionSql).first<{ version: string }>())?.version : undefined
		const preview = file
			? await importBankCsv(db, { mode: 'preview', csv: file.csv, accountId, mapping: file.mapping })
			: null
		const report = await reviewOnce(db, accountId, through, preview, options)
		if (report && (!file || report.journal.version === before)) return report
	}
	throw new LedgerError('The Journal or the statement rows kept changing during the reconciliation. Run it again.', 409)
}

type FilePreview = Awaited<ReturnType<typeof importBankCsv>>

/** A row of the statement file that the Books do not have. */
type RowNotImported = {
	rowNumber: number
	bankDate: string
	postDate?: string
	description: string
	amount: string
	status: string
	/** The part of the difference that the row explains: its amount, or the change of a changed transaction. */
	explains: string
	journalEntryId?: string
}

/** One read of the reconciliation, or null when a write landed between its two batches. */
async function reviewOnce(
	db: D1Database, accountId: string, through: string, preview: FilePreview | null, options: ReviewOptions,
) {
	const account = await readAccount(db, accountId)
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before a reconciliation.', 409)
	const show = (amount: bigint | string) => money(amount, books.currencyScale)
	const exceptions: Finding[] = []
	const warnings: Finding[] = []

	const [statementResult, activeResult, firstVersion] = await db.batch([
		db.prepare(statementSelect + ' WHERE balance.account_id = ? AND balance.statement_date = ? ORDER BY balance.id')
			.bind(accountId, through),
		activeReconciliationsStatement(db, accountId),
		db.prepare(versionSql),
	])
	const statements = statementResult.results as StatementRow[]
	const active = readActive(activeResult.results as ReconciliationRow[])
	const statement = statements.length ? readStatement(statements[statements.length - 1]) : null
	const existing = active.find((done) => done.through === through) ?? null
	const later = active.filter((done) => done.through > through)
	let previous = active.find((done) => done.through < through) ?? null
	if (previous && (previous.lastRowId === null || previous.lastDuplicateId === null)) {
		warnings.push({
			code: 'previous_reconciliation_unversioned',
			message: `The reconciliation through ${previous.through} is from before statement rows had an import order. This one starts from the opening balance of its statement.`,
		})
		previous = null
	}

	let start: {
		from: 'previous_reconciliation' | 'statement_opening' | 'account_start' | 'none'
		periodStart: string | null
		openingBalance: string | null
	}
	if (previous) start = { from: 'previous_reconciliation', periodStart: addDays(previous.through, 1), openingBalance: previous.statementBalance }
	else if (statement?.periodStart) start = { from: 'statement_opening', periodStart: statement.periodStart, openingBalance: statement.openingBalance }
	else if (account.reconcileFrom) {
		start = { from: 'account_start', periodStart: account.reconcileFrom, openingBalance: account.reconcileOpeningBalance ?? '0' }
	} else start = { from: 'none', periodStart: null, openingBalance: null }
	if (start.from !== 'previous_reconciliation' && account.reconcileFrom && through < account.reconcileFrom) {
		throw new LedgerError(`${account.name} is reconciled from ${account.reconcileFrom}. Reconcile it through that day or a later one.`)
	}
	if (options.outstandingAtStart && start.from !== 'statement_opening' && start.from !== 'account_start') {
		throw new LedgerError(start.from === 'previous_reconciliation'
			? `${account.name} is reconciled through ${previous?.through}, and its outstanding lines carry over. outstandingAtStart is for the first reconciliation of an account.`
			: 'outstandingAtStart needs a statement with its periodStart and openingBalance, or a reconcileFrom day on the account.')
	}

	// ?1 account, ?2 through, ?3 start, ?4 the last day of the previous reconciliation, ?5 its last entry number,
	// ?6 its outstanding lines, ?7 its last statement row id, ?8 its last duplicate record id, ?9 the statement start,
	// ?10 the entries outstanding at the start of a first reconciliation, ?11 the outstanding lines of a completed
	// first reconciliation of this date.
	const scope = [
		accountId, through, start.periodStart, previous?.through ?? null, previous?.lastSequence ?? null,
		JSON.stringify(previous?.outstandingLineIds ?? []), previous?.lastRowId ?? null, previous?.lastDuplicateId ?? null,
		statement?.periodStart ?? null, JSON.stringify(options.outstandingAtStart ?? []),
		// A completed first reconciliation of this date keeps its outstanding lines, so a later read gives the same result.
		JSON.stringify(!previous && existing ? existing.outstandingLineIds : []),
	] as const
	const unpaired = `e.posted = 1 AND l.account_id = ?1 AND e.posting_date <= ?2 AND NOT EXISTS (
		SELECT 1 FROM bank_import_rows AS r WHERE r.journal_line_id = l.id AND ${statementDate('r')} <= ?2 AND ${liveRow('r')}
	)`
	// The first reconciliation: a line before the start with no statement row is part of the opening, unless
	// its statement row is dated after the date or the caller names its entry as outstanding at the start.
	const opening = `?4 IS NULL AND ?3 IS NOT NULL AND e.posting_date < ?3
		AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS r WHERE r.journal_line_id = l.id AND ${statementDate('r')} > ?2 AND ${liveRow('r')})
		AND l.entry_id NOT IN (SELECT value FROM json_each(?10)) AND l.id NOT IN (SELECT value FROM json_each(?11))`
	// After a reconciliation: a line is new when it is dated after it or posted after it, or it was outstanding.
	const newLine = `(e.posting_date > ?4 OR e.sequence > ?5 OR l.id IN (SELECT value FROM json_each(?6)))`
	// A statement row was on the statement at the previous reconciliation, and nothing replaced or withdrew it then.
	const liveThen = (alias: string) => `(${alias}.id <= ?7
		AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = ${alias}.source_key AND later.id <= ?7)
		AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates AS withdrawn WHERE withdrawn.source_key = ${alias}.source_key AND withdrawn.id <= ?8))`
	// D1 takes as many values as the highest parameter number of a statement.
	const bound = (sql: string) => {
		const count = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((match) => Number(match[1])))
		return db.prepare(sql).bind(...scope.slice(0, count))
	}
	const [totalsResult, lineResult, rowResult, removedResult, secondVersion] = await db.batch([
		bound(`
			SELECT
				(SELECT CAST(COALESCE(SUM(l.amount), 0) AS TEXT) FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
					WHERE e.posted = 1 AND l.account_id = ?1 AND e.posting_date <= ?2) AS ledgerBalance,
				(SELECT COUNT(*) FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
					WHERE e.posted = 1 AND l.account_id = ?1 AND e.posting_date <= ?2) AS lineCount,
				-- The trigger of bank_reconciliations counts by bank date, so the record matches it at the insert.
				(SELECT COUNT(*) FROM bank_import_rows WHERE account_id = ?1 AND bank_date <= ?2) AS rowCount,
				(SELECT COALESCE(MAX(sequence), 0) FROM journal_entries WHERE posted = 1) AS lastSequence,
				(SELECT COALESCE(MAX(id), 0) FROM bank_import_rows) AS lastRowId,
				(SELECT COALESCE(MAX(id), 0) FROM bank_import_duplicates) AS lastDuplicateId,
				(SELECT COUNT(post_date_recorded_by) FROM bank_import_rows WHERE account_id = ?1) AS postDatesRecorded,
				(SELECT CAST(COALESCE(SUM(CAST(r.amount AS INTEGER)), 0) AS TEXT) FROM bank_import_rows AS r
					WHERE r.account_id = ?1 AND ?3 IS NOT NULL AND ${statementDate('r')} < ?3 AND ${liveRow('r')}) AS rowsBefore,
				(SELECT CAST(COALESCE(SUM(CAST(r.amount AS INTEGER)), 0) AS TEXT) FROM bank_import_rows AS r
					WHERE r.account_id = ?1 AND ${statementDate('r')} <= ?2 AND (?3 IS NULL OR ${statementDate('r')} >= ?3) AND ${liveRow('r')}) AS rowsInPeriod,
				(SELECT CAST(COALESCE(SUM(l.amount), 0) AS TEXT) FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
					WHERE ${unpaired} AND ${opening}) AS openingLines,
				-- The statement rows between the previous reconciliation and the start of this statement.
				(SELECT CAST(COALESCE(SUM(CASE
						WHEN ${statementDate('r')} > ?4 AND ${statementDate('r')} < ?9 THEN CAST(r.amount AS INTEGER)
						WHEN ${statementDate('r')} >= ?9 AND ${statementDate('r')} <= ?4 THEN -CAST(r.amount AS INTEGER)
						ELSE 0 END), 0) AS TEXT)
					FROM bank_import_rows AS r WHERE r.account_id = ?1 AND ${liveRow('r')}) AS openingShift
		`),
		previous
			? bound(lineColumns + `WHERE e.posted = 1 AND l.account_id = ?1 AND e.posting_date <= ?2 AND ${newLine}
				ORDER BY e.posting_date, e.sequence, l.line_number`)
			: bound(lineColumns + `WHERE ${unpaired} AND NOT (${opening}) ORDER BY e.posting_date, e.sequence, l.line_number`),
		previous
			// Rows dated after the previous reconciliation, and earlier rows that linked after it.
			? bound(rowColumns + `WHERE r.account_id = ?1 AND ${statementDate('r')} <= ?2 AND ${liveRow('r')}
				AND (${statementDate('r')} > ?4 OR r.id > ?7) ORDER BY ${statementDate('r')}, e.sequence`)
			: bound(rowColumns + `WHERE r.account_id = ?1 AND ${statementDate('r')} <= ?2 AND ${liveRow('r')}
				AND (?3 IS NULL OR ${statementDate('r')} >= ?3 OR e.posting_date > ?2) ORDER BY ${statementDate('r')}, e.sequence`),
		// Rows dated through the previous reconciliation that it counted, replaced or withdrawn since.
		bound(`
			SELECT r.bank_date AS bankDate, r.post_date AS postDate, r.description, r.amount, r.journal_entry_id AS journalEntryId,
				r.journal_line_id AS journalLineId, l.line_number AS lineNumber, e.sequence, e.posting_date AS postingDate,
				e.event_date AS eventDate, e.memo,
				EXISTS (SELECT 1 FROM bank_import_duplicates WHERE source_key = r.source_key) AS duplicate
			FROM bank_import_rows AS r JOIN journal_lines AS l ON l.id = r.journal_line_id JOIN journal_entries AS e ON e.id = r.journal_entry_id
			WHERE ?4 IS NOT NULL AND r.account_id = ?1 AND ${statementDate('r')} <= ?4 AND ${liveThen('r')} AND NOT ${liveRow('r')}
			ORDER BY ${statementDate('r')}, e.sequence
		`),
		db.prepare(versionSql),
	])
	const version = (result: D1Result) => (result.results[0] as { version: string }).version
	if (version(firstVersion) !== version(secondVersion)) return null
	const totals = totalsResult.results[0] as Totals
	const lineRows = lineResult.results as LineRow[]
	for (const entryId of options.outstandingAtStart ?? []) {
		if (!lineRows.some((line) => line.journalEntryId === entryId && start.periodStart && line.postingDate < start.periodStart)) {
			throw new LedgerError(`Journal Entry ${entryId} has no line of ${account.name} before ${start.periodStart} that waits for the bank.`)
		}
	}
	const rows = rowResult.results as RowRow[]
	const removed = removedResult.results as RemovedRow[]

	const ledgerBalance = BigInt(totals.ledgerBalance)
	const statementBalance = statement ? BigInt(statement.closingBalance) : null
	const outstanding: Outstanding[] = []
	const rowsWithoutLine: RowWithoutLine[] = []
	const changes: Change[] = []
	const postedAfterPrevious: string[] = []
	const rowWithoutLine = (row: RowRow, reason: RowWithoutLine['reason']): RowWithoutLine => ({
		reason, bankDate: row.bankDate, ...(row.postDate ? { postDate: row.postDate } : {}), description: row.description, amount: row.amount,
		journalEntryId: row.journalEntryId, journalLineId: row.journalLineId,
		...(reason === 'journal_line_after_through_date' ? { lineDate: row.lineDate } : {}),
	})

	// The lines that a statement row through the date clears.
	const cleared = new Set<string>()
	let missing: bigint | null
	let openingDifference = 0n
	if (previous) {
		const lines = new Set(lineRows.map((line) => line.journalLineId))
		for (const row of rows) {
			if (row.lineDate > through) rowsWithoutLine.push(rowWithoutLine(row, 'journal_line_after_through_date'))
			else if (!lines.has(row.journalLineId)) rowsWithoutLine.push(rowWithoutLine(row, 'journal_line_reconciled_before'))
			else {
				cleared.add(row.journalLineId)
				if (row.statementDate <= previous.through) {
					changes.push({ change: 'row_added', bankDate: row.bankDate, description: row.description, amount: row.amount, journalEntryId: row.journalEntryId })
				}
			}
		}
		// A replaced or withdrawn row nets to zero with the reversal of its line. Before the reversal, its line waits.
		for (const row of removed) {
			const reversal = lineRows.find((line) => line.reversesEntryId === row.journalEntryId && line.lineNumber === row.lineNumber
				&& !cleared.has(line.journalLineId))
			if (reversal) {
				cleared.add(reversal.journalLineId)
				changes.push({
					change: row.duplicate ? 'row_withdrawn_as_duplicate' : 'row_replaced',
					bankDate: row.bankDate, description: row.description, amount: row.amount, journalEntryId: row.journalEntryId,
				})
			} else {
				outstanding.push({
					journalLineId: row.journalLineId, journalEntryId: row.journalEntryId, sequence: row.sequence,
					postingDate: row.postingDate, eventDate: row.eventDate, memo: row.memo, amount: row.amount, statementRowRemoved: true,
				})
			}
		}
		const rowsAmount = sum(rows.map(({ amount }) => amount)) - sum(removed.map(({ amount }) => amount))
		missing = statementBalance === null ? null : statementBalance - BigInt(previous.statementBalance) - rowsAmount
		if (statement?.periodStart) {
			const expected = BigInt(previous.statementBalance) + BigInt(totals.openingShift)
			if (BigInt(statement.openingBalance ?? '0') !== expected) {
				exceptions.push({
					code: 'opening_balance_mismatch',
					message: `The statement opens at ${show(statement.openingBalance ?? '0')} on ${statement.periodStart}. The reconciliation through ${previous.through} closed at ${show(previous.statementBalance)}, and with the statement rows between the two dates that gives ${show(expected)}. Check both statement balances and the rows between them.`,
					amount: (BigInt(statement.openingBalance ?? '0') - expected).toString(),
				})
			}
		}
	} else {
		for (const row of rows) {
			if (row.lineDate > through) rowsWithoutLine.push(rowWithoutLine(row, 'journal_line_after_through_date'))
		}
		const openingBalance = BigInt(start.openingBalance ?? '0')
		openingDifference = openingBalance - BigInt(totals.rowsBefore) - BigInt(totals.openingLines)
		missing = statementBalance === null ? null : statementBalance - openingBalance - BigInt(totals.rowsInPeriod)
	}

	// The rows of the statement file in the period of the reconciliation that are not imported.
	const notImported: RowNotImported[] = []
	const fileDuplicates: RowNotImported[] = []
	const unreadable: { rowNumber: number; error: string }[] = []
	let rowsInFilePeriod = 0
	const inPeriod = (day: string) => day <= through && (!start.periodStart || day >= start.periodStart)
	for (const row of preview?.rows ?? []) {
		if ('error' in row && typeof row.error === 'string') {
			unreadable.push({ rowNumber: row.rowNumber, error: row.error })
			continue
		}
		// A preview has only read rows and rows with an error.
		if (!('postingDate' in row)) continue
		// The file places a row by its post date when its mapping has one, as the bank does.
		if (!inPeriod(row.postDate ?? row.postingDate)) continue
		rowsInFilePeriod++
		// A row whose entry was reversed is imported. The reconciliation shows it as a row with no journal line.
		if (row.status === 'already_posted' || row.status === 'reversed_transaction') continue
		const shown: RowNotImported = {
			rowNumber: row.rowNumber, bankDate: row.postingDate, ...(row.postDate ? { postDate: row.postDate } : {}),
			description: row.description, amount: row.amount,
			status: row.status, explains: row.amount,
			...(row.journalEntryId ? { journalEntryId: row.journalEntryId } : {}),
		}
		if (row.status === 'possible_duplicate') {
			fileDuplicates.push({ ...shown, explains: '0' })
			continue
		}
		if (row.status === 'changed_transaction') {
			const imported = row.candidates.find(({ kind }) => kind === 'correction')
			shown.explains = (BigInt(row.amount) - BigInt(imported?.amount ?? '0')).toString()
		}
		notImported.push(shown)
	}
	const notImportedAmount = sum(notImported.map(({ explains }) => explains))
	// The movement that the imported rows leave unexplained before the rows of the file.
	const missingBeforeFile = missing
	if (preview && missing !== null) missing -= notImportedAmount

	// The lines that wait. A reversal and the entry it reverses, both waiting, net to zero and leave the list.
	const waiting = lineRows.filter((line) => !cleared.has(line.journalLineId)
		&& (!previous || !line.statementRowDate || line.statementRowDate > through))
	const byPosition = new Map(waiting.map((line) => [line.journalEntryId + '/' + line.lineNumber, line]))
	const dropped = new Set<string>()
	for (const line of waiting) {
		const original = line.reversesEntryId && byPosition.get(line.reversesEntryId + '/' + line.lineNumber)
		if (original) dropped.add(line.journalLineId).add(original.journalLineId)
	}
	const carried = new Set(previous?.outstandingLineIds ?? [])
	for (const line of waiting) {
		if (dropped.has(line.journalLineId)) continue
		// The reversal of an entry with a statement row leaves that row with no journal line.
		if (line.reversedRow) {
			const row = reversedRowSchema.parse(JSON.parse(line.reversedRow))
			rowsWithoutLine.push({ reason: 'entry_reversed', ...row, reversalEntryId: line.journalEntryId })
			continue
		}
		outstanding.push({
			journalLineId: line.journalLineId, journalEntryId: line.journalEntryId, sequence: line.sequence,
			postingDate: line.postingDate, eventDate: line.eventDate, memo: line.memo, amount: line.amount,
			...(line.reversedOn ? { reversedOn: line.reversedOn } : {}),
			...(line.statementRowDate ? { statementRowDate: line.statementRowDate } : {}),
		})
		if (previous && line.postingDate <= previous.through && !carried.has(line.journalLineId)) {
			postedAfterPrevious.push(line.journalLineId)
		}
	}
	outstanding.sort((left, right) => left.postingDate.localeCompare(right.postingDate) || left.sequence - right.sequence)
	rowsWithoutLine.sort((left, right) => left.bankDate.localeCompare(right.bankDate))

	const outstandingAmount = sum(outstanding.map(({ amount }) => amount))
	const rowsWithoutLineAmount = sum(rowsWithoutLine.map(({ amount }) => amount))
	const difference = statementBalance === null ? null : statementBalance - ledgerBalance
	if (difference !== null && missing !== null &&
		difference !== rowsWithoutLineAmount - outstandingAmount + notImportedAmount + missing + openingDifference) {
		throw new Error('The parts of the reconciliation difference do not add up to the difference.')
	}

	if (!statement) {
		exceptions.push({
			code: 'no_statement_balance',
			message: `No statement balance is recorded for ${account.name} on ${through}. Record it with record_statement_balance.`,
		})
	}
	if (rowsWithoutLine.length) {
		exceptions.push({
			code: 'statement_rows_without_journal_line',
			message: `${rowsWithoutLine.length} statement row(s) dated through ${through} have no journal line through that date. They add to ${show(rowsWithoutLineAmount)}.${rowsWithoutLine.some(({ repeatsRow }) => repeatsRow) ? ' A reversed row with repeatsRow has the date and amount of another row that stands. If it is the same transaction, record it with mark_duplicate_statement_row and do not import it again. If it is a separate transaction, such as a second charge of the same amount, import it again with repostReversed.' : ''}${rowsWithoutLine.some(({ reason, repeatsRow }) => reason === 'entry_reversed' && !repeatsRow) ? ' Import a row whose entry was reversed by mistake again with repostReversed.' : ''}${rowsWithoutLine.some(({ reason }) => reason === 'journal_line_after_through_date') ? ` A row whose line is dated after ${through} is matched to the wrong line or posted on the wrong date.` : ''}`,
			count: rowsWithoutLine.length,
			amount: rowsWithoutLineAmount.toString(),
		})
	}
	if (notImported.length) {
		const named = notImported.slice(0, 10).map(({ rowNumber, bankDate, description, amount, status }) =>
			`row ${rowNumber} (${bankDate}, ${description}, ${show(amount)}${status === 'changed_transaction' ? ', changed by the bank' : ''})`)
		exceptions.push({
			code: 'statement_rows_not_imported',
			message: `The statement file has ${notImported.length} row(s) dated in the period that the Books do not have: ${named.join('; ')}${notImported.length > 10 ? '; and more' : ''}. They explain ${show(notImportedAmount)}.` + (missingBeforeFile === 0n
				// The imported rows already explain the statement, so these rows may be imported from another export.
				? ' The imported statement rows already explain the statement balance, so these rows may be imported from another export with other descriptions. Compare each one with the rows of the Books before you import it.'
				: ' Import them with the same file.'),
			count: notImported.length,
			amount: notImportedAmount.toString(),
		})
	}
	if (missing) {
		exceptions.push({
			code: 'statement_rows_missing',
			message: preview
				? `After the rows of the statement file that are not imported, ${show(missing)} of the statement is unexplained. Rows that add to ${show(-missing)} are imported twice, or the file does not cover the whole statement from ${start.periodStart ?? 'the first entry'} through ${through}.`
				: start.from === 'none'
				? `The imported statement rows through ${through} add to ${show(totals.rowsInPeriod)}, and the statement balance is ${show(statementBalance ?? 0n)}. Rows that add to ${show(missing)} are missing from the import. If the import starts after the account opened, record the statement with its periodStart and openingBalance, or set reconcileFrom and reconcileOpeningBalance on the account.`
				: `The statement moves by ${show((statementBalance ?? 0n) - BigInt(start.openingBalance ?? '0'))} from ${start.periodStart} through ${through}, and the statement rows explain all but ${show(missing)}. Statement rows that add to ${show(missing)} are missing from the import, or rows that add to ${show(-missing)} are imported twice. Preview the statement file with import_bank_csv: a row that is not already_posted is not imported.`,
			amount: missing.toString(),
		})
	}
	if (openingDifference) {
		exceptions.push({
			code: 'opening_difference',
			message: `At the start of ${start.periodStart} the statement balance is ${show(start.openingBalance ?? '0')}, and the Ledger with its statement rows gives ${show(BigInt(start.openingBalance ?? '0') - openingDifference)}. Lines dated before ${start.periodStart} with no statement row are part of the opening. If one waited for the bank at the start, such as a check that clears later, name its entry in outstandingAtStart, or import the statement row that clears it. Otherwise a line or statement row dated before ${start.periodStart} is wrong or missing.`,
			amount: openingDifference.toString(),
		})
	}

	// Warnings: what an agent may have done by mistake.
	if (fileDuplicates.length) {
		warnings.push({
			code: 'statement_file_possible_duplicates',
			message: `${fileDuplicates.length} row(s) of the statement file may repeat an imported row. Preview the file with import_bank_csv and compare each one with its candidates.`,
			rows: fileDuplicates,
		})
	}
	if (unreadable.length) {
		warnings.push({
			code: 'statement_file_unreadable_rows',
			message: `${unreadable.length} row(s) of the statement file cannot be read, so the reconciliation cannot tell whether they are imported. Check the mapping and the file.`,
			rows: unreadable,
		})
	}
	if (postedAfterPrevious.length) {
		warnings.push({
			code: 'posted_after_reconciliation',
			message: `${postedAfterPrevious.length} line(s) dated through ${previous?.through} posted after the reconciliation of that date. Check that each one is a new transaction.`,
			journalLineIds: postedAfterPrevious,
		})
	}
	const distinct = new Set(statements.map(({ closingBalance, openingBalance: open, periodStart }) =>
		JSON.stringify([closingBalance, open, periodStart])))
	if (distinct.size > 1 && statement) {
		warnings.push({
			code: 'statement_balance_changed',
			message: `The statement balance of ${through} was recorded with different values. The latest is ${show(statement.closingBalance)}, by ${statement.recordedBy.name}. Check it against the statement.`,
			recorded: statements.map(readStatement).map(({ id, closingBalance, openingBalance: open, recordedAt, recordedBy }) => ({
				id, closingBalance, openingBalance: open, recordedAt, recordedBy: recordedBy.name,
			})),
		})
	}
	if (statementBalance !== null && statementBalance !== 0n && statementBalance === -ledgerBalance) {
		warnings.push({
			code: 'statement_balance_sign',
			message: 'The statement balance is the ledger balance with the opposite sign. Balances use the sign of the Ledger: debit positive. A card balance owed is negative.',
		})
	}

	// A matched row whose line is further from the bank date than an outstanding line of the same amount.
	const matchDate = (posting: string, event: string | null) => event ?? posting
	const wrongMatchLines = new Set<string>()
	for (const row of rows) {
		if (row.lineDate > through) continue
		const gap = dayGap(row.bankDate, matchDate(row.lineDate, row.lineEventDate))
		if (!gap) continue
		const closer = outstanding.filter((line) =>
			line.amount === row.amount && !line.reversedOn && dayGap(row.bankDate, matchDate(line.postingDate, line.eventDate)) < gap)
		if (!closer.length) continue
		for (const line of closer) wrongMatchLines.add(line.journalLineId)
		warnings.push({
			code: 'possible_wrong_match',
			message: `The statement row of ${row.bankDate} (${row.description}, ${show(row.amount)}) is matched to entry ${row.sequence} of ${matchDate(row.lineDate, row.lineEventDate)}. Outstanding entry ${closer.map(({ sequence }) => sequence).join(', ')} has the same amount and a closer date. To move the match, reverse entry ${row.sequence}, import the row again and match it to the closer line, then post the transaction of entry ${row.sequence} again.`,
			statementRow: { bankDate: row.bankDate, description: row.description, amount: row.amount, linkedBy: row.linkedBy },
			matchedJournalLineId: row.journalLineId,
			closerJournalLineIds: closer.map(({ journalLineId }) => journalLineId),
		})
	}

	// An outstanding line with the same amount as another line of the account within seven days. A line that
	// waited at the previous reconciliation was reviewed then.
	const candidates = outstanding.filter((line) => !line.reversedOn && !line.statementRowRemoved
		&& !wrongMatchLines.has(line.journalLineId) && !carried.has(line.journalLineId))
	if (candidates.length) {
		const dates = candidates.map((line) => matchDate(line.postingDate, line.eventDate)).sort()
		const { results: nearby } = await db.prepare(`
			SELECT l.id AS journalLineId, l.entry_id AS journalEntryId, e.sequence, CAST(l.amount AS TEXT) AS amount,
				COALESCE(e.event_date, e.posting_date) AS date, e.memo,
				(SELECT MIN(${statementDate('r')}) FROM bank_import_rows AS r WHERE r.journal_line_id = l.id AND ${liveRow('r')}) AS statementRowDate
			FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
			WHERE e.posted = 1 AND l.account_id = ?1 AND e.reverses_entry_id IS NULL
				AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE reverses_entry_id = e.id AND posted = 1)
				AND l.amount IN (SELECT CAST(value AS INTEGER) FROM json_each(?2))
				AND COALESCE(e.event_date, e.posting_date) BETWEEN ?3 AND ?4
		`).bind(accountId, JSON.stringify([...new Set(candidates.map(({ amount }) => amount))]),
			addDays(dates[0], -7), addDays(dates[dates.length - 1], 7)).all<{
			journalLineId: string; journalEntryId: string; sequence: number; amount: string; date: string
			memo: string | null; statementRowDate: string | null
		}>()
		for (const line of candidates) {
			const day = matchDate(line.postingDate, line.eventDate)
			const twins = nearby.filter((other) => other.journalEntryId !== line.journalEntryId && other.amount === line.amount &&
				dayGap(other.date, day) <= 7)
			if (!twins.length) continue
			warnings.push({
				code: 'possible_duplicate',
				message: `Outstanding entry ${line.sequence} of ${day} (${line.memo ?? 'no memo'}, ${show(line.amount)}) has the same amount as entry ${twins.map(({ sequence, statementRowDate }) => sequence + (statementRowDate ? ' (statement row of ' + statementRowDate + ')' : '')).join(', ')}. If it records the same transaction, reverse it.`,
				journalLineId: line.journalLineId,
				duplicateOf: twins.map(({ journalEntryId, journalLineId, sequence, date: twinDate, statementRowDate }) => ({
					journalEntryId, journalLineId, sequence, date: twinDate, statementRowDate,
				})),
			})
		}
	}

	// Two statement rows from different files with the same date, amount, and description.
	const groups = new Map<string, RowRow[]>()
	for (const row of rows) {
		const key = JSON.stringify([row.bankDate, row.amount, row.description.trim().toLowerCase().replace(/\s+/g, ' ')])
		groups.set(key, [...groups.get(key) ?? [], row])
	}
	for (const group of groups.values()) {
		if (group.length < 2 || new Set(group.map(({ fileFingerprint }) => fileFingerprint)).size < 2) continue
		warnings.push({
			code: 'duplicate_statement_rows',
			message: `${group.length} statement rows from different files have the date ${group[0].bankDate}, the amount ${show(group[0].amount)}, and the description "${group[0].description}". They post entries ${group.map(({ sequence }) => sequence).join(', ')}. If the bank shows the transaction once, reverse the extra entry and record its row with mark_duplicate_statement_row.`,
			journalEntryIds: group.map(({ journalEntryId }) => journalEntryId),
		})
	}

	if (existing?.stale) {
		warnings.push({
			code: 'reconciliation_stale',
			message: `A line, a statement row, or the statement balance dated through ${through} changed after the reconciliation of that date.${later.length ? ' Reopen the later reconciliations first, latest first: ' + later.map((done) => done.through).join(', ') + '.' : ''} Reopen it with a reason and reconcile again.`,
		})
	}

	return {
		account: {
			id: account.id, name: account.name, classification: account.classification, reconcile: Boolean(account.reconcile),
			...account.reconcileFrom && { reconcileFrom: account.reconcileFrom, reconcileOpeningBalance: account.reconcileOpeningBalance },
		},
		through,
		status: exceptions.length ? 'not_reconciled' as const : 'reconciled' as const,
		statementBalance: statementBalance?.toString() ?? null,
		ledgerBalance: ledgerBalance.toString(),
		difference: difference?.toString() ?? null,
		/** Each part of the difference. The parts add up to the difference. */
		differenceExplained: {
			statementRowsWithoutJournalLine: rowsWithoutLineAmount.toString(),
			outstandingJournalLines: (-outstandingAmount).toString(),
			/** Null when the call has no statement file. */
			statementRowsNotImported: preview ? notImportedAmount.toString() : null,
			statementRowsMissing: missing?.toString() ?? null,
			openingDifference: openingDifference.toString(),
		},
		exceptions,
		warnings,
		outstandingJournalLines: outstanding,
		statementRowsWithoutJournalLine: rowsWithoutLine,
		statementRowsNotImported: notImported,
		statementFile: preview ? { fingerprint: preview.fingerprint, rowsRead: preview.rows.length, rowsInPeriod: rowsInFilePeriod } : null,
		/** Bank corrections and rows imported again after the previous reconciliation, for rows dated before the start. Each nets to zero. */
		changesBeforeStart: changes,
		start,
		statement,
		reconciliation: existing,
		laterReconciliations: later.map(({ through: day, id }) => ({ through: day, id })),
		journal: {
			lineCount: totals.lineCount, rowCount: totals.rowCount, lastSequence: totals.lastSequence,
			lastRowId: totals.lastRowId, lastDuplicateId: totals.lastDuplicateId, postDatesRecorded: totals.postDatesRecorded,
			version: version(firstVersion),
			/** The latest active reconciliation of the account at the review. The completion needs it to stay the latest. */
			latestId: active[0]?.id ?? null,
		},
	}
}

type Review = Awaited<ReturnType<typeof review>>

function publicReview({ journal, reconciliation, ...report }: Review, record: Reconciliation | null = reconciliation) {
	if (!record) return { ...report, reconciliation: null }
	const { result, lastSequence, lastRowId, lastDuplicateId, ...shown } = record as ActiveReconciliation
	return { ...report, reconciliation: shown }
}

/**
 * Reconciles an account through a date. Without `complete`, it writes
 * nothing. With `complete`, it stores the reconciliation when no exception
 * remains and each warning is accepted. With a bucket, a reconciliation that
 * completes keeps its statement file as a document linked to it.
 */
export async function reconcileAccount(db: D1Database, input: z.infer<typeof reconcileAccountSchema>, bucket?: R2Bucket) {
	const report = await review(db, input.accountId, input.through, { file: input.statementFile, outstandingAtStart: input.outstandingAtStart })
	if (!input.complete) return publicReview(report)
	const laterDates = report.laterReconciliations.map(({ through }) => through)
	if (report.reconciliation) {
		if (report.reconciliation.stale) {
			throw new LedgerError(
				`${report.account.name} has a reconciliation through ${input.through}, and something dated through that date changed after it. ${laterDates.length ? 'Reopen the later reconciliations first, latest first: ' + laterDates.join(', ') + '. Then reopen' : 'Reopen'} it with a reason and reconcile again.`,
				409,
			)
		}
		return publicReview(report)
	}
	if (laterDates.length) {
		throw new LedgerError(`${report.account.name} is reconciled through ${laterDates[0]}. Reopen that reconciliation first.`, 409)
	}
	const { day, timeZone } = await today(db)
	if (input.through > day) throw new LedgerError(`The date ${input.through} is after the current day in ${timeZone}.`)
	if (report.exceptions.length) {
		throw new LedgerError(
			`The reconciliation cannot complete. These exceptions remain: ${report.exceptions.map(({ code }) => code).join(', ')}. Read them with reconcile_account.`,
			409,
		)
	}
	if (report.warnings.length && !input.acceptWarnings) {
		const counts = new Map<string, number>()
		for (const { code } of report.warnings) counts.set(code, (counts.get(code) ?? 0) + 1)
		const summary = [...counts.entries()].map(([code, n]) => n > 1 ? `${code} (${n})` : code).join(', ')
		throw new LedgerError(
			`Review these warnings before the reconciliation completes: ${summary}. Resolve them, or complete with acceptWarnings.`,
			409,
		)
	}
	const statement = report.statement
	if (!statement) throw new Error('A reconciliation with no statement balance has an exception.')
	// With dual control, the grant that posted to the account in the period does not also reconcile it.
	const books = await currentBooks(db)
	if (books?.dualControl) {
		const own = await db.prepare(`
			SELECT COUNT(DISTINCT entry.id) AS entries FROM journal_entries AS entry JOIN journal_lines AS line ON line.entry_id = entry.id
			WHERE entry.posted = 1 AND entry.posted_by = ?1 AND line.account_id = ?2
				AND entry.posting_date <= ?3 AND (?4 IS NULL OR entry.posting_date >= ?4)
		`).bind(currentActor().id, input.accountId, input.through, report.start.periodStart).first<{ entries: number }>()
		if (own?.entries) {
			throw new LedgerError(
				`These Books use dual control. You posted ${own.entries} entries of ${report.account.name} in this period. A grant that posted none completes the reconciliation.`,
				403,
			)
		}
	}
	const id = crypto.randomUUID()
	const { journal, reconciliation, ...result } = report
	// The statement file goes to the bucket before the reconciliation is stored, and its record writes in the same batch.
	const file = bucket && input.statementFile ? await putStatementCsv(db, bucket, input.statementFile.csv) : null
	const docStatements = file
		? await statementCsvStatements(db, file, { type: 'reconciliation', id }, {
			sql: 'EXISTS (SELECT 1 FROM bank_reconciliations WHERE id = ?)',
			params: [id],
		})
		: []
	try {
		// The insert writes only while the reconciliation it starts from is still the latest of the account.
		const [inserted] = await db.batch([
			db.prepare(`
				INSERT INTO bank_reconciliations (
					id, account_id, through_date, statement_balance_id, statement_balance, ledger_balance,
					line_count, row_count, last_sequence, last_row_id, last_duplicate_id, outstanding, result, note,
					completed_at, completed_by
				) SELECT ?1, ?2, ?3, ?4, CAST(?5 AS INTEGER), CAST(?6 AS INTEGER), ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16
				WHERE (
					SELECT id FROM bank_reconciliations WHERE account_id = ?2 AND reopened_at IS NULL ORDER BY through_date DESC LIMIT 1
				) IS ?17 AND EXISTS (
					SELECT 1 FROM accounts WHERE id = ?2 AND reconcile_from IS ?18 AND reconcile_opening_balance IS CAST(?19 AS INTEGER)
				-- No statement row of the account took a post date after the review, which can move a row it counted.
				) AND (SELECT COUNT(post_date_recorded_by) FROM bank_import_rows WHERE account_id = ?2) IS ?20
			`).bind(
				id, input.accountId, input.through, statement.id, statement.closingBalance, report.ledgerBalance,
				journal.lineCount, journal.rowCount, journal.lastSequence, journal.lastRowId, journal.lastDuplicateId,
				JSON.stringify(report.outstandingJournalLines.map(({ journalLineId }) => journalLineId)),
				JSON.stringify({ ...result, status: 'reconciled' }), input.note ?? null, new Date().toISOString(), currentActor().id,
				journal.latestId, report.account.reconcileFrom ?? null, report.account.reconcileOpeningBalance ?? null,
				journal.postDatesRecorded,
			),
			...docStatements,
		])
		if (!inserted!.meta.changes) {
			throw new LedgerError('A reconciliation of this account was reopened or completed, its reconcileFrom changed, or a statement row of it took a post date during this one. Run it again.', 409)
		}
	} catch (error) {
		if (error instanceof LedgerError) throw error
		const message = error instanceof Error ? error.message : ''
		if (/reconciliation_ledger_changed|reconciliation_unexplained/.test(message)) {
			throw new LedgerError('The Journal or the statement rows changed during the reconciliation. Run it again.', 409)
		}
		if (message.includes('reconciliation_statement_invalid')) {
			throw new LedgerError(`The statement balance of ${input.through} changed during the reconciliation. Read it and run the reconciliation again.`, 409)
		}
		if (/reconciliation_not_latest|bank_reconciliations\.account_id/.test(message)) {
			throw new LedgerError('Another reconciliation of this account completed at the same time. Read it with list_reconciliations.', 409)
		}
		if (message.includes('reconciliation_actor_invalid')) {
			throw new LedgerError('Your access cannot complete a reconciliation.', 403)
		}
		if (message.includes('reconciliation_dual_control_poster')) {
			throw new LedgerError(`These Books use dual control. A grant that posted no entries of ${report.account.name} in this period completes the reconciliation.`, 403)
		}
		await databaseError(db, error)
	}
	const row = await db.prepare(reconciliationSelect + ' WHERE done.id = ?').bind(id).first<ReconciliationRow>()
	if (!row) throw new Error('The reconciliation is missing after the insert.')
	return publicReview(report, readReconciliation(row))
}

/**
 * Reopens the latest reconciliation of an account. The record stays with the
 * time and reason of the reopen. A reconciliation in a closed period reopens
 * after the period reopens.
 */
export async function reopenReconciliation(db: D1Database, input: z.infer<typeof reopenReconciliationSchema>) {
	const account = await readAccount(db, input.accountId)
	const [latest] = readActive((await activeReconciliationsStatement(db, input.accountId).all<ReconciliationRow>()).results)
	if (!latest) throw new LedgerError(`${account.name} has no completed reconciliation.`, 409)
	if (latest.through !== input.through) {
		throw new LedgerError(`Only the latest reconciliation can reopen. ${account.name} is reconciled through ${latest.through}.`, 409)
	}
	const closedThrough = await getClosedThrough(db)
	if (closedThrough && latest.through <= closedThrough) {
		throw new LedgerError(`The Books are closed through ${closedThrough}. Reopen the period before the reconciliation of ${latest.through}.`, 409)
	}
	try {
		const result = await db.prepare(`
			UPDATE bank_reconciliations SET reopened_at = ?, reopened_by = ?, reopen_reason = ? WHERE id = ? AND reopened_at IS NULL
		`).bind(new Date().toISOString(), currentActor().id, input.reason, latest.id).run()
		if (!result.meta.changes) throw new LedgerError('This reconciliation is no longer the latest one.', 409)
	} catch (error) {
		if (error instanceof Error && error.message.includes('reconciliation_fixed')) {
			throw new LedgerError('This reconciliation is no longer the latest one, or its period is closed.', 409)
		}
		throw error
	}
	const row = await db.prepare(reconciliationSelect + ' WHERE done.id = ?').bind(latest.id).first<ReconciliationRow>()
	if (!row) throw new Error('The reconciliation is missing after the reopen.')
	const [next] = (await activeReconciliationsStatement(db, input.accountId).all<ReconciliationRow>()).results
	const { result, ...reopened } = readReconciliation(row)
	return { reconciledThrough: next?.through ?? null, reopened }
}

/**
 * The accounts to reconcile with the date each is reconciled through and
 * whether that reconciliation is stale, and the latest 100 reconciliations and
 * statement balances.
 */
export async function listReconciliations(db: D1Database, input: z.infer<typeof listReconciliationsSchema>) {
	const accountId = input.accountId ?? null
	const [accounts, reconciliations, statements] = await db.batch([
		db.prepare(`
			SELECT account.id AS accountId, account.name, account.reconcile, account.reconcile_from AS reconcileFrom,
				latest.through_date AS reconciledThrough,
				CASE WHEN latest.id IS NULL THEN 0 ELSE ${staleThrough('latest', 'latest.through_date')} END AS stale
			FROM accounts AS account
			LEFT JOIN bank_reconciliations AS latest ON latest.id = (
				SELECT id FROM bank_reconciliations
				WHERE account_id = account.id AND reopened_at IS NULL ORDER BY through_date DESC LIMIT 1
			)
			WHERE (?1 IS NULL AND account.reconcile = 1) OR account.id = ?1
			ORDER BY account.name COLLATE NOCASE, account.id
		`).bind(accountId),
		db.prepare(reconciliationSelect + `
			WHERE ?1 IS NULL OR done.account_id = ?1 ORDER BY done.completed_at DESC, done.id DESC LIMIT 100
		`).bind(accountId),
		db.prepare(statementSelect + `
			WHERE ?1 IS NULL OR balance.account_id = ?1 ORDER BY balance.id DESC LIMIT 100
		`).bind(accountId),
	])
	type AccountRow = {
		accountId: string; name: string; reconcile: number; reconcileFrom: string | null; reconciledThrough: string | null; stale: number
	}
	return {
		accounts: (accounts.results as AccountRow[]).map(({ reconcile, reconcileFrom, stale, ...account }) => ({
			...account, reconcile: Boolean(reconcile), ...reconcileFrom && { reconcileFrom }, stale: Boolean(stale),
		})),
		reconciliations: (reconciliations.results as ReconciliationRow[]).map(readReconciliation).map(({ result, ...record }) => record),
		statementBalances: (statements.results as StatementRow[]).map(readStatement),
	}
}
