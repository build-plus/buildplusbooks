import { LedgerError } from './core'

/** The responses and the request checks that the pages and the JSON routes of the browser share. */

export const securityHeaders = {
	'Cache-Control': 'no-store',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'same-origin',
}

/** A page that the Worker renders itself. The sign-in script can request pages from this origin. */
export function html(
	content: string,
	status = 200,
	headers: Record<string, string> = {},
	{ script = false, externalFormRedirect = false }: { script?: boolean; externalFormRedirect?: boolean } = {},
) {
	// Omit form-action when a server-rendered form redirects to a third-party callback:
	// Chromium checks form-action across redirect hops and rejects IPv6 literals like [::1].
	const formAction = externalFormRedirect ? '' : "form-action 'self'; "
	return new Response(content, {
		status,
		headers: {
			...securityHeaders,
			...headers,
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': "default-src 'none'; " + (script ? "script-src 'self'; connect-src 'self'; " : '')
				+ `style-src 'unsafe-inline'; ${formAction}base-uri 'none'; frame-ancestors 'none'`,
		},
	})
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
	return Response.json(body, { status, headers: { ...securityHeaders, ...headers } })
}

export function jsonError(message: string, status: number, headers?: HeadersInit, more: Record<string, unknown> = {}) {
	return Response.json({ error: message, ...more }, { status, headers: { ...securityHeaders, ...Object.fromEntries(new Headers(headers)) } })
}

export function redirect(location: string, cookie?: string) {
	const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' })
	if (cookie) headers.set('Set-Cookie', cookie)
	return new Response(null, { status: 303, headers })
}

export async function boundedText(request: Request, maxSize: number) {
	if (Number(request.headers.get('content-length')) > maxSize) {
		throw new LedgerError('Request is too large.', 413)
	}
	if (!request.body) return ''
	const reader = request.body.getReader()
	const decoder = new TextDecoder()
	let size = 0
	let text = ''
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) return text + decoder.decode()
			size += value.byteLength
			if (size > maxSize) {
				await reader.cancel()
				throw new LedgerError('Request is too large.', 413)
			}
			text += decoder.decode(value, { stream: true })
		}
	} finally {
		reader.releaseLock()
	}
}

/**
 * The JSON object of a write from the browser. A write takes JSON only, so a
 * form of another site cannot send it.
 * @throws {LedgerError} 415 for another content type, 400 for a body that is not a JSON object
 */
export async function jsonBody(request: Request, maxSize = 16_384): Promise<Record<string, unknown>> {
	if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
		throw new LedgerError('Send the request as JSON.', 415)
	}
	let value: unknown
	try {
		value = JSON.parse(await boundedText(request, maxSize))
	} catch (error) {
		if (error instanceof LedgerError) throw error
		throw new LedgerError('Invalid JSON request.', 400)
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LedgerError('Invalid JSON request.', 400)
	return value as Record<string, unknown>
}

/** The pages of the browser app. Each one opens the same app, which reads the path. */
export const appPaths = /^\/ledger(?:\/(?:invoices|payables|contacts|scenarios)(?:\/[^/]+)?|\/(?:settings|exports|documents)(?:\/[a-z-]+)?)?\/?$/

/** The Markdown file of the scenarios. The Worker writes its content. */
export const scenarioPaths = /^\/ledger\/scenarios\.md$/

export const mcpConsentPath = '/ledger/oauth/consent'

/** A page of the browser app on this origin to open after sign-in, or the Ledger. */
export function ledgerPage(next: string | null | undefined, url: URL) {
	if (!next || !next.startsWith('/ledger')) return '/ledger'
	try {
		const target = new URL(next, url)
		return target.origin === url.origin && (appPaths.test(target.pathname) || scenarioPaths.test(target.pathname) || target.pathname === mcpConsentPath)
			? target.pathname + target.search : '/ledger'
	} catch {
		return '/ledger'
	}
}
