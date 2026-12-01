import { Tooltip } from '@base-ui/react/tooltip'
import { Check, ChevronDown, CircleAlert, Copy, MessageSquareText } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import './prompt.css'

export type PromptContext = {
	request: string
	subject?: string
}

type Variant = 'icon' | 'collapsed' | 'expanded'
type CopyStatus = 'ready' | 'copied' | 'failed'

export function PromptSuggestion({ context, variant }: { context: PromptContext; variant: Variant }) {
	const prompt = context.subject ? `${context.request}\n\nContext: ${context.subject}` : context.request
	return <PromptControl key={`${variant}:${prompt}`} variant={variant} prompt={prompt} />
}

function PromptControl({ prompt, variant }: { prompt: string; variant: Variant }) {
	const descriptionId = useId()
	const [expanded, setExpanded] = useState(variant === 'expanded')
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
	if (variant === 'icon') {
		const Icon = statusIcon ?? MessageSquareText
		return (
			<Tooltip.Root>
				<Tooltip.Trigger className="agent-prompt-icon" type="button" aria-label="Copy prompt for your agent" aria-describedby={descriptionId} delay={250} closeOnClick={false} onClick={() => void copy()}>
					<Icon aria-hidden="true" />
				</Tooltip.Trigger>
				<span id={descriptionId} hidden>{prompt}</span>
				<span className="sr-only" role="status">{message}</span>
				<Tooltip.Portal>
					<Tooltip.Positioner className="agent-prompt-tooltip-positioner" sideOffset={7} collisionPadding={12}>
						<Tooltip.Popup className="agent-prompt-tooltip" role="tooltip">
							{prompt}
							{message && <span className="agent-prompt-tooltip-status">{message}</span>}
						</Tooltip.Popup>
					</Tooltip.Positioner>
				</Tooltip.Portal>
			</Tooltip.Root>
		)
	}

	const ActionIcon = expanded ? (statusIcon ?? Copy) : ChevronDown
	return (
		<div className="agent-prompt-region">
			<button
				type="button"
				className="agent-prompt-field"
				aria-label={expanded ? 'Copy prompt for your agent' : 'Show prompt for your agent'}
				aria-describedby={descriptionId}
				aria-expanded={variant === 'collapsed' ? expanded : undefined}
				data-expanded={expanded}
				onClick={() => expanded ? void copy() : setExpanded(true)}
			>
				<MessageSquareText aria-hidden="true" />
				<span className="agent-prompt-text" id={descriptionId}>{prompt}</span>
				<ActionIcon aria-hidden="true" />
			</button>
			<span className={message ? 'agent-prompt-status' : 'sr-only'} role="status">{message}</span>
		</div>
	)
}

export function EmptyState({ title, description, context }: { title: string; description?: string; context: PromptContext }) {
	return (
		<div className="books-empty-state">
			<div className="books-empty-state-copy">
				<p className="books-empty-state-title">{title}</p>
				{description && <p>{description}</p>}
			</div>
			<PromptSuggestion variant="collapsed" context={context} />
		</div>
	)
}
