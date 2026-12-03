import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useSearchParams } from 'react-router'

export function readStorage(key: string): unknown {
	try {
		const raw = localStorage.getItem(key)
		return raw === null ? undefined : JSON.parse(raw)
	} catch {
		return undefined
	}
}

export function writeStorage(key: string, value: unknown) {
	try {
		localStorage.setItem(key, JSON.stringify(value))
	} catch {
		// Settings and caches do not depend on browser storage.
	}
}

/**
 * A setting of the viewer in browser storage, such as the pinned views or the
 * hidden columns. Without storage, the setting keeps its default.
 */
export function useStoredState<T>(key: string, parse: (value: unknown) => T) {
	const [value, setValue] = useState<T>(() => parse(readStorage(key)))
	const set = useCallback(
		(next: T | ((current: T) => T)) => {
			setValue((current) => {
				const resolved = typeof next === 'function' ? (next as (current: T) => T)(current) : next
				writeStorage(key, resolved)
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
 * Syncs a search input with the `q` query parameter after a short typing pause,
 * and updates the input when navigation sets `q` externally (e.g. "See all").
 */
export function useUrlSearch(param = 'q') {
	const [params, setParams] = useSearchParams()
	const q = params.get(param) ?? ''
	const [text, setText] = useState(q)
	const settled = useSettled(text.trim())
	const written = useRef(q)

	useEffect(() => {
		if (q === written.current) return
		written.current = q
		setText(q)
	}, [q])

	useEffect(() => {
		if (settled === written.current) return
		written.current = settled
		setParams((current) => {
			const updated = new URLSearchParams(current)
			if (settled) updated.set(param, settled)
			else updated.delete(param)
			return updated
		}, { replace: true })
	}, [settled, param, setParams])

	return { text, setText, q, params, setParams }
}

/** Runs `onEscape` when Escape is pressed outside inputs, dialogs, and menus. */
export function useEscape(active: boolean, onEscape: () => void) {
	const handler = useRef(onEscape)
	useEffect(() => {
		handler.current = onEscape
	})
	useEffect(() => {
		if (!active) return
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && !event.defaultPrevented && event.target instanceof Element && !event.target.closest('input, [role="dialog"], [role="menu"]')) {
				handler.current()
			}
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [active])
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
