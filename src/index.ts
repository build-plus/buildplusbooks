import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import {
	balanceSheetSchema,
	configureBooks,
	configureBooksSchema,
	getBalanceSheet,
	getBooksConfig,
	getJournalEntry,
	getJournalEntrySchema,
	getProfitAndLoss,
	LedgerError,
	listJournalEntries,
	listJournalEntriesSchema,
	postJournalEntry,
	postJournalEntrySchema,
	profitAndLossSchema,
	reverseJournalEntry,
	reverseJournalEntrySchema,
} from './core'
import { importBankCsv, importBankCsvSchema } from './csv'
import {
	getInvoice,
	getInvoiceSchema,
	issueInvoice,
	issueInvoiceSchema,
	listContacts,
	listContactsSchema,
	saveContact,
	saveContactSchema,
	saveInvoice,
	saveInvoiceSchema,
} from './documents'
import { renderLedger, renderLogin } from './views'
import agentSetup from '../llms.txt'

interface Env {
	DB: D1Database
	LEDGER_AGENT_TOKEN?: string
	LEDGER_VIEW_TOKEN?: string
	LEDGER_TAX_KEY?: string
}

const encoder = new TextEncoder()
const browserCookie = 'ledger_view'
const sessionSeconds = 12 * 60 * 60

function hex(bytes: ArrayBuffer) {
	return Array.from(new Uint8Array(bytes), (byte) =>
		byte.toString(16).padStart(2, '0'),
	).join('')
}

function equal(left: string, right: string) {
	if (left.length !== right.length) return false
	let difference = 0
	for (let index = 0; index < left.length; index++) {
		difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
	}
	return difference === 0
}

async function matchesToken(candidate: string, secret: string | undefined) {
	if (!secret || candidate.length > 1024) return false
	const [candidateHash, secretHash] = await Promise.all(
		[candidate, secret].map((value) =>
			crypto.subtle.digest('SHA-256', encoder.encode(value)),
		),
	)
	return equal(hex(candidateHash), hex(secretHash))
}

async function signExpiration(expiration: string, secret: string) {
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	)
	return hex(await crypto.subtle.sign('HMAC', key, encoder.encode('view:' + expiration)))
}

async function canView(request: Request, secret: string | undefined) {
	const cookie = request.headers.get('cookie')?.split(';')
		.map((part) => part.trim())
		.find((part) => part.startsWith(browserCookie + '='))
	const match = cookie?.slice(browserCookie.length + 1).match(/^(\d{10,12})\.([a-f0-9]{64})$/)
	if (!secret || !match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false
	return equal(match[2], await signExpiration(match[1], secret))
}

function sessionCookie(value: string, maxAge: number, url: URL) {
	const secure = url.protocol === 'https:' ? '; Secure' : ''
	return browserCookie + '=' + value + '; Path=/ledger; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + secure
}

function sameOrigin(request: Request, url: URL) {
	const origin = request.headers.get('origin')
	return origin === null || origin === url.origin
}

async function boundedText(request: Request, maxSize: number) {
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

function html(content: string, status = 200) {
	return new Response(content, {
		status,
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			'Referrer-Policy': 'same-origin',
		},
	})
}

function jsonError(message: string, status: number, headers?: HeadersInit) {
	return Response.json({ error: message }, { status, headers })
}

function redirect(location: string, cookie?: string) {
	const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' })
	if (cookie) headers.set('Set-Cookie', cookie)
	return new Response(null, { status: 303, headers })
}

async function serveMcp(request: Request, url: URL, env: Env) {
	if (!env.LEDGER_AGENT_TOKEN) return jsonError('Set the agent token on this Worker.', 503)
	if (!sameOrigin(request, url)) return jsonError('Origin is not allowed.', 403)
	const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1] ?? ''
	if (!await matchesToken(bearer, env.LEDGER_AGENT_TOKEN)) {
		return jsonError('An agent bearer token is required.', 401, { 'WWW-Authenticate': 'Bearer' })
	}

	const server = new McpServer({ name: 'build-plus-books', version: '0.1.0' })
	function tool<Args>(
		name: string,
		description: string,
		inputSchema: z.ZodType<Args>,
		call: (args: Args) => Promise<unknown>,
		readOnlyHint = false,
	) {
		server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint } }, async (value) => {
			try {
				const result = await call(inputSchema.parse(value))
				return { structuredContent: { result }, content: [{ type: 'text', text: JSON.stringify(result) }] }
			} catch (error) {
				const text = error instanceof LedgerError || error instanceof z.ZodError
					? error.message
					: 'The Ledger could not complete the tool call.'
				return { isError: true, content: [{ type: 'text', text }] }
			}
		})
	}
	const db = env.DB
	tool('get_books_config', 'Read the Books settings, chart of accounts and coding dimensions.', z.object({}), () => getBooksConfig(db), true)
	tool('configure_books', 'Set up Books or save chart and coding settings. Account classes are fixed after posting.', configureBooksSchema, (args) => configureBooks(db, args))
	tool('post_journal_entry', 'Post a balanced Journal Entry. Use signed integer strings in minor units. Debits are positive.', postJournalEntrySchema, (args) => postJournalEntry(db, args))
	tool('reverse_journal_entry', 'Post an equal and opposite Journal Entry on the selected posting date.', reverseJournalEntrySchema, (args) => reverseJournalEntry(db, args))
	tool('list_journal_entries', 'List posted entries by date and optional Ledger Account. Use the returned cursor for the next page.', listJournalEntriesSchema, (args) => listJournalEntries(db, args), true)
	tool('get_journal_entry', 'Read a posted Journal Entry with all its lines and source references.', getJournalEntrySchema, (args) => getJournalEntry(db, args.entryId), true)
	tool('get_profit_and_loss', 'Read accrual P&L for an inclusive date range.', profitAndLossSchema, (args) => getProfitAndLoss(db, args), true)
	tool('get_balance_sheet', 'Read the accrual Balance Sheet through the given date.', balanceSheetSchema, (args) => getBalanceSheet(db, args), true)
	tool('save_contact', 'Save contact and tax details. Tax registration numbers are protected and masked in output.', saveContactSchema, (args) => saveContact(db, args, env.LEDGER_TAX_KEY))
	tool('list_contacts', 'Find Contacts by name and read their basic details.', listContactsSchema, (args) => listContacts(db, args), true)
	tool('save_invoice', 'Save a draft customer Invoice. Unit prices and tax amounts use minor-unit strings.', saveInvoiceSchema, (args) => saveInvoice(db, args))
	tool('get_invoice', 'Read a customer Invoice and its posting links.', getInvoiceSchema, (args) => getInvoice(db, args.invoiceId), true)
	tool('issue_invoice', 'Finalize a draft Invoice and post its accrual in one operation.', issueInvoiceSchema, (args) => issueInvoice(db, args))
	tool('import_bank_csv', 'Preview a bank CSV or post selected rows. Supply header names as the column mapping. Use row numbers from the preview to code or match each row.', importBankCsvSchema, (args) => importBankCsv(db, args))

	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	})
	await server.connect(transport)
	let parsedBody: unknown
	if (request.method === 'POST' && request.headers.get('content-type')?.includes('application/json')) {
		try {
			parsedBody = JSON.parse(await boundedText(request, 480_000))
		} catch (error) {
			if (error instanceof LedgerError) return jsonError(error.message, error.status)
			return jsonError('Invalid JSON request.', 400)
		}
	}
	const response = await transport.handleRequest(request, { parsedBody })
	const headers = new Headers(response.headers)
	headers.set('Cache-Control', 'no-store')
	return new Response(response.body, { status: response.status, headers })
}

