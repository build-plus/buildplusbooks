import type { AccountClass, DocumentRef, LedgerRow } from '../lib/api'
import type { Books } from '../lib/books'
import { shortDate } from '../lib/format'

/** A view of the Ledger: the Journal, or the entries of one Ledger Account. */
export type View = { id: string; label: string; accountId: string | null; classification: AccountClass | null }

export const JOURNAL: View = { id: 'journal', label: 'Journal', accountId: null, classification: null }

export const viewOfAccount = (account: Books['accounts'][number]): View => ({
	id: `account:${account.id}`,
	label: account.name,
	accountId: account.id,
	classification: account.classification,
})

export const CLASS_LABELS: Record<AccountClass, string> = {
	asset: 'Assets',
	liability: 'Liabilities',
	equity: 'Equity',
	revenue: 'Revenue',
	expense: 'Expenses',
}

/** The pins that the viewer changed, by view. */
export type Pins = Record<string, boolean>

export const parsePins = (value: unknown): Pins =>
	value && typeof value === 'object'
		? Object.fromEntries(Object.entries(value).filter(([, pin]) => typeof pin === 'boolean'))
		: {}

/**
 * A view is a tab until the viewer unpins it. The Journal is a tab, and so is
 * each Asset account that is not a control account, such as a bank account,
 * up to four of them. The viewer pins the others from the menu of views.
 */
export function defaultPinned(books: Books): Set<string> {
	const control = new Set([books.books.receivableAccountId, books.books.payableAccountId, books.books.customerCreditAccountId, books.books.taxPayableAccountId])
	return new Set([
		JOURNAL.id,
		...books.accounts
			.filter((account) => account.classification === 'asset' && !control.has(account.id))
			.slice(0, 4)
			.map((account) => `account:${account.id}`),
	])
}

export const isPinned = (view: View, pins: Pins, defaults: Set<string>) => pins[view.id] ?? defaults.has(view.id)

export type ColumnId = string

export type Column = {
	id: ColumnId
	label: string
	/** The track of the column in the grid template. */
	width: string
	align: 'start' | 'end'
	/** The column holds an amount: a selection adds it up. */
	money: boolean
	group: 'details' | 'coding'
	/** Whether the viewer can hide the column. */
	hideable: boolean
}

const column = (id: string, label: string, width: string, rest: Partial<Column> = {}): Column => ({
	id,
	label,
	width,
	align: 'start',
	money: false,
	group: 'details',
	hideable: true,
	...rest,
})

const money = { align: 'end' as const, money: true }

/**
 * The columns of a view. Each dimension of the coding is a column. An account
 * view shows the debit, the credit, and the balance of the account; the
 * Journal shows the amount of each entry.
 */
export function ledgerColumns(books: Books, account: boolean): Column[] {
	return [
		column('sequence', '#', '4.5rem', { hideable: false }),
		column('date', 'Date', '8.75rem', { hideable: false }),
		column('memo', 'Memo', 'minmax(16rem, 1fr)', { hideable: false }),
		column('accounts', account ? 'Other accounts' : 'Accounts', '15rem'),
		column('contact', 'Contact', '11rem'),
		column('document', 'Source', '10rem'),
		...books.dimensions.map((dimension) => column(`code:${dimension.id}`, dimension.name, '9.5rem', { group: 'coding' })),
		...(account
			? [column('debit', 'Debit', '8rem', money), column('credit', 'Credit', '8rem', money), column('balance', 'Balance', '8.5rem', money)]
			: [column('amount', 'Amount', '8.5rem', money)]),
	]
}

export const parseHidden = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : ['document'])

/** The document of a row in words, such as Invoice 1042 or Reversal of #12. */
export function documentLabel(document: DocumentRef | null) {
	if (!document) return ''
	switch (document.kind) {
		case 'invoice':
			return `Invoice ${document.label ?? ''}`.trim()
		case 'bill':
			return `Bill ${document.label ?? ''}`.trim()
		case 'entry':
			return document.label ? `Reversal of #${document.label}` : 'Reversal'
		case 'reclass':
			return document.label ? `Reclass of #${document.label}` : 'Reclass'
		case 'contact':
			return document.label ? `Credit of ${document.label}` : 'Customer credit'
		case 'bank':
			return 'Bank statement'
		default:
			return document.type.replaceAll('_', ' ').replace(/^./, (first) => first.toUpperCase())
	}
}

/** Where the document of a row opens in this app, if it does. */
export function documentHref(document: DocumentRef | null) {
	if (!document) return null
	if (document.kind === 'invoice') return `/invoices/${encodeURIComponent(document.id)}`
	if (document.kind === 'bill') return `/payables/${encodeURIComponent(document.id)}`
	if (document.kind === 'contact') return `/contacts/${encodeURIComponent(document.id)}`
	if (document.kind === 'entry' || document.kind === 'reclass') return `/?${new URLSearchParams({ period: 'all', entry: document.id })}`
	return null
}

/** The other accounts of a row of an account view: each account of the entry but the account of the view. */
export const otherAccounts = (row: LedgerRow, accountId: string) =>
	[...new Set([...row.debitAccounts, ...row.creditAccounts])].filter((id) => id !== accountId)

/** The text of a cell, as a copy puts it on the clipboard: dates in ISO form, amounts as plain numbers. */
export function cellText(row: LedgerRow, id: ColumnId, books: Books, accountId: string | null): string {
	switch (id) {
		case 'sequence':
			return String(row.sequence)
		case 'date':
			return row.postingDate
		case 'memo':
			return row.memo ?? ''
		case 'accounts':
			return accountId
				? otherAccounts(row, accountId).map(books.accountName).join(', ')
				: `Dr ${row.debitAccounts.map(books.accountName).join(', ')}; Cr ${row.creditAccounts.map(books.accountName).join(', ')}`
		case 'contact':
			return row.contactName ?? ''
		case 'document':
			return documentLabel(row.document)
		case 'amount':
			return books.plain(row.debit)
		case 'debit':
			return row.debit === '0' ? '' : books.plain(row.debit)
		case 'credit':
			return row.credit === '0' ? '' : books.plain(row.credit)
		case 'balance':
			return row.balance === null ? '' : books.plain(row.balance)
		default:
			return id.startsWith('code:') ? (row.coding[id.slice(5)] ?? []).join(', ') : ''
	}
}

/** The amount of a cell of an amount column, for the sum of a selection. */
export function cellAmount(row: LedgerRow, id: ColumnId): bigint | null {
	if (id === 'amount' || id === 'debit') return BigInt(row.debit)
	if (id === 'credit') return BigInt(row.credit)
	if (id === 'balance') return row.balance === null ? null : BigInt(row.balance)
	return null
}

/** The row in words, for the bar of the details: its memo and amount. */
export const rowWords = (row: LedgerRow, books: Books) => `${row.memo || 'Journal Entry'}, ${books.money(row.debit !== '0' ? row.debit : row.credit)}, ${shortDate(row.postingDate)}`
