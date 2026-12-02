import { z } from 'zod'
import { LedgerError } from './core'
import { json, jsonBody, jsonError } from './http'
import { clientKey, equal, randomSecret, sha256 } from './session'

const registrationWindowSeconds = 60 * 60
const registrationLimit = 60
const maxActiveClients = 2000
const clientLifetimeSeconds = 90 * 24 * 60 * 60
const clientAuthMethodSchema = z.enum(['none', 'client_secret_basic', 'client_secret_post'])
export const oauthClientAuthMethods = clientAuthMethodSchema.options

// Compare the raw URI around the port. URL parsing normalizes paths and hosts,
// which would also allow changes other than the one RFC 8252 requires.
const loopback = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::[0-9]{1,5})?(?=\/|\?|$)(.*)$/i
const responseParams = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri']

function redirectUriIsValid(value: string) {
	const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1]
	if (!authority || authority.includes('@') || /[^a-z\d._~:/?\[\]@!$&'()*+,;=%-]|%(?![\da-f]{2})/i.test(value)) return false
	const url = URL.parse(value)
	return Boolean(url && (url.protocol === 'https:' || loopback.test(value))
		&& /^(?:[a-z\d.-]+|\[[a-f\d:.]+\])$/i.test(url.hostname)
		&& !responseParams.some((key) => url.searchParams.has(key)))
}

const redirectUrisSchema = z.array(z.string().max(2048).refine(redirectUriIsValid)).min(1).max(8)
const clientNameSchema = z.string().trim().min(1).max(120).refine((name) => !/[\p{Cc}\p{Cf}]/u.test(name))
const clientIdSchema = z.string().regex(/^mcp_[0-9a-f]{64}$/)
const grantTypes = ['authorization_code', 'refresh_token'] as const
const registrationSchema = z.object({
	client_name: clientNameSchema.default('MCP client'),
	token_endpoint_auth_method: clientAuthMethodSchema.default('client_secret_basic'),
	grant_types: z.array(z.enum(grantTypes)).min(1).max(grantTypes.length)
		.refine((types) => types.includes('authorization_code') && new Set(types).size === types.length).optional(),
	response_types: z.tuple([z.literal('code')]).optional(),
})

const clientFields = {
	id: clientIdSchema,
	name: clientNameSchema,
	redirectUris: z.string().transform((value, context): unknown => {
		try {
			return JSON.parse(value)
		} catch {
			context.addIssue({ code: 'custom', message: 'Invalid stored redirect URIs' })
			return z.NEVER
		}
	}).pipe(redirectUrisSchema),
	expiresAt: z.int(),
}
const storedClientSchema = z.discriminatedUnion('authMethod', [
	z.object({ ...clientFields, authMethod: z.literal('none'), secretHash: z.null() }),
	z.object({ ...clientFields, authMethod: z.enum(['client_secret_basic', 'client_secret_post']), secretHash: z.string() }),
])
type StoredClient = z.infer<typeof storedClientSchema>
export type OAuthClient = Pick<StoredClient, 'id' | 'name' | 'redirectUris' | 'expiresAt'>

function publicClient({ id, name, redirectUris, expiresAt }: StoredClient): OAuthClient {
	return { id, name, redirectUris, expiresAt }
}

async function readStoredClient(db: D1Database, clientId: string, now: number) {
	if (!clientIdSchema.safeParse(clientId).success) return null
	const row = await db.prepare(`
		SELECT id, name, redirect_uris AS redirectUris, auth_method AS authMethod,
			secret_hash AS secretHash, expires_at AS expiresAt
		FROM mcp_oauth_clients WHERE id = ?1 AND expires_at > ?2
	`).bind(clientId, now).first()
	return row ? storedClientSchema.parse(row) : null
}

export async function readOAuthClient(db: D1Database, clientId: string, now = Math.floor(Date.now() / 1000)): Promise<OAuthClient | null> {
	const client = await readStoredClient(db, clientId, now)
	return client ? publicClient(client) : null
}

export function oauthRedirectAllowed(client: OAuthClient, redirectUri: string) {
	if (redirectUri.length > 2048 || !redirectUriIsValid(redirectUri)) return false
	if (client.redirectUris.includes(redirectUri)) return true
	const requested = loopback.exec(redirectUri)
	if (!requested) return false
	const requestedOrigin = requested[1]!.toLowerCase()
	return client.redirectUris.some((registered) => {
		const candidate = loopback.exec(registered)
		return candidate && candidate[1]!.toLowerCase() === requestedOrigin && candidate[2] === requested[2]
	})
}

export async function registerOAuthClient(request: Request, db: D1Database, ownerToken: string): Promise<Response> {
	const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
	if (contentType !== 'application/json') {
		return jsonError('invalid_client_metadata', 400, undefined, { error_description: 'Send client metadata as JSON.' })
	}
	let body: Record<string, unknown>
	try {
		body = await jsonBody(request)
	} catch (error) {
		if (!(error instanceof LedgerError)) throw error
		return jsonError('invalid_client_metadata', error.status, undefined, { error_description: error.message })
	}

	const redirectUris = redirectUrisSchema.safeParse(body.redirect_uris)
	if (!redirectUris.success) {
		return jsonError('invalid_redirect_uri', 400, undefined, { error_description: 'Provide HTTPS callback URIs or HTTP loopback callback URIs.' })
	}
	const registration = registrationSchema.safeParse(body)
	if (!registration.success) {
		return jsonError('invalid_client_metadata', 400, undefined, { error_description: 'Unsupported client name, token authentication method, grant type, or response type.' })
	}

	const now = Math.floor(Date.now() / 1000)
	const expiresAt = now + clientLifetimeSeconds
	const { client_name: name, token_endpoint_auth_method: method } = registration.data
	const id = 'mcp_' + randomSecret()
	const secret = method === 'none' ? null : randomSecret()
	const [key, secretHash] = await Promise.all([
		clientKey(request, ownerToken, 'mcp-oauth-registration'),
		secret ? sha256(secret) : null,
	])
	const insert = db.prepare(`
		INSERT INTO mcp_oauth_clients (id, name, redirect_uris, auth_method, secret_hash, registration_key, created_at, expires_at)
		SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
		WHERE NOT EXISTS (
			SELECT 1 FROM mcp_oauth_clients WHERE registration_key = ?6 AND created_at > ?9
			LIMIT 1 OFFSET ?10
		) AND (SELECT COUNT(*) FROM mcp_oauth_clients WHERE expires_at > ?7) < ?11
	`).bind(id, name, JSON.stringify(redirectUris.data), method, secretHash, key, now, expiresAt,
		now - registrationWindowSeconds, registrationLimit - 1, maxActiveClients)
	const [, result] = await db.batch([
		db.prepare(`
			DELETE FROM mcp_oauth_clients WHERE id IN (
				SELECT id FROM mcp_oauth_clients WHERE expires_at <= ?1 ORDER BY expires_at LIMIT 64
			)
		`).bind(now),
		insert,
	])
	if (!result?.meta.changes) {
		return jsonError('temporarily_unavailable', 429, { 'Retry-After': String(registrationWindowSeconds) }, {
			error_description: 'Too many MCP client registrations. Try again later.',
		})
	}

	return json({
		client_id: id,
		client_name: name,
		client_id_issued_at: now,
		...(secret ? { client_secret: secret, client_secret_expires_at: expiresAt } : {}),
		redirect_uris: redirectUris.data,
		token_endpoint_auth_method: method,
		grant_types: grantTypes,
		response_types: ['code'],
	}, 201, { Pragma: 'no-cache' })
}

function parseBasic(authorization: string) {
	const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization)?.[1]
	if (!encoded || encoded.length > 1024) return null
	try {
		const credentials = atob(encoded)
		const separator = credentials.indexOf(':')
		if (separator === -1) return null
		return {
			id: decodeURIComponent(credentials.slice(0, separator).replaceAll('+', ' ')),
			secret: decodeURIComponent(credentials.slice(separator + 1).replaceAll('+', ' ')),
		}
	} catch {
		return null
	}
}

export async function authenticateOAuthClient(
	request: Request,
	db: D1Database,
	form: URLSearchParams,
	now = Math.floor(Date.now() / 1000),
): Promise<OAuthClient | null> {
	const ids = form.getAll('client_id')
	const secrets = form.getAll('client_secret')
	if (ids.length > 1 || secrets.length > 1) return null

	const authorization = request.headers.get('authorization')
	if (authorization !== null) {
		const basic = parseBasic(authorization)
		if (!basic || secrets.length || (ids.length && ids[0] !== basic.id)) return null
		const client = await readStoredClient(db, basic.id, now)
		if (client?.authMethod !== 'client_secret_basic' || !equal(await sha256(basic.secret), client.secretHash)) return null
		return publicClient(client)
	}
	const client = ids[0] ? await readStoredClient(db, ids[0], now) : null
	if (!client || client.authMethod === 'client_secret_basic') return null
	const secret = secrets[0]
	if (client.authMethod === 'none') return secret === undefined ? publicClient(client) : null
	if (!secret || secret.length > 1024 || !equal(await sha256(secret), client.secretHash)) return null
	return publicClient(client)
}
