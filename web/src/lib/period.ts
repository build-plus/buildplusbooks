import { longDate, shortDate } from './format'

/**
 * The dates of a view, as in the work bench of Build Plus: a few named
 * periods of the Books, all dates, or a range that the viewer chooses. The
 * years and quarters follow the fiscal year of the Books.
 */
export type PeriodId = 'month' | 'last-month' | 'quarter' | 'year' | 'last-year' | 'all' | 'custom'

export type Period = { id: PeriodId; from?: string; to?: string }

export const DEFAULT_PERIOD: PeriodId = 'month'

const pad = (value: number) => String(value).padStart(2, '0')

/** The first day of the month that is `months` after the month of `value`. */
function monthStart(value: string, months = 0) {
	const index = Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7)) - 1 + months
	return `${String(Math.floor(index / 12)).padStart(4, '0')}-${pad((index % 12) + 1)}-01`
}

/** The day before `value`. */
function dayBefore(value: string) {
	const date = new Date(`${value}T12:00:00Z`)
	date.setUTCDate(date.getUTCDate() - 1)
	return date.toISOString().slice(0, 10)
}

function fiscalYearStart(today: string, startMonth: number) {
	const year = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) < startMonth ? 1 : 0)
	return `${String(year).padStart(4, '0')}-${pad(startMonth)}-01`
}

export function periodRange(id: PeriodId, today: string, fiscalStartMonth: number): { from?: string; to?: string } {
	const month = monthStart(today)
	const year = fiscalYearStart(today, fiscalStartMonth)
	switch (id) {
		case 'month':
			return { from: month, to: dayBefore(monthStart(today, 1)) }
		case 'last-month':
			return { from: monthStart(today, -1), to: dayBefore(month) }
		case 'quarter': {
			const months = (Number(today.slice(0, 4)) - Number(year.slice(0, 4))) * 12 + Number(today.slice(5, 7)) - Number(year.slice(5, 7))
			const from = monthStart(year, Math.floor(months / 3) * 3)
			return { from, to: dayBefore(monthStart(from, 3)) }
		}
		case 'year':
			return { from: year, to: dayBefore(monthStart(year, 12)) }
		case 'last-year':
			return { from: monthStart(year, -12), to: dayBefore(year) }
		default:
			return {}
	}
}

const isDay = (value: string | null): value is string => Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value))

/** The period of the search parameters. A range in the URL is a custom period. */
export function readPeriod(params: URLSearchParams, today: string, fiscalStartMonth: number): Period {
	const from = params.get('from')
	const to = params.get('to')
	if (isDay(from) || isDay(to)) return { id: 'custom', from: isDay(from) ? from : undefined, to: isDay(to) ? to : undefined }
	const named = params.get('period') as PeriodId | null
	const id = named && PERIOD_CHOICES.some((choice) => choice.id === named) ? named : DEFAULT_PERIOD
	return { id, ...periodRange(id, today, fiscalStartMonth) }
}

/** Sets the period in the search parameters. The default period leaves no trace. */
export function writePeriod(params: URLSearchParams, period: Period) {
	params.delete('period')
	params.delete('from')
	params.delete('to')
	if (period.id === 'custom') {
		if (period.from) params.set('from', period.from)
		if (period.to) params.set('to', period.to)
	} else if (period.id !== DEFAULT_PERIOD) params.set('period', period.id)
	return params
}

export const PERIOD_CHOICES: { id: Exclude<PeriodId, 'custom'>; label: (fiscal: boolean) => string }[] = [
	{ id: 'month', label: () => 'this month' },
	{ id: 'last-month', label: () => 'last month' },
	{ id: 'quarter', label: () => 'this quarter' },
	{ id: 'year', label: (fiscal) => (fiscal ? 'this fiscal year' : 'this year') },
	{ id: 'last-year', label: (fiscal) => (fiscal ? 'last fiscal year' : 'last year') },
	{ id: 'all', label: () => 'all dates' },
]

/** The period in words, as the sentence of a view says it. */
export function periodLabel(period: Period, fiscalStartMonth: number) {
	if (period.id !== 'custom') return PERIOD_CHOICES.find((choice) => choice.id === period.id)!.label(fiscalStartMonth !== 1)
	if (period.from && period.to) return `${shortDate(period.from)} to ${shortDate(period.to)}`
	if (period.from) return `since ${longDate(period.from)}`
	if (period.to) return `through ${longDate(period.to)}`
	return 'all dates'
}

/** The month of a day, as a range. */
export function monthOf(value: string): Period {
	return { id: 'custom', from: monthStart(value), to: dayBefore(monthStart(value, 1)) }
}
