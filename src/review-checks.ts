import { z } from 'zod'
import { manualEntrySql } from './core'

/**
 * Period-relative review check kinds (Part 2) and flux analysis (Part 3).
 * Each kind executes at most one SQL query across all checks of that kind in
 * a run, so ten flux or review checks cost the same D1 budget as one.
 */

/** The most items that a failing check emits. */
export const MAX_CHECK_ITEMS = 500

/** An item reported by a failing check, with a stable key and a fingerprint of its amounts. */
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

/** Period window for period-relative scenario checks (review kinds and flux). */
export type ScenarioPeriod = { periodStart: string | null; periodEnd: string }

const accountId = z.string().trim().min(1).max(160)
const posAmount = z.string().regex(/^[1-9][0-9]{0,39}$/, 'Use a positive integer string in minor units.')
const nonNegAmount = z.string().regex(/^(0|[1-9][0-9]{0,39})$/, 'Use a non-negative integer string in minor units.')
const accountClass = z.enum(['asset', 'liability', 'equity', 'revenue', 'expense'])

export const accountScopeSchema = z.strictObject({
	accountIds: z.array(accountId).min(1).max(200).optional(),
	types: z.array(accountClass).min(1).max(5).optional(),
	excludeAccountIds: z.array(accountId).min(1).max(200).optional(),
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
		accountIds: z.array(accountId).min(1).max(50),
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

export type LargeEntriesCheck = {
	kind: 'large_entries'
	key: string
	amount: string
	scope?: AccountScope
	sources?: string[]
}
export type NewCounterpartCheck = {
	kind: 'new_counterpart'
	key: string
	minRows?: number
	lookbackMonths?: number
	scope?: AccountScope
}
export type UnusualBalanceCheck = {
	kind: 'unusual_balance'
	key: string
	scope?: AccountScope
}
export type ClearingAccountCheck = {
	kind: 'clearing_account'
	key: string
	accountIds: string[]
	tolerance?: string
	maxAgeDays?: number
}
export type FluxCheck = {
	kind: 'flux'
	key: string
	scope?: AccountScope
	amount: string
	percent: number
	compare?: 'prior_period'
}
export type ReviewScenarioCheck =
	| LargeEntriesCheck
	| NewCounterpartCheck
	| UnusualBalanceCheck
	| ClearingAccountCheck
	| FluxCheck

export type ReviewCheckTask = {
	id: string
	scenarioId: string
	scenarioRevision: number
	checkKey: string
	check: ReviewScenarioCheck
}

export type ReviewCheckOutcome = {
	actual: unknown
	passed: boolean
	items: CheckItem[]
}

export type ChartAccount = {
	id: string
	name: string
	classification: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'
	normalBalance: 'debit' | 'credit'
}

export function isReviewKind(kind: string): kind is ReviewKind {
	return kind === 'large_entries' || kind === 'new_counterpart' || kind === 'unusual_balance'
		|| kind === 'clearing_account' || kind === 'flux'
}

export function isReviewCheck(check: { kind: string }): check is ReviewScenarioCheck {
	return isReviewKind(check.kind)
}

/** Collects all account IDs explicitly referenced by a review check (for validation and account removal guards). */
export function reviewCheckAccountIds(check: ReviewScenarioCheck): string[] {
	if (check.kind === 'clearing_account') return [...check.accountIds]
	return [...(check.scope?.accountIds ?? []), ...(check.scope?.excludeAccountIds ?? [])]
}

/** Resolves an AccountScope against the chart of accounts. */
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

function addDaysIso(isoDate: string, days: number): string {
	return new Date(Date.parse(isoDate + 'T00:00:00.000Z') + days * 86_400_000).toISOString().slice(0, 10)
}

function daysBetween(from: string, to: string): number {
	return Math.round((Date.parse(to + 'T00:00:00.000Z') - Date.parse(from + 'T00:00:00.000Z')) / 86_400_000)
}

function isLastDayOfMonth(isoDate: string): boolean {
	const year = Number(isoDate.slice(0, 4))
	const month = Number(isoDate.slice(5, 7))
	const day = Number(isoDate.slice(8, 10))
	return day === new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function subtractMonthsIso(isoDate: string, months: number): string {
	const year = Number(isoDate.slice(0, 4))
	const month = Number(isoDate.slice(5, 7)) - 1
	const day = Number(isoDate.slice(8, 10))
	const targetMonthIndex = year * 12 + month - months
	const targetYear = Math.floor(targetMonthIndex / 12)
	const targetMonth = ((targetMonthIndex % 12) + 12) % 12
	const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate()
	return new Date(Date.UTC(targetYear, targetMonth, Math.min(day, maxDay))).toISOString().slice(0, 10)
}

/**
 * Computes the prior comparison period for `flux`.
 * Full calendar month ranges shift back by the same number of calendar months;
 * all other ranges shift back by the same number of inclusive days.
 */
export function priorPeriodOf(periodStart: string | null, periodEnd: string): { from: string; to: string } | null {
	if (!periodStart) return null
	const priorEnd = addDaysIso(periodStart, -1)
	if (periodStart.endsWith('-01') && isLastDayOfMonth(periodEnd)) {
		const startYear = Number(periodStart.slice(0, 4))
		const startMonth = Number(periodStart.slice(5, 7))
		const endYear = Number(periodEnd.slice(0, 4))
		const endMonth = Number(periodEnd.slice(5, 7))
		const months = (endYear - startYear) * 12 + (endMonth - startMonth) + 1
		const priorStart = new Date(Date.UTC(startYear, startMonth - 1 - months, 1)).toISOString().slice(0, 10)
		return { from: priorStart, to: priorEnd }
	}
	const days = daysBetween(periodStart, periodEnd) + 1
	return { from: addDaysIso(periodStart, -days), to: priorEnd }
}

const exactBigInt = (high: string, low: string) => BigInt(high) * 1_000_000n + BigInt(low)
const absBigInt = (value: bigint) => (value < 0n ? -value : value)

/**
 * Evaluates all active review checks across a run for `period`, running at
 * most one SQL query per active review kind plus one chart lookup.
 */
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
	const chartById = new Map(chart.map((account) => [account.id, account]))

	const largeTasks = tasks.filter((task): task is ReviewCheckTask & { check: LargeEntriesCheck } => task.check.kind === 'large_entries')
	const counterpartTasks = tasks.filter((task): task is ReviewCheckTask & { check: NewCounterpartCheck } => task.check.kind === 'new_counterpart')
	const unusualTasks = tasks.filter((task): task is ReviewCheckTask & { check: UnusualBalanceCheck } => task.check.kind === 'unusual_balance')
	const clearingTasks = tasks.filter((task): task is ReviewCheckTask & { check: ClearingAccountCheck } => task.check.kind === 'clearing_account')
	const fluxTasks = tasks.filter((task): task is ReviewCheckTask & { check: FluxCheck } => task.check.kind === 'flux')

	await Promise.all([
		runLargeEntries(db, chart, largeTasks, period, results),
		runNewCounterpart(db, chart, counterpartTasks, period, results),
		runUnusualBalance(db, chart, chartById, unusualTasks, period, results),
		runClearingAccount(db, clearingTasks, period, results),
		runFlux(db, chart, chartById, fluxTasks, period, results),
	])
	return results
}

async function runLargeEntries(
	db: D1Database,
	chart: ChartAccount[],
	tasks: (ReviewCheckTask & { check: LargeEntriesCheck })[],
	period: ScenarioPeriod,
	out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	const scopes = tasks.map((task) => resolveAccountScope(chart, task.check.scope, null))
	const unionAccounts = [...new Set(scopes.flatMap((set) => [...set]))]
	let minAmount = BigInt(tasks[0]!.check.amount)
	for (const task of tasks) {
		const amt = BigInt(task.check.amount)
		if (amt < minAmount) minAmount = amt
	}
	const maxLedger = 9_000_000_000_000_000n
	const rows = unionAccounts.length && minAmount <= maxLedger
		? (await db.prepare(`
			SELECT entry.id AS entryId, entry.sequence, entry.posting_date AS postingDate, entry.memo,
				entry.source_type AS sourceType,
				CASE WHEN ${manualEntrySql('entry')} THEN 1 ELSE 0 END AS isManual,
				line.account_id AS accountId, CAST(line.amount AS TEXT) AS amount
			FROM journal_entries AS entry
			CROSS JOIN journal_lines AS line ON line.entry_id = entry.id
			WHERE entry.posted = 1
				AND entry.posting_date <= ?1 AND (?2 IS NULL OR entry.posting_date >= ?2)
				AND entry.reverses_entry_id IS NULL
				AND NOT EXISTS (SELECT 1 FROM journal_entries AS rev WHERE rev.reverses_entry_id = entry.id AND rev.posted = 1)
				AND NOT EXISTS (SELECT 1 FROM journal_entry_reviews AS review WHERE review.entry_id = entry.id)
				AND ABS(line.amount) >= ?3
				AND line.account_id IN (SELECT value FROM json_each(?4))
			ORDER BY entry.posting_date, entry.sequence, line.line_number
		`).bind(period.periodEnd, period.periodStart, Number(minAmount), JSON.stringify(unionAccounts)).all<{
			entryId: string; sequence: number; postingDate: string; memo: string | null
			sourceType: string | null; isManual: number; accountId: string; amount: string
		}>()).results
		: []

	tasks.forEach((task, index) => {
		const scopeSet = scopes[index]!
		const threshold = BigInt(task.check.amount)
		const sources = task.check.sources
		const byEntry = new Map<string, { sequence: number; postingDate: string; memo: string | null; maxAbs: bigint; lines: { accountId: string; amount: string }[] }>()
		for (const row of rows) {
			if (!scopeSet.has(row.accountId)) continue
			const abs = absBigInt(BigInt(row.amount))
			if (abs < threshold) continue
			const sourceOk = !sources
				? row.isManual === 1
				: sources.includes('any')
					|| (row.isManual === 1 && sources.includes('manual'))
					|| (row.sourceType !== null && sources.includes(row.sourceType))
			if (!sourceOk) continue
			const existing = byEntry.get(row.entryId)
			if (!existing) {
				byEntry.set(row.entryId, {
					sequence: row.sequence, postingDate: row.postingDate, memo: row.memo, maxAbs: abs,
					lines: [{ accountId: row.accountId, amount: row.amount }],
				})
			} else {
				if (abs > existing.maxAbs) existing.maxAbs = abs
				existing.lines.push({ accountId: row.accountId, amount: row.amount })
			}
		}
		const ruleKey = `${task.scenarioId}/${task.checkKey}`
		const items: CheckItem[] = []
		for (const [entryId, info] of byEntry) {
			if (items.length >= MAX_CHECK_ITEMS) break
			const accounts = [...new Set(info.lines.map((line) => line.accountId))].join(', ')
			items.push({
				scenarioId: task.scenarioId,
				scenarioRevision: task.scenarioRevision,
				checkKey: task.checkKey,
				key: `${ruleKey}/entry:${entryId}`,
				entryId,
				sequence: info.sequence,
				amount: info.maxAbs.toString(),
				detail: `${info.postingDate} #${info.sequence} (${accounts})${info.memo ? ': ' + info.memo : ''}`,
				fingerprint: JSON.stringify([entryId, info.lines.map(({ accountId, amount }) => [accountId, amount])]),
			})
		}
		out.set(task.id, {
			actual: { count: byEntry.size, periodStart: period.periodStart, periodEnd: period.periodEnd },
			passed: byEntry.size === 0,
			items,
		})
	})
}

async function runNewCounterpart(
	db: D1Database,
	chart: ChartAccount[],
	tasks: (ReviewCheckTask & { check: NewCounterpartCheck })[],
	period: ScenarioPeriod,
	out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	if (!period.periodStart) {
		for (const task of tasks) {
			out.set(task.id, {
				actual: { count: 0, detail: 'First close: no lookback period before the first close.' },
				passed: true,
				items: [],
			})
		}
		return
	}
	const scopes = tasks.map((task) => resolveAccountScope(chart, task.check.scope, ['revenue', 'expense']))
	const unionAccounts = [...new Set(scopes.flatMap((set) => [...set]))]
	const maxLookback = Math.max(...tasks.map((task) => task.check.lookbackMonths ?? 12))
	const maxLookbackStart = subtractMonthsIso(period.periodStart, maxLookback)

	type PeriodPair = { contactId: string; accountId: string; periodEntries: number; periodAmount: string }
	type LookbackRow = { contactId: string; entryId: string; postingDate: string; accountId: string }

	let periodPairs: PeriodPair[] = []
	let lookbackRows: LookbackRow[] = []
	if (unionAccounts.length) {
		const row = await db.prepare(`
			WITH period_lines AS (
				SELECT entry.contact_id AS contactId, line.account_id AS accountId,
					COUNT(DISTINCT entry.id) AS periodEntries,
					CAST(SUM(line.amount) AS TEXT) AS periodAmount
				FROM journal_entries AS entry
				CROSS JOIN journal_lines AS line ON line.entry_id = entry.id
				WHERE entry.posted = 1
					AND entry.posting_date >= ?1 AND entry.posting_date <= ?2
					AND entry.contact_id IS NOT NULL
					AND entry.reverses_entry_id IS NULL
					AND NOT EXISTS (SELECT 1 FROM journal_entries AS rev WHERE rev.reverses_entry_id = entry.id AND rev.posted = 1)
					AND line.account_id IN (SELECT value FROM json_each(?4))
				GROUP BY entry.contact_id, line.account_id
			),
			active_contacts AS (SELECT DISTINCT contactId FROM period_lines),
			lookback AS (
				SELECT hist.contact_id AS contactId, hist.id AS entryId, hist.posting_date AS postingDate,
					line.account_id AS accountId
				FROM active_contacts AS ac
				CROSS JOIN journal_entries AS hist
					ON hist.posted = 1 AND hist.contact_id = ac.contactId
						AND hist.posting_date >= ?3 AND hist.posting_date < ?1
						AND +hist.reverses_entry_id IS NULL
				JOIN journal_lines AS line ON line.entry_id = hist.id
				WHERE NOT EXISTS (SELECT 1 FROM journal_entries AS rev WHERE rev.reverses_entry_id = hist.id AND rev.posted = 1)
			)
			SELECT
				(SELECT json_group_array(json_object('contactId', contactId, 'accountId', accountId, 'periodEntries', periodEntries, 'periodAmount', periodAmount)) FROM period_lines) AS periodPairs,
				(SELECT json_group_array(json_object('contactId', contactId, 'entryId', entryId, 'postingDate', postingDate, 'accountId', accountId)) FROM lookback) AS lookbackRows
		`).bind(period.periodStart, period.periodEnd, maxLookbackStart, JSON.stringify(unionAccounts))
			.first<{ periodPairs: string; lookbackRows: string }>()
		periodPairs = JSON.parse(row?.periodPairs ?? '[]') as PeriodPair[]
		lookbackRows = JSON.parse(row?.lookbackRows ?? '[]') as LookbackRow[]
	}

	tasks.forEach((task, index) => {
		const scopeSet = scopes[index]!
		const minRows = task.check.minRows ?? 3
		const lookbackMonths = task.check.lookbackMonths ?? 12
		const lookbackStart = subtractMonthsIso(period.periodStart!, lookbackMonths)

		const contactEntries = new Map<string, Set<string>>()
		const contactAccounts = new Map<string, Set<string>>()
		for (const row of lookbackRows) {
			if (row.postingDate < lookbackStart) continue
			let entries = contactEntries.get(row.contactId)
			if (!entries) { entries = new Set(); contactEntries.set(row.contactId, entries) }
			entries.add(row.entryId)
			let accounts = contactAccounts.get(row.contactId)
			if (!accounts) { accounts = new Set(); contactAccounts.set(row.contactId, accounts) }
			accounts.add(row.accountId)
		}

		const ruleKey = `${task.scenarioId}/${task.checkKey}`
		const items: CheckItem[] = []
		let totalFlagged = 0
		const sorted = periodPairs
			.filter((pair) => scopeSet.has(pair.accountId))
			.sort((a, b) => a.contactId < b.contactId ? -1 : a.contactId > b.contactId ? 1 : a.accountId < b.accountId ? -1 : Number(a.accountId > b.accountId))
		for (const pair of sorted) {
			const priorEntries = contactEntries.get(pair.contactId)?.size ?? 0
			if (priorEntries < minRows) continue
			if (contactAccounts.get(pair.contactId)?.has(pair.accountId)) continue
			totalFlagged++
			if (items.length < MAX_CHECK_ITEMS) {
				items.push({
					scenarioId: task.scenarioId,
					scenarioRevision: task.scenarioRevision,
					checkKey: task.checkKey,
					key: `${ruleKey}/contact:${pair.contactId}:account:${pair.accountId}`,
					contactId: pair.contactId,
					accountId: pair.accountId,
					amount: pair.periodAmount,
					detail: `New account for contact (${priorEntries} prior entries in last ${lookbackMonths} months, none in ${pair.accountId})`,
					fingerprint: JSON.stringify([pair.contactId, pair.accountId, pair.periodAmount, pair.periodEntries]),
				})
			}
		}
		out.set(task.id, {
			actual: { count: totalFlagged, periodStart: period.periodStart, periodEnd: period.periodEnd },
			passed: totalFlagged === 0,
			items,
		})
	})
}

async function runUnusualBalance(
	db: D1Database,
	chart: ChartAccount[],
	chartById: Map<string, ChartAccount>,
	tasks: (ReviewCheckTask & { check: UnusualBalanceCheck })[],
	period: ScenarioPeriod,
	out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	const scopes = tasks.map((task) => resolveAccountScope(chart, task.check.scope, ['asset', 'liability']))
	const unionAccounts = [...new Set(scopes.flatMap((set) => [...set]))]
	const balances = new Map<string, bigint>()
	if (unionAccounts.length) {
		const { results } = await db.prepare(`
			SELECT line.account_id AS accountId,
				CAST(COALESCE(SUM(line.amount / 1000000), 0) AS TEXT) AS high,
				CAST(COALESCE(SUM(line.amount % 1000000), 0) AS TEXT) AS low
			FROM json_each(?2) AS target
			CROSS JOIN journal_lines AS line ON line.account_id = target.value
			JOIN journal_entries AS entry ON entry.id = line.entry_id
			WHERE entry.posted = 1 AND entry.posting_date <= ?1
			GROUP BY line.account_id
		`).bind(period.periodEnd, JSON.stringify(unionAccounts)).all<{ accountId: string; high: string; low: string }>()
		for (const row of results) balances.set(row.accountId, exactBigInt(row.high, row.low))
	}

	tasks.forEach((task, index) => {
		const scopeSet = scopes[index]!
		const ruleKey = `${task.scenarioId}/${task.checkKey}`
		const items: CheckItem[] = []
		let totalFlagged = 0
		for (const accountId of [...scopeSet].sort()) {
			const account = chartById.get(accountId)
			if (!account) continue
			const balance = balances.get(accountId) ?? 0n
			if (balance === 0n) continue
			const unusual = (account.normalBalance === 'debit' && balance < 0n)
				|| (account.normalBalance === 'credit' && balance > 0n)
			if (!unusual) continue
			totalFlagged++
			if (items.length < MAX_CHECK_ITEMS) {
				items.push({
					scenarioId: task.scenarioId,
					scenarioRevision: task.scenarioRevision,
					checkKey: task.checkKey,
					key: `${ruleKey}/account:${accountId}`,
					accountId,
					amount: balance.toString(),
					detail: `Balance ${balance} has sign opposite to ${account.normalBalance} normal balance`,
					fingerprint: `unusual:${accountId}:${balance}`,
				})
			}
		}
		out.set(task.id, {
			actual: { count: totalFlagged, asOf: period.periodEnd },
			passed: totalFlagged === 0,
			items,
		})
	})
}

async function runClearingAccount(
	db: D1Database,
	tasks: (ReviewCheckTask & { check: ClearingAccountCheck })[],
	period: ScenarioPeriod,
	out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	const unionAccounts = [...new Set(tasks.flatMap((task) => task.check.accountIds))]
	type ClearingLine = { entryId: string; sequence: number; postingDate: string; amount: string; memo: string | null }
	type ClearingSummary = {
		accountId: string
		balance: string
		lastZeroDate: string | null
		openLineCount: number
		openLines: string
	}
	const byAccount = new Map<string, { balance: bigint; lastZeroDate: string | null; openLineCount: number; openLines: ClearingLine[] }>()
	if (unionAccounts.length) {
		const { results } = await db.prepare(`
			WITH ordered AS (
				SELECT line.account_id AS accountId, entry.id AS entryId, entry.sequence,
					entry.posting_date AS postingDate, line.line_number AS lineNumber,
					line.amount, entry.memo,
					SUM(line.amount) OVER (
						PARTITION BY line.account_id
						ORDER BY entry.posting_date, entry.sequence, line.line_number
					) AS runningBalance,
					ROW_NUMBER() OVER (
						PARTITION BY line.account_id
						ORDER BY entry.posting_date, entry.sequence, line.line_number
					) AS rn
				FROM json_each(?2) AS target
				CROSS JOIN journal_lines AS line ON line.account_id = target.value
				JOIN journal_entries AS entry ON entry.id = line.entry_id
				WHERE entry.posted = 1 AND entry.posting_date <= ?1
			),
			summary AS (
				SELECT accountId,
					MAX(rn) AS lastRn,
					COALESCE(MAX(CASE WHEN runningBalance = 0 THEN rn END), 0) AS lastZeroRn,
					MAX(CASE WHEN runningBalance = 0 THEN postingDate END) AS lastZeroDate
				FROM ordered
				GROUP BY accountId
			)
			SELECT s.accountId,
				CAST(o_end.runningBalance AS TEXT) AS balance,
				s.lastZeroDate,
				(SELECT COUNT(*) FROM ordered AS o WHERE o.accountId = s.accountId AND o.rn > s.lastZeroRn) AS openLineCount,
				(SELECT json_group_array(json(item)) FROM (
					SELECT json_object('entryId', o.entryId, 'sequence', o.sequence, 'postingDate', o.postingDate,
						'amount', CAST(o.amount AS TEXT), 'memo', o.memo) AS item
					FROM ordered AS o
					WHERE o.accountId = s.accountId AND o.rn > s.lastZeroRn
					ORDER BY o.rn LIMIT 50
				)) AS openLines
			FROM summary AS s
			JOIN ordered AS o_end ON o_end.accountId = s.accountId AND o_end.rn = s.lastRn
		`).bind(period.periodEnd, JSON.stringify(unionAccounts)).all<ClearingSummary>()
		for (const row of results) {
			byAccount.set(row.accountId, {
				balance: BigInt(row.balance),
				lastZeroDate: row.lastZeroDate,
				openLineCount: row.openLineCount,
				openLines: JSON.parse(row.openLines) as ClearingLine[],
			})
		}
	}

	for (const task of tasks) {
		const tolerance = BigInt(task.check.tolerance ?? '0')
		const maxAgeDays = task.check.maxAgeDays
		const ruleKey = `${task.scenarioId}/${task.checkKey}`
		const items: CheckItem[] = []
		let totalFlagged = 0
		for (const accountId of [...new Set(task.check.accountIds)].sort()) {
			const info = byAccount.get(accountId)
			const balance = info?.balance ?? 0n
			const overTolerance = absBigInt(balance) > tolerance
			let ageDays: number | null = null
			let agedOut = false
			if (maxAgeDays !== undefined && balance !== 0n && info && info.openLines.length > 0) {
				const firstOpenDate = info.openLines[0]!.postingDate
				const lastStoodAtZero = info.lastZeroDate && info.lastZeroDate === firstOpenDate
					? info.lastZeroDate
					: addDaysIso(firstOpenDate, -1)
				ageDays = daysBetween(lastStoodAtZero, period.periodEnd)
				agedOut = ageDays > maxAgeDays
			}
			if (!overTolerance && !agedOut) continue
			totalFlagged++
			if (items.length < MAX_CHECK_ITEMS) {
				const reasons: string[] = []
				if (overTolerance) reasons.push(`balance ${balance} exceeds tolerance ${tolerance}`)
				if (agedOut && ageDays !== null) reasons.push(`has not stood at zero for ${ageDays} days (limit ${maxAgeDays})`)
				items.push({
					scenarioId: task.scenarioId,
					scenarioRevision: task.scenarioRevision,
					checkKey: task.checkKey,
					key: `${ruleKey}/account:${accountId}`,
					accountId,
					amount: balance.toString(),
					detail: reasons.join('; '),
					lines: info?.openLines ?? [],
					fingerprint: JSON.stringify([accountId, balance.toString(), info?.lastZeroDate ?? null, info?.openLineCount ?? 0]),
				})
			}
		}
		out.set(task.id, {
			actual: { count: totalFlagged, asOf: period.periodEnd },
			passed: totalFlagged === 0,
			items,
		})
	}
}

async function runFlux(
	db: D1Database,
	chart: ChartAccount[],
	chartById: Map<string, ChartAccount>,
	tasks: (ReviewCheckTask & { check: FluxCheck })[],
	period: ScenarioPeriod,
	out: Map<string, ReviewCheckOutcome>,
) {
	if (!tasks.length) return
	const priorPeriod = priorPeriodOf(period.periodStart, period.periodEnd)
	if (!priorPeriod || !period.periodStart) {
		for (const task of tasks) {
			out.set(task.id, {
				actual: { count: 0, detail: 'First close: no prior period to compare.' },
				passed: true,
				items: [],
			})
		}
		return
	}
	const currentPeriod = { from: period.periodStart, to: period.periodEnd }
	const scopes = tasks.map((task) => resolveAccountScope(chart, task.check.scope, ['revenue', 'expense']))
	const unionAccounts = [...new Set(scopes.flatMap((set) => [...set]))]

	const currentRaw = new Map<string, bigint>()
	const priorRaw = new Map<string, bigint>()
	if (unionAccounts.length) {
		const { results } = await db.prepare(`
			SELECT line.account_id AS accountId,
				CASE WHEN entry.posting_date >= ?3 THEN 'current' ELSE 'prior' END AS bucket,
				CAST(COALESCE(SUM(line.amount / 1000000), 0) AS TEXT) AS high,
				CAST(COALESCE(SUM(line.amount % 1000000), 0) AS TEXT) AS low
			FROM journal_entries AS entry
			CROSS JOIN journal_lines AS line ON line.entry_id = entry.id
			WHERE entry.posted = 1
				AND entry.posting_date >= ?1 AND entry.posting_date <= ?4
				AND (entry.posting_date <= ?2 OR entry.posting_date >= ?3)
				AND line.account_id IN (SELECT value FROM json_each(?5))
			GROUP BY line.account_id, bucket
		`).bind(priorPeriod.from, priorPeriod.to, currentPeriod.from, currentPeriod.to, JSON.stringify(unionAccounts))
			.all<{ accountId: string; bucket: 'current' | 'prior'; high: string; low: string }>()
		for (const row of results) {
			const val = exactBigInt(row.high, row.low)
			if (row.bucket === 'current') currentRaw.set(row.accountId, val)
			else priorRaw.set(row.accountId, val)
		}
	}

	tasks.forEach((task, index) => {
		const scopeSet = scopes[index]!
		const minAmount = BigInt(task.check.amount)
		const pctBasisPoints = BigInt(Math.round(task.check.percent * 100))
		const ruleKey = `${task.scenarioId}/${task.checkKey}`
		const items: CheckItem[] = []
		let totalFlagged = 0
		for (const accountId of [...scopeSet].sort()) {
			const account = chartById.get(accountId)
			if (!account) continue
			const sign = account.normalBalance === 'credit' ? -1n : 1n
			const current = (currentRaw.get(accountId) ?? 0n) * sign
			const prior = (priorRaw.get(accountId) ?? 0n) * sign
			const change = current - prior
			const absChange = absBigInt(change)
			let flagged = false
			let percent: number | null = null
			let detail = ''
			if (prior === 0n) {
				if (absBigInt(current) >= minAmount) {
					flagged = true
					detail = 'new activity'
				}
			} else {
				const absPrior = absBigInt(prior)
				if (absChange >= minAmount && absChange * 10000n >= absPrior * pctBasisPoints) {
					flagged = true
					// Rounded to one decimal place.
					const scaled = Number((change * 1000n) / absPrior) / 10
					percent = scaled
					detail = `${scaled >= 0 ? '+' : ''}${scaled.toFixed(1)}%`
				}
			}
			if (!flagged) continue
			totalFlagged++
			if (items.length < MAX_CHECK_ITEMS) {
				items.push({
					scenarioId: task.scenarioId,
					scenarioRevision: task.scenarioRevision,
					checkKey: task.checkKey,
					key: `${ruleKey}/account:${accountId}`,
					accountId,
					current: current.toString(),
					prior: prior.toString(),
					change: change.toString(),
					percent,
					currentPeriod,
					priorPeriod,
					detail,
					fingerprint: `flux:${accountId}:${current}:${prior}`,
				})
			}
		}
		out.set(task.id, {
			actual: { count: totalFlagged, currentPeriod, priorPeriod },
			passed: totalFlagged === 0,
			items,
		})
	})
}
