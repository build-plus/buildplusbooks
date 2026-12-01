// Splits a statement CSV that is too large for one tool call. The Books read a
// CSV of at most 1,000 transactions and 150,000 characters. A file that fits is
// sent as it is. A larger file goes in parts: each part is the header line and
// the exact text of its rows, so the Books read each row as in the whole file.
//
// A row with no bank ID is known by its values and its occurrence among the
// identical rows of its file. So identical rows stay in one part: the
// occurrence of each is then the same as in the whole file, and an overlapping
// download finds them. Rows with the same bank ID, and rows with the same date,
// amount, and description, also stay together, so a part does not flag a row of
// another part as a possible duplicate. The split is the same each time, so a
// part has the same fingerprint on each run and a run again posts nothing twice.

/** The most transactions in one call. */
export const MAX_ROWS = 1000
/** The most characters of CSV text in one call. */
export const MAX_CHARS = 150_000

/**
 * Reads a CSV as the Books read it (src/csv.ts readCsv): a BOM is dropped,
 * a record ends at CR, LF, or CRLF outside quotes, and a blank record is
 * skipped. Each record keeps its exact text with its line ending. Row numbers
 * count the header as row 1.
 */
export function readStatementCsv(csv) {
	const source = csv.replace(/^﻿/, '')
	const records = []
	let values = []
	let field = ''
	let state = 'open'
	let start = 0
	const endField = () => {
		values.push(field)
		field = ''
		state = 'open'
	}
	const endRecord = (end) => {
		endField()
		if (values.some((value) => value.trim())) records.push({ text: source.slice(start, end), values })
		values = []
		start = end
	}
	for (let index = 0; index < source.length; index++) {
		const character = source[index]
		if (state === 'quoted') {
			if (character !== '"') field += character
			else if (source[index + 1] === '"') {
				field += '"'
				index++
			} else state = 'closed'
			continue
		}
		if (character === ',') endField()
		else if (character === '\r' || character === '\n') {
			if (character === '\r' && source[index + 1] === '\n') index++
			endRecord(index + 1)
		} else if (character === '"' && state === 'open' && !field) state = 'quoted'
		else if (state === 'closed' || character === '"') throw new Error('Check the quote marks in the CSV.')
		else field += character
	}
	if (state === 'quoted') throw new Error('A quoted CSV field is incomplete.')
	endRecord(source.length)
	const [header, ...rows] = records
	if (!header || !rows.length) throw new Error('The CSV needs a header and at least one transaction.')
	const names = header.values.map((name) => name.trim())
	return {
		header: header.text,
		names,
		rows: rows.map(({ text, values }, index) => {
			// Some banks end each row with a comma that the header does not have. The Books leave out empty fields after the header's columns.
			const extra = values.slice(names.length)
			return { rowNumber: index + 2, text, values: extra.every((value) => !value.trim()) ? values.slice(0, names.length) : values }
		}),
	}
}

function column(names, name) {
	const index = names.indexOf(name)
	if (index < 0) throw new Error('CSV column "' + name + '" is missing.')
	return index
}

/** The ISO date of a statement date in the format of the mapping, as the Books read it, or null. */
export function statementDate(value, format = 'iso') {
	let iso = value.trim()
	if (format !== 'iso') {
		const match = iso.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/)
		if (!match) return null
		const [, first, second, year] = match
		const [month, day] = format === 'mdy' ? [first, second] : [second, first]
		iso = year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0')
	}
	const time = Date.parse(iso)
	if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== iso) return null
	return iso
}

