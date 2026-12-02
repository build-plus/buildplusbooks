import { listAccess, revokeAccess, revokeAccessSchema } from './access'
import { hasRole, runAs } from './actor'
import { LedgerError } from './core'
import { boundedText, html, json, jsonBody, jsonError, ledgerPage, redirect } from './http'
import { emailOf, type MailEnv, mailSender, type MailSender, mailSettingsSchema, mailState, saveMailSettings } from './mail'
import { disconnectMcpOAuth, endMcpOAuthOfGrantStatements, readMcpOAuthSettings, setMcpOAuthEnabled } from './mcp-oauth'
import {
	authenticationOptions,
	passkeyName,
	passkeyStatement,
	registrationOptions,
	useVerification,
	verifyAuthentication,
	verifyRegistration,
} from './passkeys'
import {
	changeRole,
	changeRoleSchema,
	enrollWithToken,
	findInvite,
	grantOfPerson,
	type Invite,
	hasOwnerAccount,
	hasPeople,
	invitePerson,
	invitePersonSchema,
	personOfEmail,
	personStatements,
	readAccount,
	removePasskey,
	renamePasskey,
	renewInvite,
	setEmail,
	setupOwner,
} from './people'
import {
	clientKey,
	endSession,
	failureWait,
	hasRecentPasskey,
	isNewSession,
	matchesSecret,
	recordFailure,
	sameOrigin,
	type Session,
	sessionCookie,
	sessionSeconds,
	sessionStatements,
	sessionToken,
	sha256,
} from './session'
import { renderEnroll, renderInvite, renderLogin, renderNotice, renderSetup } from './views'

/**
 * Sign-in to the Books in the browser. A person signs in with a passkey, or
 * with a code sent by email when the Books send email. An invite link, the
 * owner token at /ledger/setup, and a token of access at /ledger/enroll each
 * lead to one page that registers a passkey. A new person whose invite has
 * an email address can join with a code to that address in place of a passkey. Each POST checks its Origin,
 * and each JSON route takes JSON only.
 */

export type AuthEnv = MailEnv & { LEDGER_AGENT_TOKEN?: string }

/** True for the paths of sign-in, which need no session. */
export function isAuthPath(pathname: string) {
	return ['/ledger/login', '/ledger/logout', '/ledger/setup', '/ledger/enroll'].includes(pathname)
		|| pathname.startsWith('/ledger/auth/') || pathname.startsWith('/ledger/invite/')
}

/** The sign-in page, or the setup page while no person signs in to the Books. */
export async function loginPage(url: URL, env: AuthEnv, next?: string | null, { passkeyOnly = false }: { passkeyOnly?: boolean } = {}) {
	if (!await hasPeople(env.DB)) return redirect('/ledger/setup')
	const target = ledgerPage(next, url)
	return html(renderLogin({
		next: target === '/ledger' ? undefined : target,
		codes: !passkeyOnly && Boolean(await mailSender(env, url)),
		passkeyOnly,
	}), 200, {}, { script: true })
}

const waitMessage = (wait: number) => {
	const minutes = Math.ceil(wait / 60)
	return `Too many sign-ins failed. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`
}

function nameOf(value: unknown) {
	if (typeof value !== 'string') return null
	const name = value.trim()
	return name.length >= 1 && name.length <= 200 ? name : null
}

/** True when the error of a batch says that a proof in it was already used, or that its person or passkey exists. */
function alreadyDone(error: unknown) {
	return error instanceof Error && /verification_used|person_has_grant|UNIQUE constraint/.test(error.message)
}

// A sign-in code: 8 characters with no 0, 1, I, or O, which read alike.
const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const codeSeconds = 10 * 60
const codeTries = 5
const codesPerHour = 5

function newCode() {
	return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => codeAlphabet[byte & 31]).join('')
}

/**
 * Keeps a code for a target and sends it to an address. The target is the
 * email address of a person who signs in, or the invite that a new person
 * joins with. At most 5 codes go to one target in an hour: the result is
 * false when the limit holds the code back.
 */
