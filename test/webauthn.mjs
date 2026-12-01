import assert from 'node:assert/strict'
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'

// A software authenticator for the tests of browser sign-in, and the steps
// of a browser around it: it makes passkeys (ECDSA P-256, attestation "none")
// and signs sign-ins as a platform authenticator with user verification.

const base64url = (value) => Buffer.from(value).toString('base64url')
const sha256 = (value) => createHash('sha256').update(value).digest()

/** Encodes the CBOR that a passkey needs: integers, byte strings, text, arrays, and maps. */
function cbor(value) {
	const head = (major, length) => {
		if (length < 24) return Buffer.from([(major << 5) | length])
		if (length < 256) return Buffer.from([(major << 5) | 24, length])
		return Buffer.from([(major << 5) | 25, length >> 8, length & 255])
	}
	if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value)
	if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value])
	if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)])
	if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)])
	if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])])
	throw new Error('This value has no CBOR encoding here.')
}

export class Authenticator {
	#credentials = new Map()

	/** `origin` is the page that the browser shows. `rpId` defaults to its host. */
	constructor(origin, rpId = new URL(origin).hostname) {
		this.origin = origin
		this.rpId = rpId
	}

	/** The IDs of the passkeys that this authenticator holds. */
	get credentialIds() {
		return [...this.#credentials.keys()]
	}

	#authenticatorData({ flags, counter, attested = Buffer.alloc(0), rpId = this.rpId }) {
		const count = Buffer.alloc(4)
		count.writeUInt32BE(counter)
		return Buffer.concat([sha256(rpId), Buffer.from([flags]), count, attested])
	}

	#clientData(type, challenge, origin = this.origin) {
		return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
	}

	/** Makes a passkey for the options of the Worker, and returns the response of the browser. */
	register(options, { origin, rpId, userVerified = true } = {}) {
		const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
		const jwk = publicKey.export({ format: 'jwk' })
		const id = randomBytes(32)
		const key = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]))
		const length = Buffer.alloc(2)
		length.writeUInt16BE(id.length)
		// User present, user verified unless the test says not, and attested credential data.
		const authData = this.#authenticatorData({
			flags: 0x41 | (userVerified ? 0x04 : 0), counter: 0, rpId, attested: Buffer.concat([Buffer.alloc(16), length, id, key]),
		})
		this.#credentials.set(base64url(id), { privateKey, counter: 0, userHandle: options.user.id })
		return {
			id: base64url(id),
			rawId: base64url(id),
			type: 'public-key',
			authenticatorAttachment: 'platform',
			clientExtensionResults: {},
			response: {
				clientDataJSON: base64url(this.#clientData('webauthn.create', options.challenge, origin)),
				attestationObject: base64url(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))),
				transports: ['internal'],
			},
		}
	}

	/**
	 * Signs a sign-in for the options of the Worker with a passkey of this
	 * authenticator. `origin`, `rpId`, and `counter` let a test sign what a
	 * browser on another site, or a copy of the passkey, would send.
	 */
	authenticate(options, { credentialId = this.credentialIds.at(-1), origin, rpId, counter } = {}) {
		const credential = this.#credentials.get(credentialId)
		assert.ok(credential, 'The authenticator has no such passkey.')
		credential.counter = counter ?? credential.counter + 1
		const authData = this.#authenticatorData({ flags: 0x05, counter: credential.counter, rpId })
		const clientData = this.#clientData('webauthn.get', options.challenge, origin)
		const signature = createSign('SHA256').update(Buffer.concat([authData, sha256(clientData)])).sign(credential.privateKey)
		return {
			id: credentialId,
			rawId: credentialId,
			type: 'public-key',
			authenticatorAttachment: 'platform',
			clientExtensionResults: {},
			response: {
				clientDataJSON: base64url(clientData),
				authenticatorData: base64url(authData),
				signature: base64url(signature),
				userHandle: credential.userHandle,
			},
		}
	}
}

/** Sends JSON to the Worker as a page of the Worker does: with its Origin, and the cookie of a session if any. */
export function postJson(url, path, body = {}, { cookie, origin = url, headers = {} } = {}) {
	return fetch(url + path, {
		method: 'POST',
		redirect: 'manual',
		body: JSON.stringify(body),
		headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
	})
}

/** The cookie of a response that signed in, as `name=value`. */
export function cookieOf(response) {
	const header = response.headers.get('set-cookie')
	assert.ok(header, 'The response sets no cookie.')
	return header.split(';')[0]
}

async function ok(response, step) {
	const body = await response.json().catch(() => null)
	assert.equal(response.status, 200, step + ': ' + JSON.stringify(body))
	return body
}

/**
 * Opens an invite link as the person: confirms the name, registers a passkey
 * on a new authenticator, and returns the session cookie with the authenticator.
 */
export async function acceptInvite(url, link, { name, authenticator = new Authenticator(url) } = {}) {
	const code = link.split('/ledger/invite/')[1]
	assert.match(code ?? '', /^[a-f0-9]{64}$/, 'The link holds the code of an invite.')
	const options = await ok(await postJson(url, '/ledger/auth/invite/options', { code, name }), 'invite options')
	const verified = await postJson(url, '/ledger/auth/invite/verify', { code, name, response: authenticator.register(options) })
	await ok(verified, 'invite verify')
	return { cookie: cookieOf(verified), setCookie: verified.headers.get('set-cookie'), authenticator }
}

/** Signs in with a passkey of an authenticator. The result is the session cookie and the page to open. */
export async function passkeySignIn(url, authenticator, { next, cookie, ip } = {}) {
	const headers = ip ? { 'CF-Connecting-IP': ip } : {}
	const options = await ok(await postJson(url, '/ledger/auth/passkey/options', {}, { headers }), 'passkey options')
	const verified = await postJson(url, '/ledger/auth/passkey/verify', { response: authenticator.authenticate(options), next }, { cookie, headers })
	const body = await ok(verified, 'passkey verify')
	return { cookie: cookieOf(verified), next: body.next }
}

/**
 * Invites a person with a role through the MCP tools of an owner, and opens
 * the invite. `call` is the tool call of an owner. The result is the session
 * cookie, the authenticator, and the grant.
 */
export async function personSession(url, call, { name, role = 'viewer', email }) {
	const invited = await call('invite_person', { name, role, ...(email ? { email } : {}) })
	return { ...await acceptInvite(url, invited.invite.link, { name }), grant: invited.grant }
}

/** Sets up the owner account with the owner token at /ledger/setup, and registers its passkey. */
export async function ownerSession(url, ownerToken, { name = 'Olivia Owner', email, authenticator } = {}) {
	const setup = await fetch(url + '/ledger/setup', {
		method: 'POST', redirect: 'manual', headers: { Origin: url },
		body: new URLSearchParams({ token: ownerToken, name, ...(email ? { email } : {}) }),
	})
	assert.equal(setup.status, 303, await setup.text())
	return acceptInvite(url, url + setup.headers.get('location'), { name, authenticator })
}

/**
 * Moves a grant with a token to sign-in: the token of a person grant opens
 * /ledger/enroll once, and the person registers a passkey.
 */
export async function enrollSession(url, token, { name }) {
	const enroll = await fetch(url + '/ledger/enroll', {
		method: 'POST', redirect: 'manual', headers: { Origin: url }, body: new URLSearchParams({ token }),
	})
	assert.equal(enroll.status, 303, await enroll.text())
	return acceptInvite(url, url + enroll.headers.get('location'), { name })
}
