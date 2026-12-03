import { z } from 'zod'
import { currentActor } from './actor'
import {
	balanceSheetSchema, basisSchema, controlAccounts, currentBooks, dayIn,
	getBalanceSheet, getClosedThrough, getJournalEntry, getJournalEntrySchema,
	getProfitAndLoss, profitAndLossSchema,
} from './core'
import {
	type CheckItem, evaluateReviewBatch, isReviewCheck, isReviewKind, MAX_CHECK_ITEMS,
	reviewCheckAccountIds, reviewCheckFields, type ReviewCheckOutcome, type ReviewCheckTask,
	type ReviewScenarioCheck, type ScenarioPeriod,
} from './review-checks'
import { identifier, isoDate as date, LedgerError, longText, matchDbError, nextDay, shortText, subtractMonths } from './shared'
import { exactSumSql, grantNameSql, liveUnreversedRowSql, parseExactSum } from './sql'
import { compileStatementMatchSql, type MatchableRow, matchStatementRow, statementMatchSchema } from './statement-match'

export { type CheckItem, MAX_CHECK_ITEMS, type ScenarioPeriod }

/**
 * Custom scenarios (the accounting rulebook of a set of Books). Each scenario
 * states a rule, records who confirmed it, and defines checks evaluated against
 * the Journal on demand, during bank imports, and at period close.
 * See migrations/0015_scenario_guardrails.sql and migrations/0025_automated_close.sql.
 */

const scenarioId = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const checkKey = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, 'Use lowercase letters, digits, and hyphens.')
const amount = z.string().regex(/^(0|-?[1-9][0-9]{0,39})$/, 'Use an exact integer string in minor units.')
const line = z.strictObject({ accountId: identifier, amount })
export const checkSeveritySchema = z.enum(['blocking', 'review', 'info'])
export type CheckSeverity = z.infer<typeof checkSeveritySchema>

const commonCheckFields = {
	key: checkKey.optional(),
	severity: checkSeveritySchema.optional(),
	active: z.boolean().optional(),
	label: shortText.optional(),
}
const requiredKeyCheckFields = { ...commonCheckFields, key: checkKey }
const codingMapSchema = z.record(z.string().trim().min(1).max(64), identifier)
const splitLineSchema = z.union([
	z.strictObject({ accountId: identifier, percent: z.number().gt(0).lt(100), coding: codingMapSchema.optional() }),
	z.strictObject({ accountId: identifier, remainder: z.literal(true), coding: codingMapSchema.optional() }),
])

export const statementCodeSchema = z.strictObject({
	offsetAccountId: identifier.optional(),
	split: z.array(splitLineSchema).min(2).max(10).optional(),
	contactId: identifier.optional(),
	coding: codingMapSchema.optional(),
	memo: shortText.optional(),
	priority: z.number().int().min(0).max(1000).optional(),
	autoPost: z.boolean().optional(),
}).superRefine((code, ctx) => {
	if ((code.offsetAccountId === undefined) === (code.split === undefined)) {
		ctx.addIssue({ code: 'custom', path: ['offsetAccountId'], message: 'Give either offsetAccountId or split in code.' })
	}
	if (code.split) {
		if (code.split.filter((item) => 'remainder' in item).length !== 1) {
			ctx.addIssue({ code: 'custom', path: ['split'], message: 'A split needs exactly one remainder line.' })
		}
		if (code.split.reduce((sum, item) => sum + ('percent' in item ? item.percent : 0), 0) >= 100) {
			ctx.addIssue({ code: 'custom', path: ['split'], message: 'Split percentages must sum to less than 100.' })
		}
	}
})
export type StatementCode = z.infer<typeof statementCodeSchema>

export const statementCodeAccounts = (code: StatementCode): string[] =>
	code.offsetAccountId ? [code.offsetAccountId] : [...new Set((code.split ?? []).map((item) => item.accountId))]

const statementRuleSchema = z.strictObject({
	kind: z.literal('statement_rule'),
	...commonCheckFields,
	accountId: identifier.optional(),
	accountIds: z.array(identifier).min(1).max(50).optional(),
	match: statementMatchSchema,
	allowedAccountIds: z.array(identifier).min(1).max(50).optional(),
	code: statementCodeSchema.optional(),
	minRows: z.number().int().min(0).max(1_000_000).optional(),
}).superRefine((check, ctx) => {
	if ((check.accountId === undefined) === (check.accountIds === undefined)) {
		ctx.addIssue({ code: 'custom', path: ['accountId'], message: 'Give either accountId or accountIds for a statement_rule.' })
	}
	if (check.code) {
		if (!check.key) ctx.addIssue({ code: 'custom', path: ['key'], message: 'A statement_rule with code requires a key.' })
		const stmtAccounts = new Set(check.accountIds ?? (check.accountId ? [check.accountId] : []))
		for (const acct of statementCodeAccounts(check.code)) {
			if (stmtAccounts.has(acct)) {
				ctx.addIssue({ code: 'custom', path: ['code'], message: `Coding rule counterpart ${acct} cannot be the statement account itself.` })
			}
			if (check.allowedAccountIds && !check.allowedAccountIds.includes(acct)) {
				ctx.addIssue({ code: 'custom', path: ['allowedAccountIds'], message: `Account ${acct} in code must be in allowedAccountIds.` })
			}
		}
	} else if (!check.allowedAccountIds?.length) {
		ctx.addIssue({ code: 'custom', path: ['allowedAccountIds'], message: 'Give allowedAccountIds or code for a statement_rule.' })
	}
})