async function mailCode(db: D1Database, send: MailSender, input: { target: string; to: string; personId: string | null; origin: string; join?: boolean }) {
	const now = new Date()
	const id = crypto.randomUUID()
	const code = newCode()
	// One statement counts the codes of the hour and keeps the new one, so two requests cannot both pass the limit.
	const kept = await db.prepare(`
		INSERT INTO verifications (id, type, target, code_hash, person_id, created_at, expires_at)
		SELECT ?1, 'sign-in-code', ?2, ?3, ?4, ?5, ?6
		WHERE (SELECT COUNT(*) FROM verifications WHERE type = 'sign-in-code' AND target = ?2 AND created_at > ?7) < ?8
	`).bind(id, input.target, await sha256(id + '\n' + code), input.personId, now.toISOString(), new Date(now.getTime() + codeSeconds * 1000).toISOString(),
		new Date(now.getTime() - 60 * 60 * 1000).toISOString(), codesPerHour).run()
	if (!kept.meta.changes) return false
	await send({
		to: input.to,
		subject: input.join ? 'Your code to join the Books' : 'Your sign-in code for the Books',
		text: [
			`Your code to ${input.join ? 'join' : 'sign in to'} the Books at ${input.origin}:`,
			'',
			code.slice(0, 4) + '-' + code.slice(4),
			'',
			'It works once, for 10 minutes. If you did not ask for it, ignore this message. No one from the Books asks you for this code.',
		].join('\n'),
	})
	return true
}

/** Sends a sign-in code to the person of an email address, if a person with access has it. */
async function sendCode(db: D1Database, send: MailSender, email: string, origin: string) {
	const person = await personOfEmail(db, email)
	if (person) await mailCode(db, send, { target: email, to: email, personId: person.personId, origin })
}

/**
 * The open code of a target that a typed code matches, or null. The latest
 * code of the target is the one that opens, and a wrong try counts on it.
 */
async function checkCode(db: D1Database, target: string | null, typed: unknown) {
	const code = typeof typed === 'string' ? typed.toUpperCase().replace(/[\s-]/g, '') : ''
	const row = target && code.length <= 16 ? await db.prepare(`
		SELECT id, code_hash AS codeHash, person_id AS personId FROM verifications
		WHERE type = 'sign-in-code' AND target = ?1 AND used_at IS NULL AND expires_at > ?2 AND failed_attempts < ?3
		ORDER BY created_at DESC, id LIMIT 1
	`).bind(target, new Date().toISOString(), codeTries).first<{ id: string; codeHash: string; personId: string | null }>() : null
	if (!row) return null
	if (row.codeHash === await sha256(row.id + '\n' + code)) return row
	await db.prepare('UPDATE verifications SET failed_attempts = failed_attempts + 1 WHERE id = ?1 AND used_at IS NULL').bind(row.id).run()
	return null
}

/** An email address with its name hidden, such as i•••@example.com, for a page that anyone with the link reads. */
export function maskEmail(email: string) {
	const at = email.lastIndexOf('@')
	return email.slice(0, 1) + '•••' + email.slice(at)
}

/**
 * True when a new person can join with the invite by email alone: the invite
 * has an address that no person has, and the Books send email. A code to
 * that address then proves the mailbox, and the person registers no passkey.
 */
async function joinsByEmail(db: D1Database, invite: Invite, send: MailSender | null): Promise<boolean> {
	if (!send || invite.personId || !invite.email) return false
	return !await db.prepare('SELECT 1 FROM people WHERE email = ?1').bind(invite.email).first()
}

