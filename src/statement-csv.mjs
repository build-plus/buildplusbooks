// Statement rules shared by the Worker and the local file commands.
export class StatementFileError extends Error {}

/** The most transactions in one call. */
export const MAX_ROWS = 1000
/** The most characters of CSV text in one call. */
export const MAX_CHARS = 150_000
/** The most selected rows in one posting call. */
export const MAX_POST_ROWS = 5

/**
 * Reads a bank CSV. Drops the BOM and skips blank records.
 * CR, LF, or CRLF ends a record outside quotes. Each record keeps its exact text with its line ending. Row numbers
 * count the header as row 1.
 */
export function readStatementCsv(csv, maxRows = Infinity) {
	const source = csv.replace(/^\uFEFF/, '')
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
		if (records.length > maxRows + 1) {
			throw new StatementFileError('Split the CSV into files of at most ' + maxRows.toLocaleString('en-US') + ' transactions.')
		}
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
		else if (state === 'closed' || character === '"') throw new StatementFileError('Check the quote marks in the CSV.')
		else field += character
	}
	if (state === 'quoted') throw new StatementFileError('A quoted CSV field is incomplete.')
	endRecord(source.length)
	const [header, ...rows] = records
	if (!header || !rows.length) throw new StatementFileError('The CSV needs a header and at least one transaction.')
	const names = header.values.map((name) => name.trim())
	if (new Set(names).size !== names.length) throw new StatementFileError('The CSV has duplicate column names.')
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

export function parseStatementDate(value, format = 'iso') {
	let iso = value.trim()
	if (format !== 'iso') {
		const match = iso.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/)
		if (!match) throw new StatementFileError('The transaction date does not match the selected format.')
		const [, first, second, year] = match
		const [month, day] = format === 'mdy' ? [first, second] : [second, first]
		iso = year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0')
	}
	const time = Date.parse(iso)
	if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(time) ||
		new Date(time).toISOString().slice(0, 10) !== iso) {
		throw new StatementFileError('The transaction date is invalid.')
	}
	return iso
}

/** SHA-256 of the exact UTF-8 text. */
export async function hashStatementText(text) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
