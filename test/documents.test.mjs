import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { personSession } from './webauthn.mjs'
import { agentToken, bucketFiles, connect, databaseFile, startWorker, tamperBucket } from './worker.mjs'

// Document storage: the files that the Books keep in the R2 bucket of the
// Worker, and the signed URLs that upload and download them. Each test runs
// the Worker on a fresh local D1 database and a fresh local bucket.

const account = (id, name, classification, normalBalance, more = {}) => ({ id, name, classification, normalBalance, ...more })
const line = (accountId, amount) => ({ accountId, amount })
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

const chart = [
	account('cash', 'Checking', 'asset', 'debit', { section: 'cash' }),
	account('receivables', 'Accounts Receivable', 'asset', 'debit'),
	account('payables', 'Accounts Payable', 'liability', 'credit'),
	account('capital', 'Owner Capital', 'equity', 'credit'),
	account('sales', 'Sales', 'revenue', 'credit'),
	account('rent', 'Rent', 'expense', 'debit'),
	account('supplies', 'Supplies', 'expense', 'debit'),
]

const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }
const statement = 'Date,Description,Amount\n2026-03-03,Deposit,500.00\n2026-03-10,Office rent,-120.00\n2026-03-12,Paper,-30.00\n'

/** A Worker with Books, the calls of the owner token, and a grant of each other role. */
export async function books(t, options = {}) {
	const { url, storage } = await startWorker(t, options)
	const owner = await connect(t, url, agentToken)
	await owner.call('configure_books', {
		name: 'Document Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
		receivableAccountId: 'receivables', payableAccountId: 'payables', accounts: chart,
	})
	const grant = async (role) => {
		const { token, grant: { id } } = await owner.call('grant_access', { name: 'Test ' + role, kind: 'agent', role })
		return { id, token, ...await connect(t, url, token) }
	}
	let keys = 0
	const post = (postingDate, lines, more = {}) =>
		owner.call('post_journal_entry', { postingDate, idempotencyKey: 'documents-' + ++keys, lines, ...more })
	/** Reads or writes the local D1 database behind the Worker. */
	const database = async (use) => {
		const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
		try {
			return use(db)
		} finally {
			db.close()
		}
	}
	return { url, storage, owner, grant, post, database }
}

/** A URL with a signature of the latest signing key of the Books, as the Worker signs it. */
export async function sign(database, url, path, parts, expires) {
	const key = await database((db) => db.prepare('SELECT id, secret FROM document_signing_keys ORDER BY created_at DESC LIMIT 1').get())
	const signature = createHmac('sha256', Buffer.from(key.secret, 'hex')).update([...parts, expires].join('\n')).digest('hex')
	return `${url}${path}?key=${key.id}&expires=${expires}&signature=${signature}`
}

test('A post keeps the statement CSV once, and a signed URL downloads it', { timeout: 120_000 }, async (t) => {
	const { url, storage, owner, grant, database } = await books(t)
	const viewer = await grant('viewer')
	assert.deepEqual((await owner.call('get_books_config')).documents, { stored: true, retentionYears: 7, maxUploadBytes: 25 * 1024 * 1024 })

	// A preview stores nothing.
	const preview = await owner.call('import_bank_csv', { mode: 'preview', csv: statement, accountId: 'cash', mapping })
	assert.equal(preview.fingerprint, sha256(statement))
	assert.deepEqual((await owner.call('list_documents')).documents, [])
	assert.deepEqual(await bucketFiles(storage), [])

	const first = await owner.call('import_bank_csv', {
		mode: 'post', csv: statement, accountId: 'cash', mapping, rows: [{ rowNumber: 2, offsetAccountId: 'sales' }],
	})
	assert.equal(first.rows[0].status, 'posted')
	assert.match(first.document.id, /^doc_[0-9a-f]{24}$/)
	// A second post of the same file makes no second object and no second row.
	const second = await owner.call('import_bank_csv', {
		mode: 'post', csv: statement, accountId: 'cash', mapping, rows: [{ rowNumber: 3, offsetAccountId: 'rent' }],
	})
	assert.equal(second.document.id, first.document.id)
	assert.equal((await bucketFiles(storage)).length, 1)
	const { documents } = await viewer.call('list_documents')
	assert.equal(documents.length, 1)
	const [document] = documents
	assert.deepEqual(
		[document.id, document.sha256, document.size, document.kind, document.contentType, document.hold, document.purged],
		[first.document.id, preview.fingerprint, Buffer.byteLength(statement), 'statement_csv', 'text/csv', false, null],
	)
	// Kept through the end of the fiscal year of today in the time zone of the Books, and 7 years more.
	const year = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date()))
	assert.equal(document.retainUntil, `${year + 7}-12-31`)
	assert.deepEqual(document.links.map(({ type, id, label }) => [type, id, label]), [
		['statement_file', preview.fingerprint, 'Statement file ' + preview.fingerprint.slice(0, 12)],
	])
	assert.deepEqual((await viewer.call('list_documents', { unlinked: true })).documents, [])
	assert.equal((await viewer.call('list_documents', { entityType: 'statement_file', entityId: preview.fingerprint })).documents.length, 1)
	assert.equal((await viewer.call('list_documents', { kind: 'receipt' })).documents.length, 0)

	// A Journal Entry of a statement row shows the file behind it.
	const entry = await viewer.call('get_journal_entry', { entryId: first.rows[0].journalEntryId })
	assert.deepEqual(entry.documents.map(({ id, link }) => [id, link.type]), [[document.id, 'statement_file']])

	// A viewer gets a download URL, and it works with no header.
	const read = await viewer.call('get_document', { documentId: document.id })
	const download = new URL(read.download.downloadUrl)
	assert.ok(Date.parse(read.download.expiresAt) - Date.now() <= 5 * 60_000 && Date.parse(read.download.expiresAt) > Date.now() + 4 * 60_000)
	const response = await fetch(download)
	assert.equal(response.status, 200)
	assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(statement)))
	assert.match(response.headers.get('content-disposition'), /^attachment; filename="statement-[0-9a-f]{12}\.csv"/)
	assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
	assert.match(response.headers.get('content-security-policy'), /sandbox/)
	assert.equal(response.headers.get('content-type'), 'text/csv')
	assert.equal(await response.text(), statement)
	// A Range request returns the part.
	const part = await fetch(download, { headers: { Range: 'bytes=5-14' } })
	assert.deepEqual([part.status, part.headers.get('content-range'), part.headers.get('content-length')], [206, `bytes 5-14/${Buffer.byteLength(statement)}`, '10'])
	assert.equal(await part.text(), statement.slice(5, 15))
	const tail = await fetch(download, { headers: { Range: 'bytes=-6' } })
	assert.equal(await tail.text(), statement.slice(-6))
	assert.equal((await fetch(download, { headers: { Range: 'bytes=99999-' } })).status, 416)

	// A changed signature fails, and the URL of one document does not open another.
	const changed = new URL(download)
	changed.searchParams.set('signature', download.searchParams.get('signature').replace(/^./, (c) => c === '0' ? '1' : '0'))
	assert.equal((await fetch(changed)).status, 403)
	const later = new URL(download)
	later.searchParams.set('expires', String(Number(download.searchParams.get('expires')) + 3600))
	assert.equal((await fetch(later)).status, 403)
	const other = new URL(download)
	other.pathname = '/documents/doc_000000000000000000000000/download'
	assert.equal((await fetch(other)).status, 403)
	// A URL past its expiry fails, even with a true signature.
	const past = Math.floor(Date.now() / 1000) - 1
	const expired = await fetch(await sign(database, url, `/documents/${document.id}/download`, ['download', document.id], past))
	assert.equal(expired.status, 403)
	assert.match((await expired.json()).error, /expired/)
	// A true signature for a document that the Books do not have.
	const future = Math.floor(Date.now() / 1000) + 60
	const missingId = 'doc_000000000000000000000000'
	assert.equal((await fetch(await sign(database, url, `/documents/${missingId}/download`, ['download', missingId], future))).status, 404)
	// No token and no session opens the file without a signature.
	assert.equal((await fetch(`${url}/documents/${document.id}/download`, { headers: { Authorization: 'Bearer ' + agentToken } })).status, 403)

	// A direct update or delete of a document row or of a link fails.
	await database((db) => {
		assert.throws(() => db.prepare("UPDATE documents SET file_name = 'other.csv'").run(), /document_fixed/)
		assert.throws(() => db.prepare('UPDATE documents SET hold = 1').run(), /document_fixed/)
		assert.throws(() => db.prepare("UPDATE documents SET purged_at = '2026-01-01T00:00:00.000Z', purged_by = 'root', purge_reason = 'x'").run(), /document_retained/)
		assert.throws(() => db.prepare('DELETE FROM documents').run(), /document_fixed/)
		assert.throws(() => db.prepare("UPDATE document_links SET entity_id = 'x'").run(), /document_link_fixed/)
		assert.throws(() => db.prepare('DELETE FROM document_links').run(), /document_link_fixed/)
	})
})

