import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Lock, Maximize2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { entriesQuery, entryQuery, type LedgerFilters, type LedgerRow, summaryQuery } from '../lib/api'
import { useBooks } from '../lib/books'
import { monthLabel, plural, shortDate } from '../lib/format'
import { useSettled, useStoredState } from '../lib/hooks'
import { type Period, readPeriod, writePeriod } from '../lib/period'
import { Layout } from '../shell/AppShell'
import { TwoColumn } from '../shell/TwoColumn'
import { SearchInput } from '../ui/parts'
import { EmptyState, PromptSuggestion } from '../ui/PromptSuggestion'
import { CloseLine, ColumnsMenu, Sentence, ViewTabs } from './Controls'
import { EntryPanel } from './EntryPanel'
import {
	cellAmount,
	cellText,
	type Column,
	defaultPinned,
	documentHref,
	documentLabel,
	JOURNAL,
	ledgerColumns,
	otherAccounts,
	parseHidden,
	parsePins,
	rowWords,
	type View,
	viewOfAccount,
} from './model'
import { Sheet } from './Sheet'

/**
 * The Ledger, as the ledger work bench of Build Plus: a sentence that states
 * the view and its dates, the close state, the views as tabs, a search, and a
 * sheet of Journal Entries. The details of an entry open beside the sheet.
 * Everything that the viewer chooses is in the URL, so a link shares it.
 */
