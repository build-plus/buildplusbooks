import { z } from 'zod'
import { actorOfGrant } from './access'
import { currentActor, hasRole, runAs } from './actor'
import { LedgerError } from './core'
import {
	checkSignedUrl,
	cleanFileName,
	documentStatements,
	hex,
	type LinkRef,
	linkStatement,
	newId,
	objectKey,
	readDocumentById,
	recordLinkSchema,
	requireBucket,
	resolveLink,
	signedUrl,
} from './storage'

/**
 * Uploads. A person or an agent asks for an upload with the size and the
 * SHA-256 of a file, and gets a URL that takes that file once in the next 15
 * minutes. The bytes go to the URL, not through a tool call. The Worker
 * streams them to the bucket, checks the size, the type, and the hash, and
 * records the document as the grant that asked. The `uploads` table shows how
 * far each upload has come.
 */

/** The largest file that an upload takes. */
export const maxUploadBytes = 25 * 1024 * 1024
/** The seconds that an upload URL lasts. */
export const uploadSeconds = 15 * 60
/** The Worker writes the count of the bytes each time this many more have come. */
const progressBytes = 4 * 1024 * 1024

export const uploadKinds = ['statement_csv', 'statement_pdf', 'receipt', 'source'] as const
type UploadKind = (typeof uploadKinds)[number]

const images = ['image/jpeg', 'image/png', 'image/heic', 'image/webp']
/** The content types of each kind of document. */
export const contentTypesOf: Record<UploadKind, string[]> = {
	statement_csv: ['text/csv'],
	statement_pdf: ['application/pdf'],
	receipt: [...images, 'application/pdf'],
	source: ['application/pdf', ...images],
}

export const createUploadSchema = z.strictObject({
	kind: z.enum(uploadKinds).describe('statement_csv: a whole statement CSV. statement_pdf: the PDF of a statement. receipt: a photo or a PDF of a receipt. source: another source file, such as the Bill of a supplier or a contract.'),
	fileName: z.string().trim().min(1).max(200),
	contentType: z.string().trim().toLowerCase().min(1).max(100)
		.describe('text/csv for statement_csv, application/pdf for statement_pdf, and image/jpeg, image/png, image/heic, image/webp, or application/pdf for a receipt or a source file.'),
	size: z.number().int().min(1).describe('The size of the file in bytes, at most 26,214,400 (25 MB).'),
	sha256: z.string().trim().toLowerCase().regex(/^[0-9a-f]{64}$/, 'Give the SHA-256 of the file as 64 hex characters.'),
	link: recordLinkSchema.optional().describe('The record that the file supports. Leave it out for a receipt that waits for its entry, and link it later with link_document.'),
})

type UploadRow = {
	id: string; grantId: string; grantName: string | null; kind: UploadKind; fileName: string; contentType: string
	size: number; sha256: string; linkType: LinkRef['type'] | null; linkId: string | null; status: string
	bytesReceived: number; documentId: string | null; failure: string | null; createdAt: string; expiresAt: string
	finishedAt: string | null
}

const uploadSelect = `
	SELECT upload.id, upload.grant_id AS grantId, (SELECT name FROM access_grants WHERE id = upload.grant_id) AS grantName,
		upload.kind, upload.file_name AS fileName, upload.content_type AS contentType, upload.size, upload.sha256,
		upload.link_type AS linkType, upload.link_id AS linkId, upload.status, upload.bytes_received AS bytesReceived,
		upload.document_id AS documentId, upload.failure, upload.created_at AS createdAt, upload.expires_at AS expiresAt,
		upload.finished_at AS finishedAt
	FROM uploads AS upload
`

function readUpload({ grantId, grantName, linkType, linkId, ...row }: UploadRow) {
	return {
		...row,
		link: linkType && linkId ? { type: linkType, id: linkId } : null,
		requestedBy: { id: grantId, name: grantName },
	}
}

/**
 * Asks for an upload. The result is a URL that takes the file once. When the
 * Books already hold a file with the hash, the result is that document, with
 * the link added, and no URL.
 */
