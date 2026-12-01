import assert from 'node:assert/strict'
import test from 'node:test'
import {
	fitsOneCall, MAX_CHARS, MAX_ROWS, readStatementCsv, splitStatementCsv, statementDate, statementFingerprint, statementRowsBetween,
} from '../scripts/statement-file.mjs'

const mapping = { date: 'Date', description: 'Description', amount: { kind: 'signed', column: 'Amount' } }

function statement(rows, header = 'Date,Description,Amount') {
	return header + '\n' + rows.join('\n') + '\n'
}

// A distinct row for each day of 2026, cycling through the year.
function day(index) {
	return new Date(Date.UTC(2026, 0, 1) + (index % 365) * 86_400_000).toISOString().slice(0, 10)
}

function distinctRows(count) {
	return Array.from({ length: count }, (_, index) => `${day(index)},Purchase ${index},-${index + 1}.00`)
}

/** The rows of each part, as the Books would read them, mapped back to the rows of the file. */
function reread(parts) {
	return parts.flatMap((part) => readStatementCsv(part.csv).rows.map((row, index) => ({
		rowNumber: part.rowNumbers[index], values: row.values,
	})))
}

test('Reads quoted commas, quotes, and newlines, a BOM, and CRLF like the Books', () => {
	const csv = '﻿Date,Description,Amount\r\n2026-01-02,"Coffee, large",-5.00\r\n\r\n , ,\r\n2026-01-03,"Says ""hi""\r\non two lines",-6.00\r\n2026-01-04,Fee,-1.00,\r\n'
	const file = readStatementCsv(csv)
	assert.deepEqual(file.names, ['Date', 'Description', 'Amount'])
	assert.equal(file.header, 'Date,Description,Amount\r\n')
	assert.deepEqual(file.rows.map(({ rowNumber, values }) => [rowNumber, values]), [
		[2, ['2026-01-02', 'Coffee, large', '-5.00']],
		[3, ['2026-01-03', 'Says "hi"\r\non two lines', '-6.00']],
		[4, ['2026-01-04', 'Fee', '-1.00']],
	])
	assert.equal(file.rows[1].text, '2026-01-03,"Says ""hi""\r\non two lines",-6.00\r\n')
	assert.throws(() => readStatementCsv('Date,Description\n2026-01-02,"Open'), /quoted CSV field is incomplete/)
	assert.throws(() => readStatementCsv('Date,Description\n2026-01-02,Say "x"'), /quote marks/)
	assert.throws(() => readStatementCsv('Date,Description\n\n'), /at least one transaction/)
	assert.throws(() => readStatementCsv('Date,Date\n2026-01-02,2026-01-02'), /duplicate column names/)
	assert.throws(() => readStatementCsv(csv, 2), /at most 2 transactions/)
})

test('A file that fits is one part with its own text', () => {
	const csv = '﻿' + statement(distinctRows(3))
	assert.deepEqual(splitStatementCsv(csv, { mapping }), [{ csv, rowNumbers: [2, 3, 4], firstRow: 2, lastRow: 4 }])
})

test('A part keeps the exact text of its rows and maps its rows to the rows of the file', () => {
	const rows = distinctRows(7)
	rows[2] = '2026-01-03,"Line one\r\nline two, with a comma",-3.00'
	const csv = 'Date,Description,Amount\r\n\r\n' + rows.join('\r\n') + '\r\n'
	const parts = splitStatementCsv(csv, { mapping, maxRows: 3 })
	assert.deepEqual(parts.map(({ firstRow, lastRow, rowNumbers }) => [firstRow, lastRow, rowNumbers]),
		[[2, 4, [2, 3, 4]], [5, 7, [5, 6, 7]], [8, 8, [8]]])
	assert.equal(parts[0].csv, 'Date,Description,Amount\r\n' + rows.slice(0, 3).join('\r\n') + '\r\n')
	assert.deepEqual(reread(parts), readStatementCsv(csv).rows.map(({ rowNumber, values }) => ({ rowNumber, values })))
})

test('Identical rows never go in different parts', () => {
	const rows = distinctRows(10)
	// Two coffees of the same day with no bank ID, at rows 4 and 6 of the file.
	rows[2] = rows[4] = '2026-02-01,Coffee,-5.00'
	const parts = splitStatementCsv(statement(rows), { maxRows: 3 })
	assert.deepEqual(parts.map(({ rowNumbers }) => rowNumbers), [[2, 3], [4, 5, 6], [7, 8, 9], [10, 11]])
	// The same with only a header line and identical rows that differ in spaces around values.
	const spaced = distinctRows(4)
	spaced[1] = '2026-02-01, Coffee ,-5.00'
	spaced[2] = '2026-02-01,Coffee,-5.00,'
	assert.deepEqual(splitStatementCsv(statement(spaced), { maxRows: 2 }).map(({ rowNumbers }) => rowNumbers), [[2], [3, 4], [5]])
})

test('Rows with the same bank ID, or the same date, amount, and description, stay together', () => {
	const withId = { ...mapping, transactionId: 'Id' }
	const rows = Array.from({ length: 6 }, (_, index) => `${day(index)},Purchase ${index},-${index + 1}.00,id-${index}`)
	rows[4] = '2026-03-01,Corrected,-9.00,id-1'
	assert.deepEqual(splitStatementCsv(statement(rows, 'Date,Description,Amount,Id'), { mapping: withId, maxRows: 4 })
		.map(({ rowNumbers }) => rowNumbers), [[2], [3, 4, 5, 6], [7]])
	// Two coffees of one day that differ only in the balance column.
	const balances = ['2026-01-01,Rent,-100.00,900.00', '2026-01-02,Coffee,-5.00,895.00', '2026-01-02,COFFEE,-5.0,890.00', '2026-01-03,Pay,+50,940.00']
	const csv = statement(balances, 'Date,Description,Amount,Balance')
	assert.deepEqual(splitStatementCsv(csv, { mapping, maxRows: 2 }).map(({ rowNumbers }) => rowNumbers), [[2], [3, 4], [5]])
	// Without the mapping only identical rows stay together.
	assert.deepEqual(splitStatementCsv(csv, { maxRows: 2 }).map(({ rowNumbers }) => rowNumbers), [[2, 3], [4, 5]])
})