export function LedgerPage() {
	const books = useBooks()
	const [params, setParams] = useSearchParams()
	const accountId = params.get('account')
	const account = accountId ? books.accountsById.get(accountId) : undefined
	const view = account ? viewOfAccount(account) : JOURNAL
	const period = readPeriod(params, books.today, books.books.fiscalYearStartMonth)
	const entryId = params.get('entry')

	const update = useCallback(
		(change: (next: URLSearchParams) => void, replace = false) =>
			setParams(
				(current) => {
					const next = new URLSearchParams(current)
					change(next)
					return next
				},
				{ replace },
			),
		[setParams],
	)

	// The search goes to the URL after a pause in the typing, and a link with a search fills the box.
	const q = params.get('q') ?? ''
	const [search, setSearch] = useState(q)
	const settled = useSettled(search.trim())
	const written = useRef(q)
	useEffect(() => {
		if (q === written.current) return
		written.current = q
		setSearch(q)
	}, [q])
	useEffect(() => {
		if (settled === written.current) return
		written.current = settled
		update((next) => (settled ? next.set('q', settled) : next.delete('q')), true)
	}, [settled, update])

	const filters: LedgerFilters = { account: account?.id, from: period.from, to: period.to, q: q || undefined }
	const entries = useInfiniteQuery(entriesQuery(filters))
	const summary = useQuery(summaryQuery(filters))
	const rows = useMemo(() => entries.data?.pages.flatMap((page) => page.rows) ?? [], [entries.data])

	const views = useMemo(() => [JOURNAL, ...books.accounts.map(viewOfAccount)], [books.accounts])
	const defaults = useMemo(() => defaultPinned(books), [books])
	const [pins, setPins] = useStoredState('ledger:pins', parsePins)
	const columns = useMemo(() => ledgerColumns(books, Boolean(account)), [books, account])
	const [hidden, setHidden] = useStoredState('ledger:hidden-columns', parseHidden)
	const shown = columns.filter((column) => !column.hideable || !hidden.includes(column.id))

	const selectView = (next: View) =>
		update((search) => {
			if (next.accountId) search.set('account', next.accountId)
			else search.delete('account')
			search.delete('entry')
		})
	const setPeriod = (next: Period) => update((search) => void writePeriod(search, next).delete('entry'))
	const open = useCallback((id: string | null) => update((search) => (id ? search.set('entry', id) : search.delete('entry')), true), [update])

	const index = entryId ? rows.findIndex((row) => row.id === entryId) : -1
	const previous = index > 0 ? rows[index - 1]! : null
	const next = index >= 0 ? (rows[index + 1] ?? null) : null
	const selected = useQuery({ ...entryQuery(entryId ?? ''), enabled: Boolean(entryId) })

	// "/" goes to the search, as in many lists.
	const searchBox = useRef<HTMLDivElement>(null)
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			const target = event.target as HTMLElement
			if (event.key !== '/' || target.closest('input, textarea, [contenteditable]')) return
			event.preventDefault()
			searchBox.current?.querySelector('input')?.focus()
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [])

	const renderCell = (row: LedgerRow, column: Column) => <LedgerCell row={row} column={column} accountId={account?.id ?? null} onOpen={() => open(row.id)} />

	const total = summary.data?.count ?? null
	const totals: Record<string, React.ReactNode> = {
		memo: (
			<span>
				Total <span className="text-muted-foreground font-normal">{total === null ? '' : plural(total, 'entry', 'entries')}</span>
			</span>
		),
		amount: summary.data ? books.money(summary.data.debit) : null,
		debit: summary.data ? books.money(summary.data.debit) : null,
		credit: summary.data ? books.money(summary.data.credit) : null,
		balance: summary.data?.closingBalance ? books.money(summary.data.closingBalance) : null,
	}

	const latest = summary.isPlaceholderData ? null : summary.data?.latest
	const viewContext = [
		account ? `Ledger account ${JSON.stringify(account.id)}` : 'Journal',
		period.from ? `from ${period.from}` : null,
		period.to ? `through ${period.to}` : null,
		!period.from && !period.to ? 'all dates' : null,
	].filter(Boolean).join(', ')
	const searchContext = { request: 'Help me find Journal Entries related to this search. Try broader matches and summarize what you find.', subject: `${viewContext}. Search text ${JSON.stringify(q)}` }
	const reviewContext = {
		request: account
			? 'Review this account for the selected dates. Explain its opening balance, main movements, and closing balance.'
			: 'Review the Journal for the selected dates. Summarize the activity and flag entries that need my attention.',
		subject: viewContext,
	}
	const empty = entries.error ? (
		<p role="alert" className="text-destructive px-4 py-8 text-sm sm:px-6">
			{entries.error.message}
		</p>
	) : entries.isPending || (!q && (summary.isPending || summary.isPlaceholderData)) ? (
		<p className="text-muted-foreground px-4 py-8 text-sm sm:px-6">Reading the Ledger…</p>
	) : q ? (
		<EmptyState title="No matching entries" description={`No entry matches “${q}” in these dates.`} context={searchContext} />
	) : latest || summary.isError ? (
		<EmptyState
			title="No entries in these dates"
			description={latest ? `The latest entry is in ${monthLabel(latest)}.` : undefined}
			context={{
				request: 'Confirm whether any entries were posted for the selected dates, then summarize the most recent activity outside that period.',
				subject: latest ? `${viewContext}. Latest posting date ${latest}` : viewContext,
			}}
		/>
	) : (
		<EmptyState
			title={account ? `No entries in ${view.label} yet` : 'No Journal Entries yet'}
			context={{
				request: account
					? 'Help me prepare the first entries for this account. Check the account setup, ask me for any source records you need, and show me what you would post.'
					: 'Help me record my first transactions in Build Plus Books. Ask for the source records you need and show me the proposed entries before posting.',
				subject: account ? `Ledger account ${JSON.stringify(account.id)}` : undefined,
			}}
		/>
	)

	const list = (
		<div className="flex min-h-0 flex-1 flex-col">
			<Sentence books={books} view={view} period={period} onPeriod={setPeriod} latestOutsidePeriod={!rows.length && !q ? latest : null} />
			<CloseLine books={books} view={view} summary={summary.data} period={period} />
			<ViewTabs
				views={views}
				view={view}
				pins={pins}
				defaults={defaults}
				onSelect={selectView}
				onPin={(item, pinned) => setPins((current) => ({ ...current, [item.id]: pinned }))}
			/>
			<div ref={searchBox}>
				<SearchInput value={search} onChange={setSearch} label="Search the entries" placeholder="Search memo, contact, coding, amount, or #number">
					<PromptSuggestion variant="icon" context={q ? searchContext : reviewContext} />
					<ColumnsMenu columns={columns} hidden={hidden} onChange={setHidden} />
				</SearchInput>
			</div>
			<Sheet
				key={JSON.stringify(filters)}
				label={`${view.label}, ${plural(total ?? rows.length, 'entry', 'entries')}`}
				rows={rows}
				rowId={(row) => row.id}
				columns={shown}
				total={total}
				totals={totals}
				renderCell={renderCell}
				copyText={(row, column) => cellText(row, column.id, books, account?.id ?? null)}
				amount={(row, column) => cellAmount(row, column.id)}
				formatAmount={books.money}
				selectedId={entryId}
				onOpen={(id) => open(id)}
				onActiveRow={(id) => {
					if (entryId) open(id)
				}}
				onClose={() => open(null)}
				hasMore={Boolean(entries.hasNextPage)}
				loadMore={() => {
					if (!entries.isFetchingNextPage && !entries.isFetchNextPageError) void entries.fetchNextPage()
				}}
				status={total === null ? 'Reading…' : rows.length < total ? `${rows.length.toLocaleString()} of ${plural(total, 'entry', 'entries')}` : plural(total, 'entry', 'entries')}
				empty={rows.length ? null : empty}
			/>
		</div>
	)

	const entryLabel = selected.data
		? `#${selected.data.sequence} ${selected.data.memo ?? ''}`.trim()
		: index >= 0
			? `#${rows[index]!.sequence} ${rows[index]!.memo ?? ''}`.trim()
			: 'Journal Entry'
	const viewSearch = new URLSearchParams(params)
	viewSearch.delete('entry')
	return (
		<Layout
			title="Ledger"
			titleTo="/"
			crumbs={[{ label: view.label, to: `/?${viewSearch}` }, ...(entryId ? [{ label: entryLabel }] : [])]}
		>
			<TwoColumn
				layoutKey="ledger"
				list={list}
				onBack={() => open(null)}
				backLabel={view.label}
				detail={
					entryId ? (
						<EntryPanel
							key={entryId}
							entryId={entryId}
							onClose={() => open(null)}
							onPrevious={previous ? () => open(previous.id) : null}
							onNext={next ? () => open(next.id) : null}
							next={next ? rowWords(next, books) : null}
						/>
					) : null
				}
			/>
		</Layout>
	)
}

