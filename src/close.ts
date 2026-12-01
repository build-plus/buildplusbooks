import { z } from 'zod'
import { currentActor, hasRole } from './actor'
import { currentBooks, databaseError, dayIn, getClosedThrough, LedgerError, manualEntrySql, rangeTotals } from './core'
import { unreconciledAccounts } from './reconcile'
import { checkAccountingScenarios, recordRuns } from './scenarios'
import { verifyPeriodDocuments } from './storage'

/**
 * The close of a period of the Books. A close locks the Journal through its
 * period end: no Journal Entry posts on or before that date. An event that
 * arrives later posts in the open period. The database enforces the lock.
 * See migrations/0001_schema.sql.
 */

const date = z.iso.date()
const text = z.string().trim().min(1).max(2000)

export const closeStatusSchema = z.object({ periodEnd: date.optional() })
export const closePeriodSchema = z.object({
	periodEnd: date,
	note: text.optional(),
	acceptFailedChecks: z.boolean().optional(),
})
export const reopenPeriodSchema = z.object({ periodEnd: date, reason: text })

const checkSchema = z.object({
	check: z.enum([
		'journal_balances', 'draft_invoices', 'draft_bills', 'receivables_match_invoices', 'payables_match_bills',
		'bank_accounts_reconciled', 'manual_entries_reviewed', 'scenarios_pass', 'documents_verified',
	]),
	/** A review check: a failure is in the record of the close and does not stop it. */
	review: z.boolean().optional(),
	passed: z.boolean(),
	/** The number of items that wait. */
	count: z.number().int(),
	/** The amount that waits, in minor units. */
	amount: z.string(),
	/** The accounts that fail the check. */
	accountIds: z.array(z.string()).optional(),
	/** The entries that fail the check, at most 100. */
	entryIds: z.array(z.string()).optional(),
	/** The custom scenarios that fail the check. */
	scenarioIds: z.array(z.string()).optional(),
	/** The documents that fail the check, at most 100. */
	documentIds: z.array(z.string()).optional(),
})
const snapshotSchema = z.object({
	currency: z.string(),
	periodStart: date.nullable(),
	periodEnd: date,
	entryCount: z.number().int(),
	periodEntryCount: z.number().int(),
	assets: z.string(),
	liabilities: z.string(),
	equity: z.string(),
	revenue: z.string(),
	expenses: z.string(),
	netProfit: z.string(),
})

type CloseRow = {
	id: string
	periodEnd: string
	closedAt: string
	closedBy: string
	closedByName: string
	note: string | null
	checks: string
	snapshot: string
	reopenedAt: string | null
	reopenedBy: string | null
	reopenedByName: string | null
	reopenReason: string | null
}

const closeSelect = `
	SELECT id, period_end AS periodEnd, closed_at AS closedAt, closed_by AS closedBy,
		(SELECT name FROM access_grants WHERE id = closed_by) AS closedByName, note, checks, snapshot,
		reopened_at AS reopenedAt, reopened_by AS reopenedBy,
		(SELECT name FROM access_grants WHERE id = reopened_by) AS reopenedByName, reopen_reason AS reopenReason
	FROM period_closes
`

function readClose({ checks, snapshot, ...row }: CloseRow) {
	return {
		...row,
		checks: z.array(checkSchema).parse(JSON.parse(checks)),
		snapshot: snapshotSchema.parse(JSON.parse(snapshot)),
	}
}

function nextDay(day: string) {
	const next = new Date(day + 'T00:00:00.000Z')
	next.setUTCDate(next.getUTCDate() + 1)
	return next.toISOString().slice(0, 10)
}

/**
 * The checks and totals of a close through `periodEnd`. The period starts on
 * the day after the closed-through date. The snapshot holds the Balance Sheet
 * totals at the period end and the profit of the period.
 */
