import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

/**
 * A setting of the viewer in browser storage, such as the pinned views or the
 * hidden columns. Without storage, the setting keeps its default.
 */
export function useStoredState<T>(key: string, parse: (value: unknown) => T) {
	const [value, setValue] = useState<T>(() => {
		try {
			const stored = localStorage.getItem(key)
			return parse(stored === null ? undefined : JSON.parse(stored))
		} catch {
			return parse(undefined)
		}
	})
	const set = useCallback(
		(next: T | ((current: T) => T)) => {
			setValue((current) => {
				const resolved = typeof next === 'function' ? (next as (current: T) => T)(current) : next
				try {
					localStorage.setItem(key, JSON.stringify(resolved))
				} catch {
					// Settings do not depend on browser storage.
				}
				return resolved
			})
		},
		[key],
	)
	return [value, set] as const
}

/** A value after it stays the same for a moment, such as a search while the viewer types. */
export function useSettled<T>(value: T, delay = 250) {
	const [settled, setSettled] = useState(value)
	useEffect(() => {
		const timer = setTimeout(() => setSettled(value), delay)
		return () => clearTimeout(timer)
	}, [value, delay])
	return settled
}

/** Whether a media query matches, such as the width that shows two columns. */
export function useMedia(query: string) {
	return useSyncExternalStore(
		(listener) => {
			const list = window.matchMedia(query)
			list.addEventListener('change', listener)
			return () => list.removeEventListener('change', listener)
		},
		() => window.matchMedia(query).matches,
		() => true,
	)
}

export const useDesktop = () => useMedia('(min-width: 768px)')
