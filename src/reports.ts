import { z } from 'zod'
import type { Basis } from './cash'
import {
	accountSums, balanceSheetSchema, basisSchema, checkDateRange, checkDimensions,
	codingAsOfSchema, codingFilterSchema, codingInstant, dimensionId, getBalanceSheet,
	getBalanceSheets, type LineScope, profitAndLossSchema, profitSections, rangeTotals,
} from './core'
import { isoDate, LedgerError } from './shared'

/**
 * Extended P&L (grouped by dimension or Contact, or compared across periods)
 * and Balance Sheet (compared across dates). Every view ties to the plain report.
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
	compareWith: z.array(isoDate).min(1).max(11).optional().describe('More cutoff dates, each a column after asOf.'),
	difference: z.boolean().optional().describe('With compareWith, add a column for each compared date: asOf minus that date.'),
	basis: basisSchema.default('accrual'),
})

type Sums = Awaited<ReturnType<typeof accountSums>>['accounts']

const profitOf = (revenue: bigint, expense: bigint) => ({
	revenue: (-revenue).toString(),
	expenses: expense.toString(),
	netProfit: (-revenue - expense).toString(),
})

const shown = (normalBalance: string, signed: bigint) => (normalBalance === 'debit' ? signed : -signed)

/** Aggregates revenue/expense totals across accounts using a per-account signed-amount selector. */
function sumProfit(sums: Sums, pickSigned: (account: Sums[number]) => bigint) {
	let revenue = 0n, expense = 0n
	for (const a of sums) {
		const signed = pickSigned(a)
		if (a.classification === 'revenue') revenue += signed
		else expense += signed
	}
	return profitOf(revenue, expense)
}

const totalAccountSigned = (a: Sums[number]) => [...a.groups.values()].reduce((s, v) => s + v, 0n)

async function plainProfits(db: D1Database, periods: { from: string; to: string }[], scope: LineScope, basis: Basis) {
	const reports = await rangeTotals(db, periods.map(({ from, to }) => ({ from, to, profitOnly: true })), scope, basis)
	return reports.map(({ currency, accounts, totals }, i) => ({
		currency, basis, ...periods[i]!, accounts, ...profitOf(totals.revenue, totals.expense), ...profitSections(accounts),
	}))
}

/** Shared comparison & difference column builder for P&L and Balance Sheet reports. */
function buildComparison<Report extends { accounts: { accountId: string; amount: string }[] }, Key extends keyof Report & string>(
	reports: Report[],
	totalKeys: readonly Key[],
	difference: boolean | undefined,
	makeColumn: (report: Report) => Record<string, unknown>,
	makeDiffColumn: (base: Report, other: Report) => Record<string, unknown>,
) {
	const [base] = reports
	const pick = (r: Report) => Object.fromEntries(totalKeys.map((k) => [k, r[k] as string])) as Record<Key, string>
	const diffReports = difference ? reports.slice(1) : []
	const columns: Record<string, unknown>[] = [
		...reports.map((r) => ({ ...makeColumn(r), ...pick(r) })),
		...diffReports.map((other) => ({
			...makeDiffColumn(base!, other),
			...Object.fromEntries(totalKeys.map((k) => [k, (BigInt(base![k] as string) - BigInt(other[k] as string)).toString()])),
		})),
	]
	const amountsOf = reports.map((r) => new Map(r.accounts.map((a) => [a.accountId, a.amount])))
	const comparedOf = diffReports.map((r) => new Map(r.accounts.map((a) => [a.accountId, a.amount])))
	const accounts = base!.accounts.map((a) => ({
		...a,
		amounts: [
			...amountsOf.map((m) => m.get(a.accountId) ?? '0'),
			...comparedOf.map((m) => (BigInt(a.amount) - BigInt(m.get(a.accountId) ?? '0')).toString()),
		],
	}))
	return { columns, accounts }
}

const profitTotalKeys = [
	'revenue', 'expenses', 'netProfit', 'operatingRevenue', 'costOfSales', 'grossProfit',
	'operatingExpenses', 'operatingIncome', 'otherIncome', 'otherExpenses',
] as const

const sheetTotalKeys = [
	'cash', 'currentAssets', 'noncurrentAssets', 'assets', 'currentLiabilities', 'noncurrentLiabilities',
	'liabilities', 'postedEquity', 'retainedEarnings', 'currentYearEarnings', 'earnings', 'equity',
] as const

