import type { ReactNode } from 'react'
import { Navigate, NavLink, useParams } from 'react-router'
import { cn } from '../lib/format'
import { Layout } from './AppShell'

export type PageTab = {
	/** The last part of the path of the tab, such as `access` in /settings/access. */
	id: string
	label: string
	/** A number after the label, such as the files that wait for a link. */
	count?: number
	content: ReactNode
}

/**
 * A page of several parts, one tab at a time, with the tabs under the header
 * as the views of the Ledger. The path names the open tab, so a link opens it,
 * and the first tab opens with the bare path of the page.
 */
export function TabbedPage({ title, path, tabs, width = 'max-w-2xl', actions }: { title: string; path: string; tabs: PageTab[]; width?: string; actions?: ReactNode }) {
	const { tab: id } = useParams()
	const first = tabs[0]!
	const open = id ? tabs.find((tab) => tab.id === id) : first
	// A tab that this person does not have, or no longer has, opens the first one.
	if (!open) return <Navigate to={path} replace />
	return (
		<Layout title={title} titleTo={path} crumbs={open === first ? [] : [{ label: open.label }]} actions={actions}>
			<nav aria-label={title} className="flex shrink-0 gap-5 overflow-x-auto overflow-y-hidden border-b-thin px-4 whitespace-nowrap [scrollbar-width:none] sm:px-6">
				{tabs.map((tab) => (
					<NavLink
						key={tab.id}
						to={tab === first ? path : `${path}/${tab.id}`}
						end
						replace
						className={cn(
							'-mb-(--books-border-width) flex h-10 shrink-0 items-center gap-1.5 border-b-emphasis text-detail transition-colors',
							tab === open ? 'border-foreground text-foreground font-medium' : 'text-muted-foreground hover:text-foreground border-clear',
						)}
					>
						{tab.label}
						{tab.count ? <span className="text-muted-foreground tabular text-caption font-normal">{tab.count.toLocaleString()}</span> : null}
					</NavLink>
				))}
			</nav>
			<PageScroll width={width}>{open.content}</PageScroll>
		</Layout>
	)
}

/**
 * The scroll of a page of sections. It holds the elements that it places, such
 * as the hidden status of a prompt, so none of them makes the window scroll.
 */
export function PageScroll({ width = 'max-w-2xl', children }: { width?: string; children: ReactNode }) {
	return (
		<div className="scroll-thin relative min-h-0 flex-1 overflow-y-auto">
			<div className={cn('mx-auto flex flex-col gap-10 px-4 py-8 sm:px-6', width)}>{children}</div>
		</div>
	)
}
