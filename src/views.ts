import designTokens from '../web/src/design-tokens.css'
import { mcpConsentPath } from './http'

/**
 * The pages that the Worker renders itself: sign-in and Scenarios. The
 * sign-in pages load the passkey script, and Scenarios loads its prompts.
 * After sign-in, the browser app at /ledger shows the Books.
 */

const documentCss = `
:root { color-scheme: light; font: var(--books-text-document-base)/var(--books-leading-normal) var(--books-font-sans); color: var(--books-color-foreground); background: var(--books-color-document-background); }
* { box-sizing: border-box; }
`

const loginCss = `
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: calc(var(--books-space) * 6); }
main { width: 100%; max-width: 22rem; }
.mark { font-weight: var(--books-weight-bold); letter-spacing: var(--books-tracking-brand); font-size: var(--books-text-detail); margin: 0 0 calc(var(--books-space) * 10); }
h1 { font-size: var(--books-text-login-title); line-height: var(--books-leading-document-title); margin: 0 0 calc(var(--books-space) * 1.4); font-weight: var(--books-weight-semibold); }
p { margin: 0 0 calc(var(--books-space) * 6); color: var(--books-color-document-muted-foreground); }
form { display: grid; gap: calc(var(--books-space) * 2); }
label { font-weight: var(--books-weight-medium); font-size: var(--books-text-detail); }
input, button { font: inherit; border-radius: var(--books-radius-login-field); }
input { border: var(--books-border-width) var(--books-border-style) var(--books-color-login-input); background: var(--books-color-card); padding: var(--books-padding-login-field); color: inherit; }
input:focus { outline: var(--books-focus-width) var(--books-border-style) var(--books-color-ring); outline-offset: var(--books-focus-offset); border-color: var(--books-color-ring); }
button { margin-top: calc(var(--books-space) * 2); border: var(--books-border-width) var(--books-border-style) var(--books-color-foreground); background: var(--books-color-foreground); color: var(--books-color-card); padding: var(--books-padding-login-button); font-weight: var(--books-weight-medium); cursor: pointer; }
button:hover { background: var(--books-color-inverse-hover); }
button:focus-visible { outline: var(--books-focus-width) var(--books-border-style) var(--books-color-ring); outline-offset: var(--books-focus-offset-spacious); }
.secondary { border-color: #d4d4d4; background: #fff; color: #0a0a0a; }
.secondary:hover { background: #f5f5f5; }
button:disabled { opacity: .6; cursor: default; }
main > button { width: 100%; margin-top: 0; }
.or { text-align: center; margin: 1rem 0; font-size: 13px; }
.optional { color: #737373; font-weight: 400; }
.help { margin: 1.5rem 0 0; font-size: 13px; }
.help a { color: inherit; }
[hidden] { display: none !important; }
.error { color: var(--books-color-error-foreground); border: var(--books-border-width) var(--books-border-style) var(--books-color-error-border); background: var(--books-color-error-background); border-radius: var(--books-radius-login-field); padding: var(--books-padding-login-field); margin: 0 0 calc(var(--books-space) * 4); }
`

