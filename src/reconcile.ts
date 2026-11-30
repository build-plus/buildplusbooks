import { z } from 'zod'
import { currentActor } from './actor'
import { currentBooks, databaseError, dayIn, getClosedThrough, LedgerError } from './core'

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
 * The statement rows are the rows of bank_import_rows. A reconciliation starts
 * from the previous completed reconciliation of the account, or else from the
 * opening balance of the statement. Lines before that start are part of the
 * opening, except the outstanding lines of the previous reconciliation and the
 * lines posted after it. A completed reconciliation is permanent. See
 * migrations/0003_bank_reconciliation.sql.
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
})

export const reopenReconciliationSchema = z.strictObject({ accountId: identifier, through: date, reason: text })
export const listReconciliationsSchema = z.strictObject({ accountId: identifier.optional() })

/** The SQL condition of a statement row that a later row of a bank correction has not replaced. */
const liveRow = (alias: string) =>
	`NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = ${alias}.source_key)`

/** The SQL condition of a completed reconciliation whose lines or statement rows changed after it. */
export const staleReconciliation = (alias: string) => `(
	(SELECT COUNT(*) FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND line.account_id = ${alias}.account_id AND entry.posting_date <= ${alias}.through_date)
		!= ${alias}.line_count
	OR (SELECT COUNT(*) FROM bank_import_rows WHERE account_id = ${alias}.account_id AND bank_date <= ${alias}.through_date)
		!= ${alias}.row_count
)`

/**
 * The accounts that the close check finds unreconciled at a period end (?1):
 * each account with reconcile = 1 and no current reconciliation on or after
 * that date, with its ledger balance at the period end.
 */
export const unreconciledAccountsSql = `
	SELECT json_group_array(json_object('accountId', account.id, 'balance', CAST((
		SELECT COALESCE(SUM(line.amount), 0) FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND line.account_id = account.id AND entry.posting_date <= ?1
	) AS TEXT)))
	FROM accounts AS account
	WHERE account.reconcile = 1 AND NOT EXISTS (
		SELECT 1 FROM bank_reconciliations AS done
		WHERE done.account_id = account.id AND done.reopened_at IS NULL AND done.through_date >= ?1
			AND NOT ${staleReconciliation('done')}
	)
`

type Account = { id: string; name: string; classification: string; reconcile: number }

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
		done.outstanding, done.result, done.note, done.completed_at AS completedAt,
		done.completed_by AS completedById, (SELECT name FROM access_grants WHERE id = done.completed_by) AS completedByName,
		done.reopened_at AS reopenedAt, done.reopened_by AS reopenedById,
		(SELECT name FROM access_grants WHERE id = done.reopened_by) AS reopenedByName, done.reopen_reason AS reopenReason,
		${staleReconciliation('done')} AS stale
	FROM bank_reconciliations AS done
