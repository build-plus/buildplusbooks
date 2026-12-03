import { z } from 'zod'
import { manualEntrySql } from './core'
import { addDays, daysBetween, identifier, isLastDayOfMonth, MAX_LEDGER_AMOUNT, subtractMonths } from './shared'
import { exactSumSql, parseExactSum, unreversedByIdSql } from './sql'

/**
 * Period-relative review check kinds and flux analysis. Each kind runs at most
 * one SQL query across all active checks of that kind in a run, so many checks
 * share one D1 statement budget.
 */

export const MAX_CHECK_ITEMS = 500

export type CheckItem = {
	key: string
	fingerprint: string
	scenarioId?: string
	scenarioRevision?: number
	checkKey?: string
	detail?: string
	accountId?: string
	entryId?: string
	contactId?: string
	documentId?: string
	sequence?: number
	sourceKey?: string
	bankDate?: string
	description?: string
	amount?: string
	current?: string
	prior?: string
	change?: string
	percent?: number | null
	currentPeriod?: { from: string; to: string }
	priorPeriod?: { from: string; to: string }
	counterparts?: { accountId: string; amount: string }[]
	lines?: { entryId: string; sequence: number; postingDate: string; amount: string; memo: string | null }[]
}

export type ScenarioPeriod = { periodStart: string | null; periodEnd: string }

const posAmount = z.string().regex(/^[1-9][0-9]{0,39}$/, 'Use a positive integer string in minor units.')
const nonNegAmount = z.string().regex(/^(0|[1-9][0-9]{0,39})$/, 'Use a non-negative integer string in minor units.')
const accountClass = z.enum(['asset', 'liability', 'equity', 'revenue', 'expense'])

export const accountScopeSchema = z.strictObject({
	accountIds: z.array(identifier).min(1).max(200).optional(),
	types: z.array(accountClass).min(1).max(5).optional(),
	excludeAccountIds: z.array(identifier).min(1).max(200).optional(),
})
export type AccountScope = z.infer<typeof accountScopeSchema>

export const reviewCheckFields = {
	large_entries: {
		kind: z.literal('large_entries'),
		amount: posAmount,
		scope: accountScopeSchema.optional(),
		sources: z.array(z.string().trim().min(1).max(64)).min(1).max(20).optional(),
	},
	new_counterpart: {
		kind: z.literal('new_counterpart'),
		minRows: z.number().int().min(1).max(10_000).optional(),
		lookbackMonths: z.number().int().min(1).max(60).optional(),
		scope: accountScopeSchema.optional(),
	},
	unusual_balance: {
		kind: z.literal('unusual_balance'),
		scope: accountScopeSchema.optional(),
	},
	clearing_account: {
		kind: z.literal('clearing_account'),
		accountIds: z.array(identifier).min(1).max(50),
		tolerance: nonNegAmount.optional(),
		maxAgeDays: z.number().int().min(1).max(3650).optional(),
	},
	flux: {
		kind: z.literal('flux'),
		scope: accountScopeSchema.optional(),
		amount: posAmount,
		percent: z.number().min(0).max(100_000),
		compare: z.enum(['prior_period']).optional(),
	},
} as const

export type ReviewKind = keyof typeof reviewCheckFields
type CheckOf<K extends ReviewKind> = K extends ReviewKind ? z.infer<z.ZodObject<(typeof reviewCheckFields)[K]>> & { key: string } : never
export type ReviewScenarioCheck = CheckOf<ReviewKind>

export type ReviewCheckTask<K extends ReviewKind = ReviewKind> = {
	id: string
	scenarioId: string
	scenarioRevision: number
	checkKey: string
	check: Extract<ReviewScenarioCheck, { kind: K }>
}
export type ReviewCheckOutcome = { actual: unknown; passed: boolean; items: CheckItem[] }
export type ChartAccount = {
	id: string
	name: string
	classification: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'
	normalBalance: 'debit' | 'credit'
}

