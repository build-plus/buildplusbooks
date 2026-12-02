import { z } from 'zod'
import { billMatch, contactMatch, entryConditions, entryFrom, invoiceMatch, searchAmountIn, sourceLabel } from './browser'
import type { SearchResult, SearchResults, SearchType } from './browser-types'
import { linkLabel } from './storage'

/**
 * The search of the whole Books, for the command menu of the browser app. It
 * finds Journal Entries, Invoices, Bills, Contacts, documents, and scenarios
 * with the same matches as the search of each page, so "See all" on a page
 * lists the same records. One batch runs a query for each kind. Nothing here
 * writes.
 */

export const searchQuerySchema = z.object({
	q: z.string({ error: 'Type what to search for.' }).trim()
		.min(1, 'Type what to search for.')
		.max(100, 'A search has at most 100 characters.'),
})

/** The results of each kind that the menu shows. The count of the group covers each match. */
const perType = 6

/**
 * The order of the results of a kind: exact matches, then a title that
 * starts with the search, then any other match. Each kind then orders by its
 * date, newest first.
 */
const rank = (exact: string, prefix: string) => `CASE WHEN ${exact} THEN 0 WHEN ${prefix} THEN 1 ELSE 2 END AS rank`
const startsWith = (expression: string) => `instr(lower(COALESCE(${expression}, '')), lower(?1)) = 1`

const KIND_LABEL: Record<string, string> = {
	statement_csv: 'Statement CSV', statement_pdf: 'Statement PDF', receipt: 'Receipt', source: 'Source file', export: 'Export',
}

type Row = Record<string, unknown> & { id: string; total: number }
/** A kind of record: its query, and its result from a row of the query. */
type Kind = [SearchType, D1PreparedStatement, (row: Row) => Omit<SearchResult, 'type'>]

const text = (value: unknown) => (typeof value === 'string' && value ? value : null)
const joined = (...parts: unknown[]) => parts.map(text).filter(Boolean).join(' · ') || null
const path = (base: string, id: string) => `${base}/${encodeURIComponent(id)}`

