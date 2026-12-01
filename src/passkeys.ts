import {
	type AuthenticationResponseJSON,
	generateAuthenticationOptions,
	generateRegistrationOptions,
	type RegistrationResponseJSON,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
import { sha256 } from './session'

/**
 * The passkey ceremonies of the Books, with WebAuthn. The relying party is
 * the host of the Worker, so a passkey works on one host: a move from
 * workers.dev to a custom domain needs new passkeys. Each ceremony starts
 * with a challenge that the verifications table keeps for 5 minutes and that
 * passes once. A passkey needs user verification, such as a fingerprint or a
 * PIN, since it is the whole sign-in.
 */

const challengeSeconds = 5 * 60
const relyingPartyName = 'Build Plus Books'

/** What a challenge is for: a sign-in, the invite with this ID, or one more passkey of this person. */
export type Ceremony = 'sign-in' | `invite:${string}` | `person:${string}`

export type NewPasskey = { id: string; publicKey: string; counter: number; transports: string | null; backedUp: boolean }

/** Keeps the challenge of a ceremony, and deletes the challenges and the codes that have expired. */
async function saveChallenge(db: D1Database, challenge: string, target: Ceremony) {
	const now = new Date()
	await db.batch([
		// A code stays an hour after it expires, since the limit of codes for one address counts an hour.
		db.prepare(`
			DELETE FROM verifications
			WHERE (type = 'passkey-challenge' AND expires_at <= ?1) OR (type = 'sign-in-code' AND expires_at <= ?2)
		`).bind(now.toISOString(), new Date(now.getTime() - 60 * 60 * 1000).toISOString()),
		db.prepare(`
			INSERT INTO verifications (id, type, target, code_hash, created_at, expires_at)
			VALUES (?1, 'passkey-challenge', ?2, ?3, ?4, ?5)
		`).bind(crypto.randomUUID(), target, await sha256(challenge), now.toISOString(), new Date(now.getTime() + challengeSeconds * 1000).toISOString()),
	])
}

/** The open challenge that a response answers, for the ceremony it was made for, or null. */
async function findChallenge(db: D1Database, response: { response?: { clientDataJSON?: unknown } }, target: Ceremony) {
	let challenge: unknown
	try {
		const clientData = response.response?.clientDataJSON
		if (typeof clientData !== 'string' || clientData.length > 8192) return null
		challenge = JSON.parse(isoBase64URL.toUTF8String(clientData)).challenge
	} catch {
		return null
	}
	if (typeof challenge !== 'string' || challenge.length > 512) return null
	const row = await db.prepare(`
		SELECT id FROM verifications
		WHERE type = 'passkey-challenge' AND code_hash = ?1 AND target = ?2 AND used_at IS NULL AND expires_at > ?3
	`).bind(await sha256(challenge), target, new Date().toISOString()).first<{ id: string }>()
	return row && { id: row.id, challenge }
}

/** The statement that uses a challenge. It aborts its batch when the challenge was used. */
export function useVerification(db: D1Database, id: string) {
	return db.prepare('UPDATE verifications SET used_at = ?1 WHERE id = ?2').bind(new Date().toISOString(), id)
}

/** The options for a browser to make a passkey for a person. */
export async function registrationOptions(
	db: D1Database,
	url: URL,
	input: { target: Ceremony; personId: string; userName: string; displayName: string },
) {
	const { results } = await db.prepare('SELECT id, transports FROM passkeys WHERE person_id = ?1 AND removed_at IS NULL')
		.bind(input.personId).all<{ id: string; transports: string | null }>()
	const options = await generateRegistrationOptions({
		rpName: relyingPartyName,
		rpID: url.hostname,
		userName: input.userName,
		userDisplayName: input.displayName,
		userID: isoBase64URL.toBuffer(isoBase64URL.fromUTF8String(input.personId)),
		attestationType: 'none',
		// A discoverable passkey signs in with no name typed first.
		authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
		excludeCredentials: results.map((passkey) => ({ id: passkey.id, transports: transportsOf(passkey.transports) })),
	})
	await saveChallenge(db, options.challenge, input.target)
	return options
}

/**
 * Checks the passkey that a browser made. The result has the challenge to
 * use and the passkey to keep, or null when the response does not pass.
 */
export async function verifyRegistration(db: D1Database, url: URL, target: Ceremony, response: unknown) {
	if (!response || typeof response !== 'object') return null
	const found = await findChallenge(db, response, target)
	if (!found) return null
	try {
		const result = await verifyRegistrationResponse({
			response: response as RegistrationResponseJSON,
			expectedChallenge: found.challenge,
			expectedOrigin: url.origin,
			expectedRPID: url.hostname,
			requireUserVerification: true,
		})
		if (!result.verified) return null
		const { credential, credentialBackedUp } = result.registrationInfo
		if (await db.prepare('SELECT 1 FROM passkeys WHERE id = ?1').bind(credential.id).first()) return null
		const passkey: NewPasskey = {
			id: credential.id,
			publicKey: isoBase64URL.fromBuffer(credential.publicKey),
			counter: credential.counter,
			transports: credential.transports?.length ? JSON.stringify(credential.transports.slice(0, 8)) : null,
			backedUp: credentialBackedUp,
		}
		return { challengeId: found.id, passkey }
	} catch {
		return null
	}
}

/** The statement that keeps a new passkey of a person. */
export function passkeyStatement(db: D1Database, personId: string, passkey: NewPasskey, name: string) {
	return db.prepare(`
		INSERT INTO passkeys (id, person_id, public_key, counter, transports, backed_up, name, created_at)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
	`).bind(passkey.id, personId, passkey.publicKey, passkey.counter, passkey.transports, passkey.backedUp ? 1 : 0, name, new Date().toISOString())
}

/** The options for a browser to sign in with any passkey of these Books. */
export async function authenticationOptions(db: D1Database, url: URL) {
	const options = await generateAuthenticationOptions({ rpID: url.hostname, userVerification: 'required' })
	await saveChallenge(db, options.challenge, 'sign-in')
	return options
}

/**
 * Checks a sign-in with a passkey. The result names the person, with the
 * statements that use the challenge and note the use of the passkey, or null
 * when the response does not pass: an unknown or removed passkey, a challenge
 * that is used or expired, another origin or host, or a signature counter
 * that went down.
 */
export async function verifyAuthentication(db: D1Database, url: URL, response: unknown) {
	if (!response || typeof response !== 'object') return null
	const id = (response as { id?: unknown }).id
	if (typeof id !== 'string' || id.length > 1024) return null
	const found = await findChallenge(db, response, 'sign-in')
	if (!found) return null
	const passkey = await db.prepare(`
		SELECT id, person_id AS personId, public_key AS publicKey, counter, transports FROM passkeys WHERE id = ?1 AND removed_at IS NULL
	`).bind(id).first<{ id: string; personId: string; publicKey: string; counter: number; transports: string | null }>()
	if (!passkey) return null
	try {
		const result = await verifyAuthenticationResponse({
			response: response as AuthenticationResponseJSON,
			expectedChallenge: found.challenge,
			expectedOrigin: url.origin,
			expectedRPID: url.hostname,
			requireUserVerification: true,
			credential: {
				id: passkey.id,
				publicKey: isoBase64URL.toBuffer(passkey.publicKey),
				counter: passkey.counter,
				transports: transportsOf(passkey.transports) as never,
			},
		})
		if (!result.verified) return null
		const { newCounter, credentialBackedUp } = result.authenticationInfo
		return {
			personId: passkey.personId,
			statements: [
				useVerification(db, found.id),
				db.prepare('UPDATE passkeys SET counter = ?1, backed_up = ?2, last_used_at = ?3 WHERE id = ?4 AND removed_at IS NULL')
					.bind(Math.max(newCounter, passkey.counter), credentialBackedUp ? 1 : 0, new Date().toISOString(), passkey.id),
			],
		}
	} catch {
		return null
	}
}

function transportsOf(stored: string | null): string[] | undefined {
	if (!stored) return undefined
	try {
		const parsed: unknown = JSON.parse(stored)
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : undefined
	} catch {
		return undefined
	}
}

/** A name for a new passkey from the browser that made it, such as "Safari on Mac". */
export function passkeyName(userAgent: string | null) {
	const agent = userAgent ?? ''
	const device = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android'
		: /Macintosh|Mac OS X/.test(agent) ? 'Mac' : /Windows/.test(agent) ? 'Windows' : /Linux|CrOS/.test(agent) ? 'Linux' : null
	const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\/|CriOS\//.test(agent) ? 'Chrome'
		: /Safari\//.test(agent) ? 'Safari' : null
	if (browser && device) return browser + ' on ' + device
	return browser ?? device ?? 'Passkey'
}
