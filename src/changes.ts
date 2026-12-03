import { z } from 'zod'
import { currentActor } from './actor'
import { checkDateRange } from './core'
import { decodeJsonCursor, encodeJsonCursor, identifier, isoDate, LedgerError, orderedJson, sameJson } from './shared'

export { orderedJson }

/**
 * Audit change log for non-posting records (migrations/0002_change_log.sql).
 * Writes include `changeStatement` in the same D1 batch as the record update.
 */

export const entityTypes = ['contact', 'invoice', 'bill', 'books', 'accounting_scenario'] as const
type EntityType = (typeof entityTypes)[number]
type Action = 'create' | 'update' | 'delete' | 'configure'
type Values = Record<string, unknown>

/** The id of the Books in the change log. The Books have one settings row. */
export const booksEntityId = 'books'

/** The old and new values of each top-level field that differs. A missing field is null. */
export function diff(before: Values, after: Values) {
	const changed = { before: {} as Values, after: {} as Values }
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (sameJson(before[key], after[key])) continue
		changed.before[key] = orderedJson(before[key])
		changed.after[key] = orderedJson(after[key])
	}
	return changed
}

/** Diffs two keyed collections; added items have null before, removed items have null after. */
export function diffByKey<Item>(before: Item[], after: Item[], key: (item: Item) => string) {
	const old = new Map(before.map((item) => [key(item), item]))
	const next = new Map(after.map((item) => [key(item), item]))
	const changed = { before: {} as Values, after: {} as Values }
	for (const id of new Set([...old.keys(), ...next.keys()])) {
		if (sameJson(old.get(id), next.get(id))) continue
		changed.before[id] = orderedJson(old.get(id))
		changed.after[id] = orderedJson(next.get(id))
	}
	return changed
}

export const isEmpty = (values: Values) => Object.keys(values).length === 0

/**
 * The insert of one change record by the actor of the request. With
 * `unchanged`, the record keeps its new values only while the SQL expression
 * still equals the value that the Worker read. Otherwise the change_has_after
 * check of the table stops the batch, so `before` is never stale.
 */
export function changeStatement(
	db: D1Database,
	change: { entityType: EntityType; entityId: string; action: Action; before: Values | null; after: Values | null },
	unchanged?: { sql: string; value: string },
) {
	const after = change.after === null ? null : JSON.stringify(orderedJson(change.after))
	return db.prepare(`
		INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after)
		VALUES (?, ?, ?, ?, ?, ?, ${unchanged ? `CASE WHEN (${unchanged.sql}) IS ? THEN ? END` : '?'})
	`).bind(
		new Date().toISOString(), currentActor().id, change.entityType, change.entityId, change.action,
		change.before === null ? null : JSON.stringify(orderedJson(change.before)),
		...(unchanged ? [unchanged.value, after] : [after]),
	)
}

export const listChangesSchema = z.strictObject({
	entityType: z.enum(entityTypes).optional(),
	entityId: identifier.optional(),
	grantId: identifier.optional(),
	/** The first and the last day of the range, inclusive, in UTC. */
	from: isoDate.optional(),
	to: isoDate.optional(),
	cursor: z.string().min(1).max(1000).optional(),
	limit: z.number().int().min(1).max(100).optional(),
})

const cursorSchema = z.object({
	id: z.number().int().positive(),
	entityType: z.enum(entityTypes).nullable(),
	entityId: identifier.nullable(),
	grantId: identifier.nullable(),
	from: isoDate.nullable(),
	to: isoDate.nullable(),
})

type ChangeRow = {
	id: number
	changedAt: string
	changedById: string
	changedByName: string
	entityType: EntityType
	entityId: string
	action: Action
	before: string | null
	after: string | null
}

const changeSelect = `
	SELECT change.id, change.changed_at AS changedAt, change.changed_by AS changedById, grant.name AS changedByName,
		change.entity_type AS entityType, change.entity_id AS entityId, change.action, change.before, change.after
	FROM change_log AS change JOIN access_grants AS grant ON grant.id = change.changed_by
`

function readChange({ changedById, changedByName, before, after, ...row }: ChangeRow) {
	return {
		...row,
		changedBy: { id: changedById, name: changedByName },
		before: before === null ? null : JSON.parse(before) as Values,
		after: after === null ? null : JSON.parse(after) as Values,
	}
}

export type Change = ReturnType<typeof readChange>

/** Each change to one record, first change first. */
export async function changesOf(db: D1Database, entityType: EntityType, entityId: string) {
	const { results } = await db.prepare(changeSelect + ' WHERE change.entity_type = ? AND change.entity_id = ? ORDER BY change.id')
		.bind(entityType, entityId).all<ChangeRow>()
	return results.map(readChange)
}

/** The change records by record, grant, and day, latest first. Use the returned cursor for the next page. */
export async function listChanges(db: D1Database, input: z.infer<typeof listChangesSchema>) {
	checkDateRange(input.from, input.to)
	const scope = {
		entityType: input.entityType ?? null,
		entityId: input.entityId ?? null,
		grantId: input.grantId ?? null,
		from: input.from ?? null,
		to: input.to ?? null,
	}
	let after: number | null = null
	if (input.cursor) {
		const cursor = decodeJsonCursor(input.cursor, cursorSchema)
		if (!cursor || Object.entries(scope).some(([key, value]) => Reflect.get(cursor, key) !== value)) {
			throw new LedgerError('The page cursor is invalid for these filters.')
		}
		after = cursor.id
	}
	const limit = input.limit ?? 50
	const { results } = await db.prepare(changeSelect + `
		WHERE (?1 IS NULL OR change.entity_type = ?1) AND (?2 IS NULL OR change.entity_id = ?2)
			AND (?3 IS NULL OR change.changed_by = ?3)
			AND (?4 IS NULL OR substr(change.changed_at, 1, 10) >= ?4) AND (?5 IS NULL OR substr(change.changed_at, 1, 10) <= ?5)
			AND (?6 IS NULL OR change.id < ?6)
		ORDER BY change.id DESC LIMIT ?7
	`).bind(scope.entityType, scope.entityId, scope.grantId, scope.from, scope.to, after, limit + 1).all<ChangeRow>()
	const changes = results.slice(0, limit).map(readChange)
	const last = changes.at(-1)
	return { changes, nextCursor: results.length > limit && last ? encodeJsonCursor({ ...scope, id: last.id }) : null }
}
