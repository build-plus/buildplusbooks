import { useMutation } from '@tanstack/react-query'
import { Download, Lock } from 'lucide-react'
import { useState } from 'react'
import { downloadExport } from '../lib/api'
import { useBooks } from '../lib/books'
import { cn, longDate } from '../lib/format'
import { periodRange } from '../lib/period'
import { Layout } from '../shell/AppShell'
import { secondaryButton } from '../ui/parts'
import { PromptSuggestion } from '../ui/PromptSuggestion'

type Report = { id: string; label: string; dates: 'range' | 'asOf'; basis?: true }
type Basis = 'accrual' | 'cash'

const REPORTS: Report[] = [
	{ id: 'journal', label: 'Journal: one row for each line', dates: 'range' },
	{ id: 'general-ledger', label: 'General ledger', dates: 'range' },
	{ id: 'trial-balance', label: 'Trial balance', dates: 'asOf' },
	{ id: 'profit-and-loss', label: 'Profit and loss', dates: 'range', basis: true },
	{ id: 'balance-sheet', label: 'Balance Sheet', dates: 'asOf', basis: true },
	{ id: 'cash-flow', label: 'Statement of cash flows', dates: 'range' },
	{ id: 'receivables-aging', label: 'Receivables aging', dates: 'asOf' },
	{ id: 'payables-aging', label: 'Payables aging', dates: 'asOf' },
]

const input = 'bg-card h-8 rounded-md border-thin px-2.5 text-detail tabular-nums'
const label = 'text-muted-foreground flex flex-col gap-1 text-xs'

/** The fiscal year that ends in `year`, as its first and last day. */
function fiscalYear(year: number, startMonth: number) {
	const pad = (value: number) => String(value).padStart(2, '0')
	if (startMonth === 1) return { from: `${year}-01-01`, to: `${year}-12-31` }
	const end = new Date(Date.UTC(year, startMonth - 1, 0)).toISOString().slice(0, 10)
	return { from: `${year - 1}-${pad(startMonth)}-01`, to: end }
}

/** A decimal amount, such as 2,000.00, in minor units, or null when it is no amount. */
function minorUnits(value: string, scale: number) {
	const match = value.replace(/[,\s$]/g, '').match(/^(\d{1,13})(?:\.(\d*))?$/)
	if (!match || (match[2]?.length ?? 0) > scale) return null
	return BigInt(match[1]! + (match[2] ?? '').padEnd(scale, '0')).toString()
}

/**
 * The exports of the Books: a CSV file of the Journal or of a report, and the
 * year-end package for a tax preparer. Each one downloads with the session of
 * this browser and reads the same reports as the agent tools.
 */
