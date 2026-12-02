import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import { infiniteQueryOptions, keepPreviousData, queryOptions } from '@tanstack/react-query'
import type {
	AccessGrant,
	AccessView,
	AccountDetail,
	AccountView,
	BillDetail,
	BillRow,
	BrowserConfig,
	ContactDetail,
	ContactRow,
	DocumentKind,
	DocumentLinkType,
	DocumentPage,
	EntryDetail,
	InviteResult,
	MailProvider,
	MailView,
	McpSettingsView,
	InvoiceDetail,
	InvoiceRow,
	LedgerPage,
	LedgerSummary,
	ListPage,
	ScenarioChecks,
	ScenarioDetail,
	ScenarioRow,
	SearchResults,
	StoredDocument,
	StoredExportRow,
	UploadState,
	UploadTicket,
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

/**
 * The search of the whole Books, for the command menu. A newer search
 * replaces this one, and the request of a search that no one reads any more
 * stops, since the query passes on its signal.
 */
export const searchQuery = (q: string) =>
	queryOptions({
		queryKey: ['search', q],
		queryFn: ({ signal }) => read<SearchResults>('search', { q }, signal),
		staleTime: 30_000,
		placeholderData: keepPreviousData,
	})

export const scenariosQuery = queryOptions({
	queryKey: ['scenarios'],
	queryFn: ({ signal }) => read<{ scenarios: ScenarioRow[] }>('scenarios', {}, signal),
	staleTime: 60_000,
})

export const scenarioQuery = (id: string) =>
	queryOptions({
		queryKey: ['scenario', id],
		queryFn: ({ signal }) => read<ScenarioDetail>(`scenarios/${encodeURIComponent(id)}`, {}, signal),
		staleTime: 60_000,
	})

/**
 * Checks the scenarios against the Journal now, or one with `id`, and records
 * each run with the grant of the person. It runs each check, so the page runs
 * it only when asked.
 */
export const checkScenarios = (id?: string, periodEnd?: string) =>
	write<ScenarioChecks>(id ? `scenario-checks/${encodeURIComponent(id)}` : 'scenario-checks', periodEnd ? { periodEnd } : undefined)

export type Settings = Partial<Pick<NonNullable<BrowserConfig['books']>, 'postedCoding' | 'productFeedback'>>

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

/** Checks the passkey of the person again. The Worker gives a new session, which opens the changes of access for 10 minutes. */
async function confirmPasskey() {
	const options = await send<AuthenticationOptions>('/ledger/auth/passkey/options', {})
	if (!options.response.ok || !options.body) throw new Error(options.body?.error ?? 'The passkey check did not start. Try again.')
	const answer = await startAuthentication({ optionsJSON: options.body })
	const verified = await send('/ledger/auth/passkey/verify', { response: answer })
	if (!verified.response.ok) throw new Error(verified.body?.error ?? 'The passkey check did not pass. Try again.')
}

/**
 * Sends a write to the Worker as JSON. A change of access needs a passkey
 * check in the last 10 minutes: when the Worker asks for one, the browser
 * shows its passkey prompt and the write goes again.
 */
async function write<Result>(path: string, body: unknown = {}): Promise<Result> {
	let result = await send<Result>(`/ledger/api/${path}`, body)
	if (result.response.status === 403 && result.body?.reauth) {
		await confirmPasskey()
		result = await send<Result>(`/ledger/api/${path}`, body)
	}
	if (!result.response.ok || !result.body) throw new Error(result.body?.error ?? 'The Ledger could not save this. Try again.')
	return result.body
}

/** Saves a setting of the Books. Only a session of an accountant or an owner can. The result is the new settings. */
export const saveSettings = (settings: Settings) => write<BrowserConfig>('settings', settings)

export const accountQuery = queryOptions({
	queryKey: ['account'],
	queryFn: ({ signal }) => read<AccountDetail>('account', {}, signal),
	staleTime: 60_000,
})

export const accessQuery = queryOptions({
	queryKey: ['access'],
	queryFn: ({ signal }) => read<AccessView>('access', {}, signal),
	staleTime: 60_000,
})

/** Registers one more passkey for the person on this device. */
export async function addPasskey() {
	const optionsJSON = await write<RegistrationOptions>('account/passkeys/options')
	const response = await startRegistration({ optionsJSON })
	return write<AccountView>('account/passkeys', { response })
}

export const renamePasskey = (id: string, name: string) => write<AccountView>('account/passkeys/rename', { id, name })
export const removePasskey = (id: string) => write<AccountView>('account/passkeys/remove', { id })
export const saveEmail = (email: string | null) => write<AccountView>('account/email', { email })
export const signOutEverywhere = () => write<{ signedOut: boolean }>('account/sign-out-everywhere')

export type InviteInput = { name: string; role: BrowserConfig['role']; email?: string; personId?: string }
export const invitePerson = (input: InviteInput) => write<InviteResult>('access/invite', input)
export const revokeGrant = (grantId: string, reason: string) => write<AccessGrant>('access/revoke', { grantId, reason })
/** Gives a person another role: the Books revoke the grant and make a new one. */
export const changeRole = (grantId: string, role: BrowserConfig['role']) => write<InviteResult>('access/role', { grantId, role })
/** Replaces an invite that no one has opened with a new one. The result has the new link once. */
export const renewInvite = (grantId: string) => write<InviteResult>('access/renew', { grantId })

export const mcpSettingsQuery = queryOptions({
	queryKey: ['mcp'],
	queryFn: ({ signal }) => read<McpSettingsView>('mcp', {}, signal),
	refetchOnWindowFocus: true,
})

export type McpSettingsChange = { enabled: boolean } | { disconnect: string }
export const saveMcpSettings = (change: McpSettingsChange) => write<McpSettingsView>('mcp', change)

export const mailQuery = queryOptions({
	queryKey: ['mail'],
	queryFn: ({ signal }) => read<MailView>('mail', {}, signal),
	staleTime: 60_000,
})

export type MailInput = { provider: MailProvider; from: string | null; resendKey?: string | null }
export const saveMail = (input: MailInput) => write<MailView>('mail', input)
export const sendTestMail = () => write<{ sent: boolean; to: string }>('mail/test')

/**
 * Downloads an export of the Books and saves it as a file. The Worker names
 * the file. An error of the export shows on the page, not as a saved file.
 */
export async function downloadExport(path: string, params: Record<string, string>) {
	let response: Response
	// An export of a closed period is stored at its first download. While another request builds it, the
	// Worker answers 202 with the progress, and this download waits for the stored copy.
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

export type DocumentFilters = { kind?: DocumentKind; unlinked?: boolean }

export const documentQuery = (id: string) =>
	queryOptions({
		queryKey: ['document', id],
		queryFn: ({ signal }) => read<StoredDocument>(`documents/${encodeURIComponent(id)}`, {}, signal),
		staleTime: 30_000,
	})

export const documentsQuery = (filters: DocumentFilters = {}) =>
	queryOptions({
		queryKey: ['documents', filters],
		queryFn: ({ signal }) =>
			read<DocumentPage>('documents', { kind: filters.kind, unlinked: filters.unlinked === undefined ? undefined : filters.unlinked ? '1' : '0', limit: '200' }, signal),
		staleTime: 30_000,
	})

/** The uploads of the last day from each client. It reads again every 2 seconds while one is on its way. */
export const uploadsQuery = queryOptions({
	queryKey: ['uploads'],
	queryFn: ({ signal }) => read<{ uploads: UploadState[] }>('uploads', {}, signal),
	refetchInterval: (query) => (query.state.data?.uploads.some(({ status }) => status === 'waiting' || status === 'receiving') ? 2000 : false),
})

export const storedExportsQuery = queryOptions({
	queryKey: ['stored-exports'],
	queryFn: ({ signal }) => read<{ exports: StoredExportRow[] }>('stored-exports', {}, signal),
	refetchInterval: (query) => (query.state.data?.exports.some(({ status }) => status === 'building') ? 2000 : false),
})

/** A signed URL as a path of this origin, so the dev server sends it on to the Worker. */
const samePath = (signed: string) => {
	const url = new URL(signed)
	return url.pathname + url.search
}

/**
 * Downloads a document. The page holds no download URL: it asks for one
 * that lasts 5 minutes when a person chooses the download, and opens it. The
 * file is an attachment, so the page stays.
 */
export async function downloadDocument(documentId: string) {
	const { downloadUrl } = await write<{ downloadUrl: string }>(`documents/${encodeURIComponent(documentId)}/download`)
	window.location.assign(samePath(downloadUrl))
}

export function linkDocument(documentId: string, link: { type: DocumentLinkType; id: string }) {
	return write<StoredDocument>(`documents/${encodeURIComponent(documentId)}/links`, link)
}

const TYPES: Record<string, string> = {
	csv: 'text/csv', pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heic', webp: 'image/webp',
}

/** The content type of a file. A phone gives no type for some photos, so the name decides then. */
export const contentTypeOf = (file: File) => TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? file.type

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * Uploads a file as a document. The browser computes the SHA-256, asks the
 * Worker for an upload URL, and sends the file there. `onProgress` gets the
 * bytes sent so far. The Worker checks the size, the type, and the hash.
 */
export async function uploadDocument(file: File, kind: DocumentKind, onProgress: (sent: number) => void): Promise<StoredDocument> {
	const bytes = await file.arrayBuffer()
	const ticket = await write<UploadTicket>('uploads', {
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
			const body = request.response as { document?: StoredDocument; error?: string } | null
			if (request.status === 201 && body?.document) resolve(body.document)
			else reject(new Error(body?.error ?? 'The Ledger did not store the file. Try again.'))
		}
		request.send(bytes)
	})
}
