import { z } from 'zod'
import { currentActor } from './actor'
import { dayIn, fiscalYearStart, LedgerError } from './core'

/**
 * Document storage. A document is a file that the Books keep: a statement
 * CSV that an import read, the PDF of a statement, a receipt, a source file
 * such as a Bill from a supplier, or an export of a closed period. The bytes
 * are in the R2 bucket of the `DOCUMENTS` binding at the key `sha256/<hash>`,
 * and D1 holds the record of each file. The bucket has no public address:
 * each upload and download is a path on the Worker with a signature that
 * lasts minutes. See migrations/0016_document_storage.sql.
 */

export const documentKinds = ['statement_csv', 'statement_pdf', 'receipt', 'source', 'export'] as const
export type DocumentKind = (typeof documentKinds)[number]

export const linkTypes = [
	'statement_file', 'statement_balance', 'statement_row', 'reconciliation', 'journal_entry', 'invoice', 'bill', 'export',
] as const
export type LinkType = (typeof linkTypes)[number]
export type LinkRef = { type: LinkType; id: string }

/** The seconds that a download URL lasts. */
export const downloadSeconds = 5 * 60

const encoder = new TextEncoder()

export function hex(bytes: ArrayBuffer | Uint8Array) {
	return Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function unhex(value: string) {
	const bytes = new Uint8Array(value.length / 2)
	for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
	return bytes
}

function equal(left: string, right: string) {
	if (left.length !== right.length) return false
	let difference = 0
	for (let index = 0; index < left.length; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
	return difference === 0
}

export async function sha256Hex(bytes: Uint8Array) {
	return hex(await crypto.subtle.digest('SHA-256', bytes))
}

const randomHex = (length: number) => hex(crypto.getRandomValues(new Uint8Array(length)))

/** A new ID with a prefix, such as `doc_…`. */
export const newId = (prefix: string) => prefix + '_' + randomHex(12)

/** The R2 key of a document: its hash. */
export const objectKey = (sha256: string) => 'sha256/' + sha256

export const storageOff =
	'Document storage is off: this Worker has no DOCUMENTS bucket. Add an R2 bucket with the binding DOCUMENTS to the Worker and deploy again.'

/** The bucket, or an error that says that storage is off. */
export function requireBucket(bucket: R2Bucket | undefined) {
	if (!bucket) throw new LedgerError(storageOff, 503)
	return bucket
}

/** A file name for the record and the download: no path, no control character, at most 200 characters. */
export function cleanFileName(name: string) {
	const base = name.split(/[\\/]/).pop() ?? ''
	// eslint-disable-next-line no-control-regex
	return base.replace(/[\u0000-\u001f\u007f"]/g, '').trim().slice(0, 200) || 'file'
}

// --- Retention ---------------------------------------------------------------

export type RetentionBooks = { timeZone: string; fiscalYearStartMonth: number; documentRetentionYears: number }

/** The retention setting of the Books and the date that a document stored today is kept until. */
export async function retention(db: D1Database, cached?: RetentionBooks) {
	const books = cached
		? { timeZone: cached.timeZone, startMonth: cached.fiscalYearStartMonth, years: cached.documentRetentionYears }
		: await db.prepare(`
			SELECT time_zone AS timeZone, fiscal_year_start_month AS startMonth, document_retention_years AS years FROM books WHERE id = 1
		`).first<{ timeZone: string; startMonth: number; years: number }>()
	const years = books?.years ?? 7
	const today = dayIn(books?.timeZone ?? 'UTC')
	// The end of the fiscal year of the stored date, plus the years of the setting.
	const start = fiscalYearStart(today, books?.startMonth ?? 1)
	const next = new Date(`${String(Number(start.slice(0, 4)) + 1 + years).padStart(4, '0')}${start.slice(4)}T00:00:00.000Z`)
	next.setUTCDate(next.getUTCDate() - 1)
	return { years, today, retainUntil: next.toISOString().slice(0, 10) }
}

// --- Signed URLs ---------------------------------------------------------------

const keyDays = 30
type SigningKey = { id: string; secret: string; createdAt: string }

/** The key that signs new URLs. The Worker makes one at first use and a new one each 30 days. */
async function signingKey(db: D1Database): Promise<SigningKey> {
	const now = Date.now()
	const latest = await db.prepare(`
		SELECT id, secret, created_at AS createdAt FROM document_signing_keys ORDER BY created_at DESC, id DESC LIMIT 1
	`).first<SigningKey>()
	if (latest && Date.parse(latest.createdAt) > now - keyDays * 86_400_000) return latest
	const key = { id: randomHex(8), secret: randomHex(32), createdAt: new Date(now).toISOString() }
	await db.batch([
		db.prepare('INSERT INTO document_signing_keys (id, secret, created_at) VALUES (?, ?, ?)').bind(key.id, key.secret, key.createdAt),
		// The key before this one still checks the URLs of its last minutes. Each key before that one goes.
		db.prepare('DELETE FROM document_signing_keys WHERE created_at < ?').bind(latest?.createdAt ?? ''),
	])
	return key
}

async function hmacHex(secret: string, message: string) {
	const key = await crypto.subtle.importKey('raw', unhex(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
	return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)))
}

/**
 * A URL of the Worker that works with no token until it expires. The
 * signature covers each of `parts` and the expiry, so the URL gives what it
 * was signed for and nothing else.
 */
export async function signedUrl(db: D1Database, origin: string, path: string, parts: (string | number)[], seconds: number) {
	const key = await signingKey(db)
	const expires = Math.floor(Date.now() / 1000) + seconds
	const signature = await hmacHex(key.secret, [...parts, expires].join('\n'))
	return {
		url: `${origin}${path}?key=${key.id}&expires=${expires}&signature=${signature}`,
		expiresAt: new Date(expires * 1000).toISOString(),
	}
}

/** Checks the signature and the expiry of a signed URL for `parts`. */
export async function checkSignedUrl(db: D1Database, url: URL, parts: (string | number)[]) {
	const keyId = url.searchParams.get('key') ?? ''
	const expires = url.searchParams.get('expires') ?? ''
	const signature = url.searchParams.get('signature') ?? ''
	const invalid = new LedgerError('The signature of this URL is not valid. Ask for a new URL.', 403)
	if (!/^[0-9a-f]{16}$/.test(keyId) || !/^\d{1,12}$/.test(expires) || !/^[0-9a-f]{64}$/.test(signature)) throw invalid
	const key = await db.prepare('SELECT secret FROM document_signing_keys WHERE id = ?').bind(keyId).first<{ secret: string }>()
	if (!key || !equal(signature, await hmacHex(key.secret, [...parts, expires].join('\n')))) throw invalid
	if (Number(expires) * 1000 <= Date.now()) throw new LedgerError('This URL has expired. Ask for a new URL.', 403)
}

// --- Reading documents -----------------------------------------------------------

/** A name for the record of a link, such as `Entry 12` or `Invoice INV-7`. */
export const linkLabel = `CASE link.entity_type
	WHEN 'journal_entry' THEN (SELECT 'Entry ' || sequence FROM journal_entries WHERE id = link.entity_id)
	WHEN 'invoice' THEN (SELECT 'Invoice ' || number FROM invoices WHERE id = link.entity_id)
	WHEN 'bill' THEN (SELECT 'Bill ' || number FROM bills WHERE id = link.entity_id)
	WHEN 'statement_balance' THEN (
		SELECT 'Statement of ' || account.name || ' at ' || balance.statement_date FROM bank_statement_balances AS balance
		JOIN accounts AS account ON account.id = balance.account_id WHERE balance.id = CAST(link.entity_id AS INTEGER))
	WHEN 'reconciliation' THEN (
		SELECT 'Reconciliation of ' || account.name || ' through ' || done.through_date FROM bank_reconciliations AS done
		JOIN accounts AS account ON account.id = done.account_id WHERE done.id = link.entity_id)
	WHEN 'statement_row' THEN (SELECT bank_date || ' ' || description FROM bank_import_rows WHERE source_key = link.entity_id)
	WHEN 'statement_file' THEN 'Statement file ' || substr(link.entity_id, 1, 12)
	WHEN 'export' THEN (SELECT file_name FROM stored_exports WHERE id = link.entity_id)
END`

const documentSelect = `
	SELECT doc.id, doc.sha256, doc.size, doc.kind, doc.content_type AS contentType, doc.file_name AS fileName,
		doc.stored_at AS storedAt, doc.stored_by AS storedById,
		(SELECT name FROM access_grants WHERE id = doc.stored_by) AS storedByName,
		doc.retain_until AS retainUntil, doc.hold, doc.purged_at AS purgedAt, doc.purge_reason AS purgeReason,
		(SELECT name FROM access_grants WHERE id = doc.purged_by) AS purgedByName,
		(SELECT json_group_array(json_object(
			'type', link.entity_type, 'id', link.entity_id, 'label', ${linkLabel}, 'linkedAt', link.linked_at,
			'linkedBy', (SELECT name FROM access_grants WHERE id = link.linked_by)
		)) FROM (SELECT * FROM document_links WHERE document_id = doc.id ORDER BY id) AS link) AS links
	FROM documents AS doc
`

type DocumentRow = {
	id: string; sha256: string; size: number; kind: DocumentKind; contentType: string; fileName: string
	storedAt: string; storedById: string; storedByName: string | null; retainUntil: string; hold: number
	purgedAt: string | null; purgeReason: string | null; purgedByName: string | null; links: string
}

export type DocumentLink = { type: LinkType; id: string; label: string | null; linkedAt: string; linkedBy: string | null }

function readDocument({ storedById, storedByName, hold, purgedAt, purgeReason, purgedByName, links, ...row }: DocumentRow) {
	return {
		...row,
		storedBy: { id: storedById, name: storedByName },
		hold: Boolean(hold),
		purged: purgedAt ? { at: purgedAt, by: purgedByName, reason: purgeReason } : null,
		links: JSON.parse(links) as DocumentLink[],
	}
}

export type StoredDocument = ReturnType<typeof readDocument>

/** A document by its ID, or a 404. */
export async function readDocumentById(db: D1Database, documentId: string) {
	const row = await db.prepare(documentSelect + ' WHERE doc.id = ?').bind(documentId).first<DocumentRow>()
	if (!row) throw new LedgerError('This document does not exist.', 404)
	return readDocument(row)
}

const identifier = z.string().trim().min(1).max(200)

export const listDocumentsSchema = z.strictObject({
	kind: z.enum(documentKinds).optional(),
	/** The documents of one record. Give both. */
	entityType: z.enum(linkTypes).optional(),
	entityId: identifier.optional(),
	/** The UTC dates that the documents were stored between, inclusive. */
	from: z.iso.date().optional(),
	to: z.iso.date().optional(),
	/** true: only the documents with no link, such as a receipt that waits for its entry. false: only those with a link. */
	unlinked: z.boolean().optional(),
	cursor: z.string().regex(/^\d{1,7}$/).optional(),
	limit: z.number().int().min(1).max(200).optional(),
}).superRefine(({ entityType, entityId }, ctx) => {
	if ((entityType === undefined) !== (entityId === undefined)) {
		ctx.addIssue({ code: 'custom', path: ['entityId'], message: 'Give entityType with entityId.' })
	}
})

/** The documents of the Books, latest first, with each link. */
export async function listDocuments(db: D1Database, input: z.infer<typeof listDocumentsSchema>) {
	const limit = input.limit ?? 50
	const offset = Number(input.cursor ?? 0)
	const { results } = await db.prepare(documentSelect + `
		WHERE (?1 IS NULL OR doc.kind = ?1)
			AND (?2 IS NULL OR EXISTS (
				SELECT 1 FROM document_links WHERE document_id = doc.id AND entity_type = ?2 AND entity_id = ?3))
			AND (?4 IS NULL OR substr(doc.stored_at, 1, 10) >= ?4) AND (?5 IS NULL OR substr(doc.stored_at, 1, 10) <= ?5)
			AND (?6 IS NULL OR ?6 = (NOT EXISTS (SELECT 1 FROM document_links WHERE document_id = doc.id)))
		ORDER BY doc.stored_at DESC, doc.id DESC LIMIT ?7 OFFSET ?8
	`).bind(
		input.kind ?? null, input.entityType ?? null, input.entityId ?? null, input.from ?? null, input.to ?? null,
		input.unlinked === undefined ? null : Number(input.unlinked), limit + 1, offset,
	).all<DocumentRow>()
	return {
		documents: results.slice(0, limit).map(readDocument),
		nextCursor: results.length > limit ? String(offset + limit) : null,
	}
}

/** A signed URL that downloads one document for the next 5 minutes. */
export function downloadUrl(db: D1Database, origin: string, documentId: string) {
	return signedUrl(db, origin, `/documents/${documentId}/download`, ['download', documentId], downloadSeconds)
}

export const getDocumentSchema = z.strictObject({ documentId: identifier })

/** A document with its links and a new download URL. A purged document has no URL. */
export async function getDocument(db: D1Database, bucket: R2Bucket | undefined, origin: string, documentId: string) {
	requireBucket(bucket)
	const document = { ...await readDocumentById(db, documentId), holds: await holdsOf(db, documentId) }
	if (document.purged) return { ...document, download: null }
	const { url, expiresAt } = await downloadUrl(db, origin, document.id)
	return {
		...document,
		download: {
			downloadUrl: url, expiresAt,
			command: `curl -fL -o '${document.fileName.replaceAll("'", '')}' '${url}'`,
			note: 'The URL works with no token for 5 minutes. Do not write it into a note or a record.',
		},
	}
}

/** A document as a record shows it. */
export type RecordDocument = {
	id: string; kind: DocumentKind; fileName: string; contentType: string; size: number; sha256: string
	storedAt: string; purged: boolean; link: LinkRef
}

/** The documents linked to any of the records, earliest first. */
export async function documentsFor(db: D1Database, refs: LinkRef[]): Promise<RecordDocument[]> {
	if (!refs.length) return []
	const { results } = await db.prepare(`
		SELECT doc.id, doc.kind, doc.file_name AS fileName, doc.content_type AS contentType, doc.size, doc.sha256,
			doc.stored_at AS storedAt, doc.purged_at IS NOT NULL AS purged, link.entity_type AS linkType, link.entity_id AS linkId
		FROM json_each(?1) AS ref
		JOIN document_links AS link
			ON link.entity_type = json_extract(ref.value, '$.type') AND link.entity_id = json_extract(ref.value, '$.id')
		JOIN documents AS doc ON doc.id = link.document_id
		ORDER BY doc.stored_at, doc.id, link.id
	`).bind(JSON.stringify(refs)).all<Omit<RecordDocument, 'purged' | 'link'> & { purged: number; linkType: LinkType; linkId: string }>()
	return results.map(({ purged, linkType, linkId, ...document }) => ({ ...document, purged: Boolean(purged), link: { type: linkType, id: linkId } }))
}

/** The records of a Journal Entry that a document can support: the entry, its statement rows, and their files. */
export async function entryRefs(db: D1Database, entryId: string): Promise<LinkRef[]> {
	const { results } = await db.prepare(`
		SELECT source_key AS sourceKey, file_fingerprint AS fingerprint FROM bank_import_rows WHERE journal_entry_id = ?
	`).bind(entryId).all<{ sourceKey: string; fingerprint: string }>()
	const files = [...new Set(results.map(({ fingerprint }) => fingerprint))]
	return [
		{ type: 'journal_entry', id: entryId },
		...results.map(({ sourceKey }): LinkRef => ({ type: 'statement_row', id: sourceKey })),
		...files.map((id): LinkRef => ({ type: 'statement_file', id })),
	]
}

// --- Storing what the Worker already holds --------------------------------------------

type NewDocument = { sha256: string; size: number; kind: DocumentKind; contentType: string; fileName: string }

/**
 * The statements that record a document and its links as the current actor.
 * A document that the Books already hold keeps its row and gets the links.
 */
export async function documentStatements(
	db: D1Database,
	document: NewDocument,
	links: LinkRef[],
	when?: { sql: string; params: unknown[] },
	books?: RetentionBooks,
) {
	const { retainUntil } = await retention(db, books)
	const now = new Date().toISOString()
	const actor = currentActor().id
	const guardParams = when?.params ?? []
	return [
		when
			? db.prepare(`
				INSERT INTO documents (id, sha256, size, kind, content_type, file_name, stored_at, stored_by, retain_until)
				SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? FROM (SELECT 1) WHERE ${when.sql} ON CONFLICT(sha256) DO NOTHING
			`).bind(newId('doc'), document.sha256, document.size, document.kind, document.contentType, cleanFileName(document.fileName), now, actor, retainUntil, ...guardParams)
			: db.prepare(`
				INSERT INTO documents (id, sha256, size, kind, content_type, file_name, stored_at, stored_by, retain_until)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING
			`).bind(newId('doc'), document.sha256, document.size, document.kind, document.contentType, cleanFileName(document.fileName), now, actor, retainUntil),
		...links.map((link) => db.prepare(`
			INSERT INTO document_links (document_id, entity_type, entity_id, linked_at, linked_by)
			SELECT id, ?, ?, ?, ? FROM documents WHERE sha256 = ?${when ? ` AND (${when.sql})` : ''} ON CONFLICT DO NOTHING
		`).bind(link.type, link.id, now, actor, document.sha256, ...guardParams)),
	]
}

/**
 * Puts the text of a statement CSV in the bucket, unless the Books hold a
 * document with its hash. The hash of the text is the fingerprint of the
 * import. It writes no row: the caller records the document once its own
 * write is sure. An object with no row stays in the bucket until the next
 * post of the same file, and verify_documents lists it.
 */
export async function putStatementCsv(db: D1Database, bucket: R2Bucket, csv: string) {
	const bytes = encoder.encode(csv)
	const sha256 = await sha256Hex(bytes)
	const existing = await db.prepare('SELECT id, purged_at AS purgedAt FROM documents WHERE sha256 = ?')
		.bind(sha256).first<{ id: string; purgedAt: string | null }>()
	if (existing?.purgedAt) throw new LedgerError('The source CSV was purged. Upload a current statement before importing.', 409)
	if (!existing || !await bucket.head(objectKey(sha256))) {
		await bucket.put(objectKey(sha256), bytes, { sha256, httpMetadata: { contentType: 'text/csv' } })
	}
	return { sha256, size: bytes.length, existingId: existing?.id ?? null }
}

/** The statements that record a statement CSV put by `putStatementCsv` and its link. */
export function statementCsvStatements(
	db: D1Database,
	file: { sha256: string; size: number },
	link: LinkRef,
	when?: { sql: string; params: unknown[] },
	books?: RetentionBooks,
) {
	return documentStatements(db, {
		...file, kind: 'statement_csv', contentType: 'text/csv', fileName: `statement-${file.sha256.slice(0, 12)}.csv`,
	}, [link], when, books)
}

/** Records the statement CSV that `putStatementCsv` put, with a link. The result is the ID of the document. */
export async function recordStatementCsv(
	db: D1Database,
	file: { sha256: string; size: number; existingId?: string | null },
	link: LinkRef,
	books: RetentionBooks,
	sources: string[],
) {
	const originalLinks = sources.filter(id => id !== file.existingId).map(id => linkStatement(db, id, link))
	if (file.existingId) {
		await db.batch([linkStatement(db, file.existingId, link), ...originalLinks])
		return file.existingId
	}
	await db.batch([...await statementCsvStatements(db, file, link, undefined, books), ...originalLinks])
	const row = await db.prepare('SELECT id FROM documents WHERE sha256 = ?').bind(file.sha256).first<{ id: string }>()
	if (!row) throw new Error('The document is missing after the insert.')
	return row.id
}

/** Confirms that the original statements named in an import still have their bytes. */
export async function checkStatementSources(db: D1Database, bucket: R2Bucket, ids: string[]) {
	if (!ids.length) return
	const { results } = await db.prepare(`
		SELECT id, kind, sha256, size, purged_at AS purgedAt FROM documents
		WHERE id IN (SELECT value FROM json_each(?))
	`).bind(JSON.stringify(ids)).all<{ id: string; kind: DocumentKind; sha256: string; size: number; purgedAt: string | null }>()
	if (results.length !== ids.length) throw new LedgerError('An original statement document does not exist.', 404)
	await Promise.all(results.map(async ({ id, kind, sha256, size, purgedAt }) => {
		if (kind !== 'statement_csv' && kind !== 'statement_pdf') {
			throw new LedgerError(`Document ${id} must be a statement CSV or PDF.`)
		}
		if (purgedAt) throw new LedgerError(`The Books purged original statement ${id}.`, 409)
		const object = await bucket.head(objectKey(sha256))
		if (object?.size !== size || object.checksums.toJSON().sha256 !== sha256) {
			throw new LedgerError(`The Books could not verify the stored bytes of original statement ${id}.`, 409)
		}
	}))
}

// --- Download ----------------------------------------------------------------------

/** The bytes that a Range header asks for, null for the whole file, or 'invalid'. */
function rangeOf(header: string | null, size: number) {
	const match = header?.match(/^bytes=(\d*)-(\d*)$/)
	if (!match) return null
	const [, first, last] = match
	if (!first && !last) return 'invalid' as const
	if (!first) {
		const length = Math.min(Number(last), size)
		return length ? { offset: size - length, length } : 'invalid' as const
	}
	const offset = Number(first)
	const end = last ? Math.min(Number(last), size - 1) : size - 1
	return offset >= size || end < offset ? 'invalid' as const : { offset, length: end - offset + 1 }
}

/**
 * The response of a signed download: the bytes of one document as an
 * attachment. It has a length, so the client shows its own progress, and it
 * answers a Range request, so a download that ended early goes on. The
 * headers keep a stored file from running in the origin of the Ledger.
 */
export async function serveDownload(request: Request, url: URL, db: D1Database, bucket: R2Bucket | undefined, documentId: string) {
	const store = requireBucket(bucket)
	await checkSignedUrl(db, url, ['download', documentId])
	const document = await db.prepare(`
		SELECT sha256, size, content_type AS contentType, file_name AS fileName, purged_at AS purgedAt FROM documents WHERE id = ?
	`).bind(documentId).first<{ sha256: string; size: number; contentType: string; fileName: string; purgedAt: string | null }>()
	if (!document) throw new LedgerError('This document does not exist.', 404)
	if (document.purgedAt) throw new LedgerError(`This document was purged on ${document.purgedAt.slice(0, 10)}. The Books keep its record and its hash.`, 410)
	const ascii = document.fileName.replace(/[^\x20-\x7e]|[\\"]/g, '_')
	const headers = new Headers({
		'Content-Type': document.contentType,
		'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(document.fileName)}`,
		'X-Content-Type-Options': 'nosniff',
		'Content-Security-Policy': "default-src 'none'; sandbox",
		'Cache-Control': 'private, no-store',
		'Referrer-Policy': 'no-referrer',
		'Accept-Ranges': 'bytes',
		ETag: `"${document.sha256}"`,
	})
	const range = rangeOf(request.headers.get('range'), document.size)
	if (range === 'invalid') {
		headers.set('Content-Range', `bytes */${document.size}`)
		return new Response(null, { status: 416, headers })
	}
	const length = range?.length ?? document.size
	headers.set('Content-Length', String(length))
	if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${document.size}`)
	const status = range ? 206 : 200
	if (request.method === 'HEAD') return new Response(null, { status, headers })
	const object = await store.get(objectKey(document.sha256), range ? { range } : {})
	if (!object) {
		throw new LedgerError('The file of this document is missing from the bucket. An accountant can run verify_documents.', 404)
	}
	// A stream of a known length, so the response has its Content-Length.
	const body = new FixedLengthStream(length)
	object.body.pipeTo(body.writable).catch(() => {})
	return new Response(body.readable, { status, headers })
}

// --- Links -------------------------------------------------------------------------

/** The records that a person or an agent links a document to. An export gets its link from the Worker. */
export const recordLinkTypes = ['statement_file', 'statement_balance', 'statement_row', 'reconciliation', 'journal_entry', 'invoice', 'bill'] as const

export const recordLinkSchema = z.strictObject({
	type: z.enum(recordLinkTypes).describe('journal_entry, invoice, bill, reconciliation: the ID of the record. statement_balance: the id of a record_statement_balance result. statement_row: the sourceKey of a statement row, from statementRows of get_journal_entry. statement_file: the fingerprint of an imported statement file.'),
	id: identifier,
})

const linkLookups: Record<Exclude<(typeof recordLinkTypes)[number], 'statement_file'>, [sql: string, name: string]> = {
	journal_entry: ['SELECT id FROM journal_entries WHERE id = ?1 AND posted = 1', 'Journal Entry'],
	invoice: ['SELECT id FROM invoices WHERE id = ?1', 'Invoice'],
	bill: ['SELECT id FROM bills WHERE id = ?1', 'Bill'],
	reconciliation: ['SELECT id FROM bank_reconciliations WHERE id = ?1', 'reconciliation'],
	statement_balance: ["SELECT CAST(id AS TEXT) AS id FROM bank_statement_balances WHERE ?1 NOT GLOB '*[^0-9]*' AND id = CAST(?1 AS INTEGER)", 'statement balance'],
	statement_row: ['SELECT source_key AS id FROM bank_import_rows WHERE source_key = ?1', 'statement row'],
}

/** The link to a record that exists, or an error. A statement file is known by its fingerprint, before or after its import. */
export async function resolveLink(db: D1Database, link: z.infer<typeof recordLinkSchema>): Promise<LinkRef> {
	if (link.type === 'statement_file') {
		if (!/^[0-9a-f]{64}$/.test(link.id)) throw new LedgerError('The fingerprint of a statement file is 64 hex characters.')
		return link
	}
	const [sql, name] = linkLookups[link.type]
	const row = await db.prepare(sql).bind(link.id).first<{ id: string }>()
	if (!row) throw new LedgerError(`The Books have no ${name} with the ID ${link.id}.`, 404)
	return { type: link.type, id: row.id }
}

/** The statement that links a document to a record as the current actor. A link that exists stays. */
export function linkStatement(db: D1Database, documentId: string, link: LinkRef) {
	return db.prepare(`
		INSERT INTO document_links (document_id, entity_type, entity_id, linked_at, linked_by)
		VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
	`).bind(documentId, link.type, link.id, new Date().toISOString(), currentActor().id)
}

export const linkDocumentSchema = z.strictObject({ documentId: identifier, link: recordLinkSchema })

/** Links a document to a record that it supports. A link is permanent, and a document can have many. */
export async function linkDocument(db: D1Database, bucket: R2Bucket | undefined, input: z.infer<typeof linkDocumentSchema>) {
	requireBucket(bucket)
	const document = await readDocumentById(db, input.documentId)
	await linkStatement(db, document.id, await resolveLink(db, input.link)).run()
	return readDocumentById(db, document.id)
}

// --- Hold and purge ------------------------------------------------------------------

/** The date of the record of a link: a document of a record in an open period is not purged. */
export const linkDate = (link: string) => `CASE ${link}.entity_type
	WHEN 'journal_entry' THEN (SELECT posting_date FROM journal_entries WHERE id = ${link}.entity_id)
	WHEN 'invoice' THEN (SELECT issue_date FROM invoices WHERE id = ${link}.entity_id)
	WHEN 'bill' THEN (SELECT bill_date FROM bills WHERE id = ${link}.entity_id)
	WHEN 'statement_balance' THEN (SELECT statement_date FROM bank_statement_balances WHERE id = CAST(${link}.entity_id AS INTEGER))
	WHEN 'reconciliation' THEN (SELECT through_date FROM bank_reconciliations WHERE id = ${link}.entity_id)
	WHEN 'statement_row' THEN (SELECT bank_date FROM bank_import_rows WHERE source_key = ${link}.entity_id)
	WHEN 'statement_file' THEN (SELECT MAX(bank_date) FROM bank_import_rows WHERE file_fingerprint = ${link}.entity_id)
	WHEN 'export' THEN (SELECT last_date FROM stored_exports WHERE id = ${link}.entity_id)
END`

const reason = z.string().trim().min(1).max(2000)

export const holdDocumentSchema = z.strictObject({
	documentId: identifier,
	hold: z.boolean().describe('true sets a legal hold, and false lifts it.'),
	reason,
})

type HoldRow = { hold: number; reason: string; setAt: string; setBy: string | null }

/** Each time a hold of a document was set or lifted, first one first. */
async function holdsOf(db: D1Database, documentId: string) {
	const { results } = await db.prepare(`
		SELECT hold, reason, set_at AS setAt, (SELECT name FROM access_grants WHERE id = set_by) AS setBy
		FROM document_holds WHERE document_id = ? ORDER BY id
	`).bind(documentId).all<HoldRow>()
	return results.map(({ hold, ...row }) => ({ hold: Boolean(hold), ...row }))
}

/** Sets or lifts the legal hold of a document, with the reason. No purge removes a document on hold. */
export async function holdDocument(db: D1Database, bucket: R2Bucket | undefined, input: z.infer<typeof holdDocumentSchema>) {
	requireBucket(bucket)
	const document = await readDocumentById(db, input.documentId)
	if (document.purged) throw new LedgerError('This document is purged. A hold keeps a document that the Books still have.', 409)
	if (document.hold !== input.hold) {
		await db.prepare('INSERT INTO document_holds (document_id, hold, reason, set_at, set_by) VALUES (?, ?, ?, ?, ?)')
			.bind(document.id, Number(input.hold), input.reason, new Date().toISOString(), currentActor().id).run()
	}
	return { ...await readDocumentById(db, document.id), holds: await holdsOf(db, document.id) }
}

export const purgeDocumentSchema = z.strictObject({ documentId: identifier, reason })

/**
 * Removes the bytes of a document from the bucket and marks its row, with
 * the reason. The row and the hash stay, so the Books still show that the
 * file existed. A purge is refused before the retention date, under a hold,
 * and for a document of a record in an open period. The Worker deletes a
 * document from the bucket in no other case.
 */
export async function purgeDocument(db: D1Database, bucket: R2Bucket | undefined, input: z.infer<typeof purgeDocumentSchema>) {
	const store = requireBucket(bucket)
	const document = await readDocumentById(db, input.documentId)
	if (!document.purged) {
		if (document.hold) throw new LedgerError('This document is on a legal hold. Lift the hold with hold_document before a purge.', 409)
		const { today } = await retention(db)
		const retained = new LedgerError(`The Books keep this document until ${document.retainUntil}. A purge is possible after that date.`, 409)
		if (today <= document.retainUntil) throw retained
		const { results: open } = await db.prepare(`
			SELECT link.entity_type AS type, link.entity_id AS id, ${linkDate('link')} AS day FROM document_links AS link
			WHERE link.document_id = ?1 AND ${linkDate('link')} > COALESCE((SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL), '')
		`).bind(document.id).all<{ type: string; id: string; day: string }>()
		if (open.length) {
			throw new LedgerError(`This document supports a record in an open period: ${open.slice(0, 5).map(({ type, id, day }) => `${type} ${id} (${day})`).join(', ')}. Close the period first.`, 409)
		}
		try {
			await db.prepare('UPDATE documents SET purged_at = ?, purged_by = ?, purge_reason = ? WHERE id = ? AND purged_at IS NULL')
				.bind(new Date().toISOString(), currentActor().id, input.reason, document.id).run()
		} catch (error) {
			const message = error instanceof Error ? error.message : ''
			if (message.includes('document_retained')) throw retained
			if (message.includes('document_on_hold')) throw new LedgerError('This document is on a legal hold.', 409)
			if (message.includes('document_actor_invalid')) throw new LedgerError('Only an owner purges a document.', 403)
			throw error
		}
	}
	// A purge that marked the row and lost the bucket removes the bytes when it runs again.
	await store.delete(objectKey(document.sha256))
	return { ...await readDocumentById(db, document.id), holds: await holdsOf(db, document.id) }
}

// --- Verify --------------------------------------------------------------------------

type BucketObject = { size: number; sha256: string | null }

/** Each object of the bucket by its key, with its size and the SHA-256 that R2 checked when it was stored. */
async function bucketObjects(bucket: R2Bucket) {
	const objects = new Map<string, BucketObject>()
	let cursor: string | undefined
	do {
		const page = await bucket.list({ cursor, limit: 1000 })
		for (const object of page.objects) {
			objects.set(object.key, { size: object.size, sha256: object.checksums.sha256 ? hex(object.checksums.sha256) : null })
		}
		cursor = page.truncated ? page.cursor : undefined
	} while (cursor)
	return objects
}

type Finding = { documentId: string; sha256: string; fileName: string; problem: 'missing' | 'changed' | 'purged_object_remains'; detail: string }

/** What is wrong between a document row and the object at its key, or null. */
function findingOf(document: { id: string; sha256: string; size: number; fileName: string; purged: number }, object: BucketObject | undefined): Finding | null {
	const base = { documentId: document.id, sha256: document.sha256, fileName: document.fileName }
	if (document.purged) {
		return object ? { ...base, problem: 'purged_object_remains', detail: 'The document is purged, and the bucket still has its object. Run purge_document again.' } : null
	}
	if (!object) return { ...base, problem: 'missing', detail: 'The bucket has no object for this document.' }
	if (object.size !== document.size) {
		return { ...base, problem: 'changed', detail: `The object has ${object.size} bytes, and the document has ${document.size}.` }
	}
	// The Worker stores each object with its SHA-256, and R2 checks it. An object without it came from elsewhere.
	if (object.sha256 !== document.sha256) {
		return { ...base, problem: 'changed', detail: object.sha256 ? `The object has the SHA-256 ${object.sha256}.` : 'The object has no SHA-256 from the Worker: something else wrote it.' }
	}
	return null
}

type VerifyRow = { id: string; sha256: string; size: number; fileName: string; purged: number }

/**
 * Compares the documents linked to records dated in a period with the
 * bucket, for the review check of a close. The result lists each document
 * whose object is missing or changed.
 */
export async function verifyPeriodDocuments(db: D1Database, bucket: R2Bucket, periodStart: string | null, periodEnd: string) {
	const { results } = await db.prepare(`
		SELECT DISTINCT doc.id, doc.sha256, doc.size, doc.file_name AS fileName, 0 AS purged
		FROM documents AS doc JOIN document_links AS link ON link.document_id = doc.id
		WHERE doc.purged_at IS NULL AND ${linkDate('link')} <= ?1 AND (?2 IS NULL OR ${linkDate('link')} >= ?2)
		ORDER BY doc.id
	`).bind(periodEnd, periodStart).all<VerifyRow>()
	if (!results.length) return { documents: 0, findings: [] as Finding[] }
	// Use targeted HEAD checks for typical periods to avoid scanning a large multi-year bucket;
	// fall back to paginated list() for very large period batches so subrequest counts stay bounded.
	if (results.length <= 40) {
		const findings: Finding[] = []
		for (let offset = 0; offset < results.length; offset += 10) {
			const batch = results.slice(offset, offset + 10)
			const heads = await Promise.all(batch.map(async (document) => {
				const object = await bucket.head(objectKey(document.sha256))
				const info: BucketObject | undefined = object
					? { size: object.size, sha256: object.checksums.sha256 ? hex(object.checksums.sha256) : null }
					: undefined
				return findingOf(document, info)
			}))
			for (const finding of heads) if (finding) findings.push(finding)
		}
		return { documents: results.length, findings }
	}
	const objects = await bucketObjects(bucket)
	return {
		documents: results.length,
		findings: results.flatMap((document) => findingOf(document, objects.get(objectKey(document.sha256))) ?? []),
	}
}

export const verifyDocumentsSchema = z.strictObject({
	documentId: identifier.optional()
		.describe('Also read the bytes of this one document from the bucket and compute their SHA-256.'),
})

/**
 * Compares each document with the object in the bucket. A person with the
 * Cloudflare account can delete or replace an object: the Books cannot stop
 * that, and this shows it. It lists a missing object, a changed one, an
 * object that a purge left, and an object with no document.
 */
export async function verifyDocuments(db: D1Database, bucket: R2Bucket | undefined, input: z.infer<typeof verifyDocumentsSchema> = {}) {
	const store = requireBucket(bucket)
	const [{ results }, objects] = await Promise.all([
		db.prepare('SELECT id, sha256, size, file_name AS fileName, purged_at IS NOT NULL AS purged FROM documents ORDER BY stored_at, id').all<VerifyRow>(),
		bucketObjects(store),
	])
	const findings = results.flatMap((document) => findingOf(document, objects.get(objectKey(document.sha256))) ?? [])
	const known = new Set(results.map(({ sha256 }) => objectKey(sha256)))
	const unrecorded = [...objects].filter(([key]) => !known.has(key)).map(([key, { size }]) => ({ key, size }))
	let read
	if (input.documentId) {
		const document = results.find(({ id }) => id === input.documentId)
		if (!document) throw new LedgerError('This document does not exist.', 404)
		const object = document.purged ? null : await store.get(objectKey(document.sha256))
		if (object) {
			const digest = new crypto.DigestStream('SHA-256')
			await object.body.pipeTo(digest)
			const actual = hex(await digest.digest)
			read = { documentId: document.id, sha256: document.sha256, bytesSha256: actual, matches: actual === document.sha256 }
			if (!read.matches && !findings.some(({ documentId }) => documentId === document.id)) {
				findings.push({ documentId: document.id, sha256: document.sha256, fileName: document.fileName, problem: 'changed', detail: `The bytes of the object have the SHA-256 ${actual}.` })
			}
		} else read = { documentId: document.id, sha256: document.sha256, bytesSha256: null, matches: false }
	}
	return {
		verified: !findings.length && !unrecorded.length,
		checkedAt: new Date().toISOString(),
		documents: results.filter(({ purged }) => !purged).length,
		purgedDocuments: results.filter(({ purged }) => purged).length,
		objects: objects.size,
		/** Each document whose object is missing or changed, and each purged document whose object remains, at most 200. */
		findings: findings.slice(0, 200),
		findingCount: findings.length,
		/** The objects that no document names, at most 200: a file whose record failed, or a part of a build that ended early. */
		objectsWithNoDocument: unrecorded.slice(0, 200),
		objectsWithNoDocumentCount: unrecorded.length,
		...(read ? { read } : {}),
	}
}