export async function getProfitAndLossReport(db: D1Database, input: z.infer<typeof profitAndLossReportSchema>) {
	const { from, to, groupBy, coding, codingAsOf, compareWith, difference } = input
	const basis = input.basis ?? 'accrual'
	checkDateRange(from, to)
	for (const p of compareWith ?? []) checkDateRange(p.from, p.to)
	if (groupBy === 'dimension' && !input.dimensionId) throw new LedgerError('Give dimensionId with groupBy dimension.')
	if (input.dimensionId && groupBy !== 'dimension') throw new LedgerError('Use dimensionId with groupBy dimension.')
	if (groupBy && compareWith) throw new LedgerError('Use groupBy or compareWith, not both. To group several periods, run the grouped report once for each period.')
	if (difference && !compareWith) throw new LedgerError('difference needs compareWith.')
	if (input.dimensionId && coding && input.dimensionId in coding) throw new LedgerError('Filter coding by dimensions other than the dimensionId of groupBy.')

	const names = await checkDimensions(db, [...Object.keys(coding ?? {}), ...(input.dimensionId ? [input.dimensionId] : [])])
	const scope: LineScope = { coding, codingAt: await codingInstant(db, codingAsOf) }
	const filters = { ...(coding ? { coding } : {}), ...(codingAsOf ? { codingAsOf } : {}) }
	const ledgerFilter = (filter: Record<string, unknown>) => (basis === 'cash' ? {} : { ledgerFilter: filter })

	if (groupBy === 'dimension' && input.dimensionId) {
		const dimension = input.dimensionId
		const { currency, accounts: sums } = await accountSums(db, { from, to, profitOnly: true, scope, grouping: { kind: 'dimension', dimensionId: dimension }, basis })
		const { results } = await db.prepare('SELECT value FROM dimension_values WHERE dimension_id = ? ORDER BY value').bind(dimension).all<{ value: string }>()
		const keys: (string | null)[] = [...results.map((r) => r.value), null]
		const columns = keys.map((value) => ({
			kind: value === null ? 'uncoded' : 'value', value, label: value ?? 'Uncoded',
			...sumProfit(sums, (a) => a.groups.get(value) ?? 0n),
			...ledgerFilter({ from, to, ...filters, coding: { ...coding, [dimension]: [value] } }),
		}))
		const accounts = sums.map(({ groups, ...account }) => {
			const signed = [...groups.values()].reduce((s, v) => s + v, 0n)
			return {
				...account, signedAmount: signed.toString(), amount: shown(account.normalBalance, signed).toString(),
				amounts: keys.map((k) => shown(account.normalBalance, groups.get(k) ?? 0n).toString()),
			}
		})
		return { currency, basis, from, to, ...filters, groupBy: { dimensionId: dimension, dimensionName: names.get(dimension) }, columns, accounts, ...sumProfit(sums, totalAccountSigned) }
	}

	if (groupBy === 'contact') {
		const { currency, accounts: sums } = await accountSums(db, { from, to, profitOnly: true, scope, grouping: { kind: 'contact' }, basis })
		const ids = [...new Set(sums.flatMap(({ groups }) => [...groups].filter(([k, v]) => k !== null && v !== 0n).map(([k]) => k as string)))]
		const { results } = await db.prepare('SELECT id, name FROM contacts WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all<{ id: string; name: string }>()
		const contactNames = new Map(results.map((r) => [r.id, r.name]))
		const byName = ids.sort((a, b) => (contactNames.get(a) ?? a).localeCompare(contactNames.get(b) ?? b) || a.localeCompare(b))
		const contacts = [...byName, null].map((contactId) => ({
			contactId, contactName: contactId === null ? 'Unassigned' : contactNames.get(contactId) ?? contactId,
			...sumProfit(sums, (a) => a.groups.get(contactId) ?? 0n),
			accounts: sums.flatMap(({ groups, accountId, accountName, classification, normalBalance }) => {
				const signed = groups.get(contactId) ?? 0n
				return signed === 0n ? [] : [{ accountId, accountName, classification, amount: shown(normalBalance, signed).toString() }]
			}),
			...ledgerFilter({ from, to, ...filters, contactId }),
		}))
		const accounts = sums.map(({ groups, ...account }) => {
			const signed = [...groups.values()].reduce((s, v) => s + v, 0n)
			return { ...account, signedAmount: signed.toString(), amount: shown(account.normalBalance, signed).toString() }
		})
		return { currency, basis, from, to, ...filters, groupBy: 'contact' as const, contacts, accounts, ...sumProfit(sums, totalAccountSigned) }
	}

	if (compareWith) {
		const reports = await plainProfits(db, [{ from, to }, ...compareWith], scope, basis)
		const compared = buildComparison(
			reports, profitTotalKeys, difference,
			(r) => ({ kind: 'period', label: `${r.from} to ${r.to}`, from: r.from, to: r.to, ...ledgerFilter({ from: r.from, to: r.to, ...filters }) }),
			(base, other) => ({ kind: 'difference', label: `${base.from} to ${base.to} minus ${other.from} to ${other.to}`, from: base.from, to: base.to, comparedFrom: other.from, comparedTo: other.to }),
		)
		return { ...reports[0]!, ...filters, ...compared }
	}

	const [report] = await plainProfits(db, [{ from, to }], scope, basis)
	return { ...report!, ...filters }
}

export async function getBalanceSheetReport(db: D1Database, input: z.infer<typeof balanceSheetReportSchema>) {
	const { asOf, compareWith, difference } = input
	const basis = input.basis ?? 'accrual'
	if (difference && !compareWith) throw new LedgerError('difference needs compareWith.')
	if (!compareWith) return getBalanceSheet(db, { asOf, basis })
	const sheets = await getBalanceSheets(db, [asOf, ...compareWith], basis)
	const compared = buildComparison(
		sheets, sheetTotalKeys, difference,
		(s) => ({ kind: 'date', label: s.asOf, asOf: s.asOf, fiscalYearStart: s.fiscalYearStart }),
		(base, other) => ({ kind: 'difference', label: `${base.asOf} minus ${other.asOf}`, asOf: base.asOf, comparedAsOf: other.asOf }),
	)
	return { ...sheets[0]!, ...compared }
}