`

function readReconciliation(row: ReconciliationRow) {
	const { completedById, completedByName, reopenedById, reopenedByName, outstanding, result, stale, lastSequence, ...rest } = row
	return {
		...rest,
		outstandingLineIds: z.array(z.string()).parse(JSON.parse(outstanding)),
		result: JSON.parse(result) as unknown,
		completedBy: { id: completedById, name: completedByName },
		reopenedBy: reopenedById ? { id: reopenedById, name: reopenedByName } : null,
		/** The posted lines or the statement rows of the account through the date changed after the reconciliation. */
		stale: Boolean(stale),
	}
}

type Reconciliation = ReturnType<typeof readReconciliation>

function addDays(day: string, days: number) {
	const next = new Date(day + 'T00:00:00.000Z')
	next.setUTCDate(next.getUTCDate() + days)
	return next.toISOString().slice(0, 10)
}

const dayGap = (left: string, right: string) => Math.abs(Date.parse(left) - Date.parse(right)) / 86_400_000

async function readAccount(db: D1Database, accountId: string) {
	const account = await db.prepare('SELECT id, name, classification, reconcile FROM accounts WHERE id = ?')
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

async function activeReconciliations(db: D1Database, accountId: string) {
	const { results } = await db.prepare(reconciliationSelect + `
		WHERE done.account_id = ? AND done.reopened_at IS NULL ORDER BY done.through_date DESC
	`).bind(accountId).all<ReconciliationRow>()
	return results.map((row) => ({ ...readReconciliation(row), lastSequence: row.lastSequence }))
}

/** Records the balance of a bank or card statement. A second call with the same values returns the first record. */
export async function recordStatementBalance(db: D1Database, input: z.infer<typeof recordStatementBalanceSchema>) {
	await readAccount(db, input.accountId)
	const { day, timeZone } = await today(db)
	if (input.statementDate > day) {
		throw new LedgerError(`The statement date ${input.statementDate} is after the current day in ${timeZone}.`)
	}
	const same = await db.prepare(statementSelect + `
		WHERE balance.account_id = ?1 AND balance.statement_date = ?2 AND balance.closing_balance = CAST(?3 AS INTEGER)
			AND balance.period_start IS ?4 AND balance.opening_balance IS CAST(?5 AS INTEGER)
			AND balance.id = (SELECT MAX(id) FROM bank_statement_balances WHERE account_id = ?1 AND statement_date = ?2)
	`).bind(input.accountId, input.statementDate, input.closingBalance, input.periodStart ?? null, input.openingBalance ?? null)
		.first<StatementRow>()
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
	reversedByEntryId: string | null
	reversedOn: string | null
	statementRowDate: string | null
	reversedRow: string | null
}

type RowRow = {
	sourceKey: string
	bankDate: string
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

type Finding = { code: string; message: string; [key: string]: unknown }

const money = (amount: bigint | string, scale: number) => {
	const value = BigInt(amount)
	const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0')
	return (value < 0n ? '-' : '') + digits.slice(0, digits.length - scale) + (scale ? '.' + digits.slice(-scale) : '')
}

/** The reconciliation of an account through a date. It writes nothing. */
async function review(db: D1Database, accountId: string, through: string) {
	const account = await readAccount(db, accountId)
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before a reconciliation.', 409)
	const show = (amount: bigint | string) => money(amount, books.currencyScale)
	const exceptions: Finding[] = []
	const warnings: Finding[] = []

	const [{ results: statements }, active] = await Promise.all([
		db.prepare(statementSelect + ' WHERE balance.account_id = ? AND balance.statement_date = ? ORDER BY balance.id')
			.bind(accountId, through).all<StatementRow>(),
		activeReconciliations(db, accountId),
	])
	const statement = statements.length ? readStatement(statements[statements.length - 1]) : null
	const existing = active.find((done) => done.through === through) ?? null
	const later = active.find((done) => done.through > through) ?? null
	const previous = active.find((done) => done.through < through) ?? null

	// Where this reconciliation starts.
	let start: { from: 'previous_reconciliation' | 'statement_opening' | 'none'; periodStart: string | null; openingBalance: string | null }
	let carried: string[] = []
	let previousSequence: number | null = null
	if (previous) {
		start = { from: 'previous_reconciliation', periodStart: addDays(previous.through, 1), openingBalance: previous.statementBalance }
		carried = previous.outstandingLineIds
		previousSequence = previous.lastSequence
		if (previous.stale) {
			warnings.push({
				code: 'previous_reconciliation_stale',
				message: `Posted lines or statement rows dated through ${previous.through} changed after the reconciliation of that date. Its outstanding lines may be out of date.`,
				through: previous.through,
			})
		}
		if (statement?.periodStart === start.periodStart && statement.openingBalance !== previous.statementBalance) {
			exceptions.push({
				code: 'opening_balance_mismatch',
				message: `The statement opens at ${show(statement.openingBalance ?? '0')} on ${statement.periodStart}, but the reconciliation through ${previous.through} closed at ${show(previous.statementBalance)}. Check both statement balances.`,
				amount: (BigInt(statement.openingBalance ?? '0') - BigInt(previous.statementBalance)).toString(),
			})
		}
	} else if (statement?.periodStart) {
		start = { from: 'statement_opening', periodStart: statement.periodStart, openingBalance: statement.openingBalance }
	} else {
		start = { from: 'none', periodStart: null, openingBalance: null }
	}

	const unpaired = `e.posted = 1 AND l.account_id = ?1 AND e.posting_date <= ?2 AND NOT EXISTS (
		SELECT 1 FROM bank_import_rows AS r WHERE r.journal_line_id = l.id AND r.bank_date <= ?2 AND ${liveRow('r')}
	)`
	// A line before the start is part of the opening unless it waits from the previous reconciliation or posted after it.
	const opening = `?3 IS NOT NULL AND e.posting_date < ?3 AND l.id NOT IN (SELECT value FROM json_each(?4))
		AND (?5 IS NULL OR e.sequence <= ?5)`
	const scope = [accountId, through, start.periodStart, JSON.stringify(carried), previousSequence] as const
	const [totals, lineResult, rowResult] = await Promise.all([
		db.prepare(`
			SELECT
				(SELECT CAST(COALESCE(SUM(l.amount), 0) AS TEXT) FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
					WHERE e.posted = 1 AND l.account_id = ?1 AND e.posting_date <= ?2) AS ledgerBalance,
				(SELECT COUNT(*) FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
					WHERE e.posted = 1 AND l.account_id = ?1 AND e.posting_date <= ?2) AS lineCount,
				(SELECT COUNT(*) FROM bank_import_rows WHERE account_id = ?1 AND bank_date <= ?2) AS rowCount,
				(SELECT COALESCE(MAX(sequence), 0) FROM journal_entries WHERE posted = 1) AS lastSequence,
				(SELECT CAST(COALESCE(SUM(CAST(r.amount AS INTEGER)), 0) AS TEXT) FROM bank_import_rows AS r
					WHERE r.account_id = ?1 AND ?3 IS NOT NULL AND r.bank_date < ?3 AND ${liveRow('r')}) AS rowsBefore,
				(SELECT CAST(COALESCE(SUM(CAST(r.amount AS INTEGER)), 0) AS TEXT) FROM bank_import_rows AS r
					WHERE r.account_id = ?1 AND r.bank_date <= ?2 AND (?3 IS NULL OR r.bank_date >= ?3) AND ${liveRow('r')}) AS rowsInPeriod,
				(SELECT CAST(COALESCE(SUM(l.amount), 0) AS TEXT) FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
					WHERE ${unpaired} AND ${opening}) AS openingLines
		`).bind(...scope).first<{
			ledgerBalance: string; lineCount: number; rowCount: number; lastSequence: number
			rowsBefore: string; rowsInPeriod: string; openingLines: string
		}>(),
		db.prepare(`
			SELECT l.id AS journalLineId, l.entry_id AS journalEntryId, l.line_number AS lineNumber, e.sequence,
				e.posting_date AS postingDate, e.event_date AS eventDate, e.memo, CAST(l.amount AS TEXT) AS amount,
				e.reverses_entry_id AS reversesEntryId,
				(SELECT id FROM journal_entries WHERE reverses_entry_id = e.id AND posted = 1) AS reversedByEntryId,
				(SELECT posting_date FROM journal_entries WHERE reverses_entry_id = e.id AND posted = 1) AS reversedOn,
				(SELECT MIN(r.bank_date) FROM bank_import_rows AS r WHERE r.journal_line_id = l.id AND ${liveRow('r')}) AS statementRowDate,
				(SELECT json_object('sourceKey', r.source_key, 'bankDate', r.bank_date, 'description', r.description,
						'amount', r.amount, 'journalEntryId', r.journal_entry_id, 'journalLineId', r.journal_line_id)
					FROM journal_lines AS original JOIN bank_import_rows AS r ON r.journal_line_id = original.id
					WHERE original.entry_id = e.reverses_entry_id AND original.line_number = l.line_number
						AND original.account_id = l.account_id AND r.bank_date <= ?2 AND ${liveRow('r')}) AS reversedRow
			FROM journal_lines AS l JOIN journal_entries AS e ON e.id = l.entry_id
			WHERE ${unpaired} AND NOT (${opening})
			ORDER BY e.posting_date, e.sequence, l.line_number
		`).bind(...scope).all<LineRow>(),
		db.prepare(`
			SELECT r.source_key AS sourceKey, r.bank_date AS bankDate, r.description, r.amount,
				r.file_fingerprint AS fileFingerprint, r.journal_entry_id AS journalEntryId, r.journal_line_id AS journalLineId,
				e.sequence, e.posting_date AS lineDate, e.event_date AS lineEventDate,
				(SELECT name FROM access_grants WHERE id = r.linked_by) AS linkedBy
			FROM bank_import_rows AS r JOIN journal_entries AS e ON e.id = r.journal_entry_id
			WHERE r.account_id = ?1 AND r.bank_date <= ?2 AND ${liveRow('r')}
				AND (?3 IS NULL OR r.bank_date >= ?3 OR e.posting_date > ?2)
			ORDER BY r.bank_date, e.sequence
		`).bind(accountId, through, start.periodStart).all<RowRow>(),
	])
	if (!totals) throw new Error('The reconciliation query returned no data.')

	// A reversal and the entry it reverses, both with no statement row, net to zero and leave the list.
	const listed = new Map(lineResult.results.map((line) => [line.journalEntryId + '/' + line.lineNumber, line]))
	const dropped = new Set<string>()
	for (const line of lineResult.results) {
		const original = line.reversesEntryId && listed.get(line.reversesEntryId + '/' + line.lineNumber)
		if (original) dropped.add(line.journalLineId).add(original.journalLineId)
	}
	const outstanding: (Omit<LineRow, 'reversedRow' | 'reversesEntryId' | 'reversedByEntryId' | 'reversedOn' | 'statementRowDate' | 'lineNumber'> & {
		reversedOn?: string; statementRowDate?: string
	})[] = []
	const rowsWithoutLine: {
		reason: 'journal_line_after_through_date' | 'entry_reversed'; bankDate: string; description: string; amount: string
		journalEntryId: string; journalLineId: string; lineDate?: string; reversalEntryId?: string
	}[] = []
	const postedAfterPrevious: string[] = []
	for (const line of lineResult.results) {
		if (dropped.has(line.journalLineId)) continue
		// The reversal of an entry with a statement row leaves that row with no journal line.
		if (line.reversedRow) {
			const row = z.object({
				bankDate: z.string(), description: z.string(), amount: z.string(), journalEntryId: z.string(), journalLineId: z.string(),
			}).parse(JSON.parse(line.reversedRow))
			rowsWithoutLine.push({ reason: 'entry_reversed', ...row, reversalEntryId: line.journalEntryId })
			continue
		}
		const { reversedRow, reversesEntryId, reversedByEntryId, reversedOn, statementRowDate, lineNumber, ...shown } = line
		outstanding.push({
			...shown,
			...(reversedOn ? { reversedOn } : {}),
			...(statementRowDate ? { statementRowDate } : {}),
		})
		if (start.periodStart && line.postingDate < start.periodStart && !carried.includes(line.journalLineId)) {
			postedAfterPrevious.push(line.journalLineId)
		}
	}
	const rows = rowResult.results
	for (const row of rows) {
		if (row.lineDate <= through) continue
		rowsWithoutLine.push({
			reason: 'journal_line_after_through_date', bankDate: row.bankDate, description: row.description, amount: row.amount,
			journalEntryId: row.journalEntryId, journalLineId: row.journalLineId, lineDate: row.lineDate,
		})
	}
	rowsWithoutLine.sort((left, right) => left.bankDate.localeCompare(right.bankDate))

	const ledgerBalance = BigInt(totals.ledgerBalance)
	const statementBalance = statement ? BigInt(statement.closingBalance) : null
	const sum = (amounts: string[]) => amounts.reduce((total, amount) => total + BigInt(amount), 0n)
	const outstandingAmount = sum(outstanding.map(({ amount }) => amount))
	const rowsWithoutLineAmount = sum(rowsWithoutLine.map(({ amount }) => amount))
	const openingBalance = BigInt(start.openingBalance ?? '0')
	const openingDifference = openingBalance - BigInt(totals.rowsBefore) - BigInt(totals.openingLines)
	const missing = statementBalance === null ? null : statementBalance - openingBalance - BigInt(totals.rowsInPeriod)
	const difference = statementBalance === null ? null : statementBalance - ledgerBalance
	if (difference !== null && missing !== null &&
		difference !== rowsWithoutLineAmount - outstandingAmount + missing + openingDifference) {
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
			message: `${rowsWithoutLine.length} statement row(s) dated through ${through} have no journal line through that date. They add to ${show(rowsWithoutLineAmount)}. A row whose entry was reversed needs a new posting. A row whose line is dated after ${through} is matched to the wrong line or posted on the wrong date.`,
			count: rowsWithoutLine.length,
			amount: rowsWithoutLineAmount.toString(),
		})
	}
	if (missing) {
		const from = start.periodStart ? `from ${start.periodStart} ` : ''
		exceptions.push({
			code: 'statement_rows_missing',
			message: start.from === 'none'
				? `The imported statement rows through ${through} add to ${show(totals.rowsInPeriod)}, and the statement balance is ${show(statementBalance ?? 0n)}. Rows that add to ${show(missing)} are missing from the import. If the import starts after the account opened, record the statement with its periodStart and openingBalance.`
				: `The statement moves by ${show((statementBalance ?? 0n) - openingBalance)} ${from}through ${through}, and the imported statement rows move by ${show(totals.rowsInPeriod)}. Statement rows that add to ${show(missing)} are missing from the import, or rows that add to ${show(-missing)} are imported twice. Preview the statement file with import_bank_csv: a row that is not already_posted is not imported.`,
			amount: missing.toString(),
		})
	}
	if (openingDifference) {
		exceptions.push({
			code: 'opening_difference',
			message: `At the start of ${start.periodStart} the statement balance is ${show(openingBalance)}, and the Ledger with its statement rows gives ${show(openingBalance - openingDifference)}. A line or statement row dated before ${start.periodStart} changed or is missing.`,
			amount: openingDifference.toString(),
		})
	}

	// Warnings: what an agent may have done by mistake.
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
			message: `The statement balance of ${through} was recorded ${statements.length} times with different values. The latest is ${show(statement.closingBalance)}, by ${statement.recordedBy.name}. Check it against the statement.`,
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
			message: `The statement row of ${row.bankDate} (${row.description}, ${show(row.amount)}) is matched to entry ${row.sequence} of ${matchDate(row.lineDate, row.lineEventDate)}. Outstanding entry ${closer.map(({ sequence }) => sequence).join(', ')} has the same amount and a closer date.`,
			statementRow: { bankDate: row.bankDate, description: row.description, amount: row.amount, linkedBy: row.linkedBy },
			matchedJournalLineId: row.journalLineId,
			closerJournalLineIds: closer.map(({ journalLineId }) => journalLineId),
		})
	}

	// An outstanding line with the same amount as another line of the account within seven days.
	const candidates = outstanding.filter((line) => !line.reversedOn && !wrongMatchLines.has(line.journalLineId))
	if (candidates.length) {
		const dates = candidates.map((line) => matchDate(line.postingDate, line.eventDate)).sort()
		const { results: nearby } = await db.prepare(`
			SELECT l.id AS journalLineId, l.entry_id AS journalEntryId, e.sequence, CAST(l.amount AS TEXT) AS amount,
				COALESCE(e.event_date, e.posting_date) AS date, e.memo,
				(SELECT MIN(r.bank_date) FROM bank_import_rows AS r WHERE r.journal_line_id = l.id AND ${liveRow('r')}) AS statementRowDate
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
			const date = matchDate(line.postingDate, line.eventDate)
			const twins = nearby.filter((other) => other.journalEntryId !== line.journalEntryId && other.amount === line.amount &&
				dayGap(other.date, date) <= 7)
			if (!twins.length) continue
			warnings.push({
				code: 'possible_duplicate',
				message: `Outstanding entry ${line.sequence} of ${date} (${line.memo ?? 'no memo'}, ${show(line.amount)}) has the same amount as entry ${twins.map(({ sequence, statementRowDate }) => sequence + (statementRowDate ? ' (statement row of ' + statementRowDate + ')' : '')).join(', ')}. If it records the same transaction, reverse it.`,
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
			message: `${group.length} statement rows from different files have the date ${group[0].bankDate}, the amount ${show(group[0].amount)}, and the description "${group[0].description}". They post entries ${group.map(({ sequence }) => sequence).join(', ')}. If the bank shows the transaction once, reverse the extra entry.`,
			journalEntryIds: group.map(({ journalEntryId }) => journalEntryId),
		})
	}

	if (existing?.stale) {
		warnings.push({
			code: 'reconciliation_stale',
			message: `Posted lines or statement rows dated through ${through} changed after the reconciliation of that date. Reopen it with a reason and reconcile again.`,
		})
	}

	return {
		account: { id: account.id, name: account.name, classification: account.classification, reconcile: Boolean(account.reconcile) },
		through,
		status: exceptions.length ? 'not_reconciled' as const : 'reconciled' as const,
		statementBalance: statementBalance?.toString() ?? null,
		ledgerBalance: ledgerBalance.toString(),
		difference: difference?.toString() ?? null,
		/** Each part of the difference. The parts add up to the difference. */
		differenceExplained: {
			statementRowsWithoutJournalLine: rowsWithoutLineAmount.toString(),
			outstandingJournalLines: (-outstandingAmount).toString(),
			statementRowsMissing: missing?.toString() ?? null,
			openingDifference: openingDifference.toString(),
		},
		exceptions,
		warnings,
		outstandingJournalLines: outstanding,
		statementRowsWithoutJournalLine: rowsWithoutLine,
		start,
		statement,
		reconciliation: existing,
		laterReconciliation: later ? { through: later.through, id: later.id } : null,
		journal: { lineCount: totals.lineCount, rowCount: totals.rowCount, lastSequence: totals.lastSequence },
	}
}

