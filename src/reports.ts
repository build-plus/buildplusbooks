import { z } from 'zod'
import {
	accountSums,
	balanceSheetSchema,
	basisSchema,
	checkDateRange,
	checkDimensions,
	codingAsOfSchema,
	codingFilterSchema,
	codingInstant,
	dimensionId,
	getBalanceSheet,
	getBalanceSheets,
	LedgerError,
	type LineScope,
	profitAndLossSchema,
	profitSections,
	rangeTotals,
} from './core'
import type { Basis } from './cash'

/**
 * The P&L tool takes the plain report of a date range, and three optional
 * views of the same lines: a column for each value of one dimension, a row
 * for each Contact, or a column for each of several periods. Each view adds
 * up to the plain report of the same dates and coding filter.
 */
export const profitAndLossReportSchema = profitAndLossSchema.extend({
	groupBy: z.enum(['dimension', 'contact']).optional()
		.describe('dimension: a column for each value of dimensionId and an Uncoded column. contact: a row for each Contact of the entries and an Unassigned row, for revenue by customer and expenses by supplier.'),
	dimensionId: dimensionId.optional().describe('The dimension of groupBy dimension.'),
	coding: codingFilterSchema.optional()
		.describe('Only lines with one of these values in each named dimension, such as {"department":["East"]}. null selects lines with no value.'),
	codingAsOf: codingAsOfSchema.optional()
		.describe('Read the coding as it was at this time instead of the current coding. A date means the end of that day in the time zone of the Books. The dates and amounts stay.'),
	compareWith: z.array(profitAndLossSchema).min(1).max(11).optional()
		.describe('More periods, each a column after the from-to period. Not with groupBy.'),
	difference: z.boolean().optional()
		.describe('With compareWith, add a column for each compared period: the from-to period minus that period.'),
	basis: basisSchema.default('accrual'),
})

export const balanceSheetReportSchema = balanceSheetSchema.extend({
	compareWith: z.array(z.iso.date()).min(1).max(11).optional()
		.describe('More cutoff dates, each a column after asOf.'),
	difference: z.boolean().optional()
		.describe('With compareWith, add a column for each compared date: asOf minus that date.'),
	basis: basisSchema.default('accrual'),
})

type ProfitInput = z.infer<typeof profitAndLossReportSchema>
type Sums = Awaited<ReturnType<typeof accountSums>>['accounts']

const profitOf = (revenue: bigint, expense: bigint) => ({
	revenue: (-revenue).toString(),
	expenses: expense.toString(),
	netProfit: (-revenue - expense).toString(),
})

/** The plain P&L of each period in one scope, in the form of get_profit_and_loss. One batch reads every period. */
async function plainProfits(db: D1Database, periods: { from: string; to: string }[], scope: LineScope, basis: Basis) {
	const reports = await rangeTotals(db, periods.map(({ from, to }) => ({ from, to, profitOnly: true })), scope, basis)
	return reports.map(({ currency, accounts, totals }, index) => {
		const { from, to } = periods[index]
		const { revenue, expenses, netProfit } = profitOf(totals.revenue, totals.expense)
		return { currency, basis, from, to, accounts, revenue, expenses, ...profitSections(accounts), netProfit }
	})
}

/** An amount in the sign of the normal balance of its account. */
const shown = (normalBalance: string, signed: bigint) => normalBalance === 'debit' ? signed : -signed

/** The revenue and expense totals of one group of each account. */
function groupProfit(sums: Sums, key: string | null) {
	let revenue = 0n
	let expense = 0n
	for (const account of sums) {
		const signed = account.groups.get(key) ?? 0n
		if (account.classification === 'revenue') revenue += signed
		else expense += signed
	}
	return profitOf(revenue, expense)
}

