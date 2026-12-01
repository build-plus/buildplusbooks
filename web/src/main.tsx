import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { DocumentsPage } from './documents/DocumentsPage'
import { ExportsPage } from './exports/ExportsPage'
import { LedgerPage } from './ledger/LedgerPage'
import { configQuery } from './lib/api'
import { BooksProvider, isConfigured } from './lib/books'
import { ContactsPage, InvoicesPage, PayablesPage } from './lists/pages'
import { ScenariosPage } from './scenarios/ScenariosPage'
import { SettingsPage } from './settings/SettingsPage'
import { AppShell } from './shell/AppShell'
import { EmptyState } from './ui/PromptSuggestion'
import './styles.css'

const client = new QueryClient({
	defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
})

/** The Ledger in the browser. The Worker serves this app at /ledger after sign-in. */
function App() {
	const config = useQuery(configQuery)
	if (config.isPending) return <Screen>Reading the Books…</Screen>
	if (config.error) return <Screen>{config.error.message}</Screen>
	if (!isConfigured(config.data))
		return (
			<div className="grid h-full place-items-center">
				<EmptyState
					title="These Books are not set up yet"
					description="Your agent can help set up the Books and chart of accounts."
					context={{ request: 'Help me set up Build Plus Books. Ask me for the business name, currency, time zone, and fiscal year start. Propose a chart of accounts and review it with me before you run configure_books.' }}
				/>
			</div>
		)
	return (
		<BooksProvider config={config.data}>
			<BrowserRouter basename="/ledger">
				<Routes>
					<Route element={<AppShell />}>
						<Route index element={<LedgerPage />} />
						<Route path="invoices/:id?" element={<InvoicesPage />} />
						<Route path="payables/:id?" element={<PayablesPage />} />
						<Route path="contacts/:id?" element={<ContactsPage />} />
						<Route path="documents/:tab?" element={<DocumentsPage />} />
						<Route path="exports/:tab?" element={<ExportsPage />} />
						<Route path="scenarios/:id?" element={<ScenariosPage />} />
						<Route path="settings/:tab?" element={<SettingsPage />} />
						<Route path="*" element={<Navigate to="/" replace />} />
					</Route>
				</Routes>
			</BrowserRouter>
		</BooksProvider>
	)
}

function Screen({ children }: { children: React.ReactNode }) {
	return (
		<div className="text-muted-foreground grid h-full place-items-center p-6 text-center text-sm">
			<p className="max-w-sm">{children}</p>
		</div>
	)
}

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<QueryClientProvider client={client}>
			<App />
		</QueryClientProvider>
	</StrictMode>,
)
