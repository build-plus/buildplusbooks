import { z } from 'zod'
import { currentActor, hasRole } from './actor'
import { currentBooks, databaseError, dayIn, getClosedThrough, manualEntrySql, rangeTotals } from './core'
import { unreconciledAccounts } from './reconcile'
import { checkAccountingScenarios, type CheckItem, type CheckSeverity, MAX_CHECK_ITEMS, recordRuns } from './scenarios'
import { isoDate as date, LedgerError, longText, matchDbError, nextDay } from './shared'
import { grantNameSql } from './sql'
import { verifyPeriodDocuments } from './storage'

/**
 * Period close, reopen, and per-item review acknowledgments.
 * Closing locks the Journal through `periodEnd`; the database triggers enforce
 * the lock and dual-control rules. See migrations/0001_schema.sql and
 * migrations/0025_automated_close.sql.
 */

const ackNote = z.string().trim().min(10, 'Give an explanation of at least 10 characters.').max(2000)

export const closeStatusSchema = z.object({ periodEnd: date.optional() })
export const closePeriodSchema = z.object({ periodEnd: date, note: longText.optional(), acceptFailedChecks: z.boolean().optional() })
export const reopenPeriodSchema = z.object({ periodEnd: date, reason: longText })
export const acknowledgeCloseItemsSchema = z.strictObject({
	periodEnd: date,
	items: z.array(z.strictObject({ key: z.string().trim().min(1).max(260), note: ackNote })).min(1).max(200),
}).superRefine(({ items }, ctx) => {
	const seen = new Set<string>()
	for (const [index, item] of items.entries()) {
		if (seen.has(item.key)) ctx.addIssue({ code: 'custom', path: ['items', index, 'key'], message: `Duplicate item key "${item.key}".` })
		seen.add(item.key)
	}
})

export type ItemAcknowledgment = {
	note: string; acknowledgedAt: string; acknowledgedBy: string; acknowledgedByName: string | null
	scenarioRevision: number | null; fingerprint: string
}
export type CloseItem = Omit<CheckItem, 'fingerprint'> & {
	fingerprint?: string; acknowledged?: boolean; stale?: boolean; acknowledgment?: ItemAcknowledgment | null
}
export type CloseCheck = {
	check: 'journal_balances' | 'draft_invoices' | 'draft_bills' | 'receivables_match_invoices' | 'payables_match_bills'
		| 'bank_accounts_reconciled' | 'manual_entries_reviewed' | 'scenarios_pass' | 'review_items' | 'scenario_info'
		| 'documents_verified'
	severity: CheckSeverity
	review?: boolean
	passed: boolean
	count: number
	amount: string
	accountIds?: string[]
	entryIds?: string[]
	scenarioIds?: string[]
	ruleKeys?: string[]
	documentIds?: string[]
	items?: CloseItem[]
}

type CloseSnapshot = {
	currency: string; periodStart: string | null; periodEnd: string; entryCount: number; periodEntryCount: number
	assets: string; liabilities: string; equity: string; revenue: string; expenses: string; netProfit: string
}
type CloseRow = {
	id: string; periodEnd: string; closedAt: string; closedBy: string; closedByName: string; note: string | null
	checks: string; snapshot: string; reopenedAt: string | null; reopenedBy: string | null
	reopenedByName: string | null; reopenReason: string | null
}
type StoredAcknowledgment = ItemAcknowledgment & { itemKey: string }

const closeSelect = `
	SELECT id, period_end AS periodEnd, closed_at AS closedAt, closed_by AS closedBy,
		${grantNameSql('closed_by')} AS closedByName, note, checks, snapshot,
		reopened_at AS reopenedAt, reopened_by AS reopenedBy,
		${grantNameSql('reopened_by')} AS reopenedByName, reopen_reason AS reopenReason
	FROM period_closes
`