test('A reconciliation that completes keeps its statement file', { timeout: 120_000 }, async (t) => {
	const { owner } = await books(t)
	await owner.call('configure_books', { accounts: [account('cash', 'Checking', 'asset', 'debit', { section: 'cash', reconcile: true })] })
	for (const [rowNumber, offsetAccountId] of [[2, 'sales'], [3, 'rent'], [4, 'supplies']]) {
		await owner.call('import_bank_csv', { mode: 'post', csv: statement, accountId: 'cash', mapping, rows: [{ rowNumber, offsetAccountId }] })
	}
	const balance = await owner.call('record_statement_balance', {
		accountId: 'cash', statementDate: '2026-03-31', closingBalance: '35000', periodStart: '2026-03-01', openingBalance: '0',
	})
	// The file of the reconciliation is the statement with one more space: another file, so another document.
	const statementFile = { csv: statement + '\n', mapping }
	const review = await owner.call('reconcile_account', { accountId: 'cash', through: '2026-03-31', statementFile })
	assert.equal(review.status, 'reconciled')
	assert.equal((await owner.call('list_documents')).documents.length, 1)
	const done = await owner.call('reconcile_account', { accountId: 'cash', through: '2026-03-31', statementFile, complete: true })
	assert.equal(done.reconciliation.documents.length, 1)
	const [stored] = done.reconciliation.documents
	assert.deepEqual([stored.sha256, stored.kind, stored.link.type, stored.link.id], [sha256(statementFile.csv), 'statement_csv', 'reconciliation', done.reconciliation.id])
	const { documents } = await owner.call('list_documents', { entityType: 'reconciliation', entityId: done.reconciliation.id })
	assert.match(documents[0].links[0].label, /^Reconciliation of Checking through 2026-03-31$/)
	const listed = await owner.call('list_reconciliations', { accountId: 'cash' })
	assert.equal(listed.reconciliations[0].documents[0].id, stored.id)
	assert.deepEqual(listed.statementBalances.find(({ id }) => id === balance.id).documents, [])
	assert.equal((await owner.call('list_documents')).documents.length, 2)
})

test('Books without a bucket can preview and export, and refuse to post a statement', { timeout: 120_000 }, async (t) => {
	const { url, storage, owner } = await books(t, { documents: false })
	assert.deepEqual((await owner.call('get_books_config')).documents, { stored: false })
	const input = { csv: statement, accountId: 'cash', mapping }
	assert.equal((await owner.call('import_bank_csv', { ...input, mode: 'preview' })).rows[0].status, 'ready')
	await owner.refused('import_bank_csv', {
		...input, mode: 'post', rows: [{ rowNumber: 2, offsetAccountId: 'sales' }],
	}, /Document storage is off/)
	assert.deepEqual((await owner.call('list_journal_entries')).entries, [])
	assert.deepEqual(await bucketFiles(storage), [])
	await owner.refused('list_documents', {}, /Document storage is off/)
	await owner.refused('get_document', { documentId: 'doc_000000000000000000000000' }, /Document storage is off/)
	const exported = await fetch(url + '/exports/csv/trial-balance?asOf=2026-03-31', { headers: { Authorization: 'Bearer ' + agentToken } })
	assert.equal(exported.status, 200)
	assert.match(await exported.text(), /Checking/)
	assert.equal((await fetch(url + '/documents/doc_000000000000000000000000/download?key=0000000000000000&expires=1&signature=' + '0'.repeat(64))).status, 503)
})

test('A backup with --documents copies each stored file by its hash and skips those it has', { timeout: 120_000 }, async (t) => {
	const { spawnSync } = await import('node:child_process')
	const { existsSync, readFileSync } = await import('node:fs')
	const { mkdir, symlink, writeFile } = await import('node:fs/promises')
	const { join } = await import('node:path')
	const { storage, owner } = await books(t)
	// A Wrangler project whose local state is the storage of the Worker.
	const project = join(storage, 'project')
	await mkdir(join(project, '.wrangler'), { recursive: true })
	await symlink(storage, join(project, '.wrangler', 'state'))
	await writeFile(join(project, 'wrangler.json'), JSON.stringify({
		name: 'ledger-backup', compatibility_date: '2026-11-29',
		d1_databases: [{ binding: 'DB', database_name: 'build-plus-ledger' }],
		r2_buckets: [{ binding: 'DOCUMENTS', bucket_name: 'build-plus-ledger-documents' }],
	}))
	await owner.call('import_bank_csv', { mode: 'post', csv: statement, accountId: 'cash', mapping, rows: [{ rowNumber: 2, offsetAccountId: 'sales' }] })
	const output = join(storage, 'backup', 'books.sql')
	const backup = (suffix = '') => spawnSync(process.execPath, ['scripts/backup-book.mjs', '--local', '--config', join(project, 'wrangler.json'), '--documents', '--output', output + suffix], { encoding: 'utf8' })
	const first = backup()
	assert.equal(first.status, 0, first.stdout + first.stderr)
	assert.match(first.stdout, /1 copied, 0 already there/)
	assert.equal(readFileSync(join(storage, 'backup', 'local-documents', sha256(statement)), 'utf8'), statement)
	assert.match(readFileSync(output, 'utf8'), /INSERT INTO "?documents"?/)
	const second = backup('.2')
	assert.equal(second.status, 0, second.stdout + second.stderr)
	assert.match(second.stdout, /0 copied, 1 already there/)
	// A corrupted local backup file is detected by SHA-256 and re-downloaded from R2.
	const backedUp = join(storage, 'backup', 'local-documents', sha256(statement))
	await writeFile(backedUp, 'corrupted')
	const third = backup('.3')
	assert.equal(third.status, 0, third.stdout + third.stderr)
	assert.match(third.stdout, /1 copied, 0 already there/)
	assert.equal(readFileSync(backedUp, 'utf8'), statement)
})

// --- Uploads -------------------------------------------------------------------

/** Bytes that start as a file of the type does, with `fill` after them so each test file has its own hash. */
function fileOf(type, size, fill = 1) {
	const heads = {
		'image/jpeg': [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46],
		'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
		'application/pdf': [...Buffer.from('%PDF-1.7\n')],
		'image/webp': [...Buffer.from('RIFF\0\0\0\0WEBPVP8 ')],
		'image/heic': [0, 0, 0, 0x18, ...Buffer.from('ftypheic')],
	}
	const bytes = Buffer.alloc(size, fill)
	Buffer.from(heads[type]).copy(bytes)
	return bytes
}

const ask = (bytes, more = {}) => ({
	kind: 'receipt', fileName: 'receipt.jpg', contentType: 'image/jpeg', size: bytes.length, sha256: sha256(bytes), ...more,
})
const put = (uploadUrl, bytes) => fetch(uploadUrl, { method: 'PUT', body: bytes })

