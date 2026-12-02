import { z } from 'zod'
import { currentActor } from './actor'
import {
	LedgerError,
	balanceSheetSchema,
	basisSchema,
	controlAccounts,
	currentBooks,
	dayIn,
	getBalanceSheet,
	getClosedThrough,
	getJournalEntry,
	getJournalEntrySchema,
	getProfitAndLoss,
	profitAndLossSchema,
} from './core'
import {
	compileStatementMatchSql,
	type MatchableRow,
	matchStatementRow,
	statementMatchSchema,
} from './statement-match'
import {
	type CheckItem,
	evaluateReviewBatch,
	isReviewCheck,
	isReviewKind,
	MAX_CHECK_ITEMS,
	reviewCheckAccountIds,
	reviewCheckFields,
	type ReviewCheckOutcome,
	type ReviewCheckTask,
	type ReviewScenarioCheck,
	type ScenarioPeriod,
	subtractMonthsIso,
} from './review-checks'
export { type CheckItem, MAX_CHECK_ITEMS, type ScenarioPeriod }

/**
 * Custom scenarios: the rulebook of the agent of one set of Books. A scenario
 * states a rule in plain language, says who confirmed it, and checks the rule
 * against the Journal with the functions that answer the MCP requests. Each
 * save keeps its revision, and each run of a tool, a close, or an import
 * keeps its results. See migrations/0015_scenario_guardrails.sql.
 */

const scenarioId = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const checkKey = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, 'Use lowercase letters, digits, and hyphens.')
const amount = z.string().regex(/^(0|-?[1-9][0-9]{0,39})$/, 'Use an exact integer string in minor units.')
const accountId = z.string().trim().min(1).max(160)
const line = z.strictObject({ accountId, amount })
const longText = z.string().trim().min(1).max(2000)
const date = z.iso.date()
/** What a check proves, for the reader of the scenarios page. */
const label = z.string().trim().min(1).max(200).optional()
export const checkSeveritySchema = z.enum(['blocking', 'review', 'info'])
export type CheckSeverity = z.infer<typeof checkSeveritySchema>
const commonCheckFields = {
	key: checkKey.optional(),
	severity: checkSeveritySchema.optional(),
	active: z.boolean().optional(),
	label,
}
const codingMapSchema = z.record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(160))
const splitLineSchema = z.union([
	z.strictObject({ accountId, percent: z.number().gt(0).lt(100), coding: codingMapSchema.optional() }),
	z.strictObject({ accountId, remainder: z.literal(true), coding: codingMapSchema.optional() }),
])
export const statementCodeSchema = z.strictObject({
	offsetAccountId: accountId.optional(),
	split: z.array(splitLineSchema).min(2).max(10).optional(),
	contactId: z.string().trim().min(1).max(160).optional(),
	coding: codingMapSchema.optional(),
	memo: z.string().trim().min(1).max(200).optional(),
	priority: z.number().int().min(0).max(1000).optional(),
	autoPost: z.boolean().optional(),
}).superRefine((code, ctx) => {
	if ((code.offsetAccountId === undefined) === (code.split === undefined)) {
		ctx.addIssue({ code: 'custom', path: ['offsetAccountId'], message: 'Give either offsetAccountId or split in code.' })
	}
	if (code.split) {
		const remainders = code.split.filter((item) => 'remainder' in item)
		if (remainders.length !== 1) {
			ctx.addIssue({ code: 'custom', path: ['split'], message: 'A split needs exactly one remainder line.' })
		}
		const totalPercent = code.split.reduce((sum, item) => sum + ('percent' in item ? item.percent : 0), 0)
		if (totalPercent >= 100) {
			ctx.addIssue({ code: 'custom', path: ['split'], message: 'Split percentages must sum to less than 100.' })
		}
	}
})
export type StatementCode = z.infer<typeof statementCodeSchema>

/** Counterpart account IDs referenced by a statement_rule `code` block. */
export function statementCodeAccounts(code: StatementCode): string[] {
	if (code.offsetAccountId) return [code.offsetAccountId]
	return [...new Set((code.split ?? []).map((item) => item.accountId))]
}

const statementRuleBaseSchema = z.strictObject({
	kind: z.literal('statement_rule'),
	...commonCheckFields,
	/** The Ledger account of the statement (or use accountIds for several accounts). */
	accountId: accountId.optional(),
	/** Several statement accounts covered by the same rule. */
	accountIds: z.array(accountId).min(1).max(50).optional(),
	match: statementMatchSchema,
	/** The accounts that the other side of a matching row can have, after each reclass. Optional when `code` is set. */
	allowedAccountIds: z.array(accountId).min(1).max(50).optional(),
	/** Coding instructions so the bank import can suggest and post matching rows. */
	code: statementCodeSchema.optional(),
	/** The check fails with fewer matching rows, so a rule that matches nothing does not pass in silence. */
	minRows: z.number().int().min(0).max(1_000_000).optional(),
}).superRefine((check, ctx) => {
	if ((check.accountId === undefined) === (check.accountIds === undefined)) {
		ctx.addIssue({ code: 'custom', path: ['accountId'], message: 'Give either accountId or accountIds for a statement_rule.' })
	}
	if (check.code) {
		if (!check.key) {
			ctx.addIssue({ code: 'custom', path: ['key'], message: 'A statement_rule with code requires a key.' })
		}
		const stmtAccounts = new Set(check.accountIds ?? (check.accountId ? [check.accountId] : []))
		const codeAccounts = statementCodeAccounts(check.code)
		for (const acct of codeAccounts) {
			if (stmtAccounts.has(acct)) {
				ctx.addIssue({
					code: 'custom',
					path: ['code'],
					message: `Coding rule counterpart ${acct} cannot be the statement account itself.`,
				})
			}
			if (check.allowedAccountIds && !check.allowedAccountIds.includes(acct)) {
				ctx.addIssue({
					code: 'custom',
					path: ['allowedAccountIds'],
					message: `Account ${acct} in code must be in allowedAccountIds.`,
				})
			}
		}
	} else if (!check.allowedAccountIds?.length) {
		ctx.addIssue({ code: 'custom', path: ['allowedAccountIds'], message: 'Give allowedAccountIds or code for a statement_rule.' })
	}
})