function amountKey(value) {
	return (value ?? '').trim().replace(/^\+/, '').replaceAll(',', '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}

/** The keys that keep rows together. Two rows that share a key go in the same part. */
function rowKeys(file, mapping) {
	const columns = mapping && {
		date: column(file.names, mapping.date),
		description: column(file.names, mapping.description),
		transactionId: mapping.transactionId ? column(file.names, mapping.transactionId) : undefined,
		amounts: mapping.amount.kind === 'signed'
			? [column(file.names, mapping.amount.column)]
			: [column(file.names, mapping.amount.moneyIn), column(file.names, mapping.amount.moneyOut)],
	}
	return file.rows.map(({ values }) => {
		const keys = [JSON.stringify(['row', values.map((value) => value.trim())])]
		if (!columns) return keys
		const value = (index) => values[index]?.trim() ?? ''
		if (columns.transactionId !== undefined && value(columns.transactionId)) {
			keys.push(JSON.stringify(['id', value(columns.transactionId)]))
		}
		const date = value(columns.date)
		keys.push(JSON.stringify([
			'day', statementDate(date, mapping.dateFormat) ?? date, columns.amounts.map((index) => amountKey(values[index])),
			value(columns.description).slice(0, 300).toLowerCase().replace(/\s+/g, ' '),
		]))
		return keys
	})
}

function part(file, rows) {
	return {
		csv: file.header + rows.map(({ text }) => text).join(''),
		rowNumbers: rows.map(({ rowNumber }) => rowNumber),
		firstRow: rows[0].rowNumber,
		lastRow: rows[rows.length - 1].rowNumber,
	}
}

/**
 * The parts of a statement CSV, each small enough for one call. A file that
 * fits is one part with its own text. `rowNumbers[i]` is the row number in
 * the file of row i + 2 of the part. Pass the mapping of the import to also
 * keep rows with the same bank ID, or the same date, amount, and description,
 * together.
 */
export function splitStatementCsv(csv, { mapping, maxRows = MAX_ROWS, maxChars = MAX_CHARS } = {}) {
	const file = readStatementCsv(csv)
	if (fitsOneCall(csv, file.rows.length, { maxRows, maxChars })) {
		return [{ csv, rowNumbers: file.rows.map(({ rowNumber }) => rowNumber), firstRow: 2, lastRow: file.rows.length + 1 }]
	}
	// The last row that shares a key with each row. A cut before row k keeps
	// rows together when no earlier row reaches k.
	const keys = rowKeys(file, mapping)
	const last = new Map()
	keys.forEach((shared, index) => { for (const key of shared) last.set(key, index) })
	const reach = keys.map((shared) => Math.max(...shared.map((key) => last.get(key))))
	const parts = []
	for (let start = 0; start < file.rows.length;) {
		let size = file.header.length
		let furthest = start
		let cut = 0
		// The latest cut that keeps the part within both limits.
		for (let index = start; index < file.rows.length && index - start < maxRows; index++) {
			size += file.rows[index].text.length
			if (size > maxChars) break
			furthest = Math.max(furthest, reach[index])
			if (furthest === index) cut = index + 1
		}
		if (!cut) {
			const [first, through] = [file.rows[start].rowNumber, file.rows[furthest].rowNumber]
			throw new Error(first === through
				? `Row ${first} and the header are more than ${maxChars.toLocaleString('en-US')} characters.`
				: `Rows ${first} to ${through} must go in one call, and they are more than ${maxRows.toLocaleString('en-US')} transactions or ${maxChars.toLocaleString('en-US')} characters. Identical rows, rows with the same bank ID, and rows with the same date, amount, and description stay in one call. Download a shorter period.`)
		}
		parts.push(part(file, file.rows.slice(start, cut)))
		start = cut
	}
	return parts
}

/**
 * The rows of a statement CSV dated from `from` through `through`, as a CSV
 * with the same header. Either bound can be null. A row whose date does not
 * read stays, so the Books report it.
 */
export function statementRowsBetween(csv, mapping, { from, through }) {
	const file = readStatementCsv(csv)
	const dateColumn = column(file.names, mapping.date)
	const rows = file.rows.filter(({ values }) => {
		const date = statementDate(values[dateColumn] ?? '', mapping.dateFormat)
		return !date || ((!from || date >= from) && (!through || date <= through))
	})
	if (!rows.length) return { csv: '', rowNumbers: [], firstRow: null, lastRow: null }
	return part(file, rows)
}

/** Whether a CSV with this many transactions fits in one call. */
export function fitsOneCall(csv, rowCount, { maxRows = MAX_ROWS, maxChars = MAX_CHARS } = {}) {
	return csv.length <= maxChars && rowCount <= maxRows
}

/** The fingerprint that the Books give a CSV: the SHA-256 of its text. */
export async function statementFingerprint(csv) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(csv))
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
