import { Check, ChevronDown, ChevronUp, Copy, Search, X } from 'lucide-react'
import { type ComponentProps, type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import type { Settlement } from '../lib/api'
import type { Books } from '../lib/books'
import { cn } from '../lib/format'

export const iconButton =
	'text-muted-foreground hover:text-foreground hover:bg-accent grid size-7 shrink-0 place-items-center rounded-md disabled:opacity-30 disabled:hover:bg-clear'
export const secondaryButton = 'hover:bg-accent inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-detail font-medium'
export const primaryButton = 'bg-foreground text-card inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-detail font-medium disabled:opacity-50'
export const inputClass = 'bg-card h-8 min-w-0 rounded-md border border-input px-2.5 text-detail'

/** A person who closes the passkey prompt of the browser sees no error. */
export function errorText(error: unknown) {
	if (error instanceof Error && ['NotAllowedError', 'AbortError'].includes(error.name)) return null
	return error instanceof Error ? error.message : 'The Ledger could not save this. Try again.'
}

/** The bar of a details panel: previous/next row navigation, next row label, and close. */
export function PanelBar({
	onPrevious,
	onNext,
	next,
	onClose,
	children,
}: {
	onPrevious?: (() => void) | null
	onNext?: (() => void) | null
	next?: string | null
	onClose: () => void
	children?: ReactNode
}) {
	return (
		<header className="bg-card sticky top-0 z-10 flex h-11 shrink-0 items-center gap-1 border-b px-3 sm:px-5">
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

/** Right-hand scrollable detail pane with sticky PanelBar and loading/error fallback. */
export function DetailPanel({
	label,
	bar,
	onClose,
	onPrevious,
	onNext,
	next,
	error,
	loaded,
	children,
}: {
	label: string
	bar?: ReactNode
	onClose: () => void
	onPrevious?: (() => void) | null
	onNext?: (() => void) | null
	next?: string | null
	error?: Error | null
	loaded: boolean
	children: ReactNode
}) {
	return (
		<aside aria-label={label} className="flex min-h-0 flex-1 flex-col">
			<div className="scroll-thin relative min-h-0 flex-1 overflow-y-auto">
				<PanelBar onClose={onClose} onPrevious={onPrevious} onNext={onNext} next={next}>
					{bar}
				</PanelBar>
				{loaded ? children : <PanelLoading error={error} />}
			</div>
		</aside>
	)
}

/** The title block of a details panel: kicker, optional status pill, title, and optional right-aligned amount. */
export function Heading({ kicker, title, amount, status }: { kicker: ReactNode; title: string; amount?: string; status?: ReactNode }) {
	return (
		<div className="flex items-start gap-4 px-4 pt-5 pb-5 sm:px-6">
			<div className="min-w-0 flex-1">
				<p className="text-muted-foreground flex items-center gap-2 text-xs">
					{kicker}
					{status}
				</p>
				<h2 className="mt-1 text-lg leading-snug font-semibold break-words">{title}</h2>
			</div>
			{amount ? <p className="tabular-nums shrink-0 pt-4 text-lg font-semibold">{amount}</p> : null}
		</div>
	)
}

export type Fact = [label: string, value: ReactNode]

/** Label/value rows in a details panel. Falsy entries are skipped cleanly. */
export function Facts({ facts }: { facts: (Fact | false | null | undefined | '' | 0)[] }) {
	return (
		<dl className="grid grid-cols-[minmax(7rem,max-content)_1fr] gap-x-6 gap-y-2 text-detail">
			{facts.filter((item): item is Fact => Boolean(item)).map(([label, value]) => (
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
		<section aria-label={title} className={cn('border-t px-4 py-5 sm:px-6', className)}>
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

export function Pill({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<span className={cn('inline-flex h-5 items-center rounded-pill border px-2 text-caption leading-single font-medium whitespace-nowrap', className)}>
			{children}
		</span>
	)
}

const STATUS: Record<string, { label: string; className: string }> = {
	draft: { label: 'Draft', className: 'border-dashed text-muted-foreground' },
	open: { label: 'Open', className: 'border-foreground' },
	partial: { label: 'Part paid', className: 'border-foreground' },
	settled: { label: 'Paid', className: 'bg-foreground text-card border-foreground' },
	void: { label: 'Void', className: 'text-muted-foreground line-through' },
}

/** The status of an Invoice or a Bill: a draft, void, or how much of it is paid. */
export function StatusPill({ status, settlement }: { status: string; settlement: Settlement }) {
	const key = status === 'draft' || status === 'void' ? status : (settlement ?? 'open')
	const { label, className } = STATUS[key] ?? STATUS.open!
	return <Pill className={className}>{label}</Pill>
}

/** Dimension/value chips shown under Journal, Invoice, and Bill lines. */
export function CodingBadges({ books, coding }: { books: Books; coding: Record<string, string> }) {
	const entries = Object.entries(coding)
	if (!entries.length) return null
	return (
		<span className="mt-1 flex flex-wrap gap-1">
			{entries.map(([dimension, value]) => (
				<span key={dimension} className="bg-muted inline-flex max-w-full items-center gap-1 truncate rounded-sm px-1.5 py-0.5 text-caption">
					<span className="text-muted-foreground">{books.dimensionName(dimension)}</span>
					{value}
				</span>
			))}
		</span>
	)
}

export type RadioChoice<T extends string> = { value: T; label: string; detail: string; badge?: string }

/** Stacked bordered radio group used in Settings and Email configuration. */
export function RadioList<T extends string>({
	labelledBy,
	choices,
	value,
	disabled = false,
	onChange,
}: {
	labelledBy: string
	choices: RadioChoice<T>[]
	value: T
	disabled?: boolean
	onChange: (value: T) => void
}) {
	return (
		<div role="radiogroup" aria-labelledby={labelledBy} className="mt-4 flex flex-col overflow-hidden rounded-lg border">
			{choices.map((choice) => {
				const checked = value === choice.value
				return (
					<button
						key={choice.value}
						type="button"
						role="radio"
						aria-checked={checked}
						disabled={disabled}
						onClick={() => !checked && onChange(choice.value)}
						className={cn(
							'flex items-start gap-3 border-b px-4 py-3 text-left last:border-b-0 disabled:cursor-default',
							checked ? 'bg-selection' : !disabled && 'hover:bg-muted',
						)}
					>
						<span className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-pill border', checked && 'border-foreground bg-foreground text-card')}>
							{checked ? <Check className="size-3 [stroke-width:var(--books-icon-stroke-bold)]" /> : null}
						</span>
						<span className="min-w-0">
							<span className="block text-sm font-medium">
								{choice.label}
								{choice.badge ? <span className="text-muted-foreground ml-1.5 text-xs font-normal">{choice.badge}</span> : null}
							</span>
							<span className="text-muted-foreground block text-detail">{choice.detail}</span>
						</span>
					</button>
				)
			})}
		</div>
	)
}

/** Progress bar supporting determinate (0..1) and indeterminate (null) states. */
export function ProgressBar({ value, label, className }: { value: number | null; label: string; className?: string }) {
	const pct = value === null ? null : Math.min(1, Math.max(0, value))
	return (
		<div
			role="progressbar"
			aria-label={label}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={pct === null ? undefined : Math.round(pct * 100)}
			className={cn('bg-muted h-1.5 w-full overflow-hidden rounded-full', className)}
		>
			<div
				className={cn('bg-foreground h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none', pct === null && 'w-1/3 animate-pulse')}
				style={pct === null ? undefined : { width: `${pct * 100}%` }}
			/>
		</div>
	)
}

/** Read-only monospaced field with one-click copy and live feedback. */
export function CopyField({ id, label, value, copiedMessage = 'Copied.' }: { id?: string; label: string; value: string; copiedMessage?: string }) {
	const [status, setStatus] = useState<'copied' | 'failed' | null>(null)
	return (
		<>
			<div className="mt-2 flex items-center gap-2">
				<input
					id={id}
					aria-label={id ? undefined : label}
					readOnly
					value={value}
					onFocus={(event) => event.target.select()}
					className={`${inputClass} flex-1 font-mono text-xs`}
				/>
				<button
					type="button"
					className={secondaryButton}
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(value)
							setStatus('copied')
						} catch {
							setStatus('failed')
						}
					}}
				>
					{status === 'copied' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
					{status === 'copied' ? 'Copied' : 'Copy'}
				</button>
			</div>
			<p role="status" className={status === 'failed' ? 'text-destructive mt-1 text-xs' : 'sr-only'}>
				{status === 'copied' ? copiedMessage : status === 'failed' ? `Select the ${label.toLowerCase()} to copy it manually.` : null}
			</p>
		</>
	)
}

/** Borderless search row with leading icon, clear button, and trailing slot for list controls. */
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
	children?: ReactNode
}) {
	return (
		<div className="bg-card flex shrink-0 items-center gap-2 border-b pr-4 pl-4 sm:pr-6 sm:pl-6">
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
