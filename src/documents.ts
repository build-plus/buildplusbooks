import { z } from 'zod'
import {
	currentBooks,
	getBooksConfig,
	LedgerError,
	postalAddress,
	postJournalEntry,
	postJournalEntrySchema,
	readListCursor,
	reverseJournalEntry,
	writeListCursor,
} from './core'
import { currentActor } from './actor'
import { changeStatement, diff, orderedJson } from './changes'

export const id = z.string().trim().min(1).max(128)
const shortText = z.string().trim().min(1).max(200)
const revision = z.number().int().positive()
const journalLine = postJournalEntrySchema.shape.lines.element.shape
const accountId = journalLine.accountId
const coding = journalLine.coding.unwrap()
const maximumAmount = 9000000000000000n
export const minorAmount = z
	.string()
	.regex(
		/^(0|[1-9]\d{0,14}|[1-8]\d{15}|9000000000000000)$/,
		'Use a nonnegative integer amount no greater than 9000000000000000',
	)
export const quantity = z
	.string()
	.regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/)
	.refine((value) => Number(value) > 0, 'Quantity must be positive')
const date = z.iso.date()
const invoiceStatus = z.enum(['draft', 'issued', 'void'])

const billingAddress = postalAddress

const taxDetails = z.strictObject({
	taxpayerName: shortText.optional(),
	jurisdiction: shortText.optional(),
	registrationType: shortText.optional(),
	classification: shortText.optional(),
	exemption: shortText.optional(),
})

export const contactDetails = z.strictObject({
	businessName: shortText.optional(),
	email: z.email().max(254).optional(),
	phone: z.string().trim().min(1).max(50).optional(),
	billingAddress: billingAddress.optional(),
	tax: taxDetails.optional(),
})

const contactView = contactDetails.extend({
	id,
	revision,
	name: shortText,
	maskedTaxId: z.string().nullable(),
})

export const saveContactSchema = contactDetails
	.extend({
		id: id.optional(),
		revision: revision.optional(),
		name: shortText,
		tax: taxDetails
			.extend({
				registrationNumber: z
					.string()
					.trim()
					.min(4)
					.max(100)
					.nullable()
					.optional(),
			})
			.nullable()
			.optional(),
		/**
		 * A key of the create, so a retry returns the first Contact. Only a
		 * create takes one.
		 */
		idempotencyKey: z.string().trim().min(1).max(240).optional(),
	})
	.refine(
		(input) => Boolean(input.id) === Boolean(input.revision),
		'An existing Contact needs its ID and revision',
	)
	.refine(
		(input) => !(input.id && input.idempotencyKey),
		'Only a save that creates a Contact takes an idempotencyKey',
	)

/** The cursor of the next page of a list. */
export const listCursor = z.string().min(1).max(4096).optional()

export const listContactsSchema = z.strictObject({
	query: shortText.optional(),
	limit: z.number().int().min(1).max(100).default(30),
	cursor: listCursor,
})

export const saveInvoiceSchema = z
	.strictObject({
		id: id.optional(),
		revision: revision.optional(),
		contactId: id,
		number: shortText,
		issueDate: date,
		dueDate: date.optional(),
		lines: z
			.array(
				z.strictObject({
					id: id.optional(),
					description: z.string().trim().min(1).max(500),
					quantity: quantity.default('1'),
					unitPrice: minorAmount,
					taxAmount: minorAmount.default('0'),
					revenueAccountId: accountId
						.describe('The account that the line credits: a Revenue account, or a Liability account such as deferred revenue when the work is not done at the issue.'),
					coding: coding.optional(),
				}),
			)
			.min(1)
			.max(100),
	})
	.refine(
		(input) => Boolean(input.id) === Boolean(input.revision),
		'An existing Invoice needs its ID and revision',
	)
	.refine(
		(input) => !input.dueDate || input.dueDate >= input.issueDate,
		'Invoice due date cannot precede the issue date',
	)

export const getInvoiceSchema = z.strictObject({ invoiceId: id })

export const listInvoicesSchema = z.strictObject({
	status: invoiceStatus.optional(),
	contactId: id.optional(),
	number: shortText.optional(),
	openOnly: z.boolean().optional(),
	limit: z.number().int().min(1).max(100).default(30),
	cursor: listCursor,
})

export const voidInvoiceSchema = getInvoiceSchema.extend({ postingDate: date })

export const issueInvoiceSchema = getInvoiceSchema.extend({
	receivableCoding: coding.optional(),
	taxCoding: coding.optional(),
})

interface ContactRow {
	id: string
	revision: number
	name: string
	details: string
	tax_last_four: string | null
}

interface PrivateContactRow extends ContactRow {
	encrypted_tax_id: string | null
}

const invoiceRow = z.object({
	id,
	revision,
	contact_id: id,
	number: shortText,
	issue_date: date,
	due_date: date.nullable(),
	currency: z.string(),
	currency_scale: z.number().int().min(0).max(4),
	status: invoiceStatus,
	journal_entry_id: id.nullable(),
	void_journal_entry_id: id.nullable(),
	receivable_account_id: accountId.nullable(),
	contact_revision: revision,
	contact_name: shortText,
	contact_details: z.string(),
	contact_tax_last_four: z.string().nullable(),
	billing_contact: z.string().nullable(),
	seller: z.string().nullable(),
	balance_due: z.string(),
})

