import { z } from 'zod'
import { currentActor } from './actor'
import { changeStatement, diff } from './changes'
import { postalAddress, readListCursor, writeListCursor } from './core'
import {
	decryptAesGcm, deriveHkdfAesKey, docId as id, encryptAesGcm, fromBase64, hmac,
	LedgerError, listCursor, orderedJson, positiveInt as revision, sha256, shortText,
} from './shared'
import { documentWriteError, staleDocument } from './documents'

/**
 * Contacts (customers and suppliers) and encrypted tax registration numbers.
 * Tax IDs use AES-GCM with LEDGER_TAX_KEY (`v1`) or an HKDF key derived from
 * the owner token (`v1o`), bound to the contact ID via AAD.
 */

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
	billingAddress: postalAddress.optional(),
	tax: taxDetails.optional(),
})

export const saveContactSchema = contactDetails
	.extend({
		id: id.optional(),
		revision: revision.optional(),
		name: shortText,
		tax: taxDetails.extend({
			registrationNumber: z.string().trim().min(4).max(100).nullable().optional(),
		}).nullable().optional(),
		/** A key of the create, so a retry returns the first Contact. Only a create takes one. */
		idempotencyKey: z.string().trim().min(1).max(240).optional(),
	})
	.refine((input) => Boolean(input.id) === Boolean(input.revision), 'An existing Contact needs its ID and revision')
	.refine((input) => !(input.id && input.idempotencyKey), 'Only a save that creates a Contact takes an idempotencyKey')

export const getContactSchema = z.strictObject({ contactId: id })
export const listContactsSchema = z.strictObject({
	query: shortText.optional(),
	limit: z.number().int().min(1).max(100).default(30),
	cursor: listCursor,
})
export const reencryptTaxIdsSchema = z.strictObject({})

export interface ContactRow {
	id: string
	revision: number
	name: string
	details: string
	tax_last_four: string | null
}

interface PrivateContactRow extends ContactRow {
	encrypted_tax_id: string | null
}

/** The secrets of the Worker that can encrypt a tax registration number. */
export interface TaxKeys {
	/** LEDGER_TAX_KEY: 32 bytes in base64. */
	taxKey?: string
	/** LEDGER_AGENT_TOKEN: the owner token of the deployment. */
	ownerToken?: string
}

export function readContact(row: ContactRow) {
	return {
		...contactDetails.parse(JSON.parse(row.details)),
		id: row.id,
		revision: row.revision,
		name: row.name,
		maskedTaxId: row.tax_last_four ? `••••${row.tax_last_four}` : null,
	}
}

export async function findPrivateContact(db: D1Database, contactId: string) {
	const row = await db.prepare('SELECT * FROM contacts WHERE id = ?').bind(contactId).first<PrivateContactRow>()
	if (!row) throw new LedgerError('Contact does not exist', 404)
	return row
}

/**
 * Resolves the AES-GCM key for a ciphertext version: `v1` uses LEDGER_TAX_KEY,
 * `v1o` derives from the owner token. A set but malformed LEDGER_TAX_KEY is
 * refused rather than falling back to the derived key.
 */
async function taxAesKey(version: 'v1' | 'v1o', { taxKey, ownerToken }: TaxKeys, usage: 'encrypt' | 'decrypt') {
	if (version === 'v1') {
		let bytes: Uint8Array<ArrayBuffer>
		try {
			bytes = fromBase64(taxKey ?? '')
		} catch {
			bytes = new Uint8Array()
		}
		if (bytes.length !== 32) {
			throw new LedgerError('LEDGER_TAX_KEY must be 32 bytes in base64. Fix or remove it before saving an identification number', 503)
		}
		return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [usage])
	}
	if (!ownerToken) throw new LedgerError('Configure the owner token before saving an identification number', 503)
	return deriveHkdfAesKey(ownerToken, 'tax-identifier-v1', usage)
}

/** Decrypts a Contact's tax ID for year-end exports, or null if the secret is missing or changed. */
export async function decryptTaxIdentifier(keys: TaxKeys, contactId: string, ciphertext: string) {
	const [version, iv, data] = ciphertext.split('.')
	if ((version !== 'v1' && version !== 'v1o') || !iv || !data) return null
	if (version === 'v1' ? !keys.taxKey : !keys.ownerToken) return null
	try {
		return await decryptAesGcm(await taxAesKey(version, keys, 'decrypt'), iv, data, contactId)
	} catch {
		return null
	}
}