/** Searches each kind of record of the Books for the text `q`. Documents only when the Books store them. */
export async function searchBooks(db: D1Database, q: string, { documents }: { documents: boolean }): Promise<SearchResults> {
	const amount = await searchAmountIn(db, q)
	const lower = q.toLowerCase()
	const number = q.replace(/^#/, '')

	// The entries reuse the conditions of the Ledger, whose parameters have no number, so this query has none either.
	const entries = entryConditions({ q }, amount)
	const entryQuery = db.prepare(`
		SELECT entry.id, entry.sequence, entry.posting_date AS date, entry.memo, contact.name AS contactName,
			${sourceLabel('entry')} AS sourceLabel,
			(SELECT CAST(SUM(amount) AS TEXT) FROM journal_lines WHERE entry_id = entry.id AND amount > 0) AS amount,
			${rank(
				`CAST(entry.sequence AS TEXT) = ? OR lower(COALESCE(${sourceLabel('entry')}, '')) = ?
					OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM journal_lines WHERE entry_id = entry.id AND abs(amount) = CAST(? AS INTEGER)))`,
				`instr(lower(COALESCE(entry.memo, '')), ?) = 1 OR instr(lower(COALESCE(contact.name, '')), ?) = 1`,
			)},
			COUNT(*) OVER () AS total
		${entryFrom} WHERE ${entries.where}
		ORDER BY rank, entry.posting_date DESC, entry.sequence DESC LIMIT ?
	`).bind(number, lower, amount, amount, lower, lower, ...entries.params, perType)

	const invoiceQuery = db.prepare(`
		SELECT *, ${rank(`lower(number) = lower(?1) OR (?2 IS NOT NULL AND CAST(amount AS INTEGER) = CAST(?2 AS INTEGER))`, `${startsWith('number')} OR ${startsWith('contactName')}`)},
			COUNT(*) OVER () AS total
		FROM (
			SELECT i.id, i.number, i.status, i.issue_date AS date,
				COALESCE(json_extract(i.billing_contact, '$.name'), c.name) AS contactName,
				(SELECT CAST(COALESCE(SUM(net_amount + tax_amount), 0) AS TEXT) FROM invoice_lines WHERE invoice_id = i.id) AS amount
			FROM invoices i JOIN contacts c ON c.id = i.contact_id
			WHERE ${invoiceMatch}
		)
		ORDER BY rank, date DESC, number DESC, id LIMIT ?3
	`).bind(q, amount, perType)

	const billQuery = db.prepare(`
		SELECT *, ${rank(`lower(number) = lower(?1) OR (?2 IS NOT NULL AND CAST(amount AS INTEGER) = CAST(?2 AS INTEGER))`, `${startsWith('number')} OR ${startsWith('contactName')}`)},
			COUNT(*) OVER () AS total
		FROM (
			SELECT b.id, b.number, b.status, b.bill_date AS date, c.name AS contactName,
				(SELECT CAST(COALESCE(SUM(amount), 0) AS TEXT) FROM bill_lines WHERE bill_id = b.id) AS amount
			FROM bills b JOIN contacts c ON c.id = b.contact_id
			WHERE ${billMatch}
		)
		ORDER BY rank, date DESC, number DESC, id LIMIT ?3
	`).bind(q, amount, perType)

	const contactQuery = db.prepare(`
		SELECT c.id, c.name, json_extract(c.details, '$.businessName') AS businessName, json_extract(c.details, '$.email') AS email,
			${rank(`lower(COALESCE(json_extract(c.details, '$.email'), '')) = lower(?1)`, `${startsWith('c.name')} OR ${startsWith("json_extract(c.details, '$.businessName')")}`)},
			COUNT(*) OVER () AS total
		FROM contacts c WHERE ${contactMatch}
		ORDER BY rank, c.name COLLATE NOCASE, c.id LIMIT ?2
	`).bind(q, perType)

	const documentQuery = db.prepare(`
		SELECT *, ${rank('lower(fileName) = lower(?1)', startsWith('fileName'))}, COUNT(*) OVER () AS total
		FROM (
			SELECT doc.id, doc.file_name AS fileName, doc.kind, doc.stored_at AS storedAt, doc.purged_at IS NOT NULL AS purged,
				(SELECT group_concat(label, ', ') FROM (
					SELECT ${linkLabel} AS label FROM document_links AS link WHERE link.document_id = doc.id ORDER BY link.id
				)) AS links
			FROM documents AS doc
		)
		WHERE instr(lower(fileName), lower(?1)) > 0 OR instr(lower(COALESCE(links, '')), lower(?1)) > 0
		ORDER BY rank, storedAt DESC, id DESC LIMIT ?2
	`).bind(q, perType)

	// As the search of the Scenarios page: part of the title, the ID, or a tag.
	const scenarioQuery = db.prepare(`
		SELECT s.id, s.title, s.tags, s.updated_at AS updatedAt,
			${rank('lower(s.id) = lower(?1)', startsWith('s.title'))}, COUNT(*) OVER () AS total
		FROM accounting_scenarios AS s
		WHERE instr(lower(s.title), lower(?1)) > 0 OR instr(lower(s.id), lower(?1)) > 0
			OR EXISTS (SELECT 1 FROM json_each(s.tags) WHERE instr(lower(value), lower(?1)) > 0)
		ORDER BY rank, s.updated_at DESC, s.id LIMIT ?2
	`).bind(q, perType)

	const kinds: Kind[] = [
		['entry', entryQuery, (row) => ({
			id: row.id,
			title: text(row.memo) ?? text(row.contactName) ?? `Journal Entry #${row.sequence}`,
			detail: joined(`#${row.sequence}`, row.contactName, row.sourceLabel),
			date: text(row.date),
			amount: text(row.amount),
			// All dates, so the entry also shows in its place in the Journal, as the links of a document open it.
			href: `/?${new URLSearchParams({ period: 'all', entry: row.id })}`,
		})],
		['invoice', invoiceQuery, (row) => ({
			id: row.id, title: `Invoice ${row.number}`, detail: joined(row.contactName, statusLabel(row.status)),
			date: text(row.date), amount: text(row.amount), href: path('/invoices', row.id),
		})],
		['bill', billQuery, (row) => ({
			id: row.id, title: `Bill ${row.number}`, detail: joined(row.contactName, statusLabel(row.status)),
			date: text(row.date), amount: text(row.amount), href: path('/payables', row.id),
		})],
		['contact', contactQuery, (row) => ({
			id: row.id, title: String(row.name), detail: joined(row.businessName, row.email),
			date: null, amount: null, href: path('/contacts', row.id),
		})],
		...(documents ? [['document', documentQuery, (row) => ({
			id: row.id, title: String(row.fileName),
			detail: joined(KIND_LABEL[String(row.kind)], row.links ? `For ${row.links}` : null, row.purged ? 'Purged' : null),
			date: text(row.storedAt)?.slice(0, 10) ?? null, amount: null,
			href: `/documents/all?${new URLSearchParams({ document: row.id })}`,
		})] satisfies Kind] : []),
		['scenario', scenarioQuery, (row) => ({
			id: row.id, title: String(row.title), detail: joined(row.id, ...(JSON.parse(String(row.tags ?? '[]')) as string[])),
			date: text(row.updatedAt)?.slice(0, 10) ?? null, amount: null, href: path('/scenarios', row.id),
		})],
	]
	const found = await db.batch<Row>(kinds.map(([, statement]) => statement))
	return {
		q,
		groups: kinds.map(([type, , result], index) => {
			const rows = found[index]!.results
			return { type, total: Number(rows[0]?.total ?? 0), results: rows.map((row) => ({ type, ...result(row) })) }
		}),
	}
}

const STATUS_LABEL: Record<string, string> = { draft: 'Draft', issued: 'Issued', approved: 'Approved', void: 'Void' }
const statusLabel = (status: unknown) => STATUS_LABEL[String(status)] ?? null
