import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { auth, discoverOAuthServerInfo } from '@modelcontextprotocol/sdk/client/auth.js'
import { cookieOf, ownerSession, passkeySignIn, personSession, postJson } from './webauthn.mjs'
import { agentToken, connect, databaseFile, startWorker } from './worker.mjs'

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
	const { url, storage } = await startWorker(t, { documents: false })
	const mcpUrl = url + '/mcp'
	const owner = await connect(t, url, agentToken)
	const browserOwner = await ownerSession(url, agentToken)
	const reader = await personSession(url, owner.call, { name: 'MCP Reader', role: 'viewer' })
	const openMcp = (token) => fetch(mcpUrl, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {} })
	const getSettings = (cookie) => fetch(url + settingsPath, { headers: { Cookie: cookie } }).then((response) => expectJson(response, 200))
	const withDb = async (use) => {
		const db = new DatabaseSync(await databaseFile(storage), { timeout: 5000 })
		try {
			return use(db)
		} finally {
			db.close()
		}
	}
	const latestCodeFor = (recipient) => withDb((db) => {
		const row = db.prepare('SELECT body FROM test_mail WHERE recipient = ?1 ORDER BY rowid DESC LIMIT 1').get(recipient)
		assert.ok(row, `No test email was recorded for ${recipient}.`)
		const match = row.body.match(/\b([A-Z2-9]{4}-[A-Z2-9]{4})\b/)
		assert.ok(match, 'No sign-in code found in email body: ' + row.body)
		return match[1]
	})
	const sha256Hex = (value) => createHash('sha256').update(value).digest('hex')
	const insertAgedSession = (grantId, { passkey }) => withDb((db) => {
		const person = db.prepare('SELECT person_id AS personId FROM person_grants WHERE grant_id = ?1').get(grantId)
		assert.ok(person)
		const token = randomBytes(32).toString('hex')
		const tokenHash = sha256Hex(token)
		const createdAt = new Date(Date.now() - 15 * 60 * 1000).toISOString()
		const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
		const lastSeenAt = new Date().toISOString()
		db.prepare(`
			INSERT INTO browser_sessions (token_hash, grant_id, person_id, created_at, expires_at, last_seen_at, passkey_at)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
		`).run(tokenHash, grantId, person.personId, createdAt, expiresAt, lastSeenAt, passkey ? createdAt : null)
		return { cookie: 'ledger_session=' + token, tokenHash }
	})
	const joinWithEmailCode = async ({ name, role, email }) => {
		const invited = await owner.call('invite_person', { name, role, email })
		const code = invited.invite.link.split('/ledger/invite/')[1]
		assert.ok(code)
		await expectJson(await postJson(url, '/ledger/auth/invite/code', { code, name }), 200)
		const emailCode = await latestCodeFor(email)
		const verified = await postJson(url, '/ledger/auth/invite/code/verify', { code, name, emailCode })
		assert.equal(verified.status, 200, await verified.clone().text())
		return { cookie: cookieOf(verified), grant: invited.grant }
	}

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

	const register = (overrides = {}, headers = {}) => fetch(metadata.registration_endpoint, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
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

	function begin(clientId = client.client_id, defaultRedirect = redirectUri) {
		const verifier = randomBytes(32).toString('base64url')
		const state = randomBytes(24).toString('base64url')
		const fields = {
			client_id: clientId, redirect_uri: defaultRedirect, response_type: 'code', scope: 'mcp', resource: mcpUrl,
			code_challenge: hash(verifier), code_challenge_method: 'S256', state,
		}
		const authorize = (cookie, overrides = {}) => {
			const authorizeUrl = new URL(metadata.authorization_endpoint)
			authorizeUrl.search = new URLSearchParams({ ...fields, ...overrides })
			return fetch(authorizeUrl, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} })
		}
		const exchange = (code, overrides = {}, headers = {}) => postForm(metadata.token_endpoint, {
			grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier,
			redirect_uri: defaultRedirect, resource: mcpUrl, ...overrides,
		}, headers)
		return { authorize, exchange, state, verifier }
	}

	function verifyCallback(response, state, expectedUri = redirectUri) {
		const callback = locationOf(response, url)
		const separator = expectedUri.includes('?') ? '&' : '?'
		assert.ok(response.headers.get('location')?.startsWith(expectedUri + separator))
		assert.equal(callback.searchParams.get('state'), state)
		assert.equal(callback.searchParams.get('iss'), url)
		return callback.searchParams
	}

	async function openConsent(authorization, cookie, authorizeOverrides = {}) {
		const consent = locationOf(await authorization.authorize(cookie, authorizeOverrides), url)
		assert.equal(consent.origin, url)
		assert.equal(consent.pathname, '/ledger/oauth/consent')
		const page = await fetch(consent, { redirect: 'manual', headers: { Cookie: cookie } })
		assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
		const csp = page.headers.get('content-security-policy') ?? ''
		assert.doesNotMatch(csp, /\bform-action\b/)
		assert.match(csp, /\bframe-ancestors 'none'/)
		return { url: consent, fields: await consentForm(page) }
	}

	function submitConsent(consent, cookie, decision = 'allow', overrides = {}) {
		return postForm(consent.url, { ...consent.fields, decision, ...overrides }, { Origin: url, Cookie: cookie })
	}

	async function approve(authorization, cookie, expectedUri = redirectUri, authorizeOverrides = {}) {
		const consent = await openConsent(authorization, cookie, authorizeOverrides)
		const parameters = verifyCallback(await submitConsent(consent, cookie), authorization.state, expectedUri)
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
		assert.equal(settings.supported, true)
		assert.equal(settings.enabled, true)
		assert.deepEqual(settings.connections.map(({ clientName }) => clientName), ['Accounting client'])
		assert.deepEqual((await getSettings(browserOwner.cookie)).connections, [])
		const connection = settings.connections[0]
		assert.ok(connection.id && Date.parse(connection.expiresAt) > Date.parse(connection.createdAt))
		// Another user cannot disconnect someone else's OAuth connection.
		await expectJson(await postJson(url, settingsPath, { disconnect: connection.id }, { cookie: browserOwner.cookie }), 200)
		assert.equal((await getSettings(reader.cookie)).connections.length, 1)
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

	await t.test('Consent enforces recent passkey for passkey accounts and owners, and fresh sign-in for email-only non-owners', async () => {
		const staleReader = await insertAgedSession(reader.grant.id, { passkey: true })
		const staleAuth = begin()
		const consentUrl = locationOf(await staleAuth.authorize(staleReader.cookie), url)
		const reauthRedirect = locationOf(await fetch(consentUrl, { redirect: 'manual', headers: { Cookie: staleReader.cookie } }), url)
		assert.equal(reauthRedirect.pathname, '/ledger/login')
		assert.equal(reauthRedirect.searchParams.get('passkey'), '1')
		const loginHtml = await (await fetch(reauthRedirect, { headers: { Cookie: staleReader.cookie } })).text()
		assert.doesNotMatch(loginHtml, /id="code-form"/)
		// On a stale passkey session, POST allow is refused (403) while POST deny still works.
		const requestId = consentUrl.searchParams.get('request')
		const staleCsrf = createHmac('sha256', staleReader.tokenHash).update('mcp-consent:' + requestId).digest('hex')
		const staleConsent = { url: consentUrl, fields: { request: requestId, csrf: staleCsrf } }
		assert.equal((await submitConsent(staleConsent, staleReader.cookie, 'allow')).status, 403)
		const denied = verifyCallback(await submitConsent(staleConsent, staleReader.cookie, 'deny'), staleAuth.state)
		assert.equal(denied.get('error'), 'access_denied')
		// Re-authenticating with a passkey unlocks consent again.
		const freshAuth = begin()
		const freshConsentUrl = locationOf(await freshAuth.authorize(staleReader.cookie), url)
		const freshRedirect = locationOf(await fetch(freshConsentUrl, { redirect: 'manual', headers: { Cookie: staleReader.cookie } }), url)
		const fresh = await passkeySignIn(url, reader.authenticator, { next: freshRedirect.searchParams.get('next'), cookie: staleReader.cookie })
		reader.cookie = fresh.cookie
		const consentFields = await consentForm(await fetch(new URL(fresh.next, url), { headers: { Cookie: reader.cookie } }))
		assert.ok(verifyCallback(await submitConsent({ url: new URL(fresh.next, url), fields: consentFields }, reader.cookie), freshAuth.state).get('code'))

		// An email-code-only owner cannot approve an OAuth client without adding a passkey.
		const emailOwner = await joinWithEmailCode({ name: 'Email Owner', role: 'owner', email: 'email-owner@example.com' })
		const ownerAuth = begin()
		const ownerConsentUrl = locationOf(await ownerAuth.authorize(emailOwner.cookie), url)
		const ownerBlocked = await fetch(ownerConsentUrl, { redirect: 'manual', headers: { Cookie: emailOwner.cookie } })
		assert.equal(ownerBlocked.status, 403)
		assert.match(await ownerBlocked.text(), /owner role needs a passkey/i)

		// An email-code-only non-owner can approve within a fresh (<10 min) sign-in, and is redirected once stale.
		const emailViewer = await joinWithEmailCode({ name: 'Email Viewer', role: 'viewer', email: 'email-viewer@example.com' })
		const freshEmailAuth = begin()
		const emailCode = await approve(freshEmailAuth, emailViewer.cookie)
		const emailTokens = await expectJson(await freshEmailAuth.exchange(emailCode), 200)
		assert.equal((await (await connect(t, url, emailTokens.access_token)).call('get_my_access')).id, emailViewer.grant.id)

		const staleEmailViewer = await insertAgedSession(emailViewer.grant.id, { passkey: false })
		const staleEmailAuth = begin()
		const staleEmailConsent = locationOf(await staleEmailAuth.authorize(staleEmailViewer.cookie), url)
		const emailRelogin = locationOf(await fetch(staleEmailConsent, { redirect: 'manual', headers: { Cookie: staleEmailViewer.cookie } }), url)
		assert.equal(emailRelogin.pathname, '/ledger/login')
		assert.equal(emailRelogin.searchParams.get('passkey'), null)
	})

	await t.test('Client auth methods, RFC 8252 loopback wildcards, scopes, and /oauth/revoke work as specified', async () => {
		// client_secret_post + IPv4/localhost/IPv6 loopback wildcarding + empty/whitespace scope.
		const postClient = await expectJson(await register({
			client_name: 'Post secret client',
			token_endpoint_auth_method: 'client_secret_post',
			redirect_uris: ['http://127.0.0.1:49152/callback', 'http://localhost:49152/cb', 'http://[::1]:49152/v6'],
		}), 201)
		assert.ok(postClient.client_secret)

		for (const { requested, scope } of [
			{ requested: 'http://127.0.0.1:51234/callback', scope: '' },
			{ requested: 'http://LOCALHOST:51235/cb', scope: '  mcp  ' },
			{ requested: 'http://[::1]:51236/v6', scope: 'mcp' },
		]) {
			const authorization = begin(postClient.client_id, requested)
			const code = await approve(authorization, reader.cookie, requested, { scope })
			// Missing or wrong client_secret fails with 401 invalid_client.
			assert.equal((await expectJson(await authorization.exchange(code), 401)).error, 'invalid_client')
			assert.equal((await expectJson(await authorization.exchange(code, { client_secret: 'wrong' }), 401)).error, 'invalid_client')
			const tokens = await expectJson(await authorization.exchange(code, { client_secret: postClient.client_secret }), 200)
			// Unknown scope on refresh is rejected; empty scope is accepted.
			assert.equal((await expectJson(await postForm(metadata.token_endpoint, {
				grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: postClient.client_id,
				client_secret: postClient.client_secret, scope: 'admin',
			}), 400)).error, 'invalid_scope')
			// Another client cannot revoke this token.
			const wrongClientRevoke = await postForm(metadata.revocation_endpoint, {
				token: tokens.access_token, client_id: otherClient.client_id,
			})
			assert.equal(wrongClientRevoke.status, 200)
			assert.equal((await (await connect(t, url, tokens.access_token)).call('get_my_access')).id, reader.grant.id)
			// Owning client revoking the token ends both access and refresh.
			const revoked = await postForm(metadata.revocation_endpoint, {
				token: tokens.access_token, client_id: postClient.client_id, client_secret: postClient.client_secret,
			})
			assert.equal(revoked.status, 200)
			assert.equal((await openMcp(tokens.access_token)).status, 401)
			assert.equal((await expectJson(await postForm(metadata.token_endpoint, {
				grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: postClient.client_id,
				client_secret: postClient.client_secret,
			}), 400)).error, 'invalid_grant')
		}

		// client_secret_basic error paths and URL-encoded credentials.
		const basicClient = await expectJson(await register({
			client_name: 'Basic secret client',
			token_endpoint_auth_method: 'client_secret_basic',
		}), 201)
		const basicAuth = begin(basicClient.client_id)
		const basicCode = await approve(basicAuth, reader.cookie)
		const badBasic = await basicAuth.exchange(basicCode, {}, { Authorization: 'Basic ' + Buffer.from(`${basicClient.client_id}:wrong`).toString('base64') })
		assert.equal((await expectJson(badBasic, 401)).error, 'invalid_client')
		assert.match(badBasic.headers.get('www-authenticate') ?? '', /^Basic /)
		assert.equal((await expectJson(await basicAuth.exchange(basicCode), 401)).error, 'invalid_client')
		const encodedCreds = Buffer.from(`${encodeURIComponent(basicClient.client_id)}:${encodeURIComponent(basicClient.client_secret)}`).toString('base64')
		const basicTokens = await expectJson(await basicAuth.exchange(basicCode, {}, { Authorization: `Basic ${encodedCreds}` }), 200)
		// Revoking an unknown token succeeds with 200 per RFC 7009, then revoking the refresh token ends access.
		assert.equal((await postForm(metadata.revocation_endpoint, { token: 'not-a-real-token' }, { Authorization: `Basic ${encodedCreds}` })).status, 200)
		assert.equal((await postForm(metadata.revocation_endpoint, { token: basicTokens.refresh_token }, { Authorization: `Basic ${encodedCreds}` })).status, 200)
		assert.equal((await openMcp(basicTokens.access_token)).status, 401)
	})

	await t.test('Sign out everywhere, role change, OAuth exports, and IPv6 /64 rate limits work', async () => {
		// Configure minimal Books to verify export_csv / export_year_end_package download links for OAuth.
		await owner.call('configure_books', {
			name: 'OAuth Books', currency: 'USD', currencyScale: 2, timeZone: 'America/New_York', fiscalYearStartMonth: 1,
			accounts: [
				{ id: 'cash', name: 'Cash', classification: 'asset', normalBalance: 'debit', section: 'cash' },
				{ id: 'equity', name: 'Owner Equity', classification: 'equity', normalBalance: 'credit' },
			],
		})
		const switcher = await personSession(url, owner.call, { name: 'Role Switcher', role: 'viewer' })
		const authA = begin()
		const tokensA = await expectJson(await authA.exchange(await approve(authA, switcher.cookie)), 200)
		const oauthViewer = await connect(t, url, tokensA.access_token)
		const csvExport = await oauthViewer.call('export_csv', { report: 'journal', from: '2026-01-01', to: '2026-12-31', includeText: false })
		assert.equal(csvExport.download.url, url + '/ledger/exports')
		assert.equal(csvExport.download.headers, undefined)
		assert.equal(csvExport.download.command, undefined)
		const yearEnd = await oauthViewer.call('export_year_end_package', { fiscalYear: 2026, threshold: '60000' })
		assert.equal(yearEnd.download.url, url + '/ledger/exports')
		assert.equal(yearEnd.download.headers, undefined)

		// Sign out everywhere terminates active OAuth connections too.
		await expectJson(await postJson(url, '/ledger/api/account/sign-out-everywhere', {}, { cookie: switcher.cookie }), 200)
		assert.equal((await openMcp(tokensA.access_token)).status, 401)
		assert.equal((await expectJson(await refresh(tokensA.refresh_token), 400)).error, 'invalid_grant')

		// Role change also terminates active OAuth connections and removes their rows.
		switcher.cookie = (await passkeySignIn(url, switcher.authenticator)).cookie
		const authB = begin()
		const tokensB = await expectJson(await authB.exchange(await approve(authB, switcher.cookie)), 200)
		await owner.call('change_role', { grantId: switcher.grant.id, role: 'bookkeeper' })
		assert.equal((await openMcp(tokensB.access_token)).status, 401)
		assert.equal((await expectJson(await refresh(tokensB.refresh_token), 400)).error, 'invalid_grant')
		const remaining = await withDb((db) => db.prepare('SELECT COUNT(*) AS count FROM mcp_oauth_connections WHERE grant_id = ?1').get(switcher.grant.id))
		assert.equal(remaining.count, 0)

		// IPv6 addresses in the same /64 share the client registration rate limit (60/hour).
		for (let index = 1; index <= 60; index++) {
			const response = await register({ client_name: `IPv6 client ${index}` }, { 'CF-Connecting-IP': `2001:db8:cafe:1::${index.toString(16)}` })
			assert.equal(response.status, 201)
		}
		const limited = await register({ client_name: 'IPv6 client 61' }, { 'CF-Connecting-IP': '2001:db8:cafe:1::ffff' })
		assert.equal((await expectJson(limited, 429)).error, 'temporarily_unavailable')
		// A distinct /64 subnet is not blocked.
		assert.equal((await register({ client_name: 'Other subnet' }, { 'CF-Connecting-IP': '2001:db8:cafe:2::1' })).status, 201)
	})

	await t.test('Revoking a grant or disabling OAuth ends its access, logs to change_log, while legacy tokens still work', async () => {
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
		for (const [toolName, args] of [
			['list_access', {}],
			['invite_person', { name: 'Blocked', role: 'viewer' }],
			['change_role', { grantId: reader.grant.id, role: 'viewer' }],
			['grant_access', { name: 'Unauthorized OAuth agent', kind: 'agent', role: 'viewer' }],
			['revoke_access', { grantId: reader.grant.id, reason: 'Blocked' }],
		]) {
			await oauthOwner.refused(toolName, args, /OAuth|not found/i)
		}
		const disabled = await expectJson(await postJson(url, settingsPath, { enabled: false }, { cookie: browserOwner.cookie }), 200)
		assert.equal(disabled.enabled, false)
		const refused = await openMcp(ownerTokens.access_token)
		assert.equal(refused.status, 401)
		assert.doesNotMatch(refused.headers.get('www-authenticate') ?? '', /resource_metadata/)
		assert.equal((await fetch(metadataUrl)).status, 404)
		// Browser OAuth endpoints return an HTML notice when OAuth is disabled.
		const disabledAuthorize = await fetch(metadata.authorization_endpoint)
		assert.equal(disabledAuthorize.status, 404)
		assert.match(disabledAuthorize.headers.get('content-type') ?? '', /^text\/html/)
		assert.equal((await owner.call('get_my_access')).id, 'root')
		const changesOff = (await owner.call('list_changes', { entityType: 'books' })).changes
		assert.deepEqual(changesOff[0].before, { mcpOAuthEnabled: true })
		assert.deepEqual(changesOff[0].after, { mcpOAuthEnabled: false })
		assert.equal((await expectJson(await postJson(url, settingsPath, { enabled: true }, { cookie: browserOwner.cookie }), 200)).enabled, true)
		assert.equal((await openMcp(ownerTokens.access_token)).status, 401)
		const changesOn = (await owner.call('list_changes', { entityType: 'books' })).changes
		assert.deepEqual(changesOn[0].before, { mcpOAuthEnabled: false })
		assert.deepEqual(changesOn[0].after, { mcpOAuthEnabled: true })
	})
})
