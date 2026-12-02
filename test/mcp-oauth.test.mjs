import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import test from 'node:test'
import { auth, discoverOAuthServerInfo } from '@modelcontextprotocol/sdk/client/auth.js'
import { ownerSession, passkeySignIn, personSession, postJson } from './webauthn.mjs'
import { agentToken, connect, startWorker } from './worker.mjs'

const redirectUri = 'http://127.0.0.1:49152/callback'
const settingsPath = '/ledger/api/mcp'
const hash = (value) => createHash('sha256').update(value).digest('base64url')

async function expectJson(response, status) {
	const body = await response.json()
	assert.equal(response.status, status, JSON.stringify(body))
	return body
}

function postForm(url, fields, headers = {}) {
	return fetch(url, { method: 'POST', body: new URLSearchParams(fields), headers, redirect: 'manual' })
}

function locationOf(response, origin) {
	assert.equal(response.status, 303)
	const location = response.headers.get('location')
	assert.ok(location)
	return new URL(location, origin)
}

// The consent page is the OAuth browser interface. Read its form the way a
// browser would submit the authorization request and CSRF proof it received.
async function consentForm(response) {
	assert.equal(response.status, 200)
	const html = await response.text()
	return Object.fromEntries(['request', 'csrf'].map((name) => {
		const input = html.match(new RegExp(`<input\\b[^>]*\\bname="${name}"[^>]*>`, 'i'))?.[0]
		const value = input?.match(/\bvalue="([^"]+)"/i)?.[1]
		assert.ok(value, `The consent form has no ${name} value.`)
		return [name, value]
	}))
}