/**
 * The open amount of an Invoice: the sum of the lines of its receivable
 * account that name the Invoice as their source. Use it in a query that has
 * the invoices table as `i`.
 */
export const balanceDueSelect = `
	(SELECT CAST(COALESCE(SUM(line.amount), 0) AS TEXT)
		FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
		WHERE line.source_type = 'invoice' AND line.source_id = i.id
			AND line.account_id = i.receivable_account_id AND entry.posted = 1)
`

const invoiceLineRow = z.object({
	id,
	description: z.string(),
	quantity,
	unit_price: minorAmount,
	net_amount: minorAmount,
	tax_amount: minorAmount,
	revenue_account_id: accountId,
	coding: z.string(),
})

const relatedEntryRow = z.object({ id })

type SaveContactInput = z.infer<typeof saveContactSchema>
type SaveInvoiceInput = z.infer<typeof saveInvoiceSchema>

function readContact(row: ContactRow) {
	return {
		...contactDetails.parse(JSON.parse(row.details)),
		id: row.id,
		revision: row.revision,
		name: row.name,
		maskedTaxId: row.tax_last_four ? `••••${row.tax_last_four}` : null,
	}
}

export async function findPrivateContact(db: D1Database, contactId: string) {
	const row = await db
		.prepare('SELECT * FROM contacts WHERE id = ?')
		.bind(contactId)
		.first<PrivateContactRow>()
	if (!row) throw new LedgerError('Contact does not exist', 404)
	return row
}

/** The secrets of the Worker that can encrypt a tax registration number. */
export interface TaxKeys {
	/** LEDGER_TAX_KEY: 32 bytes in base64. */
	taxKey?: string
	/** LEDGER_AGENT_TOKEN: the owner token of the deployment. */
	ownerToken?: string
}

/**
 * The AES-GCM key of a ciphertext version. `v1` uses LEDGER_TAX_KEY. `v1o`
 * uses a key that HKDF derives from the owner token, so a deployment needs no
 * extra secret. A set but malformed LEDGER_TAX_KEY is refused, never replaced
 * by the derived key.
 */
async function taxKey(version: 'v1' | 'v1o', { taxKey, ownerToken }: TaxKeys, usage: 'encrypt' | 'decrypt') {
	const encoder = new TextEncoder()
	if (version === 'v1') {
		let bytes: Uint8Array
		try {
			bytes = Uint8Array.from(atob(taxKey ?? ''), (character) =>
				character.charCodeAt(0),
			)
		} catch {
			bytes = new Uint8Array()
		}
		if (bytes.length !== 32) {
			throw new LedgerError(
				'LEDGER_TAX_KEY must be 32 bytes in base64. Fix or remove it before saving an identification number',
				503,
			)
		}
		return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [usage])
	}
	if (!ownerToken) {
		throw new LedgerError(
			'Configure the owner token before saving an identification number',
			503,
		)
	}
	const base = await crypto.subtle.importKey(
		'raw',
		encoder.encode(ownerToken),
		'HKDF',
		false,
		['deriveKey'],
	)
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: encoder.encode('build-plus-books'),
			info: encoder.encode('tax-identifier-v1'),
		},
		base,
		{ name: 'AES-GCM', length: 256 },
		false,
		[usage],
	)
}

/** The key and the version of a new ciphertext: `v1` with LEDGER_TAX_KEY, else `v1o`. */
async function taxEncryptionKey(keys: TaxKeys) {
	const version = keys.taxKey ? 'v1' : 'v1o'
	return { key: await taxKey(version, keys, 'encrypt'), version }
}

/**
 * The tax registration number of a Contact in clear text, or null when the
 * secret of its version is missing or changed since it was saved. Only the
 * year-end package of an owner or an accountant reads it.
 */
export async function decryptTaxIdentifier(keys: TaxKeys, contactId: string, ciphertext: string) {
	const [version, iv, data] = ciphertext.split('.')
	if ((version !== 'v1' && version !== 'v1o') || !iv || !data) return null
	if (version === 'v1' ? !keys.taxKey : !keys.ownerToken) return null
	try {
		const bytes = (text: string) => Uint8Array.from(atob(text), (character) => character.charCodeAt(0))
		const clear = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: bytes(iv), additionalData: new TextEncoder().encode(contactId) },
			await taxKey(version, keys, 'decrypt'),
			bytes(data),
		)
		return new TextDecoder().decode(clear)
	} catch {
		return null
	}
}

async function encryptTaxIdentifier(
	keys: TaxKeys,
	contactId: string,
	value: string,
) {
	const { key, version } = await taxEncryptionKey(keys)
	const encoder = new TextEncoder()
	const iv = crypto.getRandomValues(new Uint8Array(12))
	const encrypted = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: encoder.encode(contactId) },
		key,
		encoder.encode(value),
	)
	const base64 = (data: Uint8Array) => btoa(String.fromCharCode(...data))
	return `${version}.${base64(iv)}.${base64(new Uint8Array(encrypted))}`
}

/**
 * How the tax registration numbers of the Contacts are encrypted. A number
 * with the key of the owner token cannot be read after that token changes.
 */
