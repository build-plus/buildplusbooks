import { infiniteQueryOptions, keepPreviousData, queryOptions } from '@tanstack/react-query'
import type {
	BillDetail,
	BillRow,
	BrowserConfig,
	ContactDetail,
	ContactRow,
	EntryDetail,
	InvoiceDetail,
	InvoiceRow,
	LedgerPage,
	LedgerSummary,
	ListPage,
} from '../../../src/browser-types'

export type * from '../../../src/browser-types'

/** Reads JSON from the Worker. A session that ended sends the viewer to sign in again. */
async function read<T>(path: string, params: Record<string, string | undefined> = {}, signal?: AbortSignal): Promise<T> {
	const search = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1])))
	const response = await fetch(`/ledger/api/${path}${search.size ? `?${search}` : ''}`, {
		headers: { Accept: 'application/json' },
		credentials: 'same-origin',
		signal,
	})
	if (response.status === 401) {
		window.location.assign('/ledger')
		throw new Error('Your session ended. Sign in again.')
	}
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as { error?: string } | null
		throw new Error(body?.error ?? 'The Ledger could not read this. Try again.')
	}
	return (await response.json()) as T
}

export const configQuery = queryOptions({
	queryKey: ['config'],
	queryFn: ({ signal }) => read<BrowserConfig>('config', {}, signal),
	staleTime: 5 * 60_000,
})

export type LedgerFilters = { account?: string; from?: string; to?: string; q?: string }

export const entriesQuery = (filters: LedgerFilters) =>
	infiniteQueryOptions({
		queryKey: ['entries', filters],
		queryFn: ({ pageParam, signal }) => read<LedgerPage>('entries', { ...filters, cursor: pageParam }, signal),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		staleTime: 60_000,
	})

export const summaryQuery = (filters: LedgerFilters) =>
	queryOptions({
		queryKey: ['summary', filters],
		queryFn: ({ signal }) => read<LedgerSummary>('summary', filters, signal),
		staleTime: 60_000,
		placeholderData: keepPreviousData,
	})

export const entryQuery = (id: string) =>
	queryOptions({
		queryKey: ['entry', id],
		queryFn: ({ signal }) => read<EntryDetail>(`entries/${encodeURIComponent(id)}`, {}, signal),
		staleTime: 5 * 60_000,
	})

export type Lists = { invoices: InvoiceRow; bills: BillRow; contacts: ContactRow }
export type Details = { invoices: InvoiceDetail; bills: BillDetail; contacts: ContactDetail }
export type ListKind = keyof Lists

export const listQuery = <Kind extends ListKind>(kind: Kind, q: string) =>
	infiniteQueryOptions({
		queryKey: ['list', kind, q],
		queryFn: ({ pageParam, signal }) => read<ListPage<Lists[Kind]>>(kind, { q, cursor: pageParam }, signal),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		staleTime: 60_000,
		placeholderData: keepPreviousData,
	})

export const detailQuery = <Kind extends ListKind>(kind: Kind, id: string) =>
	queryOptions({
		queryKey: ['detail', kind, id],
		queryFn: ({ signal }) => read<Details[Kind]>(`${kind}/${encodeURIComponent(id)}`, {}, signal),
		staleTime: 5 * 60_000,
	})

export type Settings = { postedCoding: NonNullable<BrowserConfig['books']>['postedCoding'] }

/** Saves a setting of the Books. Only a session of an accountant or an owner can. The result is the new settings. */
export async function saveSettings(settings: Settings) {
	const response = await fetch('/ledger/api/settings', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		credentials: 'same-origin',
		body: JSON.stringify(settings),
	})
	const body = (await response.json().catch(() => null)) as (BrowserConfig & { error?: string }) | null
	if (!response.ok || !body) throw new Error(body?.error ?? 'The Ledger could not save the setting. Try again.')
	return body
}

/**
 * Downloads an export of the Books and saves it as a file. The Worker names
 * the file. An error of the export shows on the page, not as a saved file.
 */
export async function downloadExport(path: string, params: Record<string, string>) {
	const response = await fetch(`/ledger/api/exports/${path}?${new URLSearchParams(params)}`, { credentials: 'same-origin' })
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as { error?: string } | null
		throw new Error(body?.error ?? 'The Ledger could not write the export. Try again.')
	}
	const name = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'export'
	const url = URL.createObjectURL(await response.blob())
	const link = document.createElement('a')
	link.href = url
	link.download = name
	link.click()
	setTimeout(() => URL.revokeObjectURL(url), 60_000)
	return name
}