test('Each Worker authorizes MCP clients using its Books sign-in and grant', { timeout: 120_000 }, async (t) => {
	const { url } = await startWorker(t, { documents: false })
	const mcpUrl = url + '/mcp'
	const owner = await connect(t, url, agentToken)
	const browserOwner = await ownerSession(url, agentToken)
	const reader = await personSession(url, owner.call, { name: 'MCP Reader', role: 'viewer' })
	const openMcp = (token) => fetch(mcpUrl, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {} })
	const getSettings = (cookie) => fetch(url + settingsPath, { headers: { Cookie: cookie } }).then((response) => expectJson(response, 200))

	const challenge = await openMcp()
	assert.equal(challenge.status, 401)
	const metadataUrl = challenge.headers.get('www-authenticate')?.match(/resource_metadata="([^"]+)"/)?.[1]
	assert.equal(metadataUrl, url + '/.well-known/oauth-protected-resource/mcp')
	const { authorizationServerMetadata: metadata, resourceMetadata } = await discoverOAuthServerInfo(new URL(mcpUrl), {
		resourceMetadataUrl: new URL(metadataUrl),
	})
	assert.equal(resourceMetadata.resource, mcpUrl)
	assert.deepEqual(resourceMetadata.authorization_servers, [url])
	assert.equal(metadata.issuer, url)
	assert.ok(metadata.code_challenge_methods_supported.includes('S256'))
	assert.ok(metadata.grant_types_supported.includes('refresh_token'))

	const register = (overrides = {}) => fetch(metadata.registration_endpoint, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			client_name: 'Accounting client', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...overrides,
		}),
	})
	const client = await expectJson(await register(), 201)
	assert.ok(client.client_id)
	assert.equal(client.client_secret, undefined)
	const otherClient = await expectJson(await register({ client_name: 'Other accounting client' }), 201)
	for (const invalidCallback of [
		'http://example.invalid/callback',
		'https://example.invalid/callback?code=reserved',
		'https://example.org%3bstyle-src/callback',
	]) {
		const invalidClient = await expectJson(await register({ redirect_uris: [invalidCallback] }), 400)
		assert.equal(invalidClient.error, 'invalid_redirect_uri')
	}

	function begin(clientId = client.client_id) {
		const verifier = randomBytes(32).toString('base64url')
		const state = randomBytes(24).toString('base64url')
		const fields = {
			client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'mcp', resource: mcpUrl,
			code_challenge: hash(verifier), code_challenge_method: 'S256', state,
		}
		const authorize = (cookie, overrides = {}) => {
			const authorizeUrl = new URL(metadata.authorization_endpoint)
			authorizeUrl.search = new URLSearchParams({ ...fields, ...overrides })
			return fetch(authorizeUrl, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} })
		}
		const exchange = (code, overrides = {}) => postForm(metadata.token_endpoint, {
			grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier,
			redirect_uri: redirectUri, resource: mcpUrl, ...overrides,
		})
		return { authorize, exchange, state }
	}

	function verifyCallback(response, state, expectedUri = redirectUri) {
		const callback = locationOf(response, url)
		const separator = expectedUri.includes('?') ? '&' : '?'
		assert.ok(response.headers.get('location')?.startsWith(expectedUri + separator))
		assert.equal(callback.searchParams.get('state'), state)
		assert.equal(callback.searchParams.get('iss'), url)
		return callback.searchParams
	}

	async function openConsent(authorization, cookie) {
		const consent = locationOf(await authorization.authorize(cookie), url)
		assert.equal(consent.origin, url)
		assert.equal(consent.pathname, '/ledger/oauth/consent')
		return { url: consent, fields: await consentForm(await fetch(consent, { headers: { Cookie: cookie } })) }
	}

	function submitConsent(consent, cookie, decision = 'allow', overrides = {}) {
		return postForm(consent.url, { ...consent.fields, decision, ...overrides }, { Origin: url, Cookie: cookie })
	}

	async function approve(authorization, cookie) {
		const consent = await openConsent(authorization, cookie)
		const parameters = verifyCallback(await submitConsent(consent, cookie), authorization.state)
		const code = parameters.get('code')
		assert.ok(code)
		return code
	}

	const refresh = (token, overrides = {}) => postForm(metadata.token_endpoint, {
		grant_type: 'refresh_token', refresh_token: token, client_id: client.client_id, resource: mcpUrl, ...overrides,
	})

	await t.test('Redirects, resources, and consent are validated before an authorization code is returned', async () => {
		const unregistered = await begin().authorize(reader.cookie, { redirect_uri: 'https://example.invalid/callback' })
		assert.equal(unregistered.status, 400)
		assert.equal(unregistered.headers.get('location'), null)
		const wrongResource = await begin().authorize(reader.cookie, { resource: url + '/exports/' })
		assert.equal(wrongResource.status, 400)
		assert.equal(wrongResource.headers.get('location'), null)
		const authorization = begin()
		const consent = await openConsent(authorization, reader.cookie)
		const forged = await postForm(consent.url, { ...consent.fields, decision: 'allow' }, {
			Origin: 'https://example.invalid', Cookie: reader.cookie,
		})
		assert.equal(forged.status, 403)
		const wrongProof = await submitConsent(consent, reader.cookie, 'allow', { csrf: 'wrong-proof' })
		assert.equal(wrongProof.status, 403)
		const denial = verifyCallback(await submitConsent(consent, reader.cookie, 'deny'), authorization.state)
		assert.equal(denial.get('error'), 'access_denied')
		assert.equal(denial.has('code'), false)
		assert.deepEqual((await getSettings(reader.cookie)).connections, [])
	})

	await t.test('Passkey sign-in resumes consent and the account can disconnect a rotating token', async () => {
		const authorization = begin()
		const continuation = locationOf(await authorization.authorize(), url)
		const page = locationOf(await fetch(continuation, { redirect: 'manual' }), url)
		assert.equal(page.origin, url)
		assert.equal(page.pathname, '/ledger/login')
		const next = page.searchParams.get('next')
		assert.ok(next?.startsWith('/ledger/oauth/consent'))
		const signedIn = await passkeySignIn(url, reader.authenticator, { next })
		assert.equal(signedIn.next, next)
		reader.cookie = signedIn.cookie
		const consentUrl = new URL(signedIn.next, url)
		const fields = await consentForm(await fetch(consentUrl, { headers: { Cookie: signedIn.cookie } }))
		const approved = verifyCallback(await submitConsent({ url: consentUrl, fields }, signedIn.cookie), authorization.state)
		const code = approved.get('code')
		assert.ok(code)
		for (const override of [
			{ code_verifier: randomBytes(32).toString('base64url') },
			{ client_id: otherClient.client_id },
			{ redirect_uri: redirectUri + '/other' },
			{ resource: url + '/exports/' },
		]) {
			const response = await authorization.exchange(code, override)
			assert.equal(response.status, 400)
			assert.equal((await response.json()).access_token, undefined)
		}
		const exchanges = await Promise.all([authorization.exchange(code), authorization.exchange(code)])
		exchanges.sort((left, right) => left.status - right.status)
		const tokens = await expectJson(exchanges[0], 200)
		assert.equal((await expectJson(exchanges[1], 400)).error, 'invalid_grant')
		assert.match(tokens.token_type, /^bearer$/i)
		assert.ok(tokens.expires_in > 0)
		assert.ok(tokens.refresh_token)
		const oauth = await connect(t, url, tokens.access_token)
		assert.deepEqual(await oauth.call('get_my_access'), { id: reader.grant.id, name: 'MCP Reader', kind: 'person', role: 'viewer' })
		assert.equal((await fetch(url + '/exports/csv/journal', { headers: { Authorization: `Bearer ${tokens.access_token}` } })).status, 401)
		assert.equal((await fetch(mcpUrl, { method: 'POST', headers: { Cookie: reader.cookie } })).status, 401)

		const rotated = await expectJson(await refresh(tokens.refresh_token), 200)
		assert.notEqual(rotated.refresh_token, tokens.refresh_token)
		assert.notEqual(rotated.access_token, tokens.access_token)
		const afterRefresh = await connect(t, url, rotated.access_token)
		assert.equal((await afterRefresh.call('get_my_access')).id, reader.grant.id)

		const settings = await getSettings(reader.cookie)
		assert.equal(settings.endpoint, mcpUrl)
		assert.equal(settings.enabled, true)
		assert.deepEqual(settings.connections.map(({ clientName }) => clientName), ['Accounting client'])
		assert.deepEqual((await getSettings(browserOwner.cookie)).connections, [])
		const connection = settings.connections[0]
		assert.ok(connection.id && Date.parse(connection.expiresAt) > Date.parse(connection.createdAt))
		await expectJson(await postJson(url, settingsPath, { disconnect: connection.id }, { cookie: reader.cookie }), 200)
		assert.deepEqual((await getSettings(reader.cookie)).connections, [])
		assert.equal((await openMcp(rotated.access_token)).status, 401)
		assert.equal((await expectJson(await refresh(rotated.refresh_token), 400)).error, 'invalid_grant')
	})

	await t.test('Replaying a rotated refresh token invalidates the active credential', async () => {
		const authorization = begin()
		const tokens = await expectJson(await authorization.exchange(await approve(authorization, reader.cookie)), 200)
		const rotations = await Promise.all([refresh(tokens.refresh_token), refresh(tokens.refresh_token)])
		rotations.sort((left, right) => left.status - right.status)
		const rotated = await expectJson(rotations[0], 200)
		assert.equal((await expectJson(rotations[1], 400)).error, 'invalid_grant')
		assert.equal((await expectJson(await refresh(rotated.refresh_token), 400)).error, 'invalid_grant')
	})

	await t.test('Revoking a grant or disabling OAuth ends its access, while legacy tokens still work', async () => {
		const authorization = begin()
		const readerTokens = await expectJson(await authorization.exchange(await approve(authorization, reader.cookie)), 200)
		assert.equal((await postJson(url, settingsPath, { enabled: false }, { cookie: reader.cookie })).status, 403)
		await owner.call('revoke_access', { grantId: reader.grant.id, reason: 'OAuth reader test ended' })
		assert.equal((await openMcp(readerTokens.access_token)).status, 401)
		assert.equal((await expectJson(await refresh(readerTokens.refresh_token), 400)).error, 'invalid_grant')

		// Exercise SDK-driven discovery, registration and token exchange for a
		// hosted client with an HTTPS callback and a client secret.
		const hostedRedirect = 'https://example.invalid/mcp/callback?from=books%20app'
		const state = randomBytes(24).toString('base64url')
		const saved = {}
		const provider = {
			redirectUrl: hostedRedirect,
			clientMetadata: { client_name: 'Hosted accounting client', redirect_uris: [hostedRedirect], token_endpoint_auth_method: 'client_secret_basic' },
			state: () => state,
			clientInformation: () => saved.client,
			saveClientInformation: (client) => { saved.client = client },
			tokens: () => saved.tokens,
			saveTokens: (tokens) => { saved.tokens = tokens },
			redirectToAuthorization: (authorizeUrl) => { saved.authorizeUrl = authorizeUrl },
			codeVerifier: () => saved.verifier,
			saveCodeVerifier: (verifier) => { saved.verifier = verifier },
		}
		assert.equal(await auth(provider, { serverUrl: mcpUrl }), 'REDIRECT')
		const consent = await openConsent({
			authorize: (cookie) => fetch(saved.authorizeUrl, { redirect: 'manual', headers: { Cookie: cookie } }),
		}, browserOwner.cookie)
		const code = verifyCallback(await submitConsent(consent, browserOwner.cookie), state, hostedRedirect).get('code')
		assert.ok(code)
		assert.equal(await auth(provider, { serverUrl: mcpUrl, authorizationCode: code }), 'AUTHORIZED')
		const ownerTokens = saved.tokens
		const oauthOwner = await connect(t, url, ownerTokens.access_token)
		assert.equal((await oauthOwner.call('get_my_access')).role, 'owner')
		await oauthOwner.refused('grant_access', { name: 'Unauthorized OAuth agent', kind: 'agent', role: 'viewer' }, /OAuth|not found/i)
		const disabled = await expectJson(await postJson(url, settingsPath, { enabled: false }, { cookie: browserOwner.cookie }), 200)
		assert.equal(disabled.enabled, false)
		const refused = await openMcp(ownerTokens.access_token)
		assert.equal(refused.status, 401)
		assert.doesNotMatch(refused.headers.get('www-authenticate') ?? '', /resource_metadata/)
		assert.equal((await fetch(metadataUrl)).status, 404)
		assert.equal((await owner.call('get_my_access')).id, 'root')
		assert.equal((await expectJson(await postJson(url, settingsPath, { enabled: true }, { cookie: browserOwner.cookie }), 200)).enabled, true)
		assert.equal((await openMcp(ownerTokens.access_token)).status, 401)
	})
})
