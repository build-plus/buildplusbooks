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
// The one script of the sign-in pages: the passkey ceremony of web/src/auth/auth.ts.
const script = '<script type="module" src="/ledger/assets/auth.js"></script>'
const noScript = '<noscript><p class="error">A passkey needs JavaScript. Turn it on for this page.</p></noscript>'

/**
 * The sign-in page: a passkey, and a code by email when the Books send
 * email. `next` is the page of the Ledger to open after sign-in.
 */
export function renderLogin({ error, next, codes = false, passkeyOnly = false }: { error?: string; next?: string; codes?: boolean; passkeyOnly?: boolean } = {}) {
	return renderDocument({ title: passkeyOnly ? 'Confirm with your passkey' : 'Sign in', styles: loginCss, body: `
	<main data-auth="login"${next ? ` data-next="${escapeHtml(next)}"` : ''}>
		${mark}
		<h1>${passkeyOnly ? 'Confirm with your passkey' : 'Sign in'}</h1>
		<p>${passkeyOnly ? 'Confirm with your passkey to approve this connection.' : 'Sign in to these Books with your passkey.'}</p>
		${alert(error)}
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
			<a href="/ledger/enroll">I have a token of access</a> · <a href="/ledger/setup">I hold the owner token</a></p>
	</main>
	${script}` })
}

/**
 * The page of the owner token. Before the Books have an owner account, it
 * makes one. After that it is the way back in for an owner who lost their
 * passkeys.
 */
export function renderSetup({ error, recovery = false }: { error?: string; recovery?: boolean } = {}) {
	return renderDocument({ title: recovery ? 'Recover owner sign-in' : 'Set up the owner account', styles: loginCss, body: `
	<main>
		${mark}
		<h1>${recovery ? 'Recover owner sign-in' : 'Set up the owner account'}</h1>
		<p>${recovery
			? 'Enter the owner token of this deployment and the name of your owner account. You then register a new passkey.'
			: 'Enter the owner token of this deployment and your name. You then register a passkey, and your work in the browser is recorded with your name.'}</p>
		${alert(error)}
		<form action="/ledger/setup" method="post">
			<label for="token">Owner token</label>
			<input id="token" name="token" type="password" autocomplete="off" required autofocus>
			<label for="name">Your name</label>
			<input id="name" name="name" autocomplete="name" maxlength="200" required>
			${recovery ? '' : `<label for="email">Email <span class="optional">optional</span></label>
			<input id="email" name="email" type="email" autocomplete="email" maxlength="254">`}
			<button type="submit">Continue</button>
		</form>
		<p class="help">${recovery ? '<a href="/ledger">Back to sign-in</a>' : 'Not the owner? Open the invite link from the owner of the Books.'}<br>
			<a href="/ledger/enroll">I have a token of access</a></p>
	</main>` })
}

/** The page for a person with a token of access from before sign-in with a passkey. The token opens it once. */
export function renderEnroll({ error }: { error?: string } = {}) {
	return renderDocument({ title: 'Register a passkey', styles: loginCss, body: `
	<main>
		${mark}
		<h1>Register a passkey</h1>
		<p>Enter the token of your access once. You then register a passkey, and sign in with it from now on.</p>
		${alert(error)}
		<form action="/ledger/enroll" method="post">
			<label for="token">Token of your access</label>
			<input id="token" name="token" type="password" autocomplete="off" required autofocus>
			<button type="submit">Continue</button>
		</form>
		<p class="help"><a href="/ledger">Back to sign-in</a></p>
	</main>` })
}

/** The page of an invite link: the person confirms their name and registers a passkey, or joins with a code by email when the invite allows it. */
export function renderInvite({ code, name, role, returning, emailTo = null }: {
	code: string; name: string; role: string; returning: boolean
	/** The address of the invite with its name hidden, when the person can join with a code by email in place of a passkey. */
	emailTo?: string | null
}) {
	return renderDocument({ title: 'Register a passkey', styles: loginCss, body: `
	<main data-auth="invite" data-code="${escapeHtml(code)}">
		${mark}
		<h1>${returning ? 'Register a new passkey' : 'Join these Books'}</h1>
		<p>${returning
			? `Register a passkey for ${escapeHtml(name)} on this device.`
			: `You are invited with the role ${escapeHtml(role)}. Confirm your name and register a passkey: your fingerprint, your face, or the PIN of this device signs you in.`}</p>
		${alert()}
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
		<p class="help">With a code, you sign in by email each time. A passkey is faster and safer, and you can add one later in Settings. A change of the access to the Books needs a passkey.</p>` : ''}
	</main>
	${script}` })
}

/** The consent page where a signed-in person approves or denies an MCP client connection. */
export function renderMcpConsent({ clientName, callback, personName, role, booksName, request, csrf }: {
	clientName: string; callback: URL; personName: string; role: string; booksName: string | undefined; request: string; csrf: string
}) {
	const books = booksName ? escapeHtml(booksName) : 'these Books'
	return renderDocument({ title: 'Connect an MCP client', styles: loginCss, body: `
	<main>
		${mark}
		<h1>Connect ${escapeHtml(clientName)}?</h1>
		<p>You’re signed in as ${escapeHtml(personName)}. This client can use the MCP tools available to your ${escapeHtml(role)} role in ${books}.</p>
		<p>The client receives approval at <strong>${escapeHtml(callback.host)}</strong>.${callback.protocol === 'http:' ? ' This is a callback on your device.' : ''} Only approve a client you recognize.</p>
		<form action="${mcpConsentPath}" method="post">
			<input type="hidden" name="request" value="${escapeHtml(request)}">
			<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
			<button type="submit" name="decision" value="allow">Allow connection</button>
			<button type="submit" class="secondary" name="decision" value="deny">Deny</button>
		</form>
	</main>` })
}

/** A page with one message, such as an invite link that no longer opens. */
export function renderNotice({ title, text }: { title: string; text: string }) {
	return renderDocument({ title, styles: loginCss, body: `
	<main>
		${mark}
		<h1>${escapeHtml(title)}</h1>
		<p>${escapeHtml(text)}</p>
		<p class="help"><a href="/ledger">Go to sign-in</a></p>
	</main>` })
}
