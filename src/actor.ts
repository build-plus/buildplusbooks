import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * The person or agent of the current request. Each write records the grant
 * of its actor. The roles are in order: each role can do what the roles
 * before it can do.
 */
export const roles = ['viewer', 'bookkeeper', 'accountant', 'owner'] as const
export type Role = (typeof roles)[number]
export type Actor = { id: string; name: string; kind: 'person' | 'agent'; role: Role }

const storage = new AsyncLocalStorage<Actor>()

export function runAs<Result>(actor: Actor, call: () => Result) {
	return storage.run(actor, call)
}

/** @throws {Error} When the code runs outside a request with an actor */
export function currentActor() {
	const actor = storage.getStore()
	if (!actor) throw new Error('This write has no actor.')
	return actor
}

export function hasRole(actor: Actor, minimum: Role) {
	return roles.indexOf(actor.role) >= roles.indexOf(minimum)
}
