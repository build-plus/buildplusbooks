import { z } from 'zod'
import { type Actor, currentActor, roles } from './actor'
import { LedgerError } from './core'
import { endMcpOAuthOfGrantStatements } from './mcp-oauth'

/**
 * Access to the Books. An owner grants a role to a person or an agent and
 * gets a token for it once. The Worker keeps the hash of the token. A revoke
 * ends the access and stays on the grant. The grants are the audit trail of
 * access. See the access_grants table in migrations/0001_schema.sql.
 */

export const rootActor: Actor = { id: 'root', name: 'Owner token of the deployment', kind: 'person', role: 'owner' }

const text = z.string().trim().min(1).max(200)
export const grantAccessSchema = z.strictObject({
	name: text,
	kind: z.enum(['person', 'agent']),
	role: z.enum(roles),
	note: z.string().trim().min(1).max(2000).optional(),
})
export const revokeAccessSchema = z.strictObject({ grantId: text, reason: z.string().trim().min(1).max(2000) })

async function sha256(value: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export type GrantRow = {
	id: string
	name: string
	kind: Actor['kind']
	role: Actor['role']
	note: string | null
	grantedAt: string
	grantedBy: string | null
	grantedByName: string | null
	revokedAt: string | null
	revokedBy: string | null
	revokedByName: string | null
	revokeReason: string | null
	/** The person who signs in to the grant in the browser, or null: an agent, or a person who has not opened an invite. */
	personId: string | null
	personName: string | null
	personEmail: string | null
}

export const grantSelect = `
	SELECT grant.id, grant.name, grant.kind, grant.role, grant.note,
		grant.granted_at AS grantedAt, grant.granted_by AS grantedBy, granter.name AS grantedByName,
		grant.revoked_at AS revokedAt, grant.revoked_by AS revokedBy, revoker.name AS revokedByName,
		grant.revoke_reason AS revokeReason,
		person.id AS personId, person.name AS personName, person.email AS personEmail
	FROM access_grants AS grant
	LEFT JOIN access_grants AS granter ON granter.id = grant.granted_by
	LEFT JOIN access_grants AS revoker ON revoker.id = grant.revoked_by
	LEFT JOIN person_grants AS link ON link.grant_id = grant.id
	LEFT JOIN people AS person ON person.id = link.person_id
`

/** An invite that no one has opened yet. The link of an invite shows once, when it is made. */
export type OpenInvite = {
	id: string; grantId: string; name: string; role: Actor['role']; email: string | null; createdAt: string; expiresAt: string; expired: boolean
}

/** The actor of a token with access, or null. */
export async function actorOfToken(db: D1Database, token: string): Promise<Actor | null> {
	if (!token || token.length > 1024) return null
	return db.prepare(`
		SELECT id, name, kind, role FROM access_grants WHERE token_hash = ? AND revoked_at IS NULL
	`).bind(await sha256(token)).first<Actor>()
}

/** The actor of a grant with access, or null. */
export async function actorOfGrant(db: D1Database, grantId: string): Promise<Actor | null> {
	return db.prepare('SELECT id, name, kind, role FROM access_grants WHERE id = ? AND revoked_at IS NULL')
		.bind(grantId).first<Actor>()
}

/** Each grant and revoke of access to the Books, first grant first, with the person of each grant and the unopened invites. */
export async function listAccess(db: D1Database) {
	const now = new Date().toISOString()
	const [grants, invites] = await db.batch<GrantRow | (Omit<OpenInvite, 'expired'> & { expired: number })>([
		db.prepare(grantSelect + ' ORDER BY grant.granted_at, grant.id'),
		db.prepare(`
			SELECT invite.id, invite.grant_id AS grantId, held.name, held.role, invite.email,
				invite.created_at AS createdAt, invite.expires_at AS expiresAt,
				CASE WHEN invite.expires_at <= ?1 THEN 1 ELSE 0 END AS expired
			FROM verifications AS invite
			JOIN access_grants AS held ON held.id = invite.grant_id
			WHERE invite.type = 'invite' AND invite.person_id IS NULL AND invite.used_at IS NULL AND held.revoked_at IS NULL
			ORDER BY invite.created_at, invite.id
		`).bind(now),
	])
	return {
		current: currentActor(),
		grants: grants!.results as GrantRow[],
		invites: (invites!.results as (Omit<OpenInvite, 'expired'> & { expired: number })[]).map((invite) => ({ ...invite, expired: Boolean(invite.expired) })),
	}
}

/**
 * Grants a role to a person or an agent. The result has the token. The
 * Worker cannot show the token again.
 */
export async function grantAccess(db: D1Database, input: z.infer<typeof grantAccessSchema>) {
	const id = crypto.randomUUID()
	const random = crypto.getRandomValues(new Uint8Array(32))
	const token = 'bpb_' + Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('')
	try {
		await db.prepare(`
			INSERT INTO access_grants (id, name, kind, role, token_hash, note, granted_at, granted_by)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`).bind(
			id, input.name, input.kind, input.role, await sha256(token), input.note ?? null,
			new Date().toISOString(), currentActor().id,
		).run()
	} catch (error) {
		if (error instanceof Error && error.message.includes('access_grant_invalid')) {
			throw new LedgerError('Only an owner with access can grant access.', 403)
		}
		throw error
	}
	const grant = await db.prepare(grantSelect + ' WHERE grant.id = ?').bind(id).first<GrantRow>()
	return { grant, token }
}

/**
 * Ends the access of a grant. The grant stays with the time, the owner, and
 * the reason. The browser sessions of the grant end, and so does an invite to
 * it that no one has opened.
 */
export async function revokeAccess(db: D1Database, input: z.infer<typeof revokeAccessSchema>) {
	const grant = await db.prepare(grantSelect + ' WHERE grant.id = ?').bind(input.grantId).first<GrantRow>()
	if (!grant) throw new LedgerError('This access grant does not exist.', 404)
	if (grant.id === rootActor.id) {
		throw new LedgerError('The owner token of the deployment has no revoke. Change the Worker secret to replace it.', 409)
	}
	if (grant.revokedAt) return grant
	const now = new Date().toISOString()
	try {
		await db.batch([
			db.prepare(`
				UPDATE access_grants SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL
			`).bind(now, currentActor().id, input.reason, grant.id),
			db.prepare('UPDATE browser_sessions SET ended_at = ?1 WHERE grant_id = ?2 AND ended_at IS NULL').bind(now, grant.id),
			db.prepare("UPDATE verifications SET used_at = ?1 WHERE grant_id = ?2 AND type = 'invite' AND used_at IS NULL").bind(now, grant.id),
			...endMcpOAuthOfGrantStatements(db, grant.id),
		])
	} catch (error) {
		if (error instanceof Error && error.message.includes('access_grant_fixed')) {
			throw new LedgerError('Only an owner with access can revoke access.', 403)
		}
		throw error
	}
	return db.prepare(grantSelect + ' WHERE grant.id = ?').bind(grant.id).first<GrantRow>()
}