/** A cell of the sheet. The cells hold text, so a copy of them reads the same as the screen. */
function LedgerCell({ row, column, accountId, onOpen }: { row: LedgerRow; column: Column; accountId: string | null; onOpen: () => void }) {
	const books = useBooks()
	const id = column.id
	if (id === 'sequence')
		return (
			<>
				<span className="text-muted-foreground tabular flex-1">{row.sequence}</span>
				<button
					type="button"
					tabIndex={-1}
					aria-label={`Open entry ${row.sequence}`}
					title="Open the details (Enter)"
					onClick={onOpen}
					className="text-muted-foreground hover:text-foreground hover:bg-card -mr-1.5 grid size-6 place-items-center rounded-sm opacity-0 group-hover/row:opacity-100 group-aria-selected/row:opacity-100"
				>
					<Maximize2 className="size-3.5" />
				</button>
			</>
		)
	if (id === 'date')
		return (
			<>
				<span className="tabular truncate">{shortDate(row.postingDate)}</span>
				{books.isClosed(row.postingDate) ? <Lock aria-label="Closed period" className="text-muted-foreground size-3 shrink-0" /> : null}
			</>
		)
	if (id === 'memo')
		return (
			<>
				<span className={row.memo ? 'truncate' : 'text-muted-foreground truncate'}>{row.memo || 'Journal Entry'}</span>
				{row.reversedByEntryId ? <Tag>Reversed</Tag> : row.reversesEntryId ? <Tag>Reversal</Tag> : null}
			</>
		)
	if (id === 'accounts') {
		if (accountId) return <span className="truncate">{otherAccounts(row, accountId).map(books.accountName).join(', ')}</span>
		return (
			<span className="truncate">
				<span className="text-muted-foreground text-caption">Dr </span>
				{row.debitAccounts.map(books.accountName).join(', ')}
				<span className="text-muted-foreground text-caption"> Cr </span>
				{row.creditAccounts.map(books.accountName).join(', ')}
			</span>
		)
	}
	if (id === 'contact') {
		if (!row.contactId) return null
		return (
			<Link to={`/contacts/${encodeURIComponent(row.contactId)}`} tabIndex={-1} className="truncate hover:underline">
				{row.contactName}
			</Link>
		)
	}
	if (id === 'document') {
		const href = documentHref(row.document)
		const label = documentLabel(row.document)
		return href ? (
			<Link to={href} tabIndex={-1} className="truncate hover:underline">
				{label}
			</Link>
		) : (
			<span className="text-muted-foreground truncate">{label}</span>
		)
	}
	if (id === 'amount') return <span>{books.money(row.debit)}</span>
	if (id === 'debit') return <span>{row.debit === '0' ? '' : books.money(row.debit)}</span>
	if (id === 'credit') return <span>{row.credit === '0' ? '' : books.money(row.credit)}</span>
	if (id === 'balance') return <span className="font-medium">{row.balance === null ? '' : books.money(row.balance)}</span>
	if (id.startsWith('code:')) return <span className="truncate">{(row.coding[id.slice(5)] ?? []).join(', ')}</span>
	return null
}

function Tag({ children }: { children: string }) {
	return <span className="text-muted-foreground shrink-0 rounded-sm border-thin px-1 text-micro leading-4 font-medium uppercase">{children}</span>
}