export const isReviewKind = (kind: string): kind is ReviewKind => kind in reviewCheckFields
export const isReviewCheck = (check: { kind: string }): check is ReviewScenarioCheck => isReviewKind(check.kind)

/** Collects all account IDs explicitly referenced by a review check (for validation and account removal guards). */
export function reviewCheckAccountIds(check: ReviewScenarioCheck): string[] {
	return check.kind === 'clearing_account'
		? [...check.accountIds]
		: [...(check.scope?.accountIds ?? []), ...(check.scope?.excludeAccountIds ?? [])]
}

export function resolveAccountScope(
	chart: ChartAccount[],
	scope: AccountScope | undefined,
	defaultTypes: readonly ChartAccount['classification'][] | null,
): Set<string> {
	const included = new Set<string>()
	if (!scope || (!scope.accountIds?.length && !scope.types?.length)) {
		for (const account of chart) {
			if (!defaultTypes || defaultTypes.includes(account.classification)) included.add(account.id)
		}
	} else {
		for (const id of scope.accountIds ?? []) included.add(id)
		if (scope.types?.length) {
			for (const account of chart) {
				if (scope.types.includes(account.classification)) included.add(account.id)
			}
		}
	}
	for (const id of scope?.excludeAccountIds ?? []) included.delete(id)
	return included
}

/** Shifts full calendar month ranges back by whole months; shifts other ranges by equal inclusive days. */
export function priorPeriodOf(periodStart: string | null, periodEnd: string): { from: string; to: string } | null {
	if (!periodStart) return null
	const priorEnd = addDays(periodStart, -1)
	if (periodStart.endsWith('-01') && isLastDayOfMonth(periodEnd)) {
		const [sy, sm] = [Number(periodStart.slice(0, 4)), Number(periodStart.slice(5, 7))]
		const [ey, em] = [Number(periodEnd.slice(0, 4)), Number(periodEnd.slice(5, 7))]
		const months = (ey - sy) * 12 + (em - sm) + 1
		return { from: new Date(Date.UTC(sy, sm - 1 - months, 1)).toISOString().slice(0, 10), to: priorEnd }
	}
	return { from: addDays(periodStart, -(daysBetween(periodStart, periodEnd) + 1)), to: priorEnd }
}

const absBigInt = (v: bigint) => (v < 0n ? -v : v)
const itemMeta = (task: { scenarioId: string; scenarioRevision: number; checkKey: string }) => ({
	scenarioId: task.scenarioId,
	scenarioRevision: task.scenarioRevision,
	checkKey: task.checkKey,
	ruleKey: `${task.scenarioId}/${task.checkKey}`,
})

function resolveTaskScopes<K extends ReviewKind>(
	chart: ChartAccount[],
	tasks: ReviewCheckTask<K>[],
	defaultTypes: readonly ChartAccount['classification'][] | null,
) {
	const scopes = tasks.map((t) => resolveAccountScope(chart, 'scope' in t.check ? t.check.scope : undefined, defaultTypes))
	return { scopes, unionAccounts: [...new Set(scopes.flatMap((s) => [...s]))] }
}

export async function evaluateReviewBatch(
	db: D1Database,
	tasks: ReviewCheckTask[],
	period: ScenarioPeriod,
): Promise<Map<string, ReviewCheckOutcome>> {
	const results = new Map<string, ReviewCheckOutcome>()
	if (!tasks.length) return results
	const { results: chart } = await db.prepare(
		'SELECT id, name, classification, normal_balance AS normalBalance FROM accounts ORDER BY id',
	).all<ChartAccount>()
	const chartById = new Map(chart.map((a) => [a.id, a]))
	const ofKind = <K extends ReviewKind>(kind: K): ReviewCheckTask<K>[] =>
		tasks.filter((t) => t.check.kind === kind) as unknown as ReviewCheckTask<K>[]

	await Promise.all([
		runLargeEntries(db, chart, ofKind('large_entries'), period, results),
		runNewCounterpart(db, chart, ofKind('new_counterpart'), period, results),
		runUnusualBalance(db, chart, chartById, ofKind('unusual_balance'), period, results),
		runClearingAccount(db, ofKind('clearing_account'), period, results),
		runFlux(db, chart, chartById, ofKind('flux'), period, results),
	])
	return results
}