// Shared SQL fragments used by both reviewPeriod and the optimistic guards of closePeriod.
const unreviewedManualWhere = (endParam: string, startParam: string) => `
	entry.posted = 1 AND entry.posting_date <= ${endParam} AND (${startParam} IS NULL OR entry.posting_date >= ${startParam})
	AND ${manualEntrySql('entry')} AND NOT EXISTS (SELECT 1 FROM journal_entry_reviews WHERE entry_id = entry.id)
`
const unlinkedControlSql = (table: 'invoices' | 'bills', sourceType: 'invoice' | 'bill', accountCol: 'receivable_account_id' | 'payable_account_id') => `
	(SELECT json_array(COUNT(*), CAST(COALESCE(SUM(line.amount), 0) AS TEXT))
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE entry.posted = 1 AND entry.posting_date <= ?1
			AND line.account_id IN (
				SELECT ${accountCol} FROM books WHERE ${accountCol} IS NOT NULL
				UNION SELECT ${accountCol} FROM ${table} WHERE ${accountCol} IS NOT NULL
			)
			AND NOT (line.source_type IS '${sourceType}' AND line.source_id IN (SELECT id FROM ${table})))
`
const draftDocsSql = (table: 'invoices' | 'bills', dateCol: 'issue_date' | 'bill_date') => `
	(SELECT json_object('count', COUNT(*), 'ids', json_group_array(id) FILTER (WHERE position <= 100)) FROM (
		SELECT id, ROW_NUMBER() OVER (ORDER BY ${dateCol}, id) AS position
		FROM ${table} WHERE status = 'draft' AND ${dateCol} <= ?1
	))
`

/** Normalizes stored close checks (records prior to `severity` map `review: true` -> `info`, else `blocking`). */
function readClose({ checks, snapshot, ...row }: CloseRow) {
	const rawChecks = JSON.parse(checks) as (Omit<CloseCheck, 'severity'> & { severity?: CheckSeverity })[]
	return {
		...row,
		checks: rawChecks.map((c) => ({ ...c, severity: c.severity ?? (c.review ? 'info' : 'blocking') } as CloseCheck)),
		snapshot: JSON.parse(snapshot) as CloseSnapshot,
	}
}

async function latestAcknowledgments(db: D1Database, periodEnd: string) {
	const { results } = await db.prepare(`
		SELECT ack.item_key AS itemKey, ack.scenario_revision AS scenarioRevision, ack.fingerprint,
			ack.note, ack.acknowledged_at AS acknowledgedAt, ack.acknowledged_by AS acknowledgedBy,
			${grantNameSql('ack.acknowledged_by')} AS acknowledgedByName
		FROM close_acknowledgments AS ack
		WHERE ack.id IN (SELECT MAX(id) FROM close_acknowledgments WHERE period_end = ?1 GROUP BY item_key)
	`).bind(periodEnd).all<StoredAcknowledgment>()
	return new Map(results.map((r) => [r.itemKey, r]))
}