export function ExportsPage() {
	const books = useBooks()
	const { fiscalYearStartMonth: startMonth, currency, currencyScale, reportBasis } = books.books
	// The basis the owner files taxes on, until the reader chooses another.
	const [basis, setBasis] = useState<Basis>(reportBasis ?? 'accrual')
	const currentYear = Number(periodRange('year', books.today, startMonth).to!.slice(0, 4))
	const years = Array.from({ length: 6 }, (_, index) => currentYear - index)
	// The last fiscal year that has ended.
	const [year, setYear] = useState(() => (fiscalYear(currentYear, startMonth).to < books.today ? currentYear : currentYear - 1))
	const [threshold, setThreshold] = useState('')
	const thresholdMinor = threshold.trim() ? minorUnits(threshold, currencyScale) : null
	const range = fiscalYear(year, startMonth)
	const closed = books.isClosed(range.to)
	const withTaxIds = books.role === 'accountant' || books.role === 'owner'

	const [report, setReport] = useState(REPORTS[0]!)
	const yearRange = periodRange('year', books.today, startMonth)
	const [from, setFrom] = useState(yearRange.from!)
	const [to, setTo] = useState(books.today)
	const [asOf, setAsOf] = useState(books.today)
	const csvParams: Record<string, string> = {
		...(report.dates === 'range' ? { from, to } : { asOf }),
		...(report.basis && basis === 'cash' ? { basis } : {}),
	}
	const csvValid = report.dates === 'range' ? Boolean(from && to && from <= to) : Boolean(asOf)
	const reportContext = {
		request: csvValid
			? 'Export this Build Plus Books report as CSV, summarize its totals, and give me the download link.'
			: 'Help me choose valid dates to export this Build Plus Books report as CSV.',
		subject: [
			report.label,
			csvValid ? (report.dates === 'range' ? `${from} through ${to}` : `as of ${asOf}`) : null,
			report.basis ? `${basis} basis` : null,
		].filter(Boolean).join(', '),
	}

	const download = useMutation({
		mutationFn: ({ path, params }: { kind: 'csv' | 'year-end'; path: string; params: Record<string, string> }) => downloadExport(path, params),
	})
	const status = (kind: 'csv' | 'year-end') =>
		download.variables?.kind !== kind ? null : download.isPending ? (
			<span className="text-muted-foreground">Writing the file…</span>
		) : download.isError ? (
			<span className="text-destructive">{download.error.message}</span>
		) : download.isSuccess ? (
			<span className="text-muted-foreground">Saved {download.data}.</span>
		) : null

	const basisSelect = (
		<label className={label}>
			Basis
			<select className={input} value={basis} onChange={(event) => setBasis(event.target.value as Basis)}>
				<option value="accrual">Accrual</option>
				<option value="cash">Cash</option>
			</select>
		</label>
	)

	return (
		<Layout title="Exports">
			<div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto flex max-w-2xl flex-col gap-10 px-4 py-8 sm:px-6">
					<section aria-labelledby="package-title">
						<div className="flex items-center gap-2">
							<h2 id="package-title" className="text-base font-semibold">Year-end package</h2>
							<PromptSuggestion
								variant="icon"
								context={{
									request: thresholdMinor
										? 'Prepare my Build Plus Books year-end package for the tax preparer. Check whether the fiscal year is closed and summarize any checks that need attention.'
										: 'Help me prepare my Build Plus Books year-end package for the tax preparer. Check whether the fiscal year is closed and ask for the payment threshold for 1099 review.',
									subject: `Fiscal year ${year} (${range.from} through ${range.to}), ${basis} basis${thresholdMinor ? `, threshold ${books.money(thresholdMinor)}` : ''}`,
								}}
							/>
						</div>
						<p className="text-muted-foreground mt-1 text-detail">
							One zip for the tax preparer: the trial balance, P&amp;L, and Balance Sheet at the year end, the general ledger, receivables and payables aging, the Contacts paid at or
							above an amount for 1099 review, the close status, and the Journal in Beancount. On the cash basis it also holds the cash-basis P&amp;L and Balance Sheet. Its
							manifest lists each file and the checks it ran against the reports.
						</p>
						<form
							className="mt-4 flex flex-wrap items-end gap-3"
							onSubmit={(event) => {
								event.preventDefault()
								if (thresholdMinor) download.mutate({ kind: 'year-end', path: 'year-end', params: { fiscalYear: String(year), threshold: thresholdMinor, basis } })
							}}
						>
							<label className={label}>
								Fiscal year
								<select className={input} value={year} onChange={(event) => setYear(Number(event.target.value))}>
									{years.map((value) => {
										const dates = fiscalYear(value, startMonth)
										return (
											<option key={value} value={value}>
												{startMonth === 1 ? value : `${value} (${dates.from} to ${dates.to})`}
											</option>
										)
									})}
								</select>
							</label>
							{basisSelect}
							<label className={label}>
								List Contacts paid at least ({currency})
								<input
									className={cn(input, 'w-40', threshold && !thresholdMinor && 'border-destructive')}
									inputMode="decimal"
									placeholder="2,000.00"
									value={threshold}
									onChange={(event) => setThreshold(event.target.value)}
									aria-invalid={Boolean(threshold && !thresholdMinor)}
									required
								/>
							</label>
							<button type="submit" className={secondaryButton} disabled={!thresholdMinor || download.isPending}>
								<Download className="size-3.5" />
								Download zip
							</button>
						</form>
						<p className="mt-3 text-detail">
							{closed
								? `The Books are closed through ${longDate(books.closedThrough!)}, so the numbers of this year are final.`
								: range.to < books.today
									? `This year is not closed. Entries can still post on or before ${longDate(range.to)}. Close it first for final numbers.`
									: 'This year has not ended. The package is a draft.'}
						</p>
						<p className="text-muted-foreground mt-1 flex items-center gap-1.5 text-detail">
							{withTaxIds ? null : <Lock className="size-3.5 shrink-0" />}
							{withTaxIds
								? `The list holds full tax identification numbers, because you have the role ${books.role}. Keep the zip as private as a tax return.`
								: 'The list leaves out tax identification numbers. An accountant or an owner, signed in with the token of their access, gets them.'}
						</p>
						<p role="status" className="mt-2 min-h-5 text-detail">
							{status('year-end')}
						</p>
					</section>

					<section aria-labelledby="csv-title">
						<div className="flex items-center gap-2">
							<h2 id="csv-title" className="text-base font-semibold">Reports as CSV</h2>
							<PromptSuggestion variant="icon" context={reportContext} />
						</div>
						<p className="text-muted-foreground mt-1 text-detail">
							Amounts are plain decimals that a spreadsheet reads as numbers. They match the reports of the same dates.
						</p>
						<form
							className="mt-4 flex flex-wrap items-end gap-3"
							onSubmit={(event) => {
								event.preventDefault()
								if (csvValid) download.mutate({ kind: 'csv', path: `csv/${report.id}`, params: csvParams })
							}}
						>
							<label className={label}>
								Report
								<select className={input} value={report.id} onChange={(event) => setReport(REPORTS.find(({ id }) => id === event.target.value)!)}>
									{REPORTS.map(({ id, label }) => (
										<option key={id} value={id}>
											{label}
										</option>
									))}
								</select>
							</label>
							{report.basis && basisSelect}
							{report.dates === 'range' ? (
								<>
									<label className={label}>
										From
										<input type="date" className={input} value={from} onChange={(event) => setFrom(event.target.value)} required />
									</label>
									<label className={label}>
										To
										<input type="date" className={input} value={to} onChange={(event) => setTo(event.target.value)} required />
									</label>
								</>
							) : (
								<label className={label}>
									At the end of
									<input type="date" className={input} value={asOf} onChange={(event) => setAsOf(event.target.value)} required />
								</label>
							)}
							<button type="submit" className={secondaryButton} disabled={!csvValid || download.isPending}>
								<Download className="size-3.5" />
								Download CSV
							</button>
						</form>
						<p role="status" className="mt-2 min-h-5 text-detail">
							{status('csv')}
						</p>
					</section>
				</div>
			</div>
		</Layout>
	)
}