export async function createUpload(db: D1Database, bucket: R2Bucket | undefined, origin: string, input: z.infer<typeof createUploadSchema>) {
	requireBucket(bucket)
	if (!contentTypesOf[input.kind].includes(input.contentType)) {
		throw new LedgerError(`A document of the kind ${input.kind} is ${contentTypesOf[input.kind].join(', ').replace(/, ([^,]+)$/, ', or $1')}, not ${input.contentType}.`)
	}
	if (input.size > maxUploadBytes) {
		throw new LedgerError(`The file has ${input.size} bytes. An upload takes at most ${maxUploadBytes} bytes (25 MB).`, 413)
	}
	const link = input.link ? await resolveLink(db, input.link) : null
	const existing = await db.prepare('SELECT id, purged_at AS purgedAt FROM documents WHERE sha256 = ?')
		.bind(input.sha256).first<{ id: string; purgedAt: string | null }>()
	if (existing) {
		if (existing.purgedAt) {
			throw new LedgerError(`The Books purged the document of this file (${existing.id}) on ${existing.purgedAt.slice(0, 10)}. They keep its record and do not store the file again.`, 409)
		}
		if (link) await linkStatement(db, existing.id, link).run()
		return { stored: true as const, note: 'The Books already hold this file. Nothing to upload.', document: await readDocumentById(db, existing.id) }
	}
	const id = newId('upl')
	const now = new Date()
	const contentType = input.contentType
	const { url, expiresAt } = await signedUrl(db, origin, `/documents/uploads/${id}`, ['upload', id, input.size, input.sha256, contentType], uploadSeconds)
	await db.batch([
		// Upload rows are not records of the Books.
		db.prepare('DELETE FROM uploads WHERE created_at < ?').bind(new Date(now.getTime() - 30 * 86_400_000).toISOString()),
		db.prepare(`
			INSERT INTO uploads (id, grant_id, kind, file_name, content_type, size, sha256, link_type, link_id, created_at, expires_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).bind(
			id, currentActor().id, input.kind, cleanFileName(input.fileName), contentType, input.size, input.sha256,
			link?.type ?? null, link?.id ?? null, now.toISOString(), expiresAt, now.toISOString(),
		),
	])
	return {
		stored: false as const,
		uploadId: id,
		method: 'PUT' as const,
		uploadUrl: url,
		headers: { 'Content-Type': contentType, 'Content-Length': String(input.size) },
		expiresAt,
		command: `curl -fsS -T '<file>' -H 'Content-Type: ${contentType}' '${url}'`,
		note: 'Send the bytes of the file to uploadUrl with PUT. The URL takes one upload in the next 15 minutes, and its response is the document. Read the progress with get_upload.',
	}
}

/**
 * Marks the uploads whose time has passed: one that got no byte is expired,
 * and one whose bytes stopped is failed. A dropped connection can end the
 * Worker before it writes the failure, so each read settles them.
 */
async function settle(db: D1Database) {
	const now = new Date()
	await db.batch([
		db.prepare("UPDATE uploads SET status = 'expired', finished_at = ?1 WHERE status = 'waiting' AND expires_at <= ?1").bind(now.toISOString()),
		db.prepare(`
			UPDATE uploads SET status = 'failed', failure = 'The connection ended before the whole file came.', finished_at = ?1
			WHERE status = 'receiving' AND expires_at <= ?1 AND updated_at <= ?2
		`).bind(now.toISOString(), new Date(now.getTime() - 2 * 60_000).toISOString()),
	])
}

export const getUploadSchema = z.strictObject({ uploadId: z.string().trim().min(1).max(200) })

/** An upload with its status. A bookkeeper reads the uploads of its own grant, and an accountant each one. */
export async function getUpload(db: D1Database, bucket: R2Bucket | undefined, uploadId: string) {
	requireBucket(bucket)
	await settle(db)
	const row = await db.prepare(uploadSelect + ' WHERE upload.id = ?').bind(uploadId).first<UploadRow>()
	const actor = currentActor()
	if (!row || (row.grantId !== actor.id && !hasRole(actor, 'accountant'))) throw new LedgerError('This upload does not exist, or another grant asked for it.', 404)
	return readUpload(row)
}

/**
 * The uploads of the last day, latest first. `everyone` lists those of each
 * grant: an accountant reads them, and the Documents page shows them so a
 * person sees what an agent is sending.
 */
export async function listUploads(db: D1Database, bucket: R2Bucket | undefined, everyone: boolean) {
	requireBucket(bucket)
	await settle(db)
	const { results } = await db.prepare(uploadSelect + `
		WHERE upload.created_at >= ?1 AND (?2 IS NULL OR upload.grant_id = ?2) ORDER BY upload.created_at DESC, upload.id LIMIT 200
	`).bind(new Date(Date.now() - 86_400_000).toISOString(), everyone ? null : currentActor().id).all<UploadRow>()
	return { uploads: results.map(readUpload) }
}

const ascii = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))
const startsWith = (bytes: Uint8Array, ...signature: number[]) => signature.every((byte, index) => bytes[index] === byte)
const heicBrands = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']

/** Whether the first bytes of a file are those of its content type. */
function matchesType(head: Uint8Array, contentType: string) {
	switch (contentType) {
		case 'application/pdf': return ascii(head, 0, 5) === '%PDF-'
		case 'image/jpeg': return startsWith(head, 0xff, 0xd8, 0xff)
		case 'image/png': return startsWith(head, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
		case 'image/webp': return ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 12) === 'WEBP'
		case 'image/heic': return ascii(head, 4, 8) === 'ftyp' && heicBrands.includes(ascii(head, 8, 12))
		// Text has no signature: it has none of the bytes that start a binary file.
		case 'text/csv': return !head.some((byte) => byte < 0x09 || (byte > 0x0d && byte < 0x20))
		default: return false
	}
}

function join(left: Uint8Array, right: Uint8Array) {
	const joined = new Uint8Array(left.length + right.length)
	joined.set(left)
	joined.set(right, left.length)
	return joined
}

/**
 * Takes the bytes of an upload: `PUT /documents/uploads/<id>` with the
 * signature of `createUpload`. It needs no token: the URL is the permission,
 * for one file of one size and one hash, once.
 */
export async function receiveUpload(request: Request, url: URL, db: D1Database, bucket: R2Bucket | undefined, uploadId: string) {
	const store = requireBucket(bucket)
	const upload = await db.prepare(uploadSelect + ' WHERE upload.id = ?').bind(uploadId).first<UploadRow>()
	if (!upload) throw new LedgerError('This upload does not exist. Ask for a new upload URL.', 404)
	await checkSignedUrl(db, url, ['upload', upload.id, upload.size, upload.sha256, upload.contentType])
	const stamp = () => new Date().toISOString()
	const claimed = await db.prepare("UPDATE uploads SET status = 'receiving', updated_at = ?1 WHERE id = ?2 AND status = 'waiting'")
		.bind(stamp(), upload.id).run()
	if (!claimed.meta.changes) throw new LedgerError('This upload URL was used. It takes one upload. Ask for a new upload URL.', 409)

	let received = 0
	const fail = async (reason: string, status = 400, retryHint = true): Promise<never> => {
		await db.prepare(`
			UPDATE uploads SET status = 'failed', failure = ?1, bytes_received = ?2, finished_at = ?3, updated_at = ?3
			WHERE id = ?4 AND status = 'receiving'
		`).bind(reason, received, stamp(), upload.id).run()
		throw new LedgerError(retryHint ? reason + ' Ask for a new upload URL.' : reason, status)
	}
	const actor = await actorOfGrant(db, upload.grantId)
	if (!actor || !hasRole(actor, 'bookkeeper')) return fail('The access of the grant that asked for this upload has ended.', 403)
	const length = request.headers.get('content-length')
	if (length === null || Number(length) !== upload.size || !request.body) {
		return fail(`Wrong size: the upload is for a file of ${upload.size} bytes, and the Content-Length is ${length ?? 'missing'}.`)
	}
	const purgedBefore = await db.prepare('SELECT id, purged_at AS purgedAt FROM documents WHERE sha256 = ? AND purged_at IS NOT NULL')
		.bind(upload.sha256).first<{ id: string; purgedAt: string }>()
	if (purgedBefore) {
		return fail(`The Books purged the document of this file (${purgedBefore.id}) on ${purgedBefore.purgedAt.slice(0, 10)}. They keep its record and do not store the file again.`, 409, false)
	}

	const reader = request.body.getReader()
	// The bucket takes a stream of a known length, and checks the SHA-256 of what it stores.
	const fixed = new FixedLengthStream(upload.size)
	const writer = fixed.writable.getWriter()
	const digest = new crypto.DigestStream('SHA-256')
	const digestWriter = digest.getWriter()
	let stored: Promise<R2Object | null> | undefined
	// The bucket gets each part when the next one comes, and the last part only after the size and
	// the hash of the whole file are right. So it never holds a whole file that failed a check.
	let last: Uint8Array | null = null
	const write = async (bytes: Uint8Array) => {
		await digestWriter.write(bytes)
		if (last) await writer.write(last)
		last = bytes
	}
	const stop = async () => {
		await writer.abort(new Error('The upload stopped.')).catch(() => {})
		await stored?.catch(() => {})
	}
	let head: Uint8Array | null = new Uint8Array(0)
	let reported = 0
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			received += value.byteLength
			if (received > upload.size) break
			if (head) {
				// The first bytes say what the file is. Nothing goes to the bucket before they pass.
				head = join(head, value)
				if (head.length < 16 && received < upload.size) continue
				if (!matchesType(head, upload.contentType)) {
					await reader.cancel().catch(() => {})
					return await fail(`Wrong type: the first bytes of the file are not those of ${upload.contentType}.`, 415)
				}
				stored = store.put(objectKey(upload.sha256), fixed.readable, { sha256: upload.sha256, httpMetadata: { contentType: upload.contentType } })
				stored.catch(() => {})
				await write(head)
				head = null
			} else await write(value)
			if (received - reported >= progressBytes) {
				reported = received
				await db.prepare("UPDATE uploads SET bytes_received = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'receiving'")
					.bind(received, stamp(), upload.id).run()
			}
		}
	} catch (error) {
		if (error instanceof LedgerError) throw error
		await stop()
		return fail('The connection ended before the whole file came.')
	}
	if (received !== upload.size) {
		await reader.cancel().catch(() => {})
		await stop()
		return fail(`Wrong size: the upload is for a file of ${upload.size} bytes, and ${received > upload.size ? 'more' : received} came.`)
	}
	await digestWriter.close()
	const actual = hex(await digest.digest)
	if (actual !== upload.sha256) {
		await stop()
		return fail(`Wrong hash: the upload is for a file with the SHA-256 ${upload.sha256}, and the bytes that came have ${actual}.`)
	}
	try {
		if (last) await writer.write(last)
		await writer.close()
		await stored
	} catch (error) {
		console.error('The bucket refused upload ' + upload.id + '.', error)
		return fail('The bucket did not store the file.', 502)
	}

	// The record of the document and its link, as the grant that asked for the upload.
	const link = upload.linkType && upload.linkId ? [{ type: upload.linkType, id: upload.linkId }] : []
	let recorded = false
	try {
		const results = await runAs(actor, async () => db.batch([
			...await documentStatements(db, {
				sha256: upload.sha256, size: upload.size, kind: upload.kind, contentType: upload.contentType, fileName: upload.fileName,
			}, link, { sql: 'NOT EXISTS (SELECT 1 FROM documents WHERE sha256 = ? AND purged_at IS NOT NULL)', params: [upload.sha256] }),
			db.prepare(`
				UPDATE uploads SET status = 'stored', document_id = (SELECT id FROM documents WHERE sha256 = ?1 AND purged_at IS NULL),
					bytes_received = ?2, finished_at = ?3, updated_at = ?3
				WHERE id = ?4 AND EXISTS (SELECT 1 FROM documents WHERE sha256 = ?1 AND purged_at IS NULL)
			`).bind(upload.sha256, received, stamp(), upload.id),
		]))
		recorded = Boolean(results[results.length - 1]?.meta.changes)
	} catch (error) {
		console.error('The record of upload ' + upload.id + ' failed.', error)
		return fail('The Books could not record the document.', 500)
	}
	if (!recorded) {
		const purgedDuring = await db.prepare('SELECT id, purged_at AS purgedAt FROM documents WHERE sha256 = ? AND purged_at IS NOT NULL')
			.bind(upload.sha256).first<{ id: string; purgedAt: string }>()
		if (purgedDuring) {
			await store.delete(objectKey(upload.sha256)).catch(() => {})
			return fail(`The Books purged the document of this file (${purgedDuring.id}) on ${purgedDuring.purgedAt.slice(0, 10)}. They keep its record and do not store the file again.`, 409, false)
		}
		return fail('The Books could not record the document.', 500)
	}
	const row = await db.prepare('SELECT id FROM documents WHERE sha256 = ?').bind(upload.sha256).first<{ id: string }>()
	return Response.json({ uploadId: upload.id, document: await readDocumentById(db, row!.id) }, {
		status: 201, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
	})
}