async function reviewPeriod(db: D1Database, periodEnd: string, closedThrough: string | null, bucket?: R2Bucket) {
	const periodStart = closedThrough ? nextDay(closedThrough) : null
	const counts = await db.prepare(`
		SELECT
			(SELECT COUNT(*) FROM journal_entries WHERE posted = 1 AND posting_date <= ?1) AS entryCount,
			(SELECT COUNT(*) FROM journal_entries WHERE posted = 1 AND posting_date <= ?1 AND (?2 IS NULL OR posting_date >= ?2)) AS periodEntryCount,
			${draftDocsSql('invoices', 'issue_date')} AS draftInvoices,
			${draftDocsSql('bills', 'bill_date')} AS draftBills,
			${unlinkedControlSql('bills', 'bill', 'payable_account_id')} AS unlinkedPayables,
			${unlinkedControlSql('invoices', 'invoice', 'receivable_account_id')} AS unlinkedReceivables,
			(${unreconciledAccounts('?1')}) AS unreconciledAccounts,
			(SELECT dual_control FROM books WHERE id = 1) AS dualControl,
			(SELECT COALESCE(SUM(revision), 0) || ':' || COUNT(*) FROM accounting_scenarios) AS scenarioState,
			(SELECT COUNT(*) FROM close_acknowledgments WHERE period_end = ?1) AS ackCount,
			(SELECT json_object('count', COUNT(*), 'entryIds', json_group_array(id) FILTER (WHERE position <= 100)) FROM (
				SELECT entry.id, ROW_NUMBER() OVER (ORDER BY entry.sequence) AS position FROM journal_entries AS entry
				WHERE ${unreviewedManualWhere('?1', '?2')}
			)) AS unreviewed
	`).bind(periodEnd, periodStart).first<{
		dualControl: number | null; scenarioState: string; ackCount: number; unreviewed: string
		entryCount: number; periodEntryCount: number; draftInvoices: string; draftBills: string
		unlinkedReceivables: string; unlinkedPayables: string; unreconciledAccounts: string
	}>()
	if (!counts) throw new Error('The close review query returned no data.')

	const [[sheet, period], scenarioRuns] = await Promise.all([
		rangeTotals(db, [{ from: null, to: periodEnd, profitOnly: false }, { from: periodStart, to: periodEnd, profitOnly: true }]),
		checkAccountingScenarios(db, undefined, { periodStart, periodEnd }),
	])
	const { asset, liability, equity, revenue, expense } = sheet!.totals
	const difference = asset + liability + equity + revenue + expense
	const [unlinkedCount, unlinkedAmount] = JSON.parse(counts.unlinkedReceivables) as [number, string]
	const [unlinkedBillCount, unlinkedBillAmount] = JSON.parse(counts.unlinkedPayables) as [number, string]
	const draftInvoices = JSON.parse(counts.draftInvoices) as { count: number; ids: string[] }
	const draftBills = JSON.parse(counts.draftBills) as { count: number; ids: string[] }
	const unreconciled = JSON.parse(counts.unreconciledAccounts) as { accountId: string; balance: string }[]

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
			check: 'receivables_match_invoices', severity: 'blocking', passed: unlinkedAmount === '0',
			count: unlinkedAmount === '0' ? 0 : unlinkedCount, amount: unlinkedAmount,
			...(unlinkedAmount !== '0' ? { items: [{ key: 'receivables_match_invoices/unlinked', amount: unlinkedAmount, detail: `${unlinkedCount} unlinked receivable line(s)` }] } : {}),
		},
		{
			check: 'payables_match_bills', severity: 'blocking', passed: unlinkedBillAmount === '0',
			count: unlinkedBillAmount === '0' ? 0 : unlinkedBillCount, amount: unlinkedBillAmount,
			...(unlinkedBillAmount !== '0' ? { items: [{ key: 'payables_match_bills/unlinked', amount: unlinkedBillAmount, detail: `${unlinkedBillCount} unlinked payable line(s)` }] } : {}),
		},
		{
			check: 'bank_accounts_reconciled', severity: 'blocking', passed: unreconciled.length === 0, count: unreconciled.length,
			// Sum absolute balances so debit bank balances and credit card balances do not offset.
			amount: unreconciled.reduce((sum, { balance }) => { const b = BigInt(balance); return sum + (b < 0n ? -b : b) }, 0n).toString(),
			accountIds: unreconciled.map((u) => u.accountId),
			...(unreconciled.length > 0 ? { items: unreconciled.map(({ accountId, balance }) => ({ key: `bank_accounts_reconciled/account:${accountId}`, accountId, amount: balance })) } : {}),
		},
	]

	let unreviewedCount = 0
	if (counts.dualControl) {
		const unreviewed = JSON.parse(counts.unreviewed) as { count: number; entryIds: string[] }
		unreviewedCount = unreviewed.count
		checks.push({
			check: 'manual_entries_reviewed', severity: 'blocking', passed: unreviewed.count === 0, count: unreviewed.count, amount: '0',
			entryIds: unreviewed.entryIds,
			...(unreviewed.count > 0 ? { items: unreviewed.entryIds.map((entryId) => ({ key: `manual_entries_reviewed/entry:${entryId}`, entryId })) } : {}),
		})
	}

	// Fold active scenario results into three severity buckets: blocking, review, info.
	const buckets = {
		blocking: { active: true, scenarioIds: new Set<string>(), ruleKeys: [] as string[], items: [] as CheckItem[], overflow: 0 },
		review: { active: false, scenarioIds: new Set<string>(), ruleKeys: [] as string[], items: [] as CheckItem[], overflow: 0 },
		info: { active: false, scenarioIds: new Set<string>(), ruleKeys: [] as string[], items: [] as CheckItem[], overflow: 0 },
	}
	for (const run of scenarioRuns) {
		for (const result of run.results) {
			if (!result.active) continue
			const b = buckets[result.severity]
			b.active = true
			if (!result.passed) {
				b.scenarioIds.add(run.scenario.id)
				b.ruleKeys.push(`${run.scenario.id}/${result.checkKey}`)
				for (const item of result.items) {
					if (b.items.length < MAX_CHECK_ITEMS) b.items.push(item)
					else b.overflow++
				}
			}
		}
	}

	const scenarioCheck = (name: 'scenarios_pass' | 'scenario_info', severity: 'blocking' | 'info', b: typeof buckets.blocking): CloseCheck => {
		const scenarioIds = [...b.scenarioIds]
		return {
			check: name, severity, passed: scenarioIds.length === 0, count: scenarioIds.length, amount: '0', scenarioIds,
			...(b.ruleKeys.length ? { ruleKeys: b.ruleKeys } : {}),
			...(b.items.length ? { items: b.items } : {}),
		}
	}
	checks.push(scenarioCheck('scenarios_pass', 'blocking', buckets.blocking))

	if (buckets.review.active) {
		const ackMap = buckets.review.items.length && counts.ackCount > 0 ? await latestAcknowledgments(db, periodEnd) : new Map<string, StoredAcknowledgment>()
		const reviewItems: CloseItem[] = buckets.review.items.map((item) => {
			const ack = ackMap.get(item.key) ?? null
			const current = ack !== null && ack.fingerprint === item.fingerprint
			return {
				...item, acknowledged: current, stale: ack !== null && !current,
				acknowledgment: ack ? {
					note: ack.note, acknowledgedAt: ack.acknowledgedAt, acknowledgedBy: ack.acknowledgedBy,
					acknowledgedByName: ack.acknowledgedByName, scenarioRevision: ack.scenarioRevision, fingerprint: ack.fingerprint,
				} : null,
			}
		})
		const pendingCount = reviewItems.filter((i) => !i.acknowledged).length + buckets.review.overflow
		checks.push({ check: 'review_items', severity: 'review', passed: pendingCount === 0, count: pendingCount, amount: '0', items: reviewItems })
	}
	if (buckets.info.active) checks.push(scenarioCheck('scenario_info', 'info', buckets.info))

	if (bucket) {
		const { findings } = await verifyPeriodDocuments(db, bucket, periodStart, periodEnd)
		checks.push({
			check: 'documents_verified', severity: 'info', passed: findings.length === 0, count: findings.length, amount: '0',
			documentIds: findings.slice(0, 100).map((f) => f.documentId),
			...(findings.length > 0 ? {
				items: findings.slice(0, 100).map(({ documentId, problem, detail }) => ({
					key: `documents_verified/document:${documentId}`, documentId, detail: detail || problem,
				})),
			} : {}),
		})
	}

	const snapshot: CloseSnapshot = {
		currency: sheet!.currency, periodStart, periodEnd,
		entryCount: counts.entryCount, periodEntryCount: counts.periodEntryCount,
		assets: asset.toString(), liabilities: (-liability).toString(), equity: (-equity - revenue - expense).toString(),
		revenue: (-period!.totals.revenue).toString(), expenses: period!.totals.expense.toString(),
		netProfit: (-period!.totals.revenue - period!.totals.expense).toString(),
	}
	return {
		checks, snapshot, scenarioRuns,
		state: {
			unreconciledAccounts: counts.unreconciledAccounts, draftInvoices: draftInvoices.count, draftBills: draftBills.count,
			scenarioState: counts.scenarioState, ackCount: counts.ackCount, dualControl: Boolean(counts.dualControl), unreviewedCount,
		},
	}
}