const requiredKeyCheckFields = {
	key: checkKey,
	severity: checkSeveritySchema.optional(),
	active: z.boolean().optional(),
	label,
}

const scenarioCheck = z.discriminatedUnion('kind', [
	profitAndLossSchema.extend({
		kind: z.literal('profit_and_loss'),
		...commonCheckFields,
		metric: z.enum(['revenue', 'expenses', 'netProfit']),
		expected: amount,
		basis: basisSchema.optional(),
	}).strict().refine(({ from, to }) => from <= to, 'Use an end date on or after the start date.'),
	balanceSheetSchema.extend({
		kind: z.literal('balance_sheet'),
		...commonCheckFields,
		metric: z.enum(['assets', 'liabilities', 'equity', 'retainedEarnings', 'currentYearEarnings']),
		expected: amount,
		basis: basisSchema.optional(),
	}).strict(),
	getJournalEntrySchema.extend({
		kind: z.literal('journal_entry'),
		...commonCheckFields,
		expected: z.strictObject({ postingDate: date, lines: z.array(line).min(2).max(200) }),
	}).strict(),
	// The signed net amount of the lines of one account in a date range. Debits are positive.
	z.strictObject({
		kind: z.literal('account_activity'), ...commonCheckFields, accountId, from: date, to: date, expected: amount,
	}).refine(({ from, to }) => from <= to, 'Use an end date on or after the start date.'),
	// The signed balance of one account from the first entry through a date.
	z.strictObject({ kind: z.literal('account_balance'), ...commonCheckFields, accountId, asOf: date, expected: amount }),
	// Each statement row of one or more accounts that matches goes to one of the allowed accounts.
	statementRuleBaseSchema,
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.large_entries }),
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.new_counterpart }),
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.unusual_balance }),
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.clearing_account }),
	z.strictObject({ ...requiredKeyCheckFields, ...reviewCheckFields.flux }),
])
export type ScenarioCheck = z.infer<typeof scenarioCheck>
export type StatementRule = Extract<ScenarioCheck, { kind: 'statement_rule' }>

/** Statement account IDs covered by a statement_rule check. */
export const statementRuleAccounts = (check: StatementRule): string[] =>
	check.accountIds ?? (check.accountId ? [check.accountId] : [])

/** Effective allowed counterpart accounts for a statement_rule (defaults to the accounts of `code`). */
export const statementRuleAllowedAccounts = (check: StatementRule): string[] =>
	check.allowedAccountIds ?? (check.code ? statementCodeAccounts(check.code) : [])

/** Effective severity of a check. Defaults to blocking so upgrades change no close. */
export const checkSeverity = (check: { severity?: CheckSeverity }): CheckSeverity => check.severity ?? 'blocking'
/** Whether a check runs, codes, and flags. Defaults to true. */
export const checkIsActive = (check: { active?: boolean }): boolean => check.active !== false
/** Stable name of a check within its scenario: its key, or #<index> for checks saved before keys existed. */
export const effectiveCheckKey = (check: { key?: string }, index: number): string => check.key ?? '#' + index
/** Full rule identifier across the Books: <scenarioId>/<key>. */
export const ruleKeyOf = (scenarioId: string, check: { key?: string }, index: number): string =>
	`${scenarioId}/${effectiveCheckKey(check, index)}`

const checks = z.array(scenarioCheck).min(1).max(50)
const tags = z.array(z.string().trim().min(1).max(40)).max(10)
export const upsertAccountingScenarioSchema = z.strictObject({
	id: scenarioId,
	title: z.string().trim().min(1).max(160),
	/** The treatment in plain language. */
	rule: longText.optional(),
	/** Why the treatment is right. */
	rationale: longText.optional(),
	/** The person who approved the rule, and the date. The grant that saves the revision is recorded apart. */
	confirmedBy: z.string().trim().min(1).max(200).optional(),
	confirmedOn: date.optional(),
	/** Short labels. The scenarios page groups by the first one. */
	tags: tags.optional(),
	checks,
	expectedRevision: z.number().int().min(0).safe().default(0),
	/** Validate and preview the effect of added or changed checks without saving. */
	dryRun: z.boolean().optional(),
}).superRefine((input, ctx) => {
	if ((input.confirmedBy === undefined) !== (input.confirmedOn === undefined)) {
		ctx.addIssue({ code: 'custom', path: ['confirmedBy'], message: 'Give confirmedBy with confirmedOn.' })
	}
	const seen = new Set<string>()
	for (const [index, check] of input.checks.entries()) {
		if (!check.key) continue
		if (seen.has(check.key)) {
			ctx.addIssue({
				code: 'custom',
				path: ['checks', index, 'key'],
				message: `Duplicate check key "${check.key}". Each key must be unique in its scenario.`,
			})
		}
		seen.add(check.key)
	}
})
export const runAccountingScenarioSchema = z.strictObject({ id: scenarioId, periodEnd: date.optional() })
export const runAccountingScenariosSchema = z.strictObject({ id: scenarioId.optional(), periodEnd: date.optional() })
export const listAccountingScenariosSchema = z.strictObject({
	after: scenarioId.optional(),
	limit: z.number().int().min(1).max(50).default(20),
	/** Filter for active coding rules of one statement account, returned flattened in priority order. */
	accountId: accountId.optional(),
	/** Return active coding rules flattened in priority order across all accounts (or filtered by accountId). */
	codingOnly: z.boolean().optional(),
})

type StoredScenario = {
	id: string
	title: string
	rule: string | null
	rationale: string | null
	confirmedBy: string | null
	confirmedOn: string | null
	tags: string
	checks: string
	revision: number
	updatedAt: string
	updatedBy: string
}

const fields = `id, title, rule, rationale, confirmed_by AS confirmedBy, confirmed_on AS confirmedOn, tags, checks,
	revision, updated_at AS updatedAt, updated_by AS updatedBy`
const maySave = `EXISTS (
	SELECT 1 FROM access_grants WHERE id = ? AND revoked_at IS NULL AND role IN ('accountant', 'owner')
)`