const scenarioCheck = z.discriminatedUnion('kind', [
	profitAndLossSchema.extend({
		kind: z.literal('profit_and_loss'), ...commonCheckFields,
		metric: z.enum(['revenue', 'expenses', 'netProfit']), expected: amount, basis: basisSchema.optional(),
	}).strict().refine(({ from, to }) => from <= to, 'Use an end date on or after the start date.'),
	balanceSheetSchema.extend({
		kind: z.literal('balance_sheet'), ...commonCheckFields,
		metric: z.enum(['assets', 'liabilities', 'equity', 'retainedEarnings', 'currentYearEarnings']), expected: amount, basis: basisSchema.optional(),
	}).strict(),
	getJournalEntrySchema.extend({
		kind: z.literal('journal_entry'), ...commonCheckFields,
		expected: z.strictObject({ postingDate: date, lines: z.array(line).min(2).max(200) }),
	}).strict(),
	z.strictObject({ kind: z.literal('account_activity'), ...commonCheckFields, accountId: identifier, from: date, to: date, expected: amount })
		.refine(({ from, to }) => from <= to, 'Use an end date on or after the start date.'),
	z.strictObject({ kind: z.literal('account_balance'), ...commonCheckFields, accountId: identifier, asOf: date, expected: amount }),
	statementRuleSchema,
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.large_entries }),
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.new_counterpart }),
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.unusual_balance }),
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.clearing_account }),
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.flux }),
])
export type ScenarioCheck = z.infer<typeof scenarioCheck>
export type StatementRule = Extract<ScenarioCheck, { kind: 'statement_rule' }>

export const statementRuleAccounts = (check: StatementRule): string[] =>
	check.accountIds ?? (check.accountId ? [check.accountId] : [])
export const statementRuleAllowedAccounts = (check: StatementRule): string[] =>
	check.allowedAccountIds ?? (check.code ? statementCodeAccounts(check.code) : [])
export const checkSeverity = (check: { severity?: CheckSeverity }): CheckSeverity => check.severity ?? 'blocking'
export const checkIsActive = (check: { active?: boolean }): boolean => check.active !== false
export const effectiveCheckKey = (check: { key?: string }, index: number): string => check.key ?? '#' + index

const checksSchema = z.array(scenarioCheck).min(1).max(50)
const tagsSchema = z.array(z.string().trim().min(1).max(40)).max(10)

export const upsertAccountingScenarioSchema = z.strictObject({
	id: scenarioId,
	title: identifier,
	rule: longText.optional(),
	rationale: longText.optional(),
	confirmedBy: shortText.optional(),
	confirmedOn: date.optional(),
	tags: tagsSchema.optional(),
	checks: checksSchema,
	expectedRevision: z.number().int().min(0).safe().default(0),
	dryRun: z.boolean().optional(),
}).superRefine((input, ctx) => {
	if ((input.confirmedBy === undefined) !== (input.confirmedOn === undefined)) {
		ctx.addIssue({ code: 'custom', path: ['confirmedBy'], message: 'Give confirmedBy with confirmedOn.' })
	}
	const seen = new Set<string>()
	for (const [index, check] of input.checks.entries()) {
		if (!check.key) continue
		if (seen.has(check.key)) {
			ctx.addIssue({ code: 'custom', path: ['checks', index, 'key'], message: `Duplicate check key "${check.key}". Each key must be unique in its scenario.` })
		}
		seen.add(check.key)
	}
})
export const runAccountingScenarioSchema = z.strictObject({ id: scenarioId, periodEnd: date.optional() })
export const runAccountingScenariosSchema = z.strictObject({ id: scenarioId.optional(), periodEnd: date.optional() })
export const listAccountingScenariosSchema = z.strictObject({
	after: scenarioId.optional(),
	limit: z.number().int().min(1).max(50).default(20),
	accountId: identifier.optional(),
	codingOnly: z.boolean().optional(),
})

type StoredScenario = {
	id: string; title: string; rule: string | null; rationale: string | null
	confirmedBy: string | null; confirmedOn: string | null; tags: string; checks: string
	revision: number; updatedAt: string; updatedBy: string
}

const fields = `id, title, rule, rationale, confirmed_by AS confirmedBy, confirmed_on AS confirmedOn, tags, checks,
	revision, updated_at AS updatedAt, updated_by AS updatedBy`
const maySave = `EXISTS (SELECT 1 FROM access_grants WHERE id = ?10 AND revoked_at IS NULL AND role IN ('accountant', 'owner'))`

function definition({ checks: data, tags: labels, rule, rationale, confirmedBy, confirmedOn, ...row }: StoredScenario) {
	return {
		...row,
		...(rule === null ? {} : { rule }),
		...(rationale === null ? {} : { rationale }),
		...(confirmedBy === null ? {} : { confirmedBy }),
		...(confirmedOn === null ? {} : { confirmedOn }),
		tags: tagsSchema.parse(JSON.parse(labels)),
		checks: checksSchema.parse(JSON.parse(data)),
	}
}
export type Scenario = ReturnType<typeof definition>

const getScenario = (db: D1Database, id: string) =>
	db.prepare(`SELECT ${fields} FROM accounting_scenarios WHERE id = ?`).bind(id).first<StoredScenario>()

export async function readScenario(db: D1Database, id: string) {
	const stored = await getScenario(db, id)
	return stored ? definition(stored) : null
}

/** Verifies every referenced account ID exists in the chart of accounts. */
async function checkAccounts(db: D1Database, assertions: ScenarioCheck[]) {
	const ids = [...new Set(assertions.flatMap((check) => {
		if (check.kind === 'account_activity' || check.kind === 'account_balance') return [check.accountId]
		if (check.kind === 'statement_rule') {
			return [...statementRuleAccounts(check), ...statementRuleAllowedAccounts(check), ...(check.code ? statementCodeAccounts(check.code) : [])]
		}
		return isReviewCheck(check) ? reviewCheckAccountIds(check) : []
	}))]
	if (!ids.length) return
	const { results } = await db.prepare('SELECT id FROM accounts WHERE id IN (SELECT value FROM json_each(?))')
		.bind(JSON.stringify(ids)).all<{ id: string }>()
	const known = new Set(results.map((r) => r.id))
	const missing = ids.filter((id) => !known.has(id))
	if (missing.length) throw new LedgerError(`The chart of accounts has no account ${missing.join(', ')}. Use the account IDs of get_books_config.`)
}

