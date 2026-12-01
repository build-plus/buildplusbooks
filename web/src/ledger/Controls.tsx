import { Menu } from '@base-ui/react/menu'
import { Popover } from '@base-ui/react/popover'
import { Check, Columns3, Ellipsis, Lock, Pin } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import type { LedgerSummary } from '../lib/api'
import type { Books } from '../lib/books'
import { cn, longDate, monthLabel, monthName } from '../lib/format'
import { monthOf, type Period, PERIOD_CHOICES, periodLabel } from '../lib/period'
import { EmptyState } from '../ui/PromptSuggestion'
import { CLASS_LABELS, type Column, isPinned, type Pins, type View } from './model'

const popup = 'bg-card text-foreground origin-(--transform-origin) rounded-lg border-thin p-1 shadow-lg outline-none data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 transition-opacity duration-100'
const menuRow = 'flex h-8 w-full cursor-default items-center gap-2 rounded-md px-2 text-left text-detail outline-none select-none data-[highlighted]:bg-accent hover:bg-accent'

/** A word of the sentence that the viewer can change, as in Build Plus: underlined with dashes. */
export const tokenClass =
	'hover:bg-accent decoration-muted-foreground cursor-pointer rounded-t-sm px-0.5 font-semibold underline decoration-dashed decoration-trigger underline-offset-trigger outline-none focus-visible:ring-focus'

/** The sentence that states what the view shows: the account or the Journal, and the dates. */
export function Sentence({ books, view, period, onPeriod, latestOutsidePeriod }: { books: Books; view: View; period: Period; onPeriod: (period: Period) => void; latestOutsidePeriod?: string | null }) {
	const subject = view.accountId ? (
		<>
			Entries on <span className="font-semibold">{view.label}</span>
		</>
	) : (
		<>
			Journal Entries of <span className="font-semibold">{books.books.name}</span>
		</>
	)
	return (
		<p className="px-4 pt-5 pb-2 text-lg leading-8 sm:px-6 sm:text-xl">
			{subject},{' '}
			<span className="whitespace-nowrap">
				<PeriodMenu books={books} period={period} onPeriod={onPeriod} latestOutsidePeriod={latestOutsidePeriod} />.
			</span>
		</p>
	)
}

function PeriodMenu({ books, period, onPeriod, latestOutsidePeriod }: { books: Books; period: Period; onPeriod: (period: Period) => void; latestOutsidePeriod?: string | null }) {
	const [open, setOpen] = useState(false)
	const [from, setFrom] = useState(period.from ?? '')
	const [to, setTo] = useState(period.to ?? '')
	const fiscal = books.books.fiscalYearStartMonth !== 1
	const choose = (next: Period) => {
		onPeriod(next)
		setOpen(false)
	}
	return (
		<Popover.Root
			open={open}
			onOpenChange={(next) => {
				setOpen(next)
				if (next) {
					setFrom(period.from ?? '')
					setTo(period.to ?? '')
				}
			}}
		>
			<Popover.Trigger className={tokenClass}>{periodLabel(period, books.books.fiscalYearStartMonth)}</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner align="start" sideOffset={6} className="z-50">
					<Popover.Popup className={cn(popup, 'w-64')}>
						<ul>
							{PERIOD_CHOICES.map((choice) => (
								<li key={choice.id}>
									<button type="button" className={menuRow} onClick={() => choose({ id: choice.id })}>
										<span className="flex-1">{choice.label(fiscal).replace(/^./, (first) => first.toUpperCase())}</span>
										{period.id === choice.id ? <Check className="size-3.5" /> : null}
									</button>
								</li>
							))}
							{latestOutsidePeriod ? (
								<li>
									<button type="button" className={menuRow} onClick={() => choose(monthOf(latestOutsidePeriod))}>
										Latest entry ({monthLabel(latestOutsidePeriod)})
									</button>
								</li>
							) : null}
						</ul>
						<form
							className="mt-1 grid grid-cols-2 gap-2 border-t-thin px-2 pt-3 pb-2"
							onSubmit={(event) => {
								event.preventDefault()
								if (from || to) choose({ id: 'custom', from: from || undefined, to: to || undefined })
							}}
						>
							<label className="text-muted-foreground flex flex-col gap-1 text-caption font-medium">
								From
								<input type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} className="text-foreground h-8 rounded-md border-thin px-1.5 text-detail" />
							</label>
							<label className="text-muted-foreground flex flex-col gap-1 text-caption font-medium">
								Through
								<input type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} className="text-foreground h-8 rounded-md border-thin px-1.5 text-detail" />
							</label>
							<button type="submit" disabled={!from && !to} className="bg-foreground text-card col-span-2 h-8 rounded-md text-detail font-medium disabled:opacity-40">
								Show these dates
							</button>
						</form>
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	)
}

