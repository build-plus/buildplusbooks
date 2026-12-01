import worker from '../src/index'

type Env = Parameters<typeof worker.fetch>[1]

/**
 * The Worker of src/index.ts with a count of the D1 statements of each
 * request in the response header X-D1-Statements. A statement in a batch
 * counts once, as it does in the D1 limit of queries per invocation. The
 * tests run it with `wrangler dev test/count-queries.ts`.
 */
export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		let statements = 0
		const targets = new WeakMap<object, D1PreparedStatement>()
		const counted = (statement: D1PreparedStatement): D1PreparedStatement => {
			const proxy = new Proxy(statement, {
				get(target, property) {
					const value = Reflect.get(target, property, target)
					if (property === 'bind') return (...values: unknown[]) => counted(target.bind(...values))
					if (['first', 'all', 'run', 'raw'].includes(String(property))) {
						return (...args: unknown[]) => {
							statements++
							return value.apply(target, args)
						}
					}
					return typeof value === 'function' ? value.bind(target) : value
				},
			})
			targets.set(proxy, statement)
			return proxy
		}
		const db = new Proxy(env.DB, {
			get(target, property) {
				const value = Reflect.get(target, property, target)
				if (property === 'prepare') return (query: string) => counted(target.prepare(query))
				if (property === 'batch') {
					return (list: D1PreparedStatement[]) => {
						statements += list.length
						return target.batch(list.map((statement) => targets.get(statement) ?? statement))
					}
				}
				return typeof value === 'function' ? value.bind(target) : value
			},
		})
		const response = await worker.fetch(request, { ...env, DB: db }, ctx)
		const headers = new Headers(response.headers)
		headers.set('X-D1-Statements', String(statements))
		return new Response(response.body, { status: response.status, headers })
	},
}