/** Validates coding rules against control accounts, contacts, and configured coding dimensions. */
async function validateScenarioCode(db: D1Database, assertions: ScenarioCheck[]) {
	const codingRules = assertions.filter((c): c is StatementRule & { code: StatementCode } => c.kind === 'statement_rule' && c.code !== undefined)
	if (!codingRules.length) return

	const controls = new Set(controlAccounts(await currentBooks(db)))
	for (const check of codingRules) {
		const bad = statementCodeAccounts(check.code).filter((id) => controls.has(id))
		if (bad.length) {
			throw new LedgerError(`Coding rule ${check.key ?? ''} cannot use control account ${bad.join(', ')} as a counterpart. Settle Invoices and Bills by matching or selecting them.`)
		}
	}

	const contactIds = [...new Set(codingRules.flatMap((c) => c.code.contactId ? [c.code.contactId] : []))]
	if (contactIds.length) {
		const { results } = await db.prepare('SELECT id FROM contacts WHERE id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(contactIds)).all<{ id: string }>()
		const known = new Set(results.map((r) => r.id))
		const missing = contactIds.filter((id) => !known.has(id))
		if (missing.length) throw new LedgerError(`Coding rule references unknown Contact ${missing.join(', ')}.`, 404)
	}

	const pairs = codingRules.flatMap((c) => [
		...Object.entries(c.code.coding ?? {}),
		...(c.code.split ?? []).flatMap((p) => Object.entries(p.coding ?? {})),
	]).map(([dimensionId, value]) => ({ dimensionId, value }))
	if (pairs.length) {
		const { results } = await db.prepare('SELECT dimension_id AS dimensionId, value FROM dimension_values WHERE dimension_id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify([...new Set(pairs.map((p) => p.dimensionId))])).all<{ dimensionId: string; value: string }>()
		const knownPairs = new Set(results.map((r) => JSON.stringify([r.dimensionId, r.value])))
		const invalid = pairs.filter((p) => !knownPairs.has(JSON.stringify([p.dimensionId, p.value])))
		if (invalid.length) {
			throw new LedgerError(`Coding rule uses unknown dimension or value: ${invalid.map((p) => `${p.dimensionId}=${p.value}`).join(', ')}. Configure dimensions with configure_books first.`)
		}
	}
}

export async function upsertAccountingScenario(db: D1Database, input: z.infer<typeof upsertAccountingScenarioSchema>) {
	const { id, title, expectedRevision, dryRun } = input
	await checkAccounts(db, input.checks)
	await validateScenarioCode(db, input.checks)
	if (dryRun) return dryRunScenario(db, input)

	const data = JSON.stringify(input.checks)
	const words = [input.rule ?? null, input.rationale ?? null, input.confirmedBy ?? null, input.confirmedOn ?? null, JSON.stringify(input.tags ?? [])]
	const actor = currentActor().id, now = new Date().toISOString()
	const change = expectedRevision === 0
		? db.prepare(`
			INSERT INTO accounting_scenarios (id, title, checks, rule, rationale, confirmed_by, confirmed_on, tags, revision, updated_at, updated_by)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?10
			WHERE ${maySave} AND NOT EXISTS (SELECT 1 FROM accounting_scenarios WHERE id = ?1)
			RETURNING ${fields}
		`).bind(id, title, data, ...words, now, actor)
		: db.prepare(`
			UPDATE accounting_scenarios SET title = ?2, checks = ?3, rule = ?4, rationale = ?5, confirmed_by = ?6, confirmed_on = ?7,
				tags = ?8, revision = revision + 1, updated_at = ?9, updated_by = ?10
			WHERE id = ?1 AND revision = ?11 AND ${maySave}
				AND json_array(title, checks, rule, rationale, confirmed_by, confirmed_on, tags) != json_array(?2, ?3, ?4, ?5, ?6, ?7, ?8)
			RETURNING ${fields}
		`).bind(id, title, data, ...words, now, actor, expectedRevision)

	let saved: StoredScenario | null
	try {
		saved = await change.first<StoredScenario>()
	} catch (error) {
		if (error instanceof Error && error.message.includes('scenario_account_missing')) await checkAccounts(db, input.checks)
		throw error
	}
	if (saved) return definition(saved)

	const existing = await getScenario(db, id)
	if (existing && JSON.stringify([existing.title, existing.checks, existing.rule, existing.rationale, existing.confirmedBy, existing.confirmedOn, existing.tags])
		=== JSON.stringify([title, data, ...words])) return definition(existing)
	throw new LedgerError('The scenario or its access changed. Read its current revision before saving.', 409)
}

async function loadStatementRuleScenarios(db: D1Database, excludeId?: string) {
	const sql = excludeId
		? 'SELECT id, title, revision, checks FROM accounting_scenarios WHERE id != ?1 AND instr(checks, \'"statement_rule"\') > 0 ORDER BY id'
		: 'SELECT id, title, revision, checks FROM accounting_scenarios WHERE instr(checks, \'"statement_rule"\') > 0 ORDER BY id'
	const stmt = excludeId ? db.prepare(sql).bind(excludeId) : db.prepare(sql)
	return (await stmt.all<Pick<StoredScenario, 'id' | 'title' | 'revision' | 'checks'>>()).results
}

export async function listAccountingScenarios(
	db: D1Database, { after, limit, accountId: filterAccountId, codingOnly }: z.infer<typeof listAccountingScenariosSchema>,
) {
	if (filterAccountId || codingOnly) {
		const rows = await loadStatementRuleScenarios(db)
		const codingRules = rows.flatMap(({ id, title, revision, checks: data }) =>
			checksSchema.parse(JSON.parse(data)).flatMap((check, index) => {
				if (check.kind !== 'statement_rule' || !checkIsActive(check) || !check.code) return []
				const accts = statementRuleAccounts(check)
				if (filterAccountId && !accts.includes(filterAccountId)) return []
				const key = effectiveCheckKey(check, index)
				return [{
					rule: `${id}/${key}`, scenarioId: id, title, revision, key, severity: checkSeverity(check),
					...(check.label ? { label: check.label } : {}),
					accountIds: accts, match: check.match, allowedAccountIds: statementRuleAllowedAccounts(check),
					code: check.code, priority: check.code.priority ?? 100,
				}]
			}),
		).sort((a, b) => a.priority - b.priority
			|| (a.scenarioId < b.scenarioId ? -1 : a.scenarioId > b.scenarioId ? 1 : a.key < b.key ? -1 : Number(a.key > b.key)))
		return { codingRules }
	}
	const { results } = await db.prepare(`
		SELECT id, title, tags, revision, updated_at AS updatedAt
		FROM accounting_scenarios WHERE id > ? ORDER BY id LIMIT ?
	`).bind(after ?? '', limit + 1).all<Pick<StoredScenario, 'id' | 'title' | 'tags' | 'revision' | 'updatedAt'>>()
	const scenarios = results.slice(0, limit).map((row) => ({ ...row, tags: tagsSchema.parse(JSON.parse(row.tags)) }))
	return { scenarios, nextAfter: results.length > limit ? scenarios.at(-1)?.id : null }
}

async function accountNet(db: D1Database, account: string, from: string | null, to: string) {
	const row = await db.prepare(`
		SELECT ${exactSumSql('line.amount')}
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE line.account_id = ?1 AND entry.posted = 1 AND (?2 IS NULL OR entry.posting_date >= ?2) AND entry.posting_date <= ?3
	`).bind(account, from, to).first<{ high: string | null; low: string | null }>()
	return parseExactSum(row?.high, row?.low).toString()
}

export type RuleViolation = {
	bankDate: string; description: string; amount: string; entryId: string; sequence: number
	counterparts: { accountId: string; amount: string }[]
}
type RawRuleViolation = RuleViolation & { sourceKey: string }
const violationLimit = 50

const monthEnd = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)

/** Resolves the evaluation period (explicit `periodEnd`, else latest completed month end after close). */
export async function resolveScenarioPeriod(db: D1Database, periodEnd?: string): Promise<ScenarioPeriod> {
	const [closedThrough, books] = await Promise.all([getClosedThrough(db), currentBooks(db)])
	const periodStart = closedThrough ? nextDay(closedThrough) : null
	if (periodEnd) return { periodStart, periodEnd }
	const today = dayIn(books?.timeZone ?? 'UTC')
	const lastCompleted = monthEnd(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1)
	if (!closedThrough || lastCompleted > closedThrough) return { periodStart, periodEnd: lastCompleted }
	const open = nextDay(closedThrough)
	return { periodStart, periodEnd: monthEnd(Number(open.slice(0, 4)), Number(open.slice(5, 7))) }
}

export const ruleCovers = ({ match }: StatementRule, row: MatchableRow) => matchStatementRow(match, row)

/** Evaluates a statement_rule across live, non-reversed statement rows, following reclass chains. */
async function readStatementRule(db: D1Database, check: StatementRule, window?: { from: string; to: string }) {
	const accountsJson = JSON.stringify(statementRuleAccounts(check))
	const allowedJson = JSON.stringify(statementRuleAllowedAccounts(check))
	const compiled = compileStatementMatchSql(check.match, 'row', 3)
	const windowClause = window ? ` AND row.bank_date >= '${window.from}' AND row.bank_date <= '${window.to}'` : ''

	let matchedFilterSql: string
	let bindParams: unknown[]
	if (compiled.needsPayeeRefinement) {
		const prefilter = compileStatementMatchSql(check.match, 'row', 2)
		const { results: candidates } = await db.prepare(`
			SELECT row.id, row.bank_date AS bankDate, row.description, row.amount
			FROM bank_import_rows AS row
			WHERE row.account_id IN (SELECT value FROM json_each(?1)) AND (${prefilter.sql})${windowClause}
				AND ${liveUnreversedRowSql('row')}
		`).bind(accountsJson, ...prefilter.params).all<{ id: number; bankDate: string; description: string; amount: string }>()
		const matchedIds = candidates.filter((c) => matchStatementRow(check.match, { ...c, source: 'csv' })).map((c) => c.id)
		if (!matchedIds.length) {
			return { rows: 0, violations: 0, rawViolations: [] as RawRuleViolation[], violatingRows: [] as RuleViolation[], destinations: [] as { accountId: string; rows: number }[] }
		}
		matchedFilterSql = 'row.id IN (SELECT value FROM json_each(?3))'
		bindParams = [accountsJson, allowedJson, JSON.stringify(matchedIds)]
	} else {
		matchedFilterSql = `row.account_id IN (SELECT value FROM json_each(?1)) AND (${compiled.sql})${windowClause} AND ${liveUnreversedRowSql('row')}`
		bindParams = [accountsJson, allowedJson, ...compiled.params]
	}

	const row = await db.prepare(`
		WITH RECURSIVE matched AS (
			SELECT row.id, row.source_key, row.account_id, row.bank_date, row.description, row.amount, row.journal_entry_id, row.journal_line_id
			FROM bank_import_rows AS row WHERE ${matchedFilterSql}
		),
		origin(row_id, entry_id) AS (
			SELECT matched.id, COALESCE((
				SELECT corrected.id FROM journal_lines AS line JOIN journal_entries AS corrected
					ON corrected.id = line.source_id AND corrected.posted = 1
				WHERE line.id = matched.journal_line_id AND line.source_type = 'reclass'
			), matched.journal_entry_id) FROM matched
			UNION
			SELECT origin.row_id, corrected.id FROM origin
			JOIN journal_entries AS entry ON entry.id = origin.entry_id AND entry.source_type = 'reclass'
			JOIN journal_entries AS corrected ON corrected.id = entry.source_id AND corrected.posted = 1
		),
		chain(row_id, entry_id, named) AS (
			SELECT row_id, entry_id, NULL FROM origin AS start WHERE NOT EXISTS (
				SELECT 1 FROM journal_entries AS entry JOIN journal_entries AS corrected
					ON corrected.id = entry.source_id AND corrected.posted = 1
				WHERE entry.id = start.entry_id AND entry.source_type = 'reclass'
			)
			UNION
			SELECT id, journal_entry_id, NULL FROM matched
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
			FROM chain JOIN matched AS src ON src.id = chain.row_id
			JOIN journal_lines AS line ON line.entry_id = chain.entry_id
			WHERE NOT EXISTS (SELECT 1 FROM bank_import_rows AS linked WHERE linked.journal_line_id = line.id AND linked.account_id = src.account_id)
				AND CASE WHEN chain.named IS NULL
					THEN line.source_type IS NOT 'reclass'
						OR line.source_id IN (SELECT entry_id FROM chain AS member WHERE member.row_id = chain.row_id)
					ELSE line.source_type = 'reclass' AND line.source_id = chain.named END
		),
		net AS (
			SELECT row_id, account_id, SUM(amount) AS amount FROM counted
			GROUP BY row_id, account_id HAVING SUM(amount) != 0
		),
		broken AS (SELECT DISTINCT row_id FROM net WHERE account_id NOT IN (SELECT value FROM json_each(?2)))
		SELECT (SELECT COUNT(*) FROM matched) AS rows, (SELECT COUNT(*) FROM broken) AS violations,
			(SELECT json_group_array(json(item)) FROM (
				SELECT json_object('sourceKey', matched.source_key, 'bankDate', matched.bank_date,
					'description', matched.description, 'amount', matched.amount, 'entryId', matched.journal_entry_id,
					'sequence', (SELECT sequence FROM journal_entries WHERE id = matched.journal_entry_id),
					'counterparts', (SELECT json_group_array(json_object('accountId', account_id, 'amount', CAST(amount AS TEXT)))
						FROM (SELECT account_id, amount FROM net WHERE net.row_id = matched.id ORDER BY account_id))) AS item
				FROM matched WHERE matched.id IN (SELECT row_id FROM broken) ORDER BY matched.bank_date, matched.id LIMIT ${MAX_CHECK_ITEMS}
			)) AS violatingRows,
			(SELECT json_group_array(json_object('accountId', account_id, 'rows', cnt)) FROM (
				SELECT account_id, COUNT(DISTINCT row_id) AS cnt FROM net GROUP BY account_id ORDER BY cnt DESC, account_id
			)) AS destinations
	`).bind(...bindParams).first<{ rows: number; violations: number; violatingRows: string; destinations: string }>()
	if (!row) throw new Error('The statement rule query returned no data.')
	const raw = JSON.parse(row.violatingRows) as RawRuleViolation[]
	return {
		rows: row.rows, violations: row.violations, rawViolations: raw,
		violatingRows: raw.slice(0, violationLimit).map(({ sourceKey: _key, ...rest }) => rest),
		destinations: JSON.parse(row.destinations) as { accountId: string; rows: number }[],
	}
}

async function readCheck(
	db: D1Database, scenario: Scenario, check: ScenarioCheck, index: number, reviewResults: Map<string, ReviewCheckOutcome>,
) {
	const checkKeyName = effectiveCheckKey(check, index)
	const severity = checkSeverity(check)
	const ruleKey = `${scenario.id}/${checkKeyName}`
	const base = { scenarioId: scenario.id, scenarioRevision: scenario.revision, checkKey: checkKeyName }
	if (!checkIsActive(check)) {
		return { checkKey: checkKeyName, severity, active: false, actual: null as unknown, passed: true, items: [] as CheckItem[] }
	}
	if (isReviewKind(check.kind)) {
		const outcome = reviewResults.get(`${scenario.id}:${index}`)
		if (!outcome) throw new Error(`Missing batched review check outcome for ${ruleKey}.`)
		return { checkKey: checkKeyName, severity, active: true, ...outcome }
	}
	const compare = (expected: unknown, actual: unknown, item: () => CheckItem) => {
		const passed = JSON.stringify(expected) === JSON.stringify(actual)
		return { checkKey: checkKeyName, severity, active: true, actual, passed, items: passed ? [] : [item()] }
	}
	switch (check.kind) {
		case 'profit_and_loss':
		case 'balance_sheet': {
			const actual = check.kind === 'profit_and_loss'
				? (await getProfitAndLoss(db, check))[check.metric]
				: (await getBalanceSheet(db, check))[check.metric]
			const tag = check.kind === 'profit_and_loss' ? 'pnl' : 'bs'
			return compare(check.expected, actual, () => ({
				...base, key: `${ruleKey}/metric:${check.metric}`, amount: actual,
				detail: `Expected ${check.expected}, actual ${actual}`, fingerprint: `${tag}:${check.metric}:${actual}`,
			}))
		}
		case 'journal_entry': {
			let actual: { postingDate: string; lines: { accountId: string; amount: string }[] } | null
			try {
				const entry = await getJournalEntry(db, check.entryId)
				actual = { postingDate: entry.postingDate, lines: entry.lines.map(({ accountId, amount }) => ({ accountId, amount })) }
			} catch (error) {
				if (error instanceof LedgerError && error.status === 404) actual = null
				else throw error
			}
			return compare(check.expected, actual, () => ({
				...base, key: `${ruleKey}/entry:${check.entryId}`, entryId: check.entryId,
				detail: actual ? 'Entry lines or date differ from expectation' : 'Entry not found', fingerprint: JSON.stringify(actual),
			}))
		}
		case 'account_activity':
		case 'account_balance': {
			const actual = check.kind === 'account_activity'
				? await accountNet(db, check.accountId, check.from, check.to)
				: await accountNet(db, check.accountId, null, check.asOf)
			const tag = check.kind === 'account_activity' ? 'activity' : 'balance'
			return compare(check.expected, actual, () => ({
				...base, key: `${ruleKey}/account:${check.accountId}`, accountId: check.accountId, amount: actual,
				detail: `Expected ${check.expected}, actual ${actual}`, fingerprint: `${tag}:${check.accountId}:${actual}`,
			}))
		}
		case 'statement_rule': {
			const { rows, violations, violatingRows, rawViolations } = await readStatementRule(db, check)
			const passed = violations === 0 && rows >= (check.minRows ?? 0)
			const items: CheckItem[] = []
			if (!passed) {
				for (const v of rawViolations) {
					items.push({
						...base, key: `${ruleKey}/row:${v.sourceKey}`, sourceKey: v.sourceKey, entryId: v.entryId, sequence: v.sequence,
						bankDate: v.bankDate, description: v.description, amount: v.amount, counterparts: v.counterparts,
						fingerprint: JSON.stringify([v.amount, v.counterparts]),
					})
				}
				if (rows < (check.minRows ?? 0) && items.length < MAX_CHECK_ITEMS) {
					items.push({ ...base, key: `${ruleKey}/min-rows`, detail: `${rows} rows matched; expected at least ${check.minRows}`, fingerprint: `min-rows:${rows}` })
				}
			}
			return { checkKey: checkKeyName, severity, active: true, actual: { rows, violations, violatingRows }, passed, items }
		}
	}
}

async function evaluateMany(db: D1Database, scenarios: Scenario[], period?: ScenarioPeriod) {
	const reviewTasks: ReviewCheckTask[] = scenarios.flatMap((s) =>
		s.checks.flatMap((check, index) => checkIsActive(check) && isReviewKind(check.kind)
			? [{ id: `${s.id}:${index}`, scenarioId: s.id, scenarioRevision: s.revision, checkKey: effectiveCheckKey(check, index), check: check as ReviewScenarioCheck }]
			: []))
	const reviewResults = reviewTasks.length
		? await evaluateReviewBatch(db, reviewTasks, period ?? await resolveScenarioPeriod(db))
		: new Map<string, ReviewCheckOutcome>()
	const runs: ScenarioRun[] = []
	for (const scenario of scenarios) {
		const results = await Promise.all(scenario.checks.map(async (check, index) => ({ check, ...await readCheck(db, scenario, check, index, reviewResults) })))
		runs.push({ scenario, passed: results.every((r) => r.passed), results })
	}
	return runs
}

type ScenarioCheckResult = { check: ScenarioCheck } & Awaited<ReturnType<typeof readCheck>>
export type ScenarioRun = { scenario: Scenario; passed: boolean; results: ScenarioCheckResult[] }

async function dryRunScenario(db: D1Database, input: z.infer<typeof upsertAccountingScenarioSchema>) {
	const existingRow = await getScenario(db, input.id)
	const existing = existingRow ? definition(existingRow) : null
	const currentRevision = existing?.revision ?? 0
	if (input.expectedRevision !== currentRevision) {
		throw new LedgerError('The scenario or its access changed. Read its current revision before saving.', 409)
	}
	const nextRevision = currentRevision + 1
	const existingByKey = new Map(existing?.checks.map((c, i) => [effectiveCheckKey(c, i), JSON.stringify(c)]) ?? [])
	const changedChecks = input.checks.flatMap((check, index) => {
		const key = effectiveCheckKey(check, index)
		return existingByKey.get(key) === JSON.stringify(check) || !checkIsActive(check) ? [] : [{ check, index, key }]
	})

	const books = await currentBooks(db)
	const today = dayIn(books?.timeZone ?? 'UTC')
	const statementWindow = { from: subtractMonths(today, 12), to: today }

	const reviewChanges = changedChecks.filter(({ check }) => isReviewKind(check.kind))
	let lastClosedPeriod: ScenarioPeriod | null = null, openPeriod: ScenarioPeriod | null = null
	let lastClosedResults = new Map<string, ReviewCheckOutcome>(), openResults = new Map<string, ReviewCheckOutcome>()
	if (reviewChanges.length) {
		const [lastCloseRow, resolvedOpen] = await Promise.all([
			db.prepare('SELECT period_end AS periodEnd, snapshot FROM period_closes WHERE reopened_at IS NULL ORDER BY period_end DESC LIMIT 1')
				.first<{ periodEnd: string; snapshot: string }>(),
			resolveScenarioPeriod(db),
		])
		openPeriod = resolvedOpen
		if (lastCloseRow) {
			const snap = JSON.parse(lastCloseRow.snapshot) as { periodStart?: string | null }
			lastClosedPeriod = { periodStart: snap.periodStart ?? null, periodEnd: lastCloseRow.periodEnd }
		}
		const tasks: ReviewCheckTask[] = reviewChanges.map(({ check, index, key }) => ({
			id: `${input.id}:${index}`, scenarioId: input.id, scenarioRevision: nextRevision, checkKey: key, check: check as ReviewScenarioCheck,
		}))
		;[lastClosedResults, openResults] = await Promise.all([
			lastClosedPeriod ? evaluateReviewBatch(db, tasks, lastClosedPeriod) : Promise.resolve(new Map<string, ReviewCheckOutcome>()),
			evaluateReviewBatch(db, tasks, openPeriod),
		])
	}

	const otherScenarios = changedChecks.some(({ check }) => check.kind === 'statement_rule' && check.code)
		? await loadStatementRuleScenarios(db, input.id) : []
	const extractCoding = (id: string, list: ScenarioCheck[]) => list.flatMap((check, idx) =>
		check.kind === 'statement_rule' && checkIsActive(check) && check.code
			? [{ rule: `${id}/${effectiveCheckKey(check, idx)}`, accounts: new Set(statementRuleAccounts(check)), check }]
			: [])
	const allCodingRules = [
		...otherScenarios.flatMap((s) => extractCoding(s.id, checksSchema.parse(JSON.parse(s.checks)))),
		...extractCoding(input.id, input.checks),
	]

	const previews = []
	for (const { check, index, key } of changedChecks) {
		const severity = checkSeverity(check)
		if (check.kind === 'statement_rule') {
			const result = await readStatementRule(db, check, statementWindow)
			let codingPreview: { wouldCode: number; overlappingCodingRules: { rule: string; priority: number; matchedRows: number }[] } | undefined
			if (check.code) {
				const selfRule = `${input.id}/${key}`
				const { results: sampleRows } = await db.prepare(`
					SELECT row.account_id AS accountId, row.bank_date AS bankDate, row.description, row.amount
					FROM bank_import_rows AS row
					WHERE row.account_id IN (SELECT value FROM json_each(?1))
						AND row.bank_date >= ?2 AND row.bank_date <= ?3 AND ${liveUnreversedRowSql('row')}
				`).bind(JSON.stringify(statementRuleAccounts(check)), statementWindow.from, statementWindow.to)
					.all<{ accountId: string; bankDate: string; description: string; amount: string }>()
				const matchedSample = sampleRows.filter((r) => matchStatementRow(check.match, { ...r, source: 'csv' }))
				const overlappingCodingRules = allCodingRules.filter((o) => o.rule !== selfRule).flatMap((other) => {
					const overlapCount = matchedSample.filter((r) => other.accounts.has(r.accountId) && matchStatementRow(other.check.match, { ...r, source: 'csv' })).length
					return overlapCount > 0 ? [{ rule: other.rule, priority: other.check.code!.priority ?? 100, matchedRows: overlapCount }] : []
				})
				codingPreview = { wouldCode: result.rows, overlappingCodingRules }
			}
			previews.push({
				checkKey: key, kind: check.kind, severity, window: statementWindow,
				matchedRows: result.rows, destinations: result.destinations, violations: result.violations, violatingRows: result.violatingRows,
				...(codingPreview ?? {}),
			})
		} else if (isReviewKind(check.kind)) {
			const taskId = `${input.id}:${index}`
			const fmt = (p: ScenarioPeriod | null, o: ReviewCheckOutcome | undefined) =>
				p && o ? { period: p, passed: o.passed, items: o.items, actual: o.actual } : null
			previews.push({
				checkKey: key, kind: check.kind, severity,
				lastClosedPeriod: fmt(lastClosedPeriod, lastClosedResults.get(taskId)),
				openPeriod: fmt(openPeriod, openResults.get(taskId)),
			})
		} else {
			const fakeScenario: Scenario = {
				id: input.id, title: input.title, tags: input.tags ?? [], checks: input.checks,
				revision: nextRevision, updatedAt: new Date().toISOString(), updatedBy: currentActor().id,
				...(input.rule ? { rule: input.rule } : {}), ...(input.rationale ? { rationale: input.rationale } : {}),
				...(input.confirmedBy ? { confirmedBy: input.confirmedBy } : {}), ...(input.confirmedOn ? { confirmedOn: input.confirmedOn } : {}),
			}
			const result = await readCheck(db, fakeScenario, check, index, new Map())
			previews.push({ checkKey: key, kind: check.kind, severity, passed: result.passed, actual: result.actual, items: result.items })
		}
	}
	return { dryRun: true as const, id: input.id, title: input.title, revision: nextRevision, changedChecks: previews }
}

export type RunStart = 'mcp' | 'close' | 'import' | 'browser'

export function recordRuns(db: D1Database, runs: ScenarioRun[], startedBy: RunStart, ranAt: string, closeId: string | null = null) {
	const actor = currentActor().id
	return runs.map(({ scenario, passed, results }) => db.prepare(`
		INSERT INTO accounting_scenario_runs (scenario_id, revision, ran_at, ran_by, started_by, passed, results)
		SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ?8 IS NULL OR EXISTS (SELECT 1 FROM period_closes WHERE id = ?8)
	`).bind(
		scenario.id, scenario.revision, ranAt, actor, startedBy, passed ? 1 : 0,
		JSON.stringify(results.map(({ passed: checkPassed, actual, items, active }) => ({
			passed: checkPassed, actual, ...(active ? {} : { active: false }), ...(items.length ? { items } : {}),
		}))), closeId,
	))
}

async function saveRuns(db: D1Database, runs: ScenarioRun[], startedBy: RunStart, ranAt: string) {
	if (!runs.length) return
	try {
		await db.batch(recordRuns(db, runs, startedBy, ranAt))
	} catch (error) {
		matchDbError(error, [['scenario_run_actor_invalid', 'Your access cannot record a scenario run.', 403]])
	}
}

export async function runAccountingScenario(db: D1Database, { id, periodEnd }: z.infer<typeof runAccountingScenarioSchema>, startedBy: RunStart = 'mcp') {
	const stored = await getScenario(db, id)
	if (!stored) throw new LedgerError('Accounting scenario not found.', 404)
	const period = periodEnd ? await resolveScenarioPeriod(db, periodEnd) : undefined
	const [run] = await evaluateMany(db, [definition(stored)], period)
	const ranAt = new Date().toISOString()
	await saveRuns(db, [run!], startedBy, ranAt)
	return { ...run!, ranAt, ...(period ? { period } : {}) }
}

export async function checkAccountingScenarios(db: D1Database, ids?: string[], period?: ScenarioPeriod) {
	const { results } = ids
		? await db.prepare(`SELECT ${fields} FROM accounting_scenarios WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`)
			.bind(JSON.stringify(ids)).all<StoredScenario>()
		: await db.prepare(`SELECT ${fields} FROM accounting_scenarios ORDER BY id`).all<StoredScenario>()
	return evaluateMany(db, results.map(definition), period)
}

export function summarizeRuns(runs: ScenarioRun[], ranAt: string) {
	return {
		ranAt,
		scenarioCount: runs.length,
		passedCount: runs.filter((r) => r.passed).length,
		failedScenarioIds: runs.filter((r) => !r.passed).map((r) => r.scenario.id),
		scenarios: runs.map(({ scenario, passed, results }) => ({
			id: scenario.id, title: scenario.title, revision: scenario.revision, passed,
			failedChecks: results.flatMap(({ check, checkKey: key, severity, actual, passed: ok, items }, index) => ok ? [] : [{
				index, key, severity, kind: check.kind, ...(check.label ? { label: check.label } : {}),
				...('expected' in check ? { expected: check.expected } : {}), actual, ...(items.length ? { items } : {}),
			}]),
		})),
	}
}

export async function recordAccountingScenarios(db: D1Database, startedBy: RunStart, ids?: string[], period?: ScenarioPeriod) {
	const runs = await checkAccountingScenarios(db, ids, period)
	const ranAt = new Date().toISOString()
	await saveRuns(db, runs, startedBy, ranAt)
	return { runs, ranAt }
}

export async function runAccountingScenarios(db: D1Database, startedBy: RunStart = 'mcp', ids?: string[], periodEnd?: string) {
	const period = periodEnd ? await resolveScenarioPeriod(db, periodEnd) : undefined
	const { runs, ranAt } = await recordAccountingScenarios(db, startedBy, ids, period)
	return summarizeRuns(runs, ranAt)
}

export async function statementRules(db: D1Database, account: string) {
	const rows = await loadStatementRuleScenarios(db)
	return rows.flatMap(({ id, title, revision, checks: data }) => checksSchema.parse(JSON.parse(data))
		.flatMap((check, index) => check.kind === 'statement_rule' && checkIsActive(check) && statementRuleAccounts(check).includes(account)
			? [{ scenarioId: id, title, revision, checkKey: effectiveCheckKey(check, index), check, allowedAccountIds: statementRuleAllowedAccounts(check) }]
			: []))
}

const definitionParts = ['title', 'rule', 'rationale', 'confirmedBy', 'confirmedOn', 'tags', 'checks'] as const

export async function readScenarioHistory(db: D1Database, id: string) {
	const [revisions, runs] = await db.batch<Record<string, unknown>>([
		db.prepare(`
			SELECT revision.revision, revision.definition, revision.saved_at AS savedAt,
				${grantNameSql('revision.saved_by')} AS savedBy
			FROM accounting_scenario_revisions AS revision WHERE revision.scenario_id = ? ORDER BY revision.revision DESC LIMIT 101
		`).bind(id),
		db.prepare(`
			SELECT run.revision, run.ran_at AS ranAt, run.started_by AS startedBy, run.passed,
				${grantNameSql('run.ran_by')} AS ranBy,
				(SELECT COUNT(*) FROM json_each(run.results) WHERE json_extract(value, '$.passed') = 0) AS failedChecks
			FROM accounting_scenario_runs AS run WHERE run.scenario_id = ? ORDER BY run.id DESC LIMIT 20
		`).bind(id),
	])
	const rows = revisions!.results as { revision: number; definition: string; savedAt: string; savedBy: string | null }[]
	const parts = (row: { definition: string }) => JSON.parse(row.definition) as Record<string, unknown>
	return {
		revisions: rows.slice(0, 100).map((row, i) => {
			const earlier = rows[i + 1]
			const [now, before] = [parts(row), earlier ? parts(earlier) : null]
			return {
				revision: row.revision, savedAt: row.savedAt, savedBy: row.savedBy ?? 'Unknown access',
				changed: before && earlier!.revision === row.revision - 1
					? definitionParts.filter((part) => JSON.stringify(now[part] ?? null) !== JSON.stringify(before[part] ?? null))
					: null,
			}
		}),
		runs: (runs!.results as { revision: number; ranAt: string; startedBy: RunStart; passed: number; ranBy: string | null; failedChecks: number }[])
			.map((run) => ({ ...run, passed: run.passed === 1, ranBy: run.ranBy ?? 'Unknown access' })),
	}
}

export async function scenarioGrantNames(db: D1Database) {
	const { results } = await db.prepare('SELECT id, name FROM access_grants WHERE id IN (SELECT updated_by FROM accounting_scenarios)')
		.all<{ id: string; name: string }>()
	return new Map(results.map(({ id, name }) => [id, name]))
}