test('An upload goes through a signed URL that takes one file of one size, type, and hash', { timeout: 180_000 }, async (t) => {
	const { url, storage, owner, grant, post, database } = await books(t)
	const [viewer, bookkeeper, other, accountant] = [await grant('viewer'), await grant('bookkeeper'), await grant('bookkeeper'), await grant('accountant')]
	const receipt = fileOf('image/jpeg', 4096)

	// create_upload refuses a type outside the list, a type of another kind, and a size above 25 MB.
	await viewer.refused('create_upload', ask(receipt), /needs the role bookkeeper/)
	await bookkeeper.refused('create_upload', ask(receipt, { contentType: 'text/html' }), /A document of the kind receipt is .*not text\/html/)
	await bookkeeper.refused('create_upload', ask(receipt, { contentType: 'application/zip' }), /not application\/zip/)
	await bookkeeper.refused('create_upload', ask(receipt, { kind: 'statement_pdf' }), /statement_pdf is application\/pdf/)
	await bookkeeper.refused('create_upload', ask(receipt, { kind: 'export', contentType: 'application/zip' }), /kind/)
	await bookkeeper.refused('create_upload', ask(receipt, { size: 25 * 1024 * 1024 + 1 }), /at most 26214400 bytes/)
	await bookkeeper.refused('create_upload', ask(receipt, { sha256: 'abc' }), /SHA-256/)
	await bookkeeper.refused('create_upload', ask(receipt, { link: { type: 'journal_entry', id: 'none' } }), /no Journal Entry/)
	assert.deepEqual((await bookkeeper.call('list_uploads')).uploads, [])

	// The upload: ask, send, and the response is the document.
	const asked = await bookkeeper.call('create_upload', ask(receipt))
	assert.deepEqual([asked.stored, asked.method, asked.headers], [false, 'PUT', { 'Content-Type': 'image/jpeg', 'Content-Length': '4096' }])
	assert.ok(Date.parse(asked.expiresAt) - Date.now() <= 15 * 60_000 && Date.parse(asked.expiresAt) > Date.now() + 14 * 60_000)
	assert.equal((await bookkeeper.call('get_upload', { uploadId: asked.uploadId })).status, 'waiting')
	// Another bookkeeper does not read it, and an accountant does.
	await other.refused('get_upload', { uploadId: asked.uploadId }, /another grant/)
	assert.equal((await accountant.call('get_upload', { uploadId: asked.uploadId })).requestedBy.id, bookkeeper.id)
	assert.equal((await other.call('list_uploads')).uploads.length, 0)
	assert.equal((await accountant.call('list_uploads')).uploads.length, 1)

	// A changed signature, and the signature of one upload on another, are refused before a byte is read.
	const second = await bookkeeper.call('create_upload', ask(fileOf('image/jpeg', 4096, 2)))
	const changed = new URL(asked.uploadUrl)
	changed.searchParams.set('signature', '0'.repeat(64))
	assert.equal((await put(changed, receipt)).status, 403)
	const swapped = new URL(asked.uploadUrl)
	swapped.pathname = '/documents/uploads/' + second.uploadId
	assert.equal((await put(swapped, fileOf('image/jpeg', 4096, 2))).status, 403)
	assert.equal((await fetch(asked.uploadUrl)).status, 405)
	assert.equal((await bookkeeper.call('get_upload', { uploadId: second.uploadId })).status, 'waiting')
	// A URL past its expiry is refused.
	const past = Math.floor(Date.now() / 1000) - 1
	const expired = await put(await sign(database, url, '/documents/uploads/' + asked.uploadId,
		['upload', asked.uploadId, receipt.length, sha256(receipt), 'image/jpeg'], past), receipt)
	assert.equal(expired.status, 403)
	assert.match((await expired.json()).error, /expired/)

	const sent = await put(asked.uploadUrl, receipt)
	assert.equal(sent.status, 201)
	const { document } = await sent.json()
	assert.deepEqual(
		[document.sha256, document.size, document.kind, document.contentType, document.fileName, document.storedBy.id, document.links],
		[sha256(receipt), 4096, 'receipt', 'image/jpeg', 'receipt.jpg', bookkeeper.id, []],
	)
	const done = await bookkeeper.call('get_upload', { uploadId: asked.uploadId })
	assert.deepEqual([done.status, done.bytesReceived, done.documentId, done.failure], ['stored', 4096, document.id, null])
	// The URL takes one upload.
	const again = await put(asked.uploadUrl, receipt)
	assert.equal(again.status, 409)
	assert.match((await again.json()).error, /was used/)
	// The file downloads as it was sent.
	const read = await viewer.call('get_document', { documentId: document.id })
	assert.ok(Buffer.from(await (await fetch(read.download.downloadUrl)).arrayBuffer()).equals(receipt))

	// A hash that the Books hold gives the document and no URL, and adds the link.
	const entry = await post('2026-03-05', [line('supplies', '4200'), line('cash', '-4200')], { memo: 'Paper' })
	const held = await other.call('create_upload', ask(receipt, { fileName: 'copy.jpg', link: { type: 'journal_entry', id: entry.id } }))
	assert.deepEqual([held.stored, held.uploadUrl, held.document.id, held.document.fileName], [true, undefined, document.id, 'receipt.jpg'])
	assert.deepEqual(held.document.links.map(({ type, id, label, linkedBy }) => [type, id, label, linkedBy]),
		[['journal_entry', entry.id, 'Entry ' + entry.sequence, 'Test bookkeeper']])

	// Each failure stores no document and shows its reason in get_upload.
	const failed = async (meta, body, status, reason) => {
		const upload = await bookkeeper.call('create_upload', meta)
		const response = await put(upload.uploadUrl, body)
		assert.equal(response.status, status)
		assert.match((await response.json()).error, reason)
		const state = await bookkeeper.call('get_upload', { uploadId: upload.uploadId })
		assert.deepEqual([state.status, state.documentId], ['failed', null])
		assert.match(state.failure, reason)
		// A failed URL takes no second upload.
		assert.equal((await put(upload.uploadUrl, body)).status, 409)
	}
	const wrong = fileOf('image/jpeg', 5000, 3)
	await failed(ask(wrong), fileOf('image/jpeg', 5000, 4), 400, /Wrong hash/)
	await failed(ask(wrong), wrong.subarray(0, 4999), 400, /Wrong size/)
	await failed(ask(wrong), Buffer.concat([wrong, Buffer.from([0])]), 400, /Wrong size/)
	const pdf = fileOf('application/pdf', 5000, 5)
	await failed(ask(pdf), pdf, 415, /Wrong type/)
	const binary = fileOf('image/png', 5000, 0)
	await failed(ask(binary, { kind: 'statement_csv', contentType: 'text/csv', fileName: 'statement.csv' }), binary, 415, /Wrong type/)
	const { documents } = await owner.call('list_documents')
	assert.deepEqual(documents.map(({ id }) => id), [document.id])
	// Only the one stored file is in the bucket.
	assert.equal((await bucketFiles(storage)).length, 1)

	// Each type of the list is taken.
	for (const [type, kind] of [['image/png', 'receipt'], ['image/webp', 'receipt'], ['image/heic', 'receipt'], ['application/pdf', 'statement_pdf'], ['application/pdf', 'source']]) {
		const bytes = fileOf(type, 2000, kind.length)
		const upload = await bookkeeper.call('create_upload', ask(bytes, { kind, contentType: type, fileName: 'file' }))
		assert.equal((await put(upload.uploadUrl, bytes)).status, 201, type)
	}
	// An upload that got no byte in its time is expired at the next read.
	await database((db) => db.prepare("UPDATE uploads SET expires_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(second.uploadId))
	assert.equal((await bookkeeper.call('get_upload', { uploadId: second.uploadId })).status, 'expired')
})

test('A slow upload shows the bytes that have come, and a receipt waits until it is linked', { timeout: 180_000 }, async (t) => {
	const { request } = await import('node:http')
	const { owner, post, database } = await books(t)
	const size = 10 * 1024 * 1024
	const receipt = fileOf('image/jpeg', size, 7)
	const asked = await owner.call('create_upload', ask(receipt, { fileName: 'dinner.jpg' }))
	const response = new Promise((resolve, reject) => {
		const upload = request(asked.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg', 'Content-Length': size } }, (incoming) => {
			let body = ''
			incoming.on('data', (chunk) => { body += chunk })
			incoming.on('end', () => resolve({ status: incoming.statusCode, body: JSON.parse(body) }))
		})
		upload.on('error', reject)
		// The first 6 MB, then a wait, then the rest.
		upload.write(receipt.subarray(0, 6 * 1024 * 1024), async () => {
			try {
				let state
				for (let attempt = 0; attempt < 100; attempt++) {
					state = await owner.call('get_upload', { uploadId: asked.uploadId })
					if (state.status === 'receiving' && state.bytesReceived > 0) break
					await new Promise((wait) => setTimeout(wait, 100))
				}
				assert.equal(state.status, 'receiving')
				assert.ok(state.bytesReceived >= 4 * 1024 * 1024 && state.bytesReceived <= 6 * 1024 * 1024, 'bytesReceived was ' + state.bytesReceived)
				assert.equal(state.documentId, null)
				upload.end(receipt.subarray(6 * 1024 * 1024))
			} catch (error) {
				upload.destroy()
				reject(error)
			}
		})
	})
	const { status, body } = await response
	assert.equal(status, 201)
	const stored = await owner.call('get_upload', { uploadId: asked.uploadId })
	assert.deepEqual([stored.status, stored.bytesReceived, stored.documentId], ['stored', size, body.document.id])

	// The receipt has no link: it is in the inbox.
	const inbox = async () => (await owner.call('list_documents', { unlinked: true })).documents.map(({ id }) => id)
	assert.deepEqual(await inbox(), [body.document.id])
	const entry = await post('2026-03-07', [line('supplies', '8800'), line('cash', '-8800')], { memo: 'Dinner with a client' })
	await owner.refused('link_document', { documentId: body.document.id, link: { type: 'bill', id: 'none' } }, /no Bill/)
	await owner.refused('link_document', { documentId: 'doc_none', link: { type: 'journal_entry', id: entry.id } }, /does not exist/)
	const linked = await owner.call('link_document', { documentId: body.document.id, link: { type: 'journal_entry', id: entry.id } })
	assert.deepEqual(linked.links.map(({ type, id }) => [type, id]), [['journal_entry', entry.id]])
	// The same link again changes nothing.
	assert.equal((await owner.call('link_document', { documentId: body.document.id, link: { type: 'journal_entry', id: entry.id } })).links.length, 1)
	assert.deepEqual(await inbox(), [])
	assert.deepEqual((await owner.call('list_documents', { unlinked: false })).documents.map(({ id }) => id), [body.document.id])
	const read = await owner.call('get_journal_entry', { entryId: entry.id })
	assert.deepEqual(read.documents.map(({ id, kind, fileName }) => [id, kind, fileName]), [[body.document.id, 'receipt', 'dinner.jpg']])
	// A dropped connection may leave an upload in `receiving`. A read past its time marks it failed.
	const dropped = await owner.call('create_upload', ask(fileOf('image/jpeg', 3000, 9)))
	await database((db) => db.prepare(`
		UPDATE uploads SET status = 'receiving', expires_at = '2026-01-01T00:00:00.000Z', updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?
	`).run(dropped.uploadId))
	const state = await owner.call('get_upload', { uploadId: dropped.uploadId })
	assert.equal(state.status, 'failed')
	assert.match(state.failure, /connection ended/)
})

test('The CLI uploads a file, and keeps a statement that went in parts as one whole file', { timeout: 180_000 }, async (t) => {
	const { spawnSync } = await import('node:child_process')
	const { writeFile } = await import('node:fs/promises')
	const { join } = await import('node:path')
	const { url, storage, owner, post } = await books(t)
	const env = { ...process.env, LEDGER_URL: url, LEDGER_AGENT_TOKEN: agentToken }
	const cli = (script, ...args) => {
		const result = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' })
		assert.equal(result.status, 0, result.stdout + result.stderr)
		return JSON.parse(result.stdout)
	}
	const entry = await post('2026-03-05', [line('supplies', '4200'), line('cash', '-4200')], { memo: 'Paper' })
	const receiptPath = join(storage, 'paper.pdf')
	const receipt = fileOf('application/pdf', 3000, 6)
	await writeFile(receiptPath, receipt)
	const document = cli('scripts/upload-document.mjs', receiptPath, '--kind', 'receipt', '--link', 'journal_entry:' + entry.id)
	assert.deepEqual([document.sha256, document.fileName, document.contentType, document.links.map(({ id }) => id)],
		[sha256(receipt), 'paper.pdf', 'application/pdf', [entry.id]])
	// The same file again is not sent again.
	assert.equal(cli('scripts/upload-document.mjs', receiptPath, '--kind', 'receipt').id, document.id)

	const pdf = fileOf('application/pdf', 3000, 7)
	const pdfPath = join(storage, 'bank-statement.pdf')
	await writeFile(pdfPath, pdf)
	const source = cli('scripts/upload-document.mjs', pdfPath, '--kind', 'statement_pdf')

	// A statement of 1,200 rows goes in two parts. Both link to the whole file and the original PDF.
	const rows = Array.from({ length: 1200 }, (_, index) =>
		`2026-03-${String(index % 28 + 1).padStart(2, '0')},Card sale ${index + 1},${index + 1}.00`)
	const whole = '\uFEFFDate,Description,Amount\r\n' + rows.join('\r\n') + '\r\n'
	const csvPath = join(storage, 'march.csv')
	const optionsPath = join(storage, 'options.json')
	await writeFile(csvPath, whole)
	await writeFile(optionsPath, JSON.stringify({ accountId: 'cash', mapping, sourceDocumentIds: [source.id], rows: [{ rowNumber: 2, offsetAccountId: 'sales' }, { rowNumber: 1201, offsetAccountId: 'sales' }] }))
	const imported = cli('scripts/import-bank.mjs', csvPath, optionsPath)
	assert.equal(imported.chunks.length, 2)
	assert.deepEqual(imported.rows.map(({ status }) => status), ['posted', 'posted'])
	assert.equal(imported.document.sha256, sha256(whole))
	const stored = await owner.call('get_document', { documentId: imported.document.id })
	assert.deepEqual([stored.kind, stored.fileName, stored.size], ['statement_csv', 'march.csv', Buffer.byteLength(whole)])
	assert.deepEqual(Buffer.from(await (await fetch(stored.download.downloadUrl)).arrayBuffer()), Buffer.from(whole))
	assert.deepEqual(stored.links.map(({ type, id }) => [type, id]), imported.chunks.map(({ fingerprint }) => ['statement_file', fingerprint]))
	const fromPdf = await owner.call('get_document', { documentId: source.id })
	assert.deepEqual(Buffer.from(await (await fetch(fromPdf.download.downloadUrl)).arrayBuffer()), pdf)
	const ofPart = await owner.call('list_documents', { entityType: 'statement_file', entityId: imported.chunks[0].fingerprint })
	assert.deepEqual(ofPart.documents.map(({ sha256: hash }) => hash).sort(), [imported.chunks[0].fingerprint, sha256(whole), sha256(pdf)].sort())
	const row = await owner.call('get_journal_entry', { entryId: imported.rows[0].journalEntryId })
	assert.ok(row.documents.some(({ id }) => id === source.id))
	assert.ok(row.documents.some(({ id }) => id === stored.id))
	assert.equal(row.documents.length, 3)
	await owner.refused('import_bank_csv', {
		mode: 'post', csv: statement, accountId: 'cash', mapping, sourceDocumentIds: [document.id],
		rows: [{ rowNumber: 2, offsetAccountId: 'sales' }],
	}, /must be a statement CSV or PDF/)
	// A statement row takes a link by its sourceKey.
	const linked = await owner.call('link_document', { documentId: document.id, link: { type: 'statement_row', id: row.statementRows[0].sourceKey } })
	assert.match(linked.links.at(-1).label, /^2026-03-01 Card sale 1$/)
})

// --- Stored exports ----------------------------------------------------------------

test('An export of a closed period is stored at its first download and read from the bucket after it', { timeout: 240_000 }, async (t) => {
	const { url, storage, owner, grant, post, database } = await books(t)
	const viewer = await grant('viewer')
	const get = (path, token = viewer.token) => fetch(url + path, { headers: { Authorization: 'Bearer ' + token } })
	const supplier = await owner.call('save_contact', { name: 'Ash Supply', tax: { registrationNumber: '12-3456789' } })
	await post('2025-02-03', [line('cash', '900000'), line('capital', '-900000')], { memo: 'Capital' })
	await post('2025-06-10', [line('supplies', '250000'), line('cash', '-250000')], { memo: 'Lumber', contactId: supplier.id })
	await post('2026-02-10', [line('cash', '120000'), line('sales', '-120000')], { memo: 'February work' })
	const journal2025 = '/exports/csv/journal?from=2025-01-01&to=2025-12-31'

	// An export of an open period streams live each time, and nothing stores it.
	assert.equal((await get(journal2025)).headers.get('x-stored-export'), null)
	assert.equal((await owner.call('export_csv', { report: 'journal', from: '2025-01-01', to: '2025-12-31' })).download.stored, undefined)
	assert.deepEqual((await viewer.call('list_stored_exports')).exports, [])

	const close = await owner.call('close_period', { periodEnd: '2025-12-31' })
	const before = await viewer.call('export_csv', { report: 'journal', from: '2025-01-01', to: '2025-12-31' })
	assert.equal(before.download.stored.status, 'not_built')
	// The first download builds the export and streams it. The second reads the bucket: the same bytes, with a length.
	const first = await get(journal2025)
	assert.deepEqual([first.status, first.headers.get('x-stored-export')], [200, null])
	const bytes = Buffer.from(await first.arrayBuffer())
	const second = await get(journal2025)
	const exportId = second.headers.get('x-stored-export')
	assert.match(exportId, /^exp_[0-9a-f]{24}$/)
	assert.equal(second.headers.get('content-length'), String(bytes.length))
	assert.match(second.headers.get('content-disposition'), /journal-2025-01-01-to-2025-12-31\.csv/)
	assert.ok(Buffer.from(await second.arrayBuffer()).equals(bytes))
	const stored = await viewer.call('get_stored_export', { exportId })
	assert.deepEqual(
		[stored.status, stored.kind, stored.parameters, stored.close.id, stored.close.periodEnd, stored.document.sha256, stored.document.size, stored.journalLines, stored.startedBy.id],
		['stored', 'csv', { kind: 'csv', report: 'journal', from: '2025-01-01', to: '2025-12-31', basis: 'accrual' }, close.id, '2025-12-31', sha256(bytes), bytes.length, 4, viewer.id],
	)
	// The rows of the file: the header and the four lines.
	assert.equal(stored.rowsWritten, 5)
	// The document of the export, and the signed URL of the tool.
	const document = await viewer.call('get_document', { documentId: stored.document.id })
	assert.deepEqual([document.kind, document.contentType, document.links.map(({ type, id }) => [type, id])], ['export', 'text/csv', [['export', exportId]]])
	const tool = await viewer.call('export_csv', { report: 'journal', from: '2025-01-01', to: '2025-12-31' })
	assert.deepEqual([tool.download.stored.status, tool.download.stored.exportId, tool.download.stored.sha256], ['stored', exportId, sha256(bytes)])
	assert.ok(Buffer.from(await (await fetch(tool.download.stored.downloadUrl)).arrayBuffer()).equals(bytes))
	// The same request from another grant, and other dates of the closed year, and the open year.
	assert.equal((await get(journal2025, agentToken)).headers.get('x-stored-export'), exportId)
	assert.equal((await get('/exports/csv/journal?from=2025-01-01&to=2025-06-30')).headers.get('x-stored-export'), null)
	await (await get('/exports/csv/journal?from=2026-01-01&to=2026-02-28')).arrayBuffer()
	assert.equal((await get('/exports/csv/journal?from=2026-01-01&to=2026-02-28')).headers.get('x-stored-export'), null)
	assert.equal((await viewer.call('list_stored_exports')).exports.length, 2)

	// The year-end package without tax IDs is stored. The package of an owner holds tax IDs and is never stored.
	const packagePath = '/exports/year-end?fiscalYear=2025&threshold=100000'
	const firstPackage = Buffer.from(await (await get(packagePath)).arrayBuffer())
	const secondPackage = await get(packagePath)
	assert.match(secondPackage.headers.get('x-stored-export'), /^exp_/)
	assert.ok(Buffer.from(await secondPackage.arrayBuffer()).equals(firstPackage))
	assert.ok(!firstPackage.includes('12-3456789'))
	for (let attempt = 0; attempt < 2; attempt++) {
		const withTaxIds = await get(packagePath, agentToken)
		assert.equal(withTaxIds.headers.get('x-stored-export'), null)
		await withTaxIds.arrayBuffer()
	}
	const ownerTool = await owner.call('export_year_end_package', { fiscalYear: 2025, threshold: '100000' })
	assert.equal(ownerTool.download.stored, undefined)
	assert.equal((await viewer.call('export_year_end_package', { fiscalYear: 2025, threshold: '100000' })).download.stored.status, 'stored')
	const packages = (await viewer.call('list_stored_exports')).exports.filter(({ kind }) => kind === 'year_end')
	assert.deepEqual(packages.map(({ status, parameters }) => [status, parameters]),
		[['stored', { kind: 'year_end', fiscalYear: 2025, threshold: '100000', basis: 'accrual' }]])

	// A request for an export that builds gets the status and starts no second build.
	const building = { kind: 'csv', report: 'trial-balance', asOf: '2025-12-31', basis: 'accrual' }
	await database((db) => db.prepare(`
		INSERT INTO stored_exports (id, kind, request, basis, last_date, close_id, file_name, status, journal_lines, rows_written, started_at, started_by)
		VALUES ('exp_aaaaaaaaaaaaaaaaaaaaaaaa', 'csv', ?, 'accrual', '2025-12-31', ?, 'trial-balance-2025-12-31.csv', 'building', 4, 2, ?, 'root')
	`).run(JSON.stringify(building), close.id, new Date().toISOString()))
	const waiting = await get('/exports/csv/trial-balance?asOf=2025-12-31')
	assert.deepEqual([waiting.status, waiting.headers.get('retry-after')], [202, '2'])
	const status = await waiting.json()
	assert.deepEqual([status.status, status.exportId, status.rowsWritten, status.journalLines], ['building', 'exp_aaaaaaaaaaaaaaaaaaaaaaaa', 2, 4])
	assert.equal((await viewer.call('export_csv', { report: 'trial-balance', asOf: '2025-12-31' })).download.stored.status, 'building')
	assert.equal((await viewer.call('list_stored_exports')).exports.filter(({ parameters }) => parameters.report === 'trial-balance').length, 1)
	// A build that ended with no result is failed at the next request, which builds the export.
	await database((db) => db.prepare("UPDATE stored_exports SET started_at = '2026-01-01T00:00:00.000Z' WHERE id = 'exp_aaaaaaaaaaaaaaaaaaaaaaaa'").run())
	const rebuilt = await get('/exports/csv/trial-balance?asOf=2025-12-31')
	assert.equal(rebuilt.status, 200)
	await rebuilt.arrayBuffer()
	assert.equal((await viewer.call('get_stored_export', { exportId: 'exp_aaaaaaaaaaaaaaaaaaaaaaaa' })).status, 'failed')
	assert.match((await get('/exports/csv/trial-balance?asOf=2025-12-31')).headers.get('x-stored-export'), /^exp_(?!a{24})/)

	// A reopen keeps the stored export with its close. The next close gets a new one, with the correction.
	await owner.call('reopen_period', { periodEnd: '2025-12-31', reason: 'A late Bill' })
	assert.equal((await get(journal2025)).headers.get('x-stored-export'), null)
	await post('2025-12-30', [line('rent', '50000'), line('cash', '-50000')], { memo: 'December rent' })
	const closedAgain = await owner.call('close_period', { periodEnd: '2025-12-31' })
	const corrected = Buffer.from(await (await get(journal2025)).arrayBuffer())
	assert.ok(corrected.includes('December rent') && !bytes.includes('December rent'))
	const latest = await get(journal2025)
	const newExportId = latest.headers.get('x-stored-export')
	assert.notEqual(newExportId, exportId)
	assert.ok(Buffer.from(await latest.arrayBuffer()).equals(corrected))
	const [old, next] = await Promise.all([exportId, newExportId].map((id) => viewer.call('get_stored_export', { exportId: id })))
	assert.deepEqual([old.close.id, Boolean(old.close.reopenedAt), next.close.id, next.close.reopenedAt], [close.id, true, closedAgain.id, null])
	assert.notEqual(next.document.id, old.document.id)
	// The Books still have the file that the first reader got.
	const kept = await viewer.call('get_document', { documentId: old.document.id })
	assert.ok(Buffer.from(await (await fetch(kept.download.downloadUrl)).arrayBuffer()).equals(bytes))
	// A stored export has no update and no delete.
	await database((db) => {
		assert.throws(() => db.prepare("UPDATE stored_exports SET file_name = 'x' WHERE id = ?").run(exportId), /stored_export_fixed/)
		assert.throws(() => db.prepare('DELETE FROM stored_exports').run(), /stored_export_fixed/)
	})
	// Each object of the bucket is a document: no part of a build stays.
	const keys = await bucketFiles(storage)
	assert.ok(keys.length >= 4 && keys.every((key) => /^sha256\/[0-9a-f]{64}$/.test(key)), keys.join(', '))

	// The CLI downloads the stored copy.
	const { spawnSync } = await import('node:child_process')
	const { readFileSync } = await import('node:fs')
	const { join } = await import('node:path')
	const out = join(storage, 'journal.csv')
	const cli = spawnSync(process.execPath, ['scripts/export-books.mjs', 'csv', 'journal', '--from', '2025-01-01', '--to', '2025-12-31', '--out', out],
		{ env: { ...process.env, LEDGER_URL: url, LEDGER_AGENT_TOKEN: viewer.token }, encoding: 'utf8' })
	assert.equal(cli.status, 0, cli.stdout + cli.stderr)
	assert.ok(readFileSync(out).equals(corrected))
})

test('A large export goes to the bucket in parts and ends at the key of its hash', { timeout: 120_000 }, async (t) => {
	const { url, storage } = await startWorker(t, { script: 'test/collector-entry.ts' })
	// 12 MB: two parts of 5 MiB and a last part.
	const size = 12_000_000
	const hash = createHash('sha256')
	for (let written = 0, index = 0; written < size; index++) {
		const chunk = Buffer.alloc(Math.min(700_001, size - written), index % 251)
		hash.update(chunk)
		written += chunk.length
	}
	const expected = hash.digest('hex')
	const result = await (await fetch(`${url}/collect?size=${size}`)).json()
	assert.deepEqual(result, { sha256: expected, size, storedSize: size, checksum: expected, temporary: false })
	assert.deepEqual(await bucketFiles(storage), ['sha256/' + expected])
	// A small file is one put.
	const small = await (await fetch(`${url}/collect?size=1000`)).json()
	assert.deepEqual([small.size, small.storedSize, small.temporary, small.checksum], [1000, 1000, false, small.sha256])
})

// --- Retention, hold, purge, and verify ---------------------------------------------

/** Stores a file through an upload and returns its document. */
async function store(client, bytes, more = {}) {
	const asked = await client.call('create_upload', ask(bytes, more))
	const response = await put(asked.uploadUrl, bytes)
	assert.equal(response.status, 201)
	return (await response.json()).document
}

test('A purge waits for the retention date, a lifted hold, and a closed period', { timeout: 180_000 }, async (t) => {
	const { owner, grant, post, database } = await books(t)
	const accountant = await grant('accountant')
	const year = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date()))
	const first = await store(owner, fileOf('image/jpeg', 3000, 1))
	assert.equal(first.retainUntil, `${year + 7}-12-31`)
	// The setting changes what later documents get, not earlier ones.
	await accountant.refused('configure_books', { documentRetentionYears: 101 }, /documentRetentionYears|100/)
	assert.equal((await accountant.call('configure_books', { documentRetentionYears: 10 })).books.documentRetentionYears, 10)
	assert.equal((await owner.call('get_books_config')).documents.retentionYears, 10)
	const second = await store(owner, fileOf('image/jpeg', 3000, 2))
	assert.equal(second.retainUntil, `${year + 10}-12-31`)
	assert.equal((await owner.call('get_document', { documentId: first.id })).retainUntil, `${year + 7}-12-31`)
	const change = (await owner.call('list_changes', { entityType: 'books' })).changes[0]
	assert.deepEqual([change.before.documentRetentionYears, change.after.documentRetentionYears], [7, 10])

	// A purge needs an owner, and is refused before the retention date.
	await accountant.refused('purge_document', { documentId: first.id, reason: 'Too early' }, /needs the role owner/)
	await accountant.refused('hold_document', { documentId: first.id, hold: true, reason: 'Audit' }, /needs the role owner/)
	await owner.refused('purge_document', { documentId: first.id, reason: 'Too early' }, new RegExp(`keep this document until ${year + 7}-12-31`))
	// The retention date of the first document passes. Only a change behind the Worker moves it: the test drops the guard to do so.
	await database((db) => {
		const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'document_keep_update'").get()
		db.exec('DROP TRIGGER document_keep_update')
		db.prepare("UPDATE documents SET retain_until = '2025-12-31' WHERE id = ?").run(first.id)
		db.exec(sql)
	})
	// Under a hold, no purge.
	const held = await owner.call('hold_document', { documentId: first.id, hold: true, reason: 'A dispute with the supplier' })
	assert.deepEqual([held.hold, held.holds.map(({ hold, reason, setBy }) => [hold, reason, setBy])],
		[true, [[true, 'A dispute with the supplier', 'Owner token of the deployment']]])
	await owner.refused('purge_document', { documentId: first.id, reason: 'Erase' }, /legal hold/)
	await database((db) => {
		assert.throws(() => db.prepare("UPDATE documents SET purged_at = '2026-06-01T00:00:00.000Z', purged_by = 'root', purge_reason = 'x' WHERE id = ?").run(first.id), /document_on_hold/)
		assert.throws(() => db.prepare('UPDATE documents SET hold = 0 WHERE id = ?').run(first.id), /document_fixed/)
		assert.throws(() => db.prepare('DELETE FROM document_holds').run(), /document_hold_fixed/)
	})
	const lifted = await owner.call('hold_document', { documentId: first.id, hold: false, reason: 'The dispute ended' })
	assert.deepEqual([lifted.hold, lifted.holds.length], [false, 2])
	// A lift of a hold that is not on records nothing.
	assert.equal((await owner.call('hold_document', { documentId: first.id, hold: false, reason: 'Again' })).holds.length, 2)

	// A document of a record in an open period stays.
	const entry = await post('2025-11-05', [line('supplies', '4200'), line('cash', '-4200')], { memo: 'Paper' })
	await owner.call('link_document', { documentId: first.id, link: { type: 'journal_entry', id: entry.id } })
	await owner.refused('purge_document', { documentId: first.id, reason: 'Erase' }, /open period: journal_entry .* \(2025-11-05\)/)
	await owner.call('close_period', { periodEnd: '2025-12-31' })

	const before = await owner.call('get_document', { documentId: first.id })
	assert.equal((await fetch(before.download.downloadUrl)).status, 200)
	const purged = await owner.call('purge_document', { documentId: first.id, reason: 'The supplier asked to erase it' })
	assert.deepEqual([purged.sha256, purged.purged.reason, purged.purged.by], [first.sha256, 'The supplier asked to erase it', 'Owner token of the deployment'])
	// After a purge the download is 410, and the row has its hash and no URL.
	const gone = await fetch(before.download.downloadUrl)
	assert.equal(gone.status, 410)
	assert.match((await gone.json()).error, /purged/)
	const after = await owner.call('get_document', { documentId: first.id })
	assert.deepEqual([after.sha256, after.download, after.links.length], [first.sha256, null, 1])
	assert.equal((await owner.call('list_documents')).documents.find(({ id }) => id === first.id).purged.reason, 'The supplier asked to erase it')
	// A second purge changes nothing, a purged document takes no hold, and the Books do not store the file again.
	assert.equal((await owner.call('purge_document', { documentId: first.id, reason: 'Again' })).purged.reason, 'The supplier asked to erase it')
	await owner.refused('hold_document', { documentId: first.id, hold: true, reason: 'Late' }, /purged/)
	await owner.refused('create_upload', ask(fileOf('image/jpeg', 3000, 1)), /purged the document/)
	await database((db) => {
		assert.throws(() => db.prepare("UPDATE documents SET purge_reason = 'other' WHERE id = ?").run(first.id), /document_purged/)
	})
	const verify = await accountant.call('verify_documents')
	assert.deepEqual([verify.verified, verify.documents, verify.purgedDocuments, verify.objects], [true, 1, 1, 1])
})