export async function taxIdStatus(db: D1Database, keys: TaxKeys) {
	const row = await db.prepare(`
		SELECT COUNT(encrypted_tax_id) AS stored,
			COALESCE(SUM(encrypted_tax_id LIKE 'v1o.%'), 0) AS withOwnerToken
		FROM contacts
	`).first<{ stored: number; withOwnerToken: number }>()
	const stored = row?.stored ?? 0
	const withOwnerToken = row?.withOwnerToken ?? 0
	return {
		key: keys.taxKey ? 'tax_key' as const : 'owner_token' as const,
		stored,
		withOwnerToken,
		...withOwnerToken > 0 && {
			warning: `${withOwnerToken} tax registration number(s) are encrypted with a key from the owner token. They cannot be read after the owner token changes. Before a change of the owner token, set the LEDGER_TAX_KEY secret, deploy, and call reencrypt_tax_ids.`,
		},
	}
}

export const reencryptTaxIdsSchema = z.strictObject({})

/**
 * Encrypts each stored tax registration number again with LEDGER_TAX_KEY, so
 * the numbers no longer depend on the owner token. It reads a number with
 * the secret of its version, so it runs while the owner token is still the
 * one that encrypted the numbers. A number that no secret opens stays as it
 * is and counts as unreadable. Each Contact that changes gets a new revision
 * and a change record. An issued Invoice keeps the copy of its issue.
 */
export async function reencryptTaxIds(db: D1Database, keys: TaxKeys) {
	if (!keys.taxKey) {
		throw new LedgerError('Set the LEDGER_TAX_KEY secret of the Worker first: 32 bytes in base64, such as the output of openssl rand -base64 32. Keep a backup of it', 409)
	}
	const { results } = await db.prepare(`
		SELECT id, revision, encrypted_tax_id AS encrypted FROM contacts WHERE encrypted_tax_id IS NOT NULL ORDER BY id
	`).all<{ id: string; revision: number; encrypted: string }>()
	const result = { reencrypted: 0, alreadyCurrent: 0, unreadable: 0, changedDuringCall: 0 }
	for (const contact of results) {
		if (contact.encrypted.startsWith('v1.')) {
			// A number that the tax key does not open was saved with another tax key.
			if (await decryptTaxIdentifier(keys, contact.id, contact.encrypted) === null) result.unreadable++
			else result.alreadyCurrent++
			continue
		}
		const clear = await decryptTaxIdentifier(keys, contact.id, contact.encrypted)
		if (clear === null) {
			result.unreadable++
			continue
		}
		const encrypted = await encryptTaxIdentifier(keys, contact.id, clear)
		try {
			const [update] = await db.batch([
				db.prepare('UPDATE contacts SET encrypted_tax_id = ?, revision = ? WHERE id = ? AND revision = ? AND encrypted_tax_id = ?')
					.bind(encrypted, contact.revision + 1, contact.id, contact.revision, contact.encrypted),
				// The record goes in only with the update: a Contact saved during the call keeps its new revision.
				db.prepare(`
					INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after)
					SELECT ?, ?, 'contact', ?, 'update', ?, ? WHERE changes() = 1
				`).bind(
					new Date().toISOString(), currentActor().id, contact.id,
					JSON.stringify({ revision: contact.revision, taxId: 'encrypted' }),
					JSON.stringify({ revision: contact.revision + 1, taxId: 'encrypted', taxIdKey: 'tax_key' }),
				),
			])
			if (update.meta.changes) result.reencrypted++
			else result.changedDuringCall++
		} catch (error) {
			documentWriteError(error)
		}
	}
	return { ...result, status: await taxIdStatus(db, keys) }
}

export function staleDocument(): never {
	throw new LedgerError(
		'The document, Contact, or Books settings changed. Read the latest record and try again',
		409,
	)
}