async function runLargeEntries(
	db: D1Database, chart: ChartAccount[], tasks: ReviewCheckTask<'large_entries'>[], period: ScenarioPeriod, out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	const { scopes, unionAccounts } = resolveTaskScopes(chart, tasks, null)
	const minAmount = tasks.reduce((min, t) => { const a = BigInt(t.check.amount); return a < min ? a : min }, BigInt(tasks[0]!.check.amount))
	const rows = unionAccounts.length && minAmount <= MAX_LEDGER_AMOUNT
		? (await db.prepare(`
			SELECT entry.id AS entryId, entry.sequence, entry.posting_date AS postingDate, entry.memo,
				entry.source_type AS sourceType,
				CASE WHEN ${manualEntrySql('entry')} THEN 1 ELSE 0 END AS isManual,
				line.account_id AS accountId, CAST(line.amount AS TEXT) AS amount
			FROM journal_entries AS entry
			CROSS JOIN journal_lines AS line ON line.entry_id = entry.id
			WHERE entry.posted = 1
				AND entry.posting_date <= ?1 AND (?2 IS NULL OR entry.posting_date >= ?2)
				AND entry.reverses_entry_id IS NULL AND ${unreversedByIdSql('entry.id')}
				AND NOT EXISTS (SELECT 1 FROM journal_entry_reviews AS review WHERE review.entry_id = entry.id)
				AND ABS(line.amount) >= ?3
				AND line.account_id IN (SELECT value FROM json_each(?4))
			ORDER BY entry.posting_date, entry.sequence, line.line_number
		`).bind(period.periodEnd, period.periodStart, Number(minAmount), JSON.stringify(unionAccounts)).all<{
			entryId: string; sequence: number; postingDate: string; memo: string | null
			sourceType: string | null; isManual: number; accountId: string; amount: string
		}>()).results
		: []

	tasks.forEach((task, i) => {
		const scopeSet = scopes[i]!, threshold = BigInt(task.check.amount), sources = task.check.sources
		const byEntry = new Map<string, { sequence: number; postingDate: string; memo: string | null; maxAbs: bigint; lines: { accountId: string; amount: string }[] }>()
		for (const row of rows) {
			if (!scopeSet.has(row.accountId)) continue
			const abs = absBigInt(BigInt(row.amount))
			if (abs < threshold) continue
			const sourceOk = !sources
				? row.isManual === 1
				: sources.includes('any') || (row.isManual === 1 && sources.includes('manual')) || (row.sourceType !== null && sources.includes(row.sourceType))
			if (!sourceOk) continue
			const entry = byEntry.get(row.entryId)
			if (!entry) byEntry.set(row.entryId, { sequence: row.sequence, postingDate: row.postingDate, memo: row.memo, maxAbs: abs, lines: [{ accountId: row.accountId, amount: row.amount }] })
			else {
				if (abs > entry.maxAbs) entry.maxAbs = abs
				entry.lines.push({ accountId: row.accountId, amount: row.amount })
			}
		}
		const { ruleKey, ...meta } = itemMeta(task)
		const items: CheckItem[] = []
		for (const [entryId, info] of byEntry) {
			if (items.length >= MAX_CHECK_ITEMS) break
			const accounts = [...new Set(info.lines.map((l) => l.accountId))].join(', ')
			items.push({
				...meta, key: `${ruleKey}/entry:${entryId}`, entryId, sequence: info.sequence, amount: info.maxAbs.toString(),
				detail: `${info.postingDate} #${info.sequence} (${accounts})${info.memo ? ': ' + info.memo : ''}`,
				fingerprint: JSON.stringify([entryId, info.lines.map(({ accountId, amount }) => [accountId, amount])]),
			})
		}
		out.set(task.id, { actual: { count: byEntry.size, periodStart: period.periodStart, periodEnd: period.periodEnd }, passed: byEntry.size === 0, items })
	})
}

