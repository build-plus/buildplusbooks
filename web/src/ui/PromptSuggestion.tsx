import { Tooltip } from '@base-ui/react/tooltip'
import { Check, ChevronDown, CircleAlert, Copy, MessageSquareText } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { cn } from '../lib/format'

export type PromptContext = {
	request: string
	subject?: string
}

type Variant = 'icon' | 'collapsed'
type CopyStatus = 'ready' | 'copied' | 'failed'

export function PromptSuggestion({ context, variant = 'icon' }: { context: PromptContext; variant?: Variant }) {
	const prompt = context.subject ? `${context.request}\n\nContext: ${context.subject}` : context.request
	return <PromptControl key={`${variant}:${prompt}`} variant={variant} prompt={prompt} />
}

function PromptControl({ prompt, variant }: { prompt: string; variant: Variant }) {
	const descriptionId = useId()
	const [expanded, setExpanded] = useState(false)
	const [status, setStatus] = useState<CopyStatus>('ready')

	useEffect(() => {
		if (status !== 'copied') return
		const timer = window.setTimeout(() => setStatus('ready'), 2000)
		return () => window.clearTimeout(timer)
	}, [status])

	async function copy() {
		try {
			await navigator.clipboard.writeText(prompt)
			setStatus('copied')
		} catch {
			setStatus('failed')
		}
	}

	const message = status === 'copied' ? 'Prompt copied.' : status === 'failed' ? 'Couldn’t copy the prompt. Try again.' : ''
	const statusIcon = status === 'copied' ? Check : status === 'failed' ? CircleAlert : null
	const iconCls = 'size-4 [stroke-width:var(--books-icon-stroke-fine)]'

	if (variant === 'icon') {
		const Icon = statusIcon ?? MessageSquareText
		return (
			<Tooltip.Root>
				<Tooltip.Trigger
					className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground grid size-7 shrink-0 place-items-center rounded-md"
					type="button"
					aria-label="Copy prompt for your agent"
					aria-describedby={descriptionId}
					delay={250}
					closeOnClick={false}
					onClick={() => void copy()}
				>
					<Icon aria-hidden="true" className={iconCls} />
				</Tooltip.Trigger>
				<span id={descriptionId} hidden>{prompt}</span>
				<span className="sr-only" role="status">{message}</span>
				<Tooltip.Portal>
					<Tooltip.Positioner className="z-[60]" sideOffset={7} collisionPadding={12}>
						<Tooltip.Popup
							className="bg-(--books-color-tooltip-background) text-card w-max max-w-[min(22rem,calc(100vw-1.5rem))] rounded-lg px-3 py-2.5 text-[0.8125rem] leading-[1.45] whitespace-pre-wrap [overflow-wrap:anywhere] shadow-lg"
							role="tooltip"
						>
							{prompt}
							{message && <span className="mt-1.5 block text-(--books-color-tooltip-muted-foreground)">{message}</span>}
						</Tooltip.Popup>
					</Tooltip.Positioner>
				</Tooltip.Portal>
			</Tooltip.Root>
		)
	}

	const ActionIcon = expanded ? (statusIcon ?? Copy) : ChevronDown
	return (
		<div className="w-full min-w-0">
			<button
				type="button"
				className={cn(
					'bg-muted hover:border-strong-border hover:bg-accent hover:text-foreground grid w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)_1rem] items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left text-[0.8125rem] leading-[1.4]',
					expanded ? 'text-foreground' : 'text-muted-foreground',
				)}
				aria-label={expanded ? 'Copy prompt for your agent' : 'Show prompt for your agent'}
				aria-describedby={descriptionId}
				aria-expanded={expanded}
				data-expanded={expanded}
				onClick={() => (expanded ? void copy() : setExpanded(true))}
			>
				<MessageSquareText aria-hidden="true" className={cn(iconCls, 'mt-px')} />
				<span
					className={cn(
						expanded
							? 'whitespace-pre-wrap [overflow-wrap:anywhere]'
							: 'overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,var(--books-color-foreground)_calc(100%-2.25rem),transparent)]',
					)}
					id={descriptionId}
				>
					{prompt}
				</span>
				<ActionIcon aria-hidden="true" className={cn(iconCls, 'mt-px')} />
			</button>
			<span className={message ? 'text-muted-foreground mt-1.5 block text-left text-xs' : 'sr-only'} role="status">
				{message}
			</span>
		</div>
	)
}

export function EmptyState({ title, description, context }: { title: string; description?: string; context: PromptContext }) {
	return (
		<div className="mx-auto grid w-[min(100%,28rem)] justify-items-center gap-4 px-4 py-12 text-center text-sm whitespace-normal">
			<div className="text-muted-foreground grid gap-1 [overflow-wrap:anywhere]">
				<p className="text-foreground text-[0.9375rem] font-semibold">{title}</p>
				{description && <p>{description}</p>}
			</div>
			<PromptSuggestion variant="collapsed" context={context} />
		</div>
	)
}
