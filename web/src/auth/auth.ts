import { browserSupportsWebAuthn, browserSupportsWebAuthnAutofill, startAuthentication, startRegistration, WebAuthnAbortService } from '@simplewebauthn/browser'

/**
 * The script of the sign-in pages that the Worker renders (src/views.ts): the
 * passkey ceremony of a sign-in and of an invite, and the sign-in with a code
 * by email. The Worker serves it at /ledger/assets/auth.js.
 */

const main = document.querySelector<HTMLElement>('main[data-auth]')
const errorBox = document.getElementById('error')

function show(message: string | null) {
	if (!errorBox) return
	errorBox.textContent = message ?? ''
	errorBox.hidden = !message
}

/** Sends JSON to a sign-in route of the Worker. An error of the route is the message to show. */
async function post<Result>(path: string, body: Record<string, unknown> = {}): Promise<Result> {
	const response = await fetch(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		credentials: 'same-origin',
		body: JSON.stringify(body),
	})
	const result = (await response.json().catch(() => null)) as (Result & { error?: string }) | null
	if (!response.ok || !result) throw new Error(result?.error ?? 'The Books could not complete the sign-in. Try again.')
	return result
}

/** The message of a failed ceremony. A person who closes the prompt of the browser sees no error. */
function messageOf(error: unknown) {
	if (error instanceof Error && ['NotAllowedError', 'AbortError'].includes(error.name)) return null
	return error instanceof Error ? error.message : 'The Books could not complete the sign-in. Try again.'
}

async function busy(button: HTMLButtonElement | null, work: () => Promise<void>) {
	if (button) button.disabled = true
	show(null)
	try {
		await work()
	} catch (error) {
		show(messageOf(error))
	} finally {
		if (button) button.disabled = false
	}
}

type Options = Parameters<typeof startAuthentication>[0]['optionsJSON']
type Creation = Parameters<typeof startRegistration>[0]['optionsJSON']

function login(page: HTMLElement) {
	const next = page.dataset.next ?? null
	const passkey = document.querySelector<HTMLButtonElement>('#passkey')
	const signIn = async (useBrowserAutofill: boolean) => {
		const optionsJSON = await post<Options>('/ledger/auth/passkey/options')
		const response = await startAuthentication({ optionsJSON, useBrowserAutofill })
		const result = await post<{ next: string }>('/ledger/auth/passkey/verify', { response, next })
		window.location.assign(result.next)
	}
	if (!browserSupportsWebAuthn()) {
		if (passkey) passkey.disabled = true
		show('This browser has no passkeys. Use a current browser, or sign in with a code by email if the Books offer it.')
	}
	passkey?.addEventListener('click', () => {
		void busy(passkey, () => signIn(false))
	})
	// The browser offers the passkeys of these Books in the email field.
	if (document.querySelector('input[autocomplete~="webauthn"]')) {
		void browserSupportsWebAuthnAutofill().then((supported) => {
			if (supported) signIn(true).catch((error) => show(messageOf(error)))
		})
	}

	const codeForm = document.querySelector<HTMLFormElement>('#code-form')
	const verifyForm = document.querySelector<HTMLFormElement>('#verify-form')
	let email = ''
	codeForm?.addEventListener('submit', (event) => {
		event.preventDefault()
		email = new FormData(codeForm).get('email')?.toString() ?? ''
		void busy(codeForm.querySelector('button'), async () => {
			await post('/ledger/auth/code', { email })
			// The passkey prompt of the email field ends, so the code field takes the input.
			WebAuthnAbortService.cancelCeremony()
			codeForm.hidden = true
			if (verifyForm) {
				verifyForm.hidden = false
				verifyForm.querySelector('input')?.focus()
			}
			show('If this address belongs to a person of these Books, a code is on its way. It works for 10 minutes.')
		})
	})
	verifyForm?.addEventListener('submit', (event) => {
		event.preventDefault()
		const code = new FormData(verifyForm).get('code')?.toString() ?? ''
		void busy(verifyForm.querySelector('button'), async () => {
			const result = await post<{ next: string }>('/ledger/auth/code/verify', { email, code, next })
			window.location.assign(result.next)
		})
	})
}

function invite(page: HTMLElement) {
	const form = document.querySelector<HTMLFormElement>('#invite-form')
	const code = page.dataset.code ?? ''
	if (!browserSupportsWebAuthn()) show('This browser has no passkeys. Open the invite link in a current browser.')
	form?.addEventListener('submit', (event) => {
		event.preventDefault()
		const name = new FormData(form).get('name')?.toString() ?? ''
		void busy(form.querySelector('button'), async () => {
			const optionsJSON = await post<Creation>('/ledger/auth/invite/options', { code, name })
			const response = await startRegistration({ optionsJSON })
			const result = await post<{ next: string }>('/ledger/auth/invite/verify', { code, name, response })
			window.location.assign(result.next)
		})
	})
	// The invite has an email address and the Books send email: a code to it joins with no passkey.
	const emailJoin = document.querySelector<HTMLButtonElement>('#email-join')
	const codeForm = document.querySelector<HTMLFormElement>('#join-code-form')
	const nameOf = () => (form ? new FormData(form).get('name')?.toString() ?? '' : '')
	emailJoin?.addEventListener('click', () => {
		if (form && !form.reportValidity()) return
		void busy(emailJoin, async () => {
			const sent = await post<{ to: string }>('/ledger/auth/invite/code', { code, name: nameOf() })
			if (codeForm) {
				codeForm.hidden = false
				codeForm.querySelector('input')?.focus()
			}
			emailJoin.textContent = 'Send the code again'
			show(`A code is on its way to ${sent.to}. It works for 10 minutes.`)
		})
	})
	codeForm?.addEventListener('submit', (event) => {
		event.preventDefault()
		const emailCode = new FormData(codeForm).get('code')?.toString() ?? ''
		void busy(codeForm.querySelector('button'), async () => {
			const result = await post<{ next: string }>('/ledger/auth/invite/code/verify', { code, name: nameOf(), emailCode })
			window.location.assign(result.next)
		})
	})
}

if (main?.dataset.auth === 'login') login(main)
if (main?.dataset.auth === 'invite') invite(main)