async function runNewCounterpart(
	db: D1Database, chart: ChartAccount[], tasks: ReviewCheckTask<'new_counterpart'>[], period: ScenarioPeriod, out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	if (!period.periodStart) {
		for (const t of tasks) out.set(t.id, { actual: { count: 0, detail: 'First close: no lookback period before the first close.' }, passed: true, items: [] })
		return
	}
	const { scopes, unionAccounts } = resolveTaskScopes(chart, tasks, ['revenue', 'expense'])
	const maxLookbackStart = subtractMonths(period.periodStart, Math.max(...tasks.map((t) => t.check.lookbackMonths ?? 12)))

	type PeriodPair = { contactId: string; accountId: string; periodEntries: number; periodAmount: string }
	type LookbackRow = { contactId: string; entryId: string; postingDate: string; accountId: string }
	let periodPairs: PeriodPair[] = [], lookbackRows: LookbackRow[] = []

	if (unionAccounts.length) {
		const row = await db.prepare(`
			WITH period_lines AS (
				SELECT entry.contact_id AS contactId, line.account_id AS accountId,
					COUNT(DISTINCT entry.id) AS periodEntries, CAST(SUM(line.amount) AS TEXT) AS periodAmount
				FROM journal_entries AS entry
				CROSS JOIN journal_lines AS line ON line.entry_id = entry.id
				WHERE entry.posted = 1 AND entry.posting_date >= ?1 AND entry.posting_date <= ?2
					AND entry.contact_id IS NOT NULL AND entry.reverses_entry_id IS NULL AND ${unreversedByIdSql('entry.id')}
					AND line.account_id IN (SELECT value FROM json_each(?4))
				GROUP BY entry.contact_id, line.account_id
			),
			active_contacts AS (SELECT DISTINCT contactId FROM period_lines),
			lookback AS (
				SELECT hist.contact_id AS contactId, hist.id AS entryId, hist.posting_date AS postingDate, line.account_id AS accountId
				FROM active_contacts AS ac
				CROSS JOIN journal_entries AS hist
					ON hist.posted = 1 AND hist.contact_id = ac.contactId
						AND hist.posting_date >= ?3 AND hist.posting_date < ?1 AND +hist.reverses_entry_id IS NULL
				JOIN journal_lines AS line ON line.entry_id = hist.id
				WHERE ${unreversedByIdSql('hist.id')}
			)
			SELECT
				(SELECT json_group_array(json_object('contactId', contactId, 'accountId', accountId, 'periodEntries', periodEntries, 'periodAmount', periodAmount)) FROM period_lines) AS periodPairs,
				(SELECT json_group_array(json_object('contactId', contactId, 'entryId', entryId, 'postingDate', postingDate, 'accountId', accountId)) FROM lookback) AS lookbackRows
		`).bind(period.periodStart, period.periodEnd, maxLookbackStart, JSON.stringify(unionAccounts))
			.first<{ periodPairs: string; lookbackRows: string }>()
		periodPairs = JSON.parse(row?.periodPairs ?? '[]') as PeriodPair[]
		lookbackRows = JSON.parse(row?.lookbackRows ?? '[]') as LookbackRow[]
	}

	tasks.forEach((task, i) => {
		const scopeSet = scopes[i]!
		const minRows = task.check.minRows ?? 3
		const lookbackMonths = task.check.lookbackMonths ?? 12
		const lookbackStart = subtractMonths(period.periodStart!, lookbackMonths)
		const contactEntries = new Map<string, Set<string>>()
		const contactAccounts = new Map<string, Set<string>>()
		for (const r of lookbackRows) {
			if (r.postingDate < lookbackStart) continue
			let entries = contactEntries.get(r.contactId)
			if (!entries) {
				entries = new Set()
				contactEntries.set(r.contactId, entries)
			}
			entries.add(r.entryId)
			let accounts = contactAccounts.get(r.contactId)
			if (!accounts) {
				accounts = new Set()
				contactAccounts.set(r.contactId, accounts)
			}
			accounts.add(r.accountId)
		}
		const { ruleKey, ...meta } = itemMeta(task)
		const items: CheckItem[] = []
		let totalFlagged = 0
		const sorted = periodPairs.filter((p) => scopeSet.has(p.accountId))
			.sort((a, b) => a.contactId < b.contactId ? -1 : a.contactId > b.contactId ? 1 : a.accountId < b.accountId ? -1 : Number(a.accountId > b.accountId))
		for (const pair of sorted) {
			const priorEntries = contactEntries.get(pair.contactId)?.size ?? 0
			if (priorEntries < minRows || contactAccounts.get(pair.contactId)?.has(pair.accountId)) continue
			totalFlagged++
			if (items.length < MAX_CHECK_ITEMS) {
				items.push({
					...meta, key: `${ruleKey}/contact:${pair.contactId}:account:${pair.accountId}`,
					contactId: pair.contactId, accountId: pair.accountId, amount: pair.periodAmount,
					detail: `New account for contact (${priorEntries} prior entries in last ${lookbackMonths} months, none in ${pair.accountId})`,
					fingerprint: JSON.stringify([pair.contactId, pair.accountId, pair.periodAmount, pair.periodEntries]),
				})
			}
		}
		out.set(task.id, { actual: { count: totalFlagged, periodStart: period.periodStart, periodEnd: period.periodEnd }, passed: totalFlagged === 0, items })
	})
}

