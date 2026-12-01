/**
 * The pages that the Worker renders itself: the sign-in form of the read-only
 * Ledger, and the scenarios page of src/scenario-page.ts. They work with no
 * script. After sign-in, the browser app at /ledger shows the Books.
 */

const css = `
:root { color-scheme: light; font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: #0a0a0a; background: #fafafa; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; }
main { width: 100%; max-width: 22rem; }
.mark { font-weight: 700; letter-spacing: .04em; font-size: 13px; margin: 0 0 2.5rem; }
h1 { font-size: 20px; line-height: 1.3; margin: 0 0 .35rem; font-weight: 600; }
p { margin: 0 0 1.5rem; color: #525252; }
form { display: grid; gap: .5rem; }
label { font-weight: 500; font-size: 13px; }
input, button { font: inherit; border-radius: 6px; }
input { border: 1px solid #d4d4d4; background: #fff; padding: .55rem .7rem; color: inherit; }
input:focus { outline: 2px solid #0a0a0a; outline-offset: 1px; border-color: #0a0a0a; }
button { margin-top: .5rem; border: 1px solid #0a0a0a; background: #0a0a0a; color: #fff; padding: .55rem .8rem; font-weight: 500; cursor: pointer; }
button:hover { background: #262626; }
button:focus-visible { outline: 2px solid #0a0a0a; outline-offset: 2px; }
.error { color: #b91c1c; border: 1px solid #fecaca; background: #fef2f2; border-radius: 6px; padding: .55rem .7rem; margin: 0 0 1rem; }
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
	<style>${styles}</style>
</head>
<body>${body}
</body>
</html>`
}

/** The sign-in page. `next` is the page of the Ledger to open after sign-in. */
export function renderLogin({ error, next }: { error?: string; next?: string } = {}) {
	return renderDocument({ title: 'Open Ledger', styles: css, body: `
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
