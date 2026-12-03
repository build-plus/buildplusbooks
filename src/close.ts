import { z } from 'zod'
import { currentActor, hasRole } from './actor'
import { currentBooks, databaseError, dayIn, getClosedThrough, LedgerError, manualEntrySql, rangeTotals } from './core'
import { unreconciledAccounts } from './reconcile'
import {
	checkAccountingScenarios,
	type CheckItem,
	type CheckSeverity,
	checkSeveritySchema,
	MAX_CHECK_ITEMS,
	recordRuns,
} from './scenarios'
import { verifyPeriodDocuments } from './storage'

/**
 * The close of a period of the Books. A close locks the Journal through its
 * period end: no Journal Entry posts on or before that date. An event that
 * arrives later posts in the open period. The database enforces the lock.
 * See migrations/0001_schema.sql and migrations/0025_automated_close.sql.
 */

const date = z.iso.date()
const text = z.string().trim().min(1).max(2000)
const ackNote = z.string().trim().min(10, 'Give an explanation of at least 10 characters.').max(2000)

export const closeStatusSchema = z.object({ periodEnd: date.optional() })
export const closePeriodSchema = z.object({
	periodEnd: date,
	note: text.optional(),
	acceptFailedChecks: z.boolean().optional(),
})
export const reopenPeriodSchema = z.object({ periodEnd: date, reason: text })
export const acknowledgeCloseItemsSchema = z.strictObject({
	periodEnd: date,
	items: z.array(z.strictObject({
		key: z.string().trim().min(1).max(260),
		note: ackNote,
	})).min(1).max(200),
}).superRefine(({ items }, ctx) => {
	const seen = new Set<string>()
	for (const [index, item] of items.entries()) {
		if (seen.has(item.key)) {
			ctx.addIssue({ code: 'custom', path: ['items', index, 'key'], message: `Duplicate item key "${item.key}".` })
		}
		seen.add(item.key)
	}
})

const itemAcknowledgmentSchema = z.object({
	note: z.string(),
	acknowledgedAt: z.string(),
	acknowledgedBy: z.string(),
	acknowledgedByName: z.string().nullable(),
	scenarioRevision: z.number().int().nullable(),
	fingerprint: z.string(),
})

const closeItemSchema = z.looseObject({
	key: z.string(),
	fingerprint: z.string().optional(),
	scenarioId: z.string().optional(),
	scenarioRevision: z.number().int().optional(),
	checkKey: z.string().optional(),
	detail: z.string().optional(),
	accountId: z.string().optional(),
	entryId: z.string().optional(),
	contactId: z.string().optional(),
	documentId: z.string().optional(),
	sequence: z.number().int().optional(),
	sourceKey: z.string().optional(),
	bankDate: z.string().optional(),
	description: z.string().optional(),
	amount: z.string().optional(),
	current: z.string().optional(),
	prior: z.string().optional(),
	change: z.string().optional(),
	percent: z.number().nullable().optional(),
	acknowledged: z.boolean().optional(),
	stale: z.boolean().optional(),
	acknowledgment: itemAcknowledgmentSchema.nullable().optional(),
})
export type CloseItem = z.infer<typeof closeItemSchema>

const storedCheckSchema = z.object({
	check: z.enum([
		'journal_balances', 'draft_invoices', 'draft_bills', 'receivables_match_invoices', 'payables_match_bills',
		'bank_accounts_reconciled', 'manual_entries_reviewed', 'scenarios_pass', 'review_items', 'scenario_info',
		'documents_verified',
	]),
	/** Severity of the check. Older records lack this field and are normalized on read. */
	severity: checkSeveritySchema.optional(),
	/** Legacy flag written before severity was introduced; maps to severity 'info' when severity is absent. */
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
	/** The failing rule keys (<scenarioId>/<key>) of a scenario check. */
	ruleKeys: z.array(z.string()).optional(),
	/** The documents that fail the check, at most 100. */
	documentIds: z.array(z.string()).optional(),
	/** Structured items of a failing check (or review items with acknowledgments), at most 500. */
	items: z.array(closeItemSchema).optional(),
})
export type CloseCheck = Omit<z.infer<typeof storedCheckSchema>, 'severity'> & { severity: CheckSeverity }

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