/** The close state of the Books and, in an account view, the balances of the account. */
export function CloseLine({ books, view, summary, period }: { books: Books; view: View; summary: LedgerSummary | undefined; period: Period }) {
	const closed = books.closedThrough
	const nextMonth = closed ? new Date(`${closed}T12:00:00Z`) : null
	nextMonth?.setUTCDate(nextMonth.getUTCDate() + 1)
	return (
		<div className="text-muted-foreground flex flex-wrap items-center gap-x-5 gap-y-1 px-4 pb-4 text-detail sm:px-6">
			<span className="flex items-center gap-1.5">
				<Lock className="size-3.5" />
				{closed && nextMonth
					? `Closed through ${longDate(closed)}. ${monthName(nextMonth.toISOString().slice(0, 10))} is open.`
					: 'No period is closed yet.'}
			</span>
			{view.accountId && summary?.openingBalance != null && summary.closingBalance != null ? (
				<span>
					{period.from ? `Opening balance ${books.money(summary.openingBalance)} on ${longDate(period.from)} · ` : ''}
					Balance {books.money(summary.closingBalance)}
					{period.to && period.to <= books.today ? ` on ${longDate(period.to)}` : ''}
				</span>
			) : null}
		</div>
	)
}

/**
 * The views as tabs, as in the work bench of Build Plus: each pinned view,
 * and the open view. The menu at the end finds any account and pins it.
 */
export function ViewTabs({
	views,
	view,
	pins,
	defaults,
	onSelect,
	onPin,
	children,
}: {
	views: View[]
	view: View
	pins: Pins
	defaults: Set<string>
	onSelect: (view: View) => void
	onPin: (view: View, pinned: boolean) => void
	children?: ReactNode
}) {
	const tabs = views.filter((item) => item.id === view.id || isPinned(item, pins, defaults))
	return (
		<div className="flex shrink-0 items-center gap-2 border-b-thin px-4 sm:px-6">
			<nav aria-label="Views" className="flex min-w-0 flex-1 gap-5 overflow-x-auto overflow-y-hidden whitespace-nowrap [scrollbar-width:none]">
				{tabs.map((item) => (
					<button
						key={item.id}
						type="button"
						aria-current={item.id === view.id ? 'page' : undefined}
						onClick={() => onSelect(item)}
						className={cn(
							'-mb-(--books-border-width) flex h-10 shrink-0 items-center gap-1.5 border-b-emphasis text-detail transition-colors',
							item.id === view.id ? 'border-foreground text-foreground font-medium' : 'text-muted-foreground hover:text-foreground border-clear',
						)}
					>
						{item.label}
						{!isPinned(item, pins, defaults) ? <span className="text-muted-foreground text-caption font-normal">(not pinned)</span> : null}
					</button>
				))}
			</nav>
			<ViewPicker views={views} view={view} pins={pins} defaults={defaults} onSelect={onSelect} onPin={onPin} />
			{children}
		</div>
	)
}

