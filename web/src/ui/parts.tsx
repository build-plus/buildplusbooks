import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { Link } from 'react-router'
import type { Settlement } from '../lib/api'
import { cn } from '../lib/format'

export const iconButton =
	'text-muted-foreground hover:text-foreground hover:bg-accent grid size-7 shrink-0 place-items-center rounded-md disabled:opacity-30 disabled:hover:bg-clear'

/**
 * The bar of a details panel, as in the work bench of Build Plus: the row
 * before and after, the next row in words, and close. It sticks to the top of
 * the details.
 */
export function PanelBar({
	onPrevious,
	onNext,
	next,
	onClose,
	children,
}: {
	onPrevious?: (() => void) | null
	onNext?: (() => void) | null
	/** The next row in words. */
	next?: string | null
	onClose: () => void
	children?: ReactNode
}) {
	return (
		<header className="bg-card sticky top-0 z-10 flex h-11 shrink-0 items-center gap-1 border-b-thin px-3 sm:px-5">
			{onPrevious !== undefined ? (
				<>
					<button type="button" className={iconButton} aria-label="Previous row" title="Previous row (↑)" disabled={!onPrevious} onClick={() => onPrevious?.()}>
						<ChevronUp className="size-4" />
					</button>
					<button type="button" className={iconButton} aria-label="Next row" title="Next row (↓)" disabled={!onNext} onClick={() => onNext?.()}>
						<ChevronDown className="size-4" />
					</button>
					<button
						type="button"
						disabled={!onNext}
						onClick={() => onNext?.()}
						className="text-muted-foreground hover:text-foreground min-w-0 flex-1 truncate px-2 text-left text-xs disabled:invisible"
					>
						{next ? `Next: ${next}` : null}
					</button>
				</>
			) : (
				<span className="flex-1" />
			)}
			{children}
			<button type="button" className={cn(iconButton, '-mr-1')} aria-label="Close the details" title="Close (Esc)" onClick={onClose}>
				<X className="size-4" />
			</button>
		</header>
	)
}

/** A label and its value in the details of a row. */
export function Facts({ facts }: { facts: [label: string, value: ReactNode][] }) {
	return (
		<dl className="grid grid-cols-[minmax(7rem,max-content)_1fr] gap-x-6 gap-y-2 text-detail">
			{facts.map(([label, value]) => (
				<div key={label} className="contents">
					<dt className="text-muted-foreground">{label}</dt>
					<dd className="min-w-0 break-words">{value}</dd>
				</div>
			))}
		</dl>
	)
}

export function Section({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
	return (
		<section aria-label={title} className={cn('border-t-thin px-4 py-5 sm:px-6', className)}>
			<div className="mb-3 flex items-baseline gap-2">
				<h3 className="text-detail font-semibold">{title}</h3>
				{aside ? <span className="text-muted-foreground text-xs">{aside}</span> : null}
			</div>
			{children}
		</section>
	)
}

/** A link in the details of a row: plain text with an underline on hover. */
export function TextLink(props: ComponentProps<typeof Link>) {
	return <Link {...props} className={cn('decoration-strong-border underline underline-offset-link hover:decoration-current', props.className)} />
}

const STATUS: Record<string, { label: string; className: string }> = {
	draft: { label: 'Draft', className: 'border-style-dashed text-muted-foreground' },
	open: { label: 'Open', className: 'border-foreground' },
	partial: { label: 'Part paid', className: 'border-foreground' },
	settled: { label: 'Paid', className: 'bg-foreground text-card border-foreground' },
	void: { label: 'Void', className: 'text-muted-foreground line-through' },
}

/** The status of an Invoice or a Bill: a draft, void, or how much of it is paid. */
export function StatusPill({ status, settlement }: { status: string; settlement: Settlement }) {
	const key = status === 'draft' || status === 'void' ? status : (settlement ?? 'open')
	const { label, className } = STATUS[key] ?? STATUS.open!
	return <span className={cn('inline-flex h-5 items-center rounded-pill border-thin px-2 text-caption leading-single font-medium whitespace-nowrap', className)}>{label}</span>
}

/**
 * The search of a list, as the large search of Build Plus: a borderless row
 * the width of the list, with a large icon. Controls of the list, such as the
 * columns menu, sit at its end.
 */
export function SearchInput({
	value,
	onChange,
	placeholder,
	label,
	children,
}: {
	value: string
	onChange: (value: string) => void
	placeholder: string
	label: string
	/** Controls at the end of the row. */
	children?: ReactNode
}) {
	return (
		<div className="bg-card flex shrink-0 items-center gap-2 border-b-thin pr-4 pl-4 sm:pr-6 sm:pl-6">
			<label className="relative flex min-w-0 flex-1 items-center">
				<Search aria-hidden className="text-muted-foreground pointer-events-none absolute left-0 size-5 [stroke-width:var(--books-icon-stroke-fine)]" />
				<span className="sr-only">{label}</span>
				<input
					type="search"
					value={value}
					onChange={(event) => onChange(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === 'Escape' && value) {
							event.stopPropagation()
							onChange('')
						}
					}}
					placeholder={placeholder}
					autoComplete="off"
					data-1p-ignore
					data-lpignore="true"
					className="placeholder:text-muted-foreground w-full min-w-0 bg-clear py-4 pr-8 pl-8 text-lg outline-none focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"
				/>
				{value ? (
					<button type="button" aria-label="Clear the search" onClick={() => onChange('')} className="text-muted-foreground hover:text-foreground absolute right-0 grid size-7 place-items-center rounded-md">
						<X className="size-4" />
					</button>
				) : null}
			</label>
			{children}
		</div>
	)
}

export function EmptyState({ children, action }: { children: ReactNode; action?: ReactNode }) {
	return (
		<div className="mx-4 my-10 flex flex-col items-start gap-3 rounded-lg border-thin border-style-dashed px-5 py-6 text-sm sm:mx-6">
			<p className="text-muted-foreground">{children}</p>
			{action}
		</div>
	)
}

export const secondaryButton = 'hover:bg-accent inline-flex h-8 items-center gap-1.5 rounded-md border-thin px-3 text-detail font-medium'

export function PanelLoading({ error }: { error?: Error | null }) {
	if (error)
		return (
			<p role="alert" className="text-destructive px-4 py-6 text-sm sm:px-6">
				{error.message}
			</p>
		)
	return (
		<div role="status" aria-label="Reading the details" className="flex flex-col gap-3 px-4 py-6 sm:px-6">
			{[60, 40, 80, 70, 50].map((width, index) => (
				<div key={index} className="bg-muted h-3.5 animate-pulse rounded-sm" style={{ width: `${width}%` }} />
			))}
		</div>
	)
}
