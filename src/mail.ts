/**
 * Email from the Books: sign-in codes and invite links. It is off unless the
 * owner sets a sender address in LEDGER_MAIL_FROM and one way to send:
 * - a `send_email` binding of Cloudflare named EMAIL, or
 * - a Resend API key in RESEND_API_KEY.
 * With no sender, the sign-in page offers no codes, and the owner sends each
 * invite link themself.
 */

export type MailEnv = {
	DB: D1Database
	EMAIL?: SendEmail
	LEDGER_MAIL_FROM?: string
	RESEND_API_KEY?: string
	/** A test run sets this to keep each message in the test_mail table. */
	LEDGER_TEST_MAIL?: string
}

export type Mail = { to: string; subject: string; text: string }
export type MailSender = (mail: Mail) => Promise<void>

const localHosts = ['127.0.0.1', 'localhost', '[::1]']

/** The sender of these Books, or null when they send no email. */
export function mailSender(env: MailEnv, url: URL): MailSender | null {
	if (env.LEDGER_TEST_MAIL) {
		// A deployment never keeps mail in a table: only a Worker on a local address does.
		if (!localHosts.includes(url.hostname)) return null
		return async ({ to, subject, text }) => {
			await env.DB.prepare('INSERT INTO test_mail (sent_at, recipient, subject, body) VALUES (?1, ?2, ?3, ?4)')
				.bind(new Date().toISOString(), to, subject, text).run()
		}
	}
	const from = env.LEDGER_MAIL_FROM?.trim()
	if (!from) return null
	if (env.RESEND_API_KEY) {
		const key = env.RESEND_API_KEY
		return async ({ to, subject, text }) => {
			const response = await fetch('https://api.resend.com/emails', {
				method: 'POST',
				headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
				body: JSON.stringify({ from, to: [to], subject, text }),
			})
			if (!response.ok) throw new Error('Resend refused the message with status ' + response.status + '.')
		}
	}
	if (env.EMAIL) {
		const binding = env.EMAIL
		return async ({ to, subject, text }) => {
			await binding.send({ from, to, subject, text })
		}
	}
	return null
}

/** A trimmed, lower-case email address, or null when the text is not one. */
export function emailOf(value: unknown) {
	if (typeof value !== 'string') return null
	const email = value.trim().toLowerCase()
	return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null
}
