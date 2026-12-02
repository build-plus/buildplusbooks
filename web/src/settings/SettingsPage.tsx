import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, Lock } from 'lucide-react'
import { configQuery, saveSettings, type Settings } from '../lib/api'
import { useBooks } from '../lib/books'
import { cn, longDate } from '../lib/format'
import { type PageTab, TabbedPage } from '../shell/TabbedPage'
import { AccessSection } from './AccessSection'
import { EmailSection } from './EmailSection'
import { McpSection } from './McpSection'
import { SignInSection } from './SignInSection'
import { Facts } from '../ui/parts'
import { PromptSuggestion } from '../ui/PromptSuggestion'

const CODING_CHOICES: { value: Settings['postedCoding']; label: string; detail: (closedThrough: string | null) => string }[] = [
	{ value: 'fixed', label: 'Fixed', detail: () => 'The coding of a posted entry never changes.' },
	{
		value: 'open_periods',
		label: 'Open periods',
		detail: (closedThrough) =>
			closedThrough ? `The coding can change on entries after ${longDate(closedThrough)}, the closed-through date.` : 'The coding can change on entries after the closed-through date. No period is closed yet.',
	},
	{ value: 'any_period', label: 'Any period', detail: () => 'The coding can change on each entry, in closed periods too.' },
]

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/**
 * The settings of the Books, a tab for each part: the Books, with the coding
 * of posted entries that an accountant or an owner changes and what the agent
 * set with configure_books; each person's sign-in and MCP connections; and for an owner the
 * access and the email of the Books.
 */
export function SettingsPage() {
	const books = useBooks()
	const owner = books.role === 'owner'
	const tabs: PageTab[] = [
		{ id: 'books', label: 'Books', content: <BooksSettings /> },
		{ id: 'sign-in', label: 'Sign-in', content: <SignInSection /> },
		{ id: 'mcp', label: 'MCP', content: <McpSection owner={owner} timeZone={books.books.timeZone} /> },
		...(owner ? [{ id: 'access', label: 'Access', content: <AccessSection /> }, { id: 'email', label: 'Email', content: <EmailSection /> }] : []),
	]
	return <TabbedPage title="Settings" path="/settings" tabs={tabs} />
}

function BooksSettings() {
	const books = useBooks()
	const client = useQueryClient()
	const canEdit = books.role === 'accountant' || books.role === 'owner'
	const save = useMutation({
		mutationFn: saveSettings,
		onSuccess: (config) => client.setQueryData(configQuery.queryKey, config),
	})
	const current = save.isPending && save.variables ? save.variables.postedCoding : books.books.postedCoding
	const account = (id: string | null) => (id ? books.accountName(id) : 'Not set')
	return (
		<>
			<section aria-labelledby="coding-title">
				<div className="flex items-center gap-2">
					<h2 id="coding-title" className="text-base font-semibold">Coding of posted entries</h2>
					<PromptSuggestion
						variant="icon"
						context={{
							request: 'Explain which posted entries I can recode under the current policy and how to check an entry before correcting its coding.',
							subject: `Posted coding policy ${books.books.postedCoding}${books.closedThrough ? `, closed through ${books.closedThrough}` : ''}`,
						}}
					/>
				</div>
				<p className="text-muted-foreground mt-1 text-detail">
					When the coding of a posted Journal Entry can change, such as its Project or Department. The amounts, accounts, and dates of a posted entry never change. The entry keeps a record of
					each change and who made it.
				</p>
				<div role="radiogroup" aria-labelledby="coding-title" className="mt-4 flex flex-col overflow-hidden rounded-lg border-thin">
					{CODING_CHOICES.map((choice) => {
						const checked = current === choice.value
						return (
							<button
								key={choice.value}
								type="button"
								role="radio"
								aria-checked={checked}
								disabled={!canEdit || save.isPending}
								onClick={() => !checked && save.mutate({ postedCoding: choice.value })}
								className={cn(
									'flex items-start gap-3 border-b-thin px-4 py-3 text-left last:border-b-0 disabled:cursor-default',
									checked ? 'bg-selection' : canEdit && 'hover:bg-muted',
								)}
							>
								<span className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-pill border-thin', checked && 'border-foreground bg-foreground text-card')}>
									{checked ? <Check className="size-3 [stroke-width:var(--books-icon-stroke-bold)]" /> : null}
								</span>
								<span className="min-w-0">
									<span className="block text-sm font-medium">
										{choice.label}
										{choice.value === 'open_periods' ? <span className="text-muted-foreground ml-1.5 text-xs font-normal">Default</span> : null}
									</span>
									<span className="text-muted-foreground block text-detail">{choice.detail(books.closedThrough)}</span>
								</span>
							</button>
						)
					})}
				</div>
				<p role="status" className="mt-2 min-h-5 text-detail">
					{!canEdit ? (
						<span className="text-muted-foreground flex items-center gap-1.5">
							<Lock className="size-3.5" />
							Only an accountant or an owner changes this.{' '}
							{books.viewer} has the role {books.role}.
						</span>
					) : save.isError ? (
						<span className="text-destructive">{save.error.message}</span>
					) : save.isSuccess ? (
						<span className="text-muted-foreground">Saved. The change log records it.</span>
					) : null}
				</p>
			</section>
			<section aria-labelledby="books-title">
				<div className="flex items-center gap-2">
					<h2 id="books-title" className="text-base font-semibold">Books</h2>
					<PromptSuggestion variant="icon" context={{ request: 'Review my Build Plus Books settings and chart of accounts. Explain any missing control accounts and what each is needed for.' }} />
				</div>
				<p className="text-muted-foreground mt-1 mb-4 text-detail">Your agent sets these with configure_books.</p>
				<Facts
					facts={[
						['Name', books.books.name],
						['Currency', `${books.books.currency}, ${books.books.currencyScale} decimals`],
						['Time zone', books.books.timeZone],
						['Fiscal year starts', MONTHS[books.books.fiscalYearStartMonth - 1] ?? '—'],
						['Closed through', books.closedThrough ? longDate(books.closedThrough) : 'No period is closed'],
						['Receivables', account(books.books.receivableAccountId)],
						['Payables', account(books.books.payableAccountId)],
						['Sales tax', account(books.books.taxPayableAccountId)],
						['Customer credits', account(books.books.customerCreditAccountId)],
						['Accounts', String(books.accounts.length)],
						['Coding', books.dimensions.map((dimension) => dimension.name).join(', ') || 'None'],
					]}
				/>
			</section>
		</>
	)
}