function definition({ checks: data, tags: labels, rule, rationale, confirmedBy, confirmedOn, ...row }: StoredScenario) {
	return {
		...row,
		...(rule === null ? {} : { rule }),
		...(rationale === null ? {} : { rationale }),
		...(confirmedBy === null ? {} : { confirmedBy }),
		...(confirmedOn === null ? {} : { confirmedOn }),
		tags: tags.parse(JSON.parse(labels)),
		checks: checks.parse(JSON.parse(data)),
	}
}
export type Scenario = ReturnType<typeof definition>

function getScenario(db: D1Database, id: string) {
	return db.prepare(`SELECT ${fields} FROM accounting_scenarios WHERE id = ?`).bind(id).first<StoredScenario>()
}

/** One custom scenario as the Books hold it, or null. It runs no check. */
export async function readScenario(db: D1Database, id: string) {
	const stored = await getScenario(db, id)
	return stored ? definition(stored) : null
}

/** Each account that a check of the new kinds names is in the chart, so a mistyped ID does not pass in silence. */
async function checkAccounts(db: D1Database, assertions: ScenarioCheck[]) {
	const ids = [...new Set(assertions.flatMap((check) => {
		if (check.kind === 'account_activity' || check.kind === 'account_balance') return [check.accountId]
		if (check.kind === 'statement_rule') {
			return [
				...statementRuleAccounts(check),
				...statementRuleAllowedAccounts(check),
				...(check.code ? statementCodeAccounts(check.code) : []),
			]
		}
		if (isReviewCheck(check)) return reviewCheckAccountIds(check)
		return []
	}))]
	if (!ids.length) return
	const { results } = await db.prepare('SELECT id FROM accounts WHERE id IN (SELECT value FROM json_each(?))')
		.bind(JSON.stringify(ids)).all<{ id: string }>()
	const known = new Set(results.map(({ id }) => id))
	const missing = ids.filter((id) => !known.has(id))
	if (missing.length) {
		throw new LedgerError(`The chart of accounts has no account ${missing.join(', ')}. Use the account IDs of get_books_config.`)
	}
}

