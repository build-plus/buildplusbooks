import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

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

/**
 * The text of a search box whose search is in the URL, as `q`. The text goes
 * to the URL with `write` after a pause in the typing, and a new search in
 * the URL, such as "See all" from the search of the Books, fills the box.
 */
export function useUrlSearch(q: string, write: (q: string) => void) {
	const [text, setText] = useState(q)
	const settled = useSettled(text.trim())
	const written = useRef(q)
	const writer = useRef(write)
	useEffect(() => {
		writer.current = write
	})
	useEffect(() => {
		if (q === written.current) return
		written.current = q
		setText(q)
	}, [q])
	useEffect(() => {
		if (settled === written.current) return
		written.current = settled
		writer.current(settled)
	}, [settled])
	return [text, setText] as const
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