export async function serveAuth(request: Request, url: URL, env: AuthEnv, ctx: ExecutionContext) {
	const db = env.DB
	const path = url.pathname
	const ownerToken = env.LEDGER_AGENT_TOKEN
	if (!ownerToken) {
		return request.method === 'GET'
			? html(renderNotice({ title: 'Sign-in is not ready', text: 'Set the owner token on this Worker.' }), 503)
			: jsonError('Set the owner token on this Worker.', 503)
	}
	if (request.method === 'GET') {
		if (path === '/ledger/login') return loginPage(url, env, url.searchParams.get('next'), { passkeyOnly: url.searchParams.get('passkey') === '1' })
		if (path === '/ledger/setup') return html(renderSetup({ recovery: await hasOwnerAccount(db) }))
		if (path === '/ledger/enroll') return html(renderEnroll())
		if (path.startsWith('/ledger/invite/')) {
			const code = path.slice('/ledger/invite/'.length)
			const invite = await findInvite(db, code)
			if (!invite) {
				return html(renderNotice({ title: 'This link does not open', text: 'The link was used, has expired, or is not complete. Ask the owner of the Books for a new invite.' }), 404)
			}
			const byEmail = await joinsByEmail(db, invite, await mailSender(env, url))
			return html(renderInvite({
				code, name: invite.personName ?? invite.grantName, role: invite.role, returning: Boolean(invite.personId),
				emailTo: byEmail ? maskEmail(invite.email!) : null,
			}), 200, {}, { script: true })
		}
		return jsonError('Method not allowed.', 405)
	}
	if (request.method !== 'POST') return jsonError('Method not allowed.', 405)
	if (!sameOrigin(request, url)) return jsonError('Origin is not allowed.', 403)

	if (path === '/ledger/logout') {
		// Sign-out ends the session in the database, so a copy of the cookie no longer opens it.
		const token = sessionToken(request, url)
		if (token) await endSession(db, token)
		return redirect('/ledger', sessionCookie('', 0, url))
	}

	// A client at the limit of failures waits, even with a correct proof.
	const client = await clientKey(request, ownerToken)
	const wait = await failureWait(db, client)
	const signedIn = (token: string, next: unknown) => json(
		{ next: ledgerPage(typeof next === 'string' ? next : null, url) }, 200, { 'Set-Cookie': sessionCookie(token, sessionSeconds, url) },
	)

	if (path === '/ledger/setup' || path === '/ledger/enroll') {
		const setup = path === '/ledger/setup'
		const page = async (error: string, status: number, headers: Record<string, string> = {}) => html(
			setup ? renderSetup({ error, recovery: await hasOwnerAccount(db) }) : renderEnroll({ error }), status, headers,
		)
		if (wait) return page(waitMessage(wait), 429, { 'Retry-After': String(wait) })
		const form = new URLSearchParams(await boundedText(request, 4096))
		const token = form.get('token') ?? ''
		if (!setup) {
			const code = await enrollWithToken(db, token)
			if (!code) {
				await recordFailure(db, client)
				return page('This token does not open the browser. Sign in with your passkey, or ask the owner of the Books for an invite.', 401)
			}
			return redirect('/ledger/invite/' + code)
		}
		if (!await matchesSecret(token, ownerToken)) {
			await recordFailure(db, client)
			return page('The owner token is incorrect.', 401)
		}
		const name = nameOf(form.get('name'))
		if (!name) return page('Enter your name.', 400)
		const given = form.get('email')?.trim()
		const email = given ? emailOf(given) : null
		if (given && !email) return page('Enter a valid email address, or none.', 400)
		try {
			return redirect('/ledger/invite/' + (await setupOwner(db, { name, email })).code)
		} catch (error) {
			if (error instanceof LedgerError) return page(error.message, error.status)
			throw error
		}
	}

	if (!path.startsWith('/ledger/auth/')) return jsonError('Not found.', 404)
	if (wait) return jsonError(waitMessage(wait), 429, { 'Retry-After': String(wait) })
	const body = await jsonBody(request)

	if (path === '/ledger/auth/passkey/options') return json(await authenticationOptions(db, url))

	if (path === '/ledger/auth/passkey/verify') {
		const checked = await verifyAuthentication(db, url, body.response)
		const grant = checked && await grantOfPerson(db, checked.personId)
		if (!checked || !grant) {
			await recordFailure(db, client)
			return jsonError('This passkey does not open these Books.', 401)
		}
		// A sign-in gives a new session. The session of the cookie ends, so a passkey check replaces it.
		const session = await sessionStatements(db, { grantId: grant.id, personId: checked.personId, passkey: true, replaces: sessionToken(request, url) })
		try {
			await db.batch([...checked.statements, ...session.statements])
		} catch (error) {
			if (alreadyDone(error)) return jsonError('This sign-in was already used. Try again.', 409)
			throw error
		}
		return signedIn(session.token, body.next)
	}

	if (path.startsWith('/ledger/auth/invite/')) {
		const invite = typeof body.code === 'string' ? await findInvite(db, body.code) : null
		if (!invite) {
			await recordFailure(db, client)
			return jsonError('This invite link was used or has expired. Ask the owner of the Books for a new invite.', 404)
		}
		// A new person takes the ID of the invite, so the passkey names the person before the person exists.
		const personId = invite.personId ?? invite.id
		const name = invite.personName ?? nameOf(body.name)
		if (!name) return jsonError('Enter your name.', 400)
		if (path === '/ledger/auth/invite/options') {
			return json(await registrationOptions(db, url, {
				target: `invite:${invite.id}`, personId, userName: invite.email ?? name, displayName: name,
			}))
		}
		// A new person joins with a code to the address of the invite, and registers no passkey.
		if (path === '/ledger/auth/invite/code' || path === '/ledger/auth/invite/code/verify') {
			const send = await mailSender(env, url)
			if (!send || !await joinsByEmail(db, invite, send)) return jsonError('This invite needs a passkey.', 404)
			const target = `invite:${invite.id}`
			if (path.endsWith('/code')) {
				try {
					if (!await mailCode(db, send, { target, to: invite.email!, personId: null, origin: url.origin, join: true })) {
						return jsonError('Too many codes went to this address. Try again in an hour, or register a passkey.', 429)
					}
				} catch (error) {
					console.error('The code of the invite was not sent.', error)
					return jsonError('The email was not sent. Try again, or register a passkey.', 502)
				}
				return json({ sent: true, to: maskEmail(invite.email!) })
			}
			const row = await checkCode(db, target, body.emailCode)
			if (!row) {
				await recordFailure(db, client)
				return jsonError('The code is incorrect or has expired.', 401)
			}
			const session = await sessionStatements(db, { grantId: invite.grantId, personId, passkey: false, replaces: sessionToken(request, url) })
			try {
				await db.batch([useVerification(db, row.id), useVerification(db, invite.id), ...await personStatements(db, invite, name, { requireEmail: true }), ...session.statements])
			} catch (error) {
				if (error instanceof LedgerError) return jsonError(error.message, error.status)
				if (error instanceof Error && /UNIQUE constraint failed:.*people\.email/i.test(error.message)) {
					return jsonError('This email address already belongs to another person of these Books. Register a passkey instead, or ask the owner for a new invite.', 409)
				}
				if (alreadyDone(error)) return jsonError('This invite link was already used. Sign in with a code by email.', 409)
				throw error
			}
			return signedIn(session.token, null)
		}
		if (path !== '/ledger/auth/invite/verify') return jsonError('Not found.', 404)
		const checked = await verifyRegistration(db, url, `invite:${invite.id}`, body.response)
		if (!checked) return jsonError('The passkey was not registered. Try again.', 400)
		const session = await sessionStatements(db, { grantId: invite.grantId, personId, passkey: true, replaces: sessionToken(request, url) })
		try {
			await db.batch([
				useVerification(db, checked.challengeId),
				useVerification(db, invite.id),
				...(invite.personId ? [] : await personStatements(db, invite, name)),
				passkeyStatement(db, personId, checked.passkey, passkeyName(request.headers.get('user-agent'))),
				...session.statements,
			])
		} catch (error) {
			if (alreadyDone(error)) return jsonError('This invite link was already used. Sign in with your passkey.', 409)
			throw error
		}
		return signedIn(session.token, null)
	}

	const send = await mailSender(env, url)
	if (path === '/ledger/auth/code') {
		if (!send) return jsonError('These Books send no sign-in codes. Sign in with your passkey.', 404)
		const email = emailOf(body.email)
		if (!email) return jsonError('Enter a valid email address.', 400)
		// The answer is the same for a known and an unknown address, and it does not wait for the send.
		ctx.waitUntil(sendCode(db, send, email, url.origin).catch((error) => console.error('The sign-in code was not sent.', error)))
		return json({ sent: true })
	}

	if (path === '/ledger/auth/code/verify') {
		if (!send) return jsonError('These Books send no sign-in codes. Sign in with your passkey.', 404)
		const row = await checkCode(db, emailOf(body.email), body.code)
		const grant = row?.personId ? await grantOfPerson(db, row.personId) : null
		if (!row?.personId || !grant) {
			await recordFailure(db, client)
			return jsonError('The code is incorrect or has expired.', 401)
		}
		const session = await sessionStatements(db, { grantId: grant.id, personId: row.personId, passkey: false, replaces: sessionToken(request, url) })
		try {
			await db.batch([useVerification(db, row.id), ...session.statements])
		} catch (error) {
			if (alreadyDone(error)) return jsonError('The code is incorrect or has expired.', 401)
			throw error
		}
		return signedIn(session.token, body.next)
	}

	return jsonError('Not found.', 404)
}

