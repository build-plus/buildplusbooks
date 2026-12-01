import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { agentToken, bucketFiles, connect, databaseFile, startWorker } from './worker.mjs'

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
	assert.deepEqual((await owner.call('get_books_config')).documents, { stored: true, retentionYears: 7 })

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

test('Books with no bucket import and export as before, and the document tools say that storage is off', { timeout: 120_000 }, async (t) => {
	const { url, storage, owner } = await books(t, { documents: false })
	assert.deepEqual((await owner.call('get_books_config')).documents, { stored: false })
	const posted = await owner.call('import_bank_csv', {
		mode: 'post', csv: statement, accountId: 'cash', mapping, rows: [{ rowNumber: 2, offsetAccountId: 'sales' }],
	})
	assert.equal(posted.rows[0].status, 'posted')
	assert.equal(posted.document, undefined)
	assert.deepEqual(await bucketFiles(storage), [])
	const entry = await owner.call('get_journal_entry', { entryId: posted.rows[0].journalEntryId })
	assert.deepEqual(entry.documents, [])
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
	const backup = () => spawnSync(process.execPath, ['scripts/backup-book.mjs', '--local', '--config', join(project, 'wrangler.json'), '--documents', '--output', output + (existsSync(output) ? '.2' : '')], { encoding: 'utf8' })
	const first = backup()
	assert.equal(first.status, 0, first.stdout + first.stderr)
	assert.match(first.stdout, /1 copied, 0 already there/)
	assert.equal(readFileSync(join(storage, 'backup', 'local-documents', sha256(statement)), 'utf8'), statement)
	assert.match(readFileSync(output, 'utf8'), /INSERT INTO "?documents"?/)
	const second = backup()
	assert.equal(second.status, 0, second.stdout + second.stderr)
	assert.match(second.stdout, /0 copied, 1 already there/)
})
