import { z } from 'zod'

/**
 * Shared statement-row matching for `statement_rule` checks and the bank
 * import preview. Defined once and compiled two ways: a JS predicate for the
 * import preview (and payee-key refinement) and a SQLite WHERE condition for
 * scenario checks. No regular expressions are used, so no rule can make a
 * preview or a check slow.
 */

const date = z.iso.date()
const nonNegAmount = z.string().regex(/^(0|[1-9][0-9]{0,39})$/, 'Use a non-negative integer string in minor units.')
const MAX_LEDGER_AMOUNT = 9_000_000_000_000_000n

/** Lower-case ASCII copy matching SQLite's lower() (which changes only A to Z). */
export const lowerAscii = (text: string): string => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

/**
 * Canonical payee key for a bank or card statement description: ASCII
 * lowercase, non-alphanumeric characters collapsed to spaces, purely numeric
 * tokens and reference-code tokens (4+ digits) removed, and the first three
 * words kept. Every word in the returned key is a contiguous substring of
 * `lowerAscii(description)`, so the SQL prefilter on the first word has zero
 * false negatives.
 */
export function payeeKey(description: string): string {
	const raw = lowerAscii(description).split(/[^a-z0-9]+/).filter(Boolean)
	if (!raw.length) return ''
	const words = raw.filter((token) => !/^\d+$/.test(token) && (token.match(/\d/g)?.length ?? 0) < 4)
	const kept = words.length ? words : raw
	return kept.slice(0, 3).join(' ')
}

const payeeKeySchema = z.string().trim().min(1).max(120)
	.regex(/^[a-z0-9]+(?: [a-z0-9]+)*$/, 'Use a lowercase payee key with words separated by single spaces.')

const amountMatchSchema = z.union([
	z.strictObject({ equals: nonNegAmount }),
	z.strictObject({
		min: nonNegAmount.optional(),
		max: nonNegAmount.optional(),
	}).refine(({ min, max }) => min !== undefined || max !== undefined, 'Give min or max for amount.')
		.refine(({ min, max }) => min === undefined || max === undefined || BigInt(min) <= BigInt(max), 'Use amount.max on or after amount.min.'),
])

const dayOfMonthSchema = z.strictObject({
	from: z.number().int().min(1).max(31),
	to: z.number().int().min(1).max(31),
}).refine(({ from, to }) => from <= to, 'Use dayOfMonth.to on or after dayOfMonth.from.')

const groupFields = {
	descriptionIncludes: z.array(z.string().trim().min(1).max(200)).min(1).max(20).optional(),
	descriptionExcludes: z.array(z.string().trim().min(1).max(200)).min(1).max(20).optional(),
	payeeKeys: z.array(payeeKeySchema).min(1).max(20).optional(),
	direction: z.enum(['in', 'out', 'any']).optional(),
	amount: amountMatchSchema.optional(),
	from: date.optional(),
	to: date.optional(),
	dayOfMonth: dayOfMonthSchema.optional(),
	sources: z.array(z.string().trim().min(1).max(64)).min(1).max(20).optional(),
}

const statementMatchGroupBase = z.strictObject(groupFields)
export type StatementMatchGroup = z.infer<typeof statementMatchGroupBase>

export function hasNarrowingField(group: Partial<StatementMatchGroup>): boolean {
	return Boolean(
		group.descriptionIncludes?.length
		|| group.descriptionExcludes?.length
		|| group.payeeKeys?.length
		|| group.direction === 'in'
		|| group.direction === 'out'
		|| group.amount !== undefined
		|| group.from !== undefined
		|| group.to !== undefined
		|| group.dayOfMonth !== undefined
		|| group.sources?.length,
	)
}

const statementMatchGroupSchema = statementMatchGroupBase
	.refine(({ from, to }) => !from || !to || from <= to, 'Use an end date on or after the start date.')
	.refine((group) => hasNarrowingField(group), 'Each match group needs at least one narrowing field.')

export const statementMatchSchema = z.strictObject({
	...groupFields,
	any: z.array(statementMatchGroupSchema).min(1).max(10).optional(),
}).refine(({ from, to }) => !from || !to || from <= to, 'Use an end date on or after the start date.')
	.refine((match) => hasNarrowingField(match) || Boolean(match.any?.length),
		'A statement match needs at least one narrowing field or an any group.')

