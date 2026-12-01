import { z } from 'zod'
import { currentActor } from './actor'
import type { MailProvider, MailView } from './browser-types'
import { LedgerError } from './core'

/**
 * Email from the Books: sign-in codes and invite links. An owner chooses the
 * provider and the sender address in Settings:
 * - Cloudflare, the default: a `send_email` binding named EMAIL. It needs a
 *   domain on Cloudflare DNS that is set up for Email Sending. On Workers
 *   Free it sends only to addresses that the owner verified at Cloudflare.
 * - Resend: an API key. It works with a domain at any DNS host and sends to
 *   anyone.
 * - Off.
 * Before an owner saves a setting, the Worker reads LEDGER_MAIL_FROM and
 * RESEND_API_KEY from its environment. With no sender, the sign-in page
 * offers no codes, and the owner sends each invite link themself.
 */

export type MailEnv = {
	DB: D1Database
	EMAIL?: SendEmail
	LEDGER_MAIL_FROM?: string
	RESEND_API_KEY?: string
	/** The owner token. A key from it encrypts the Resend API key that an owner saves. */
	LEDGER_AGENT_TOKEN?: string
	/** A test run sets this to keep each message in the test_mail table. */
	LEDGER_TEST_MAIL?: string
}

export type Mail = { to: string; subject: string; text: string }
export type MailSender = (mail: Mail) => Promise<void>

const localHosts = ['127.0.0.1', 'localhost', '[::1]']
const encoder = new TextEncoder()

/** A trimmed, lower-case email address, or null when the text is not one. */
export function emailOf(value: unknown) {
	if (typeof value !== 'string') return null
	const email = value.trim().toLowerCase()
	return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (character) => character.charCodeAt(0))

/** The AES-GCM key of the saved Resend API key, which HKDF derives from the owner token. */
async function secretKey(ownerToken: string) {
	const base = await crypto.subtle.importKey('raw', encoder.encode(ownerToken), 'HKDF', false, ['deriveKey'])
	return crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('build-plus-books'), info: encoder.encode('mail-secret-v1') },
		base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
	)
}

async function encryptSecret(ownerToken: string, secret: string) {
	const iv = crypto.getRandomValues(new Uint8Array(12))
	const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await secretKey(ownerToken), encoder.encode(secret))
	return 'v1.' + base64(iv) + '.' + base64(new Uint8Array(cipher))
}

/** The saved secret, or null when the owner token that encrypted it has changed. */
async function decryptSecret(ownerToken: string, stored: string) {
	try {
		const [version, iv, cipher] = stored.split('.')
		if (version !== 'v1' || !iv || !cipher) return null
		const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, await secretKey(ownerToken), fromBase64(cipher))
		return new TextDecoder().decode(plain)
	} catch {
		return null
	}
}

/** The message of a provider that refused an email, with its error code when it gives one. */
function sendError(error: unknown) {
	const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code + ': ' : ''
	return code + (error instanceof Error ? error.message : String(error))
}

/**
 * How the Books send email now: the sender, or null when they send none, and
 * what the Settings page shows of it. The setting of an owner comes first,
 * then the environment of the Worker, then Cloudflare with nothing set.
 */