async function runUnusualBalance(
	db: D1Database, chart: ChartAccount[], chartById: Map<string, ChartAccount>,
	tasks: ReviewCheckTask<'unusual_balance'>[], period: ScenarioPeriod, out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	const { scopes, unionAccounts } = resolveTaskScopes(chart, tasks, ['asset', 'liability'])
	const balances = new Map<string, bigint>()
	if (unionAccounts.length) {
		const { results } = await db.prepare(`
			SELECT line.account_id AS accountId, ${exactSumSql('line.amount')}
			FROM json_each(?2) AS target
			CROSS JOIN journal_lines AS line ON line.account_id = target.value
			JOIN journal_entries AS entry ON entry.id = line.entry_id
			WHERE entry.posted = 1 AND entry.posting_date <= ?1
			GROUP BY line.account_id
		`).bind(period.periodEnd, JSON.stringify(unionAccounts)).all<{ accountId: string; high: string; low: string }>()
		for (const r of results) balances.set(r.accountId, parseExactSum(r.high, r.low))
	}

	tasks.forEach((task, i) => {
		const { ruleKey, ...meta } = itemMeta(task)
		const items: CheckItem[] = []
		let totalFlagged = 0
		for (const accountId of [...scopes[i]!].sort()) {
			const account = chartById.get(accountId)
			const balance = balances.get(accountId) ?? 0n
			if (!account || balance === 0n) continue
			if ((account.normalBalance === 'debit' && balance < 0n) || (account.normalBalance === 'credit' && balance > 0n)) {
				totalFlagged++
				if (items.length < MAX_CHECK_ITEMS) {
					items.push({
						...meta, key: `${ruleKey}/account:${accountId}`, accountId, amount: balance.toString(),
						detail: `Balance ${balance} has sign opposite to ${account.normalBalance} normal balance`,
						fingerprint: `unusual:${accountId}:${balance}`,
					})
				}
			}
		}
		out.set(task.id, { actual: { count: totalFlagged, asOf: period.periodEnd }, passed: totalFlagged === 0, items })
	})
}

