import { matchStatementRow, payeeKey } from './statement-match'
import { subtractMonthsIso } from './review-checks'
import type { StatementCode, StatementRule } from './scenarios'

/**
 * Statement coding suggestion engine (Part 1).
 *
 * Suggestions come from one function with two deterministic sources:
 * 1. Active `statement_rule` checks with `code`, resolved by lowest priority.
 * 2. 12-month history of posted, non-reversed, two-line entries of the same
 *    statement account and payee key (following replaced rows and reclasses).
 *
 * Used by the bank CSV importer today, and designed to be shared with future
 * bank feed plugins and accounting rehearsals.
 */

export type CodingTier = 'match' | 'rule' | 'history_high' | 'history_medium' | 'needs_review'

export type SuggestedLine = {
	accountId: string
	amount: string
	coding?: Record<string, string>
}

export type SuggestionEvidence = {
	rows: number
	accounts: { accountId: string; rows: number }[]
	matches?: number
}

export type SuggestionConflict = {
	rule: string
	reason: string
}

export type RowSuggestion = {
	tier: CodingTier
	rule?: string
	scenarioId?: string
	ruleKey?: string
	scenarioRevision?: number
	autoPost?: boolean
	lines?: SuggestedLine[]
	contactId?: string
	coding?: Record<string, string>
	memo?: string
	conflicts?: SuggestionConflict[]
	evidence: SuggestionEvidence
}

export type AccountStatementRule = {
	scenarioId: string
	title: string
	revision: number
	checkKey: string
	check: StatementRule
	allowedAccountIds: string[]
}

export type PayeeHistory = Map<string, { rows: number; accounts: { accountId: string; rows: number }[] }>

/**
 * Loads 12 months of history before `beforeDate` for `accountId` in one SQL
 * query. Reads only live, non-duplicate, non-reversed rows whose entry has
 * two lines, and follows reclasses to the net counterpart account.
 */
export async function loadAccountHistory(db: D1Database, accountId: string, beforeDate: string): Promise<PayeeHistory> {
	const fromDate = subtractMonthsIso(beforeDate, 12)
	const { results } = await db.prepare(`
		WITH RECURSIVE live_rows AS (
			SELECT row.id, row.description, row.journal_entry_id, row.journal_line_id
			FROM bank_import_rows AS row
			WHERE row.account_id = ?1
				AND row.bank_date >= ?2 AND row.bank_date < ?3
				AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = row.source_key)
				AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates AS dup WHERE dup.source_key = row.source_key)
				AND NOT EXISTS (SELECT 1 FROM journal_entries AS rev WHERE rev.reverses_entry_id = row.journal_entry_id AND rev.posted = 1)
				AND (SELECT COUNT(*) FROM journal_lines WHERE entry_id = row.journal_entry_id) = 2
		),
		chain(row_id, entry_id, named) AS (
			SELECT id, journal_entry_id, NULL FROM live_rows
			UNION
			SELECT chain.row_id, reclass.id, NULL FROM chain CROSS JOIN journal_entries AS reclass
				ON reclass.source_type = 'reclass' AND reclass.source_id = chain.entry_id AND reclass.posted = 1
					AND +reclass.reverses_entry_id IS NULL
			UNION
			SELECT chain.row_id, reclass.id, chain.entry_id FROM chain CROSS JOIN journal_lines AS named
				ON named.source_type = 'reclass' AND named.source_id = chain.entry_id
			JOIN journal_entries AS reclass ON reclass.id = named.entry_id AND reclass.posted = 1
				AND +reclass.reverses_entry_id IS NULL
				AND NOT (reclass.source_type IS 'reclass' AND reclass.source_id IS chain.entry_id)
			UNION
			SELECT chain.row_id, reversal.id, chain.named FROM chain JOIN journal_entries AS reversal
				ON reversal.reverses_entry_id = chain.entry_id AND reversal.posted = 1
		),
		counted AS (
			SELECT DISTINCT chain.row_id, line.id, line.account_id, line.amount
			FROM chain JOIN journal_lines AS line ON line.entry_id = chain.entry_id
			WHERE NOT EXISTS (SELECT 1 FROM bank_import_rows AS linked WHERE linked.journal_line_id = line.id AND linked.account_id = ?1)
				AND CASE WHEN chain.named IS NULL
					THEN line.source_type IS NOT 'reclass'
						OR line.source_id IN (SELECT entry_id FROM chain AS member WHERE member.row_id = chain.row_id)
					ELSE line.source_type = 'reclass' AND line.source_id = chain.named END
		),
		net AS (
			SELECT row_id, account_id, SUM(amount) AS amount FROM counted
			GROUP BY row_id, account_id HAVING SUM(amount) != 0
		),
		single_counterpart AS (
			SELECT row_id, MIN(account_id) AS account_id
			FROM net GROUP BY row_id HAVING COUNT(*) = 1
		)
		SELECT live_rows.description, single_counterpart.account_id AS accountId
		FROM live_rows
		JOIN single_counterpart ON single_counterpart.row_id = live_rows.id
	`).bind(accountId, fromDate, beforeDate).all<{ description: string; accountId: string }>()

	const counts = new Map<string, Map<string, number>>()
	for (const row of results) {
		const key = payeeKey(row.description)
		if (!key) continue
		let acctMap = counts.get(key)
		if (!acctMap) { acctMap = new Map(); counts.set(key, acctMap) }
		acctMap.set(row.accountId, (acctMap.get(row.accountId) ?? 0) + 1)
	}

	const history: PayeeHistory = new Map()
	for (const [key, acctMap] of counts) {
		const accounts = [...acctMap.entries()]
			.map(([acctId, rows]) => ({ accountId: acctId, rows }))
			.sort((a, b) => b.rows - a.rows || (a.accountId < b.accountId ? -1 : Number(a.accountId > b.accountId)))
		const total = accounts.reduce((sum, item) => sum + item.rows, 0)
		history.set(key, { rows: total, accounts })
	}
	return history
}

