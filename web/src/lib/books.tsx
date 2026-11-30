import { createContext, type ReactNode, use, useMemo } from 'react'
import type { BrowserConfig } from './api'
import { moneyFormatter, plainAmount } from './format'

type Configured = BrowserConfig & { books: NonNullable<BrowserConfig['books']> }

/** The settings of the Books, with what each page needs to show an amount or an account. */
export type Books = Configured & {
	money: (amount: string | bigint) => string
	plain: (amount: string | bigint) => string
	accountsById: Map<string, Configured['accounts'][number]>
	accountName: (id: string) => string
	dimensionName: (id: string) => string
	/** Whether a day is on or before the closed-through date. */
	isClosed: (day: string) => boolean
}

const BooksContext = createContext<Books | null>(null)

export function BooksProvider({ config, children }: { config: Configured; children: ReactNode }) {
	const value = useMemo<Books>(() => {
		const accountsById = new Map(config.accounts.map((account) => [account.id, account]))
		const dimensions = new Map(config.dimensions.map((dimension) => [dimension.id, dimension.name]))
		return {
			...config,
			money: moneyFormatter(config.books.currency, config.books.currencyScale),
			plain: (amount) => plainAmount(amount, config.books.currencyScale),
			accountsById,
			accountName: (id) => accountsById.get(id)?.name ?? id,
			dimensionName: (id) => dimensions.get(id) ?? id,
			isClosed: (day) => Boolean(config.closedThrough && day <= config.closedThrough),
		}
	}, [config])
	return <BooksContext value={value}>{children}</BooksContext>
}

export function useBooks() {
	const books = use(BooksContext)
	if (!books) throw new Error('The page has no Books.')
	return books
}

export const isConfigured = (config: BrowserConfig): config is Configured => config.books !== null