async function reviewPeriod(db: D1Database, periodEnd: string, closedThrough: string | null, bucket?: R2Bucket) {
	const periodStart = closedThrough ? nextDay(closedThrough) : null
	// Read the entry count first. The close writes only when the count is the same.
	const counts = await db.prepare(`
		SELECT
			(SELECT COUNT(*) FROM journal_entries WHERE posted = 1 AND posting_date <= ?1) AS entryCount,
			(SELECT COUNT(*) FROM journal_entries
				WHERE posted = 1 AND posting_date <= ?1 AND (?2 IS NULL OR posting_date >= ?2)) AS periodEntryCount,
			(SELECT COUNT(*) FROM invoices WHERE status = 'draft' AND issue_date <= ?1) AS draftInvoices,
			(SELECT COUNT(*) FROM bills WHERE status = 'draft' AND bill_date <= ?1) AS draftBills,
			(SELECT json_array(COUNT(*), CAST(COALESCE(SUM(line.amount), 0) AS TEXT))
				FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
				WHERE entry.posted = 1 AND entry.posting_date <= ?1
					AND line.account_id IN (
						SELECT payable_account_id FROM books WHERE payable_account_id IS NOT NULL
						UNION SELECT payable_account_id FROM bills WHERE payable_account_id IS NOT NULL
					)
					AND NOT (line.source_type IS 'bill' AND line.source_id IN (SELECT id FROM bills))
			) AS unlinkedPayables,
			(SELECT json_array(COUNT(*), CAST(COALESCE(SUM(line.amount), 0) AS TEXT))
				FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
				WHERE entry.posted = 1 AND entry.posting_date <= ?1
					AND line.account_id IN (
						SELECT receivable_account_id FROM books WHERE receivable_account_id IS NOT NULL
						UNION SELECT receivable_account_id FROM invoices WHERE receivable_account_id IS NOT NULL
					)
					AND NOT (line.source_type IS 'invoice' AND line.source_id IN (SELECT id FROM invoices))
			) AS unlinkedReceivables,
			(${unreconciledAccounts('?1')}) AS unreconciledAccounts,
			(SELECT dual_control FROM books WHERE id = 1) AS dualControl,
			(SELECT COALESCE(SUM(revision), 0) || ':' || COUNT(*) FROM accounting_scenarios) AS scenarioState,
			-- With dual control: the manual entries of the period with no review by a second grant.
			(SELECT json_object('count', COUNT(*), 'entryIds', json_group_array(id) FILTER (WHERE position <= 100)) FROM (
				SELECT entry.id, ROW_NUMBER() OVER (ORDER BY entry.sequence) AS position FROM journal_entries AS entry
				WHERE entry.posted = 1 AND entry.posting_date <= ?1 AND (?2 IS NULL OR entry.posting_date >= ?2)
					AND ${manualEntrySql('entry')}
					AND NOT EXISTS (SELECT 1 FROM journal_entry_reviews WHERE entry_id = entry.id)
			)) AS unreviewed
	`).bind(periodEnd, periodStart).first<{
		dualControl: number | null; scenarioState: string; unreviewed: string
		entryCount: number; periodEntryCount: number; draftInvoices: number; draftBills: number
		unlinkedReceivables: string; unlinkedPayables: string; unreconciledAccounts: string
	}>()
	if (!counts) throw new Error('The close review query returned no data.')
	const [[sheet, period], scenarioRuns] = await Promise.all([
		rangeTotals(db, [
			{ from: null, to: periodEnd, profitOnly: false },
			{ from: periodStart, to: periodEnd, profitOnly: true },
		]),
		// Each custom scenario of the Books: the rules that the owner confirmed. It passes with no scenario.
		checkAccountingScenarios(db),
	])
	const { asset, liability, equity, revenue, expense } = sheet.totals
	const difference = asset + liability + equity + revenue + expense
	const unlinked = (value: string) => z.tuple([z.number().int(), z.string()]).parse(JSON.parse(value))
	const [unlinkedCount, unlinkedAmount] = unlinked(counts.unlinkedReceivables)
	const [unlinkedBillCount, unlinkedBillAmount] = unlinked(counts.unlinkedPayables)
	// Each account marked to reconcile needs a current reconciliation on or after the period end.
	const unreconciled = z.array(z.object({ accountId: z.string(), balance: z.string() }))
		.parse(JSON.parse(counts.unreconciledAccounts))
	const checks: z.infer<typeof checkSchema>[] = [
		{ check: 'journal_balances', passed: difference === 0n, count: 0, amount: difference.toString() },
		{ check: 'draft_invoices', passed: counts.draftInvoices === 0, count: counts.draftInvoices, amount: '0' },
		{ check: 'draft_bills', passed: counts.draftBills === 0, count: counts.draftBills, amount: '0' },
		{
			check: 'receivables_match_invoices',
			passed: unlinkedAmount === '0',
			count: unlinkedAmount === '0' ? 0 : unlinkedCount,
			amount: unlinkedAmount,
		},
		{
			check: 'payables_match_bills',
			passed: unlinkedBillAmount === '0',
			count: unlinkedBillAmount === '0' ? 0 : unlinkedBillCount,
			amount: unlinkedBillAmount,
		},
		{
			check: 'bank_accounts_reconciled',
			passed: unreconciled.length === 0,
			count: unreconciled.length,
			// The size of the ledger balances at the period end of the accounts with no current reconciliation.
			// A bank balance and a card balance owed both count, so they do not offset.
			amount: unreconciled.reduce((sum, { balance }) => sum + (BigInt(balance) < 0n ? -BigInt(balance) : BigInt(balance)), 0n).toString(),
			accountIds: unreconciled.map(({ accountId }) => accountId),
		},
	]
	let unreviewedCount = 0
	if (counts.dualControl) {
		const unreviewed = z.object({ count: z.number().int(), entryIds: z.array(z.string()) }).parse(JSON.parse(counts.unreviewed))
		unreviewedCount = unreviewed.count
		checks.push({
			check: 'manual_entries_reviewed', passed: unreviewed.count === 0, count: unreviewed.count, amount: '0',
			entryIds: unreviewed.entryIds,
		})
	}
	const failedScenarios = scenarioRuns.filter(({ passed }) => !passed).map(({ scenario }) => scenario.id)
	checks.push({
		check: 'scenarios_pass', passed: failedScenarios.length === 0, count: failedScenarios.length, amount: '0',
		scenarioIds: failedScenarios,
	})
	if (bucket) {
		// The stored files of the records of the period are still in the bucket as they were stored.
		// A person with the Cloudflare account can remove one: the close shows it and does not stop.
		const { findings } = await verifyPeriodDocuments(db, bucket, periodStart, periodEnd)
		checks.push({
			check: 'documents_verified', review: true, passed: findings.length === 0, count: findings.length, amount: '0',
			documentIds: findings.slice(0, 100).map(({ documentId }) => documentId),
		})
	}
	const snapshot: z.infer<typeof snapshotSchema> = {
		currency: sheet.currency,
		periodStart,
		periodEnd,
		entryCount: counts.entryCount,
		periodEntryCount: counts.periodEntryCount,
		assets: asset.toString(),
		liabilities: (-liability).toString(),
		equity: (-equity - revenue - expense).toString(),
		revenue: (-period.totals.revenue).toString(),
		expenses: period.totals.expense.toString(),
		netProfit: (-period.totals.revenue - period.totals.expense).toString(),
	}
	return {
		checks, snapshot, scenarioRuns,
		state: {
			unreconciledAccounts: counts.unreconciledAccounts,
			draftInvoices: counts.draftInvoices,
			draftBills: counts.draftBills,
			scenarioState: counts.scenarioState,
			dualControl: Boolean(counts.dualControl),
			unreviewedCount,
		},
	}
}

