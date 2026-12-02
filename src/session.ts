import type { Actor } from './actor'

/**
 * The sessions of the browser. Sign-in gives the browser a random session
 * token in a cookie, and the browser_sessions table keeps its SHA-256. A
 * session names a person and the grant that its writes run as. See
 * migrations/0017_people.sql.
 */

const encoder = new TextEncoder()

export function hex(bytes: ArrayBuffer | Uint8Array) {
	return Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function sha256(value: string) {
	return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

/** Compares two strings in a time that depends only on their length. */
export function equal(left: string, right: string) {
	if (left.length !== right.length) return false
	let difference = 0
	for (let index = 0; index < left.length; index++) {
		difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
	}
	return difference === 0
}

/** True when a candidate is the secret. It compares hashes, so the time does not depend on the secret. */
export async function matchesSecret(candidate: string, secret: string | undefined) {
	if (!secret || candidate.length > 1024) return false
	const [candidateHash, secretHash] = await Promise.all([sha256(candidate), sha256(secret)])
	return equal(candidateHash, secretHash)
}

export async function hmac(secret: string, message: string) {
	const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
	return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)))
}

/** A random secret of 32 bytes in hex. */
export function randomSecret() {
	return hex(crypto.getRandomValues(new Uint8Array(32)))
}

/** A session ends this long after sign-in. */
export const sessionSeconds = 7 * 24 * 60 * 60
/** A session ends this long after its last request. */
export const idleSeconds = 12 * 60 * 60
/** A change of access needs a passkey check within this time. */
export const recentSeconds = 10 * 60
/** A person holds this many sessions. One more ends the oldest. */
export const sessionLimit = 10
// The time of the last request is written at most this often.
const seenSeconds = 60

export type Session = {
	tokenHash: string
	/** The grant that the writes of the session run as. */
	actor: Actor
	personId: string
	personName: string
	createdAt: string
	/** The time of the passkey check that opened the session, or null for a sign-in with an emailed code. */
	passkeyAt: string | null
}

/**
 * The cookie of a session. `__Host-` ties it to this host over HTTPS. A local
 * Worker on http has no Secure cookie, so it takes the plain name.
 */
function cookieName(url: URL) {
	return url.protocol === 'https:' ? '__Host-ledger_session' : 'ledger_session'
}

// Lax sends the cookie on a link from another site into the Ledger, which only reads.
// A POST from another site carries no cookie, and each POST checks its Origin.
export function sessionCookie(value: string, maxAge: number, url: URL) {
	const secure = url.protocol === 'https:' ? '; Secure' : ''
	return cookieName(url) + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + secure
}

/** The session token in the cookie of a request, or null. */
export function sessionToken(request: Request, url: URL) {
	const name = cookieName(url)
	const cookie = request.headers.get('cookie')?.split(';')
		.map((part) => part.trim())
		.find((part) => part.startsWith(name + '='))
	return cookie?.slice(name.length + 1).match(/^[a-f0-9]{64}$/)?.[0] ?? null
}

/** The open session of a request, or null. It notes the time of the request at most once a minute. */
export async function readSession(request: Request, url: URL, db: D1Database): Promise<Session | null> {
	const token = sessionToken(request, url)
	if (!token) return null
	const now = Date.now()
	const tokenHash = await sha256(token)
	const row = await db.prepare(`
		SELECT session.person_id AS personId, person.name AS personName, session.created_at AS createdAt,
			session.passkey_at AS passkeyAt, session.last_seen_at AS lastSeenAt,
			held.id, held.name, held.kind, held.role
		FROM browser_sessions AS session
		JOIN access_grants AS held ON held.id = session.grant_id
		JOIN people AS person ON person.id = session.person_id
		WHERE session.token_hash = ?1 AND session.ended_at IS NULL AND session.expires_at > ?2
			AND session.last_seen_at > ?3 AND held.revoked_at IS NULL
	`).bind(tokenHash, new Date(now).toISOString(), new Date(now - idleSeconds * 1000).toISOString())
		.first<Actor & { personId: string; personName: string; createdAt: string; passkeyAt: string | null; lastSeenAt: string }>()
	if (!row) return null
	if (Date.parse(row.lastSeenAt) < now - seenSeconds * 1000) {
		await db.prepare('UPDATE browser_sessions SET last_seen_at = ?1 WHERE token_hash = ?2 AND ended_at IS NULL AND last_seen_at < ?1')
			.bind(new Date(now).toISOString(), tokenHash).run()
	}
	const { personId, personName, createdAt, passkeyAt, lastSeenAt: _seen, ...actor } = row
	return { tokenHash, actor, personId, personName, createdAt, passkeyAt }
}

/** True when the passkey check of the session is at most 10 minutes old. */
export function hasRecentPasskey(session: Session) {
	return session.passkeyAt !== null && Date.parse(session.passkeyAt) > Date.now() - recentSeconds * 1000
}

/** True when the session opened at most 10 minutes ago, with a passkey or a code. */
export function isNewSession(session: Session) {
	return Date.parse(session.createdAt) > Date.now() - recentSeconds * 1000
}

/**
 * The statements that open a session, and its token for the cookie. They
 * delete the sessions that have expired, end the session that this one
 * replaces, and end the oldest sessions of the person above the limit. The
 * caller runs them in the batch of the sign-in, so a sign-in whose proof was
 * used opens no session.
 */
