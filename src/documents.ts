import { z } from 'zod'
import {
	getBooksConfig,
	LedgerError,
	postJournalEntry,
	postJournalEntrySchema,
} from './core'

const id = z.string().trim().min(1).max(128)
const shortText = z.string().trim().min(1).max(200)
const revision = z.number().int().positive()
const journalLine = postJournalEntrySchema.shape.lines.element.shape
const accountId = journalLine.accountId
const coding = journalLine.coding.unwrap()
const maximumAmount = 9000000000000000n
const minorAmount = z
	.string()
	.regex(
		/^(0|[1-9]\d{0,14}|[1-8]\d{15}|9000000000000000)$/,
		'Use a nonnegative integer amount no greater than 9000000000000000',
	)
const quantity = z
	.string()
	.regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/)
	.refine((value) => Number(value) > 0, 'Quantity must be positive')
const date = z.iso.date()

const billingAddress = z.strictObject({
	line1: shortText,
	line2: shortText.optional(),
	city: shortText.optional(),
	region: shortText.optional(),
	postalCode: shortText.optional(),
	country: z.string().regex(/^[A-Z]{2}$/),
})

const taxDetails = z.strictObject({
	taxpayerName: shortText.optional(),
	jurisdiction: shortText.optional(),
	registrationType: shortText.optional(),
	classification: shortText.optional(),
	exemption: shortText.optional(),
})

const contactDetails = z.strictObject({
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
	})
	.refine(
		(input) => Boolean(input.id) === Boolean(input.revision),
		'An existing Contact needs its ID and revision',
	)

export const listContactsSchema = z.strictObject({
	query: shortText.optional(),
	limit: z.number().int().min(1).max(100).default(30),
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
					revenueAccountId: accountId,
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
	status: z.enum(['draft', 'issued']),
	journal_entry_id: id.nullable(),
	receivable_account_id: accountId.nullable(),
	contact_revision: revision,
	contact_name: shortText,
	contact_details: z.string(),
	contact_tax_last_four: z.string().nullable(),
	billing_contact: z.string().nullable(),
})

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

async function findPrivateContact(db: D1Database, contactId: string) {
	const row = await db
		.prepare('SELECT * FROM contacts WHERE id = ?')
		.bind(contactId)
		.first<PrivateContactRow>()
	if (!row) throw new LedgerError('Contact does not exist', 404)
	return row
}

async function encryptTaxIdentifier(
	secret: string | undefined,
	contactId: string,
	value: string,
) {
	let bytes: Uint8Array
	try {
		if (!secret) throw new Error()
		bytes = Uint8Array.from(atob(secret), (character) =>
			character.charCodeAt(0),
		)
		if (bytes.length !== 32) throw new Error()
	} catch {
		throw new LedgerError(
			'Configure the tax encryption key before saving an identification number',
			503,
		)
	}
	const encoder = new TextEncoder()
	const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [
		'encrypt',
	])
	const iv = crypto.getRandomValues(new Uint8Array(12))
	const encrypted = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: encoder.encode(contactId) },
		key,
		encoder.encode(value),
	)
	const base64 = (data: Uint8Array) => btoa(String.fromCharCode(...data))
	return `v1.${base64(iv)}.${base64(new Uint8Array(encrypted))}`
}

