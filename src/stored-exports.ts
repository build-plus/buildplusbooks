import { z } from 'zod'
import { type Actor, currentActor } from './actor'
import { currentBooks, LedgerError } from './core'
import { type exportCsvSchema, fiscalYearRange, mayReadTaxIds, type yearEndPackageSchema } from './exports'
import { hex, shortText } from './shared'
import { grantNameSql } from './sql'
import { documentStatements, downloadUrl, newId, objectKey, requireBucket } from './storage'

/**
 * Stored exports. An export is kept as a document when the Books cannot
 * change under it: its last date is on or before the closed-through date.
 * The first request builds it, streams it to its reader, and stores it. Each
 * later request for the same export under the same close reads the bucket
 * and no Journal. A reopen does not delete: the row stays with its close, and
 * a request after the next close builds a new one, so the Books can show the
 * package that a preparer got and the one after a late correction.
 *
 * A package with tax IDs is never stored: a stored copy would hold in clear
 * text what D1 keeps encrypted.
 */

export type ExportRequest =
	| { kind: 'csv'; input: z.infer<typeof exportCsvSchema> }
	| { kind: 'year_end'; input: z.infer<typeof yearEndPackageSchema> }

/** An export that can be stored: its request as a key, and the close that it is built under. */
export type ExportTarget = { kind: 'csv' | 'year_end'; request: string; basis: 'accrual' | 'cash'; lastDate: string; firstDate: string | null; closeId: string }

/** A build that wrote no row for this long has ended without a result. */
const buildMinutes = 10
/** The Worker writes the count of the rows each time this many more are written. */
const progressRows = 5_000
/** The part size of a multipart upload to R2: each part but the last has this size. */
export const partBytes = 5 * 1024 * 1024

/**
 * The stored form of an export request, or null when the export is not
 * stored: its last date is in an open period, it has no fixed last date, or
 * it is a package with tax IDs.
 */
export async function exportTarget(db: D1Database, request: ExportRequest, actor: Actor): Promise<ExportTarget | null> {
	const books = await currentBooks(db)
	if (!books) return null
	let target: Omit<ExportTarget, 'closeId'>
	if (request.kind === 'csv') {
		const { report, from, to, asOf, basis = 'accrual' } = request.input
		// An aging report with no date is as of today, which is never closed.
		const lastDate = to ?? asOf
		if (!lastDate) return null
		target = { kind: 'csv', request: JSON.stringify({ kind: 'csv', report, from, to, asOf, basis }), basis, lastDate, firstDate: from ?? null }
	} else {
		// An owner or an accountant gets the tax IDs in the package, so it builds each time.
		if (mayReadTaxIds(actor)) return null
		const { fiscalYear, threshold } = request.input
		const basis = request.input.basis ?? books.reportBasis ?? 'accrual'
		const range = fiscalYearRange(fiscalYear, books.fiscalYearStartMonth)
		target = { kind: 'year_end', request: JSON.stringify({ kind: 'year_end', fiscalYear, threshold, basis }), basis, lastDate: range.to, firstDate: range.from }
	}
	// The earliest close that covers the last date. It stays while the periods after it reopen.
	const close = await db.prepare(`
		SELECT id FROM period_closes WHERE reopened_at IS NULL AND period_end >= ? ORDER BY period_end LIMIT 1
	`).bind(target.lastDate).first<{ id: string }>()
	return close ? { ...target, closeId: close.id } : null
}

type StoredExportRow = {
	id: string; kind: 'csv' | 'year_end'; request: string; basis: string; lastDate: string; closeId: string
	periodEnd: string; closeReopenedAt: string | null; fileName: string; status: 'building' | 'stored' | 'failed'
	journalLines: number; rowsWritten: number; documentId: string | null; sha256: string | null; size: number | null
	purgedAt: string | null; failure: string | null; startedAt: string; startedById: string; startedByName: string | null
	finishedAt: string | null
}