test('verify_documents and the close show a file that was deleted or changed behind the Worker', { timeout: 180_000 }, async (t) => {
	const { storage, owner, grant, post } = await books(t)
	const [bookkeeper, accountant] = [await grant('bookkeeper'), await grant('accountant')]
	const entries = []
	const documents = []
	for (const fill of [1, 2, 3]) {
		const entry = await post('2026-03-0' + fill, [line('supplies', String(fill * 1000)), line('cash', String(-fill * 1000))], { memo: 'Receipt ' + fill })
		entries.push(entry)
		documents.push(await store(owner, fileOf('image/jpeg', 3000, fill), { link: { type: 'journal_entry', id: entry.id } }))
	}
	// A receipt of April is outside the period of the close.
	const april = await post('2026-04-02', [line('supplies', '500'), line('cash', '-500')], { memo: 'April receipt' })
	const later = await store(owner, fileOf('image/jpeg', 3000, 4), { link: { type: 'journal_entry', id: april.id } })
	await bookkeeper.refused('verify_documents', {}, /needs the role accountant/)
	const clean = await accountant.call('verify_documents', { documentId: documents[0].id })
	assert.deepEqual([clean.verified, clean.documents, clean.objects, clean.findings, clean.objectsWithNoDocument], [true, 4, 4, [], []])
	assert.deepEqual(clean.read, { documentId: documents[0].id, sha256: documents[0].sha256, bytesSha256: documents[0].sha256, matches: true })
	const status = await owner.call('get_close_status', { periodEnd: '2026-03-31' })
	assert.deepEqual(status.review.checks.find(({ check }) => check === 'documents_verified'),
		{ check: 'documents_verified', severity: 'info', passed: true, count: 0, amount: '0', documentIds: [] })

	// Behind the Worker: one object is deleted, one is replaced, one of April is deleted, and one object has no document.
	await tamperBucket(storage, (db) => {
		db.prepare('DELETE FROM _mf_objects WHERE key = ?').run('sha256/' + documents[0].sha256)
		db.prepare('DELETE FROM _mf_objects WHERE key = ?').run('sha256/' + later.sha256)
		const replaced = db.prepare('SELECT * FROM _mf_objects WHERE key = ?').get('sha256/' + documents[1].sha256)
		db.prepare('UPDATE _mf_objects SET checksums = ? WHERE key = ?').run(replaced.checksums.replace(documents[1].sha256, '0'.repeat(64)), replaced.key)
		const copy = db.prepare('SELECT * FROM _mf_objects WHERE key = ?').get('sha256/' + documents[2].sha256)
		db.prepare(`
			INSERT INTO _mf_objects (key, blob_id, version, size, etag, uploaded, checksums, http_metadata, custom_metadata)
			VALUES ('stray/file', ?, 'stray', ?, ?, ?, ?, ?, ?)
		`).run(copy.blob_id, copy.size, copy.etag, copy.uploaded, copy.checksums, copy.http_metadata, copy.custom_metadata)
	})
	const verify = await accountant.call('verify_documents')
	assert.equal(verify.verified, false)
	assert.deepEqual(verify.findings.map(({ documentId, problem }) => [documentId, problem]).sort(), [
		[documents[0].id, 'missing'], [documents[1].id, 'changed'], [later.id, 'missing'],
	].sort())
	assert.match(verify.findings.find(({ problem }) => problem === 'changed').detail, /SHA-256 0{64}/)
	assert.deepEqual(verify.objectsWithNoDocument, [{ key: 'stray/file', size: 3000 }])
	// The download of a document whose file is gone says so.
	const lost = await owner.call('get_document', { documentId: documents[0].id })
	const response = await fetch(lost.download.downloadUrl)
	assert.equal(response.status, 404)
	assert.match((await response.json()).error, /missing from the bucket/)

	// The close runs the check for the documents of its period. It has severity info: it does not stop the close.
	const review = (await owner.call('get_close_status', { periodEnd: '2026-03-31' })).review
	const check = review.checks.find(({ check: name }) => name === 'documents_verified')
	assert.deepEqual([check.severity, check.passed, check.count, [...check.documentIds].sort()], ['info', false, 2, [documents[0].id, documents[1].id].sort()])
	assert.deepEqual([review.checksPass, review.acknowledgedChecksPass, review.infoChecksPass, review.reviewChecksPass], [true, true, false, false])
	const close = await owner.call('close_period', { periodEnd: '2026-03-31' })
	assert.equal(close.checks.find(({ check: name }) => name === 'documents_verified').count, 2)
	assert.equal((await owner.call('get_close_status')).closes[0].checks.find(({ check: name }) => name === 'documents_verified').passed, false)
})