export async function sessionStatements(
	db: D1Database,
	input: { grantId: string; personId: string; passkey: boolean; replaces?: string | null },
) {
	const token = randomSecret()
	const now = new Date()
	const time = now.toISOString()
	const statements = [
		db.prepare('DELETE FROM browser_sessions WHERE expires_at <= ?1').bind(time),
		...(input.replaces
			? [db.prepare('UPDATE browser_sessions SET ended_at = ?1 WHERE token_hash = ?2 AND ended_at IS NULL').bind(time, await sha256(input.replaces))]
			: []),
		db.prepare(`
			UPDATE browser_sessions SET ended_at = ?1
			WHERE ended_at IS NULL AND token_hash IN (
				SELECT token_hash FROM browser_sessions WHERE person_id = ?2 AND ended_at IS NULL
				ORDER BY created_at DESC, token_hash LIMIT -1 OFFSET ?3
			)
		`).bind(time, input.personId, sessionLimit - 1),
		db.prepare(`
			INSERT INTO browser_sessions (token_hash, grant_id, person_id, created_at, expires_at, last_seen_at, passkey_at)
			VALUES (?1, ?2, ?3, ?4, ?5, ?4, ?6)
		`).bind(await sha256(token), input.grantId, input.personId, time, new Date(now.getTime() + sessionSeconds * 1000).toISOString(), input.passkey ? time : null),
	]
	return { token, statements }
}

/** Ends the session of a token. A copy of the cookie no longer opens it. */
export async function endSession(db: D1Database, token: string) {
	await db.prepare('UPDATE browser_sessions SET ended_at = ?1 WHERE token_hash = ?2 AND ended_at IS NULL')
		.bind(new Date().toISOString(), await sha256(token)).run()
}

/** Ends each session of a person: Sign out everywhere. */
export async function endSessionsOfPerson(db: D1Database, personId: string) {
	await db.prepare('UPDATE browser_sessions SET ended_at = ?1 WHERE person_id = ?2 AND ended_at IS NULL')
		.bind(new Date().toISOString(), personId).run()
}

/**
 * True for a request of a page of this Worker. A browser names the Origin of
 * each POST. A request with no Origin passes only when the browser says that
 * it comes from this origin, so a form or a script of another site cannot
 * send it.
 */
export function sameOrigin(request: Request, url: URL) {
	const origin = request.headers.get('origin')
	if (origin !== null) return origin === url.origin
	return request.headers.get('sec-fetch-site') === 'same-origin'
}

// Sign-in from one client stops after this many failures within the window.
const failureLimit = 10
const failureWindowSeconds = 15 * 60

function normalizeClientIp(raw: string | null) {
	const ip = raw?.trim().toLowerCase().split('%', 1)[0]
	if (!ip) return 'unknown'
	if (!ip.includes(':')) return ip
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)?.[1]
	if (mapped) return mapped
	const parts = ip.split('::')
	if (parts.length > 2) return ip
	const left = parts[0] ? parts[0].split(':') : []
	const right = parts[1] ? parts[1].split(':') : []
	const tail = right.at(-1)?.includes('.') ? 2 : right.length ? 1 : 0
	const total = left.length + (tail === 2 ? right.length + 1 : right.length)
	const expanded = parts.length === 2 && total <= 8
		? [...left, ...Array<string>(8 - total).fill('0'), ...right]
		: left
	if (expanded.length < 4) return ip
	return expanded.slice(0, 4).map((group) => group.padStart(4, '0')).join(':') + '::/64'
}

/** The key of the client of a request: an HMAC of its IP address (IPv6 normalized to /64), so the database keeps no IP address. */
export function clientKey(request: Request, ownerToken: string, purpose = 'login') {
	return hmac(ownerToken, purpose + ':' + normalizeClientIp(request.headers.get('cf-connecting-ip')))
}

/**
 * Deletes the failures outside the window. Returns the seconds until the
 * client can try again, or 0 when it has fewer failures than the limit.
 */
export async function failureWait(db: D1Database, client: string) {
	const now = Date.now()
	const [, limit] = await db.batch<{ failedAt: string }>([
		db.prepare('DELETE FROM browser_login_failures WHERE failed_at <= ?1')
			.bind(new Date(now - failureWindowSeconds * 1000).toISOString()),
		// The failure that keeps the client at the limit. Once it leaves the window, the client can try again.
		db.prepare(`
			SELECT failed_at AS failedAt FROM browser_login_failures WHERE client_hash = ?1
			ORDER BY failed_at DESC LIMIT 1 OFFSET ?2
		`).bind(client, failureLimit - 1),
	])
	const failedAt = limit!.results[0]?.failedAt
	if (!failedAt) return 0
	return Math.max(1, Math.ceil((Date.parse(failedAt) + failureWindowSeconds * 1000 - now) / 1000))
}

/** Counts a failed sign-in, a wrong code, or a wrong invite link of a client. */
export async function recordFailure(db: D1Database, client: string) {
	await db.prepare('INSERT INTO browser_login_failures (client_hash, failed_at) VALUES (?1, ?2)')
		.bind(client, new Date().toISOString()).run()
}
