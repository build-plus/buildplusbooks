import { Autocomplete } from '@base-ui/react/autocomplete'
import { Dialog } from '@base-ui/react/dialog'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight, BookOpen, ClipboardCheck, FileText, Landmark, Paperclip, ReceiptText, Search, Users } from 'lucide-react'
import { createContext, type ReactNode, use, useEffect, useId, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { type SearchGroup, searchQuery, type SearchType } from '../lib/api'
import { type Books, useBooks } from '../lib/books'
import { cn, shortDate } from '../lib/format'
import { useSettled } from '../lib/hooks'
import { NAV } from './nav'

/** A row of the menu: a page, an account, a record that the search found, or "See all" of a group. */
type Item = {
	key: string
	label: string
	detail: string | null
	/** A date or an amount at the end of the row. */
	aside: string | null
	href: string
	icon: typeof BookOpen
	more?: boolean
}

type Group = { value: string; items: Item[] }

/** The groups of the search of the Worker, in its order, with the page that searches the same text for "See all". */
const SEARCH_GROUPS: Record<SearchType, { label: string; noun: string; icon: typeof BookOpen; seeAll?: (q: string) => string }> = {
	entry: { label: 'Journal Entries', noun: 'entries', icon: BookOpen, seeAll: (q) => `/?${new URLSearchParams({ period: 'all', q })}` },
	invoice: { label: 'Invoices', noun: 'Invoices', icon: FileText, seeAll: (q) => `/invoices?${new URLSearchParams({ q })}` },
	bill: { label: 'Payables', noun: 'Bills', icon: ReceiptText, seeAll: (q) => `/payables?${new URLSearchParams({ q })}` },
	contact: { label: 'Contacts', noun: 'Contacts', icon: Users, seeAll: (q) => `/contacts?${new URLSearchParams({ q })}` },
	document: { label: 'Documents', noun: 'documents', icon: Paperclip },
	scenario: { label: 'Scenarios', noun: 'scenarios', icon: ClipboardCheck, seeAll: (q) => `/scenarios?${new URLSearchParams({ q })}` },
}

const CLASS_LABEL = { asset: 'Asset', liability: 'Liability', equity: 'Equity', revenue: 'Revenue', expense: 'Expense' } as const

const PAGES = NAV.flat()
/** The accounts that the menu shows for a search. The chart is in the browser, so they answer as each key is typed. */
const ACCOUNT_LIMIT = 6

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
const SHORTCUT = isMac ? '⌘K' : 'Ctrl K'

/** Text that holds the search, with the matches at the start of the text first. */
function matching<T>(list: T[], q: string, texts: (item: T) => string[]) {
	const lower = q.toLowerCase()
	const scored = list
		.map((item) => {
			const words = texts(item).map((text) => text.toLowerCase())
			return { item, score: words.some((text) => text.startsWith(lower)) ? 0 : words.some((text) => text.includes(lower)) ? 1 : 2 }
		})
		.filter(({ score }) => score < 2)
	return scored.sort((a, b) => a.score - b.score).map(({ item }) => item)
}

/** The groups that the browser finds alone: the pages, and the accounts of the chart. */
function localGroups(books: Books, q: string): Group[] {
	const pages = (q ? matching(PAGES, q, (page) => [page.label]) : PAGES).map((page): Item => ({
		key: `page:${page.to}`, label: page.label, detail: null, aside: null, href: page.to, icon: page.icon,
	}))
	if (!q) return [{ value: 'Pages', items: pages }]
	const accounts = matching(books.accounts, q, (account) => [account.name, account.id]).slice(0, ACCOUNT_LIMIT).map((account): Item => ({
		key: `account:${account.id}`,
		label: account.name,
		detail: `${CLASS_LABEL[account.classification]} account`,
		aside: null,
		href: `/?${new URLSearchParams({ account: account.id })}`,
		icon: Landmark,
	}))
	return [
		{ value: 'Pages', items: pages },
		{ value: 'Accounts', items: accounts },
	].filter((group) => group.items.length)
}

/** The groups of the search of the Worker. A group with more results than it shows ends with "See all". */
function searchGroups(books: Books, groups: SearchGroup[], q: string): Group[] {
	return groups
		.filter((group) => group.results.length)
		.map((group) => {
			const kind = SEARCH_GROUPS[group.type]
			const items = group.results.map((result): Item => ({
				key: `${result.type}:${result.id}`,
				label: result.title,
				detail: result.detail,
				aside: [result.date ? shortDate(result.date) : null, result.amount ? books.money(result.amount) : null].filter(Boolean).join(' · ') || null,
				href: result.href,
				icon: kind.icon,
			}))
			if (kind.seeAll && group.total > group.results.length) {
				items.push({
					key: `more:${group.type}`, label: `See all ${group.total.toLocaleString()} ${kind.noun}`, detail: null, aside: null, href: kind.seeAll(q), icon: ArrowRight, more: true,
				})
			}
			return { value: kind.label, items }
		})
}

type MenuState = { open: () => void }
const MenuContext = createContext<MenuState>({ open: () => {} })

/**
 * The command menu: ⌘K (Ctrl+K off macOS) or the search button of the header
 * opens it on each page. It finds a page or an account as each key is
 * typed, and the records of the Books from one search of the Worker after a
 * short pause. The arrow keys move through the results, Enter opens one, and
 * Escape closes the menu.
 */
export function CommandMenu({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false)
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if ((isMac ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
				event.preventDefault()
				setOpen((current) => !current)
			}
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [])
	const state = useMemo(() => ({ open: () => setOpen(true) }), [])
	return (
		<MenuContext value={state}>
			{children}
			<Dialog.Root open={open} onOpenChange={setOpen}>
				<Dialog.Portal>
					<Dialog.Backdrop className="fixed inset-0 z-[60] bg-foreground/30 motion-safe:animate-fade-in" />
					<Dialog.Viewport className="fixed inset-0 z-[61] flex items-start justify-center overflow-hidden px-2 pt-[min(12vh,6rem)] pb-2">
						<Dialog.Popup
							aria-label="Search the Books"
							className="bg-card flex max-h-[min(36rem,calc(100dvh-4rem))] w-full max-w-xl flex-col overflow-hidden rounded-xl border-thin shadow-xl motion-safe:animate-fade-in"
						>
							{open ? <Menu onDone={() => setOpen(false)} /> : null}
						</Dialog.Popup>
					</Dialog.Viewport>
				</Dialog.Portal>
			</Dialog.Root>
		</MenuContext>
	)
}

/** The search button of the header of each page. */
export function CommandMenuButton() {
	const { open } = use(MenuContext)
	return (
		<button
			type="button"
			onClick={open}
			aria-label="Search the Books"
			aria-keyshortcuts={isMac ? 'Meta+K' : 'Control+K'}
			title={`Search the Books (${SHORTCUT})`}
			className="text-muted-foreground hover:text-foreground hover:bg-accent -mr-1.5 flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-detail sm:border-thin sm:pr-1.5 sm:pl-2.5"
		>
			<Search aria-hidden className="size-4 [stroke-width:var(--books-icon-stroke-fine)]" />
			<span className="max-sm:hidden">Search</span>
			<kbd className="bg-muted text-caption max-sm:hidden rounded-sm px-1.5 py-0.5 font-sans">{SHORTCUT}</kbd>
		</button>
	)
}

/** The search and its results. It mounts with each opening, so each opening starts with no text. */
function Menu({ onDone }: { onDone: () => void }) {
	const books = useBooks()
	const navigate = useNavigate()
	const hintId = useId()
	const [text, setText] = useState('')
	const q = text.trim().slice(0, 100)
	// The search of the Worker goes after a short pause in the typing.
	const settled = useSettled(q, 150)
	const search = useQuery({ ...searchQuery(settled), enabled: Boolean(settled) })
	const current = Boolean(q) && settled === q && search.data?.q === q
	const found = q && search.data ? searchGroups(books, search.data.groups, search.data.q) : []
	const groups = [...localGroups(books, q), ...found]
	const searching = Boolean(q) && (!current || search.isFetching)

	const go = (item: Item) => {
		onDone()
		void navigate(item.href)
	}

	return (
		<Autocomplete.Root
			open
			inline
			items={groups}
			filter={null}
			itemToStringValue={(item: Item) => item.label}
			value={text}
			onValueChange={(value, details) => {
				// The text changes only as the person types. A chosen row opens its page instead.
				if (details.reason === 'input-change' || details.reason === 'input-clear' || details.reason === 'clear-press') setText(value)
			}}
			autoHighlight="always"
			keepHighlight
		>
			<div className="flex items-center gap-2.5 border-b-thin px-4">
				<Search aria-hidden className="text-muted-foreground size-5 shrink-0 [stroke-width:var(--books-icon-stroke-fine)]" />
				<Autocomplete.Input
					aria-label="Search the Books"
					aria-describedby={hintId}
					placeholder="Search entries, Invoices, Bills, Contacts, or go to a page"
					autoComplete="off"
					data-1p-ignore
					data-lpignore="true"
					className="placeholder:text-muted-foreground h-14 w-full min-w-0 bg-clear text-base outline-none"
				/>
				<Dialog.Close className="sr-only">Close the search</Dialog.Close>
			</div>
			<div className="scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain [scroll-padding-block:0.5rem]">
				<Autocomplete.Status className="sr-only">
					{searching ? 'Searching the Books…' : q ? `${groups.reduce((count, group) => count + group.items.length, 0)} results` : ''}
				</Autocomplete.Status>
				{search.isError && current ? (
					<p role="alert" className="text-destructive px-4 py-3 text-detail">
						{search.error.message}
					</p>
				) : null}
				<Autocomplete.Empty>
					{q && !searching ? <p className="text-muted-foreground px-4 py-8 text-center text-detail">Nothing in the Books matches “{q}”.</p> : null}
				</Autocomplete.Empty>
				<Autocomplete.List className={cn('py-2', searching && found.length ? '[&_[data-found]]:opacity-60' : null)}>
					{(group: Group) => (
						<Autocomplete.Group key={group.value} items={group.items} className="not-last:mb-2">
							<Autocomplete.GroupLabel className="text-muted-foreground px-4 pt-1 pb-1.5 text-caption font-medium select-none">{group.value}</Autocomplete.GroupLabel>
							<Autocomplete.Collection>
								{(item: Item) => (
									<Autocomplete.Item
										key={item.key}
										value={item}
										onClick={() => go(item)}
										data-found={item.key.startsWith('page:') || item.key.startsWith('account:') ? undefined : ''}
										className="mx-2 flex min-h-10 cursor-default items-center gap-3 rounded-md px-2 py-1.5 text-detail outline-none select-none [scroll-margin-block:0.5rem] data-highlighted:bg-accent"
									>
										<item.icon aria-hidden className="text-muted-foreground size-4 shrink-0 [stroke-width:var(--books-icon-stroke-fine)]" />
										<span className="min-w-0 flex-1">
											<span className={cn('block truncate', item.more ? 'text-muted-foreground' : 'font-medium')}>{item.label}</span>
											{item.detail ? <span className="text-muted-foreground block truncate text-caption">{item.detail}</span> : null}
										</span>
										{item.aside ? <span className="text-muted-foreground tabular shrink-0 text-caption">{item.aside}</span> : null}
									</Autocomplete.Item>
								)}
							</Autocomplete.Collection>
						</Autocomplete.Group>
					)}
				</Autocomplete.List>
			</div>
			<div className="text-muted-foreground flex items-center gap-4 border-t-thin px-4 py-2 text-caption">
				<span id={hintId} className="sr-only">
					The arrow keys move through the results, Enter opens one, and Escape closes the search.
				</span>
				<span aria-hidden className="flex items-center gap-1.5">
					<kbd className="bg-muted rounded-sm px-1 font-sans">↑</kbd>
					<kbd className="bg-muted rounded-sm px-1 font-sans">↓</kbd>
					Move
				</span>
				<span aria-hidden className="flex items-center gap-1.5">
					<kbd className="bg-muted rounded-sm px-1 font-sans">Enter</kbd>
					Open
				</span>
				<span aria-hidden className="flex items-center gap-1.5">
					<kbd className="bg-muted rounded-sm px-1 font-sans">Esc</kbd>
					Close
				</span>
				{searching ? <span className="ml-auto">Searching…</span> : null}
			</div>
		</Autocomplete.Root>
	)
}