// --- The browser Ledger --------------------------------------------------------------

test('The browser uploads, links, and downloads with the session of a person, as their grant', { timeout: 180_000 }, async (t) => {
	const { url, owner, post } = await books(t)
	// Each person signs in with a passkey, and the session works as their grant.
	const session = async (name, role) => {
		const { cookie, grant } = await personSession(url, owner.call, { name, role })
		return {
			grant,
			get: (path) => fetch(url + '/ledger/api/' + path, { headers: { Cookie: cookie } }),
			post: (path, body, headers = { Origin: url }) => fetch(url + '/ledger/api/' + path, {
				method: 'POST', headers: { Cookie: cookie, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
			}),
			page: (path) => fetch(url + path, { headers: { Cookie: cookie } }),
		}
	}
	const [reader, writer] = [await session('Test viewer', 'viewer'), await session('Test bookkeeper', 'bookkeeper')]
	assert.deepEqual((await (await reader.get('config')).json()).documents, { stored: true, maxUploadBytes: 25 * 1024 * 1024 })
	assert.equal((await writer.page('/ledger/documents')).status, 200)
	// The page of the app allows a request to this origin only, so the upload goes to the Worker.
	assert.match((await writer.page('/ledger/documents')).headers.get('content-security-policy'), /connect-src 'self'/)

	// A bookkeeper asks for an upload in the browser and sends the file to the signed URL.
	const entry = await post('2026-03-05', [line('supplies', '4200'), line('cash', '-4200')], { memo: 'Paper' })
	const receipt = fileOf('image/jpeg', 6000, 8)
	const meta = { kind: 'receipt', fileName: 'paper.jpg', contentType: 'image/jpeg', size: receipt.length, sha256: sha256(receipt) }
	assert.equal((await reader.post('uploads', meta)).status, 403)
	// A write from another site, or with no Origin, is refused. With no Origin, the browser must say that the page is of this origin.
	assert.equal((await writer.post('uploads', meta, { Origin: 'https://example.com' })).status, 403)
	assert.equal((await writer.post('uploads', meta, {})).status, 403)
	assert.equal((await writer.post('uploads', meta, { 'Sec-Fetch-Site': 'cross-site' })).status, 403)
	// No session writes nothing.
	assert.equal((await fetch(url + '/ledger/api/uploads', { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify(meta) })).status, 401)
	assert.equal((await writer.post('uploads', { ...meta, contentType: 'text/html' })).status, 400)
	const asked = await writer.post('uploads', meta)
	assert.equal(asked.status, 200)
	const ticket = await asked.json()
	assert.equal(new URL(ticket.uploadUrl).origin, url)
	// The uploads of each grant show to each reader of the page while they are on their way.
	const inFlight = (await (await reader.get('uploads')).json()).uploads
	assert.deepEqual(inFlight.map(({ id, status, requestedBy }) => [id, status, requestedBy.name]), [[ticket.uploadId, 'waiting', 'Test bookkeeper']])
	const sent = await put(ticket.uploadUrl, receipt)
	assert.equal(sent.status, 201)
	const { document } = await sent.json()
	assert.equal(document.storedBy.id, writer.grant.id)

	// The receipt waits with no link, and the bookkeeper links it.
	const waiting = await (await reader.get('documents?unlinked=1')).json()
	assert.deepEqual(waiting.documents.map(({ id }) => id), [document.id])
	const link = { type: 'journal_entry', id: entry.id }
	assert.equal((await reader.post(`documents/${document.id}/links`, link)).status, 403)
	assert.equal((await writer.post(`documents/${document.id}/links`, { type: 'journal_entry', id: 'none' })).status, 404)
	const linked = await writer.post(`documents/${document.id}/links`, link)
	assert.equal(linked.status, 200)
	assert.deepEqual((await linked.json()).links.map(({ label }) => label), ['Entry ' + entry.sequence])
	assert.deepEqual((await (await reader.get('documents?unlinked=1')).json()).documents, [])
	// The entry shows its document.
	const detail = await (await reader.get('entries/' + entry.id)).json()
	assert.deepEqual(detail.documents.map(({ id, fileName, link: ref }) => [id, fileName, ref.type]), [[document.id, 'paper.jpg', 'journal_entry']])

	// A viewer gets a download URL with a POST, and no page holds one.
	assert.equal((await reader.post(`documents/${document.id}/download`, undefined, {})).status, 403)
	const download = await reader.post(`documents/${document.id}/download`)
	assert.equal(download.status, 200)
	const { downloadUrl } = await download.json()
	assert.ok(Buffer.from(await (await fetch(downloadUrl)).arrayBuffer()).equals(receipt))
	assert.equal((await reader.post('documents/doc_none/download')).status, 404)
	assert.equal(JSON.stringify(await (await reader.get('documents')).json()).includes('signature='), false)
	// The stored exports of the Exports page.
	assert.deepEqual(await (await reader.get('stored-exports')).json(), { exports: [] })
	assert.equal((await owner.call('list_documents')).documents.length, 1)
})

test('A pre-issued upload URL refuses a file whose SHA-256 was purged before upload and leaves no R2 object', { timeout: 180_000 }, async (t) => {
	const { owner, storage, database } = await books(t)
	const receipt = fileOf('image/jpeg', 4096, 11)
	const first = await owner.call('create_upload', ask(receipt, { fileName: 'purge-race.jpg' }))
	const second = await owner.call('create_upload', ask(receipt, { fileName: 'purge-race-2.jpg' }))
	const sent = await put(first.uploadUrl, receipt)
	assert.equal(sent.status, 201)
	const { document } = await sent.json()

	// Make the document eligible for purge and purge it before the second pre-issued URL is used.
	await database((db) => {
		db.prepare('DROP TRIGGER document_keep_update').run()
		db.prepare("UPDATE documents SET retain_until = '2020-01-01' WHERE id = ?").run(document.id)
	})
	// Recreate the database connection's purge via MCP tool (retention already passed).
	await owner.call('purge_document', { documentId: document.id, reason: 'Retention ended' })
	assert.equal((await bucketFiles(storage)).length, 0)

	// Using the pre-issued second upload URL now refuses with 409 and stores no bytes in R2.
	const raced = await put(second.uploadUrl, receipt)
	assert.equal(raced.status, 409)
	assert.match((await raced.json()).error, /purged/)
	assert.equal((await bucketFiles(storage)).length, 0)
	const state = await owner.call('get_upload', { uploadId: second.uploadId })
	assert.equal(state.status, 'failed')
	assert.equal(state.documentId, null)
})

test('Purged stored exports report status purged and upload CLI reports stored document ID on secondary link failure', { timeout: 180_000 }, async (t) => {
	const { url, storage, owner, post, database } = await books(t)
	const entry = await post('2025-01-15', [line('cash', '10000'), line('sales', '-10000')], { memo: 'Jan sale' })
	await owner.call('close_period', { periodEnd: '2025-01-31', acceptFailedChecks: true, note: 'Test close' })

	// Trigger a stored CSV export for the closed period, then purge its backing document.
	const initial = await owner.call('export_csv', { report: 'trial-balance', asOf: '2025-01-31' })
	assert.equal(initial.download.stored.status, 'not_built')
	const downloaded = await fetch(initial.download.url, { headers: { Authorization: 'Bearer ' + agentToken } })
	assert.equal(downloaded.status, 200)
	await downloaded.text()
	const stored = await owner.call('export_csv', { report: 'trial-balance', asOf: '2025-01-31' })
	assert.equal(stored.download.stored.status, 'stored')
	const docId = stored.download.stored.documentId
	await database((db) => {
		db.prepare('DROP TRIGGER document_keep_update').run()
		db.prepare("UPDATE documents SET retain_until = '2020-01-01' WHERE id = ?").run(docId)
	})
	await owner.call('purge_document', { documentId: docId, reason: 'Retention ended' })
	const afterPurge = await owner.call('export_csv', { report: 'trial-balance', asOf: '2025-01-31' })
	assert.equal(afterPurge.download.stored.status, 'purged')
	assert.equal(afterPurge.download.stored.documentId, docId)
	assert.equal(afterPurge.download.stored.retryAfterSeconds, undefined)
	assert.match(afterPurge.download.stored.note, /purged/i)

	// Secondary link failure in upload CLI reports the already-stored document ID and link_document guidance.
	const { spawnSync } = await import('node:child_process')
	const { writeFile } = await import('node:fs/promises')
	const { join } = await import('node:path')
	const receiptPath = join(storage, 'multi-link.jpg')
	await writeFile(receiptPath, fileOf('image/jpeg', 2048, 13))
	const cli = spawnSync(process.execPath, [
		'scripts/upload-document.mjs', receiptPath, '--kind', 'receipt',
		'--link', `journal_entry:${entry.id}`, '--link', 'bill:nonexistent-bill',
	], {
		encoding: 'utf8',
		env: { ...process.env, LEDGER_URL: url, LEDGER_AGENT_TOKEN: agentToken },
	})
	assert.equal(cli.status, 1)
	assert.match(cli.stderr, /already stored as document doc_.*link_document/)
})
