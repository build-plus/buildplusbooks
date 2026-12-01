import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { type ComponentProps, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { type Details, detailQuery, type ListKind, type Lists, listQuery } from '../lib/api'
import { cn, plural } from '../lib/format'
import { useSettled } from '../lib/hooks'
import { Layout } from '../shell/AppShell'
import { TwoColumn } from '../shell/TwoColumn'
import { PanelBar, PanelLoading, SearchInput } from '../ui/parts'
import { EmptyState, type PromptContext, PromptSuggestion } from '../ui/PromptSuggestion'

export type ListColumn<Row> = {
	id: string
	label: string
	/** The track of the column in the grid template. */
	width: string
	align?: 'end'
	/** Columns that a narrow list leaves out. */
	wide?: boolean
	render: (row: Row) => ReactNode
}

type RowOf<Kind extends ListKind> = Lists[Kind]
type DetailOf<Kind extends ListKind> = Details[Kind]

/**
 * A list of Invoices, Bills, or Contacts, black on white, with the details of
 * the open row at the right. The arrow keys move between rows, and the
 * details follow while they are open. The next page reads when the end of
 * the list comes in sight.
 */
export function DocumentList<Kind extends ListKind>({
	kind,
	title,
	path,
	noun,
	placeholder,
	columns,
	rowLabel,
	detailLabel,
	renderDetail,
	listPrompt,
	detailPrompt,
	empty,
}: {
	kind: Kind
	title: string
	/** The path of the list, such as /invoices. */
	path: string
	noun: [one: string, many: string]
	placeholder: string
	columns: ListColumn<RowOf<Kind>>[]
	/** The row in words, for the bar of the details. */
	rowLabel: (row: RowOf<Kind>) => string
	detailLabel: (detail: DetailOf<Kind>) => string
	renderDetail: (detail: DetailOf<Kind>) => ReactNode
	listPrompt: string
	detailPrompt: (detail: DetailOf<Kind>) => PromptContext
	empty: ComponentProps<typeof EmptyState>
}) {
	const { id } = useParams()
	const navigate = useNavigate()
	const [params, setParams] = useSearchParams()
	const [search, setSearch] = useState(params.get('q') ?? '')
	const q = useSettled(search.trim())
	useEffect(() => {
		setParams((current) => {
			const next = new URLSearchParams(current)
			if (q) next.set('q', q)
			else next.delete('q')
			return next
		}, { replace: true })
	}, [q, setParams])

	const list = useInfiniteQuery(listQuery(kind, q))
	const rows = useMemo(() => (list.data?.pages.flatMap((page) => page.rows) ?? []) as RowOf<Kind>[], [list.data])
	const detail = useQuery({ ...detailQuery(kind, id ?? ''), enabled: Boolean(id) })
	const record = detail.data
	const suffix = params.size ? `?${params}` : ''
	const go = (rowId: string | null) => navigate(`${path}${rowId ? `/${encodeURIComponent(rowId)}` : ''}${suffix}`, { replace: Boolean(rowId && id) })

	const index = rows.findIndex((row) => row.id === id)
	const previous = index > 0 ? rows[index - 1]! : null
	const next = index >= 0 ? (rows[index + 1] ?? null) : null

	const end = useRef<HTMLDivElement>(null)
	const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = list
	// A failed page waits for the reader to try again, so an error does not repeat the request.
	useEffect(() => {
		const element = end.current
		if (!element || !hasNextPage || isFetchNextPageError) return
		const observer = new IntersectionObserver(([entry]) => {
			if (entry?.isIntersecting && !isFetchingNextPage) void fetchNextPage()
		}, { rootMargin: '400px 0px' })
		observer.observe(element)
		return () => observer.disconnect()
	}, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, rows.length])

	useEffect(() => {
		if (!id) return
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && !event.defaultPrevented && event.target instanceof Element && !event.target.closest('input, [role="dialog"], [role="menu"]')) go(null)
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	})

	const searchContext = {
		request: `Help me find ${noun[1]} related to this search. Try broader matches and summarize what you find.`,
		subject: `Search text ${JSON.stringify(q)}`,
	}

	const listView = (
		<div className="flex min-h-0 flex-1 flex-col">
			<SearchInput value={search} onChange={setSearch} label={`Search the ${noun[1]}`} placeholder={placeholder}>
				<PromptSuggestion variant="icon" context={q ? searchContext : { request: listPrompt }} />
			</SearchInput>
			<div className="scroll-thin relative min-h-0 flex-1 overflow-auto [container-type:inline-size]">
				<ListTable
					label={title}
					columns={columns}
					rows={rows}
					href={(row) => `${path}/${encodeURIComponent(row.id)}${suffix}`}
					selectedId={id ?? null}
					onMove={(rowId) => {
						if (id) go(rowId)
					}}
				/>
				{list.isPending ? (
					<p className="text-muted-foreground px-4 py-8 text-sm sm:px-6">Reading the {noun[1]}…</p>
				) : list.error ? (
					<p role="alert" className="text-destructive px-4 py-8 text-sm sm:px-6">
						{list.error.message}
					</p>
				) : !rows.length ? (
					q ? (
						<EmptyState title={`No matching ${noun[1]}`} description={`No ${noun[0]} matches “${q}”.`} context={searchContext} />
					) : <EmptyState {...empty} />
				) : null}
				<div ref={end} className="text-muted-foreground px-4 py-3 text-xs sm:px-6">
					{isFetchNextPageError ? (
						<button type="button" className="underline underline-offset-link" onClick={() => void fetchNextPage()}>
							Read more again
						</button>
					) : hasNextPage ? 'Reading more…' : rows.length ? plural(rows.length, noun[0], noun[1]) : null}
				</div>
			</div>
		</div>
	)

	return (
		<Layout title={title} titleTo={path} crumbs={id ? [{ label: record ? detailLabel(record) : (rows[index] ? rowLabel(rows[index]) : '…') }] : []}>
			<TwoColumn
				layoutKey={kind}
				list={listView}
				onBack={() => go(null)}
				backLabel={title}
				detail={
					id ? (
						<aside aria-label={title} className="flex min-h-0 flex-1 flex-col">
							<div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
								<PanelBar
									onClose={() => go(null)}
									onPrevious={previous ? () => go(previous.id) : null}
									onNext={next ? () => go(next.id) : null}
									next={next ? rowLabel(next) : null}
								>
									<PromptSuggestion
										variant="icon"
										context={record ? detailPrompt(record) : {
											request: `Find this ${noun[0]} in Build Plus Books and summarize it for me.`,
											subject: `${noun[0]} ID ${JSON.stringify(id)}`,
										}}
									/>
								</PanelBar>
								{record ? renderDetail(record) : <PanelLoading error={detail.error} />}
							</div>
						</aside>
					) : null
				}
			/>
		</Layout>
	)
}

