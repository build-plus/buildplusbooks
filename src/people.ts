import { z } from 'zod'
import { actorOfToken, type GrantRow, grantSelect, rootActor } from './access'
import { type Actor, currentActor, roles } from './actor'
import { LedgerError } from './core'
import { emailOf, type MailSender } from './mail'
import { endMcpOAuthOfGrantStatements } from './mcp-oauth'
import { randomSecret, sha256 } from './session'

/**
 * The people who sign in to the Books in the browser. An owner invites a
 * person: the Worker makes a grant with the role and a link that the person
 * opens once to register a passkey. No one holds a token of that grant: it
 * opens only through sign-in. See migrations/0017_people.sql.
 */

/** An invite of a new person stays open this long. */
const inviteSeconds = 7 * 24 * 60 * 60
/** A link made at /ledger/setup or /ledger/enroll opens in the same browser, so it is short. */
const setupSeconds = 15 * 60
const setupNote = 'The owner account, made at /ledger/setup with the owner token.'

const text = z.string().trim().min(1).max(200)
export const invitePersonSchema = z.strictObject({
	name: text,
	role: z.enum(roles),
	email: z.string().trim().max(254).optional(),
	note: z.string().trim().min(1).max(2000).optional(),
	personId: text.optional(),
})

export type Invite = {
	id: string
	grantId: string
	/** The person who registers one more passkey, or null for a new person. */
	personId: string | null
	personName: string | null
	email: string | null
	createdBy: string
	grantName: string
	role: Actor['role']
}

/** The open invite of a code from a link, or null: no such code, used, expired, or to a revoked grant. */
export async function findInvite(db: D1Database, code: string): Promise<Invite | null> {
	if (!/^[a-f0-9]{64}$/.test(code)) return null
	return db.prepare(`
		SELECT invite.id, invite.grant_id AS grantId, invite.person_id AS personId, person.name AS personName,
			invite.email, invite.created_by AS createdBy, held.name AS grantName, held.role
		FROM verifications AS invite
		JOIN access_grants AS held ON held.id = invite.grant_id
		LEFT JOIN people AS person ON person.id = invite.person_id
		WHERE invite.type = 'invite' AND invite.code_hash = ?1 AND invite.used_at IS NULL AND invite.expires_at > ?2
			AND held.revoked_at IS NULL
	`).bind(await sha256(code), new Date().toISOString()).first<Invite>()
}

/** The statement that keeps an invite to a grant, and the code for its link. */
async function inviteStatement(
	db: D1Database,
	input: { grantId: string; personId?: string | null; email?: string | null; createdBy: string; seconds: number },
) {
	const code = randomSecret()
	const now = new Date()
	const expiresAt = new Date(now.getTime() + input.seconds * 1000).toISOString()
	const statement = db.prepare(`
		INSERT INTO verifications (id, type, target, code_hash, grant_id, person_id, email, created_at, created_by, expires_at)
		VALUES (?1, 'invite', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
	`).bind(crypto.randomUUID(), 'grant:' + input.grantId, await sha256(code), input.grantId, input.personId ?? null,
		input.email ?? null, now.toISOString(), input.createdBy, expiresAt)
	return { code, expiresAt, statement }
}

/**
 * The statement that makes the grant of a person who signs in. Its token is
 * random and dropped: the Worker keeps the hash, and no one holds the token.
 */
async function grantStatement(db: D1Database, input: { id: string; name: string; role: Actor['role']; note?: string | null; grantedBy: string }) {
	return db.prepare(`
		INSERT INTO access_grants (id, name, kind, role, token_hash, note, granted_at, granted_by)
		VALUES (?1, ?2, 'person', ?3, ?4, ?5, ?6, ?7)
	`).bind(input.id, input.name, input.role, await sha256('bpb_' + randomSecret()), input.note ?? null, new Date().toISOString(), input.grantedBy)
}

