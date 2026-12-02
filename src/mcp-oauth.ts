import { type Actor, hasRole } from './actor'
import { currentBooks, LedgerError } from './core'
import { boundedText, html, json, jsonError, mcpConsentPath, redirect } from './http'
import {
	authenticateOAuthClient, oauthClientAuthMethods, oauthRedirectAllowed, readOAuthClient, registerOAuthClient,
} from './mcp-oauth-client'
import { clientKey, equal, hasRecentPasskey, hmac, isNewSession, randomSecret, readSession, sameOrigin, sha256 } from './session'
import { renderMcpConsent, renderNotice } from './views'

const resourceMetadata = '/.well-known/oauth-protected-resource'
const authorizationMetadata = '/.well-known/oauth-authorization-server'
const authorizePath = '/oauth/authorize'
const tokenPath = '/oauth/token'
const registerPath = '/oauth/register'
const revokePath = '/oauth/revoke'

const scope = 'mcp'
const requestSeconds = 10 * 60
const codeSeconds = 2 * 60
const accessSeconds = 60 * 60
const connectionSeconds = 30 * 24 * 60 * 60
const requestLimit = 60
const maxActiveRequests = 1000
const maxRotationsPerConnection = 2000

const nowSeconds = () => Math.floor(Date.now() / 1000)
const timestamp = (time: number) => new Date(time * 1000).toISOString()
const secret = /^[a-f0-9]{64}$/
const accessToken = /^bpb_oat_[a-f0-9]{64}$/
const refreshToken = /^bpb_ort_[a-f0-9]{64}$/
const enabledSql = '(SELECT enabled FROM mcp_oauth_settings WHERE id = 1) = 1'

export const isOAuthAccessToken = (token: string) => accessToken.test(token)

function scopeAllowed(value: string | null) {
	if (value === null) return true
	return value.trim().split(/\s+/).filter(Boolean).every((token) => token === scope)
}

export const mcpEndpoint = (url: URL) => url.origin + '/mcp'

export function isMcpOAuthPath(path: string) {
	return [resourceMetadata, resourceMetadata + '/mcp', authorizationMetadata, authorizePath, tokenPath, registerPath, revokePath, mcpConsentPath].includes(path)
}

async function oauthEnabled(db: D1Database) {
	return await db.prepare('SELECT enabled FROM mcp_oauth_settings WHERE id = 1').first<number>('enabled') === 1
}

function supportsOAuth(url: URL) {
	return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
}

export async function mcpChallenge(db: D1Database, url: URL, hasToken: boolean) {
	if (!supportsOAuth(url) || !await oauthEnabled(db)) return 'Bearer'
	return `Bearer resource_metadata="${url.origin}${resourceMetadata}/mcp", scope="${scope}"${hasToken ? ', error="invalid_token"' : ''}`
}

export async function actorOfOAuthToken(db: D1Database, url: URL, token: string): Promise<Actor | null> {
	if (!accessToken.test(token) || !supportsOAuth(url)) return null
	return db.prepare(`
		SELECT grant.id, grant.name, grant.kind, grant.role
		FROM mcp_oauth_connections AS connection
		JOIN access_grants AS grant ON grant.id = connection.grant_id AND grant.revoked_at IS NULL
		WHERE connection.access_hash = ?1 AND connection.resource = ?2
			AND connection.access_expires_at > ?3 AND connection.expires_at > ?3 AND ${enabledSql}
	`).bind(await sha256(token), mcpEndpoint(url), nowSeconds()).first<Actor>()
}

export async function readMcpOAuthSettings(db: D1Database, url: URL, grantId: string) {
	const endpoint = mcpEndpoint(url)
	const supported = supportsOAuth(url)
	const [enabled, connections] = await Promise.all([
		oauthEnabled(db),
		db.prepare(`
			SELECT connection.id, client.name AS clientName, connection.created_at AS createdAt, connection.expires_at AS expiresAt
			FROM mcp_oauth_connections AS connection JOIN mcp_oauth_clients AS client ON client.id = connection.client_id
			WHERE connection.grant_id = ?1 AND connection.resource = ?2 AND connection.expires_at > ?3
			ORDER BY connection.created_at DESC, connection.id
		`).bind(grantId, endpoint, nowSeconds()).all<{ id: string; clientName: string; createdAt: number; expiresAt: number }>(),
	])
	return {
		endpoint,
		supported,
		enabled: supported && enabled,
		connections: connections.results.map(({ createdAt, expiresAt, ...connection }) => ({
			...connection, createdAt: timestamp(createdAt), expiresAt: timestamp(expiresAt),
		})),
	}
}

