import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, Lock } from 'lucide-react'
import { useEffect, useState } from 'react'
import { DownloadButton, fileSize } from '../documents/parts'
import { downloadExport, type StoredExportRow, storedExportsQuery } from '../lib/api'
import { useBooks } from '../lib/books'
import { cn, longDate } from '../lib/format'
import { periodRange } from '../lib/period'
import { type PageTab, TabbedPage } from '../shell/TabbedPage'
import { secondaryButton } from '../ui/parts'
import { EmptyState, PromptSuggestion } from '../ui/PromptSuggestion'

/** A stored export or its build, with a bar of the rows written against the Journal Lines of its dates. */
function StoredExport({ item }: { item: StoredExportRow }) {
	const closed = `Closed through ${longDate(item.close.periodEnd)}${item.close.reopenedAt ? ', reopened since' : ''}`
	const part = item.expectedRows ? Math.min(1, item.rowsWritten / item.expectedRows) : null
	return (
		<li className="px-3 py-2.5">
			<div className="flex items-center gap-3">
				<div className="min-w-0 flex-1">
					<p className="truncate">{item.fileName}</p>
					<p className={cn('text-xs', item.status === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>
						{item.status === 'stored'
							? `${item.document?.size ? fileSize(item.document.size) + ' · ' : ''}${closed} · First read by ${item.startedBy.name ?? 'unknown access'}${item.document?.purged ? ' · Purged' : ''}`
							: item.status === 'building'
								? `Builds: ${item.rowsWritten.toLocaleString()} rows written${item.expectedRows ? ` of about ${item.expectedRows.toLocaleString()}` : ''}`
								: `Not stored: ${item.failure ?? 'the build failed'}`}
					</p>
				</div>
				<PromptSuggestion
					variant="icon"
					context={{
						request: 'Check the status of this Build Plus Books export. Explain which closed period it covers and whether the file is available.',
						subject: `Export ID ${JSON.stringify(item.id)}, period ending ${item.close.periodEnd}`,
					}}
				/>
				{item.status === 'stored' && item.document ? <DownloadButton documentId={item.document.id} fileName={item.fileName} disabled={item.document.purged} /> : null}
			</div>
			{item.status === 'building' ? (
				<div
					role="progressbar"
					aria-label={`Build of ${item.fileName}`}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={part === null ? undefined : Math.round(part * 100)}
					className="bg-muted mt-1.5 h-1.5 w-full overflow-hidden rounded-full"
				>
					<div className={cn('bg-foreground h-full rounded-full', part === null && 'w-1/3 animate-pulse')} style={part === null ? undefined : { width: `${part * 100}%` }} />
				</div>
			) : null}
		</li>
	)
}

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

	const client = useQueryClient()
	const download = useMutation({
		mutationFn: ({ path, params }: { kind: 'csv' | 'year-end'; path: string; params: Record<string, string> }) => downloadExport(path, params),
		// A download of a closed period stores the export.
		onSettled: () => client.invalidateQueries({ queryKey: storedExportsQuery.queryKey }),
	})
	const stored = useQuery({ ...storedExportsQuery, enabled: books.documents.stored })
	// While a download runs, its build shows in the stored exports.
	useEffect(() => {
		if (!download.isPending || !books.documents.stored) return
		const timer = setInterval(() => void client.invalidateQueries({ queryKey: storedExportsQuery.queryKey }), 2000)
		return () => clearInterval(timer)
	}, [download.isPending, books.documents.stored, client])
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

	const tabs: PageTab[] = [
		{
			id: 'year-end',
			label: 'Year-end package',
			content: (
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
							: 'The list leaves out tax identification numbers. An accountant or an owner gets them.'}
					</p>
					<p role="status" className="mt-2 min-h-5 text-detail">
						{status('year-end')}
					</p>
				</section>
			),
		},
		{
			id: 'csv',
			label: 'Reports as CSV',
			content: (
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
			),
		},
		...(books.documents.stored
			? [
					{
						id: 'stored',
						label: 'Stored exports',
						count: stored.data?.exports.length,
						content: (
							<section aria-labelledby="stored-title">
								<div className="flex items-center gap-2">
									<h2 id="stored-title" className="text-base font-semibold">Stored exports</h2>
									{stored.data?.exports.length ? (
										<PromptSuggestion variant="icon" context={{ request: 'Review my stored exports in Build Plus Books. Summarize which closed periods have exports and flag any failed builds.' }} />
									) : null}
								</div>
								<p className="text-muted-foreground mt-1 text-[13px]">
									An export of a closed period is stored at its first download, so the Books keep what a tax preparer received. A later download gives the same file. A package with tax identification
									numbers is never stored.
								</p>
								{stored.data?.exports.length ? (
									<ul className="mt-3 flex flex-col divide-y rounded-lg border text-[13px]">
										{stored.data.exports.map((item) => (
											<StoredExport key={item.id} item={item} />
										))}
									</ul>
								) : stored.error ? (
									<p role="alert" className="text-destructive mt-3 text-detail">{stored.error.message}</p>
								) : stored.isPending ? (
									<p className="text-muted-foreground mt-3 text-detail">Reading the stored exports…</p>
								) : (
									<EmptyState
										title="No stored exports yet"
										context={{ request: 'Check which periods are closed in Build Plus Books and help me choose a report to export and store.' }}
									/>
								)}
							</section>
						),
					},
				]
			: []),
	]

	return <TabbedPage title="Exports" path="/exports" tabs={tabs} />
}