/** The grant with access of a person, or null. */
export async function grantOfPerson(db: D1Database, personId: string) {
	return db.prepare(`
		SELECT held.id, held.name, held.kind, held.role FROM person_grants AS link
		JOIN access_grants AS held ON held.id = link.grant_id
		WHERE link.person_id = ?1 AND held.revoked_at IS NULL
	`).bind(personId).first<Actor>()
}

async function sendInviteEmail(
	context: { origin: string; send: MailSender | null },
	input: { name: string; role: Actor['role']; email: string | null; link: string },
) {
	if (!input.email || !context.send) return { emailed: false, emailError: undefined as string | undefined }
	try {
		await context.send({
			to: input.email,
			subject: 'Your invite to the Books',
			text: [
				`${input.name}, you are invited to the Books at ${context.origin} with the role ${input.role}.`,
				'',
				'Open this link to register a passkey and sign in. It works once, for 7 days:',
				input.link,
				'',
				'If you did not expect this invite, ignore this message.',
			].join('\n'),
		})
		return { emailed: true, emailError: undefined as string | undefined }
	} catch (error) {
		console.error('The invite email was not sent.', error)
		const detail = error instanceof Error && error.message.trim() ? error.message.trim().slice(0, 200) : 'The mail provider refused the message.'
		return { emailed: false, emailError: detail }
	}
}

/**
 * Invites a person to the Books with a role. The result has the link, once.
 * With a sender and an email address, the Worker also sends the link. With
 * `personId`, a person who already signs in gets the new grant at once and
 * no link: that is a role change, after the revoke of the earlier grant.
 */
export async function invitePerson(
	db: D1Database,
	input: z.infer<typeof invitePersonSchema>,
	context: { origin: string; send: MailSender | null },
) {
	const email = input.email ? emailOf(input.email) : null
	if (input.email && !email) throw new LedgerError('Give a valid email address, or none.', 400)
	const actor = currentActor()
	const grantId = crypto.randomUUID()
	const grant = await grantStatement(db, { id: grantId, name: input.name, role: input.role, note: input.note, grantedBy: actor.id })
	const read = () => db.prepare(grantSelect + ' WHERE grant.id = ?').bind(grantId).first<GrantRow>()
	const refused = (error: unknown) => {
		const message = error instanceof Error ? error.message : ''
		if (message.includes('access_grant_invalid')) return new LedgerError('Only an owner with access can invite a person.', 403)
		if (message.includes('person_has_grant')) {
			return new LedgerError('This person has a grant with access. Revoke it with revoke_access first, then give the new role.', 409)
		}
		return error
	}
	if (input.personId) {
		const person = await db.prepare('SELECT id FROM people WHERE id = ?1').bind(input.personId).first()
		if (!person) throw new LedgerError('This person does not exist. Read list_access for the people of the Books.', 404)
		if (email) throw new LedgerError('A person who signs in sets their own email address in Settings. Leave email out.', 400)
		try {
			await db.batch([
				grant,
				db.prepare('INSERT INTO person_grants (grant_id, person_id, linked_at, linked_by) VALUES (?1, ?2, ?3, ?4)')
					.bind(grantId, input.personId, new Date().toISOString(), actor.id),
			])
		} catch (error) {
			throw refused(error)
		}
		return { grant: await read(), invite: null, emailed: false }
	}
	const invite = await inviteStatement(db, { grantId, email, createdBy: actor.id, seconds: inviteSeconds })
	try {
		await db.batch([grant, invite.statement])
	} catch (error) {
		throw refused(error)
	}
	const link = context.origin + '/ledger/invite/' + invite.code
	const delivery = await sendInviteEmail(context, { name: input.name, role: input.role, email, link })
	return {
		grant: await read(),
		invite: { link, expiresAt: invite.expiresAt },
		emailed: delivery.emailed,
		...(delivery.emailError ? { emailError: delivery.emailError } : {}),
	}
}

export const changeRoleSchema = z.strictObject({ grantId: text, role: z.enum(roles) })

