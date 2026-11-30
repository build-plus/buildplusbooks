// The Worker runs with nodejs_compat. This is the part of node:async_hooks that it uses.
declare module 'node:async_hooks' {
	export class AsyncLocalStorage<Store> {
		run<Result>(store: Store, callback: () => Result): Result
		getStore(): Store | undefined
	}
}