type StoredAcknowledgment = {
	itemKey: string
	scenarioRevision: number | null
	fingerprint: string
	note: string
	acknowledgedAt: string
	acknowledgedBy: string
	acknowledgedByName: string | null
}

const closeSelect = `
	SELECT id, period_end AS periodEnd, closed_at AS closedAt, closed_by AS closedBy,
		(SELECT name FROM access_grants WHERE id = closed_by) AS closedByName, note, checks, snapshot,
		reopened_at AS reopenedAt, reopened_by AS reopenedBy,
		(SELECT name FROM access_grants WHERE id = reopened_by) AS reopenedByName, reopen_reason AS reopenReason
	FROM period_closes
`

/**
 * Normalizes a stored close check. Records written before severity existed have
 * no `severity`: `review: true` (documents_verified) maps to `info`, and every
 * other check maps to `blocking`.
 */
function normalizeCheck(raw: z.infer<typeof storedCheckSchema>): CloseCheck {
	const severity: CheckSeverity = raw.severity ?? (raw.review ? 'info' : 'blocking')
	return { ...raw, severity }
}

function readClose({ checks, snapshot, ...row }: CloseRow) {
	return {
		...row,
		checks: z.array(storedCheckSchema).parse(JSON.parse(checks)).map(normalizeCheck),
		snapshot: snapshotSchema.parse(JSON.parse(snapshot)),
	}
}

function nextDay(day: string) {
	const next = new Date(day + 'T00:00:00.000Z')
	next.setUTCDate(next.getUTCDate() + 1)
	return next.toISOString().slice(0, 10)
}

/** Loads the latest acknowledgment for each item key of a period end. */
async function latestAcknowledgments(db: D1Database, periodEnd: string) {
	const { results } = await db.prepare(`
		SELECT ack.item_key AS itemKey, ack.scenario_revision AS scenarioRevision, ack.fingerprint,
			ack.note, ack.acknowledged_at AS acknowledgedAt, ack.acknowledged_by AS acknowledgedBy,
			(SELECT name FROM access_grants WHERE id = ack.acknowledged_by) AS acknowledgedByName
		FROM close_acknowledgments AS ack
		WHERE ack.id IN (
			SELECT MAX(id) FROM close_acknowledgments WHERE period_end = ?1 GROUP BY item_key
		)
	`).bind(periodEnd).all<StoredAcknowledgment>()
	return new Map(results.map((row) => [row.itemKey, row]))
}

/**
 * The checks and totals of a close through `periodEnd`. The period starts on
 * the day after the closed-through date. The snapshot holds the Balance Sheet
 * totals at the period end and the profit of the period.
 */