export function documentWriteError(error: unknown): never {
	const detail =
		error instanceof Error
			? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`
			: ''
	if (detail.includes('change_actor_invalid')) {
		throw new LedgerError('Your access cannot make this change', 403)
	}
	if (
		/contact_revision_conflict|invoice_revision_conflict|invoice_contact_changed|invoice_settings_changed|bill_revision_conflict|bill_settings_changed/.test(
			detail,
		)
	) {
		staleDocument()
	}
	if (/bill_is_approved|bill_is_void/.test(detail)) {
		throw new LedgerError(
			'Approved and void Bills are fixed. Use void_bill to reverse an approved Bill',
			409,
		)
	}
	if (detail.includes('bills.contact_id, bills.number')) {
		throw new LedgerError('Another Bill of this Contact already uses this number', 409)
	}
	if (detail.includes('bill_lines.id')) {
		throw new LedgerError('A Bill Line ID belongs to another Bill', 409)
	}
	if (/invoice_is_issued|invoice_is_void/.test(detail)) {
		throw new LedgerError(
			'Issued and void Invoices are fixed. Use void_invoice to reverse an issued Invoice',
			409,
		)
	}
	if (detail.includes('invoices.number')) {
		throw new LedgerError('Another Invoice already uses this number', 409)
	}
	if (detail.includes('invoice_lines.id')) {
		throw new LedgerError('An Invoice Line ID belongs to another Invoice', 409)
	}
	throw error
}

/**
 * The fields of a Contact in its change records. The tax ID shows only
 * whether one is stored: the log never holds the number or its ciphertext.
 */
function contactValues(name: string, details: z.infer<typeof contactDetails>, encryptedTaxId: string | null) {
	return { name, ...details, taxId: encryptedTaxId ? 'encrypted' : null }
}

/** The versions of the hash of a create, by the secret that keys it. `sha` has no secret. */
const createHashVersions = ['v1', 'v1o', 'sha'] as const
type CreateHashVersion = (typeof createHashVersions)[number]

/**
 * A hash of the input of a create with an idempotency key. The input can hold
 * a tax registration number, so the hash is an HMAC with the secret that
 * encrypts the number: LEDGER_TAX_KEY, else the owner token. It is null when
 * the secret of `version` is not set.
 */
async function contactCreateHash(
	keys: TaxKeys,
	input: SaveContactInput,
	version: CreateHashVersion = keys.taxKey ? 'v1' : keys.ownerToken ? 'v1o' : 'sha',
) {
	const { idempotencyKey: _key, ...fields } = input
	const encoder = new TextEncoder()
	const data = encoder.encode(JSON.stringify(orderedJson(fields)))
	const secret = version === 'v1' ? keys.taxKey : version === 'v1o' ? keys.ownerToken : ''
	if (secret === undefined) return null
	const digest = version === 'sha'
		? await crypto.subtle.digest('SHA-256', data)
		: await crypto.subtle.sign('HMAC', await crypto.subtle.importKey(
			'raw', encoder.encode('contact-create\n' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
		), data)
	return version + '.' + Array.from(new Uint8Array(digest), (part) => part.toString(16).padStart(2, '0')).join('')
}

/**
 * The Contact that an earlier create with the idempotency key of `input`
 * made, as it is now, or null when no create has the key. A key of a create
 * with other details is refused.
 */
async function retriedContact(db: D1Database, keys: TaxKeys, input: SaveContactInput) {
	if (!input.idempotencyKey) return null
	const row = await db
		.prepare('SELECT * FROM contacts WHERE create_key = ?')
		.bind(input.idempotencyKey)
		.first<PrivateContactRow & { create_hash: string }>()
	if (!row) return null
	const version = createHashVersions.find((name) => row.create_hash.startsWith(name + '.'))
	const hash = version ? await contactCreateHash(keys, input, version) : null
	if (hash === null) {
		throw new LedgerError(
			'The secret that checked this idempotency key changed. Find the Contact with list_contacts before you create it again',
			409,
		)
	}
	if (hash !== row.create_hash) {
		throw new LedgerError(
			'This idempotency key belongs to a different Contact, or LEDGER_TAX_KEY or the owner token changed since the first call. Find the Contact with list_contacts before you create it again',
			409,
		)
	}
	return readContact(row)
}

export async function saveContact(
	db: D1Database,
	input: SaveContactInput,
	taxKeys: TaxKeys,
) {
	// A retry of a create returns the Contact of the first call and writes nothing.
	const retry = await retriedContact(db, taxKeys, input)
	if (retry) return retry
	const contactId = input.id ?? crypto.randomUUID()
	const previous = input.id ? await findPrivateContact(db, input.id) : null
	const createHash = input.idempotencyKey ? await contactCreateHash(taxKeys, input) : null
	// A save names the revision it read, so the change record compares with that revision.
	if (previous && previous.revision !== input.revision) staleDocument()
	const existingTax = previous
		? contactDetails.parse(JSON.parse(previous.details)).tax
		: undefined
	const { registrationNumber, ...newTax } = input.tax ?? {}
	const details = {
		businessName: input.businessName,
		email: input.email,
		phone: input.phone,
		billingAddress: input.billingAddress,
		tax:
			input.tax === undefined
				? existingTax
				: input.tax === null
					? undefined
					: newTax,
	}
	let encryptedTaxId = previous?.encrypted_tax_id ?? null
	let lastFour = previous?.tax_last_four ?? null
	if (registrationNumber) {
		encryptedTaxId = await encryptTaxIdentifier(
			taxKeys,
			contactId,
			registrationNumber,
		)
		lastFour = registrationNumber.slice(-4)
	}
	if (input.tax === null || registrationNumber === null) {
		encryptedTaxId = null
		lastFour = null
	}
	const nextRevision = (input.revision ?? 0) + 1
	const after = { ...contactValues(input.name, details, encryptedTaxId), revision: nextRevision }
	let change
	if (previous) {
		const changed = diff(
			{
				...contactValues(previous.name, contactDetails.parse(JSON.parse(previous.details)), previous.encrypted_tax_id),
				revision: previous.revision,
			},
			after,
		)
		// Each new number has a new ciphertext, so a saved number is a change even when both sides are set.
		if (previous.encrypted_tax_id !== encryptedTaxId) {
			changed.before.taxId = previous.encrypted_tax_id ? 'encrypted' : null
			changed.after.taxId = after.taxId
		}
		change = { action: 'update' as const, ...changed }
	} else {
		change = { action: 'create' as const, before: null, after }
	}
	try {
		const data = JSON.stringify(details)
		const write = previous
			? db
					.prepare(`
        UPDATE contacts SET name = ?, details = ?, encrypted_tax_id = ?, tax_last_four = ?,
            revision = ? WHERE id = ?
      `)
					.bind(input.name, data, encryptedTaxId, lastFour, nextRevision, contactId)
			: db
					.prepare(`
        INSERT INTO contacts (id, name, details, encrypted_tax_id, tax_last_four, create_key, create_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
					.bind(contactId, input.name, data, encryptedTaxId, lastFour, input.idempotencyKey ?? null, createHash)
		await db.batch([
			write,
			changeStatement(db, { entityType: 'contact', entityId: contactId, ...change }),
		])
	} catch (error) {
		// Two creates with one key at once: the unique index takes the first, and the second returns it.
		const concurrent = await retriedContact(db, taxKeys, input)
		if (concurrent) return concurrent
		documentWriteError(error)
	}
	return {
		...details,
		id: contactId,
		name: input.name,
		revision: nextRevision,
		maskedTaxId: lastFour ? `••••${lastFour}` : null,
	}
}