/** The grant of a person to change, or a refusal. An agent and a person with a token have no change here. */
async function personGrant(db: D1Database, grantId: string) {
	const grant = await db.prepare(grantSelect + ' WHERE grant.id = ?').bind(grantId).first<GrantRow>()
	if (!grant || grant.id === rootActor.id) throw new LedgerError('This access grant does not exist.', 404)
	if (grant.revokedAt) throw new LedgerError('This grant was revoked. Invite the person again.', 409)
	if (grant.kind !== 'person') throw new LedgerError('An agent keeps its role. Revoke its grant and call grant_access for a new one.', 409)
	return grant
}

/** The latest unopened invite to a grant (open or expired), or null. */
function unopenedInvite(db: D1Database, grantId: string) {
	return db.prepare(`
		SELECT id, email FROM verifications
		WHERE type = 'invite' AND grant_id = ?1 AND person_id IS NULL AND used_at IS NULL
		ORDER BY created_at DESC LIMIT 1
	`).bind(grantId).first<{ id: string; email: string | null }>()
}

/** Atomically revokes an unopened invite grant and replaces it with a new grant and invite in one D1 batch. */
async function replaceInviteGrant(
	db: D1Database,
	grant: GrantRow,
	next: { role: Actor['role']; email: string | null; reason: string },
	context: { origin: string; send: MailSender | null },
) {
	const actor = currentActor()
	const now = new Date().toISOString()
	const grantId = crypto.randomUUID()
	const code = randomSecret()
	const expiresAt = new Date(Date.now() + inviteSeconds * 1000).toISOString()
	const [tokenHash, codeHash] = await Promise.all([sha256('bpb_' + randomSecret()), sha256(code)])
	try {
		const [revoked] = await db.batch([
			db.prepare(`
				UPDATE access_grants SET revoked_at = ?1, revoked_by = ?2, revoke_reason = ?3
				WHERE id = ?4 AND revoked_at IS NULL
					AND NOT EXISTS (SELECT 1 FROM person_grants WHERE grant_id = ?4)
			`).bind(now, actor.id, next.reason, grant.id),
			db.prepare(`
				INSERT INTO access_grants (id, name, kind, role, token_hash, note, granted_at, granted_by)
				SELECT ?1, ?2, 'person', ?3, ?4, ?5, ?6, ?7 FROM (SELECT 1) WHERE changes() = 1
			`).bind(grantId, grant.name, next.role, tokenHash, grant.note ?? null, now, actor.id),
			db.prepare(`
				INSERT INTO verifications (id, type, target, code_hash, grant_id, person_id, email, created_at, created_by, expires_at)
				SELECT ?1, 'invite', ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8
				FROM (SELECT 1) WHERE EXISTS (SELECT 1 FROM access_grants WHERE id = ?4)
			`).bind(crypto.randomUUID(), 'grant:' + grantId, codeHash, grantId, next.email, now, actor.id, expiresAt),
			db.prepare(`
				UPDATE browser_sessions SET ended_at = ?1
				WHERE grant_id = ?2 AND ended_at IS NULL AND EXISTS (SELECT 1 FROM access_grants WHERE id = ?3)
			`).bind(now, grant.id, grantId),
			db.prepare(`
				UPDATE verifications SET used_at = ?1
				WHERE grant_id = ?2 AND type = 'invite' AND used_at IS NULL AND EXISTS (SELECT 1 FROM access_grants WHERE id = ?3)
			`).bind(now, grant.id, grantId),
		])
		if (!revoked?.meta.changes) {
			throw new LedgerError('This invite was already accepted, replaced, or revoked. Reload access and try again.', 409)
		}
	} catch (error) {
		if (error instanceof LedgerError) throw error
		if (error instanceof Error && /access_grant_(?:invalid|fixed)/.test(error.message)) {
			throw new LedgerError('Only an owner with access changes access.', 403)
		}
		throw error
	}
	const link = context.origin + '/ledger/invite/' + code
	const delivery = await sendInviteEmail(context, { name: grant.name, role: next.role, email: next.email, link })
	return {
		grant: await db.prepare(grantSelect + ' WHERE grant.id = ?').bind(grantId).first<GrantRow>(),
		invite: { link, expiresAt },
		emailed: delivery.emailed,
		...(delivery.emailError ? { emailError: delivery.emailError } : {}),
	}
}

