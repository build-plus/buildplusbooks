import { z } from 'zod'
import { currentActor } from './actor'
import { databaseError, LedgerError } from './core'

/**
 * Seals of the Journal: tamper evidence for the posted entries.
 *
 * The triggers of the database keep a posted entry as it is, for each write
 * through the Worker and each plain SQL statement. A person with direct
 * access to the D1 database can drop a trigger. A seal makes such a change
 * visible. It is the SHA-256 hash of a run of entries in the order of their
 * entry numbers:
 *
 *   hash(0) = the hash of the seal before, or the empty text
 *   hash(n) = SHA-256(hash(n - 1) + "\n" + the JSON of entry n)
 *
 * The hash of the seal is the hash of its last entry. The JSON of an entry
 * holds what is fixed at its posting: its number, ID, dates, memo, source,
 * Contact, the entry it reverses, the grant and the time of the posting,
 * and each line with its account, amount, and source. Coding is not in it:
 * coding can change, and each change has its own record.
 *
 * `verify_journal` computes each seal again. A changed, removed, or added
 * entry in a sealed run gives another hash. A person who also rewrites the
 * seals needs to drop their triggers too, and then the hash differs from
 * each copy outside the database: the result of `seal_journal`, and the
 * manifest of a year-end package.
 */

export const sealJournalSchema = z.strictObject({ note: z.string().trim().min(1).max(2000).optional() })
export const verifyJournalSchema = z.strictObject({})

/** The most entries that one seal covers. A call seals the next run, and `unsealedEntries` says what is left. */
const maxSealEntries = 20_000
const pageEntries = 1_000

type SealRow = {
	id: number
	fromSequence: number
	throughSequence: number
	previousHash: string | null
	hash: string
	sealedAt: string
	sealedById: string
	sealedByName: string
	note: string | null
}

const sealSelect = `
	SELECT seal.id, seal.from_sequence AS fromSequence, seal.through_sequence AS throughSequence,
		seal.previous_hash AS previousHash, seal.hash, seal.sealed_at AS sealedAt, seal.sealed_by AS sealedById,
		(SELECT name FROM access_grants WHERE id = seal.sealed_by) AS sealedByName, seal.note
	FROM journal_seals AS seal
`

function readSeal({ sealedById, sealedByName, ...row }: SealRow) {
	return { ...row, sealedBy: { id: sealedById, name: sealedByName } }
}

type LineRow = {
	sequence: number; id: string; postingDate: string; eventDate: string | null; memo: string | null; recordedAt: string
	sourceType: string | null; sourceId: string | null; contactId: string | null; reversesEntryId: string | null
	postedBy: string; idempotencyKey: string
	lineNumber: number; lineId: string; accountId: string; amount: string; lineSourceType: string | null; lineSourceId: string | null
}