export async function mailState(env: MailEnv, url: URL): Promise<{ sender: MailSender | null; view: MailView }> {
	const [settings, secret] = await env.DB.batch<Record<string, string | null>>([
		env.DB.prepare('SELECT provider, from_address AS fromAddress FROM mail_settings ORDER BY revision DESC LIMIT 1'),
		env.DB.prepare('SELECT resend_key AS resendKey FROM mail_secret WHERE id = 1'),
	])
	const saved = settings!.results[0] as { provider: MailProvider; fromAddress: string | null } | undefined
	const savedKey = secret!.results[0]?.resendKey
	const binding = Boolean(env.EMAIL)
	// With no setting, a Worker that has only a Resend key in its environment sends through Resend, as before.
	const provider: MailProvider = saved?.provider ?? (env.RESEND_API_KEY && !binding ? 'resend' : 'cloudflare')
	const from = saved ? saved.fromAddress : emailOf(env.LEDGER_MAIL_FROM)
	const key = savedKey && env.LEDGER_AGENT_TOKEN ? await decryptSecret(env.LEDGER_AGENT_TOKEN, savedKey) : null
	const resendKey: MailView['resendKey'] = savedKey ? (key ? 'saved' : 'unreadable') : env.RESEND_API_KEY ? 'environment' : 'none'
	const test = Boolean(env.LEDGER_TEST_MAIL) && localHosts.includes(url.hostname)
	const view = (sender: MailSender | null, problem: string | null): { sender: MailSender | null; view: MailView } => ({
		sender,
		view: { provider, from, source: saved ? 'settings' : env.LEDGER_MAIL_FROM || env.RESEND_API_KEY ? 'environment' : 'default', binding, resendKey, ready: Boolean(sender), problem },
	})
	if (provider === 'off') return view(null, null)
	if (test) {
		// A test run keeps each message in a table. A deployment never does: only a Worker on a local address.
		return view(async ({ to, subject, text }) => {
			await env.DB.prepare('INSERT INTO test_mail (sent_at, recipient, subject, body) VALUES (?1, ?2, ?3, ?4)')
				.bind(new Date().toISOString(), to, subject, text).run()
		}, null)
	}
	if (!from) return view(null, 'Enter the sender address.')
	if (provider === 'resend') {
		const apiKey = key ?? env.RESEND_API_KEY
		if (resendKey === 'unreadable' && !env.RESEND_API_KEY) return view(null, 'The owner token changed, so the saved Resend API key cannot be read. Enter the key again.')
		if (!apiKey) return view(null, 'Enter a Resend API key.')
		return view(async ({ to, subject, text }) => {
			const response = await fetch('https://api.resend.com/emails', {
				method: 'POST',
				headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
				body: JSON.stringify({ from, to: [to], subject, text }),
			})
			if (!response.ok) {
				const body = (await response.json().catch(() => null)) as { message?: string } | null
				throw new Error(`Resend refused the message with status ${response.status}${body?.message ? ': ' + body.message : ''}.`)
			}
		}, null)
	}
	const email = env.EMAIL
	if (!email) return view(null, 'This Worker has no EMAIL binding. Deploy it again with npm run deploy:book and the option --email.')
	return view(async ({ to, subject, text }) => {
		try {
			await email.send({ from, to, subject, text })
		} catch (error) {
			throw new Error('Cloudflare refused the message. ' + sendError(error))
		}
	}, null)
}

/** The sender of these Books, or null when they send no email. */
export async function mailSender(env: MailEnv, url: URL): Promise<MailSender | null> {
	return (await mailState(env, url)).sender
}

export const mailSettingsSchema = z.strictObject({
	provider: z.enum(['cloudflare', 'resend', 'off']),
	from: z.string().trim().max(254).nullable(),
	/** A new Resend API key, null to delete the saved key, or left out to keep it. */
	resendKey: z.string().trim().min(8).max(200).nullable().optional(),
})

/**
 * Saves how the Books send email, as the owner of the request. The Resend
 * API key is kept encrypted, and no response shows it again.
 */
export async function saveMailSettings(env: MailEnv, input: z.infer<typeof mailSettingsSchema>) {
	const from = input.from ? emailOf(input.from) : null
	if (input.from && !from) throw new LedgerError('Enter a valid sender address, such as books@example.com.', 400)
	if (input.resendKey && !env.LEDGER_AGENT_TOKEN) throw new LedgerError('Set the owner token on this Worker.', 503)
	const actor = currentActor()
	const now = new Date().toISOString()
	try {
		await env.DB.batch([
			env.DB.prepare(`
				INSERT INTO mail_settings (revision, provider, from_address, saved_at, saved_by)
				VALUES ((SELECT COALESCE(MAX(revision), 0) + 1 FROM mail_settings), ?1, ?2, ?3, ?4)
			`).bind(input.provider, from, now, actor.id),
			...(input.resendKey === null ? [env.DB.prepare('DELETE FROM mail_secret WHERE id = 1')] : []),
			...(input.resendKey
				? [env.DB.prepare('INSERT OR REPLACE INTO mail_secret (id, resend_key, saved_at, saved_by) VALUES (1, ?1, ?2, ?3)')
					.bind(await encryptSecret(env.LEDGER_AGENT_TOKEN!, input.resendKey), now, actor.id)]
				: []),
		])
	} catch (error) {
		if (error instanceof Error && /mail_(?:settings|secret)_actor_invalid/.test(error.message)) {
			throw new LedgerError('Only an owner with access changes how the Books send email.', 403)
		}
		throw error
	}
}