export function escapeHtml(value: string) {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

/** A whole page with its styles in the document, as the Content Security Policy of the Worker asks. */
export function renderDocument({ title, styles, body }: { title: string; styles: string; body: string }) {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>${escapeHtml(title)}</title>
	<style>${designTokens}${documentCss}${styles}</style>
</head>
<body>${body}
</body>
</html>`
}

const mark = '<p class="mark">BUILD+BOOKS</p>'
const alert = (error?: string) => `<p class="error" id="error" role="alert"${error ? '' : ' hidden'}>${error ? escapeHtml(error) : ''}</p>`
const script = '<script type="module" src="/ledger/assets/auth.js"></script>'
const noScript = '<noscript><p class="error">A passkey needs JavaScript. Turn it on for this page.</p></noscript>'

/**
 * Shared single-column card layout used by sign-in, setup, enroll, invite, consent, and notice pages.
 * `title` and `heading` are plain text (escaped here); `leadHtml` and `body` are trusted HTML
 * whose callers must escape any dynamic values with `escapeHtml`.
 */
function renderCard({ title, heading = title, leadHtml, body, attrs = '', error, withScript = false }: {
	title: string; heading?: string; leadHtml: string; body: string; attrs?: string; error?: string; withScript?: boolean
}) {
	return renderDocument({
		title,
		styles: loginCss,
		body: `\n\t<main${attrs}>\n\t\t${mark}\n\t\t<h1>${escapeHtml(heading)}</h1>\n\t\t<p>${leadHtml}</p>\n\t\t${error !== undefined ? alert(error) : ''}${body}\n\t</main>${withScript ? '\n\t' + script : ''}`,
	})
}

export function renderLogin({ error, next, codes = false, passkeyOnly = false }: { error?: string; next?: string; codes?: boolean; passkeyOnly?: boolean } = {}) {
	return renderCard({
		title: passkeyOnly ? 'Confirm with your passkey' : 'Sign in',
		leadHtml: passkeyOnly ? 'Confirm with your passkey to approve this connection.' : 'Sign in to these Books with your passkey.',
		attrs: ` data-auth="login"${next ? ` data-next="${escapeHtml(next)}"` : ''}`,
		error: error ?? '',
		withScript: true,
		body: `
		${noScript}
		<button id="passkey" type="button">${passkeyOnly ? 'Continue with a passkey' : 'Sign in with a passkey'}</button>
		${codes && !passkeyOnly ? `<p class="or">or</p>
		<form id="code-form">
			<label for="email">Email</label>
			<input id="email" name="email" type="email" autocomplete="username webauthn" required>
			<button type="submit" class="secondary">Email me a code</button>
		</form>
		<form id="verify-form" hidden>
			<label for="code">Code from the email</label>
			<input id="code" name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="12" required>
			<button type="submit">Sign in</button>
		</form>` : ''}
		<p class="help">New here? Open the invite link from the owner of the Books.<br>
			<a href="/ledger/enroll">I have a token of access</a> · <a href="/ledger/setup">I hold the owner token</a></p>`,
	})
}

export function renderSetup({ error, recovery = false }: { error?: string; recovery?: boolean } = {}) {
	return renderCard({
		title: recovery ? 'Recover owner sign-in' : 'Set up the owner account',
		leadHtml: recovery
			? 'Enter the owner token of this deployment and the name of your owner account. You then register a new passkey.'
			: 'Enter the owner token of this deployment and your name. You then register a passkey, and your work in the browser is recorded with your name.',
		error: error ?? '',
		body: `
		<form action="/ledger/setup" method="post">
			<label for="token">Owner token</label>
			<input id="token" name="token" type="password" autocomplete="off" required autofocus>
			<label for="name">Your name</label>
			<input id="name" name="name" autocomplete="name" maxlength="200" required>
			${recovery ? '' : '<label for="email">Email <span class="optional">optional</span></label><input id="email" name="email" type="email" autocomplete="email" maxlength="254">'}
			<button type="submit">Continue</button>
		</form>
		<p class="help">${recovery ? '<a href="/ledger">Back to sign-in</a>' : 'Not the owner? Open the invite link from the owner of the Books.'}<br>
			<a href="/ledger/enroll">I have a token of access</a></p>`,
	})
}

export function renderEnroll({ error }: { error?: string } = {}) {
	return renderCard({
		title: 'Register a passkey',
		leadHtml: 'Enter the token of your access once. You then register a passkey, and sign in with it from now on.',
		error: error ?? '',
		body: `
		<form action="/ledger/enroll" method="post">
			<label for="token">Token of your access</label>
			<input id="token" name="token" type="password" autocomplete="off" required autofocus>
			<button type="submit">Continue</button>
		</form>
		<p class="help"><a href="/ledger">Back to sign-in</a></p>`,
	})
}

export function renderInvite({ code, name, role, returning, emailTo = null }: {
	code: string; name: string; role: string; returning: boolean; emailTo?: string | null
}) {
	return renderCard({
		title: 'Register a passkey',
		heading: returning ? 'Register a new passkey' : 'Join these Books',
		leadHtml: returning
			? `Register a passkey for ${escapeHtml(name)} on this device.`
			: `You are invited with the role ${escapeHtml(role)}. Confirm your name and register a passkey: your fingerprint, your face, or the PIN of this device signs you in.`,
		attrs: ` data-auth="invite" data-code="${escapeHtml(code)}"`,
		error: '',
		withScript: true,
		body: `
		${noScript}
		<form id="invite-form">
			<label for="name">Your name</label>
			<input id="name" name="name" autocomplete="name" maxlength="200" value="${escapeHtml(name)}" required${returning ? ' readonly' : ''}>
			<button type="submit">Create a passkey</button>
		</form>
		${emailTo ? `<p class="or">or</p>
		<button id="email-join" type="button" class="secondary">Email a code to ${escapeHtml(emailTo)}</button>
		<form id="join-code-form" hidden>
			<label for="join-code">Code from the email</label>
			<input id="join-code" name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="12" required>
			<button type="submit">Join with the code</button>
		</form>
		<p class="help">With a code, you sign in by email each time. A passkey is faster and safer, and you can add one later in Settings. A change of the access to the Books needs a passkey.</p>` : ''}`,
	})
}

export function renderMcpConsent({ clientName, callback, personName, role, booksName, request, csrf }: {
	clientName: string; callback: URL; personName: string; role: string; booksName: string | undefined; request: string; csrf: string
}) {
	return renderCard({
		title: 'Connect an MCP client',
		heading: `Connect ${clientName}?`,
		leadHtml: `You’re signed in as ${escapeHtml(personName)}. This client can use the MCP tools available to your ${escapeHtml(role)} role in ${booksName ? escapeHtml(booksName) : 'these Books'}.`,
		body: `
		<p>The client receives approval at <strong>${escapeHtml(callback.host)}</strong>.${callback.protocol === 'http:' ? ' This is a callback on your device.' : ''} Only approve a client you recognize.</p>
		<form action="${mcpConsentPath}" method="post">
			<input type="hidden" name="request" value="${escapeHtml(request)}">
			<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
			<button type="submit" name="decision" value="allow">Allow connection</button>
			<button type="submit" class="secondary" name="decision" value="deny">Deny</button>
		</form>`,
	})
}

export function renderNotice({ title, text }: { title: string; text: string }) {
	return renderCard({ title, leadHtml: escapeHtml(text), body: '\n\t\t<p class="help"><a href="/ledger">Go to sign-in</a></p>' })
}