async function sha256(text: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * The hash of the entries numbered `from` through `through`, chained from
 * `previous`, and the number of entries read. A gap in the entry numbers
 * reads as fewer entries.
 */
async function hashRun(db: D1Database, previous: string | null, from: number, through: number) {
	let hash = previous ?? ''
	let entries = 0
	for (let start = from; start <= through; start += pageEntries) {
		const { results } = await db.prepare(`
			SELECT entry.sequence, entry.id, entry.posting_date AS postingDate, entry.event_date AS eventDate, entry.memo,
				entry.recorded_at AS recordedAt, entry.source_type AS sourceType, entry.source_id AS sourceId,
				entry.contact_id AS contactId, entry.reverses_entry_id AS reversesEntryId, entry.posted_by AS postedBy,
				entry.idempotency_key AS idempotencyKey,
				line.line_number AS lineNumber, line.id AS lineId, line.account_id AS accountId, CAST(line.amount AS TEXT) AS amount,
				line.source_type AS lineSourceType, line.source_id AS lineSourceId
			FROM journal_entries AS entry JOIN journal_lines AS line ON line.entry_id = entry.id
			WHERE entry.posted = 1 AND entry.sequence BETWEEN ?1 AND ?2
			ORDER BY entry.sequence, line.line_number
		`).bind(start, Math.min(through, start + pageEntries - 1)).all<LineRow>()
		let index = 0
		while (index < results.length) {
			const head = results[index]
			const lines: unknown[] = []
			for (; index < results.length && results[index].sequence === head.sequence; index++) {
				const line = results[index]
				lines.push([line.lineNumber, line.lineId, line.accountId, line.amount, line.lineSourceType, line.lineSourceId])
			}
			// An array keeps the order of the fields, so the same entry gives the same text.
			const text = JSON.stringify([
				head.sequence, head.id, head.postingDate, head.eventDate, head.memo, head.recordedAt, head.sourceType, head.sourceId,
				head.contactId, head.reversesEntryId, head.postedBy, head.idempotencyKey, lines,
			])
			hash = await sha256(hash + '\n' + text)
			entries++
		}
	}
	return { hash, entries }
}

async function state(db: D1Database) {
	const row = await db.prepare(`
		SELECT (SELECT COALESCE(MAX(sequence), 0) FROM journal_entries WHERE posted = 1) AS lastSequence,
			(SELECT COALESCE(MAX(through_sequence), 0) FROM journal_seals) AS sealedThrough
	`).first<{ lastSequence: number; sealedThrough: number }>()
	return row ?? { lastSequence: 0, sealedThrough: 0 }
}

/** The latest seal, or null when the Journal has none. */
export async function latestSeal(db: D1Database) {
	const row = await db.prepare(sealSelect + ' ORDER BY seal.through_sequence DESC LIMIT 1').first<SealRow>()
	return row ? readSeal(row) : null
}

/**
 * Seals the entries after the latest seal, at most 20,000 in one call. With
 * no entry to seal, it returns the latest seal and writes nothing. Keep the
 * returned hash outside the Books.
 */
export async function sealJournal(db: D1Database, input: z.infer<typeof sealJournalSchema> = {}) {
	const { lastSequence, sealedThrough } = await state(db)
	const previous = await latestSeal(db)
	if (lastSequence <= sealedThrough) {
		return { sealed: false, seal: previous, sealedThrough, lastEntryNumber: lastSequence, unsealedEntries: 0 }
	}
	const from = sealedThrough + 1
	const through = Math.min(lastSequence, sealedThrough + maxSealEntries)
	const { hash, entries } = await hashRun(db, previous?.hash ?? null, from, through)
	if (entries !== through - from + 1) {
		throw new LedgerError(`The Journal has ${entries} entries numbered ${from} to ${through}. An entry is missing, so the run cannot be sealed. Run verify_journal.`, 409)
	}
	try {
		await db.prepare(`
			INSERT INTO journal_seals (from_sequence, through_sequence, previous_hash, hash, sealed_at, sealed_by, note)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).bind(from, through, previous?.hash ?? null, hash, new Date().toISOString(), currentActor().id, input.note ?? null).run()
	} catch (error) {
		const message = error instanceof Error ? error.message : ''
		if (/journal_seal_not_latest|journal_seals\.through_sequence/.test(message)) {
			throw new LedgerError('Another seal was added at the same time. Run seal_journal again.', 409)
		}
		if (message.includes('journal_seal_actor_invalid')) throw new LedgerError('Your access cannot seal the Journal.', 403)
		await databaseError(db, error)
	}
	return { sealed: true, seal: await latestSeal(db), sealedThrough: through, lastEntryNumber: lastSequence, unsealedEntries: lastSequence - through }
}

/**
 * Computes each seal again from the entries and compares it with the stored
 * hash. `verified` is true when each seal matches and the seals follow each
 * other with no gap. The entries after the latest seal are not covered.
 */
export async function verifyJournal(db: D1Database) {
	const [{ lastSequence, sealedThrough }, { results }] = await Promise.all([
		state(db),
		db.prepare(sealSelect + ' ORDER BY seal.through_sequence').all<SealRow>(),
	])
	const failures: { sealId: number; fromSequence: number; throughSequence: number; reason: string }[] = []
	let previousHash: string | null = null
	let next = 1
	for (const row of results) {
		const fail = (reason: string) => failures.push({ sealId: row.id, fromSequence: row.fromSequence, throughSequence: row.throughSequence, reason })
		if (row.fromSequence !== next || row.previousHash !== previousHash) fail('The seal does not follow the seal before it.')
		// Each seal is computed from the stored hash before it, so one changed run fails one seal.
		const { hash, entries } = await hashRun(db, row.previousHash, row.fromSequence, row.throughSequence)
		if (entries !== row.throughSequence - row.fromSequence + 1) fail(`The run has ${entries} entries. An entry is missing.`)
		else if (hash !== row.hash) fail('An entry of the run differs from the entry that was sealed.')
		previousHash = row.hash
		next = row.throughSequence + 1
	}
	const latest = results.at(-1)
	return {
		verified: failures.length === 0,
		seals: results.length,
		sealedThrough,
		lastEntryNumber: lastSequence,
		unsealedEntries: lastSequence - sealedThrough,
		latestSeal: latest ? readSeal(latest) : null,
		failures,
	}
}