async function runClearingAccount(
	db: D1Database, tasks: ReviewCheckTask<'clearing_account'>[], period: ScenarioPeriod, out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	const unionAccounts = [...new Set(tasks.flatMap((t) => t.check.accountIds))]
	type ClearingLine = { entryId: string; sequence: number; postingDate: string; amount: string; memo: string | null }
	const byAccount = new Map<string, { balance: bigint; lastZeroDate: string | null; openLineCount: number; openLines: ClearingLine[] }>()
	if (unionAccounts.length) {
		const { results } = await db.prepare(`
			WITH ordered AS (
				SELECT line.account_id AS accountId, entry.id AS entryId, entry.sequence,
					entry.posting_date AS postingDate, line.line_number AS lineNumber, line.amount, entry.memo,
					SUM(line.amount) OVER (PARTITION BY line.account_id ORDER BY entry.posting_date, entry.sequence, line.line_number) AS runningBalance,
					ROW_NUMBER() OVER (PARTITION BY line.account_id ORDER BY entry.posting_date, entry.sequence, line.line_number) AS rn
				FROM json_each(?2) AS target
				CROSS JOIN journal_lines AS line ON line.account_id = target.value
				JOIN journal_entries AS entry ON entry.id = line.entry_id
				WHERE entry.posted = 1 AND entry.posting_date <= ?1
			),
			summary AS (
				SELECT accountId, MAX(rn) AS lastRn,
					COALESCE(MAX(CASE WHEN runningBalance = 0 THEN rn END), 0) AS lastZeroRn,
					MAX(CASE WHEN runningBalance = 0 THEN postingDate END) AS lastZeroDate
				FROM ordered GROUP BY accountId
			)
			SELECT s.accountId, CAST(o_end.runningBalance AS TEXT) AS balance, s.lastZeroDate,
				(SELECT COUNT(*) FROM ordered AS o WHERE o.accountId = s.accountId AND o.rn > s.lastZeroRn) AS openLineCount,
				(SELECT json_group_array(json(item)) FROM (
					SELECT json_object('entryId', o.entryId, 'sequence', o.sequence, 'postingDate', o.postingDate,
						'amount', CAST(o.amount AS TEXT), 'memo', o.memo) AS item
					FROM ordered AS o WHERE o.accountId = s.accountId AND o.rn > s.lastZeroRn ORDER BY o.rn LIMIT 50
				)) AS openLines
			FROM summary AS s JOIN ordered AS o_end ON o_end.accountId = s.accountId AND o_end.rn = s.lastRn
		`).bind(period.periodEnd, JSON.stringify(unionAccounts))
			.all<{ accountId: string; balance: string; lastZeroDate: string | null; openLineCount: number; openLines: string }>()
		for (const r of results) {
			byAccount.set(r.accountId, {
				balance: BigInt(r.balance), lastZeroDate: r.lastZeroDate,
				openLineCount: r.openLineCount, openLines: JSON.parse(r.openLines) as ClearingLine[],
			})
		}
	}

	for (const task of tasks) {
		const tolerance = BigInt(task.check.tolerance ?? '0'), maxAgeDays = task.check.maxAgeDays
		const { ruleKey, ...meta } = itemMeta(task)
		const items: CheckItem[] = []
		let totalFlagged = 0
		for (const accountId of [...new Set(task.check.accountIds)].sort()) {
			const info = byAccount.get(accountId), balance = info?.balance ?? 0n
			const overTolerance = absBigInt(balance) > tolerance
			let ageDays: number | null = null, agedOut = false
			if (maxAgeDays !== undefined && balance !== 0n && info?.openLines.length) {
				const firstOpenDate = info.openLines[0]!.postingDate
				const lastZero = info.lastZeroDate === firstOpenDate ? info.lastZeroDate : addDays(firstOpenDate, -1)
				ageDays = daysBetween(lastZero, period.periodEnd)
				agedOut = ageDays > maxAgeDays
			}
			if (!overTolerance && !agedOut) continue
			totalFlagged++
			if (items.length < MAX_CHECK_ITEMS) {
				const reasons = [
					...(overTolerance ? [`balance ${balance} exceeds tolerance ${tolerance}`] : []),
					...(agedOut && ageDays !== null ? [`has not stood at zero for ${ageDays} days (limit ${maxAgeDays})`] : []),
				]
				items.push({
					...meta, key: `${ruleKey}/account:${accountId}`, accountId, amount: balance.toString(),
					detail: reasons.join('; '), lines: info?.openLines ?? [],
					fingerprint: JSON.stringify([accountId, balance.toString(), info?.lastZeroDate ?? null, info?.openLineCount ?? 0]),
				})
			}
		}
		out.set(task.id, { actual: { count: totalFlagged, asOf: period.periodEnd }, passed: totalFlagged === 0, items })
	}
}