const storedExportSelect = `
	SELECT stored.id, stored.kind, stored.request, stored.basis, stored.last_date AS lastDate, stored.close_id AS closeId,
		close.period_end AS periodEnd, close.reopened_at AS closeReopenedAt, stored.file_name AS fileName, stored.status,
		stored.journal_lines AS journalLines, stored.rows_written AS rowsWritten, stored.document_id AS documentId,
		doc.sha256, doc.size, doc.purged_at AS purgedAt, stored.failure, stored.started_at AS startedAt,
		stored.started_by AS startedById, ${grantNameSql('stored.started_by')} AS startedByName,
		stored.finished_at AS finishedAt
	FROM stored_exports AS stored
	JOIN period_closes AS close ON close.id = stored.close_id
	LEFT JOIN documents AS doc ON doc.id = stored.document_id
`

function readStoredExport(row: StoredExportRow) {
	const { request, closeId, periodEnd, closeReopenedAt, startedById, startedByName, sha256, size, purgedAt, ...rest } = row
	const parameters = JSON.parse(request) as Record<string, unknown>
	// The Journal and the general ledger write a row for each line, and the package writes each line twice.
	const expectedRows = row.kind === 'year_end' ? row.journalLines * 2
		: parameters.report === 'journal' || parameters.report === 'general-ledger' ? row.journalLines : null
	return {
		...rest,
		parameters,
		/** The close that the export was built under. After a reopen, the next close gets a new export. */
		close: { id: closeId, periodEnd, reopenedAt: closeReopenedAt },
		expectedRows,
		document: row.documentId ? { id: row.documentId, sha256, size, purged: Boolean(purgedAt) } : null,
		startedBy: { id: startedById, name: startedByName },
	}
}

export type StoredExport = ReturnType<typeof readStoredExport>

/**
 * The build or the stored copy of a target, or null. A build that started
 * long ago and wrote no result is marked failed, so the next request builds.
 */
export async function currentStoredExport(db: D1Database, target: ExportTarget) {
	const read = () => db.prepare(storedExportSelect + " WHERE stored.request = ? AND stored.close_id = ? AND stored.status != 'failed'")
		.bind(target.request, target.closeId).first<StoredExportRow>()
	let row = await read()
	if (row?.status === 'building' && Date.parse(row.startedAt) < Date.now() - buildMinutes * 60_000) {
		await db.prepare(`
			UPDATE stored_exports SET status = 'failed', failure = 'The build ended with no result.', finished_at = ?1
			WHERE id = ?2 AND status = 'building'
		`).bind(new Date().toISOString(), row.id).run()
		row = await read()
	}
	return row ? readStoredExport(row) : null
}

/**
 * Collects the bytes of a file of unknown length and stores them at the key
 * of their hash. A file below one part is put in one call. A larger file
 * goes to a multipart upload at a temporary key as it comes, and moves to
 * its key when its hash is known. It holds one part in memory.
 */
export class ObjectCollector {
	private chunks: Uint8Array[] = []
	private buffered = 0
	private size = 0
	private readonly digest = new crypto.DigestStream('SHA-256')
	private readonly digestWriter = this.digest.getWriter()
	private multipart: R2MultipartUpload | null = null
	private readonly parts: R2UploadedPart[] = []

	constructor(
		private readonly bucket: R2Bucket, private readonly temporaryKey: string, private readonly contentType: string,
		private readonly partSize = partBytes,
	) {}

	async write(bytes: Uint8Array) {
		await this.digestWriter.write(bytes)
		this.chunks.push(bytes)
		this.buffered += bytes.length
		this.size += bytes.length
		while (this.buffered >= this.partSize) await this.flush(this.partSize)
	}

	/** The first `length` bytes that wait, as one array. */
	private take(length: number) {
		const part = new Uint8Array(length)
		let filled = 0
		while (filled < length) {
			const chunk = this.chunks[0]!
			const use = Math.min(chunk.length, length - filled)
			part.set(chunk.subarray(0, use), filled)
			filled += use
			if (use === chunk.length) this.chunks.shift()
			else this.chunks[0] = chunk.subarray(use)
		}
		this.buffered -= length
		return part
	}