async function todayInBooks(db: D1Database) {
	const books = await currentBooks(db)
	if (!books) throw new LedgerError('Configure the Books before a close.', 409)
	return { day: dayIn(books.timeZone), timeZone: books.timeZone }
}

const notEnded = (periodEnd: string, timeZone: string) =>
	new LedgerError(`The period that ends on ${periodEnd} has not ended. Close it after that date in ${timeZone}.`)

export async function getCloseStatus(db: D1Database, input: z.infer<typeof closeStatusSchema> = {}, bucket?: R2Bucket) {
	const [closedThrough, { results }] = await Promise.all([
		getClosedThrough(db),
		db.prepare(closeSelect + ' ORDER BY closed_at DESC, id DESC LIMIT 100').all<CloseRow>(),
	])
	const status = { closedThrough, openFrom: closedThrough ? nextDay(closedThrough) : null, closes: results.map(readClose) }
	if (!input.periodEnd) return status
	if (closedThrough && input.periodEnd <= closedThrough) {
		throw new LedgerError(`The Books are already closed through ${closedThrough}.`, 409)
	}
	const { state: _state, scenarioRuns: _runs, ...review } = await reviewPeriod(db, input.periodEnd, closedThrough, bucket)
	const passes = (sev: CheckSeverity) => review.checks.every(({ passed, severity }) => passed || severity !== sev)
	const infoChecksPass = passes('info')
	return {
		...status,
		review: {
			...review, hasEnded: input.periodEnd < (await todayInBooks(db)).day,
			checksPass: passes('blocking'), acknowledgedChecksPass: passes('review'), infoChecksPass,
			reviewChecksPass: infoChecksPass,
		},
	}
}