export async function setMcpOAuthEnabled(db: D1Database, enabled: boolean, grantId: string) {
	const owner = 'EXISTS (SELECT 1 FROM access_grants WHERE id = ?1 AND role = \'owner\' AND revoked_at IS NULL)'
	const next = Number(enabled)
	const logChange = db.prepare(`
		INSERT INTO change_log (changed_at, changed_by, entity_type, entity_id, action, before, after)
		SELECT ?3, ?1, 'books', 'books', 'configure',
			json_object('mcpOAuthEnabled', json(CASE WHEN enabled = 1 THEN 'true' ELSE 'false' END)),
			json_object('mcpOAuthEnabled', json(CASE WHEN ?2 = 1 THEN 'true' ELSE 'false' END))
		FROM mcp_oauth_settings WHERE id = 1 AND enabled != ?2 AND ${owner}
	`).bind(grantId, next, new Date().toISOString())
	const change = db.prepare(`UPDATE mcp_oauth_settings SET enabled = ?2 WHERE id = 1 AND ${owner}`).bind(grantId, next)
	const [, updated] = await db.batch(enabled ? [logChange, change] : [
		logChange,
		change,
		db.prepare(`DELETE FROM mcp_oauth_requests WHERE ${owner}`).bind(grantId),
		db.prepare(`DELETE FROM mcp_oauth_connections WHERE ${owner}`).bind(grantId),
	])
	return Boolean(updated?.meta.changes)
}

/** Statements that remove every pending OAuth approval and active OAuth connection of a grant. */
export function endMcpOAuthOfGrantStatements(db: D1Database, grantId: string) {
	return [
		db.prepare('DELETE FROM mcp_oauth_requests WHERE grant_id = ?1').bind(grantId),
		db.prepare('DELETE FROM mcp_oauth_connections WHERE grant_id = ?1').bind(grantId),
	]
}

export async function disconnectMcpOAuth(db: D1Database, url: URL, grantId: string, id: string) {
	await db.prepare('DELETE FROM mcp_oauth_connections WHERE id = ?1 AND grant_id = ?2 AND resource = ?3')
		.bind(id, grantId, mcpEndpoint(url)).run()
}

const noReferrer = { 'Referrer-Policy': 'no-referrer' }

function oauthError(error: string, error_description: string, status = 400, headers: Record<string, string> = {}) {
	return json({ error, error_description }, status, { ...noReferrer, ...headers })
}

function notice(text: string, status = 400) {
	return html(renderNotice({ title: 'The MCP client could not connect', text }), status, noReferrer)
}

function oauthRedirect(redirectUri: string, issuer: string, state: string | null, result: { code: string } | { error: string }) {
	const params = new URLSearchParams({ ...result, iss: issuer })
	if (state !== null) params.set('state', state)
	const separator = redirectUri.includes('?') ? '&' : '?'
	return new Response(null, { status: 303, headers: { Location: redirectUri + separator + params, 'Cache-Control': 'no-store', ...noReferrer } })
}

function hasRepeatedParams(params: URLSearchParams) {
	return new Set(params.keys()).size !== params.size
}

async function oauthForm(request: Request) {
	if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') return null
	try {
		const form = new URLSearchParams(await boundedText(request, 8192))
		return hasRepeatedParams(form) ? null : form
	} catch (error) {
		if (error instanceof LedgerError && error.status === 413) return null
		throw error
	}
}