test('Each part is within both limits, and the latest cut wins', () => {
	const rows = distinctRows(2500)
	const csv = statement(rows)
	const parts = splitStatementCsv(csv, { mapping })
	assert.deepEqual(parts.map(({ firstRow, lastRow }) => [firstRow, lastRow]), [[2, 1001], [1002, 2001], [2002, 2501]])
	assert.ok(parts.every((part) => fitsOneCall(part.csv, part.rowNumbers.length)))
	// Long descriptions make the character limit the one that cuts.
	const long = Array.from({ length: 300 }, (_, index) => `${day(index)},${'x'.repeat(1000)} ${index},-1.00`)
	const longParts = splitStatementCsv(statement(long), { mapping })
	assert.ok(longParts.length > 1)
	for (const [index, part] of longParts.entries()) {
		assert.ok(part.csv.length <= MAX_CHARS && part.rowNumbers.length <= MAX_ROWS)
		assert.ok(fitsOneCall(part.csv, part.rowNumbers.length))
		// One more row would not fit.
		if (index < longParts.length - 1) assert.ok(part.csv.length + long[part.lastRow - 1].length + 1 > MAX_CHARS)
	}
	assert.equal(reread(longParts).length, 300)
	// Over the character limit with few rows, and over the row limit with few characters.
	assert.equal(splitStatementCsv(statement(long.slice(0, 160)), { mapping }).length, 2)
	assert.equal(splitStatementCsv(statement(distinctRows(1001)), { mapping }).length, 2)
	assert.equal(splitStatementCsv(statement(distinctRows(1000)), { mapping }).length, 1)
	assert.equal(fitsOneCall('x'.repeat(MAX_CHARS + 1), 1), false)
})

test('The same file splits the same way each time', async () => {
	const rows = distinctRows(2100)
	rows[999] = rows[1000] = rows[1001] = '2026-05-05,Coffee,-5.00'
	const csv = statement(rows)
	const first = splitStatementCsv(csv, { mapping })
	const second = splitStatementCsv(csv, { mapping })
	assert.deepEqual(first, second)
	// The identical rows at file rows 1001 to 1003 all go in the second part.
	assert.deepEqual(first.map(({ firstRow, lastRow }) => [firstRow, lastRow]), [[2, 1000], [1001, 2000], [2001, 2101]])
	assert.deepEqual(await Promise.all(first.map(({ csv }) => statementFingerprint(csv))),
		await Promise.all(second.map(({ csv }) => statementFingerprint(csv))))
	assert.equal(await statementFingerprint('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('A split that cannot keep rows together fails', () => {
	const rows = distinctRows(6)
	rows[0] = rows[5] = '2026-02-01,Coffee,-5.00'
	assert.throws(() => splitStatementCsv(statement(rows), { mapping, maxRows: 5 }), /Rows 2 to 7 must go in one call/)
	assert.throws(() => splitStatementCsv(statement(['2026-01-01,' + 'x'.repeat(200) + ',-1.00', '2026-01-02,b,-1.00']), { maxChars: 100 }),
		/Row 2 and the header are more than 100 characters/)
	assert.throws(() => splitStatementCsv(statement(distinctRows(3)), { mapping: { ...mapping, date: 'Posted' }, maxRows: 2 }),
		/CSV column "Posted" is missing/)
})

test('Reads dates in each format, and keeps the rows of a period', () => {
	assert.equal(statementDate('2026-02-28'), '2026-02-28')
	assert.equal(statementDate('2026-02-30'), null)
	assert.equal(statementDate('3/4/2026', 'mdy'), '2026-03-04')
	assert.equal(statementDate('3.4.2026', 'dmy'), '2026-04-03')
	assert.equal(statementDate('2026-03-04', 'mdy'), null)
	const dmy = { ...mapping, dateFormat: 'dmy' }
	const csv = statement(['30/06/2026,Before,-1.00', '01/07/2026,First,-2.00', 'soon,Unreadable,-3.00', '31/07/2026,Last,-4.00', '01/08/2026,After,-5.00'])
	const period = statementRowsBetween(csv, dmy, { from: '2026-07-01', through: '2026-07-31' })
	assert.deepEqual(period, {
		csv: 'Date,Description,Amount\n01/07/2026,First,-2.00\nsoon,Unreadable,-3.00\n31/07/2026,Last,-4.00\n',
		rowNumbers: [3, 4, 5], firstRow: 3, lastRow: 5,
	})
	assert.deepEqual(statementRowsBetween(csv, dmy, { from: null, through: '2026-06-30' }).rowNumbers, [2, 4])
	assert.equal(statementRowsBetween(statement(['2026-01-01,a,-1.00']), mapping, { from: '2026-02-01', through: '2026-02-28' }).rowNumbers.length, 0)
	// Identical rows share a date, so they stay together.
	const twins = statement(['2026-06-30,Coffee,-5.00', '2026-07-01,Coffee,-5.00', '2026-07-01,Coffee,-5.00'])
	assert.deepEqual(statementRowsBetween(twins, mapping, { from: '2026-07-01', through: null }).rowNumbers, [3, 4])
})