/** The current day in the time zone of the Books. */
async function today(db: D1Database) {
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before a close.', 409)
	return { day: dayIn(books.timeZone), timeZone: books.timeZone }
}

function notEnded(periodEnd: string, timeZone: string) {
	return new LedgerError(`The period that ends on ${periodEnd} has not ended. Close it after that date in ${timeZone}.`)
}

/**
 * The closed-through date and the close records, latest first. With a
 * `periodEnd`, it also runs the checks of that close and writes nothing.
 * With a bucket, the checks include the review check of the stored documents.
 */
export async function getCloseStatus(db: D1Database, input: z.infer<typeof closeStatusSchema> = {}, bucket?: R2Bucket) {
	const [closedThrough, { results }] = await Promise.all([
		getClosedThrough(db),
		db.prepare(closeSelect + ' ORDER BY closed_at DESC, id DESC LIMIT 100').all<CloseRow>(),
	])
	const status = {
		closedThrough,
		openFrom: closedThrough ? nextDay(closedThrough) : null,
		closes: results.map(readClose),
	}
	if (!input.periodEnd) return status
	if (closedThrough && input.periodEnd <= closedThrough) {
		throw new LedgerError(`The Books are already closed through ${closedThrough}.`, 409)
	}
	// The state of the checks is for the close insert, not for the reader.
	const { state: _state, scenarioRuns: _runs, ...review } = await reviewPeriod(db, input.periodEnd, closedThrough, bucket)
	return {
		...status,
		review: {
			...review,
			hasEnded: input.periodEnd < (await today(db)).day,
			// A review check that fails does not stop a close.
			checksPass: review.checks.every(({ passed, review: reviewOnly }) => passed || reviewOnly),
			reviewChecksPass: review.checks.every(({ passed, review: reviewOnly }) => passed || !reviewOnly),
		},
	}
}