async function reviewPeriod(db: D1Database, periodEnd: string, closedThrough: string | null, bucket?: R2Bucket) {
	const periodStart = closedThrough ? nextDay(closedThrough) : null
	// Read the entry count and check states first. The close writes only when they stay the same.
	const counts = await db.prepare(`
		SELECT
			(SELECT COUNT(*) FROM journal_entries WHERE posted = 1 AND posting_date <= ?1) AS entryCount,
			(SELECT COUNT(*) FROM journal_entries
				WHERE posted = 1 AND posting_date <= ?1 AND (?2 IS NULL OR posting_date >= ?2)) AS periodEntryCount,
			(SELECT json_object('count', COUNT(*), 'ids', json_group_array(id) FILTER (WHERE position <= 100)) FROM (
				SELECT id, ROW_NUMBER() OVER (ORDER BY issue_date, id) AS position
				FROM invoices WHERE status = 'draft' AND issue_date <= ?1
			)) AS draftInvoices,
			(SELECT json_object('count', COUNT(*), 'ids', json_group_array(id) FILTER (WHERE position <= 100)) FROM (
				SELECT id, ROW_NUMBER() OVER (ORDER BY bill_date, id) AS position
				FROM bills WHERE status = 'draft' AND bill_date <= ?1
			)) AS draftBills,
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
			(SELECT COUNT(*) FROM close_acknowledgments WHERE period_end = ?1) AS ackCount,
			-- With dual control: the manual entries of the period with no review by a second grant.
			(SELECT json_object('count', COUNT(*), 'entryIds', json_group_array(id) FILTER (WHERE position <= 100)) FROM (
				SELECT entry.id, ROW_NUMBER() OVER (ORDER BY entry.sequence) AS position FROM journal_entries AS entry
				WHERE entry.posted = 1 AND entry.posting_date <= ?1 AND (?2 IS NULL OR entry.posting_date >= ?2)
					AND ${manualEntrySql('entry')}
					AND NOT EXISTS (SELECT 1 FROM journal_entry_reviews WHERE entry_id = entry.id)
			)) AS unreviewed
	`).bind(periodEnd, periodStart).first<{
		dualControl: number | null; scenarioState: string; ackCount: number; unreviewed: string
		entryCount: number; periodEntryCount: number; draftInvoices: string; draftBills: string
		unlinkedReceivables: string; unlinkedPayables: string; unreconciledAccounts: string
	}>()
	if (!counts) throw new Error('The close review query returned no data.')
	const [[sheet, period], scenarioRuns] = await Promise.all([
		rangeTotals(db, [
			{ from: null, to: periodEnd, profitOnly: false },
			{ from: periodStart, to: periodEnd, profitOnly: true },
		]),
		// Each custom scenario of the Books, run for the close period. Passes with no scenario.
		checkAccountingScenarios(db, undefined, { periodStart, periodEnd }),
	])
	const { asset, liability, equity, revenue, expense } = sheet.totals
	const difference = asset + liability + equity + revenue + expense
	const unlinked = (value: string) => z.tuple([z.number().int(), z.string()]).parse(JSON.parse(value))
	const [unlinkedCount, unlinkedAmount] = unlinked(counts.unlinkedReceivables)
	const [unlinkedBillCount, unlinkedBillAmount] = unlinked(counts.unlinkedPayables)
	const countWithIds = (value: string) => z.object({ count: z.number().int(), ids: z.array(z.string()) }).parse(JSON.parse(value))
	const draftInvoices = countWithIds(counts.draftInvoices)
	const draftBills = countWithIds(counts.draftBills)
	// Each account marked to reconcile needs a current reconciliation on or after the period end.
	const unreconciled = z.array(z.object({ accountId: z.string(), balance: z.string() }))
		.parse(JSON.parse(counts.unreconciledAccounts))

	const checks: CloseCheck[] = [
		{
			check: 'journal_balances', severity: 'blocking', passed: difference === 0n, count: 0, amount: difference.toString(),
			...(difference !== 0n ? { items: [{ key: 'journal_balances/imbalance', amount: difference.toString(), detail: 'Journal does not balance' }] } : {}),
		},
		{
			check: 'draft_invoices', severity: 'blocking', passed: draftInvoices.count === 0, count: draftInvoices.count, amount: '0',
			...(draftInvoices.count > 0 ? { items: draftInvoices.ids.map((id) => ({ key: `draft_invoices/invoice:${id}`, detail: 'Draft invoice dated in period' })) } : {}),
		},
		{
			check: 'draft_bills', severity: 'blocking', passed: draftBills.count === 0, count: draftBills.count, amount: '0',
			...(draftBills.count > 0 ? { items: draftBills.ids.map((id) => ({ key: `draft_bills/bill:${id}`, detail: 'Draft bill dated in period' })) } : {}),
		},
		{
			check: 'receivables_match_invoices', severity: 'blocking',
			passed: unlinkedAmount === '0',
			count: unlinkedAmount === '0' ? 0 : unlinkedCount,
			amount: unlinkedAmount,
			...(unlinkedAmount !== '0' ? { items: [{ key: 'receivables_match_invoices/unlinked', amount: unlinkedAmount, detail: `${unlinkedCount} unlinked receivable line(s)` }] } : {}),
		},
		{
			check: 'payables_match_bills', severity: 'blocking',
			passed: unlinkedBillAmount === '0',
			count: unlinkedBillAmount === '0' ? 0 : unlinkedBillCount,
			amount: unlinkedBillAmount,
			...(unlinkedBillAmount !== '0' ? { items: [{ key: 'payables_match_bills/unlinked', amount: unlinkedBillAmount, detail: `${unlinkedBillCount} unlinked payable line(s)` }] } : {}),
		},
		{
			check: 'bank_accounts_reconciled', severity: 'blocking',
			passed: unreconciled.length === 0,
			count: unreconciled.length,
			// The size of the ledger balances at the period end of the accounts with no current reconciliation.
			// A bank balance and a card balance owed both count, so they do not offset.
			amount: unreconciled.reduce((sum, { balance }) => sum + (BigInt(balance) < 0n ? -BigInt(balance) : BigInt(balance)), 0n).toString(),
			accountIds: unreconciled.map(({ accountId }) => accountId),
			...(unreconciled.length > 0 ? {
				items: unreconciled.map(({ accountId, balance }) => ({
					key: `bank_accounts_reconciled/account:${accountId}`, accountId, amount: balance,
				})),
			} : {}),
		},
	]
	let unreviewedCount = 0
	if (counts.dualControl) {
		const unreviewed = z.object({ count: z.number().int(), entryIds: z.array(z.string()) }).parse(JSON.parse(counts.unreviewed))
		unreviewedCount = unreviewed.count
		checks.push({
			check: 'manual_entries_reviewed', severity: 'blocking', passed: unreviewed.count === 0, count: unreviewed.count, amount: '0',
			entryIds: unreviewed.entryIds,
			...(unreviewed.count > 0 ? {
				items: unreviewed.entryIds.map((entryId) => ({ key: `manual_entries_reviewed/entry:${entryId}`, entryId })),
			} : {}),
		})
	}

	// Fold active scenario checks into three checks by severity: scenarios_pass, review_items, and scenario_info.
	const blockingScenarioIds = new Set<string>()
	const blockingRuleKeys: string[] = []
	const blockingItems: CheckItem[] = []
	let hasActiveReview = false
	const rawReviewItems: CheckItem[] = []
	let overflowReviewItems = 0
	let hasActiveInfo = false
	const infoScenarioIds = new Set<string>()
	const infoRuleKeys: string[] = []
	const infoItems: CheckItem[] = []

	for (const run of scenarioRuns) {
		for (const result of run.results) {
			if (!result.active) continue
			const ruleKey = `${run.scenario.id}/${result.checkKey}`
			if (result.severity === 'blocking') {
				if (!result.passed) {
					blockingScenarioIds.add(run.scenario.id)
					blockingRuleKeys.push(ruleKey)
					for (const item of result.items) {
						if (blockingItems.length < MAX_CHECK_ITEMS) blockingItems.push(item)
					}
				}
			} else if (result.severity === 'review') {
				hasActiveReview = true
				if (!result.passed) {
					for (const item of result.items) {
						if (rawReviewItems.length < MAX_CHECK_ITEMS) rawReviewItems.push(item)
						else overflowReviewItems++
					}
				}
			} else if (result.severity === 'info') {
				hasActiveInfo = true
				if (!result.passed) {
					infoScenarioIds.add(run.scenario.id)
					infoRuleKeys.push(ruleKey)
					for (const item of result.items) {
						if (infoItems.length < MAX_CHECK_ITEMS) infoItems.push(item)
					}
				}
			}
		}
	}

	const failedScenarios = [...blockingScenarioIds]
	checks.push({
		check: 'scenarios_pass', severity: 'blocking', passed: failedScenarios.length === 0, count: failedScenarios.length, amount: '0',
		scenarioIds: failedScenarios,
		...(blockingRuleKeys.length ? { ruleKeys: blockingRuleKeys } : {}),
		...(blockingItems.length ? { items: blockingItems } : {}),
	})

	if (hasActiveReview) {
		const ackMap = rawReviewItems.length && counts.ackCount > 0
			? await latestAcknowledgments(db, periodEnd)
			: new Map<string, StoredAcknowledgment>()
		const reviewItems: CloseItem[] = rawReviewItems.map((item) => {
			const ack = ackMap.get(item.key) ?? null
			const current = ack !== null && ack.fingerprint === item.fingerprint
			const stale = ack !== null && ack.fingerprint !== item.fingerprint
			return {
				...item,
				acknowledged: current,
				stale,
				acknowledgment: ack ? {
					note: ack.note,
					acknowledgedAt: ack.acknowledgedAt,
					acknowledgedBy: ack.acknowledgedBy,
					acknowledgedByName: ack.acknowledgedByName,
					scenarioRevision: ack.scenarioRevision,
					fingerprint: ack.fingerprint,
				} : null,
			}
		})
		const pendingCount = reviewItems.filter((item) => !item.acknowledged).length + overflowReviewItems
		checks.push({
			check: 'review_items', severity: 'review', passed: pendingCount === 0, count: pendingCount, amount: '0',
			items: reviewItems,
		})
	}

	if (hasActiveInfo) {
		const failedInfoScenarios = [...infoScenarioIds]
		checks.push({
			check: 'scenario_info', severity: 'info', passed: failedInfoScenarios.length === 0,
			count: failedInfoScenarios.length, amount: '0',
			scenarioIds: failedInfoScenarios,
			...(infoRuleKeys.length ? { ruleKeys: infoRuleKeys } : {}),
			...(infoItems.length ? { items: infoItems } : {}),
		})
	}

	if (bucket) {
		// The stored files of the records of the period are still in the bucket as they were stored.
		// A person with the Cloudflare account can remove one: the close shows it as info and does not stop.
		const { findings } = await verifyPeriodDocuments(db, bucket, periodStart, periodEnd)
		checks.push({
			check: 'documents_verified', severity: 'info', passed: findings.length === 0, count: findings.length, amount: '0',
			documentIds: findings.slice(0, 100).map(({ documentId }) => documentId),
			...(findings.length > 0 ? {
				items: findings.slice(0, 100).map(({ documentId, problem, detail }) => ({
					key: `documents_verified/document:${documentId}`, documentId, detail: detail || problem,
				})),
			} : {}),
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
			draftInvoices: draftInvoices.count,
			draftBills: draftBills.count,
			scenarioState: counts.scenarioState,
			ackCount: counts.ackCount,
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
 * With a bucket, the checks include the `documents_verified` info check.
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
	const checksPass = review.checks.every(({ passed, severity }) => passed || severity !== 'blocking')
	const acknowledgedChecksPass = review.checks.every(({ passed, severity }) => passed || severity !== 'review')
	const infoChecksPass = review.checks.every(({ passed, severity }) => passed || severity !== 'info')
	return {
		...status,
		review: {
			...review,
			hasEnded: input.periodEnd < (await today(db)).day,
			checksPass,
			acknowledgedChecksPass,
			infoChecksPass,
			/** Deprecated alias of infoChecksPass; kept for one release. */
			reviewChecksPass: infoChecksPass,
		},
	}
}

/**
 * Records per-item acknowledgments for failing `review` scenario checks of
 * `periodEnd`. Each key must be a current item of a failing review check.
 * Under dual control, a grant cannot acknowledge an item whose entry (or an
 * entry of that account item) it posted.
 */
export async function acknowledgeCloseItems(db: D1Database, input: z.infer<typeof acknowledgeCloseItemsSchema>) {
	const closedThrough = await getClosedThrough(db)
	if (closedThrough && input.periodEnd <= closedThrough) {
		throw new LedgerError(`The Books are already closed through ${closedThrough}.`, 409)
	}
	const { checks, snapshot, state } = await reviewPeriod(db, input.periodEnd, closedThrough)
	const reviewCheck = checks.find(({ check }) => check === 'review_items')
	const currentItems = new Map((reviewCheck?.items ?? []).map((item) => [item.key, item]))
	const unknown = input.items.filter(({ key }) => !currentItems.has(key)).map(({ key }) => key)
	if (unknown.length) {
		throw new LedgerError(
			`These keys are not current review items for ${input.periodEnd}: ${unknown.join(', ')}. Run get_close_status with periodEnd first.`,
			409,
		)
	}

	const actor = currentActor()
	if (state.dualControl) {
		// Entry items: the grant that posted the entry cannot acknowledge it.
		const entryItems = input.items.flatMap(({ key }) => {
			const item = currentItems.get(key)!
			return item.entryId ? [{ key, entryId: item.entryId }] : []
		})
		if (entryItems.length) {
			const { results } = await db.prepare(`
				SELECT id FROM journal_entries
				WHERE id IN (SELECT value FROM json_each(?1)) AND posted_by = ?2
			`).bind(JSON.stringify(entryItems.map(({ entryId }) => entryId)), actor.id).all<{ id: string }>()
			const ownEntries = new Set(results.map(({ id }) => id))
			const blocked = entryItems.filter(({ entryId }) => ownEntries.has(entryId))
			if (blocked.length) {
				throw new LedgerError(
					`These Books use dual control. The grant that posted an entry cannot acknowledge its review item: ${blocked.map(({ key }) => key).join(', ')}.`,
					403,
				)
			}
		}

		// Account items (no entryId): a grant that posted any entry of the item cannot acknowledge it.
		const accountItems = input.items.flatMap(({ key }) => {
			const item = currentItems.get(key)!
			return !item.entryId && item.accountId ? [{ key, item }] : []
		})
		if (accountItems.length) {
			const queries = accountItems.map(({ key, item }) => {
				const lines = Array.isArray(item.lines) ? item.lines as { entryId?: string }[] : null
				if (lines?.length) {
					const ids = [...new Set(lines.flatMap((line) => line.entryId ? [line.entryId] : []))]
					return {
						key,
						stmt: db.prepare(`
							SELECT 1 AS hit FROM journal_entries
							WHERE id IN (SELECT value FROM json_each(?1)) AND posted_by = ?2 LIMIT 1
						`).bind(JSON.stringify(ids), actor.id),
					}
				}
				const currentPeriod = item.currentPeriod as { from?: string; to?: string } | undefined
				const from = currentPeriod?.from ?? (item.contactId ? snapshot.periodStart : null)
				const to = currentPeriod?.to ?? input.periodEnd
				return {
					key,
					stmt: db.prepare(`
						SELECT 1 AS hit FROM journal_lines AS line
						JOIN journal_entries AS entry ON entry.id = line.entry_id
						WHERE entry.posted = 1 AND entry.posted_by = ?1 AND line.account_id = ?2
							AND (?3 IS NULL OR entry.posting_date >= ?3) AND entry.posting_date <= ?4
							AND (?5 IS NULL OR entry.contact_id = ?5)
						LIMIT 1
					`).bind(actor.id, item.accountId!, from, to, item.contactId ?? null),
				}
			})
			const results = await db.batch<{ hit: number }>(queries.map(({ stmt }) => stmt))
			const blocked = queries.filter((_, idx) => (results[idx]?.results.length ?? 0) > 0).map(({ key }) => key)
			if (blocked.length) {
				throw new LedgerError(
					`These Books use dual control. A grant that posted an entry of an account item cannot acknowledge it: ${blocked.join(', ')}.`,
					403,
				)
			}
		}
	}

	const acknowledgedAt = new Date().toISOString()
	const inserts = input.items.map(({ key, note }) => {
		const item = currentItems.get(key)!
		return db.prepare(`
			INSERT INTO close_acknowledgments (
				period_end, item_key, scenario_revision, fingerprint, note, acknowledged_at, acknowledged_by
			) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
		`).bind(
			input.periodEnd, key, item.scenarioRevision ?? null, item.fingerprint ?? 'none',
			note, acknowledgedAt, actor.id,
		)
	})
	try {
		await db.batch(inserts)
	} catch (error) {
		if (error instanceof Error && error.message.includes('close_acknowledgment_actor_invalid')) {
			throw new LedgerError('Your access cannot acknowledge close review items.', 403)
		}
		throw error
	}

	const ackedNow = new Set(input.items.map(({ key }) => key))
	const remainingUnacknowledged = [...currentItems.values()]
		.filter((item) => !item.acknowledged && !ackedNow.has(item.key))
		.map((item) => item.key)
	return {
		periodEnd: input.periodEnd,
		acknowledgedAt,
		acknowledgedBy: { id: actor.id, name: actor.name },
		acknowledged: input.items.map(({ key, note }) => {
			const item = currentItems.get(key)!
			return {
				key,
				note,
				scenarioRevision: item.scenarioRevision ?? null,
				fingerprint: item.fingerprint ?? 'none',
			}
		}),
		remainingUnacknowledged,
	}
}

/**
 * Closes the Books through `periodEnd`. The period end is after the current
 * closed-through date and before the current day in the Books' time zone.
 * Failing review items always stop the close until each has a current
 * acknowledgment. Failing blocking checks stop the close unless accepted with
 * `acceptFailedChecks` and `note`. Info checks never stop a close.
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

	// Review checks cannot be bypassed by acceptFailedChecks: each item needs its own acknowledgment.
	const failedReview = checks.find(({ passed, severity }) => !passed && severity === 'review')
	if (failedReview) {
		const missing = (failedReview.items ?? []).filter((item) => !item.acknowledged).map((item) => item.key)
		throw new LedgerError(
			`The period cannot close. These review items need a current acknowledgment: ${missing.join(', ')}. Acknowledge each item with acknowledge_close_items.`,
			409,
		)
	}

	const failed = checks.filter(({ passed, severity }) => !passed && severity === 'blocking').map(({ check }) => check)
	if (failed.length && !input.acceptFailedChecks) {
		throw new LedgerError(
			`The period cannot close. These checks failed: ${failed.join(', ')}. Read them with get_close_status. Resolve them or close with acceptFailedChecks.`,
			409,
		)
	}
	if (failed.length) {
		// A close over a failed blocking check is an override of a control, so it names its reason and has limits.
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
				-- A prior close reopen, reconciliation, draft document, scenario rule, acknowledgment, review, or dual-control setting can change after the review.
				AND (SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL) IS ?17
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
				AND (SELECT COUNT(*) FROM close_acknowledgments WHERE period_end = ?2) = ?16
		`).bind(
			id, periodEnd, closedAt, input.note ?? null,
			JSON.stringify(checks), JSON.stringify(snapshot), snapshot.entryCount, currentActor().id,
			state.unreconciledAccounts, state.draftInvoices, state.draftBills, state.scenarioState,
			state.dualControl ? 1 : 0, snapshot.periodStart, state.unreviewedCount, state.ackCount,
			closedThrough,
		),
		// The run of each scenario at the close, recorded only with the close.
		...recordRuns(db, scenarioRuns, 'close', closedAt, id)])
		if (!result!.meta.changes) {
			const concurrent = await active(null)
			if (concurrent) return readClose(concurrent)
			throw new LedgerError('A Journal Entry, period close, draft document, scenario, acknowledgment, review, reconciliation, or dual-control setting changed during the close. Run the close again.', 409)
		}
	} catch (error) {
		if (error instanceof LedgerError) throw error
		if (error instanceof Error && error.message.includes('period_not_ended')) throw notEnded(periodEnd, timeZone)
		if (error instanceof Error && error.message.includes('close_actor_invalid')) {
			throw new LedgerError('Your access cannot close a period.', 403)
		}
		if (error instanceof Error && error.message.includes('close_review_items_unacknowledged')) {
			throw new LedgerError('The period cannot close while review items lack a current acknowledgment.', 409)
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
 * reason of the reopen, and close acknowledgments stay for the next close.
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