const SPLIT_PERCENT_SCALE = 1_000_000
const SPLIT_WEIGHT_DENOM = 100_000_000n

/**
 * Computes exact integer counterpart lines for a coding rule given the statement
 * row's signed amount. Guarantees exact sum conservation (`sum === -rowAmount`)
 * and same-sign lines (never flipping the remainder line's sign on small amounts
 * or high-precision percentage splits).
 */
export function buildCodeLines(code: StatementCode, rowAmount: string): SuggestedLine[] {
	const counterpartTotal = -BigInt(rowAmount)
	if (code.offsetAccountId) {
		return [{
			accountId: code.offsetAccountId,
			amount: counterpartTotal.toString(),
			...(code.coding ? { coding: { ...code.coding } } : {}),
		}]
	}
	const split = code.split!
	const absTotal = counterpartTotal < 0n ? -counterpartTotal : counterpartTotal
	const sign = counterpartTotal < 0n ? -1n : 1n

	type PercentPart = Extract<(typeof split)[number], { percent: number }>
	type RemainderPart = Extract<(typeof split)[number], { remainder: true }>
	const percentParts: { part: PercentPart; index: number; weight: bigint }[] = []
	let remainderLine: RemainderPart | undefined

	for (const [index, part] of split.entries()) {
		if ('remainder' in part) {
			remainderLine = part
			continue
		}
		percentParts.push({
			part,
			index,
			weight: BigInt(Math.round(part.percent * SPLIT_PERCENT_SCALE)),
		})
	}

	// Ensure quantized weights never exceed 100% (SPLIT_WEIGHT_DENOM), preserving
	// sum(floor_i) <= absTotal even when many fractional percents sum near 100%.
	let totalWeight = percentParts.reduce((sum, item) => sum + item.weight, 0n)
	if (totalWeight > SPLIT_WEIGHT_DENOM) {
		const byWeightDesc = [...percentParts].sort((a, b) => (a.weight > b.weight ? -1 : a.weight < b.weight ? 1 : b.index - a.index))
		for (let i = 0; totalWeight > SPLIT_WEIGHT_DENOM && i < byWeightDesc.length; i++) {
			const excess = totalWeight - SPLIT_WEIGHT_DENOM
			const trim = byWeightDesc[i]!.weight > excess ? excess : byWeightDesc[i]!.weight
			byWeightDesc[i]!.weight -= trim
			totalWeight -= trim
		}
	}

	const allocations = percentParts.map((item) => {
		const numerator = absTotal * item.weight
		const floor = numerator / SPLIT_WEIGHT_DENOM
		const rem = numerator % SPLIT_WEIGHT_DENOM
		const roundedUp = rem * 2n >= SPLIT_WEIGHT_DENOM
		return {
			...item,
			absAmount: floor + (roundedUp ? 1n : 0n),
			rem,
			roundedUp,
		}
	})

	// If independent half-up rounding overshoots absTotal (e.g. small minor-unit
	// amounts), roll back the lines that rounded up by the smallest fraction first.
	let absAllocated = allocations.reduce((sum, item) => sum + item.absAmount, 0n)
	if (absAllocated > absTotal) {
		const roundedUpLines = allocations
			.filter((item) => item.roundedUp)
			.sort((a, b) => (a.rem < b.rem ? -1 : a.rem > b.rem ? 1 : b.index - a.index))
		for (const item of roundedUpLines) {
			if (absAllocated <= absTotal) break
			item.absAmount -= 1n
			absAllocated -= 1n
		}
	}

	const lines: SuggestedLine[] = []
	for (const { part, absAmount } of allocations) {
		if (absAmount !== 0n) {
			const mergedCoding = code.coding || part.coding ? { ...(code.coding ?? {}), ...(part.coding ?? {}) } : undefined
			lines.push({
				accountId: part.accountId,
				amount: (absAmount * sign).toString(),
				...(mergedCoding ? { coding: mergedCoding } : {}),
			})
		}
	}
	if (remainderLine) {
		const remAbs = absTotal - absAllocated
		if (remAbs !== 0n || lines.length === 0) {
			const mergedCoding = code.coding || remainderLine.coding
				? { ...(code.coding ?? {}), ...(remainderLine.coding ?? {}) }
				: undefined
			lines.push({
				accountId: remainderLine.accountId,
				amount: (remAbs * sign).toString(),
				...(mergedCoding ? { coding: mergedCoding } : {}),
			})
		}
	}
	return lines
}

