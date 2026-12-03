import worker from '../src/index'
import { runAs } from '../src/actor'
import { closePeriod, reopenPeriod } from '../src/close'
import { buildCodeLines } from '../src/coding-suggestions'
import { LedgerError } from '../src/core'
import type { StatementCode } from '../src/scenarios'

type Env = Parameters<typeof worker.fetch>[1]

/**
 * Test Worker for test/accounting-review.test.mjs:
 * 1. /test/close-race: runs closePeriod with a deterministic mid-flight
 *    interleaving (either reopening the prior close or committing the same
 *    close concurrently) right before the conditional INSERT batch runs.
 * 2. /test/split-invariants: runs buildCodeLines over edge-case and grid splits
 *    inside the Workers runtime to verify exact conservation and sign safety.
 */
export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const url = new URL(request.url)
		if (url.pathname === '/test/split-invariants') {
			const body = await request.json() as { cases: { code: StatementCode; rowAmount: string }[] }
			const results = body.cases.map(({ code, rowAmount }) => buildCodeLines(code, rowAmount))
			return Response.json({ results })
		}
		if (url.pathname === '/test/close-race') {
			const periodEnd = url.searchParams.get('periodEnd')!
			const mode = url.searchParams.get('mode') as 'reopen' | 'same_close'
			const reopenEnd = url.searchParams.get('reopenEnd')
			const grant = await env.DB.prepare(
				`SELECT id, name, kind, role FROM access_grants WHERE revoked_at IS NULL AND role = 'owner' LIMIT 1`,
			).first<{ id: string; name: string; kind: 'person' | 'agent'; role: 'owner' }>()
			if (!grant) return Response.json({ ok: false, status: 500, message: 'No active owner grant found.' })
			const actor = grant
			let injected = false
			const intercepted = new Proxy(env.DB, {
				get(target, property) {
					const value = Reflect.get(target, property, target)
					if (property === 'batch') {
						return async (statements: D1PreparedStatement[]) => {
							if (!injected) {
								injected = true
								if (mode === 'reopen') {
									await runAs(actor, () => reopenPeriod(target, { periodEnd: reopenEnd!, reason: 'Concurrent reopen mid-close' }))
								} else {
									await runAs(actor, () => closePeriod(target, { periodEnd }))
								}
							}
							return target.batch(statements)
						}
					}
					return typeof value === 'function' ? value.bind(target) : value
				},
			})
			try {
				const record = await runAs(actor, () => closePeriod(intercepted, { periodEnd }))
				return Response.json({ ok: true, injected, record })
			} catch (error) {
				if (error instanceof LedgerError) {
					return Response.json({ ok: false, injected, status: error.status, message: error.message })
				}
				throw error
			}
		}
		return worker.fetch(request, env, ctx)
	},
}
