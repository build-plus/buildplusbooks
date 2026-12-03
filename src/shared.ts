import { z } from 'zod'

/** Shared primitives used across Worker modules: errors, crypto, dates, cursors, and Zod schemas. */

export class LedgerError extends Error {
	constructor(message: string, public readonly status = 400) {
		super(message)
		this.name = 'LedgerError'
	}
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// --- Encoding & crypto -------------------------------------------------------

export function hex(bytes: ArrayBuffer | Uint8Array): string {
	return Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}

function toBase64(bytes: Uint8Array): string {
	let binary = ''
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
	}
	return btoa(binary)
}

export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
	Uint8Array.from(atob(text), (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>

export async function sha256(value: string | Uint8Array<ArrayBuffer>): Promise<string> {
	const data = typeof value === 'string' ? encoder.encode(value) : value
	return hex(await crypto.subtle.digest('SHA-256', data))
}

export async function hmac(secret: string, message: string): Promise<string> {
	const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
	return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)))
}

/** Compares two strings in time that depends only on their length. */
export function constantTimeEqual(left: string, right: string): boolean {
	if (left.length !== right.length) return false
	let diff = 0
	for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i)
	return diff === 0
}

/** A random secret as hex (default 32 bytes = 64 hex chars). */
export const randomSecret = (bytes = 32): string => hex(crypto.getRandomValues(new Uint8Array(bytes)))

/** Derives a 256-bit AES-GCM key from a deployment secret via HKDF-SHA256. */
export async function deriveHkdfAesKey(
	secret: string,
	info: string,
	usage: 'encrypt' | 'decrypt' | ('encrypt' | 'decrypt')[],
): Promise<CryptoKey> {
	const base = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey'])
	return crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('build-plus-books'), info: encoder.encode(info) },
		base,
		{ name: 'AES-GCM', length: 256 },
		false,
		Array.isArray(usage) ? usage : [usage],
	)
}

export async function encryptAesGcm(key: CryptoKey, plaintext: string, version: string, aad?: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12))
	const params = aad ? { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) } : { name: 'AES-GCM', iv }
	const cipher = await crypto.subtle.encrypt(params, key, encoder.encode(plaintext))
	return `${version}.${toBase64(iv)}.${toBase64(new Uint8Array(cipher))}`
}

export async function decryptAesGcm(key: CryptoKey, ivB64: string, dataB64: string, aad?: string): Promise<string | null> {
	try {
		const iv = fromBase64(ivB64)
		const params = aad ? { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) } : { name: 'AES-GCM', iv }
		const plain = await crypto.subtle.decrypt(params, key, fromBase64(dataB64))
		return decoder.decode(plain)
	} catch {
		return null
	}
}

// --- ISO dates (UTC YYYY-MM-DD) ----------------------------------------------

export function addDays(iso: string, days: number): string {
	const d = new Date(`${iso}T00:00:00.000Z`)
	d.setUTCDate(d.getUTCDate() + days)
	return d.toISOString().slice(0, 10)
}

export const nextDay = (iso: string): string => addDays(iso, 1)
export const dayBefore = (iso: string): string => addDays(iso, -1)

export const daysBetween = (from: string, to: string): number =>
	Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000)

export function isLastDayOfMonth(iso: string): boolean {
	return nextDay(iso).slice(5, 7) !== iso.slice(5, 7)
}

export function subtractMonths(iso: string, months: number): string {
	const [y, m, d] = iso.split('-').map(Number) as [number, number, number]
	const target = new Date(Date.UTC(y, m - 1 - months, 1))
	const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
	target.setUTCDate(Math.min(d, lastDay))
	return target.toISOString().slice(0, 10)
}

// --- Canonical JSON & opaque cursors -----------------------------------------

/** Returns a value with object keys sorted recursively so equal values serialize identically. */
export function orderedJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(orderedJson)
	if (value === null || value === undefined || typeof value !== 'object') return value ?? null
	return Object.fromEntries(Object.keys(value).sort().map((key) => [key, orderedJson(Reflect.get(value, key))]))
}

export const sameJson = (left: unknown, right: unknown): boolean =>
	JSON.stringify(orderedJson(left)) === JSON.stringify(orderedJson(right))

export const encodeJsonCursor = (payload: unknown): string => toBase64(encoder.encode(JSON.stringify(payload)))

export function decodeJsonCursor<T>(cursor: string, schema: z.ZodType<T>): T | null {
	try {
		return schema.parse(JSON.parse(decoder.decode(fromBase64(cursor))))
	} catch {
		return null
	}
}

// --- Shared Zod schemas ------------------------------------------------------

export const MAX_LEDGER_AMOUNT = 9_000_000_000_000_000n

export const isoDate = z.iso.date()
export const identifier = z.string().trim().min(1).max(160)
export const docId = z.string().trim().min(1).max(128)
export const shortText = z.string().trim().min(1).max(200)
export const label = z.string().trim().min(1).max(240)
export const longText = z.string().trim().min(1).max(2000)
export const positiveInt = z.number().int().positive()
export const listCursor = z.string().min(1).max(4096).optional()

export const positiveAmount = z.string().regex(/^[1-9]\d{0,15}$/, 'Use a positive integer amount in minor units')
export const nonNegativeAmount = z.string().regex(/^(0|[1-9]\d{0,15})$/, 'Use a non-negative integer amount in minor units.')
export const minorAmount = z.string().regex(
	/^(0|[1-9]\d{0,14}|[1-8]\d{15}|9000000000000000)$/,
	'Use a nonnegative integer amount no greater than 9000000000000000',
)

export function boundedBalance(message = 'Enter the balance in minor units as an integer string.') {
	return z.string()
		.regex(/^(0|-?[1-9][0-9]{0,15})$/, message)
		.refine((v) => {
			if (!/^-?[0-9]+$/.test(v)) return false
			const n = BigInt(v)
			return n >= -MAX_LEDGER_AMOUNT && n <= MAX_LEDGER_AMOUNT
		}, 'The balance is outside the supported range.')
}

// --- Database error mapping --------------------------------------------------

function errorDetail(error: unknown): string {
	return error instanceof Error
		? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`
		: ''
}

export type DbErrorRule = readonly [pattern: string | RegExp, message: string, status?: number]

/** Returns the matching LedgerError for a SQLite trigger / constraint error, or null when unmatched. */
export function findDbError(error: unknown, rules: readonly DbErrorRule[]): LedgerError | null {
	const detail = errorDetail(error)
	for (const [pattern, message, status = 409] of rules) {
		const hit = typeof pattern === 'string' ? detail.includes(pattern) : pattern.test(detail)
		if (hit) return new LedgerError(message, status)
	}
	return null
}

/** Translates known SQLite trigger / constraint messages into LedgerError; rethrows unknown errors. */
export function matchDbError(error: unknown, rules: readonly DbErrorRule[]): never {
	const mapped = findDbError(error, rules)
	if (mapped) throw mapped
	throw error
}
