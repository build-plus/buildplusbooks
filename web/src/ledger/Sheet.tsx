import { useVirtualizer } from '@tanstack/react-virtual'
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { cn } from '../lib/format'
import type { Column } from './model'

type Cell = { row: number; col: number }
type Range = { anchor: Cell; focus: Cell }

const ROW = 36
const HEAD = 34
/** The header and the totals stick to the top of the scroll box. */
const STICKY = HEAD * 2

const bounds = ({ anchor, focus }: Range) => ({
	top: Math.min(anchor.row, focus.row),
	bottom: Math.max(anchor.row, focus.row),
	left: Math.min(anchor.col, focus.col),
	right: Math.max(anchor.col, focus.col),
})

const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const oneLine = (text: string) => text.replace(/[\t\r\n]+/g, ' ')

/**
 * The rows of a view as a read-only spreadsheet. Only the rows in sight
 * render, and the next page reads before the scroll reaches it.
 *
 * A click selects a cell; a drag, Shift with a click, or Shift with an arrow
 * selects a range; a click on a header selects its column; ⌘A selects each
 * loaded cell. The arrows, Home, End, Page Up, and Page Down move the active
 * cell, and ⌘ with an arrow goes to the edge. Enter, Space, or a double click
 * opens the details of the row, and Escape closes them. ⌘C copies the range as
 * tab-separated text and as a table, so it pastes into a spreadsheet. The
 * status bar shows the text of the active cell and the sum of the amounts of
 * the range.
 */