async function serveBrowser(request: Request, url: URL, env: Env) {
	if (request.method === 'POST' && url.pathname === '/ledger/login') {
		if (!sameOrigin(request, url)) return jsonError('Origin is not allowed.', 403)
		if (!env.LEDGER_VIEW_TOKEN) return html(renderLogin({ error: 'Set the browser view token on this Worker.' }), 503)
		const token = new URLSearchParams(await boundedText(request, 4096)).get('token') ?? ''
		if (!await matchesToken(token, env.LEDGER_VIEW_TOKEN)) return html(renderLogin({ error: 'The view token is incorrect.' }), 401)
		const expiration = String(Math.floor(Date.now() / 1000) + sessionSeconds)
		const signature = await signExpiration(expiration, env.LEDGER_VIEW_TOKEN)
		return redirect('/ledger', sessionCookie(expiration + '.' + signature, sessionSeconds, url))
	}
	if (request.method === 'POST' && url.pathname === '/ledger/logout') {
		if (!sameOrigin(request, url)) return jsonError('Origin is not allowed.', 403)
		return redirect('/ledger', sessionCookie('', 0, url))
	}
	if (request.method !== 'GET') return jsonError('Method not allowed.', 405)
	if (!await canView(request, env.LEDGER_VIEW_TOKEN)) return html(renderLogin({}))
	const selection = listJournalEntriesSchema.safeParse({
		accountId: url.searchParams.get('accountId') || undefined,
		from: url.searchParams.get('from') || undefined,
		to: url.searchParams.get('to') || undefined,
		cursor: url.searchParams.get('cursor') || undefined,
		limit: 25,
	})
	const config = await getBooksConfig(env.DB)
	if (!selection.success) {
		return html(renderLedger({ config, page: { entries: [], nextCursor: null }, error: 'Choose a valid date range or return to the Journal tab.' }), 400)
	}
	const entryId = getJournalEntrySchema.safeParse({ entryId: url.searchParams.get('entryId') })
	try {
		const [page, selectedEntry] = await Promise.all([
			listJournalEntries(env.DB, selection.data),
			entryId.success ? getJournalEntry(env.DB, entryId.data.entryId) : undefined,
		])
		return html(renderLedger({ config, page, selectedEntry, ...selection.data }))
	} catch (error) {
		if (!(error instanceof LedgerError)) throw error
		return html(renderLedger({ config, page: { entries: [], nextCursor: null }, error: error.message, ...selection.data }), error.status)
	}
}

export default {
	async fetch(request: Request, env: Env) {
		const url = new URL(request.url)
		try {
			if (url.pathname === '/mcp') return await serveMcp(request, url, env)
			if (['/ledger', '/ledger/login', '/ledger/logout'].includes(url.pathname)) {
				return await serveBrowser(request, url, env)
			}
			if (request.method === 'GET' && url.pathname === '/favicon.ico') return new Response(null, { status: 204 })
			if (request.method === 'GET' && url.pathname === '/') return redirect('/ledger')
			if (request.method === 'GET' && url.pathname === '/llms.txt') {
				return new Response(agentSetup, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
			}
			return jsonError('Not found.', 404)
		} catch (error) {
			if (error instanceof LedgerError) return jsonError(error.message, error.status)
			return jsonError('The Ledger could not complete the request.', 500)
		}
	},
} satisfies ExportedHandler<Env>