async function encryptTaxIdentifier(keys: TaxKeys, contactId: string, value: string) {
	const version = keys.taxKey ? 'v1' : 'v1o'
	return encryptAesGcm(await taxAesKey(version, keys, 'encrypt'), value, version, contactId)
}

/** Reports how stored tax registration numbers are encrypted and warns if any depend on the owner token. */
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
		...(withOwnerToken > 0 && {
			warning: `${withOwnerToken} tax registration number(s) are encrypted with a key from the owner token. They cannot be read after the owner token changes. Before a change of the owner token, set the LEDGER_TAX_KEY secret, deploy, and call reencrypt_tax_ids.`,
		}),
	}
}

/** Re-encrypts owner-token-encrypted tax IDs under LEDGER_TAX_KEY so rotating the owner token keeps them readable. */
export async function reencryptTaxIds(db: D1Database, keys: TaxKeys) {
	if (!keys.taxKey) {
		throw new LedgerError('Set the LEDGER_TAX_KEY secret of the Worker first: 32 bytes in base64, such as the output of openssl rand -base64 32. Keep a backup of it', 409)
	}
	const { results } = await db.prepare(`
		SELECT id, revision, encrypted_tax_id AS encrypted FROM contacts WHERE encrypted_tax_id IS NOT NULL ORDER BY id
	`).all<{ id: string; revision: number; encrypted: string }>()
	const result = { reencrypted: 0, alreadyCurrent: 0, unreadable: 0, changedDuringCall: 0 }
	for (const contact of results) {
		const clear = await decryptTaxIdentifier(keys, contact.id, contact.encrypted)
		if (clear === null) {
			result.unreadable++
			continue
		}
		if (contact.encrypted.startsWith('v1.')) {
			result.alreadyCurrent++
			continue
		}
		const encrypted = await encryptTaxIdentifier(keys, contact.id, clear)
		try {
			const [update] = await db.batch([
				db.prepare('UPDATE contacts SET encrypted_tax_id = ?, revision = ? WHERE id = ? AND revision = ? AND encrypted_tax_id = ?')
					.bind(encrypted, contact.revision + 1, contact.id, contact.revision, contact.encrypted),
				// Only log when the optimistic update matched; concurrent edits keep their own revision.
				db.prepare(`
					INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after)
					SELECT ?, ?, 'contact', ?, 'update', ?, ? WHERE changes() = 1
				`).bind(
					new Date().toISOString(), currentActor().id, contact.id,
					JSON.stringify({ revision: contact.revision, taxId: 'encrypted' }),
					JSON.stringify({ revision: contact.revision + 1, taxId: 'encrypted', taxIdKey: 'tax_key' }),
				),
			])
			if (update!.meta.changes) result.reencrypted++
			else result.changedDuringCall++
		} catch (error) {
			documentWriteError(error)
		}
	}
	return { ...result, status: await taxIdStatus(db, keys) }
}

const createHashVersions = ['v1', 'v1o', 'sha'] as const
type CreateHashVersion = (typeof createHashVersions)[number]

/** Keyed hash of a create-Contact payload so idempotency checks never leak tax IDs in plain SHA-256. */
async function contactCreateHash(
	keys: TaxKeys,
	input: z.infer<typeof saveContactSchema>,
	version: CreateHashVersion = keys.taxKey ? 'v1' : keys.ownerToken ? 'v1o' : 'sha',
) {
	const { idempotencyKey: _key, ...fields } = input
	const payload = JSON.stringify(orderedJson(fields))
	const secret = version === 'v1' ? keys.taxKey : version === 'v1o' ? keys.ownerToken : ''
	if (secret === undefined) return null
	const digest = version === 'sha' ? await sha256(payload) : await hmac('contact-create\n' + secret, payload)
	return `${version}.${digest}`
}