export type StatementMatch = z.infer<typeof statementMatchSchema>

export type MatchableRow = {
	bankDate: string
	description: string
	amount: string
	source?: string
}

/** True when `isoDate` (YYYY-MM-DD) is the last calendar day of its month. */
function isLastDayOfMonth(isoDate: string): boolean {
	const year = Number(isoDate.slice(0, 4))
	const month = Number(isoDate.slice(5, 7))
	const day = Number(isoDate.slice(8, 10))
	const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
	return day === lastDay
}

function matchGroup(group: Partial<StatementMatchGroup>, row: MatchableRow): boolean {
	if (group.from && row.bankDate < group.from) return false
	if (group.to && row.bankDate > group.to) return false
	if (group.descriptionIncludes || group.descriptionExcludes) {
		const desc = lowerAscii(row.description)
		if (group.descriptionIncludes && !group.descriptionIncludes.some((part) => desc.includes(lowerAscii(part)))) return false
		if (group.descriptionExcludes && group.descriptionExcludes.some((part) => desc.includes(lowerAscii(part)))) return false
	}
	if (group.payeeKeys) {
		const key = payeeKey(row.description)
		if (!group.payeeKeys.includes(key)) return false
	}
	if (group.direction === 'in' || group.direction === 'out' || group.amount) {
		const amt = BigInt(row.amount)
		if (group.direction === 'in' && amt <= 0n) return false
		if (group.direction === 'out' && amt >= 0n) return false
		if (group.amount) {
			const abs = amt < 0n ? -amt : amt
			if ('equals' in group.amount) {
				if (abs !== BigInt(group.amount.equals)) return false
			} else {
				if (group.amount.min !== undefined && abs < BigInt(group.amount.min)) return false
				if (group.amount.max !== undefined && abs > BigInt(group.amount.max)) return false
			}
		}
	}
	if (group.dayOfMonth) {
		const day = Number(row.bankDate.slice(8, 10))
		const { from, to } = group.dayOfMonth
		if (!((day >= from && day <= to) || (to === 31 && isLastDayOfMonth(row.bankDate)))) return false
	}
	if (group.sources) {
		const source = row.source ?? 'csv'
		if (!group.sources.includes(source)) return false
	}
	return true
}

/** Predicate matching a statement row against a `statement_rule` match specification. */
export function matchStatementRow(match: StatementMatch, row: MatchableRow): boolean {
	if (!matchGroup(match, row)) return false
	if (match.any?.length && !match.any.some((group) => matchGroup(group, row))) return false
	return true
}

/**
 * Compiles a `StatementMatch` into a SQLite WHERE condition on `bank_import_rows`
 * aliased as `alias`. When `payeeKeys` is present, the SQL prefilters on the
 * first word of each key and sets `needsPayeeRefinement = true` so the caller
 * completes the comparison with `matchStatementRow`.
 */