/**
 * Gives a person another role. The role of a grant is fixed, so the grant is
 * revoked and a new one is made in one batch. A person who signs in gets the
 * new grant at once and signs in again. A person who has not opened their
 * invite (whether open or expired) gets a new invite, and the result has its
 * link once.
 */
export async function changeRole(
	db: D1Database,
	input: z.infer<typeof changeRoleSchema>,
	context: { origin: string; send: MailSender | null },
) {
	const actor = currentActor()
	const grant = await personGrant(db, input.grantId)
	if (grant.id === actor.id) throw new LedgerError('You do not change your own role. Ask another owner.', 409)
	if (grant.role === input.role) throw new LedgerError(`This person has the role ${input.role} already.`, 409)
	const reason = `The role changed from ${grant.role} to ${input.role}.`
	if (!grant.personId) {
		const invite = await unopenedInvite(db, grant.id)
		if (!invite) throw new LedgerError('This person has a token and no sign-in. Revoke the grant, then invite them with the new role.', 409)
		return replaceInviteGrant(db, grant, { role: input.role, email: invite.email, reason }, context)
	}
	const now = new Date().toISOString()
	const grantId = crypto.randomUUID()
	try {
		await db.batch([
			db.prepare('UPDATE access_grants SET revoked_at = ?1, revoked_by = ?2, revoke_reason = ?3 WHERE id = ?4 AND revoked_at IS NULL')
				.bind(now, actor.id, reason, grant.id),
			db.prepare('UPDATE browser_sessions SET ended_at = ?1 WHERE grant_id = ?2 AND ended_at IS NULL').bind(now, grant.id),
			...endMcpOAuthOfGrantStatements(db, grant.id),
			await grantStatement(db, { id: grantId, name: grant.name, role: input.role, note: grant.note, grantedBy: actor.id }),
			db.prepare('INSERT INTO person_grants (grant_id, person_id, linked_at, linked_by) VALUES (?1, ?2, ?3, ?4)')
				.bind(grantId, grant.personId, now, actor.id),
		])
	} catch (error) {
		if (error instanceof Error && error.message.includes('person_has_grant')) {
			throw new LedgerError('This person already received another grant concurrently. Reload access and try again.', 409)
		}
		if (error instanceof Error && /access_grant_(?:invalid|fixed)/.test(error.message)) {
			throw new LedgerError('Only an owner with access changes a role.', 403)
		}
		throw error
	}
	return { grant: await db.prepare(grantSelect + ' WHERE grant.id = ?').bind(grantId).first<GrantRow>(), invite: null, emailed: false }
}

/**
 * Makes a new invite for a person who has not opened theirs: the link was
 * lost, or it has expired. The earlier grant and its link end in the same
 * batch, and the result has the new link once.
 */
export async function renewInvite(db: D1Database, grantId: string, context: { origin: string; send: MailSender | null }) {
	const grant = await personGrant(db, grantId)
	if (grant.personId) throw new LedgerError('This person signs in already and needs no invite.', 409)
	const invite = await unopenedInvite(db, grant.id)
	if (!invite) throw new LedgerError('This grant has a token and no invite. Revoke it, then invite the person.', 409)
	return replaceInviteGrant(db, grant, { role: grant.role, email: invite.email, reason: 'A new invite replaced this one.' }, context)
}

/**
 * The owner account of the deployment, for the holder of the owner token.
 * - While no person holds an owner grant, it makes one, granted by the owner
 *   token, with a link to register the first passkey.
 * - After that it is the way back in: with the name of an owner, it gives a
 *   link to register one more passkey for that owner. It makes no second
 *   owner. An owner invites the others.
 * The result is the code of the link, which opens for 15 minutes.
 */