export function Sheet<Row>({
	label,
	rows,
	rowId,
	columns,
	total,
	totals,
	renderCell,
	copyText,
	amount,
	formatAmount,
	selectedId,
	onOpen,
	onActiveRow,
	onClose,
	hasMore,
	loadMore,
	status,
	empty,
}: {
	label: string
	rows: Row[]
	rowId: (row: Row) => string
	columns: Column[]
	/** The count of the rows of the view, with the rows that have not arrived. */
	total: number | null
	/** The cells of the totals row, by column. */
	totals: Partial<Record<string, ReactNode>>
	renderCell: (row: Row, column: Column, index: number) => ReactNode
	copyText: (row: Row, column: Column) => string
	amount: (row: Row, column: Column) => bigint | null
	formatAmount: (amount: bigint) => string
	/** The row whose details are open. */
	selectedId: string | null
	onOpen: (id: string) => void
	/** The viewer moved the active cell to another row. */
	onActiveRow: (id: string) => void
	onClose: () => void
	hasMore: boolean
	loadMore: () => void
	/** What the status bar says first, such as the count of the rows. */
	status: ReactNode
	/** What shows in place of the rows when there are none. */
	empty: ReactNode | null
}) {
	const scroller = useRef<HTMLDivElement>(null)
	const grid = useRef<HTMLDivElement>(null)
	const header = useRef<HTMLDivElement>(null)
	const prefix = useId()
	const [range, setRange] = useState<Range | null>(null)
	const [note, setNote] = useState<string | null>(null)
	const dragging = useRef(false)
	const template = columns.map((column) => column.width).join(' ')
	// The amount columns at the end stay in sight while the sheet scrolls to the side, as frozen columns.
	const pinnedRight = new Map<number, number>()
	for (let col = columns.length - 1, right = 0; col >= 0 && columns[col]!.money; col--) {
		pinnedRight.set(col, right)
		right += parseFloat(columns[col]!.width)
	}
	const firstPinned = Math.min(...pinnedRight.keys())
	const pin = (col: number) =>
		pinnedRight.has(col)
			? { className: cn('sticky z-[5]', col === firstPinned && 'border-l border-l-border'), style: { right: `${pinnedRight.get(col)}rem` } }
			: null
	const lastRow = rows.length - 1
	const lastCol = columns.length - 1

	const virtualizer = useVirtualizer({
		count: rows.length + (hasMore ? 1 : 0),
		getScrollElement: () => scroller.current,
		estimateSize: () => ROW,
		overscan: 12,
		scrollMargin: STICKY,
	})
	const items = virtualizer.getVirtualItems()

	// The next page reads while the last rows come in sight.
	const lastInSight = items.at(-1)?.index ?? 0
	useEffect(() => {
		if (hasMore && lastInSight >= rows.length - 25) loadMore()
	}, [hasMore, lastInSight, rows.length, loadMore])

	// A range keeps to the rows and the columns that the view has.
	const clamp = (cell: Cell): Cell => ({
		row: Math.max(0, Math.min(cell.row, lastRow)),
		col: Math.max(0, Math.min(cell.col, lastCol)),
	})
	const shown = range && rows.length && columns.length ? { anchor: clamp(range.anchor), focus: clamp(range.focus) } : null
	const box = shown && bounds(shown)

	const scrollTo = (cell: Cell) => {
		const element = scroller.current
		if (!element) return
		const top = cell.row * ROW
		const height = element.clientHeight - STICKY
		if (top < element.scrollTop) element.scrollTop = top
		else if (top + ROW > element.scrollTop + height) element.scrollTop = top + ROW - height
		const heads = [...(header.current?.children ?? [])] as HTMLElement[]
		const head = heads[cell.col]
		if (head && !pinnedRight.has(cell.col)) {
			const covered = [...pinnedRight.keys()].reduce((sum, col) => sum + (heads[col]?.offsetWidth ?? 0), 0)
			if (head.offsetLeft < element.scrollLeft) element.scrollLeft = head.offsetLeft
			else if (head.offsetLeft + head.offsetWidth > element.scrollLeft + element.clientWidth - covered)
				element.scrollLeft = head.offsetLeft + head.offsetWidth - element.clientWidth + covered
		}
	}

	// A row that opens from outside the sheet, such as the next row of the details, becomes the active row.
	const synced = useRef<string | null>(null)
	useLayoutEffect(() => {
		if (!selectedId || synced.current === selectedId) return
		const index = rows.findIndex((row) => rowId(row) === selectedId)
		if (index < 0) return
		synced.current = selectedId
		setRange((current) => {
			if (current && current.anchor.row === index && current.focus.row === index) return current
			const col = current?.anchor.col ?? 0
			return { anchor: { row: index, col }, focus: { row: index, col } }
		})
		scrollTo({ row: index, col: range?.anchor.col ?? 0 })
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selectedId, rows])

	useEffect(() => {
		const end = () => (dragging.current = false)
		window.addEventListener('mouseup', end)
		return () => window.removeEventListener('mouseup', end)
	}, [])

	useEffect(() => {
		if (!note) return
		const timer = setTimeout(() => setNote(null), 2400)
		return () => clearTimeout(timer)
	}, [note])

	const move = (next: Range, follow = true) => {
		setRange(next)
		scrollTo(next.focus)
		const row = rows[next.anchor.row]
		if (follow && row && next.anchor.row === next.focus.row) onActiveRow(rowId(row))
	}

	const cellOf = (target: EventTarget | null): Cell | null => {
		const element = (target as HTMLElement | null)?.closest<HTMLElement>('[data-cell]')
		if (!element) return null
		const [row, col] = element.dataset.cell!.split(':').map(Number)
		return { row: row!, col: col! }
	}

	/** The range as lines of text, and as a table that keeps its cells in a paste. */
	const copied = () => {
		if (!box) return null
		const lines: string[][] = []
		for (let index = box.top; index <= box.bottom; index++) {
			const row = rows[index]
			if (row) lines.push(columns.slice(box.left, box.right + 1).map((column) => oneLine(copyText(row, column))))
		}
		return {
			count: lines.length * (box.right - box.left + 1),
			text: lines.map((line) => line.join('\t')).join('\n'),
			html: `<table>${lines.map((line) => `<tr>${line.map((text) => `<td>${escapeHtml(text)}</td>`).join('')}</tr>`).join('')}</table>`,
		}
	}

	// A copy event goes to the focused element in some browsers and to the body in others.
	const copyRef = useRef<(event: ClipboardEvent) => boolean>(() => false)
	copyRef.current = (event) => {
		const data = copied()
		if (!data || !event.clipboardData) return false
		event.preventDefault()
		event.clipboardData.setData('text/plain', data.text)
		event.clipboardData.setData('text/html', data.html)
		setNote(`Copied ${data.count === 1 ? '1 cell' : `${data.count} cells`}`)
		return true
	}
	const copiedByEvent = useRef(false)
	useEffect(() => {
		const onCopy = (event: ClipboardEvent) => {
			if (document.activeElement !== grid.current) return
			copiedByEvent.current = copyRef.current(event)
		}
		const onPaste = (event: ClipboardEvent) => {
			if (document.activeElement !== grid.current) return
			event.preventDefault()
			setNote('The Ledger is read-only. Your agent changes the Books.')
		}
		document.addEventListener('copy', onCopy)
		document.addEventListener('paste', onPaste)
		return () => {
			document.removeEventListener('copy', onCopy)
			document.removeEventListener('paste', onPaste)
		}
	}, [])

	const onKeyDown = (event: React.KeyboardEvent) => {
		if (event.target !== grid.current || !rows.length) return
		const command = event.metaKey || event.ctrlKey
		const current = shown ?? { anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } }
		if (command && event.key.toLowerCase() === 'c') {
			// Safari sends no copy event with no text selected, so the Clipboard API copies.
			copiedByEvent.current = false
			setTimeout(() => {
				if (copiedByEvent.current) return
				const data = copied()
				if (!data) return
				const write = typeof ClipboardItem === 'undefined'
					? navigator.clipboard.writeText(data.text)
					: navigator.clipboard.write([new ClipboardItem({
						'text/plain': new Blob([data.text], { type: 'text/plain' }),
						'text/html': new Blob([data.html], { type: 'text/html' }),
					})])
				write.then(
					() => setNote(`Copied ${data.count === 1 ? '1 cell' : `${data.count} cells`}`),
					() => setNote('The browser did not allow the copy.'),
				)
			})
			return
		}
		if (command && event.key.toLowerCase() === 'a') {
			event.preventDefault()
			return move({ anchor: { row: 0, col: 0 }, focus: { row: lastRow, col: lastCol } }, false)
		}
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault()
			const row = rows[current.anchor.row]
			if (row) onOpen(rowId(row))
			return
		}
		if (event.key === 'Escape') {
			const single = current.anchor.row === current.focus.row && current.anchor.col === current.focus.col
			if (!single) setRange({ anchor: current.anchor, focus: current.anchor })
			else if (selectedId) onClose()
			else return
			event.preventDefault()
			return
		}
		const from = event.shiftKey ? current.focus : current.anchor
		const page = Math.max(1, Math.floor(((scroller.current?.clientHeight ?? 400) - STICKY) / ROW) - 1)
		const targets: Record<string, Cell> = {
			ArrowUp: { row: command ? 0 : from.row - 1, col: from.col },
			ArrowDown: { row: command ? lastRow : from.row + 1, col: from.col },
			ArrowLeft: { row: from.row, col: command ? 0 : from.col - 1 },
			ArrowRight: { row: from.row, col: command ? lastCol : from.col + 1 },
			Home: command ? { row: 0, col: 0 } : { row: from.row, col: 0 },
			End: command ? { row: lastRow, col: lastCol } : { row: from.row, col: lastCol },
			PageUp: { row: from.row - page, col: from.col },
			PageDown: { row: from.row + page, col: from.col },
		}
		const target = targets[event.key]
		if (!target) return
		event.preventDefault()
		const cell = clamp(target)
		move(event.shiftKey ? { anchor: current.anchor, focus: cell } : { anchor: cell, focus: cell })
	}

	// The status bar: the text of the active cell, and the count and the sum of the range.
	const active = shown && rows[shown.anchor.row] !== undefined ? { row: rows[shown.anchor.row]!, column: columns[shown.anchor.col]! } : null
	let selection: ReactNode = null
	if (box && (box.bottom > box.top || box.right > box.left)) {
		let count = 0
		let sum = 0n
		let amounts = 0
		for (let index = box.top; index <= box.bottom; index++) {
			const row = rows[index]
			if (!row) continue
			for (const column of columns.slice(box.left, box.right + 1)) {
				if (copyText(row, column) !== '') count++
				const value = column.money ? amount(row, column) : null
				if (value !== null && column.id !== 'balance') {
					sum += value
					amounts++
				}
			}
		}
		selection = (
			<>
				{amounts ? (
					<>
						<span>
							Sum <b className="text-foreground font-medium">{formatAmount(sum)}</b>
						</span>
						<span>
							Average <b className="text-foreground font-medium">{formatAmount(sum / BigInt(amounts))}</b>
						</span>
					</>
				) : null}
				<span>
					Count <b className="text-foreground font-medium">{count}</b>
				</span>
			</>
		)
	}

	const activeId = shown && items.some((item) => item.index === shown.anchor.row) ? `${prefix}-${shown.anchor.row}-${shown.anchor.col}` : undefined

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div ref={scroller} className="scroll-thin relative min-h-0 flex-1 overflow-auto overscroll-contain">
				<div
					ref={grid}
					role="grid"
					aria-label={label}
					aria-rowcount={total === null ? -1 : total + 2}
					aria-colcount={columns.length}
					aria-multiselectable
					aria-activedescendant={activeId}
					tabIndex={0}
					onKeyDown={onKeyDown}
					onFocus={() => {
						if (!range && rows.length) setRange({ anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } })
					}}
					className="group/sheet w-full min-w-max outline-none select-none"
				>
					<div role="rowgroup" className="bg-card sticky top-0 z-20">
						<div ref={header} role="row" aria-rowindex={1} className="grid border-b text-[12px]" style={{ gridTemplateColumns: template, height: HEAD }}>
							{columns.map((column, col) => (
								<div
									key={column.id}
									role="columnheader"
									aria-colindex={col + 1}
									title={`Select the ${column.label} column`}
									onMouseDown={(event) => {
										if (event.button !== 0 || !rows.length) return
										event.preventDefault()
										grid.current?.focus({ preventScroll: true })
										setRange({ anchor: { row: 0, col }, focus: { row: lastRow, col } })
									}}
									style={pin(col)?.style}
									className={cn(
										'text-muted-foreground hover:bg-muted bg-card flex cursor-default items-center truncate border-r border-r-border/70 px-3 font-medium last:border-r-0',
										column.align === 'end' && 'justify-end',
										pin(col)?.className,
										box && col >= box.left && col <= box.right && 'text-foreground bg-muted',
									)}
								>
									{column.label}
								</div>
							))}
						</div>
						<div role="row" aria-rowindex={2} aria-label="Total of the rows" className="bg-muted grid border-b text-[13px] font-medium" style={{ gridTemplateColumns: template, height: HEAD }}>
							{columns.map((column, col) => (
								<div
									key={column.id}
									role="gridcell"
									style={pin(col)?.style}
									className={cn('tabular flex min-w-0 items-center truncate border-r border-r-border/70 px-3 last:border-r-0', column.align === 'end' && 'justify-end', pin(col) && 'bg-muted', pin(col)?.className)}
								>
									{totals[column.id]}
								</div>
							))}
						</div>
					</div>
					{empty && !rows.length ? (
						<div className="max-w-2xl">{empty}</div>
					) : (
						<div
							role="rowgroup"
							className="relative text-[13px]"
							style={{ height: (rows.length + (hasMore ? 1 : 0)) * ROW }}
							onMouseDown={(event) => {
								if (event.button !== 0 || (event.target as HTMLElement).closest('a, button')) return
								const cell = cellOf(event.target)
								if (!cell) return
								event.preventDefault()
								grid.current?.focus({ preventScroll: true })
								dragging.current = true
								if (event.shiftKey && shown) setRange({ anchor: shown.anchor, focus: cell })
								else move({ anchor: cell, focus: cell })
							}}
							onMouseOver={(event) => {
								if (!dragging.current || !shown) return
								const cell = cellOf(event.target)
								if (cell && (cell.row !== shown.focus.row || cell.col !== shown.focus.col)) setRange({ anchor: shown.anchor, focus: cell })
							}}
							onDoubleClick={(event) => {
								const cell = cellOf(event.target)
								const row = cell && rows[cell.row]
								if (row && !(event.target as HTMLElement).closest('a, button')) onOpen(rowId(row))
							}}
						>
							{items.map((item) => {
								const row = rows[item.index]
								if (!row)
									return (
										<div key="more" role="row" className="text-muted-foreground absolute inset-x-0 flex items-center px-3" style={{ height: ROW, transform: `translateY(${item.index * ROW}px)` }}>
											Reading more entries…
										</div>
									)
								const id = rowId(row)
								const selected = id === selectedId
								const inRows = box && item.index >= box.top && item.index <= box.bottom
								return (
									<div
										key={id}
										role="row"
										aria-rowindex={item.index + 3}
										aria-selected={selected || undefined}
										className={cn('group/row absolute inset-x-0 grid border-b border-b-border/80', selected ? 'bg-selection' : 'bg-card hover:bg-muted')}
										style={{ gridTemplateColumns: template, height: ROW, transform: `translateY(${item.index * ROW}px)`, boxShadow: selected ? 'inset 3px 0 0 0 var(--color-foreground)' : undefined }}
									>
										{columns.map((column, col) => {
											const inRange = Boolean(inRows && col >= box.left && col <= box.right)
											const isActive = shown?.anchor.row === item.index && shown.anchor.col === col
											const pinned = pin(col)
											return (
												<div
													key={column.id}
													id={`${prefix}-${item.index}-${col}`}
													style={pinned?.style}
													role="gridcell"
													aria-colindex={col + 1}
													aria-selected={inRange}
													data-cell={`${item.index}:${col}`}
													className={cn(
														'relative flex min-w-0 cursor-cell items-center gap-1.5 border-r border-r-border/50 px-3 whitespace-nowrap last:border-r-0',
														column.align === 'end' && 'tabular justify-end',
														pinned && 'bg-inherit',
														pinned?.className,
														inRange && !isActive && 'bg-range',
														// The active cell is black while the sheet has the focus, and gray when it does not.
														isActive && !pinned && 'z-10',
														isActive && 'shadow-[inset_0_0_0_2px_var(--color-strong-border)] group-focus/sheet:shadow-[inset_0_0_0_2px_var(--color-ring)]',
													)}
												>
													{renderCell(row, column, item.index)}
												</div>
											)
										})}
									</div>
								)
							})}
						</div>
					)}
				</div>
			</div>
			<div className="bg-background text-muted-foreground flex h-8 shrink-0 items-center gap-4 border-t px-3 text-xs sm:px-4">
				<span className="shrink-0">{status}</span>
				{active ? (
					<span className="min-w-0 flex-1 truncate" title={copyText(active.row, active.column)}>
						<span className="text-muted-foreground">{active.column.label}</span>{' '}
						<span className="text-foreground">{copyText(active.row, active.column) || '—'}</span>
					</span>
				) : (
					<span className="min-w-0 flex-1 truncate">Click a cell, or press Tab, to move with the arrow keys. Enter opens a row.</span>
				)}
				<span role="status" className="flex shrink-0 items-center gap-4">
					{note ? <span className="text-foreground animate-fade-in">{note}</span> : selection}
				</span>
			</div>
		</div>
	)
}