function ViewPicker({
	views,
	view,
	pins,
	defaults,
	onSelect,
	onPin,
}: {
	views: View[]
	view: View
	pins: Pins
	defaults: Set<string>
	onSelect: (view: View) => void
	onPin: (view: View, pinned: boolean) => void
}) {
	const [open, setOpen] = useState(false)
	const [query, setQuery] = useState('')
	const [highlight, setHighlight] = useState(0)
	// The accounts in the order of a chart: by class, then by name.
	const matches = useMemo(() => {
		const order = (item: View) => (item.classification ? Object.keys(CLASS_LABELS).indexOf(item.classification) + 1 : 0)
		return views
			.filter((item) => item.label.toLowerCase().includes(query.trim().toLowerCase()))
			.sort((a, b) => order(a) - order(b) || a.label.localeCompare(b.label))
	}, [views, query])
	const select = (item: View) => {
		onSelect(item)
		setOpen(false)
	}
	let group: string | null = null
	return (
		<Popover.Root
			open={open}
			onOpenChange={(next) => {
				setOpen(next)
				setQuery('')
				setHighlight(0)
			}}
		>
			<Popover.Trigger aria-label="All views" title="All views" className="text-muted-foreground hover:text-foreground hover:bg-accent grid size-7 shrink-0 place-items-center rounded-md">
				<Ellipsis className="size-4" />
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner align="end" sideOffset={6} className="z-50">
					<Popover.Popup className={cn(popup, 'flex max-h-[min(var(--container-md),var(--available-height))] w-72 flex-col p-0')}>
						<input
							autoFocus
							value={query}
							placeholder="Search accounts"
							aria-label="Search the views"
							aria-controls="view-options"
							onChange={(event) => {
								setQuery(event.target.value)
								setHighlight(0)
							}}
							onKeyDown={(event) => {
								if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
									event.preventDefault()
									const step = event.key === 'ArrowDown' ? 1 : -1
									setHighlight((current) => Math.max(0, Math.min(matches.length - 1, current + step)))
								}
								if (event.key === 'Enter' && matches[highlight]) select(matches[highlight])
							}}
							className="placeholder:text-muted-foreground h-10 shrink-0 border-b-thin px-3 text-detail outline-none"
						/>
						<ul id="view-options" role="listbox" aria-label="Views" className={cn('scroll-thin min-h-0 overflow-y-auto p-1', !matches.length && 'hidden')}>
							{matches.map((item, index) => {
								const label = item.classification ? CLASS_LABELS[item.classification] : null
								const heading = label !== group ? label : null
								group = label
								const pinned = isPinned(item, pins, defaults)
								return (
									<li key={item.id} role="presentation">
										{heading ? <p className="text-muted-foreground px-2 pt-2.5 pb-1 text-caption font-medium tracking-wide uppercase">{heading}</p> : null}
										<div
											role="option"
											aria-selected={item.id === view.id}
											onMouseMove={() => setHighlight(index)}
											className={cn('flex items-center gap-1 rounded-md', index === highlight && 'bg-accent')}
										>
											<button type="button" tabIndex={-1} onClick={() => select(item)} className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2 text-left text-detail">
												<span className="truncate">{item.label}</span>
												{item.id === view.id ? <Check className="size-3.5 shrink-0" /> : null}
											</button>
											<button
												type="button"
												onClick={() => onPin(item, !pinned)}
												aria-label={`${pinned ? 'Unpin' : 'Pin'} ${item.label}`}
												title={pinned ? 'Unpin from the tabs' : 'Pin to the tabs'}
												className={cn('hover:bg-card mr-1 grid size-6 shrink-0 place-items-center rounded-sm', pinned ? 'text-foreground' : 'text-muted-foreground opacity-40 hover:opacity-100')}
											>
												<Pin className={cn('size-3.5', pinned && 'fill-current')} />
											</button>
										</div>
									</li>
								)
							})}
						</ul>
						{matches.length ? null : (
							<div className="scroll-thin min-h-0 overflow-y-auto">
								<EmptyState
									title="No matching accounts"
									context={{
										request: 'Look through my Build Plus Books chart of accounts for likely matches. Explain what each match is used for.',
										subject: `Account search ${JSON.stringify(query.trim())}`,
									}}
								/>
							</div>
						)}
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	)
}

/** The columns that the viewer shows or hides. The coding has its own group. */
export function ColumnsMenu({ columns, hidden, onChange }: { columns: Column[]; hidden: string[]; onChange: (hidden: string[]) => void }) {
	const choices = columns.filter((column) => column.hideable)
	const groups = [
		{ label: 'Columns', columns: choices.filter((column) => column.group === 'details') },
		{ label: 'Coding', columns: choices.filter((column) => column.group === 'coding') },
	].filter((item) => item.columns.length)
	const count = choices.filter((column) => hidden.includes(column.id)).length
	return (
		<Menu.Root>
			<Menu.Trigger className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-detail">
				<Columns3 className="size-4" />
				<span className="hidden sm:inline">Columns</span>
				{count ? <span className="text-caption">({count} hidden)</span> : null}
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Positioner align="end" sideOffset={6} className="z-50">
					<Menu.Popup className={cn(popup, 'max-h-[min(var(--container-md),var(--available-height))] w-60 overflow-y-auto')}>
						{groups.map((group) => (
							<Menu.Group key={group.label}>
								<Menu.GroupLabel className="text-muted-foreground px-2 pt-2 pb-1 text-caption font-medium tracking-wide uppercase">{group.label}</Menu.GroupLabel>
								{group.columns.map((column) => (
									<Menu.CheckboxItem
										key={column.id}
										checked={!hidden.includes(column.id)}
										closeOnClick={false}
										onCheckedChange={(checked) => onChange(checked ? hidden.filter((id) => id !== column.id) : [...hidden, column.id])}
										className={menuRow}
									>
										<span className="grid size-4 shrink-0 place-items-center rounded-sm border-thin">
											<Menu.CheckboxItemIndicator>
												<Check className="text-foreground size-3 [stroke-width:var(--books-icon-stroke-strong)]" />
											</Menu.CheckboxItemIndicator>
										</span>
										{column.label}
									</Menu.CheckboxItem>
								))}
							</Menu.Group>
						))}
					</Menu.Popup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	)
}