export async function setupOwner(db: D1Database, input: { name: string; email: string | null }) {
	const name = input.name.trim()
	const same = (other: string) => other.trim().toLowerCase() === name.toLowerCase()
	const { results: owners } = await db.prepare(`
		SELECT person.id AS personId, person.name, held.id AS grantId FROM person_grants AS link
		JOIN access_grants AS held ON held.id = link.grant_id
		JOIN people AS person ON person.id = link.person_id
		WHERE held.role = 'owner' AND held.revoked_at IS NULL
	`).all<{ personId: string; name: string; grantId: string }>()
	const owner = owners.find((candidate) => same(candidate.name))
	if (owner) {
		const invite = await inviteStatement(db, { grantId: owner.grantId, personId: owner.personId, createdBy: rootActor.id, seconds: setupSeconds })
		await invite.statement.run()
		return { code: invite.code }
	}
	if (owners.length) {
		throw new LedgerError('An owner already signs in to these Books. To register a new passkey, enter the name of your owner account as it is written in Settings. To add an owner, invite them from Settings.', 409)
	}
	// A setup that stopped before its passkey left an owner grant with no person. The next setup uses it.
	const { results: pending } = await db.prepare(`
		SELECT held.id, held.name FROM access_grants AS held
		WHERE held.role = 'owner' AND held.kind = 'person' AND held.revoked_at IS NULL AND held.granted_by = 'root' AND held.note = ?1
			AND NOT EXISTS (SELECT 1 FROM person_grants WHERE grant_id = held.id)
	`).bind(setupNote).all<{ id: string; name: string }>()
	const grantId = pending.find((candidate) => same(candidate.name))?.id ?? crypto.randomUUID()
	const invite = await inviteStatement(db, { grantId, email: input.email, createdBy: rootActor.id, seconds: setupSeconds })
	await db.batch([
		...(pending.some((candidate) => candidate.id === grantId)
			? []
			: [await grantStatement(db, { id: grantId, name, role: 'owner', note: setupNote, grantedBy: rootActor.id })]),
		invite.statement,
	])
	return { code: invite.code }
}

/** True when a person signs in to these Books. Before that, the sign-in page is the setup page. */
export async function hasPeople(db: D1Database) {
	return Boolean(await db.prepare('SELECT 1 FROM people LIMIT 1').first())
}

/** True when a person holds an owner grant with access: the Books have an owner account. */
export async function hasOwnerAccount(db: D1Database) {
	return Boolean(await db.prepare(`
		SELECT 1 FROM person_grants AS link JOIN access_grants AS held ON held.id = link.grant_id
		WHERE held.role = 'owner' AND held.revoked_at IS NULL LIMIT 1
	`).first())
}

/**
 * The move of a grant with a token to sign-in: the token of a person grant
 * that no person signs in to gives a link to register a passkey, for 15
 * minutes. After that the token no longer opens the browser. The token of an
 * agent, of a grant with a person, or of no grant gives null.
 */
export async function enrollWithToken(db: D1Database, token: string) {
	const actor = await actorOfToken(db, token)
	if (!actor || actor.kind !== 'person' || actor.id === rootActor.id) return null
	const grant = await db.prepare(`
		SELECT held.granted_by AS grantedBy FROM access_grants AS held
		WHERE held.id = ?1 AND NOT EXISTS (SELECT 1 FROM person_grants WHERE grant_id = held.id)
	`).bind(actor.id).first<{ grantedBy: string | null }>()
	if (!grant) return null
	const invite = await inviteStatement(db, { grantId: actor.id, createdBy: grant.grantedBy ?? rootActor.id, seconds: setupSeconds })
	await invite.statement.run()
	return invite.code
}

/**
 * The statements that make the person of an invite and give them its grant.
 * The ID of the person is the ID of the invite, so the passkey that the
 * invite registers names the person before the person exists. An email
 * address that another person has is left out.
 */