async function runFlux(
	db: D1Database, chart: ChartAccount[], chartById: Map<string, ChartAccount>,
	tasks: ReviewCheckTask<'flux'>[], period: ScenarioPeriod, out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	const priorPeriod = priorPeriodOf(period.periodStart, period.periodEnd)
	if (!priorPeriod || !period.periodStart) {
		for (const t of tasks) out.set(t.id, { actual: { count: 0, detail: 'First close: no prior period to compare.' }, passed: true, items: [] })
		return
	}
	const currentPeriod = { from: period.periodStart, to: period.periodEnd }
	const { scopes, unionAccounts } = resolveTaskScopes(chart, tasks, ['revenue', 'expense'])
	const currentRaw = new Map<string, bigint>(), priorRaw = new Map<string, bigint>()
	if (unionAccounts.length) {
		const { results } = await db.prepare(`
			SELECT line.account_id AS accountId,
				CASE WHEN entry.posting_date >= ?3 THEN 'current' ELSE 'prior' END AS bucket,
				${exactSumSql('line.amount')}
			FROM journal_entries AS entry
			CROSS JOIN journal_lines AS line ON line.entry_id = entry.id
			WHERE entry.posted = 1 AND entry.posting_date >= ?1 AND entry.posting_date <= ?4
				AND (entry.posting_date <= ?2 OR entry.posting_date >= ?3)
				AND line.account_id IN (SELECT value FROM json_each(?5))
			GROUP BY line.account_id, bucket
		`).bind(priorPeriod.from, priorPeriod.to, currentPeriod.from, currentPeriod.to, JSON.stringify(unionAccounts))
			.all<{ accountId: string; bucket: 'current' | 'prior'; high: string; low: string }>()
		for (const r of results) (r.bucket === 'current' ? currentRaw : priorRaw).set(r.accountId, parseExactSum(r.high, r.low))
	}

	tasks.forEach((task, i) => {
		const minAmount = BigInt(task.check.amount), pctBps = BigInt(Math.round(task.check.percent * 100))
		const { ruleKey, ...meta } = itemMeta(task)
		const items: CheckItem[] = []
		let totalFlagged = 0
		for (const accountId of [...scopes[i]!].sort()) {
			const account = chartById.get(accountId)
			if (!account) continue
			const sign = account.normalBalance === 'credit' ? -1n : 1n
			const current = (currentRaw.get(accountId) ?? 0n) * sign
			const prior = (priorRaw.get(accountId) ?? 0n) * sign
			const change = current - prior, absChange = absBigInt(change)
			let flagged = false, percent: number | null = null, detail = ''
			if (prior === 0n) {
				if (absBigInt(current) >= minAmount) { flagged = true; detail = 'new activity' }
			} else {
				const absPrior = absBigInt(prior)
				if (absChange >= minAmount && absChange * 10000n >= absPrior * pctBps) {
					flagged = true
					percent = Number((change * 1000n) / absPrior) / 10
					detail = `${percent >= 0 ? '+' : ''}${percent.toFixed(1)}%`
				}
			}
			if (!flagged) continue
			totalFlagged++
			if (items.length < MAX_CHECK_ITEMS) {
				items.push({
					...meta, key: `${ruleKey}/account:${accountId}`, accountId,
					current: current.toString(), prior: prior.toString(), change: change.toString(),
					percent, currentPeriod, priorPeriod, detail, fingerprint: `flux:${accountId}:${current}:${prior}`,
				})
			}
		}
		out.set(task.id, { actual: { count: totalFlagged, currentPeriod, priorPeriod }, passed: totalFlagged === 0, items })
	})
}