export function compileStatementMatchSql(
	match: StatementMatch,
	alias: string,
	startParamIndex = 1,
): { sql: string; params: unknown[]; needsPayeeRefinement: boolean } {
	const params: unknown[] = []
	let needsPayeeRefinement = false
	const bind = (value: unknown) => {
		params.push(value)
		return '?' + (startParamIndex + params.length - 1)
	}

	const compileGroup = (group: Partial<StatementMatchGroup>): string => {
		const parts: string[] = []
		if (group.from !== undefined) parts.push(`${alias}.bank_date >= ${bind(group.from)}`)
		if (group.to !== undefined) parts.push(`${alias}.bank_date <= ${bind(group.to)}`)
		if (group.descriptionIncludes?.length) {
			parts.push(`EXISTS (SELECT 1 FROM json_each(${bind(JSON.stringify(group.descriptionIncludes))}) AS part WHERE instr(lower(${alias}.description), lower(part.value)) > 0)`)
		}
		if (group.descriptionExcludes?.length) {
			parts.push(`NOT EXISTS (SELECT 1 FROM json_each(${bind(JSON.stringify(group.descriptionExcludes))}) AS part WHERE instr(lower(${alias}.description), lower(part.value)) > 0)`)
		}
		if (group.payeeKeys?.length) {
			needsPayeeRefinement = true
			const firstWords = [...new Set(group.payeeKeys.map((key) => key.split(' ')[0]!))]
			parts.push(`EXISTS (SELECT 1 FROM json_each(${bind(JSON.stringify(firstWords))}) AS part WHERE instr(lower(${alias}.description), part.value) > 0)`)
		}
		if (group.direction === 'in') parts.push(`CAST(${alias}.amount AS INTEGER) > 0`)
		else if (group.direction === 'out') parts.push(`CAST(${alias}.amount AS INTEGER) < 0`)
		if (group.amount) {
			if ('equals' in group.amount) {
				const target = BigInt(group.amount.equals)
				if (target > MAX_LEDGER_AMOUNT) parts.push('0')
				else parts.push(`ABS(CAST(${alias}.amount AS INTEGER)) = ${bind(Number(target))}`)
			} else {
				if (group.amount.min !== undefined) {
					const min = BigInt(group.amount.min)
					if (min > MAX_LEDGER_AMOUNT) parts.push('0')
					else parts.push(`ABS(CAST(${alias}.amount AS INTEGER)) >= ${bind(Number(min))}`)
				}
				if (group.amount.max !== undefined) {
					const max = BigInt(group.amount.max)
					if (max < MAX_LEDGER_AMOUNT) {
						parts.push(`ABS(CAST(${alias}.amount AS INTEGER)) <= ${bind(Number(max))}`)
					}
				}
			}
		}
		if (group.dayOfMonth) {
			const fromRef = bind(group.dayOfMonth.from)
			const toRef = bind(group.dayOfMonth.to)
			parts.push(`(CAST(strftime('%d', ${alias}.bank_date) AS INTEGER) BETWEEN ${fromRef} AND ${toRef} OR (${toRef} = 31 AND date(${alias}.bank_date, 'start of month', '+1 month', '-1 day') = ${alias}.bank_date))`)
		}
		if (group.sources?.length) {
			// All bank_import_rows currently come from CSV imports ('csv').
			parts.push(group.sources.includes('csv') ? '1' : '0')
		}
		return parts.length ? parts.join(' AND ') : '1'
	}

	const topParts = [compileGroup(match)]
	if (match.any?.length) {
		topParts.push('(' + match.any.map((group) => `(${compileGroup(group)})`).join(' OR ') + ')')
	}
	return { sql: topParts.join(' AND '), params, needsPayeeRefinement }
}

/** Formats a StatementMatch into a short human-readable summary for the Scenarios UI and Markdown. */
export function describeStatementMatch(match: StatementMatch): string {
	const describeGroup = (group: Partial<StatementMatchGroup>): string => {
		const parts: string[] = []
		if (group.descriptionIncludes?.length) {
			parts.push('description with ' + group.descriptionIncludes.map((part) => `"${part}"`).join(' or '))
		}
		if (group.descriptionExcludes?.length) {
			parts.push('excluding ' + group.descriptionExcludes.map((part) => `"${part}"`).join(' or '))
		}
		if (group.payeeKeys?.length) {
			parts.push('payee ' + group.payeeKeys.map((key) => `"${key}"`).join(' or '))
		}
		if (group.direction === 'in') parts.push('inflows')
		else if (group.direction === 'out') parts.push('outflows')
		if (group.amount) {
			if ('equals' in group.amount) parts.push(`amount = ${group.amount.equals}`)
			else if (group.amount.min !== undefined && group.amount.max !== undefined) parts.push(`amount ${group.amount.min}–${group.amount.max}`)
			else if (group.amount.min !== undefined) parts.push(`amount >= ${group.amount.min}`)
			else if (group.amount.max !== undefined) parts.push(`amount <= ${group.amount.max}`)
		}
		if (group.dayOfMonth) parts.push(`day ${group.dayOfMonth.from}–${group.dayOfMonth.to}`)
		if (group.from && group.to) parts.push(`from ${group.from} through ${group.to}`)
		else if (group.from) parts.push(`from ${group.from}`)
		else if (group.to) parts.push(`through ${group.to}`)
		if (group.sources?.length) parts.push('source ' + group.sources.join(' or '))
		return parts.join(', ')
	}
	const top = describeGroup(match)
	const anyPart = match.any?.length
		? 'any of (' + match.any.map((group) => describeGroup(group)).join('; ') + ')'
		: ''
	return [top, anyPart].filter(Boolean).join(', ')
}
