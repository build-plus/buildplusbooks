import { ArrowLeft } from 'lucide-react'
import type { ReactNode } from 'react'
import { Group, type Layout, Panel, Separator } from 'react-resizable-panels'
import { useDesktop } from '../lib/hooks'

const readLayout = (key: string): Layout | undefined => {
	try {
		const saved = JSON.parse(localStorage.getItem(`ledger:layout:${key}`) ?? 'null') as unknown
		return saved && typeof saved === 'object' ? (saved as Layout) : undefined
	} catch {
		return undefined
	}
}

/**
 * A list and the details of its open row, as the ResponsiveTwoColumn of Build
 * Plus: side by side with a handle that resizes them and keeps the size, and
 * on a narrow screen one at a time, with a way back to the list. The list
 * stays mounted while details open and close, so it keeps its scroll and its
 * selection.
 */
export function TwoColumn({
	layoutKey,
	list,
	detail,
	onBack,
	backLabel = 'Back',
}: {
	layoutKey: string
	list: ReactNode
	/** The details of the open row, or null when no row is open. */
	detail: ReactNode | null
	onBack: () => void
	backLabel?: string
}) {
	const desktop = useDesktop()
	const ids = { list: `${layoutKey}-list`, detail: `${layoutKey}-detail` }
	if (!desktop) {
		return (
			<>
				<div className={detail ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>{list}</div>
				{detail ? (
					<div className="flex min-h-0 flex-1 flex-col">
						<button type="button" onClick={onBack} className="hover:bg-accent mt-2 ml-2 flex w-fit items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium">
							<ArrowLeft className="size-4" />
							{backLabel}
						</button>
						{detail}
					</div>
				) : null}
			</>
		)
	}
	return (
		<Group
			orientation="horizontal"
			className="min-h-0 flex-1"
			defaultLayout={readLayout(layoutKey)}
			resizeTargetMinimumSize={{ fine: 8, coarse: 24 }}
			onLayoutChanged={(layout) => {
				if (!layout[ids.detail]) return
				try {
					localStorage.setItem(`ledger:layout:${layoutKey}`, JSON.stringify(layout))
				} catch {
					// The sizes do not depend on browser storage.
				}
			}}
		>
			<Panel id={ids.list} minSize="35" className="flex min-h-0 min-w-0 flex-col">
				{list}
			</Panel>
			{detail ? (
				<>
					<Separator
						aria-label="Resize the details"
						className="bg-border hover:bg-foreground focus-visible:bg-foreground data-[separator=active]:bg-foreground relative z-10 w-(--books-border-width) outline-none after:absolute after:inset-y-0 after:-inset-x-1"
					/>
					<Panel id={ids.detail} defaultSize="40" minSize="25" maxSize="65" className="bg-card flex min-h-0 min-w-0 flex-col">
						{detail}
					</Panel>
				</>
			) : null}
		</Group>
	)
}