export async function getProfitAndLossReport(db: D1Database, input: ProfitInput) {
	const { from, to, groupBy, coding, codingAsOf, compareWith, difference } = input
	const basis = input.basis ?? 'accrual'
	checkDateRange(from, to)
	for (const period of compareWith ?? []) checkDateRange(period.from, period.to)
	if (groupBy === 'dimension' && !input.dimensionId) throw new LedgerError('Give dimensionId with groupBy dimension.')
	if (input.dimensionId && groupBy !== 'dimension') throw new LedgerError('Use dimensionId with groupBy dimension.')
	if (groupBy && compareWith) {
		throw new LedgerError('Use groupBy or compareWith, not both. To group several periods, run the grouped report once for each period.')
	}
	if (difference && !compareWith) throw new LedgerError('difference needs compareWith.')
	if (input.dimensionId && coding && input.dimensionId in coding) {
		throw new LedgerError('Filter coding by dimensions other than the dimensionId of groupBy.')
	}
	const names = await checkDimensions(db, [...Object.keys(coding ?? {}), ...(input.dimensionId ? [input.dimensionId] : [])])
	const scope: LineScope = { coding, codingAt: await codingInstant(db, codingAsOf) }
	// The filter of each column gives get_account_ledger the lines of that column.
	const filters = { ...(coding ? { coding } : {}), ...(codingAsOf ? { codingAsOf } : {}) }
	// The account ledger lists posted lines. A cash-basis amount is a share of a document, so it has no ledger filter.
	const ledgerFilter = (filter: Record<string, unknown>) => basis === 'cash' ? {} : { ledgerFilter: filter }

	if (groupBy === 'dimension' && input.dimensionId) {
		const dimension = input.dimensionId
		const { currency, accounts: sums } = await accountSums(db, { from, to, profitOnly: true, scope, grouping: { kind: 'dimension', dimensionId: dimension }, basis })
		// Read after the sums: a value is never removed, so each value of the sums is in the list.
		const { results } = await db.prepare('SELECT value FROM dimension_values WHERE dimension_id = ? ORDER BY value')
			.bind(dimension).all<{ value: string }>()
		const keys: (string | null)[] = [...results.map(({ value }) => value), null]
		const columns = keys.map((value) => ({
			kind: value === null ? 'uncoded' : 'value',
			value,
			label: value ?? 'Uncoded',
			...groupProfit(sums, value),
			...ledgerFilter({ from, to, ...filters, coding: { ...coding, [dimension]: [value] } }),
		}))
		const accounts = sums.map(({ groups, ...account }) => {
			const signed = [...groups.values()].reduce((sum, amount) => sum + amount, 0n)
			return {
				...account,
				signedAmount: signed.toString(),
				amount: shown(account.normalBalance, signed).toString(),
				amounts: keys.map((key) => shown(account.normalBalance, groups.get(key) ?? 0n).toString()),
			}
		})
		return {
			currency, basis, from, to, ...filters,
			groupBy: { dimensionId: dimension, dimensionName: names.get(dimension) },
			columns, accounts, ...totalProfit(sums),
		}
	}

	if (groupBy === 'contact') {
		const { currency, accounts: sums } = await accountSums(db, { from, to, profitOnly: true, scope, grouping: { kind: 'contact' }, basis })
		const ids = [...new Set(sums.flatMap(({ groups }) => [...groups].filter(([key, amount]) => key !== null && amount !== 0n).map(([key]) => key as string)))]
		const { results } = await db.prepare('SELECT id, name FROM contacts WHERE id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(ids)).all<{ id: string; name: string }>()
		const contactNames = new Map(results.map(({ id, name }) => [id, name]))
		const byName = ids.sort((a, b) => (contactNames.get(a) ?? a).localeCompare(contactNames.get(b) ?? b) || a.localeCompare(b))
		const contacts = [...byName, null].map((contactId) => ({
			contactId,
			contactName: contactId === null ? 'Unassigned' : contactNames.get(contactId) ?? contactId,
			...groupProfit(sums, contactId),
			accounts: sums.flatMap(({ groups, accountId, accountName, classification, normalBalance }) => {
				const signed = groups.get(contactId) ?? 0n
				return signed === 0n ? [] : [{ accountId, accountName, classification, amount: shown(normalBalance, signed).toString() }]
			}),
			...ledgerFilter({ from, to, ...filters, contactId }),
		}))
		const accounts = sums.map(({ groups, ...account }) => {
			const signed = [...groups.values()].reduce((sum, amount) => sum + amount, 0n)
			return { ...account, signedAmount: signed.toString(), amount: shown(account.normalBalance, signed).toString() }
		})
		return { currency, basis, from, to, ...filters, groupBy: 'contact' as const, contacts, accounts, ...totalProfit(sums) }
	}

	if (compareWith) {
		const periods = [{ from, to }, ...compareWith]
		const reports = await plainProfits(db, periods, scope, basis)
		const [base] = reports
		const profitTotals = [
			'revenue', 'expenses', 'netProfit',
			'operatingRevenue', 'costOfSales', 'grossProfit', 'operatingExpenses', 'operatingIncome', 'otherIncome', 'otherExpenses',
		] as const
		const pick = (report: typeof base) => Object.fromEntries(profitTotals.map((key) => [key, report[key]])) as Record<typeof profitTotals[number], string>
		const columns: Record<string, unknown>[] = reports.map((report) => ({
			kind: 'period', label: `${report.from} to ${report.to}`, from: report.from, to: report.to,
			...pick(report),
			...ledgerFilter({ from: report.from, to: report.to, ...filters }),
		}))
		const differences = difference ? reports.slice(1) : []
		for (const report of differences) {
			columns.push({
				kind: 'difference', label: `${base.from} to ${base.to} minus ${report.from} to ${report.to}`,
				from: base.from, to: base.to, comparedFrom: report.from, comparedTo: report.to,
				...minus(pick(base), pick(report), profitTotals),
			})
		}
		return {
			...base, ...filters,
			columns,
			accounts: withAmounts(base.accounts, reports.map(({ accounts }) => accounts), differences.map(({ accounts }) => accounts)),
		}
	}

	const [report] = await plainProfits(db, [{ from, to }], scope, basis)
	return { ...report, ...filters }
}

/** The totals of every group: the plain P&L of the same lines. */
function totalProfit(sums: Sums) {
	let revenue = 0n
	let expense = 0n
	for (const account of sums) {
		const signed = [...account.groups.values()].reduce((sum, amount) => sum + amount, 0n)
		if (account.classification === 'revenue') revenue += signed
		else expense += signed
	}
	return profitOf(revenue, expense)
}

function minus<Key extends string>(base: { [K in Key]: string }, other: { [K in Key]: string }, keys: readonly Key[]) {
	return Object.fromEntries(keys.map((key) => [key, (BigInt(base[key]) - BigInt(other[key])).toString()])) as Record<Key, string>
}

/**
 * The accounts of the first report, each with its amount in each report and
 * then the difference to each compared report. An account added to the chart
 * between two reads shows zero where it is missing.
 */
function withAmounts<Account extends { accountId: string; amount: string }>(
	base: Account[], reports: { accountId: string; amount: string }[][], compared: { accountId: string; amount: string }[][],
) {
	const amountsOf = reports.map((accounts) => new Map(accounts.map(({ accountId, amount }) => [accountId, amount])))
	const comparedOf = compared.map((accounts) => new Map(accounts.map(({ accountId, amount }) => [accountId, amount])))
	return base.map((account) => ({
		...account,
		amounts: [
			...amountsOf.map((amounts) => amounts.get(account.accountId) ?? '0'),
			...comparedOf.map((amounts) => (BigInt(account.amount) - BigInt(amounts.get(account.accountId) ?? '0')).toString()),
		],
	}))
}

const sheetTotals = [
	'cash', 'currentAssets', 'noncurrentAssets', 'assets',
	'currentLiabilities', 'noncurrentLiabilities', 'liabilities',
	'postedEquity', 'retainedEarnings', 'currentYearEarnings', 'earnings', 'equity',
] as const

export async function getBalanceSheetReport(db: D1Database, input: z.infer<typeof balanceSheetReportSchema>) {
	const { asOf, compareWith, difference } = input
	const basis = input.basis ?? 'accrual'
	if (difference && !compareWith) throw new LedgerError('difference needs compareWith.')
	if (!compareWith) return getBalanceSheet(db, { asOf, basis })
	const sheets = await getBalanceSheets(db, [asOf, ...compareWith], basis)
	const [base] = sheets
	const pick = (sheet: typeof base) => Object.fromEntries(sheetTotals.map((key) => [key, sheet[key]])) as Record<typeof sheetTotals[number], string>
	const columns: Record<string, unknown>[] = sheets.map((sheet) => ({
		kind: 'date', label: sheet.asOf, asOf: sheet.asOf, fiscalYearStart: sheet.fiscalYearStart, ...pick(sheet),
	}))
	const differences = difference ? sheets.slice(1) : []
	for (const sheet of differences) {
		columns.push({
			kind: 'difference', label: `${base.asOf} minus ${sheet.asOf}`, asOf: base.asOf, comparedAsOf: sheet.asOf,
			...minus(pick(base), pick(sheet), sheetTotals),
		})
	}
	return {
		...base,
		columns,
		accounts: withAmounts(base.accounts, sheets.map(({ accounts }) => accounts), differences.map(({ accounts }) => accounts)),
	}
}