export async function personStatements(
	db: D1Database,
	invite: Invite,
	name: string,
	options: { requireEmail?: boolean } = {},
) {
	const now = new Date().toISOString()
	const taken = invite.email && await db.prepare('SELECT 1 FROM people WHERE email = ?1').bind(invite.email).first()
	if (options.requireEmail && (!invite.email || taken)) {
		throw new LedgerError('This email address already belongs to another person of these Books. Register a passkey instead, or ask the owner for a new invite.', 409)
	}
	return [
		db.prepare('INSERT INTO people (id, name, email, created_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5)')
			.bind(invite.id, name, taken ? null : invite.email, now, invite.createdBy),
		db.prepare('INSERT INTO person_grants (grant_id, person_id, linked_at, linked_by) VALUES (?1, ?2, ?3, ?4)')
			.bind(invite.grantId, invite.id, now, invite.createdBy),
	]
}

/** The person with an email address, with their grant with access, or null. */
export async function personOfEmail(db: D1Database, email: string) {
	return db.prepare(`
		SELECT person.id AS personId, held.id AS grantId FROM people AS person
		JOIN person_grants AS link ON link.person_id = person.id
		JOIN access_grants AS held ON held.id = link.grant_id
		WHERE person.email = ?1 AND held.revoked_at IS NULL
	`).bind(email).first<{ personId: string; grantId: string }>()
}

export type AccountPasskey = { id: string; name: string; createdAt: string; lastUsedAt: string | null; backedUp: boolean }

/** The sign-in of a person for the Settings page: their email address, their passkeys, and their open sessions. */
export async function readAccount(db: D1Database, personId: string) {
	const now = new Date().toISOString()
	const [person, passkeys, sessions] = await db.batch<Record<string, unknown>>([
		db.prepare('SELECT id, name, email FROM people WHERE id = ?1').bind(personId),
		db.prepare(`
			SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt, backed_up AS backedUp
			FROM passkeys WHERE person_id = ?1 AND removed_at IS NULL ORDER BY created_at, id
		`).bind(personId),
		db.prepare('SELECT COUNT(*) AS count FROM browser_sessions WHERE person_id = ?1 AND ended_at IS NULL AND expires_at > ?2').bind(personId, now),
	])
	return {
		person: person!.results[0] as { id: string; name: string; email: string | null },
		passkeys: passkeys!.results.map((passkey) => ({ ...passkey, backedUp: passkey.backedUp === 1 })) as AccountPasskey[],
		sessions: Number(sessions!.results[0]?.count ?? 0),
	}
}

/** Gives a passkey of a person another name. */
export async function renamePasskey(db: D1Database, personId: string, id: string, name: string) {
	const result = await db.prepare('UPDATE passkeys SET name = ?1 WHERE id = ?2 AND person_id = ?3 AND removed_at IS NULL')
		.bind(name, id, personId).run()
	if (!result.meta.changes) throw new LedgerError('This passkey does not exist.', 404)
}

/** Removes a passkey of a person. The last passkey stays: without one, the person cannot sign in. */
export async function removePasskey(db: D1Database, personId: string, id: string) {
	const result = await db.prepare(`
		UPDATE passkeys SET removed_at = ?1 WHERE id = ?2 AND person_id = ?3 AND removed_at IS NULL
			AND (SELECT COUNT(*) FROM passkeys WHERE person_id = ?3 AND removed_at IS NULL) > 1
	`).bind(new Date().toISOString(), id, personId).run()
	if (result.meta.changes) return
	const exists = await db.prepare('SELECT 1 FROM passkeys WHERE id = ?1 AND person_id = ?2 AND removed_at IS NULL').bind(id, personId).first()
	if (!exists) throw new LedgerError('This passkey does not exist.', 404)
	throw new LedgerError('This is your only passkey. Add another passkey first, then remove this one.', 409)
}

/** Sets or clears the email address of a person, which takes their sign-in codes. */
export async function setEmail(db: D1Database, personId: string, email: string | null) {
	try {
		await db.prepare('UPDATE people SET email = ?1 WHERE id = ?2').bind(email, personId).run()
	} catch (error) {
		if (error instanceof Error && error.message.includes('UNIQUE')) {
			throw new LedgerError('Another person of these Books has this email address.', 409)
		}
		throw error
	}
}
