import { BookOpen, ClipboardCheck, Download, FileText, LogOut, PanelLeft, Paperclip, ReceiptText, Settings, Users, X } from 'lucide-react'
import { createContext, Fragment, type ReactNode, use, useEffect, useState } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router'
import { useBooks } from '../lib/books'
import { cn } from '../lib/format'
import { useDesktop, useStoredState } from '../lib/hooks'
import { FeedbackDialog, FeedbackTrigger } from './FeedbackDialog'
import { VersionNotice } from './VersionNotice'

type NavItem = { to: string; label: string; icon: typeof BookOpen; end?: boolean }

/** The records of the Books, then the pages that keep, export, check, and set them up. */
const NAV: NavItem[][] = [
	[
		{ to: '/', label: 'Ledger', icon: BookOpen, end: true },
		{ to: '/invoices', label: 'Invoices', icon: FileText },
		{ to: '/payables', label: 'Payables', icon: ReceiptText },
		{ to: '/contacts', label: 'Contacts', icon: Users },
	],
	[
		{ to: '/documents', label: 'Documents', icon: Paperclip },
		{ to: '/exports', label: 'Exports', icon: Download },
		{ to: '/scenarios', label: 'Scenarios', icon: ClipboardCheck },
		{ to: '/settings', label: 'Settings', icon: Settings },
	],
]

const ROLE_LABEL = { viewer: 'Viewer', bookkeeper: 'Bookkeeper', accountant: 'Accountant', owner: 'Owner' } as const

type SidebarState = { collapsed: boolean; toggle: () => void }
const SidebarContext = createContext<SidebarState>({ collapsed: false, toggle: () => {} })

/**
 * The frame of each page: a sidebar with the pages of the Books, which
 * collapses on a wide screen and slides over the page on a narrow one, and
 * the page beside it.
 */
export function AppShell() {
	const desktop = useDesktop()
	const [collapsed, setCollapsed] = useStoredState('ledger:sidebar-collapsed', (value) => value === true)
	const [drawer, setDrawer] = useState(false)
	const location = useLocation()
	// A move to another page closes the sidebar that covers the page.
	useEffect(() => setDrawer(false), [location.pathname])

	const toggle = () => (desktop ? setCollapsed((current) => !current) : setDrawer((current) => !current))
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') {
				event.preventDefault()
				if (window.matchMedia('(min-width: 768px)').matches) setCollapsed((current) => !current)
				else setDrawer((current) => !current)
			}
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [setCollapsed])

	return (
		<FeedbackDialog>
			<SidebarContext value={{ collapsed: desktop ? collapsed : !drawer, toggle }}>
				{/* The shell clips what its pages place, so the window itself never scrolls. */}
				<div className="flex h-full min-h-0 overflow-clip">
					{desktop ? (
						<div
							data-collapsed={collapsed || undefined}
							inert={collapsed}
							className="w-60 shrink-0 overflow-hidden transition-[width] duration-200 ease-out data-collapsed:w-0 motion-reduce:transition-none"
						>
							<Sidebar className="w-60" />
						</div>
					) : drawer ? (
						<div className="fixed inset-0 z-50 flex">
							<button type="button" aria-label="Close the menu" className="absolute inset-0 bg-foreground/20 animate-fade-in" onClick={() => setDrawer(false)} />
							<Sidebar className="relative w-64 shadow-xl" onClose={() => setDrawer(false)} />
						</div>
					) : null}
					<div className="bg-card flex min-w-0 flex-1 flex-col border-l-thin md:shadow-sidebar">
						<Outlet />
					</div>
				</div>
			</SidebarContext>
		</FeedbackDialog>
	)
}