	private async flush(length: number) {
		this.multipart ??= await this.bucket.createMultipartUpload(this.temporaryKey, { httpMetadata: { contentType: this.contentType } })
		this.parts.push(await this.multipart.uploadPart(this.parts.length + 1, this.take(length)))
	}

	/** Stores the file at `sha256/<hash>`. The bucket checks the hash of what it stores. */
	async finish() {
		await this.digestWriter.close()
		const sha256 = hex(await this.digest.digest)
		const options = { sha256, httpMetadata: { contentType: this.contentType } }
		if (!this.multipart) {
			await this.bucket.put(objectKey(sha256), this.take(this.buffered), options)
			return { sha256, size: this.size }
		}
		if (this.buffered) await this.flush(this.buffered)
		await this.multipart.complete(this.parts)
		this.multipart = null
		const whole = await this.bucket.get(this.temporaryKey)
		if (!whole) throw new Error('The parts of the export are missing from the bucket.')
		// A put takes a stream of a known length.
		const fixed = new FixedLengthStream(this.size)
		await Promise.all([this.bucket.put(objectKey(sha256), fixed.readable, options), whole.body.pipeTo(fixed.writable)])
		// The temporary object is no document: the file is now at its key.
		await this.bucket.delete(this.temporaryKey)
		return { sha256, size: this.size }
	}

	async abort() {
		await this.multipart?.abort().catch(() => {})
	}
}

/** The build of a stored export: the bytes go to the bucket as they go to the first reader. */
export class ExportBuild {
	private readonly collector: ObjectCollector
	private rowsWritten = 0
	private reported = 0

	constructor(
		private readonly db: D1Database, bucket: R2Bucket, readonly id: string,
		private readonly file: { fileName: string; contentType: string },
	) {
		this.collector = new ObjectCollector(bucket, 'building/' + id, file.contentType)
	}

	write(bytes: Uint8Array) {
		return this.collector.write(bytes)
	}

	/** Counts the rows of a part of text, and writes the count now and then for the readers of the progress. */
	async rows(text: string) {
		for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) this.rowsWritten++
		if (this.rowsWritten - this.reported < progressRows) return
		this.reported = this.rowsWritten
		await this.db.prepare("UPDATE stored_exports SET rows_written = ?1 WHERE id = ?2 AND status = 'building'").bind(this.rowsWritten, this.id).run()
	}

	/** Stores the file and records its document as the current actor. */
	async store() {
		const { sha256, size } = await this.collector.finish()
		await this.db.batch([
			...await documentStatements(this.db, { sha256, size, kind: 'export', ...this.file }, [{ type: 'export', id: this.id }]),
			this.db.prepare(`
				UPDATE stored_exports SET status = 'stored', document_id = (SELECT id FROM documents WHERE sha256 = ?1),
					rows_written = ?2, finished_at = ?3
				WHERE id = ?4 AND status = 'building'
			`).bind(sha256, this.rowsWritten, new Date().toISOString(), this.id),
		])
	}

	async fail(error: unknown) {
		await this.collector.abort()
		const reason = error instanceof LedgerError ? error.message : 'The export could not be written.'
		await this.db.prepare(`
			UPDATE stored_exports SET status = 'failed', failure = ?1, rows_written = ?2, finished_at = ?3 WHERE id = ?4 AND status = 'building'
		`).bind(reason, this.rowsWritten, new Date().toISOString(), this.id).run().catch(() => {})
	}
}

/**
 * Starts the build of a target as the current actor, or returns null when
 * another request builds it or has stored it.
 */
export async function startBuild(db: D1Database, bucket: R2Bucket, target: ExportTarget, file: { fileName: string; contentType: string }) {
	const id = newId('exp')
	const claimed = await db.prepare(`
		INSERT INTO stored_exports (id, kind, request, basis, last_date, close_id, file_name, status, journal_lines, started_at, started_by)
		SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'building', (
			SELECT COUNT(*) FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
			WHERE entry.posted = 1 AND entry.posting_date <= ?5 AND (?8 IS NULL OR entry.posting_date >= ?8)
		), ?9, ?10
		WHERE true ON CONFLICT DO NOTHING
	`).bind(
		id, target.kind, target.request, target.basis, target.lastDate, target.closeId, file.fileName, target.firstDate,
		new Date().toISOString(), currentActor().id,
	).run()
	return claimed.meta.changes ? new ExportBuild(db, bucket, id, file) : null
}

