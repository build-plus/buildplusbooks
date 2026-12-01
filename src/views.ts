import designTokens from '../web/src/design-tokens.css'

/**
 * The pages that the Worker renders itself: the sign-in form of the read-only
 * Ledger, and the scenarios page of src/scenario-page.ts. Their content works
 * without scripts. After sign-in, the browser app at /ledger shows the Books.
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
.error { color: var(--books-color-error-foreground); border: var(--books-border-width) var(--books-border-style) var(--books-color-error-border); background: var(--books-color-error-background); border-radius: var(--books-radius-login-field); padding: var(--books-padding-login-field); margin: 0 0 calc(var(--books-space) * 4); }
`

export function escapeHtml(value: string) {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

/** A whole page with its styles in the document, as the Content Security Policy of the Worker asks. */
export function renderDocument({ title, styles, body, module }: { title: string; styles: string; body: string; module?: string }) {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>${escapeHtml(title)}</title>
	<style>${designTokens}${documentCss}${styles}</style>
${module ? `	<script type="module" src="${escapeHtml(module)}"></script>` : ''}
</head>
<body>${body}
</body>
</html>`
}

/** The sign-in page. `next` is the page of the Ledger to open after sign-in. */
export function renderLogin({ error, next }: { error?: string; next?: string } = {}) {
	return renderDocument({ title: 'Open Ledger', styles: loginCss, body: `
	<main>
		<p class="mark">BUILD+BOOKS</p>
		<h1>Open Ledger</h1>
		<p>Enter the view token for these Books, or the token of your access.</p>
		${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
		<form action="/ledger/login" method="post">
			<label for="token">View token</label>
			<input id="token" name="token" type="password" autocomplete="current-password" required autofocus>
			${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ''}
			<button type="submit">Open Ledger</button>
		</form>
	</main>` })
}