async function authorize(request: Request, url: URL, db: D1Database, ownerToken: string) {
	const query = url.searchParams
	if (url.search.length > 8192 || hasRepeatedParams(query)) return notice('The client sent an invalid authorization request.')
	const now = nowSeconds()
	const state = query.get('state')
	const callback = query.get('redirect_uri')
	const client = await readOAuthClient(db, query.get('client_id') ?? '', now)
	if (!client || !callback || !oauthRedirectAllowed(client, callback)) return notice('The client or its callback URL is unrecognized. Start the connection again in the client.')
	const resource = mcpEndpoint(url)
	const challenge = query.get('code_challenge')
	// Registration accepts an unverified callback. Only a person's consent decision redirects there.
	if (query.get('response_type') !== 'code') return notice('The client must request an authorization code.')
	if (!scopeAllowed(query.get('scope'))) return notice('The available OAuth scope is mcp.')
	if (query.has('resource') && query.get('resource') !== resource) return notice('The client requested an endpoint outside these Books.')
	if (query.get('code_challenge_method') !== 'S256' || !challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return notice('The client must protect the authorization code with S256 PKCE.')

	const id = randomSecret()
	const requestKey = await clientKey(request, ownerToken, 'mcp-oauth-authorize')
	const [, kept] = await db.batch([
		db.prepare('DELETE FROM mcp_oauth_requests WHERE expires_at <= ?1').bind(now),
		db.prepare(`
			INSERT INTO mcp_oauth_requests (id, client_id, redirect_uri, resource, challenge, state, request_key, created_at, expires_at)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE ${enabledSql}
				AND (SELECT COUNT(*) FROM mcp_oauth_requests WHERE request_key = ?7 AND created_at > ?10) < ?11
				AND (SELECT COUNT(*) FROM mcp_oauth_requests) < ?12
		`).bind(id, client.id, callback, resource, challenge, state, requestKey, now, now + requestSeconds, now - requestSeconds, requestLimit, maxActiveRequests),
	])
	if (!kept?.meta.changes) {
		if (!await oauthEnabled(db)) return notice('MCP OAuth is unavailable on these Books.', 404)
		return notice('Start the connection again in a few minutes.', 429)
	}
	return redirect(mcpConsentPath + '?request=' + id)
}

async function consentAuthGate(
	db: D1Database,
	session: NonNullable<Awaited<ReturnType<typeof readSession>>>,
	id: string,
	post: boolean,
) {
	if (hasRecentPasskey(session)) return null
	const hasPasskey = Boolean(await db.prepare('SELECT 1 FROM passkeys WHERE person_id = ?1 AND removed_at IS NULL LIMIT 1')
		.bind(session.personId).first())
	if (hasPasskey) {
		if (post) return notice('Confirm with your passkey to approve this client.', 403)
		return redirect('/ledger/login?' + new URLSearchParams({ next: mcpConsentPath + '?request=' + id, passkey: '1' }))
	}
	if (hasRole(session.actor, 'owner')) {
		return notice('Approving an MCP client with the owner role needs a passkey. Add a passkey under Settings > Sign-in, sign in with it, and try again.', 403)
	}
	if (!isNewSession(session)) {
		if (post) return notice('Sign in again to approve this client.', 403)
		return redirect('/ledger/login?' + new URLSearchParams({ next: mcpConsentPath + '?request=' + id }))
	}
	return null
}

async function consent(request: Request, url: URL, db: D1Database) {
	const post = request.method === 'POST'
	if (post && !sameOrigin(request, url)) return notice('Submit approval from the Books.', 403)
	const form = post ? await oauthForm(request) : null
	const id = (post ? form?.get('request') : url.searchParams.get('request')) ?? ''
	const expired = () => notice('This approval has expired or was already used. Start the connection again in the client.')
	if (!secret.test(id)) return expired()
	const now = nowSeconds()
	const resource = mcpEndpoint(url)
	const pending = await db.prepare(`
		SELECT request.redirect_uri AS redirectUri, request.state, client.name AS clientName
		FROM mcp_oauth_requests AS request JOIN mcp_oauth_clients AS client ON client.id = request.client_id
		WHERE request.id = ?1 AND request.resource = ?2 AND request.expires_at > ?3 AND client.expires_at > ?3
			AND request.code_hash IS NULL AND ${enabledSql}
	`).bind(id, resource, now).first<{ redirectUri: string; state: string | null; clientName: string }>()
	if (!pending) return expired()
	const session = await readSession(request, url, db)
	if (!session) {
		if (post) return notice('Sign in to the Books before approving a client.', 401)
		return redirect('/ledger/login?' + new URLSearchParams({ next: mcpConsentPath + '?request=' + id }))
	}
	const csrf = await hmac(session.tokenHash, 'mcp-consent:' + id)
	if (!post) {
		const gate = await consentAuthGate(db, session, id, false)
		if (gate) return gate
		const callback = new URL(pending.redirectUri)
		return html(renderMcpConsent({
			clientName: pending.clientName, callback, personName: session.personName, role: session.actor.role,
			booksName: (await currentBooks(db))?.name, request: id, csrf,
		}), 200, noReferrer, { externalFormRedirect: true })
	}
	if (!equal(form?.get('csrf') ?? '', csrf)) return notice('Reload the approval page and try again.', 403)
	const open = `id = ?1 AND resource = ?2 AND expires_at > ?3 AND code_hash IS NULL AND ${enabledSql}`
	if (form?.get('decision') === 'deny') {
		const closed = await db.prepare(`DELETE FROM mcp_oauth_requests WHERE ${open}`).bind(id, resource, now).run()
		return closed.meta.changes ? oauthRedirect(pending.redirectUri, url.origin, pending.state, { error: 'access_denied' }) : expired()
	}
	if (form?.get('decision') !== 'allow') return notice('Choose whether to allow the connection.')
	const gate = await consentAuthGate(db, session, id, true)
	if (gate) return gate
	const code = randomSecret()
	const approved = await db.prepare(`
		UPDATE mcp_oauth_requests SET grant_id = ?4, code_hash = ?5, expires_at = ?6, state = NULL
		WHERE ${open} AND EXISTS (SELECT 1 FROM access_grants WHERE id = ?4 AND revoked_at IS NULL)
	`).bind(id, resource, now, session.actor.id, await sha256(code), now + codeSeconds).run()
	return approved.meta.changes ? oauthRedirect(pending.redirectUri, url.origin, pending.state, { code }) : expired()
}

async function pkceChallenge(verifier: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
	return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

async function exchange(request: Request, url: URL, db: D1Database, revoke: boolean) {
	const form = await oauthForm(request)
	if (!form) return oauthError('invalid_request', 'Send one value per parameter as form data.')
	const now = nowSeconds()
	const client = await authenticateOAuthClient(request, db, form, now)
	if (!client) {
		const headers: Record<string, string> = request.headers.has('authorization') ? { 'WWW-Authenticate': 'Basic realm="MCP OAuth"' } : {}
		return oauthError('invalid_client', 'Client authentication failed.', 401, headers)
	}
	const resource = mcpEndpoint(url)
	if (form.has('resource') && form.get('resource') !== resource) return oauthError('invalid_target', 'Request the MCP endpoint of these Books.')
	if (!scopeAllowed(form.get('scope'))) return oauthError('invalid_scope', 'The available scope is mcp.')
	if (revoke) {
		const token = form.get('token') ?? ''
		if (!token) return oauthError('invalid_request', 'Send the token to revoke.')
		if (accessToken.test(token) || refreshToken.test(token)) {
			await db.prepare(`
				DELETE FROM mcp_oauth_connections WHERE client_id = ?1 AND resource = ?2 AND (access_hash = ?3 OR refresh_hash = ?3)
			`).bind(client.id, resource, await sha256(token)).run()
		}
		return new Response(null, { headers: { 'Cache-Control': 'no-store', ...noReferrer } })
	}

	const access = 'bpb_oat_' + randomSecret()
	const refresh = 'bpb_ort_' + randomSecret()
	const [accessHash, refreshHash] = await Promise.all([sha256(access), sha256(refresh)])
	const rejected = () => oauthError('invalid_grant', 'The code or refresh token is invalid or has expired.')
	let expiry: number
	if (form.get('grant_type') === 'authorization_code') {
		const code = form.get('code') ?? ''
		const verifier = form.get('code_verifier') ?? ''
		const callback = form.get('redirect_uri')
		if (!secret.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !callback) return rejected()
		const [codeHash, challenge] = await Promise.all([sha256(code), pkceChallenge(verifier)])
		const id = crypto.randomUUID()
		expiry = Math.min(now + connectionSeconds, client.expiresAt)
		if (expiry <= now) return rejected()
		// The insert and removal commit together. A parallel exchange cannot see the same code twice.
		const [, kept] = await db.batch([
			db.prepare('DELETE FROM mcp_oauth_connections WHERE expires_at <= ?1').bind(now),
			db.prepare(`
				INSERT INTO mcp_oauth_connections (id, client_id, grant_id, resource, created_at, expires_at, access_hash, access_expires_at, refresh_hash)
				SELECT ?1, request.client_id, request.grant_id, request.resource, ?2, ?3, ?4, ?5, ?6
				FROM mcp_oauth_requests AS request
				JOIN access_grants AS grant ON grant.id = request.grant_id AND grant.revoked_at IS NULL
				WHERE request.code_hash = ?7 AND request.client_id = ?8 AND request.resource = ?9
					AND request.redirect_uri = ?10 AND request.challenge = ?11 AND request.expires_at > ?2 AND ?3 > ?2 AND ${enabledSql}
			`).bind(id, now, expiry, accessHash, Math.min(now + accessSeconds, expiry), refreshHash, codeHash, client.id, resource, callback, challenge),
			db.prepare(`
				DELETE FROM mcp_oauth_requests WHERE code_hash = ?1 AND EXISTS (SELECT 1 FROM mcp_oauth_connections WHERE id = ?2)
			`).bind(codeHash, id),
		])
		if (!kept?.meta.changes) return rejected()
	} else if (form.get('grant_type') === 'refresh_token') {
		const token = form.get('refresh_token') ?? ''
		if (!refreshToken.test(token)) return rejected()
		const previous = await sha256(token)
		const current = `refresh_hash = ?1 AND client_id = ?2 AND resource = ?3 AND expires_at > ?4 AND ${enabledSql}
			AND EXISTS (SELECT 1 FROM access_grants WHERE id = mcp_oauth_connections.grant_id AND revoked_at IS NULL)
			AND (SELECT COUNT(*) FROM mcp_oauth_used_refresh_tokens WHERE connection_id = mcp_oauth_connections.id) < ${maxRotationsPerConnection}`
		const [, , rotated] = await db.batch<{ expires_at: number }>([
			db.prepare(`
				DELETE FROM mcp_oauth_connections WHERE client_id = ?2 AND resource = ?3
					AND id = (SELECT connection_id FROM mcp_oauth_used_refresh_tokens WHERE token_hash = ?1)
			`).bind(previous, client.id, resource),
			db.prepare(`
				INSERT INTO mcp_oauth_used_refresh_tokens (token_hash, connection_id)
				SELECT ?1, id FROM mcp_oauth_connections WHERE ${current}
			`).bind(previous, client.id, resource, now),
			db.prepare(`
				UPDATE mcp_oauth_connections SET access_hash = ?5, access_expires_at = MIN(expires_at, ?6), refresh_hash = ?7
				WHERE ${current} RETURNING expires_at
			`).bind(previous, client.id, resource, now, accessHash, now + accessSeconds, refreshHash),
		])
		const row = rotated?.results[0]
		if (!row) return rejected()
		expiry = row.expires_at
	} else return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.')

	return json({
		access_token: access, token_type: 'Bearer', expires_in: Math.min(accessSeconds, expiry - now), refresh_token: refresh, scope,
	}, 200, { 'Pragma': 'no-cache', ...noReferrer })
}

export async function serveMcpOAuth(request: Request, url: URL, db: D1Database, ownerToken: string | undefined) {
	const path = url.pathname
	const browserRoute = path === authorizePath || path === mcpConsentPath
	if (!ownerToken || !supportsOAuth(url) || !await oauthEnabled(db)) {
		return browserRoute ? notice('MCP OAuth is unavailable on these Books.', 404) : jsonError('MCP OAuth is unavailable.', 404)
	}
	const allow = path === registerPath || path === tokenPath || path === revokePath ? 'POST' : path === mcpConsentPath ? 'GET, POST' : 'GET'
	if (!allow.split(', ').includes(request.method)) return jsonError('Method not allowed.', 405, { Allow: allow })
	if (path === resourceMetadata || path === resourceMetadata + '/mcp') {
		return json({ resource: mcpEndpoint(url), authorization_servers: [url.origin], scopes_supported: [scope], bearer_methods_supported: ['header'] })
	}
	if (path === authorizationMetadata) {
		return json({
			issuer: url.origin,
			authorization_endpoint: url.origin + authorizePath,
			token_endpoint: url.origin + tokenPath,
			registration_endpoint: url.origin + registerPath,
			revocation_endpoint: url.origin + revokePath,
			authorization_response_iss_parameter_supported: true,
			response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
			scopes_supported: [scope], code_challenge_methods_supported: ['S256'],
			token_endpoint_auth_methods_supported: oauthClientAuthMethods, revocation_endpoint_auth_methods_supported: oauthClientAuthMethods,
		})
	}
	if (path === registerPath) return registerOAuthClient(request, db, ownerToken)
	if (path === tokenPath || path === revokePath) return exchange(request, url, db, path === revokePath)
	if (path === authorizePath) return authorize(request, url, db, ownerToken)
	return consent(request, url, db)
}