export async function acknowledgeCloseItems(db: D1Database, input: z.infer<typeof acknowledgeCloseItemsSchema>) {
	const closedThrough = await getClosedThrough(db)
	if (closedThrough && input.periodEnd <= closedThrough) {
		throw new LedgerError(`The Books are already closed through ${closedThrough}.`, 409)
	}
	const { checks, snapshot, state } = await reviewPeriod(db, input.periodEnd, closedThrough)
	const currentItems = new Map((checks.find((c) => c.check === 'review_items')?.items ?? []).map((i) => [i.key, i]))
	const unknown = input.items.filter(({ key }) => !currentItems.has(key)).map(({ key }) => key)
	if (unknown.length) {
		throw new LedgerError(`These keys are not current review items for ${input.periodEnd}: ${unknown.join(', ')}. Run get_close_status with periodEnd first.`, 409)
	}

	const actor = currentActor()
	if (state.dualControl) {
		const entryItems = input.items.flatMap(({ key }) => {
			const item = currentItems.get(key)!
			return item.entryId ? [{ key, entryId: item.entryId }] : []
		})
		if (entryItems.length) {
			const { results } = await db.prepare('SELECT id FROM journal_entries WHERE id IN (SELECT value FROM json_each(?1)) AND posted_by = ?2')
				.bind(JSON.stringify(entryItems.map((e) => e.entryId)), actor.id).all<{ id: string }>()
			const own = new Set(results.map((r) => r.id))
			const blocked = entryItems.filter((e) => own.has(e.entryId))
			if (blocked.length) {
				throw new LedgerError(`These Books use dual control. The grant that posted an entry cannot acknowledge its review item: ${blocked.map((b) => b.key).join(', ')}.`, 403)
			}
		}

		const accountItems = input.items.flatMap(({ key }) => {
			const item = currentItems.get(key)!
			return !item.entryId && item.accountId ? [{ key, item }] : []
		})
		if (accountItems.length) {
			const queries = accountItems.map(({ key, item }) => {
				if (item.lines?.length) {
					const ids = [...new Set(item.lines.map((l) => l.entryId))]
					return {
						key,
						stmt: db.prepare('SELECT 1 AS hit FROM journal_entries WHERE id IN (SELECT value FROM json_each(?1)) AND posted_by = ?2 LIMIT 1')
							.bind(JSON.stringify(ids), actor.id),
					}
				}
				const from = item.currentPeriod?.from ?? (item.contactId ? snapshot.periodStart : null)
				const to = item.currentPeriod?.to ?? input.periodEnd
				return {
					key,
					stmt: db.prepare(`
						SELECT 1 AS hit FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
						WHERE entry.posted = 1 AND entry.posted_by = ?1 AND line.account_id = ?2
							AND (?3 IS NULL OR entry.posting_date >= ?3) AND entry.posting_date <= ?4
							AND (?5 IS NULL OR entry.contact_id = ?5) LIMIT 1
					`).bind(actor.id, item.accountId!, from, to, item.contactId ?? null),
				}
			})
			const results = await db.batch<{ hit: number }>(queries.map((q) => q.stmt))
			const blocked = queries.filter((_, idx) => (results[idx]?.results.length ?? 0) > 0).map((q) => q.key)
			if (blocked.length) {
				throw new LedgerError(`These Books use dual control. A grant that posted an entry of an account item cannot acknowledge it: ${blocked.join(', ')}.`, 403)
			}
		}
	}

	const acknowledgedAt = new Date().toISOString()
	try {
		await db.batch(input.items.map(({ key, note }) => {
			const item = currentItems.get(key)!
			return db.prepare(`
				INSERT INTO close_acknowledgments (period_end, item_key, scenario_revision, fingerprint, note, acknowledged_at, acknowledged_by)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
			`).bind(input.periodEnd, key, item.scenarioRevision ?? null, item.fingerprint ?? 'none', note, acknowledgedAt, actor.id)
		}))
	} catch (error) {
		matchDbError(error, [['close_acknowledgment_actor_invalid', 'Your access cannot acknowledge close review items.', 403]])
	}

	const ackedNow = new Set(input.items.map((i) => i.key))
	return {
		periodEnd: input.periodEnd, acknowledgedAt, acknowledgedBy: { id: actor.id, name: actor.name },
		acknowledged: input.items.map(({ key, note }) => {
			const item = currentItems.get(key)!
			return { key, note, scenarioRevision: item.scenarioRevision ?? null, fingerprint: item.fingerprint ?? 'none' }
		}),
		remainingUnacknowledged: [...currentItems.values()].filter((i) => !i.acknowledged && !ackedNow.has(i.key)).map((i) => i.key),
	}
}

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
	const { day, timeZone } = await todayInBooks(db)
	if (periodEnd >= day) throw notEnded(periodEnd, timeZone)

	const { checks, snapshot, scenarioRuns, state } = await reviewPeriod(db, periodEnd, closedThrough, bucket)
	const failedReview = checks.find(({ passed, severity }) => !passed && severity === 'review')
	if (failedReview) {
		const missing = (failedReview.items ?? []).filter((i) => !i.acknowledged).map((i) => i.key)
		throw new LedgerError(`The period cannot close. These review items need a current acknowledgment: ${missing.join(', ')}. Acknowledge each item with acknowledge_close_items.`, 409)
	}
	const failed = checks.filter(({ passed, severity }) => !passed && severity === 'blocking').map((c) => c.check)
	if (failed.length && !input.acceptFailedChecks) {
		throw new LedgerError(`The period cannot close. These checks failed: ${failed.join(', ')}. Read them with get_close_status. Resolve them or close with acceptFailedChecks.`, 409)
	}
	if (failed.length) {
		if (failed.includes('journal_balances')) {
			throw new LedgerError('The Journal does not balance. No close accepts that. Find the entry with verify_journal and the trial balance.', 409)
		}
		if (!input.note) throw new LedgerError(`Give the reason in note to close with these failed checks: ${failed.join(', ')}.`)
		if (state.dualControl && !hasRole(currentActor(), 'owner')) {
			throw new LedgerError(`These Books use dual control. A close with failed checks (${failed.join(', ')}) needs an owner.`, 403)
		}
	}

	const id = crypto.randomUUID(), closedAt = new Date().toISOString()
	try {
		const [result] = await db.batch([
			db.prepare(`
				INSERT INTO period_closes (id, period_end, closed_at, note, checks, snapshot, closed_by)
				SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8
				WHERE (SELECT COUNT(*) FROM journal_entries WHERE posted = 1 AND posting_date <= ?2) = ?7
					AND (SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL) IS ?17
					AND (${unreconciledAccounts('?2')}) IS ?9
					AND (SELECT COUNT(*) FROM invoices WHERE status = 'draft' AND issue_date <= ?2) = ?10
					AND (SELECT COUNT(*) FROM bills WHERE status = 'draft' AND bill_date <= ?2) = ?11
					AND (SELECT COALESCE(SUM(revision), 0) || ':' || COUNT(*) FROM accounting_scenarios) = ?12
					AND (SELECT dual_control FROM books WHERE id = 1) = ?13
					AND (?13 = 0 OR (SELECT COUNT(*) FROM journal_entries AS entry WHERE ${unreviewedManualWhere('?2', '?14')}) = ?15)
					AND (SELECT COUNT(*) FROM close_acknowledgments WHERE period_end = ?2) = ?16
			`).bind(
				id, periodEnd, closedAt, input.note ?? null, JSON.stringify(checks), JSON.stringify(snapshot),
				snapshot.entryCount, currentActor().id, state.unreconciledAccounts, state.draftInvoices, state.draftBills,
				state.scenarioState, state.dualControl ? 1 : 0, snapshot.periodStart, state.unreviewedCount, state.ackCount, closedThrough,
			),
			...recordRuns(db, scenarioRuns, 'close', closedAt, id),
		])
		if (!result!.meta.changes) {
			const concurrent = await active(null)
			if (concurrent) return readClose(concurrent)
			throw new LedgerError('A Journal Entry, period close, draft document, scenario, acknowledgment, review, reconciliation, or dual-control setting changed during the close. Run the close again.', 409)
		}
	} catch (error) {
		if (error instanceof LedgerError) throw error
		if (error instanceof Error && /period_already_closed|period_closes\.period_end/.test(error.message)) {
			const concurrent = await active(null)
			if (concurrent) return readClose(concurrent)
			throw new LedgerError('The Books closed through a later date during this close.', 409)
		}
		try {
			matchDbError(error, [
				['period_not_ended', notEnded(periodEnd, timeZone).message, 400],
				['close_actor_invalid', 'Your access cannot close a period.', 403],
				['close_review_items_unacknowledged', 'The period cannot close while review items lack a current acknowledgment.', 409],
				['close_dual_control_owner_required', 'These Books use dual control. A close with failed checks needs an owner.', 403],
			])
		} catch (mapped) {
			if (mapped instanceof LedgerError) throw mapped
			await databaseError(db, mapped)
		}
	}
	const record = await active(id)
	if (!record) throw new Error('The close record is missing after the close.')
	return readClose(record)
}