/**
 * The response of a stored export: its bytes from the bucket, with a length.
 * Null when the bucket no longer has the file, so the caller builds the
 * export again for its reader.
 */
export async function storedResponse(bucket: R2Bucket, stored: StoredExport, headers: Record<string, string>) {
	if (!stored.document?.sha256 || stored.document.purged) return null
	const object = await bucket.get(objectKey(stored.document.sha256))
	if (!object) return null
	const body = new FixedLengthStream(object.size)
	object.body.pipeTo(body.writable).catch(() => {})
	return new Response(body.readable, {
		headers: {
			...headers,
			'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
			'Content-Disposition': `attachment; filename="${stored.fileName}"`,
			'Content-Length': String(object.size),
			'X-Stored-Export': stored.id,
			'X-Document-Id': stored.document.id,
		},
	})
}

/** What a request for an export that builds gets: the status, not a second build. */
export function buildingStatus(stored: StoredExport) {
	const { id, status, rowsWritten, journalLines, expectedRows, startedAt, startedBy } = stored
	return { status, exportId: id, rowsWritten, journalLines, expectedRows, startedAt, startedBy, retryAfterSeconds: 2 }
}

/**
 * For the export tools: how the export of a request is stored. Null when it
 * is not stored at all. A stored export has a signed download URL.
 */
export async function storedExportOf(db: D1Database, bucket: R2Bucket | undefined, origin: string, request: ExportRequest, actor: Actor) {
	if (!bucket) return null
	const target = await exportTarget(db, request, actor)
	if (!target) return null
	const stored = await currentStoredExport(db, target)
	if (!stored) {
		return { status: 'not_built' as const, note: 'The period of this export is closed. The first download stores the file, and each later download reads the stored copy.' }
	}
	if (stored.status === 'stored' && stored.document?.purged) {
		return {
			status: 'purged' as const,
			exportId: stored.id,
			documentId: stored.document.id,
			sha256: stored.document.sha256,
			size: stored.document.size,
			storedAt: stored.finishedAt,
			close: stored.close,
			note: `The stored copy of this export (${stored.document.id}) was purged. Its record and hash remain, and downloads rebuild from the Journal.`,
		}
	}
	if (stored.status !== 'stored' || !stored.document) return buildingStatus(stored)
	const { url, expiresAt } = await downloadUrl(db, origin, stored.document.id)
	return {
		status: 'stored' as const, exportId: stored.id, documentId: stored.document.id, sha256: stored.document.sha256, size: stored.document.size,
		storedAt: stored.finishedAt, close: stored.close, downloadUrl: url, expiresAt,
		note: 'The stored copy of this export, built under the close of ' + stored.close.periodEnd + '. The URL works with no token for 5 minutes.',
	}
}

export const getStoredExportSchema = z.strictObject({ exportId: shortText })

/** A stored export or its build, with the rows written so far. */
export async function getStoredExport(db: D1Database, bucket: R2Bucket | undefined, exportId: string) {
	requireBucket(bucket)
	const row = await db.prepare(storedExportSelect + ' WHERE stored.id = ?').bind(exportId).first<StoredExportRow>()
	if (!row) throw new LedgerError('This stored export does not exist.', 404)
	return readStoredExport(row)
}

/** The stored exports and their builds, latest first, at most 100. */
export async function listStoredExports(db: D1Database, bucket: R2Bucket | undefined) {
	requireBucket(bucket)
	const { results } = await db.prepare(storedExportSelect + ' ORDER BY stored.started_at DESC, stored.id LIMIT 100').all<StoredExportRow>()
	return { exports: results.map(readStoredExport) }
}