/** Validates coding rules against control accounts, contacts, and coding dimensions/values. */
async function validateScenarioCode(db: D1Database, assertions: ScenarioCheck[]) {
	const codingRules = assertions.filter((check): check is StatementRule & { code: StatementCode } =>
		check.kind === 'statement_rule' && check.code !== undefined)
	if (!codingRules.length) return

	const books = await currentBooks(db)
	const controls = new Set(controlAccounts(books))
	for (const check of codingRules) {
		const badControls = statementCodeAccounts(check.code).filter((id) => controls.has(id))
		if (badControls.length) {
			throw new LedgerError(
				`Coding rule ${check.key ?? ''} cannot use control account ${badControls.join(', ')} as a counterpart. Settle Invoices and Bills by matching or selecting them.`,
			)
		}
	}

	const contactIds = [...new Set(codingRules.flatMap((check) => check.code.contactId ? [check.code.contactId] : []))]
	if (contactIds.length) {
		const { results } = await db.prepare('SELECT id FROM contacts WHERE id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(contactIds)).all<{ id: string }>()
		const knownContacts = new Set(results.map(({ id }) => id))
		const missingContacts = contactIds.filter((id) => !knownContacts.has(id))
		if (missingContacts.length) {
			throw new LedgerError(`Coding rule references unknown Contact ${missingContacts.join(', ')}.`, 404)
		}
	}

	const pairs: { dimensionId: string; value: string }[] = []
	for (const check of codingRules) {
		for (const [dimensionId, value] of Object.entries(check.code.coding ?? {})) pairs.push({ dimensionId, value })
		for (const part of check.code.split ?? []) {
			for (const [dimensionId, value] of Object.entries(part.coding ?? {})) pairs.push({ dimensionId, value })
		}
	}
	if (pairs.length) {
		const uniqueDims = [...new Set(pairs.map((p) => p.dimensionId))]
		const { results } = await db.prepare(`
			SELECT dimension_id AS dimensionId, value FROM dimension_values
			WHERE dimension_id IN (SELECT value FROM json_each(?))
		`).bind(JSON.stringify(uniqueDims)).all<{ dimensionId: string; value: string }>()
		const knownPairs = new Set(results.map((r) => JSON.stringify([r.dimensionId, r.value])))
		const invalid = pairs.filter((p) => !knownPairs.has(JSON.stringify([p.dimensionId, p.value])))
		if (invalid.length) {
			throw new LedgerError(
				`Coding rule uses unknown dimension or value: ${invalid.map((p) => `${p.dimensionId}=${p.value}`).join(', ')}. Configure dimensions with configure_books first.`,
			)
		}
	}
}

export async function upsertAccountingScenario(db: D1Database, input: z.infer<typeof upsertAccountingScenarioSchema>) {
	const { id, title, expectedRevision, dryRun } = input
	await checkAccounts(db, input.checks)
	await validateScenarioCode(db, input.checks)
	if (dryRun) {
		return dryRunScenario(db, input)
	}
	const data = JSON.stringify(input.checks)
	// The words of the rule, in the order of their columns.
	const words = [input.rule ?? null, input.rationale ?? null, input.confirmedBy ?? null, input.confirmedOn ?? null, JSON.stringify(input.tags ?? [])]
	const actor = currentActor().id
	const now = new Date().toISOString()
	const change = expectedRevision === 0
		? db.prepare(`
			INSERT INTO accounting_scenarios (id, title, checks, rule, rationale, confirmed_by, confirmed_on, tags, revision, updated_at, updated_by)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?10
			WHERE ${maySave.replace('?', '?10')} AND NOT EXISTS (SELECT 1 FROM accounting_scenarios WHERE id = ?1)
			RETURNING ${fields}
		`).bind(id, title, data, ...words, now, actor)
		: db.prepare(`
			UPDATE accounting_scenarios SET title = ?2, checks = ?3, rule = ?4, rationale = ?5, confirmed_by = ?6, confirmed_on = ?7,
				tags = ?8, revision = revision + 1, updated_at = ?9, updated_by = ?10
			WHERE id = ?1 AND revision = ?11 AND ${maySave.replace('?', '?10')}
				AND json_array(title, checks, rule, rationale, confirmed_by, confirmed_on, tags) != json_array(?2, ?3, ?4, ?5, ?6, ?7, ?8)
			RETURNING ${fields}
		`).bind(id, title, data, ...words, now, actor, expectedRevision)
	let saved: StoredScenario | null
	try {
		saved = await change.first<StoredScenario>()
	} catch (error) {
		// An account that a check names left the chart between the check above and the save.
		if (error instanceof Error && error.message.includes('scenario_account_missing')) await checkAccounts(db, input.checks)
		throw error
	}
	if (saved) return definition(saved)

	// A save with the definition that the Books hold changes nothing and returns it.
	const existing = await getScenario(db, id)
	if (existing && JSON.stringify([existing.title, existing.checks, existing.rule, existing.rationale, existing.confirmedBy, existing.confirmedOn, existing.tags])
		=== JSON.stringify([title, data, ...words])) return definition(existing)
	throw new LedgerError('The scenario or its access changed. Read its current revision before saving.', 409)
}

export async function listAccountingScenarios(
	db: D1Database, { after, limit, accountId: filterAccountId, codingOnly }: z.infer<typeof listAccountingScenariosSchema>,
) {
	if (filterAccountId || codingOnly) {
		const { results } = await db.prepare(`
			SELECT id, title, revision, checks FROM accounting_scenarios
			WHERE instr(checks, '"statement_rule"') > 0 ORDER BY id
		`).all<Pick<StoredScenario, 'id' | 'title' | 'revision' | 'checks'>>()
		const codingRules = results.flatMap(({ id, title, revision, checks: data }) =>
			checks.parse(JSON.parse(data)).flatMap((check, index) => {
				if (check.kind !== 'statement_rule' || !checkIsActive(check) || !check.code) return []
				const accts = statementRuleAccounts(check)
				if (filterAccountId && !accts.includes(filterAccountId)) return []
				const key = effectiveCheckKey(check, index)
				return [{
					rule: `${id}/${key}`,
					scenarioId: id,
					title,
					revision,
					key,
					severity: checkSeverity(check),
					...(check.label ? { label: check.label } : {}),
					accountIds: accts,
					match: check.match,
					allowedAccountIds: statementRuleAllowedAccounts(check),
					code: check.code,
					priority: check.code.priority ?? 100,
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
	const scenarios = results.slice(0, limit).map((row) => ({ ...row, tags: tags.parse(JSON.parse(row.tags)) }))
	return { scenarios, nextAfter: results.length > limit ? scenarios.at(-1)?.id : null }
}

/** The signed net amount of the posted lines of an account from `from` (or the first entry) through `to`. */
async function accountNet(db: D1Database, account: string, from: string | null, to: string) {
	// SQLite sums the millions and the rest apart, so the sum cannot overflow.
	const row = await db.prepare(`
		SELECT CAST(COALESCE(SUM(line.amount / 1000000), 0) AS TEXT) AS high, CAST(COALESCE(SUM(line.amount % 1000000), 0) AS TEXT) AS low
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE line.account_id = ?1 AND entry.posted = 1 AND (?2 IS NULL OR entry.posting_date >= ?2) AND entry.posting_date <= ?3
	`).bind(account, from, to).first<{ high: string; low: string }>()
	return (BigInt(row?.high ?? 0) * 1_000_000n + BigInt(row?.low ?? 0)).toString()
}

/** A statement row that breaks a rule, with the accounts that hold its other side after each reclass. */
export type RuleViolation = {
	bankDate: string
	description: string
	amount: string
	entryId: string
	sequence: number
	counterparts: { accountId: string; amount: string }[]
}
type RawRuleViolation = RuleViolation & { sourceKey: string }
/** The most rows that `actual.violatingRows` lists. `violations` counts each one. */
const violationLimit = 50

function nextDayIso(day: string) {
	const next = new Date(day + 'T00:00:00.000Z')
	next.setUTCDate(next.getUTCDate() + 1)
	return next.toISOString().slice(0, 10)
}

function monthEndOf(day: string) {
	const year = Number(day.slice(0, 4))
	const month = Number(day.slice(5, 7))
	return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
}

function lastCompletedMonthEnd(today: string) {
	const year = Number(today.slice(0, 4))
	const month = Number(today.slice(5, 7))
	return new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10)
}

/**
 * Resolves the period for a scenario run. When `periodEnd` is omitted, uses
 * the last month end after the closed-through date (or the end of the open
 * month if the Books are already closed through the last completed month).
 */
export async function resolveScenarioPeriod(db: D1Database, periodEnd?: string): Promise<ScenarioPeriod> {
	const [closedThrough, books] = await Promise.all([getClosedThrough(db), currentBooks(db)])
	const periodStart = closedThrough ? nextDayIso(closedThrough) : null
	if (periodEnd) return { periodStart, periodEnd }
	const today = dayIn(books?.timeZone ?? 'UTC')
	const lastCompleted = lastCompletedMonthEnd(today)
	if (!closedThrough || lastCompleted > closedThrough) {
		return { periodStart, periodEnd: lastCompleted }
	}
	return { periodStart, periodEnd: monthEndOf(nextDayIso(closedThrough)) }
}

/** Whether a statement row matches a statement_rule check. */
export function ruleCovers({ match }: StatementRule, row: MatchableRow) {
	return matchStatementRow(match, row)
}

/**
 * The statement rows of the rule and the ones that break it. A row counts
 * while its entry stands: a row that a later row replaced, a row recorded as
 * a duplicate, and a row whose entry is reversed are out. A row that links a
 * line of a reclass, such as the second bank account of a transfer that a
 * reclass moved there, starts at the entry that the reclass corrects, so its
 * other side is the net of that entry and its corrections, as for a row of
 * the entry itself, and of the other lines of its own entry. Each line counts
 * once. The other side of a
 * row is each other line of its entry, plus the lines of each entry that
 * names that entry with the source `reclass`, and of the reversal of such an
 * entry. An entry that names it only on lines adds those lines and no other,
 * so one corrective entry can move the amounts of more than one row. A line
 * that another statement row of the account links is the statement side of
 * that row, so it is no part of the other side. Each account with a net
 * amount must be in the allowed list.
 */
async function readStatementRule(db: D1Database, check: StatementRule, window?: { from: string; to: string }) {
	const accountsJson = JSON.stringify(statementRuleAccounts(check))
	const allowedJson = JSON.stringify(statementRuleAllowedAccounts(check))
	const compiled = compileStatementMatchSql(check.match, 'row', 3)
	const windowClause = window
		? ` AND row.bank_date >= '${window.from}' AND row.bank_date <= '${window.to}'`
		: ''

	let matchedFilterSql: string
	let bindParams: unknown[]
	if (compiled.needsPayeeRefinement) {
		const prefilter = compileStatementMatchSql(check.match, 'row', 2)
		const { results: candidates } = await db.prepare(`
			SELECT row.id, row.bank_date AS bankDate, row.description, row.amount
			FROM bank_import_rows AS row
			WHERE row.account_id IN (SELECT value FROM json_each(?1))
				AND (${prefilter.sql})${windowClause}
				AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = row.source_key)
				AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates AS duplicate WHERE duplicate.source_key = row.source_key)
				AND NOT EXISTS (SELECT 1 FROM journal_entries AS reversal
					WHERE reversal.reverses_entry_id = row.journal_entry_id AND reversal.posted = 1)
		`).bind(accountsJson, ...prefilter.params).all<{ id: number; bankDate: string; description: string; amount: string }>()
		const matchedIds = candidates
			.filter((candidate) => matchStatementRow(check.match, { ...candidate, source: 'csv' }))
			.map(({ id }) => id)
		if (!matchedIds.length) {
			return {
				rows: 0, violations: 0, rawViolations: [] as RawRuleViolation[], violatingRows: [] as RuleViolation[],
				destinations: [] as { accountId: string; rows: number }[],
			}
		}
		matchedFilterSql = 'row.id IN (SELECT value FROM json_each(?3))'
		bindParams = [accountsJson, allowedJson, JSON.stringify(matchedIds)]
	} else {
		matchedFilterSql = `row.account_id IN (SELECT value FROM json_each(?1))
				AND (${compiled.sql})${windowClause}
				AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = row.source_key)
				AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates AS duplicate WHERE duplicate.source_key = row.source_key)
				AND NOT EXISTS (SELECT 1 FROM journal_entries AS reversal
					WHERE reversal.reverses_entry_id = row.journal_entry_id AND reversal.posted = 1)`
		bindParams = [accountsJson, allowedJson, ...compiled.params]
	}

	const row = await db.prepare(`
		WITH RECURSIVE matched AS (
			SELECT row.id, row.source_key, row.account_id, row.bank_date, row.description, row.amount, row.journal_entry_id, row.journal_line_id
			FROM bank_import_rows AS row
			WHERE ${matchedFilterSql}
		),
		-- The entry that a row corrects when the row links a line of a reclass: the line names it, and so on back
		-- through each entry that is a reclass as a whole. A row of an entry that corrects nothing starts at that entry.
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
		-- named is null for an entry whose each line counts, and the corrected entry for one that names it only on lines.
		-- D1 keeps no planner statistics. CROSS JOIN looks up each step from the chain by the source index, and the
		-- unary + keeps the planner off the unique index of reverses_entry_id, where IS NULL matches almost every entry.
		chain(row_id, entry_id, named) AS (
			SELECT row_id, entry_id, NULL FROM origin AS start WHERE NOT EXISTS (
				SELECT 1 FROM journal_entries AS entry JOIN journal_entries AS corrected
					ON corrected.id = entry.source_id AND corrected.posted = 1
				WHERE entry.id = start.entry_id AND entry.source_type = 'reclass'
			)
			UNION
			-- The entry of the row counts as a whole too, such as the fee line of a reclass that names no entry.
			SELECT id, journal_entry_id, NULL FROM matched
			UNION
			SELECT chain.row_id, reclass.id, NULL FROM chain CROSS JOIN journal_entries AS reclass
				ON reclass.source_type = 'reclass' AND reclass.source_id = chain.entry_id AND reclass.posted = 1
					AND +reclass.reverses_entry_id IS NULL
			UNION
			-- A reversal copies the sources of its lines, so only the reversal branch below reaches it.
			SELECT chain.row_id, reclass.id, chain.entry_id FROM chain CROSS JOIN journal_lines AS named
				ON named.source_type = 'reclass' AND named.source_id = chain.entry_id
			JOIN journal_entries AS reclass ON reclass.id = named.entry_id AND reclass.posted = 1
				AND +reclass.reverses_entry_id IS NULL
				AND NOT (reclass.source_type IS 'reclass' AND reclass.source_id IS chain.entry_id)
			UNION
			SELECT chain.row_id, reversal.id, chain.named FROM chain JOIN journal_entries AS reversal
				ON reversal.reverses_entry_id = chain.entry_id AND reversal.posted = 1
		),
		-- Each line once, though the chain can reach its entry as a whole and by a line that names another entry.
		-- An entry that counts as a whole leaves out a line that moves the amount of an entry outside the chain.
		counted AS (
			SELECT DISTINCT chain.row_id, line.id, line.account_id, line.amount
			FROM chain
			JOIN matched AS src ON src.id = chain.row_id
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
					'description', matched.description, 'amount', matched.amount,
					'entryId', matched.journal_entry_id,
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
		rows: row.rows,
		violations: row.violations,
		rawViolations: raw,
		violatingRows: raw.slice(0, violationLimit).map(({ sourceKey: _key, ...rest }) => rest),
		destinations: JSON.parse(row.destinations) as { accountId: string; rows: number }[],
	}
}

/** The actual value of a check in the Books, whether it passed, and items when it failed. */
async function readCheck(
	db: D1Database,
	scenario: Scenario,
	check: ScenarioCheck,
	index: number,
	reviewResults: Map<string, ReviewCheckOutcome>,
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
		case 'profit_and_loss': {
			const actual = (await getProfitAndLoss(db, check))[check.metric]
			return compare(check.expected, actual, () => ({
				...base, key: `${ruleKey}/metric:${check.metric}`, amount: actual,
				detail: `Expected ${check.expected}, actual ${actual}`, fingerprint: `pnl:${check.metric}:${actual}`,
			}))
		}
		case 'balance_sheet': {
			const actual = (await getBalanceSheet(db, check))[check.metric]
			return compare(check.expected, actual, () => ({
				...base, key: `${ruleKey}/metric:${check.metric}`, amount: actual,
				detail: `Expected ${check.expected}, actual ${actual}`, fingerprint: `bs:${check.metric}:${actual}`,
			}))
		}
		case 'journal_entry': {
			let actual: { postingDate: string; lines: { accountId: string; amount: string }[] } | null
			try {
				const entry = await getJournalEntry(db, check.entryId)
				actual = {
					postingDate: entry.postingDate, lines: entry.lines.map(({ accountId, amount }) => ({ accountId, amount })),
				}
			} catch (error) {
				if (error instanceof LedgerError && error.status === 404) actual = null
				else throw error
			}
			return compare(check.expected, actual, () => ({
				...base, key: `${ruleKey}/entry:${check.entryId}`, entryId: check.entryId,
				detail: actual ? 'Entry lines or date differ from expectation' : 'Entry not found',
				fingerprint: JSON.stringify(actual),
			}))
		}
		case 'account_activity': {
			const actual = await accountNet(db, check.accountId, check.from, check.to)
			return compare(check.expected, actual, () => ({
				...base, key: `${ruleKey}/account:${check.accountId}`, accountId: check.accountId, amount: actual,
				detail: `Expected ${check.expected}, actual ${actual}`, fingerprint: `activity:${check.accountId}:${actual}`,
			}))
		}
		case 'account_balance': {
			const actual = await accountNet(db, check.accountId, null, check.asOf)
			return compare(check.expected, actual, () => ({
				...base, key: `${ruleKey}/account:${check.accountId}`, accountId: check.accountId, amount: actual,
				detail: `Expected ${check.expected}, actual ${actual}`, fingerprint: `balance:${check.accountId}:${actual}`,
			}))
		}
		case 'statement_rule': {
			const { rows, violations, violatingRows, rawViolations } = await readStatementRule(db, check)
			const actual = { rows, violations, violatingRows }
			const passed = violations === 0 && rows >= (check.minRows ?? 0)
			const items: CheckItem[] = []
			if (!passed) {
				for (const violation of rawViolations) {
					items.push({
						...base,
						key: `${ruleKey}/row:${violation.sourceKey}`,
						sourceKey: violation.sourceKey,
						entryId: violation.entryId,
						sequence: violation.sequence,
						bankDate: violation.bankDate,
						description: violation.description,
						amount: violation.amount,
						counterparts: violation.counterparts,
						fingerprint: JSON.stringify([violation.amount, violation.counterparts]),
					})
				}
				if (rows < (check.minRows ?? 0) && items.length < MAX_CHECK_ITEMS) {
					items.push({
						...base,
						key: `${ruleKey}/min-rows`,
						detail: `${rows} rows matched; expected at least ${check.minRows}`,
						fingerprint: `min-rows:${rows}`,
					})
				}
			}
			return { checkKey: checkKeyName, severity, active: true, actual, passed, items }
		}
	}
}

async function evaluateMany(db: D1Database, scenarios: Scenario[], period?: ScenarioPeriod) {
	const reviewTasks: ReviewCheckTask[] = []
	for (const scenario of scenarios) {
		scenario.checks.forEach((check, index) => {
			if (!checkIsActive(check) || !isReviewKind(check.kind)) return
			reviewTasks.push({
				id: `${scenario.id}:${index}`,
				scenarioId: scenario.id,
				scenarioRevision: scenario.revision,
				checkKey: effectiveCheckKey(check, index),
				check: check as ReviewScenarioCheck,
			})
		})
	}
	let reviewResults = new Map<string, ReviewCheckOutcome>()
	if (reviewTasks.length) {
		const effectivePeriod = period ?? await resolveScenarioPeriod(db)
		reviewResults = await evaluateReviewBatch(db, reviewTasks, effectivePeriod)
	}
	const runs: ScenarioRun[] = []
	// One scenario at a time for non-review checks so Books with many scenarios stay within query limits.
	for (const scenario of scenarios) {
		const results = await Promise.all(scenario.checks.map(async (check, index) => ({
			check, ...await readCheck(db, scenario, check, index, reviewResults),
		})))
		runs.push({ scenario, passed: results.every(({ passed }) => passed), results })
	}
	return runs
}

type ScenarioCheckResult = { check: ScenarioCheck } & Awaited<ReturnType<typeof readCheck>>
export type ScenarioRun = { scenario: Scenario; passed: boolean; results: ScenarioCheckResult[] }

/**
 * Validates and previews added or changed checks of a scenario revision
 * without writing to the database.
 */
async function dryRunScenario(db: D1Database, input: z.infer<typeof upsertAccountingScenarioSchema>) {
	const existingRow = await getScenario(db, input.id)
	const existing = existingRow ? definition(existingRow) : null
	const currentRevision = existing?.revision ?? 0
	if (input.expectedRevision !== currentRevision) {
		throw new LedgerError('The scenario or its access changed. Read its current revision before saving.', 409)
	}
	const nextRevision = currentRevision + 1
	const existingByKey = new Map<string, string>()
	if (existing) {
		existing.checks.forEach((check, index) => {
			existingByKey.set(effectiveCheckKey(check, index), JSON.stringify(check))
		})
	}
	const changedChecks = input.checks.flatMap((check, index) => {
		const key = effectiveCheckKey(check, index)
		const unchanged = existingByKey.get(key) === JSON.stringify(check)
		return unchanged || !checkIsActive(check) ? [] : [{ check, index, key }]
	})

	const books = await currentBooks(db)
	const today = dayIn(books?.timeZone ?? 'UTC')
	const statementWindow = { from: subtractMonthsIso(today, 12), to: today }

	const reviewChanges = changedChecks.filter(({ check }) => isReviewKind(check.kind))
	let lastClosedPeriod: ScenarioPeriod | null = null
	let openPeriod: ScenarioPeriod | null = null
	let lastClosedResults = new Map<string, ReviewCheckOutcome>()
	let openResults = new Map<string, ReviewCheckOutcome>()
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
			id: `${input.id}:${index}`,
			scenarioId: input.id,
			scenarioRevision: nextRevision,
			checkKey: key,
			check: check as ReviewScenarioCheck,
		}))
		const [closedRes, openRes] = await Promise.all([
			lastClosedPeriod ? evaluateReviewBatch(db, tasks, lastClosedPeriod) : Promise.resolve(new Map<string, ReviewCheckOutcome>()),
			evaluateReviewBatch(db, tasks, openPeriod),
		])
		lastClosedResults = closedRes
		openResults = openRes
	}

	const { results: otherScenarios } = changedChecks.some(({ check }) => check.kind === 'statement_rule' && check.code)
		? await db.prepare(`
			SELECT id, checks FROM accounting_scenarios
			WHERE id != ?1 AND instr(checks, '"statement_rule"') > 0 ORDER BY id
		`).bind(input.id).all<Pick<StoredScenario, 'id' | 'checks'>>()
		: { results: [] as Pick<StoredScenario, 'id' | 'checks'>[] }
	const allCodingRules = [
		...otherScenarios.flatMap(({ id, checks: data }) =>
			checks.parse(JSON.parse(data)).flatMap((check, idx) =>
				check.kind === 'statement_rule' && checkIsActive(check) && check.code
					? [{ rule: `${id}/${effectiveCheckKey(check, idx)}`, accounts: new Set(statementRuleAccounts(check)), check }]
					: [])),
		...input.checks.flatMap((check, idx) =>
			check.kind === 'statement_rule' && checkIsActive(check) && check.code
				? [{ rule: `${input.id}/${effectiveCheckKey(check, idx)}`, accounts: new Set(statementRuleAccounts(check)), check }]
				: []),
	]

	const previews = []
	for (const { check, index, key } of changedChecks) {
		const severity = checkSeverity(check)
		if (check.kind === 'statement_rule') {
			const result = await readStatementRule(db, check, statementWindow)
			let codingPreview: { wouldCode: number; overlappingCodingRules: { rule: string; priority: number; matchedRows: number }[] } | undefined
			if (check.code) {
				const selfRule = `${input.id}/${key}`
				const checkAccountsList = statementRuleAccounts(check)
				const { results: sampleRows } = await db.prepare(`
					SELECT row.account_id AS accountId, row.bank_date AS bankDate, row.description, row.amount
					FROM bank_import_rows AS row
					WHERE row.account_id IN (SELECT value FROM json_each(?1))
						AND row.bank_date >= ?2 AND row.bank_date <= ?3
						AND NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = row.source_key)
						AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates AS dup WHERE dup.source_key = row.source_key)
						AND NOT EXISTS (SELECT 1 FROM journal_entries AS rev WHERE rev.reverses_entry_id = row.journal_entry_id AND rev.posted = 1)
				`).bind(JSON.stringify(checkAccountsList), statementWindow.from, statementWindow.to)
					.all<{ accountId: string; bankDate: string; description: string; amount: string }>()
				const matchedSample = sampleRows.filter((r) => matchStatementRow(check.match, { ...r, source: 'csv' }))
				const overlappingCodingRules = allCodingRules
					.filter((other) => other.rule !== selfRule)
					.flatMap((other) => {
						const overlapCount = matchedSample.filter((r) =>
							other.accounts.has(r.accountId) && matchStatementRow(other.check.match, { ...r, source: 'csv' })).length
						return overlapCount > 0 ? [{ rule: other.rule, priority: other.check.code!.priority ?? 100, matchedRows: overlapCount }] : []
					})
				codingPreview = { wouldCode: result.rows, overlappingCodingRules }
			}
			previews.push({
				checkKey: key,
				kind: check.kind,
				severity,
				window: statementWindow,
				matchedRows: result.rows,
				destinations: result.destinations,
				violations: result.violations,
				violatingRows: result.violatingRows,
				...(codingPreview ?? {}),
			})
		} else if (isReviewKind(check.kind)) {
			const taskId = `${input.id}:${index}`
			const closedOutcome = lastClosedPeriod ? lastClosedResults.get(taskId) : null
			const openOutcome = openResults.get(taskId)
			previews.push({
				checkKey: key,
				kind: check.kind,
				severity,
				lastClosedPeriod: lastClosedPeriod && closedOutcome
					? { period: lastClosedPeriod, passed: closedOutcome.passed, items: closedOutcome.items, actual: closedOutcome.actual }
					: null,
				openPeriod: openPeriod && openOutcome
					? { period: openPeriod, passed: openOutcome.passed, items: openOutcome.items, actual: openOutcome.actual }
					: null,
			})
		} else {
			const fakeScenario: Scenario = {
				id: input.id, title: input.title, tags: input.tags ?? [], checks: input.checks,
				revision: nextRevision, updatedAt: new Date().toISOString(), updatedBy: currentActor().id,
				...(input.rule ? { rule: input.rule } : {}),
				...(input.rationale ? { rationale: input.rationale } : {}),
				...(input.confirmedBy ? { confirmedBy: input.confirmedBy } : {}),
				...(input.confirmedOn ? { confirmedOn: input.confirmedOn } : {}),
			}
			const result = await readCheck(db, fakeScenario, check, index, new Map())
			previews.push({
				checkKey: key,
				kind: check.kind,
				severity,
				passed: result.passed,
				actual: result.actual,
				items: result.items,
			})
		}
	}

	return {
		dryRun: true as const,
		id: input.id,
		title: input.title,
		revision: nextRevision,
		changedChecks: previews,
	}
}

/** What started a recorded run: a scenario tool, a close, a statement import, or a person on the Scenarios page. */
export type RunStart = 'mcp' | 'close' | 'import' | 'browser'

/**
 * The statements that record runs for the grant of the request. With
 * `closeId`, a run is recorded only when that close is in the Books, so the
 * statements go in the batch of the close.
 */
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
		if (error instanceof Error && error.message.includes('scenario_run_actor_invalid')) {
			throw new LedgerError('Your access cannot record a scenario run.', 403)
		}
		throw error
	}
}

/** Checks one scenario against the Books and records the run. */
export async function runAccountingScenario(db: D1Database, { id, periodEnd }: z.infer<typeof runAccountingScenarioSchema>, startedBy: RunStart = 'mcp') {
	const stored = await getScenario(db, id)
	if (!stored) throw new LedgerError('Accounting scenario not found.', 404)
	const period = periodEnd ? await resolveScenarioPeriod(db, periodEnd) : undefined
	const [run] = await evaluateMany(db, [definition(stored)], period)
	const ranAt = new Date().toISOString()
	await saveRuns(db, [run!], startedBy, ranAt)
	return { ...run!, ranAt, ...(period ? { period } : {}) }
}

/**
 * Checks each custom scenario against the Books, in the order of the IDs, and
 * writes nothing. With `ids`, only those scenarios. The scenarios page and
 * the review of a close read it.
 */
export async function checkAccountingScenarios(db: D1Database, ids?: string[], period?: ScenarioPeriod) {
	const { results } = ids
		? await db.prepare(`SELECT ${fields} FROM accounting_scenarios WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`)
			.bind(JSON.stringify(ids)).all<StoredScenario>()
		: await db.prepare(`SELECT ${fields} FROM accounting_scenarios ORDER BY id`).all<StoredScenario>()
	return evaluateMany(db, results.map(definition), period)
}

/** A short account of runs: each scenario with its result and the checks that failed. */
export function summarizeRuns(runs: ScenarioRun[], ranAt: string) {
	return {
		ranAt,
		scenarioCount: runs.length,
		passedCount: runs.filter(({ passed }) => passed).length,
		failedScenarioIds: runs.filter(({ passed }) => !passed).map(({ scenario }) => scenario.id),
		scenarios: runs.map(({ scenario, passed, results }) => ({
			id: scenario.id,
			title: scenario.title,
			revision: scenario.revision,
			passed,
			failedChecks: results.flatMap(({ check, checkKey: key, severity, actual, passed: checkPassed, items }, index) => checkPassed ? [] : [{
				index, key, severity, kind: check.kind, ...(check.label ? { label: check.label } : {}),
				...('expected' in check ? { expected: check.expected } : {}), actual, ...(items.length ? { items } : {}),
			}]),
		})),
	}
}

/** Checks each custom scenario against the Books, or those of `ids`, and records each run with the grant of the request. */
export async function recordAccountingScenarios(db: D1Database, startedBy: RunStart, ids?: string[], period?: ScenarioPeriod) {
	const runs = await checkAccountingScenarios(db, ids, period)
	const ranAt = new Date().toISOString()
	await saveRuns(db, runs, startedBy, ranAt)
	return { runs, ranAt }
}

/** Checks each custom scenario against the Books and records each run. */
export async function runAccountingScenarios(db: D1Database, startedBy: RunStart = 'mcp', ids?: string[], periodEnd?: string) {
	const period = periodEnd ? await resolveScenarioPeriod(db, periodEnd) : undefined
	const { runs, ranAt } = await recordAccountingScenarios(db, startedBy, ids, period)
	return summarizeRuns(runs, ranAt)
}

/** The active statement rules of the scenarios for one statement account, for the importer. */
export async function statementRules(db: D1Database, account: string) {
	const { results } = await db.prepare(`
		SELECT id, title, revision, checks FROM accounting_scenarios WHERE instr(checks, '"statement_rule"') > 0 ORDER BY id
	`).all<Pick<StoredScenario, 'id' | 'title' | 'revision' | 'checks'>>()
	return results.flatMap(({ id, title, revision, checks: data }) => checks.parse(JSON.parse(data))
		.flatMap((check, index) => check.kind === 'statement_rule' && checkIsActive(check) && statementRuleAccounts(check).includes(account)
			? [{
				scenarioId: id, title, revision, checkKey: effectiveCheckKey(check, index), check,
				allowedAccountIds: statementRuleAllowedAccounts(check),
			}]
			: []))
}

/** The parts of a definition that a revision can change, in the order that the page names them. */
const definitionParts = ['title', 'rule', 'rationale', 'confirmedBy', 'confirmedOn', 'tags', 'checks'] as const

/**
 * The revisions of a scenario, latest first, each with the parts that it
 * changed, and its latest recorded runs. A scenario saved before the revision
 * table has its revisions from the migration on.
 */
export async function readScenarioHistory(db: D1Database, id: string) {
	const [revisions, runs] = await db.batch<Record<string, unknown>>([
		db.prepare(`
			SELECT revision.revision, revision.definition, revision.saved_at AS savedAt,
				(SELECT name FROM access_grants WHERE id = revision.saved_by) AS savedBy
			FROM accounting_scenario_revisions AS revision WHERE revision.scenario_id = ? ORDER BY revision.revision DESC LIMIT 101
		`).bind(id),
		db.prepare(`
			SELECT run.revision, run.ran_at AS ranAt, run.started_by AS startedBy, run.passed,
				(SELECT name FROM access_grants WHERE id = run.ran_by) AS ranBy,
				(SELECT COUNT(*) FROM json_each(run.results) WHERE json_extract(value, '$.passed') = 0) AS failedChecks
			FROM accounting_scenario_runs AS run WHERE run.scenario_id = ? ORDER BY run.id DESC LIMIT 20
		`).bind(id),
	])
	const rows = revisions!.results as { revision: number; definition: string; savedAt: string; savedBy: string | null }[]
	const parts = (row: { definition: string }) => JSON.parse(row.definition) as Record<string, unknown>
	return {
		revisions: rows.slice(0, 100).map((row, index) => {
			const earlier = rows[index + 1]
			const [now, before] = [parts(row), earlier ? parts(earlier) : null]
			return {
				revision: row.revision,
				savedAt: row.savedAt,
				savedBy: row.savedBy ?? 'Unknown access',
				// The first revision that the table holds has no revision to compare with.
				changed: before && earlier.revision === row.revision - 1
					? definitionParts.filter((part) => JSON.stringify(now[part] ?? null) !== JSON.stringify(before[part] ?? null))
					: null,
			}
		}),
		runs: (runs!.results as { revision: number; ranAt: string; startedBy: RunStart; passed: number; ranBy: string | null; failedChecks: number }[])
			.map((run) => ({ ...run, passed: run.passed === 1, ranBy: run.ranBy ?? 'Unknown access' })),
	}
}

/** The name of each grant that saved one of the scenarios. */
export async function scenarioGrantNames(db: D1Database) {
	const { results } = await db.prepare(`
		SELECT id, name FROM access_grants WHERE id IN (SELECT updated_by FROM accounting_scenarios)
	`).all<{ id: string; name: string }>()
	return new Map(results.map(({ id, name }) => [id, name]))
}