type Review = Awaited<ReturnType<typeof review>>

function publicReview({ journal, reconciliation, ...report }: Review, record: Reconciliation | null = reconciliation) {
	if (!record) return { ...report, reconciliation: null }
	const { result, ...summary } = record
	return { ...report, reconciliation: summary }
}

/**
 * Reconciles an account through a date. Without `complete`, it writes
 * nothing. With `complete`, it stores the reconciliation when no exception
 * remains and each warning is accepted.
 */
export async function reconcileAccount(db: D1Database, input: z.infer<typeof reconcileAccountSchema>) {
	const report = await review(db, input.accountId, input.through)
	if (!input.complete) return publicReview(report)
	if (report.reconciliation) {
		if (report.reconciliation.stale) {
			throw new LedgerError(`${report.account.name} has a reconciliation through ${input.through}, and its lines or statement rows changed after it. Reopen it with a reason and reconcile again.`, 409)
		}
		return publicReview(report)
	}
	if (report.laterReconciliation) {
		throw new LedgerError(`${report.account.name} is reconciled through ${report.laterReconciliation.through}. Reopen that reconciliation first.`, 409)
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
		throw new LedgerError(
			`Review these warnings before the reconciliation completes: ${report.warnings.map(({ code }) => code).join(', ')}. Resolve them, or complete with acceptWarnings.`,
			409,
		)
	}
	const statement = report.statement
	if (!statement) throw new Error('A reconciliation with no statement balance has an exception.')
	const id = crypto.randomUUID()
	const { journal, reconciliation, ...result } = report
	try {
		await db.prepare(`
			INSERT INTO bank_reconciliations (
				id, account_id, through_date, statement_balance_id, statement_balance, ledger_balance,
				line_count, row_count, last_sequence, outstanding, result, note, completed_at, completed_by
			) VALUES (?, ?, ?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?, ?, ?)
		`).bind(
			id, input.accountId, input.through, statement.id, statement.closingBalance, report.ledgerBalance,
			journal.lineCount, journal.rowCount, journal.lastSequence,
			JSON.stringify(report.outstandingJournalLines.map(({ journalLineId }) => journalLineId)),
			JSON.stringify({ ...result, status: 'reconciled' }), input.note ?? null, new Date().toISOString(), currentActor().id,
		).run()
	} catch (error) {
		if (error instanceof Error && /reconciliation_ledger_changed|reconciliation_unexplained/.test(error.message)) {
			throw new LedgerError('The Journal or the statement rows changed during the reconciliation. Run it again.', 409)
		}
		if (error instanceof Error && /reconciliation_not_latest|bank_reconciliations\.account_id/.test(error.message)) {
			throw new LedgerError('Another reconciliation of this account completed at the same time. Read it with list_reconciliations.', 409)
		}
		if (error instanceof Error && error.message.includes('reconciliation_actor_invalid')) {
			throw new LedgerError('Your access cannot complete a reconciliation.', 403)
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
	const [latest] = await activeReconciliations(db, input.accountId)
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
	const [next] = await activeReconciliations(db, input.accountId)
	const { result, ...reopened } = readReconciliation(row)
	return { reconciledThrough: next?.through ?? null, reopened }
}

/**
 * The accounts to reconcile with the date each is reconciled through, and the
 * reconciliations and statement balances, latest first.
 */
export async function listReconciliations(db: D1Database, input: z.infer<typeof listReconciliationsSchema>) {
	const accountId = input.accountId ?? null
	const [accounts, reconciliations, statements] = await Promise.all([
		db.prepare(`
			SELECT account.id AS accountId, account.name, account.reconcile,
				(SELECT MAX(through_date) FROM bank_reconciliations WHERE account_id = account.id AND reopened_at IS NULL) AS reconciledThrough
			FROM accounts AS account
			WHERE (?1 IS NULL AND account.reconcile = 1) OR account.id = ?1
			ORDER BY account.name COLLATE NOCASE, account.id
		`).bind(accountId).all<{ accountId: string; name: string; reconcile: number; reconciledThrough: string | null }>(),
		db.prepare(reconciliationSelect + `
			WHERE ?1 IS NULL OR done.account_id = ?1 ORDER BY done.completed_at DESC, done.id DESC LIMIT 100
		`).bind(accountId).all<ReconciliationRow>(),
		db.prepare(statementSelect + `
			WHERE ?1 IS NULL OR balance.account_id = ?1 ORDER BY balance.id DESC LIMIT 100
		`).bind(accountId).all<StatementRow>(),
	])
	const records = reconciliations.results.map(readReconciliation)
	return {
		accounts: accounts.results.map(({ reconcile, reconciledThrough, ...account }) => ({
			...account,
			reconcile: Boolean(reconcile),
			reconciledThrough,
			stale: records.some((done) => done.accountId === account.accountId && done.through === reconciledThrough && !done.reopenedAt && done.stale),
		})),
		reconciliations: records.map(({ result, ...record }) => record),
		statementBalances: statements.results.map(readStatement),
	}
}
