import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import { infiniteQueryOptions, keepPreviousData, queryOptions } from '@tanstack/react-query'
import type * as T from '../../../src/browser-types'

export type * from '../../../src/browser-types'

/** Reads JSON from the Worker. A session that ended sends the viewer to sign in again. */
async function read<Result>(path: string, params: Record<string, string | undefined> = {}, signal?: AbortSignal): Promise<Result> {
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
	return (await response.json()) as Result
}

const getQuery = <Result>(queryKey: readonly unknown[], path: string, staleTime = 60_000) =>
	queryOptions({ queryKey, queryFn: ({ signal }) => read<Result>(path, {}, signal), staleTime })

export const configQuery = getQuery<T.BrowserConfig>(['config'], 'config', 5 * 60_000)

export type LedgerFilters = { account?: string; from?: string; to?: string; q?: string }

export const entriesQuery = (filters: LedgerFilters) =>
	infiniteQueryOptions({
		queryKey: ['entries', filters],
		queryFn: ({ pageParam, signal }) => read<T.LedgerPage>('entries', { ...filters, cursor: pageParam }, signal),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		staleTime: 60_000,
	})

export const summaryQuery = (filters: LedgerFilters) =>
	queryOptions({
		queryKey: ['summary', filters],
		queryFn: ({ signal }) => read<T.LedgerSummary>('summary', filters, signal),
		staleTime: 60_000,
		placeholderData: keepPreviousData,
	})

export const entryQuery = (id: string) => getQuery<T.EntryDetail>(['entry', id], `entries/${encodeURIComponent(id)}`, 5 * 60_000)

export type Lists = { invoices: T.InvoiceRow; bills: T.BillRow; contacts: T.ContactRow }
export type Details = { invoices: T.InvoiceDetail; bills: T.BillDetail; contacts: T.ContactDetail }
export type ListKind = keyof Lists

export const listQuery = <Kind extends ListKind>(kind: Kind, q: string) =>
	infiniteQueryOptions({
		queryKey: ['list', kind, q],
		queryFn: ({ pageParam, signal }) => read<T.ListPage<Lists[Kind]>>(kind, { q, cursor: pageParam }, signal),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		staleTime: 60_000,
		placeholderData: keepPreviousData,
	})

export const detailQuery = <Kind extends ListKind>(kind: Kind, id: string) =>
	getQuery<Details[Kind]>(['detail', kind, id], `${kind}/${encodeURIComponent(id)}`, 5 * 60_000)

/** Searches across the Books for the command menu; cancels stale requests via AbortSignal. */
export const searchQuery = (q: string) =>
	queryOptions({
		queryKey: ['search', q],
		queryFn: ({ signal }) => read<T.SearchResults>('search', { q }, signal),
		staleTime: 30_000,
		placeholderData: keepPreviousData,
	})

export const scenariosQuery = getQuery<{ scenarios: T.ScenarioRow[] }>(['scenarios'], 'scenarios')
export const scenarioQuery = (id: string) => getQuery<T.ScenarioDetail>(['scenario', id], `scenarios/${encodeURIComponent(id)}`)
export const checkScenarios = (id?: string, periodEnd?: string) =>
	write<T.ScenarioChecks>(id ? `scenario-checks/${encodeURIComponent(id)}` : 'scenario-checks', periodEnd ? { periodEnd } : undefined)

export type Settings = Partial<Pick<NonNullable<T.BrowserConfig['books']>, 'postedCoding' | 'productFeedback'>>

type Refusal = { error?: string; reauth?: boolean }

async function send<Result>(path: string, body: unknown) {
	const response = await fetch(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		credentials: 'same-origin',
		body: JSON.stringify(body),
	})
	return { response, body: (await response.json().catch(() => null)) as (Result & Refusal) | null }
}

type AuthenticationOptions = Parameters<typeof startAuthentication>[0]['optionsJSON']
type RegistrationOptions = Parameters<typeof startRegistration>[0]['optionsJSON']

/** Re-confirms the viewer's passkey to open a 10-minute window for access/account mutations. */
async function confirmPasskey() {
	const options = await send<AuthenticationOptions>('/ledger/auth/passkey/options', {})
	if (!options.response.ok || !options.body) throw new Error(options.body?.error ?? 'The passkey check did not start. Try again.')
	const answer = await startAuthentication({ optionsJSON: options.body })
	const verified = await send('/ledger/auth/passkey/verify', { response: answer })
	if (!verified.response.ok) throw new Error(verified.body?.error ?? 'The passkey check did not pass. Try again.')
}

/** Sends a JSON POST to the Worker, prompting for passkey re-authentication if required. */
async function write<Result>(path: string, body: unknown = {}): Promise<Result> {
	let result = await send<Result>(`/ledger/api/${path}`, body)
	if (result.response.status === 403 && result.body?.reauth) {
		await confirmPasskey()
		result = await send<Result>(`/ledger/api/${path}`, body)
	}
	if (!result.response.ok || !result.body) throw new Error(result.body?.error ?? 'The Ledger could not save this. Try again.')
	return result.body
}

export const saveSettings = (settings: Settings) => write<T.BrowserConfig>('settings', settings)
export const accountQuery = getQuery<T.AccountDetail>(['account'], 'account')
export const accessQuery = getQuery<T.AccessView>(['access'], 'access')
export const mailQuery = getQuery<T.MailView>(['mail'], 'mail')
export const mcpSettingsQuery = queryOptions({
	queryKey: ['mcp'],
	queryFn: ({ signal }) => read<T.McpSettingsView>('mcp', {}, signal),
	refetchOnWindowFocus: true,
})