export async function reopenPeriod(db: D1Database, input: z.infer<typeof reopenPeriodSchema>) {
	const closedThrough = await getClosedThrough(db)
	if (!closedThrough) throw new LedgerError('The Books have no closed period.', 409)
	if (input.periodEnd !== closedThrough) {
		throw new LedgerError(`Only the latest closed period can reopen. The Books are closed through ${closedThrough}.`, 409)
	}
	const record = await db.prepare(closeSelect + ' WHERE period_end = ? AND reopened_at IS NULL').bind(closedThrough).first<CloseRow>()
	if (!record) throw new Error('The close record of the closed-through date is missing.')
	const reopenedAt = new Date().toISOString()
	try {
		const result = await db.prepare('UPDATE period_closes SET reopened_at = ?, reopen_reason = ?, reopened_by = ? WHERE id = ? AND reopened_at IS NULL')
			.bind(reopenedAt, input.reason, currentActor().id, record.id).run()
		if (!result.meta.changes) throw new LedgerError('This period is no longer the latest closed period.', 409)
	} catch (error) {
		matchDbError(error, [['period_close_fixed', 'This period is no longer the latest closed period.', 409]])
	}
	return {
		closedThrough: await getClosedThrough(db),
		reopened: readClose({ ...record, reopenedAt, reopenReason: input.reason, reopenedBy: currentActor().id, reopenedByName: currentActor().name }),
	}
}