async function retriedContact(db: D1Database, keys: TaxKeys, input: z.infer<typeof saveContactSchema>) {
	if (!input.idempotencyKey) return null
	const row = await db.prepare('SELECT * FROM contacts WHERE create_key = ?')
		.bind(input.idempotencyKey).first<PrivateContactRow & { create_hash: string }>()
	if (!row) return null
	const version = createHashVersions.find((name) => row.create_hash.startsWith(name + '.'))
	const hash = version ? await contactCreateHash(keys, input, version) : null
	if (hash === null) {
		throw new LedgerError('The secret that checked this idempotency key changed. Find the Contact with list_contacts before you create it again', 409)
	}
	if (hash !== row.create_hash) {
		throw new LedgerError('This idempotency key belongs to a different Contact, or LEDGER_TAX_KEY or the owner token changed since the first call. Find the Contact with list_contacts before you create it again', 409)
	}
	return readContact(row)
}

const contactValues = (name: string, details: z.infer<typeof contactDetails>, encryptedTaxId: string | null) =>
	({ name, ...details, taxId: encryptedTaxId ? 'encrypted' : null })

export async function saveContact(db: D1Database, input: z.infer<typeof saveContactSchema>, taxKeys: TaxKeys) {
	const retry = await retriedContact(db, taxKeys, input)
	if (retry) return retry
	const contactId = input.id ?? crypto.randomUUID()
	const previous = input.id ? await findPrivateContact(db, input.id) : null
	const createHash = input.idempotencyKey ? await contactCreateHash(taxKeys, input) : null
	if (previous && previous.revision !== input.revision) staleDocument()

	const existingDetails = previous ? contactDetails.parse(JSON.parse(previous.details)) : undefined
	const { registrationNumber, ...newTax } = input.tax ?? {}
	const details = {
		businessName: input.businessName,
		email: input.email,
		phone: input.phone,
		billingAddress: input.billingAddress,
		tax: input.tax === undefined ? existingDetails?.tax : input.tax === null ? undefined : newTax,
	}
	let encryptedTaxId = previous?.encrypted_tax_id ?? null
	let lastFour = previous?.tax_last_four ?? null
	if (registrationNumber) {
		encryptedTaxId = await encryptTaxIdentifier(taxKeys, contactId, registrationNumber)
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
		const changed = diff({ ...contactValues(previous.name, existingDetails!, previous.encrypted_tax_id), revision: previous.revision }, after)
		// Each new number produces a new ciphertext, so log taxId whenever the stored ciphertext changes.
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
			? db.prepare('UPDATE contacts SET name = ?, details = ?, encrypted_tax_id = ?, tax_last_four = ?, revision = ? WHERE id = ?')
				.bind(input.name, data, encryptedTaxId, lastFour, nextRevision, contactId)
			: db.prepare('INSERT INTO contacts (id, name, details, encrypted_tax_id, tax_last_four, create_key, create_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
				.bind(contactId, input.name, data, encryptedTaxId, lastFour, input.idempotencyKey ?? null, createHash)
		await db.batch([write, changeStatement(db, { entityType: 'contact', entityId: contactId, ...change })])
	} catch (error) {
		const concurrent = await retriedContact(db, taxKeys, input)
		if (concurrent) return concurrent
		documentWriteError(error)
	}
	return { ...details, id: contactId, name: input.name, revision: nextRevision, maskedTaxId: lastFour ? `••••${lastFour}` : null }
}

/** A Contact with its tax ID masked. */
export async function getContact(db: D1Database, contactId: string) {
	return readContact(await findPrivateContact(db, contactId))
}

export async function listContacts(db: D1Database, input: z.infer<typeof listContactsSchema>) {
	const filters = { query: input.query ?? null }
	const after = readListCursor(input.cursor, filters, z.object({ name: z.string(), id: z.string() }))
	const { results } = await db.prepare(`
		SELECT id, revision, name, details, tax_last_four FROM contacts
		WHERE (?1 = '' OR instr(lower(name), lower(?1)) > 0)
			AND (?2 IS NULL OR (name COLLATE NOCASE, id) > (?2, ?3))
		ORDER BY name COLLATE NOCASE, id LIMIT ?4
	`).bind(input.query ?? '', after?.name ?? null, after?.id ?? null, input.limit + 1).all<ContactRow>()
	const page = results.slice(0, input.limit)
	const last = page.at(-1)
	return {
		contacts: page.map(readContact),
		nextCursor: results.length > input.limit && last ? writeListCursor(filters, { name: last.name, id: last.id }) : null,
	}
}