/**
 * Closes the Books through `periodEnd`. The period end is after the current
 * closed-through date and before the current UTC day. A failed check stops
 * the close unless the caller accepts it. The record keeps the result of each
 * check and the totals at the close, and each custom scenario keeps a run
 * record of the close. A second call for the closed-through date returns its
 * record.
 */
export async function closePeriod(db: D1Database, input: z.infer<typeof closePeriodSchema>, bucket?: R2Bucket) {
	const { periodEnd } = input
	const active = (id: string | null) => db.prepare(
		closeSelect + ' WHERE reopened_at IS NULL AND (id = ?1 OR (?1 IS NULL AND period_end = ?2))',
	).bind(id, periodEnd).first<CloseRow>()
	const closedThrough = await getClosedThrough(db)
	if (closedThrough && periodEnd <= closedThrough) {
		const existing = periodEnd === closedThrough ? await active(null) : null
		if (existing) return readClose(existing)
		throw new LedgerError(`The Books are already closed through ${closedThrough}.`, 409)
	}
	const { day, timeZone } = await today(db)
	if (periodEnd >= day) throw notEnded(periodEnd, timeZone)

	const { checks, snapshot, scenarioRuns, state } = await reviewPeriod(db, periodEnd, closedThrough, bucket)
	const failed = checks.filter(({ passed, review }) => !passed && !review).map(({ check }) => check)
	if (failed.length && !input.acceptFailedChecks) {
		throw new LedgerError(
			`The period cannot close. These checks failed: ${failed.join(', ')}. Read them with get_close_status. Resolve them or close with acceptFailedChecks.`,
			409,
		)
	}
	if (failed.length) {
		// A close over a failed check is an override of a control, so it names its reason and has limits.
		if (failed.includes('journal_balances')) {
			throw new LedgerError('The Journal does not balance. No close accepts that. Find the entry with verify_journal and the trial balance.', 409)
		}
		if (!input.note) {
			throw new LedgerError(`Give the reason in note to close with these failed checks: ${failed.join(', ')}.`)
		}
		if (state.dualControl && !hasRole(currentActor(), 'owner')) {
			throw new LedgerError(`These Books use dual control. A close with failed checks (${failed.join(', ')}) needs an owner.`, 403)
		}
	}
	const id = crypto.randomUUID()
	const closedAt = new Date().toISOString()
	try {
		const [result] = await db.batch([db.prepare(`
			INSERT INTO period_closes (id, period_end, closed_at, note, checks, snapshot, closed_by)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8
			WHERE (SELECT COUNT(*) FROM journal_entries WHERE posted = 1 AND posting_date <= ?2) = ?7
				-- A reconciliation, draft document, scenario rule, review, or dual-control setting can change after the review.
				AND (${unreconciledAccounts('?2')}) IS ?9
				AND (SELECT COUNT(*) FROM invoices WHERE status = 'draft' AND issue_date <= ?2) = ?10
				AND (SELECT COUNT(*) FROM bills WHERE status = 'draft' AND bill_date <= ?2) = ?11
				AND (SELECT COALESCE(SUM(revision), 0) || ':' || COUNT(*) FROM accounting_scenarios) = ?12
				AND (SELECT dual_control FROM books WHERE id = 1) = ?13
				AND (?13 = 0 OR (
					SELECT COUNT(*) FROM journal_entries AS entry
					WHERE entry.posted = 1 AND entry.posting_date <= ?2 AND (?14 IS NULL OR entry.posting_date >= ?14)
						AND ${manualEntrySql('entry')}
						AND NOT EXISTS (SELECT 1 FROM journal_entry_reviews WHERE entry_id = entry.id)
				) = ?15)
		`).bind(
			id, periodEnd, closedAt, input.note ?? null,
			JSON.stringify(checks), JSON.stringify(snapshot), snapshot.entryCount, currentActor().id,
			state.unreconciledAccounts, state.draftInvoices, state.draftBills, state.scenarioState,
			state.dualControl ? 1 : 0, snapshot.periodStart, state.unreviewedCount,
		),
		// The run of each scenario at the close, recorded only with the close.
		...recordRuns(db, scenarioRuns, 'close', closedAt, id)])
		if (!result!.meta.changes) {
			throw new LedgerError('A Journal Entry, draft document, scenario, review, reconciliation, or dual-control setting changed during the close. Run the close again.', 409)
		}
	} catch (error) {
		if (error instanceof LedgerError) throw error
		if (error instanceof Error && error.message.includes('period_not_ended')) throw notEnded(periodEnd, timeZone)
		if (error instanceof Error && error.message.includes('close_actor_invalid')) {
			throw new LedgerError('Your access cannot close a period.', 403)
		}
		if (error instanceof Error && error.message.includes('close_dual_control_owner_required')) {
			throw new LedgerError('These Books use dual control. A close with failed checks needs an owner.', 403)
		}
		if (error instanceof Error && /period_already_closed|period_closes\.period_end/.test(error.message)) {
			const concurrent = await active(null)
			if (concurrent) return readClose(concurrent)
			throw new LedgerError('The Books closed through a later date during this close.', 409)
		}
		await databaseError(db, error)
	}
	const record = await active(id)
	if (!record) throw new Error('The close record is missing after the close.')
	return readClose(record)
}

