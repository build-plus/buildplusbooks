import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { EmptyState, PromptSuggestion } from './ui/PromptSuggestion'
import promptStyles from './ui/prompt.css?inline'

const root = document.getElementById('scenario-prompts')
if (root) {
	const styles = document.createElement('style')
	styles.textContent = promptStyles
	document.head.append(styles)
	const prompts = [...document.querySelectorAll<HTMLElement>('[data-scenario-prompt]')].map((target, index) => {
		const { scenarioPrompt: request, promptSubject: subject, emptyTitle: title, emptyDescription: description } = target.dataset
		if (!request) return null
		const context = { request, subject }
		return createPortal(title
			? <EmptyState title={title} description={description} context={context} />
			: <PromptSuggestion variant="icon" context={context} />, target, index)
	})
	createRoot(root).render(prompts)
}