function resolveMemo(template: string | undefined, description: string): string | undefined {
	if (!template) return undefined
	return template.replaceAll('{description}', description).slice(0, 300)
}

function proposalSignature(
	lines: SuggestedLine[],
	contactId: string | undefined,
	coding: Record<string, string> | undefined,
	memo: string | undefined,
) {
	return JSON.stringify({ lines, contactId: contactId ?? null, coding: coding ?? null, memo: memo ?? null })
}

/**
 * Computes the coding suggestion and tier for one statement row.
 */
export function suggestForRow(params: {
	statementAccountId: string
	row: { bankDate: string; description: string; amount: string; source?: string }
	matchCandidateCount: number
	rules: AccountStatementRule[]
	history: PayeeHistory
	controlAccountIds: string[]
}): RowSuggestion {
	const { statementAccountId, row, matchCandidateCount, rules, history, controlAccountIds } = params
	const key = payeeKey(row.description)
	const hist = key ? history.get(key) : undefined
	const evidence: SuggestionEvidence = {
		rows: hist?.rows ?? 0,
		accounts: hist?.accounts ?? [],
	}

	// Tier 1: match to an existing unmatched ledger line.
	if (matchCandidateCount > 0) {
		return { tier: 'match', evidence: { ...evidence, matches: matchCandidateCount } }
	}

	const covering = rules.filter(({ check }) => matchStatementRow(check.match, { ...row, source: row.source ?? 'csv' }))
	const codingRules = covering.filter(({ check }) => check.code !== undefined)

	// Tier 2: active coding rule (lowest priority wins; ties with differing code -> needs_review).
	if (codingRules.length > 0) {
		const priorityOf = (entry: AccountStatementRule) => entry.check.code!.priority ?? 100
		const minPriority = Math.min(...codingRules.map(priorityOf))
		const winners = codingRules.filter((entry) => priorityOf(entry) === minPriority)

		const built = winners.map((entry) => {
			const code = entry.check.code!
			const lines = buildCodeLines(code, row.amount)
			const memo = resolveMemo(code.memo, row.description)
			return { entry, code, lines, memo, sig: proposalSignature(lines, code.contactId, code.coding, memo) }
		})
		const distinctSigs = new Set(built.map(({ sig }) => sig))
		if (distinctSigs.size > 1) {
			return {
				tier: 'needs_review',
				conflicts: winners.map((entry) => ({
					rule: `${entry.scenarioId}/${entry.checkKey}`,
					reason: `Multiple coding rules match at priority ${minPriority} with different coding.`,
				})),
				evidence,
			}
		}

		const chosen = built[0]!
		const chosenAccounts = [...new Set(chosen.lines.map((line) => line.accountId))]
		// Check if any OTHER covering statement_rule forbids any suggested account.
		const forbidding = covering.filter((other) =>
			!(other.scenarioId === chosen.entry.scenarioId && other.checkKey === chosen.entry.checkKey)
			&& chosenAccounts.some((acct) => !other.allowedAccountIds.includes(acct)),
		)
		if (forbidding.length > 0) {
			return {
				tier: 'needs_review',
				conflicts: forbidding.map((other) => ({
					rule: `${other.scenarioId}/${other.checkKey}`,
					reason: `Rule ${other.scenarioId}/${other.checkKey} allows only ${other.allowedAccountIds.join(', ')}.`,
				})),
				evidence,
			}
		}

		return {
			tier: 'rule',
			rule: `${chosen.entry.scenarioId}/${chosen.entry.checkKey}`,
			scenarioId: chosen.entry.scenarioId,
			ruleKey: chosen.entry.checkKey,
			scenarioRevision: chosen.entry.revision,
			autoPost: chosen.code.autoPost ?? true,
			lines: chosen.lines,
			...(chosen.code.contactId ? { contactId: chosen.code.contactId } : {}),
			...(chosen.code.coding ? { coding: chosen.code.coding } : {}),
			...(chosen.memo ? { memo: chosen.memo } : {}),
			evidence,
		}
	}

	// Tiers 3 & 4: history_high / history_medium.
	if (hist && hist.rows > 0 && hist.accounts.length > 0) {
		const top = hist.accounts[0]!
		let historyTier: 'history_high' | 'history_medium' | null = null
		if (hist.rows >= 3 && hist.accounts.length === 1) {
			historyTier = 'history_high'
		} else if ((hist.rows >= 1 && hist.rows <= 2 && hist.accounts.length === 1)
			|| (hist.rows >= 3 && top.rows * 3 >= hist.rows * 2)) {
			historyTier = 'history_medium'
		}

		if (historyTier && top.accountId !== statementAccountId && !controlAccountIds.includes(top.accountId)) {
			const forbidding = covering.filter((other) => !other.allowedAccountIds.includes(top.accountId))
			if (forbidding.length > 0) {
				return {
					tier: 'needs_review',
					conflicts: forbidding.map((other) => ({
						rule: `${other.scenarioId}/${other.checkKey}`,
						reason: `History suggests ${top.accountId}, but rule ${other.scenarioId}/${other.checkKey} allows only ${other.allowedAccountIds.join(', ')}.`,
					})),
					evidence,
				}
			}
			return {
				tier: historyTier,
				lines: [{ accountId: top.accountId, amount: (-BigInt(row.amount)).toString() }],
				evidence,
			}
		}
	}

	// Tier 5: needs_review.
	return { tier: 'needs_review', evidence }
}