/**
 * Reopens the latest closed period. The close record stays with the time and
 * reason of the reopen. The closed-through date returns to the close before
 * it. The next close writes a new record.
 */
export async function reopenPeriod(db: D1Database, input: z.infer<typeof reopenPeriodSchema>) {
	const closedThrough = await getClosedThrough(db)
	if (!closedThrough) throw new LedgerError('The Books have no closed period.', 409)
	if (input.periodEnd !== closedThrough) {
		throw new LedgerError(`Only the latest closed period can reopen. The Books are closed through ${closedThrough}.`, 409)
	}
	const record = await db.prepare(closeSelect + ' WHERE period_end = ? AND reopened_at IS NULL')
		.bind(closedThrough).first<CloseRow>()
	if (!record) throw new Error('The close record of the closed-through date is missing.')
	const reopenedAt = new Date().toISOString()
	try {
		const result = await db.prepare(`
			UPDATE period_closes SET reopened_at = ?, reopen_reason = ?, reopened_by = ? WHERE id = ? AND reopened_at IS NULL
		`).bind(reopenedAt, input.reason, currentActor().id, record.id).run()
		if (!result.meta.changes) throw new LedgerError('This period is no longer the latest closed period.', 409)
	} catch (error) {
		if (error instanceof Error && error.message.includes('period_close_fixed')) {
			throw new LedgerError('This period is no longer the latest closed period.', 409)
		}
		throw error
	}
	return {
		closedThrough: await getClosedThrough(db),
		reopened: readClose({
			...record, reopenedAt, reopenReason: input.reason,
			reopenedBy: currentActor().id, reopenedByName: currentActor().name,
		}),
	}
}