export const getContactSchema = z.strictObject({ contactId: id })

/** A Contact with its tax ID masked. */
export async function getContact(db: D1Database, contactId: string) {
	return readContact(await findPrivateContact(db, contactId))
}

export async function listContacts(
	db: D1Database,
	input: z.infer<typeof listContactsSchema>,
) {
	const filters = { query: input.query ?? null }
	const after = readListCursor(input.cursor, filters, z.object({ name: z.string(), id: z.string() }))
	const { results } = await db
		.prepare(`
    SELECT id, revision, name, details, tax_last_four FROM contacts
    WHERE (?1 = '' OR instr(lower(name), lower(?1)) > 0)
        AND (?2 IS NULL OR (name COLLATE NOCASE, id) > (?2, ?3))
    ORDER BY name COLLATE NOCASE, id LIMIT ?4
  `)
		.bind(input.query ?? '', after?.name ?? null, after?.id ?? null, input.limit + 1)
		.all<ContactRow>()
	const page = results.slice(0, input.limit)
	const last = page.at(-1)
	return {
		contacts: page.map(readContact),
		nextCursor: results.length > input.limit && last ? writeListCursor(filters, { name: last.name, id: last.id }) : null,
	}
}

export function extendAmount(unitPrice: string, units: string) {
	const [whole, fraction = ''] = units.split('.')
	const divisor = 10n ** BigInt(fraction.length)
	const exact = BigInt(unitPrice) * BigInt(`${whole}${fraction}`)
	return (exact + divisor / 2n) / divisor
}

const invoiceLineAccountError =
	'Each Invoice Line needs a Revenue account, or a Liability account for revenue that is not earned yet, such as deferred revenue. The payable, tax payable, and customer credit accounts of the Books are not line accounts'

/**
 * The accounts that an Invoice Line can credit: a Revenue account, or a
 * Liability account that holds a contract liability until the revenue is
 * earned. The control accounts of the Books are out, since other tools keep
 * their balances. See docs/decisions/contract-liabilities.md.
 */
function invoiceLineAccounts(
	books: { payableAccountId: string | null; taxPayableAccountId: string | null; customerCreditAccountId: string | null },
	accounts: { id: string; classification: string }[],
) {
	const control = new Set([books.payableAccountId, books.taxPayableAccountId, books.customerCreditAccountId])
	return new Set(accounts
		.filter(({ id, classification }) => classification === 'revenue' || (classification === 'liability' && !control.has(id)))
		.map(({ id }) => id))
}