function documentWriteError(error: unknown): never {
	const detail =
		error instanceof Error
			? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`
			: ''
	if (
		/contact_revision_conflict|invoice_revision_conflict|invoice_contact_changed|invoice_settings_changed/.test(
			detail,
		)
	) {
		throw new LedgerError(
			'The Invoice, Contact, or Books settings changed. Read the latest record and try again',
			409,
		)
	}
	if (detail.includes('invoice_is_issued')) {
		throw new LedgerError(
			'Issued Invoices are fixed. Post a Journal Entry reversal to correct the accounting',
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

export async function saveContact(
	db: D1Database,
	input: SaveContactInput,
	taxKey?: string,
) {
	const contactId = input.id ?? crypto.randomUUID()
	const previous = input.id ? await findPrivateContact(db, input.id) : null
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
			taxKey,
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
	try {
		const data = JSON.stringify(details)
		if (previous) {
			await db
				.prepare(`
        UPDATE contacts SET name = ?, details = ?, encrypted_tax_id = ?, tax_last_four = ?,
            revision = ? WHERE id = ?
      `)
				.bind(
					input.name,
					data,
					encryptedTaxId,
					lastFour,
					nextRevision,
					contactId,
				)
				.run()
		} else {
			await db
				.prepare(`
        INSERT INTO contacts (id, name, details, encrypted_tax_id, tax_last_four) VALUES (?, ?, ?, ?, ?)
      `)
				.bind(contactId, input.name, data, encryptedTaxId, lastFour)
				.run()
		}
	} catch (error) {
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

export async function listContacts(
	db: D1Database,
	input: z.infer<typeof listContactsSchema>,
) {
	const { results } = await db
		.prepare(`
    SELECT id, revision, name, details, tax_last_four FROM contacts
    WHERE instr(lower(name), lower(?)) > 0 OR ? = ''
    ORDER BY name COLLATE NOCASE, id LIMIT ?
  `)
		.bind(input.query ?? '', input.query ?? '', input.limit)
		.all<ContactRow>()
	return { contacts: results.map(readContact) }
}

function extendAmount(unitPrice: string, units: string) {
	const [whole, fraction = ''] = units.split('.')
	const divisor = 10n ** BigInt(fraction.length)
	const exact = BigInt(unitPrice) * BigInt(`${whole}${fraction}`)
	return (exact + divisor / 2n) / divisor
}

export async function saveInvoice(db: D1Database, input: SaveInvoiceInput) {
	const invoiceId = input.id ?? crypto.randomUUID()
	const { books, accounts } = await getBooksConfig(db)
	if (!books)
		throw new LedgerError('Set up the Books before saving an Invoice', 409)
	await findPrivateContact(db, input.contactId)
	const previous = input.id
		? await db
				.prepare('SELECT status FROM invoices WHERE id = ?')
				.bind(input.id)
				.first<{ status: 'draft' | 'issued' }>()
		: null
	if (input.id && !previous)
		throw new LedgerError('Invoice does not exist', 404)
	if (previous?.status === 'issued')
		throw new LedgerError('Issued Invoices are fixed', 409)

	const revenueAccounts = new Set(
		accounts
			.filter((account) => account.classification === 'revenue')
			.map((account) => account.id),
	)
	const lineIds = new Set<string>()
	let total = 0n
	const lines = input.lines.map((line, index) => {
		const lineId = line.id ?? crypto.randomUUID()
		if (lineIds.has(lineId))
			throw new LedgerError('An Invoice Line ID cannot appear twice')
		lineIds.add(lineId)
		if (!revenueAccounts.has(line.revenueAccountId)) {
			throw new LedgerError('Each Invoice Line needs a Revenue account')
		}
		const amount = extendAmount(line.unitPrice, line.quantity)
		total += amount + BigInt(line.taxAmount)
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
	try {
		await db.batch([...statements, ...lines])
	} catch (error) {
		documentWriteError(error)
	}
	return getInvoice(db, invoiceId)
}

export async function getInvoice(db: D1Database, invoiceId: string) {
	const [headers, lineRows, relatedRows] = await db.batch([
		db
			.prepare(`
      SELECT i.id, i.revision, i.contact_id, i.number, i.issue_date, i.due_date, i.currency, i.currency_scale,
          i.status, i.journal_entry_id, i.receivable_account_id, i.billing_contact,
          c.revision AS contact_revision, c.name AS contact_name,
          c.details AS contact_details, c.tax_last_four AS contact_tax_last_four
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
		journalEntryIds: (relatedRows?.results ?? []).map(
			(row) => relatedEntryRow.parse(row).id,
		),
		receivableAccountId: row.receivable_account_id,
		lines,
		subtotal: subtotal.toString(),
		taxTotal: taxTotal.toString(),
		total: (subtotal + taxTotal).toString(),
	}
}

export async function getInvoiceReceivable(db: D1Database, invoiceId: string) {
	const invoice = await db
		.prepare(`
    SELECT contact_id, status, receivable_account_id FROM invoices WHERE id = ?
  `)
		.bind(invoiceId)
		.first<
			Pick<
				z.infer<typeof invoiceRow>,
				'contact_id' | 'status' | 'receivable_account_id'
			>
		>()
	if (!invoice) throw new LedgerError('Invoice does not exist', 404)
	if (invoice.status !== 'issued' || !invoice.receivable_account_id) {
		throw new LedgerError(
			'Issue the Invoice before matching a bank receipt',
			409,
		)
	}
	return {
		accountId: invoice.receivable_account_id,
		contactId: invoice.contact_id,
	}
}

export async function issueInvoice(
	db: D1Database,
	input: z.infer<typeof issueInvoiceSchema>,
) {
	const invoice = await getInvoice(db, input.invoiceId)
	if (invoice.status === 'issued') return invoice
	if (invoice.total === '0')
		throw new LedgerError('An issued Invoice needs a positive total')
	const [{ books, accounts }, contact] = await Promise.all([
		getBooksConfig(db),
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
	if (
		invoice.lines.some(
			(line) =>
				!accounts.some(
					(account) =>
						account.id === line.revenueAccountId &&
						account.classification === 'revenue',
				),
		)
	) {
		throw new LedgerError('Each Invoice Line needs a Revenue account')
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
              billing_contact = ?, billing_contact_revision = ?, encrypted_billing_tax_id = ?
          WHERE id = ?
        `)
						.bind(
							invoice.revision + 1,
							journalEntryId,
							receivableAccountId,
							JSON.stringify(readContact(contact)),
							contact.revision,
							contact.encrypted_tax_id,
							invoice.id,
						),
				],
			},
		)
	} catch (error) {
		documentWriteError(error)
	}
	return getInvoice(db, invoice.id)
}
