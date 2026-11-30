import { z } from 'zod'
import { currentActor } from './actor'
import {
	LedgerError,
	balanceSheetSchema,
	basisSchema,
	getBalanceSheet,
	getJournalEntry,
	getJournalEntrySchema,
	getProfitAndLoss,
	profitAndLossSchema,
} from './core'

const scenarioId = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const amount = z.string().regex(/^(0|-?[1-9][0-9]{0,39})$/, 'Use an exact integer string in minor units.')
const line = z.strictObject({ accountId: z.string().trim().min(1).max(160), amount })

const scenarioCheck = z.discriminatedUnion('kind', [
	profitAndLossSchema.extend({
		kind: z.literal('profit_and_loss'),
		metric: z.enum(['revenue', 'expenses', 'netProfit']),
		expected: amount,
		basis: basisSchema.optional(),
	}).strict().refine(({ from, to }) => from <= to, 'Use an end date on or after the start date.'),
	balanceSheetSchema.extend({
		kind: z.literal('balance_sheet'),
		metric: z.enum(['assets', 'liabilities', 'equity', 'retainedEarnings', 'currentYearEarnings']),
		expected: amount,
		basis: basisSchema.optional(),
	}).strict(),
	getJournalEntrySchema.extend({
		kind: z.literal('journal_entry'),
		expected: z.strictObject({ postingDate: z.iso.date(), lines: z.array(line).min(2).max(200) }),
	}).strict(),
])

const checks = z.array(scenarioCheck).min(1).max(20)
export const upsertAccountingScenarioSchema = z.strictObject({
	id: scenarioId,
	title: z.string().trim().min(1).max(160),
	checks,
	expectedRevision: z.number().int().min(0).safe().default(0),
})
export const runAccountingScenarioSchema = z.strictObject({ id: scenarioId })
export const listAccountingScenariosSchema = z.strictObject({
	after: scenarioId.optional(),
	limit: z.number().int().min(1).max(50).default(20),
})

type StoredScenario = {
	id: string
	title: string
	checks: string
	revision: number
	updatedAt: string
	updatedBy: string
}

const fields = 'id, title, checks, revision, updated_at AS updatedAt, updated_by AS updatedBy'
const maySave = `EXISTS (
	SELECT 1 FROM access_grants WHERE id = ? AND revoked_at IS NULL AND role IN ('accountant', 'owner')
)`

function definition({ checks: data, ...row }: StoredScenario) {
	return { ...row, checks: checks.parse(JSON.parse(data)) }
}

function getScenario(db: D1Database, id: string) {
	return db.prepare(`SELECT ${fields} FROM accounting_scenarios WHERE id = ?`).bind(id).first<StoredScenario>()
}

export async function upsertAccountingScenario(
	db: D1Database, { id, title, checks: assertions, expectedRevision }: z.infer<typeof upsertAccountingScenarioSchema>,
) {
	const data = JSON.stringify(assertions)
	const actor = currentActor().id
	const now = new Date().toISOString()
	const change = expectedRevision === 0
		? db.prepare(`
			INSERT INTO accounting_scenarios (id, title, checks, revision, updated_at, updated_by)
			SELECT ?, ?, ?, 1, ?, ? WHERE ${maySave}
			ON CONFLICT(id) DO NOTHING RETURNING ${fields}
		`).bind(id, title, data, now, actor, actor)
		: db.prepare(`
			UPDATE accounting_scenarios SET title = ?, checks = ?, revision = revision + 1, updated_at = ?, updated_by = ?
			WHERE id = ? AND revision = ? AND (title != ? OR checks != ?) AND ${maySave}
			RETURNING ${fields}
		`).bind(title, data, now, actor, id, expectedRevision, title, data, actor)
	const saved = await change.first<StoredScenario>()
	if (saved) return definition(saved)

	const existing = await getScenario(db, id)
	if (existing?.title === title && existing.checks === data) return definition(existing)
	throw new LedgerError('The scenario or its access changed. Read its current revision before saving.', 409)
}

export async function listAccountingScenarios(
	db: D1Database, { after, limit }: z.infer<typeof listAccountingScenariosSchema>,
) {
	const { results } = await db.prepare(`
		SELECT id, title, revision, updated_at AS updatedAt
		FROM accounting_scenarios WHERE id > ? ORDER BY id LIMIT ?
	`).bind(after ?? '', limit + 1).all<Omit<StoredScenario, 'checks' | 'updatedBy'>>()
	const scenarios = results.slice(0, limit)
	return { scenarios, nextAfter: results.length > limit ? scenarios.at(-1)?.id : null }
}

async function readActual(db: D1Database, check: z.infer<typeof scenarioCheck>) {
	switch (check.kind) {
		case 'profit_and_loss':
			return (await getProfitAndLoss(db, check))[check.metric]
		case 'balance_sheet':
			return (await getBalanceSheet(db, check))[check.metric]
		case 'journal_entry': {
			try {
				const entry = await getJournalEntry(db, check.entryId)
				return { postingDate: entry.postingDate, lines: entry.lines.map(({ accountId, amount }) => ({ accountId, amount })) }
			} catch (error) {
				if (error instanceof LedgerError && error.status === 404) return null
				throw error
			}
		}
	}
}

export async function runAccountingScenario(db: D1Database, { id }: z.infer<typeof runAccountingScenarioSchema>) {
	const stored = await getScenario(db, id)
	if (!stored) throw new LedgerError('Accounting scenario not found.', 404)
	const scenario = definition(stored)
	const results = await Promise.all(scenario.checks.map(async (check) => {
		const actual = await readActual(db, check)
		return { check, actual, passed: JSON.stringify(check.expected) === JSON.stringify(actual) }
	}))
	return { scenario, passed: results.every(({ passed }) => passed), results }
}