function Sidebar({ className, onClose }: { className?: string; onClose?: () => void }) {
	const books = useBooks()
	return (
		<nav aria-label="Books" className={cn('bg-background flex h-full flex-col', className)}>
			<div className="flex h-14 shrink-0 items-center gap-2.5 px-4">
				<span aria-hidden className="bg-foreground text-card grid size-7 shrink-0 place-items-center rounded-md text-detail font-semibold">
					{books.books.name.trim().charAt(0).toUpperCase()}
				</span>
				<div className="min-w-0 flex-1 leading-tight">
					<p className="truncate text-sm font-semibold">{books.books.name}</p>
					<p className="text-muted-foreground truncate text-xs" title={`${books.viewer}, ${books.role}`}>
						{books.viewer} · {ROLE_LABEL[books.role]}
					</p>
				</div>
				{onClose ? (
					<button type="button" onClick={onClose} aria-label="Close the menu" className="hover:bg-accent -mr-1 grid size-8 place-items-center rounded-md">
						<X className="size-4" />
					</button>
				) : null}
			</div>
			<div className="scroll-thin flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-2 pt-2 pb-4">
				{NAV.map((group, index) => (
					<ul key={index} className="flex flex-col gap-0.5">
						{group.map(({ to, label, icon: Icon, end = false }) => (
							<li key={to}>
								<NavLink
									to={to}
									end={end}
									className={({ isActive }) =>
										cn(
											'flex h-8 items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors',
											isActive ? 'bg-accent text-foreground font-medium' : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
										)
									}
								>
									<Icon className="size-4 shrink-0 [stroke-width:var(--books-icon-stroke-fine)]" />
									{label}
								</NavLink>
							</li>
						))}
					</ul>
				))}
			</div>
			<div className="shrink-0 space-y-2 border-t-thin px-4 py-3">
				<VersionNotice />
				<FeedbackTrigger />
				<form method="post" action="/ledger/logout">
					<button type="submit" className="text-muted-foreground hover:text-foreground -mx-1 flex items-center gap-2 rounded-sm px-1 py-0.5 text-xs">
						<LogOut className="size-3.5" />
						Sign out
					</button>
				</form>
			</div>
		</nav>
	)
}

export type Crumb = { label: ReactNode; to?: string }

/**
 * The header of a page, as in the Layout of Build Plus: the button of the
 * sidebar, the name of the page, and its breadcrumbs. The page fills the rest.
 */
export function Layout({
	title,
	titleTo,
	crumbs = [],
	actions,
	children,
}: {
	title: string
	/** Where the name of the page goes while a crumb shows: the page with nothing open. */
	titleTo?: string
	crumbs?: Crumb[]
	actions?: ReactNode
	children: ReactNode
}) {
	const { toggle, collapsed } = use(SidebarContext)
	useEffect(() => {
		document.title = [crumbs.at(-1)?.label, title].filter((part) => typeof part === 'string').join(' · ') || 'Ledger'
	})
	return (
		<div className="flex h-full min-h-0 w-full flex-col">
			<header className="bg-card flex h-14 w-full shrink-0 items-center gap-3 border-b-thin px-4 sm:gap-4 sm:px-6">
				<button
					type="button"
					onClick={toggle}
					aria-label={collapsed ? 'Show the sidebar' : 'Hide the sidebar'}
					title={`${collapsed ? 'Show' : 'Hide'} the sidebar (⌘B)`}
					className="hover:bg-accent text-muted-foreground hover:text-foreground -ml-1.5 grid size-8 shrink-0 place-items-center rounded-md"
				>
					<PanelLeft className="size-4 [stroke-width:var(--books-icon-stroke-fine)]" />
				</button>
				<span aria-hidden className="bg-border hidden h-4 w-(--books-border-width) sm:block" />
				<nav aria-label="Breadcrumbs" className="min-w-0 flex-1">
					<ol className="flex min-w-0 items-center gap-2.5 overflow-hidden whitespace-nowrap text-sm">
						<li className="shrink-0 font-semibold">
							<h1>
								{crumbs.length && titleTo ? (
									<Link to={titleTo} className="hover:underline">
										{title}
									</Link>
								) : (
									title
								)}
							</h1>
						</li>
						{crumbs.map((crumb, index) => (
							<Fragment key={index}>
								<li aria-hidden className="text-muted-foreground shrink-0">
									/
								</li>
								<li className="min-w-0 truncate">
									{crumb.to && index < crumbs.length - 1 ? (
										<Link to={crumb.to} className="text-muted-foreground hover:text-foreground">
											{crumb.label}
										</Link>
									) : (
										<span aria-current={index === crumbs.length - 1 ? 'page' : undefined}>{crumb.label}</span>
									)}
								</li>
							</Fragment>
						))}
					</ol>
				</nav>
				{actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
			</header>
			<main className="relative flex min-h-0 w-full flex-1 flex-col overflow-clip">{children}</main>
		</div>
	)
}