export async function saveInvoice(db: D1Database, input: SaveInvoiceInput) {
	const invoiceId = input.id ?? crypto.randomUUID()
	const { books, accounts } = await getBooksConfig(db)
	if (!books)
		throw new LedgerError('Set up the Books before saving an Invoice', 409)
	await findPrivateContact(db, input.contactId)
	const previous = input.id ? await getInvoice(db, input.id) : null
	if (previous && previous.status !== 'draft')
		throw new LedgerError(
			'Issued and void Invoices are fixed. Use void_invoice to reverse an issued Invoice',
			409,
		)
	// A save names the revision it read, so the change record compares with that revision.
	if (previous && previous.revision !== input.revision) staleDocument()

	const revenueAccounts = invoiceLineAccounts(books, accounts)
	const lineIds = new Set<string>()
	let total = 0n
	const savedLines: DraftInvoice['lines'] = []
	const lines = input.lines.map((line, index) => {
		const lineId = line.id ?? crypto.randomUUID()
		if (lineIds.has(lineId))
			throw new LedgerError('An Invoice Line ID cannot appear twice')
		lineIds.add(lineId)
		if (!revenueAccounts.has(line.revenueAccountId)) throw new LedgerError(invoiceLineAccountError)
		const amount = extendAmount(line.unitPrice, line.quantity)
		total += amount + BigInt(line.taxAmount)
		savedLines.push({
			id: lineId,
			description: line.description,
			quantity: line.quantity,
			unitPrice: line.unitPrice,
			netAmount: amount.toString(),
			taxAmount: line.taxAmount,
			revenueAccountId: line.revenueAccountId,
			coding: line.coding ?? {},
		})
		return db
			.prepare(`
      INSERT INTO invoice_lines (id, invoice_id, position, description, quantity,
          unit_price, net_amount, tax_amount, revenue_account_id, coding)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
			.bind(
				lineId,
				invoiceId,
				index + 1,
				line.description,
				line.quantity,
				line.unitPrice,
				amount.toString(),
				line.taxAmount,
				line.revenueAccountId,
				JSON.stringify(line.coding ?? {}),
			)
	})
	if (total > maximumAmount)
		throw new LedgerError('Invoice total exceeds the maximum')

	const header = [
		input.contactId,
		input.number,
		input.issueDate,
		input.dueDate ?? null,
		books.currency,
		books.currencyScale,
	]
	const statements = previous
		? [
				db
					.prepare(`
          UPDATE invoices SET contact_id = ?, number = ?, issue_date = ?, due_date = ?,
              currency = ?, currency_scale = ?, revision = ? WHERE id = ?
        `)
					.bind(...header, (input.revision ?? 0) + 1, invoiceId),
				db
					.prepare('DELETE FROM invoice_lines WHERE invoice_id = ?')
					.bind(invoiceId),
			]
		: [
				db
					.prepare(`
        INSERT INTO invoices (contact_id, number, issue_date, due_date, currency, currency_scale, id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
					.bind(...header, invoiceId),
			]
	const after = draftInvoiceValues({
		contactId: input.contactId,
		number: input.number,
		issueDate: input.issueDate,
		dueDate: input.dueDate ?? null,
		currency: books.currency,
		currencyScale: books.currencyScale,
		revision: (input.revision ?? 0) + 1,
		lines: savedLines,
	})
	const change = previous
		? { action: 'update' as const, ...diff(draftInvoiceValues(previous), after) }
		: { action: 'create' as const, before: null, after }
	try {
		await db.batch([
			...statements,
			...lines,
			changeStatement(db, { entityType: 'invoice', entityId: invoiceId, ...change }),
		])
	} catch (error) {
		documentWriteError(error)
	}
	return getInvoice(db, invoiceId)
}

type DraftInvoice = Pick<
	Awaited<ReturnType<typeof getInvoice>>,
	'contactId' | 'number' | 'issueDate' | 'dueDate' | 'currency' | 'currencyScale' | 'revision' | 'lines'
>

/** The fields of a draft Invoice in its change records. */
function draftInvoiceValues(invoice: DraftInvoice) {
	const { contactId, number, issueDate, dueDate, currency, currencyScale, revision } = invoice
	const lines = invoice.lines.map(
		({ id, description, quantity, unitPrice, netAmount, taxAmount, revenueAccountId, coding }) =>
			({ id, description, quantity, unitPrice, netAmount, taxAmount, revenueAccountId, coding }),
	)
	return { contactId, number, issueDate, dueDate, currency, currencyScale, revision, lines }
}

export async function getInvoice(db: D1Database, invoiceId: string) {
	const [headers, lineRows, relatedRows, applicationRows] = await db.batch([
		db
			.prepare(`
      SELECT i.id, i.revision, i.contact_id, i.number, i.issue_date, i.due_date, i.currency, i.currency_scale,
          i.status, i.journal_entry_id, i.void_journal_entry_id, i.receivable_account_id, i.billing_contact, i.seller,
          c.revision AS contact_revision, c.name AS contact_name,
          c.details AS contact_details, c.tax_last_four AS contact_tax_last_four,
          ${balanceDueSelect} AS balance_due
      FROM invoices i JOIN contacts c ON c.id = i.contact_id WHERE i.id = ?
    `)
			.bind(invoiceId),
		db
			.prepare(`
      SELECT id, description, quantity, CAST(unit_price AS TEXT) AS unit_price,
          CAST(net_amount AS TEXT) AS net_amount, CAST(tax_amount AS TEXT) AS tax_amount,
          revenue_account_id, coding
      FROM invoice_lines WHERE invoice_id = ? ORDER BY position
    `)
			.bind(invoiceId),
		db
			.prepare(`
      SELECT id FROM journal_entries WHERE posted = 1 AND (
        (source_type = 'invoice' AND source_id = ?)
        OR id IN (SELECT entry_id FROM journal_lines WHERE source_type = 'invoice' AND source_id = ?)
      ) ORDER BY posting_date, id
    `)
			.bind(invoiceId, invoiceId),
		db
			.prepare(`
      SELECT entry.id AS entryId, entry.sequence, entry.posting_date AS postingDate,
          entry.source_type AS type, CAST(-SUM(line.amount) AS TEXT) AS amount
      FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id
      JOIN invoices i ON i.id = line.source_id
      WHERE line.source_type = 'invoice' AND line.source_id = ? AND entry.posted = 1
          AND line.account_id = i.receivable_account_id AND entry.id IS NOT i.journal_entry_id
      GROUP BY entry.id ORDER BY entry.sequence
    `)
			.bind(invoiceId),
	])
	if (!headers?.results.length)
		throw new LedgerError('Invoice does not exist', 404)
	const row = invoiceRow.parse(headers.results[0])
	const lines = (lineRows?.results ?? []).map((raw) => {
		const line = invoiceLineRow.parse(raw)
		return {
			id: line.id,
			description: line.description,
			quantity: line.quantity,
			unitPrice: line.unit_price,
			netAmount: line.net_amount,
			taxAmount: line.tax_amount,
			revenueAccountId: line.revenue_account_id,
			coding: coding.parse(JSON.parse(line.coding)),
		}
	})
	const subtotal = lines.reduce((sum, line) => sum + BigInt(line.netAmount), 0n)
	const taxTotal = lines.reduce((sum, line) => sum + BigInt(line.taxAmount), 0n)
	const contact = row.billing_contact
		? contactView.parse(JSON.parse(row.billing_contact))
		: readContact({
				id: row.contact_id,
				revision: row.contact_revision,
				name: row.contact_name,
				details: row.contact_details,
				tax_last_four: row.contact_tax_last_four,
			})
	return {
		id: row.id,
		revision: row.revision,
		status: row.status,
		number: row.number,
		contactId: row.contact_id,
		contact,
		issueDate: row.issue_date,
		dueDate: row.due_date,
		currency: row.currency,
		currencyScale: row.currency_scale,
		journalEntryId: row.journal_entry_id,
		voidJournalEntryId: row.void_journal_entry_id,
		journalEntryIds: (relatedRows?.results ?? []).map(
			(row) => relatedEntryRow.parse(row).id,
		),
		receivableAccountId: row.receivable_account_id,
		lines,
		subtotal: subtotal.toString(),
		taxTotal: taxTotal.toString(),
		total: (subtotal + taxTotal).toString(),
		balanceDue: row.status === 'draft' ? null : row.balance_due,
		settlement: settlementOf(row.status, row.balance_due, subtotal + taxTotal),
		seller: row.seller ? sellerSchema.parse(JSON.parse(row.seller)) : null,
		// Each later entry that changes the balance due. A positive amount lowers it.
		applications: (applicationRows?.results ?? []).map((raw) => applicationRow.parse(raw)),
	}
}

const sellerSchema = z.looseObject({ name: z.string() })
const applicationRow = z.object({
	entryId: id,
	sequence: z.number().int(),
	postingDate: date,
	type: z.string().nullable(),
	amount: z.string(),
})

/** How much of an issued document is settled by payments, credits, and write-offs. */
export function settlementOf(status: string, balanceDue: string, total: bigint) {
	if (status === 'draft' || status === 'void') return null
	const balance = BigInt(balanceDue)
	return balance === 0n ? 'settled' : balance === total ? 'open' : 'partial'
}

const invoiceSummaryRow = z.object({
	id,
	number: shortText,
	status: invoiceStatus,
	contactId: id,
	contactName: shortText,
	issueDate: date,
	dueDate: date.nullable(),
	total: z.string(),
	balanceDue: z.string().nullable(),
})

/** Invoices by status, Contact, or part of the number, latest issue date first. */
export async function listInvoices(
	db: D1Database,
	input: z.infer<typeof listInvoicesSchema>,
) {
	const filters = {
		status: input.status ?? null,
		contactId: input.contactId ?? null,
		number: input.number ?? null,
		openOnly: input.openOnly ?? false,
	}
	const after = readListCursor(input.cursor, filters, z.object({ issueDate: z.string(), number: z.string(), id: z.string() }))
	const { results } = await db
		.prepare(`
    SELECT * FROM (
      SELECT i.id, i.number, i.status, i.contact_id AS contactId,
          COALESCE(json_extract(i.billing_contact, '$.name'), c.name) AS contactName,
          i.issue_date AS issueDate, i.due_date AS dueDate,
          (SELECT CAST(COALESCE(SUM(net_amount + tax_amount), 0) AS TEXT)
              FROM invoice_lines WHERE invoice_id = i.id) AS total,
          CASE WHEN i.status != 'draft' THEN ${balanceDueSelect} END AS balanceDue
      FROM invoices i JOIN contacts c ON c.id = i.contact_id
      WHERE (?1 IS NULL OR i.status = ?1) AND (?2 IS NULL OR i.contact_id = ?2)
          AND (?3 = '' OR instr(lower(i.number), lower(?3)) > 0)
    ) WHERE (?4 = 0 OR (status = 'issued' AND balanceDue != '0'))
        AND (?6 IS NULL OR issueDate < ?6 OR (issueDate = ?6 AND (number, id) > (?7, ?8)))
    ORDER BY issueDate DESC, number, id LIMIT ?5
  `)
		.bind(
			filters.status,
			filters.contactId,
			filters.number ?? '',
			Number(filters.openOnly),
			input.limit + 1,
			after?.issueDate ?? null,
			after?.number ?? null,
			after?.id ?? null,
		)
		.all()
	const page = results.slice(0, input.limit).map((raw) => invoiceSummaryRow.parse(raw))
	const last = page.at(-1)
	return {
		invoices: page.map((row) => ({ ...row, settlement: settlementOf(row.status, row.balanceDue ?? '0', BigInt(row.total)) })),
		nextCursor: results.length > input.limit && last
			? writeListCursor(filters, { issueDate: last.issueDate, number: last.number, id: last.id })
			: null,
	}
}

export async function getInvoiceReceivable(db: D1Database, invoiceId: string) {
	const invoice = await db
		.prepare(`
    SELECT i.contact_id, i.status, i.receivable_account_id, ${balanceDueSelect} AS balance_due
    FROM invoices i WHERE i.id = ?
  `)
		.bind(invoiceId)
		.first<
			Pick<
				z.infer<typeof invoiceRow>,
				'contact_id' | 'status' | 'receivable_account_id' | 'balance_due'
			>
		>()
	if (!invoice) throw new LedgerError('Invoice does not exist', 404)
	if (invoice.status !== 'issued' || !invoice.receivable_account_id) {
		throw new LedgerError('Only an issued Invoice takes a bank receipt', 409)
	}
	return {
		accountId: invoice.receivable_account_id,
		contactId: invoice.contact_id,
		balanceDue: BigInt(invoice.balance_due),
	}
}

export async function issueInvoice(
	db: D1Database,
	input: z.infer<typeof issueInvoiceSchema>,
) {
	const invoice = await getInvoice(db, input.invoiceId)
	if (invoice.status !== 'draft') return invoice
	if (invoice.total === '0')
		throw new LedgerError('An issued Invoice needs a positive total')
	const [{ accounts }, books, contact] = await Promise.all([
		getBooksConfig(db),
		currentBooks(db),
		findPrivateContact(db, invoice.contactId),
	])
	if (!books?.receivableAccountId) {
		throw new LedgerError(
			'Choose an Accounts Receivable account in the Books settings',
			409,
		)
	}
	if (
		books.currency !== invoice.currency ||
		books.currencyScale !== invoice.currencyScale
	) {
		throw new LedgerError(
			'Save the draft again with the current Books currency',
			409,
		)
	}
	const lineAccounts = invoiceLineAccounts(books, accounts)
	if (invoice.lines.some((line) => !lineAccounts.has(line.revenueAccountId))) {
		throw new LedgerError(invoiceLineAccountError)
	}

	const receivableAccountId = books.receivableAccountId
	const source = { type: 'invoice', id: invoice.id }
	const lines = [
		{
			accountId: receivableAccountId,
			amount: invoice.total,
			source,
			coding: input.receivableCoding,
		},
		...invoice.lines
			.filter((line) => line.netAmount !== '0')
			.map((line) => ({
				accountId: line.revenueAccountId,
				amount: `-${line.netAmount}`,
				source: { type: 'invoice_line', id: line.id },
				coding: line.coding,
			})),
	]
	if (invoice.taxTotal !== '0') {
		if (!books.taxPayableAccountId) {
			throw new LedgerError(
				'Choose a Tax Payable account before issuing a taxable Invoice',
				409,
			)
		}
		lines.push({
			accountId: books.taxPayableAccountId,
			amount: `-${invoice.taxTotal}`,
			source,
			coding: input.taxCoding,
		})
	}

	try {
		await postJournalEntry(
			db,
			postJournalEntrySchema.parse({
				postingDate: invoice.issueDate,
				memo: `Invoice ${invoice.number}`,
				idempotencyKey: `invoice:${invoice.id}`,
				source,
				contactId: invoice.contactId,
				lines,
			}),
			{
				after: (journalEntryId) => [
					db
						.prepare(`
          UPDATE invoices
          SET status = 'issued', revision = ?, journal_entry_id = ?, receivable_account_id = ?,
              billing_contact = ?, billing_contact_revision = ?, encrypted_billing_tax_id = ?, seller = ?
          WHERE id = ?
        `)
						.bind(
							invoice.revision + 1,
							journalEntryId,
							receivableAccountId,
							JSON.stringify(readContact(contact)),
							contact.revision,
							contact.encrypted_tax_id,
							JSON.stringify({ name: books.name, ...books.business }),
							invoice.id,
						),
					changeStatement(db, {
						entityType: 'invoice',
						entityId: invoice.id,
						action: 'update',
						before: { status: 'draft', revision: invoice.revision },
						after: { status: 'issued', revision: invoice.revision + 1, journalEntryId, receivableAccountId },
					}),
				],
			},
		)
	} catch (error) {
		documentWriteError(error)
	}
	return getInvoice(db, invoice.id)
}

/**
 * Voids an issued Invoice: it posts the reversal of the issue entry on
 * `postingDate` and sets the status to void in one batch. An Invoice with a
 * receipt cannot void, because the receipt would leave a credit on a void
 * document. Reverse each receipt first. A second call returns the void
 * Invoice.
 */
export async function voidInvoice(
	db: D1Database,
	input: z.infer<typeof voidInvoiceSchema>,
) {
	const invoice = await getInvoice(db, input.invoiceId)
	if (invoice.status === 'void') return invoice
	if (invoice.status === 'draft' || !invoice.journalEntryId) {
		throw new LedgerError('A draft Invoice has no posting to void', 409)
	}
	if (invoice.balanceDue !== invoice.total) {
		throw new LedgerError(
			'This Invoice has receipts or other postings. Reverse them before the void',
			409,
		)
	}
	try {
		await reverseJournalEntry(
			db,
			{
				entryId: invoice.journalEntryId,
				postingDate: input.postingDate,
				idempotencyKey: `invoice-void:${invoice.id}`,
			},
			{
				document: true,
				memo: `Void Invoice ${invoice.number}`,
				after: (voidEntryId) => [
					db
						.prepare(`
          UPDATE invoices SET status = 'void', revision = ?, void_journal_entry_id = ? WHERE id = ?
        `)
						.bind(invoice.revision + 1, voidEntryId, invoice.id),
					changeStatement(db, {
						entityType: 'invoice',
						entityId: invoice.id,
						action: 'update',
						before: { status: 'issued', revision: invoice.revision },
						after: { status: 'void', revision: invoice.revision + 1, voidJournalEntryId: voidEntryId },
					}),
				],
			},
		)
	} catch (error) {
		documentWriteError(error)
	}
	return getInvoice(db, invoice.id)
}