/** Registers one more passkey for the person on this device. */
export async function addPasskey() {
	const optionsJSON = await write<RegistrationOptions>('account/passkeys/options')
	const response = await startRegistration({ optionsJSON })
	return write<T.AccountView>('account/passkeys', { response })
}

export const renamePasskey = (id: string, name: string) => write<T.AccountView>('account/passkeys/rename', { id, name })
export const removePasskey = (id: string) => write<T.AccountView>('account/passkeys/remove', { id })
export const saveEmail = (email: string | null) => write<T.AccountView>('account/email', { email })
export const signOutEverywhere = () => write<{ signedOut: boolean }>('account/sign-out-everywhere')

export type InviteInput = { name: string; role: T.BrowserConfig['role']; email?: string; personId?: string }
export const invitePerson = (input: InviteInput) => write<T.InviteResult>('access/invite', input)
export const revokeGrant = (grantId: string, reason: string) => write<T.AccessGrant>('access/revoke', { grantId, reason })
export const changeRole = (grantId: string, role: T.BrowserConfig['role']) => write<T.InviteResult>('access/role', { grantId, role })
export const renewInvite = (grantId: string) => write<T.InviteResult>('access/renew', { grantId })

export type McpSettingsChange = { enabled: boolean } | { disconnect: string }
export const saveMcpSettings = (change: McpSettingsChange) => write<T.McpSettingsView>('mcp', change)

export type MailInput = { provider: T.MailProvider; from: string | null; resendKey?: string | null }
export const saveMail = (input: MailInput) => write<T.MailView>('mail', input)
export const sendTestMail = () => write<{ sent: boolean; to: string }>('mail/test')

/** Downloads an export of the Books, polling while a closed-period stored export builds. */
export async function downloadExport(path: string, params: Record<string, string>) {
	let response: Response
	for (let attempt = 0; ; attempt++) {
		response = await fetch(`/ledger/api/exports/${path}?${new URLSearchParams(params)}`, { credentials: 'same-origin' })
		if (response.status !== 202) break
		if (attempt >= 150) throw new Error('The export still builds. Try again in a few minutes.')
		await new Promise((resolve) => setTimeout(resolve, 2000))
	}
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

// --- Documents -----------------------------------------------------------------

export type DocumentFilters = { kind?: T.DocumentKind; unlinked?: boolean }

export const documentQuery = (id: string) => getQuery<T.StoredDocument>(['document', id], `documents/${encodeURIComponent(id)}`, 30_000)

export const documentsQuery = (filters: DocumentFilters = {}) =>
	queryOptions({
		queryKey: ['documents', filters],
		queryFn: ({ signal }) =>
			read<T.DocumentPage>('documents', { kind: filters.kind, unlinked: filters.unlinked === undefined ? undefined : filters.unlinked ? '1' : '0', limit: '200' }, signal),
		staleTime: 30_000,
	})

export const uploadsQuery = queryOptions({
	queryKey: ['uploads'],
	queryFn: ({ signal }) => read<{ uploads: T.UploadState[] }>('uploads', {}, signal),
	refetchInterval: (query) => (query.state.data?.uploads.some(({ status }) => status === 'waiting' || status === 'receiving') ? 2000 : false),
})

export const storedExportsQuery = queryOptions({
	queryKey: ['stored-exports'],
	queryFn: ({ signal }) => read<{ exports: T.StoredExportRow[] }>('stored-exports', {}, signal),
	refetchInterval: (query) => (query.state.data?.exports.some(({ status }) => status === 'building') ? 2000 : false),
})

const samePath = (signed: string) => {
	const url = new URL(signed)
	return url.pathname + url.search
}

export async function downloadDocument(documentId: string) {
	const { downloadUrl } = await write<{ downloadUrl: string }>(`documents/${encodeURIComponent(documentId)}/download`)
	window.location.assign(samePath(downloadUrl))
}

export const linkDocument = (documentId: string, link: { type: T.DocumentLinkType; id: string }) =>
	write<T.StoredDocument>(`documents/${encodeURIComponent(documentId)}/links`, link)

const TYPES: Record<string, string> = {
	csv: 'text/csv', pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heic', webp: 'image/webp',
}

/** The content type of a file. A phone gives no type for some photos, so the name decides then. */
export const contentTypeOf = (file: File) => TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? file.type

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Uploads a file as a document via a signed single-use R2 upload URL, reporting byte progress. */
export async function uploadDocument(file: File, kind: T.DocumentKind, onProgress: (sent: number) => void): Promise<T.StoredDocument> {
	const bytes = await file.arrayBuffer()
	const ticket = await write<T.UploadTicket>('uploads', {
		kind, fileName: file.name, contentType: contentTypeOf(file), size: file.size, sha256: hex(await crypto.subtle.digest('SHA-256', bytes)),
	})
	if (ticket.stored) return ticket.document
	return new Promise((resolve, reject) => {
		const request = new XMLHttpRequest()
		request.open(ticket.method, samePath(ticket.uploadUrl))
		request.setRequestHeader('Content-Type', ticket.headers['Content-Type'] ?? contentTypeOf(file))
		request.responseType = 'json'
		request.upload.onprogress = (event) => onProgress(event.loaded)
		request.onerror = () => reject(new Error('The connection ended before the whole file was sent. Try again.'))
		request.onload = () => {
			const body = request.response as { document?: T.StoredDocument; error?: string } | null
			if (request.status === 201 && body?.document) resolve(body.document)
			else reject(new Error(body?.error ?? 'The Ledger did not store the file. Try again.'))
		}
		request.send(bytes)
	})
}