/**
 * The rows of a list, black on white, each a link that opens its details. A
 * narrow list leaves out the wide columns. The arrow keys move between rows,
 * and `onMove` hears of each move, so open details can follow.
 */
export function ListTable<Row extends { id: string }>({
	label,
	columns,
	rows,
	href,
	selectedId,
	onMove,
}: {
	label: string
	columns: ListColumn<Row>[]
	rows: Row[]
	href: (row: Row) => string
	selectedId: string | null
	onMove: (id: string) => void
}) {
	const templates = {
		['--wide' as string]: columns.map((column) => column.width).join(' '),
		['--narrow' as string]: columns.filter((column) => !column.wide).map((column) => column.width).join(' '),
	}
	return (
		<div role="table" aria-label={label} className="min-w-full text-detail">
			<div role="rowgroup" className="bg-card sticky top-0 z-10">
				<div role="row" className="list-row text-muted-foreground grid h-9 items-center border-b-thin px-4 text-compact font-medium sm:px-6" style={templates}>
					{columns.map((column) => (
						<span key={column.id} role="columnheader" className={cn('truncate px-2 first:pl-0', column.align === 'end' && 'text-right', column.wide && 'list-wide')}>
							{column.label}
						</span>
					))}
				</div>
			</div>
			<div
				role="rowgroup"
				onKeyDown={(event) => {
					if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
					const links = [...event.currentTarget.querySelectorAll<HTMLAnchorElement>('a[data-row]')]
					const at = links.indexOf(document.activeElement as HTMLAnchorElement)
					const target = links[Math.max(0, Math.min(links.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))]
					if (!target) return
					event.preventDefault()
					target.focus()
					target.scrollIntoView({ block: 'nearest' })
					onMove(target.dataset.row!)
				}}
			>
				{rows.map((row) => {
					const selected = row.id === selectedId
					return (
						<Link
							key={row.id}
							role="row"
							data-row={row.id}
							aria-current={selected ? 'true' : undefined}
							to={href(row)}
							replace={Boolean(selectedId)}
							className={cn(
								'list-row grid h-11 items-center border-b-thin px-4 outline-none sm:px-6',
								selected ? 'bg-selection shadow-selection' : 'hover:bg-muted/70 focus-visible:bg-muted',
							)}
							style={templates}
						>
							{columns.map((column) => (
								<span key={column.id} role="cell" className={cn('min-w-0 truncate px-2 first:pl-0', column.align === 'end' && 'tabular text-right', column.wide && 'list-wide')}>
									{column.render(row)}
								</span>
							))}
						</Link>
					)
				})}
			</div>
		</div>
	)
}