/**
 * The refusal of a change that needs a passkey check. A person with a
 * passkey gets the prompt of the browser. A person who signs in with codes
 * only has no passkey to check, and reads how to add one.
 */
async function passkeyNeeded(db: D1Database, session: Session, adding = false) {
	if (session.passkeyAt === null && !await db.prepare('SELECT 1 FROM passkeys WHERE person_id = ?1 AND removed_at IS NULL LIMIT 1').bind(session.personId).first()) {
		return jsonError(adding
			? 'To add a passkey, sign out and sign in again with a code by email. You can then add a passkey for 10 minutes.'
			: 'This change needs a passkey. Add a passkey under Sign-in, sign in with it, and try again.', 403)
	}
	return jsonError('Confirm with your passkey to continue.', 403, undefined, { reauth: true })
}

/**
 * The sign-in of the person of a session, and the access of the Books for an
 * owner: /ledger/api/account, /ledger/api/access, and /ledger/api/mail. A change here needs a
 * passkey check in the last 10 minutes. A session that opened with an
 * emailed code in the last 10 minutes can add a passkey, which is how a
 * person registers a new device.
 */
export async function serveAccount(request: Request, url: URL, env: AuthEnv, session: Session) {
	const db = env.DB
	const path = url.pathname.slice('/ledger/api/'.length)
	const owner = hasRole(session.actor, 'owner')
	const ownerOnly = () => jsonError('Only an owner changes the access to the Books.', 403)
	if (request.method === 'GET') {
		if (path === 'account') {
			return json({
				...await readAccount(db, session.personId),
				grant: { id: session.actor.id, name: session.actor.name, role: session.actor.role },
				emailCodes: Boolean(await mailSender(env, url)),
				passkeyCheck: hasRecentPasskey(session),
			})
		}
		if (path === 'access') {
			if (!owner) return ownerOnly()
			return json({ ...await runAs(session.actor, () => listAccess(db)), emailCodes: Boolean(await mailSender(env, url)) })
		}
		if (path === 'mail') {
			if (!owner) return ownerOnly()
			return json((await mailState(env, url)).view)
		}
		if (path === 'mcp') return json(await readMcpOAuthSettings(db, url, session.actor.id))
		return jsonError('Not found.', 404)
	}
	// The caller checked the Origin of the POST.
	const body = await jsonBody(request)

	if (path === 'mcp') {
		if (Object.keys(body).length !== 1) return jsonError('Choose a setting or connection.', 400)
		if (typeof body.enabled === 'boolean') {
			if (!owner) return ownerOnly()
			if (!hasRecentPasskey(session)) return passkeyNeeded(db, session)
			if (!await setMcpOAuthEnabled(db, body.enabled, session.actor.id)) return ownerOnly()
		} else if (typeof body.disconnect === 'string' && /^[a-f0-9-]{36}$/.test(body.disconnect)) {
			await disconnectMcpOAuth(db, url, session.actor.id, body.disconnect)
		} else return jsonError('Choose a setting or connection.', 400)
		return json(await readMcpOAuthSettings(db, url, session.actor.id))
	}

	if (path === 'account/sign-out-everywhere') {
		await db.batch([
			db.prepare('UPDATE browser_sessions SET ended_at = ?1 WHERE person_id = ?2 AND ended_at IS NULL')
				.bind(new Date().toISOString(), session.personId),
			...endMcpOAuthOfGrantStatements(db, session.actor.id),
		])
		return json({ signedOut: true }, 200, { 'Set-Cookie': sessionCookie('', 0, url) })
	}
	if (path === 'account/passkeys/options' || path === 'account/passkeys') {
		if (!hasRecentPasskey(session) && !isNewSession(session)) return passkeyNeeded(db, session, true)
		const target = `person:${session.personId}` as const
		if (path.endsWith('/options')) {
			const { person } = await readAccount(db, session.personId)
			return json(await registrationOptions(db, url, {
				target, personId: session.personId, userName: person.email ?? person.name, displayName: person.name,
			}))
		}
		const checked = await verifyRegistration(db, url, target, body.response)
		if (!checked) return jsonError('The passkey was not registered. Try again.', 400)
		const name = nameOf(body.name) ?? passkeyName(request.headers.get('user-agent'))
		try {
			await db.batch([useVerification(db, checked.challengeId), passkeyStatement(db, session.personId, checked.passkey, name)])
		} catch (error) {
			if (alreadyDone(error)) return jsonError('This passkey is already registered.', 409)
			throw error
		}
		return json(await readAccount(db, session.personId))
	}

	if (!['account/email', 'account/passkeys/rename', 'account/passkeys/remove', 'access/invite', 'access/revoke', 'access/role', 'access/renew', 'mail', 'mail/test'].includes(path)) {
		return jsonError('Not found.', 404)
	}
	if ((path.startsWith('access/') || path.startsWith('mail')) && !owner) return ownerOnly()
	if (!hasRecentPasskey(session)) return passkeyNeeded(db, session)

	if (path === 'mail') {
		const parsed = mailSettingsSchema.safeParse(body)
		if (!parsed.success) return jsonError('Choose a provider and give a valid sender address.', 400)
		await runAs(session.actor, () => saveMailSettings(env, parsed.data))
		return json((await mailState(env, url)).view)
	}
	if (path === 'mail/test') {
		// A test message to the address of the owner shows what the provider answers.
		const state = await mailState(env, url)
		if (!state.sender) return jsonError(state.view.problem ?? 'The Books send no email.', 409)
		const { person } = await readAccount(db, session.personId)
		if (!person.email) return jsonError('Save your own email address under Sign-in first. The test goes to it.', 409)
		try {
			await state.sender({
				to: person.email,
				subject: 'Test email from the Books',
				text: `This is a test from the Books at ${url.origin}. ${person.name} sent it from Settings. The Books can send email to this address.`,
			})
		} catch (error) {
			return jsonError(error instanceof Error ? error.message : 'The provider refused the message.', 502)
		}
		return json({ sent: true, to: person.email })
	}

	if (path === 'account/email') {
		const email = body.email === null || body.email === '' ? null : emailOf(body.email)
		if (body.email && !email) return jsonError('Enter a valid email address.', 400)
		await setEmail(db, session.personId, email)
		return json(await readAccount(db, session.personId))
	}
	if (path === 'account/passkeys/rename' || path === 'account/passkeys/remove') {
		if (typeof body.id !== 'string') return jsonError('Choose a passkey.', 400)
		if (path.endsWith('/remove')) await removePasskey(db, session.personId, body.id)
		else {
			const name = nameOf(body.name)
			if (!name) return jsonError('Enter a name for the passkey.', 400)
			await renamePasskey(db, session.personId, body.id, name)
		}
		return json(await readAccount(db, session.personId))
	}
	if (path === 'access/invite') {
		const parsed = invitePersonSchema.safeParse(body)
		if (!parsed.success) return jsonError('Give a name and a role for the invite.', 400)
		const send = await mailSender(env, url)
		return json(await runAs(session.actor, () => invitePerson(db, parsed.data, { origin: url.origin, send })))
	}
	if (path === 'access/role') {
		const parsed = changeRoleSchema.safeParse(body)
		if (!parsed.success) return jsonError('Give the grant and its new role.', 400)
		const send = await mailSender(env, url)
		return json(await runAs(session.actor, () => changeRole(db, parsed.data, { origin: url.origin, send })))
	}
	if (path === 'access/renew') {
		if (typeof body.grantId !== 'string') return jsonError('Give the grant of the invite.', 400)
		const send = await mailSender(env, url)
		const grantId = body.grantId
		return json(await runAs(session.actor, () => renewInvite(db, grantId, { origin: url.origin, send })))
	}
	const parsed = revokeAccessSchema.safeParse(body)
	if (!parsed.success) return jsonError('Give the grant and a reason for the revoke.', 400)
	return json(await runAs(session.actor, () => revokeAccess(db, parsed.data)))
}
