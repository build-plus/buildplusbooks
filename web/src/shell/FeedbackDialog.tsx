import { Dialog } from '@base-ui/react/dialog'
import { useMutation } from '@tanstack/react-query'
import { Check, MessageSquare, X } from 'lucide-react'
import { type FormEvent, type ReactNode, useRef, useState } from 'react'
import { PromptSuggestion } from '../ui/PromptSuggestion'
import { iconButton, secondaryButton } from '../ui/parts'

type FeedbackDraft = {
	kind: 'bug' | 'feature_request'
	title: string
	description: string
}

type FeedbackRequest = FeedbackDraft & { idempotencyKey: string }

const initialDraft: FeedbackDraft = { kind: 'bug', title: '', description: '' }
const defaultFeedbackUrl = 'https://buildplusbooks.com/api/feedback'
const feedbackUrl = import.meta.env.DEV ? import.meta.env.VITE_FEEDBACK_URL || defaultFeedbackUrl : defaultFeedbackUrl
const sendError = 'Feedback could not be sent. Try again.'
const feedbackPrompt = {
	request: 'Help me draft a Build Plus Books bug report or feature request. Use fictional examples and leave out private bookkeeping details. Show me the exact text for approval. After I approve, use submit_feedback on the feedback MCP server at https://buildplusbooks.com/mcp and give me the ticket ID.',
}

const fieldClassName = 'bg-card border-input w-full rounded-md border-thin px-3 py-2 text-sm disabled:bg-muted'
const primaryButton = 'bg-foreground text-card inline-flex h-9 items-center rounded-md px-3.5 text-detail font-medium hover:opacity-85 disabled:opacity-45'

async function sendFeedback(request: FeedbackRequest) {
	const response = await fetch(feedbackUrl, {
		method: 'POST',
		credentials: 'omit',
		referrerPolicy: 'no-referrer',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(request),
		signal: AbortSignal.timeout(15_000),
	}).catch(() => {
		throw new Error(sendError)
	})
	const body: unknown = await response.json().catch(() => null)
	if (body && typeof body === 'object') {
		if (response.ok && 'ticketId' in body && typeof body.ticketId === 'string' && body.ticketId) return body.ticketId
		if (!response.ok && 'error' in body && typeof body.error === 'string') throw new Error(body.error)
	}
	throw new Error(sendError)
}

export function FeedbackTrigger() {
	return (
		<Dialog.Trigger type="button" className="text-muted-foreground hover:text-foreground -mx-1 flex items-center gap-2 rounded-sm px-1 py-0.5 text-xs">
			<MessageSquare aria-hidden className="size-3.5" />
			Feedback
		</Dialog.Trigger>
	)
}

export function FeedbackDialog({ children }: { children: ReactNode }) {
	const [draft, setDraft] = useState(initialDraft)
	const lastRequest = useRef<FeedbackRequest | null>(null)
	const submission = useMutation({ mutationFn: sendFeedback })
	const title = draft.title.trim()
	const description = draft.description.trim()

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault()
		if (submission.isPending || !title || !description) return
		const previous = lastRequest.current
		const idempotencyKey = previous && previous.kind === draft.kind && previous.title === title && previous.description === description
			? previous.idempotencyKey
			: crypto.randomUUID()
		const request = { kind: draft.kind, title, description, idempotencyKey }
		lastRequest.current = request
		submission.mutate(request)
	}

	function reset() {
		setDraft(initialDraft)
		lastRequest.current = null
		submission.reset()
	}

	return (
		<Dialog.Root onOpenChange={(open) => {
			if (!open && submission.isSuccess) reset()
		}}>
			{children}
			<Dialog.Portal>
				<Dialog.Backdrop className="fixed inset-0 z-[60] bg-foreground/30 motion-safe:animate-fade-in" />
				<Dialog.Viewport className="fixed inset-0 z-[61] flex justify-center overflow-y-auto p-4 sm:p-6">
					<Dialog.Popup className="bg-card my-auto w-full max-w-md rounded-xl border-thin shadow-xl motion-safe:animate-fade-in">
						<div className="flex items-start justify-between gap-3 px-5 pt-5 sm:px-6">
							<Dialog.Title className="text-lg font-semibold">Send feedback</Dialog.Title>
							<Dialog.Close type="button" className={iconButton} aria-label="Close feedback">
								<X aria-hidden className="size-4" />
							</Dialog.Close>
						</div>
						<p role="status" className="sr-only">
							{submission.isPending ? 'Sending feedback.' : submission.isSuccess ? 'Feedback received.' : ''}
						</p>
						{submission.isSuccess ? (
							<div className="grid gap-4 px-5 py-5 sm:px-6">
								<div className="bg-muted rounded-lg border-thin px-4 py-3">
									<p className="flex items-center gap-2 font-medium">
										<Check aria-hidden className="size-4" /> Feedback received
									</p>
									<p className="text-muted-foreground mt-2 text-xs">Ticket ID</p>
									<p className="font-mono text-xs wrap-anywhere">{submission.data}</p>
								</div>
								<Dialog.Close type="button" className={`${primaryButton} justify-self-end`}>Done</Dialog.Close>
							</div>
						) : (
							<form onSubmit={submit} className="px-5 py-5 sm:px-6">
								<fieldset disabled={submission.isPending} className="grid min-w-0 gap-4">
									<label className="grid gap-1.5 text-detail font-medium">
										Feedback type
										<select
											className={fieldClassName}
											value={draft.kind}
											onChange={(event) => setDraft({ ...draft, kind: event.currentTarget.value === 'bug' ? 'bug' : 'feature_request' })}
										>
											<option value="bug">Report a bug</option>
											<option value="feature_request">Suggest a feature</option>
										</select>
									</label>
									<label className="grid gap-1.5 text-detail font-medium">
										Title
										<input className={fieldClassName} required maxLength={120} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.currentTarget.value })} />
									</label>
									<label className="grid gap-1.5 text-detail font-medium">
										Description
										<textarea
											className={`${fieldClassName} min-h-24 resize-y`}
											required
											maxLength={4000}
											rows={4}
											value={draft.description}
											onChange={(event) => setDraft({ ...draft, description: event.currentTarget.value })}
											aria-describedby="feedback-example-hint"
										/>
									</label>
								</fieldset>
								<p id="feedback-example-hint" className="text-muted-foreground mt-1.5 text-xs">
									Build Plus Books receives the type, the title, and the description, and nothing else from these Books. Use fictional examples for bookkeeping details.
								</p>
								{submission.isError ? <p role="alert" className="text-destructive mt-3 text-detail">{submission.error.message}</p> : null}
								<div className="mt-4 flex items-center justify-end gap-2">
									<Dialog.Close type="button" className={`${secondaryButton} h-9`}>{submission.isPending ? 'Close' : 'Cancel'}</Dialog.Close>
									<button className={primaryButton} type="submit" disabled={!title || !description || submission.isPending}>
										{submission.isPending ? 'Sending…' : 'Send feedback'}
									</button>
								</div>
							</form>
						)}
						<div className="border-t-thin px-5 py-4 sm:px-6">
							<p className="text-muted-foreground mb-2 text-detail">Ask your agent to send feedback</p>
							<PromptSuggestion variant="collapsed" context={feedbackPrompt} />
						</div>
					</Dialog.Popup>
				</Dialog.Viewport>
			</Dialog.Portal>
		</Dialog.Root>
	)
}
