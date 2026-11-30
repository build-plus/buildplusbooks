type Source = { type: string; id: string }

type EntrySummary = {
	id: string
	postingDate: string
	memo: string | null
	debit: string
	credit: string
}

type EntryDetail = Pick<EntrySummary, 'id' | 'postingDate' | 'memo'> & {
	sequence?: number
	postedBy?: { name: string } | null
	eventDate?: string | null
	source?: Source | null
	contactId?: string | null
	reversesEntryId?: string | null
	reversedByEntryId?: string | null
	statementRows?: readonly {
		bankDate: string
		accountName: string
		description: string
		rowNumber: number
		fileFingerprint: string
		journalLineId: string
		linkedBy: string
	}[]
	codingChanges?: readonly {
		lineId: string
		dimensionId: string
		previousValue: string | null
		value: string | null
		changedAt: string
		changedBy: string
	}[]
	lines: readonly {
		id: string
		accountId: string
		accountName: string
		amount: string
		coding?: Readonly<Record<string, string>> | null
		source?: Source | null
	}[]
}

type LedgerQuery = {
	accountId?: string
	from?: string
	to?: string
	cursor?: string
	entryId?: string
}

type LedgerView = LedgerQuery & {
	config: {
		books: { name: string; currency: string; currencyScale: number } | null
		closedThrough?: string | null
		accounts: readonly { id: string; name: string }[]
	}
	page: { entries: readonly EntrySummary[]; nextCursor?: string | null }
	selectedEntry?: EntryDetail | null
	error?: string
}

const css = `
:root { color-scheme: light; font: 15px/1.5 system-ui, sans-serif; color: #000; background: #fff; }
* { box-sizing: border-box; }
body { margin: 0; }
a { color: inherit; text-underline-offset: .18em; }
button, input { font: inherit; color: inherit; }
button, .button, input { border: 1px solid #000; border-radius: 0; background: #fff; }
button, .button { display: inline-block; padding: .5rem .8rem; cursor: pointer; text-decoration: none; }
button:hover, .button:hover { text-decoration: underline; }
:focus-visible { outline: 2px solid #000; outline-offset: 3px; }
input { padding: .45rem .6rem; min-width: 0; }
h1 { font-size: clamp(1.65rem, 4vw, 2.4rem); line-height: 1.15; margin: 0 0 1rem; }
h2 { font-size: 1rem; margin: 0 0 .6rem; }
p { margin: .7rem 0; }
.shell { max-width: 74rem; margin: 0 auto; padding: 0 1.15rem; }
.site-header { border-bottom: 1px solid #000; }
.site-header .shell { display: flex; gap: 1rem; align-items: center; justify-content: space-between; padding-block: .65rem; }
.site-header form { margin: 0; }
main.shell { padding-block: 2rem; }
.tabs, .filters, .pagination { display: flex; align-items: center; flex-wrap: wrap; gap: .6rem; }
.login { max-width: 25rem; }
.login form { display: grid; gap: .5rem; }
.login button { justify-self: start; }
.tabs { margin: 1.25rem 0; }
.tabs a[aria-current=page], .primary { background: #000; color: #fff; }
.filters { align-items: end; margin: 0 0 1rem; }
.filters label { display: grid; gap: .15rem; }
.filters > a { margin: .5rem 0; }
.table-scroll { overflow-x: auto; border: 1px solid #000; }
table { width: 100%; border-collapse: collapse; text-align: left; }
th, td { padding: .45rem .65rem; border-bottom: 1px solid #000; vertical-align: top; }
tbody tr:last-child > td { border-bottom: 0; }
thead th, .date, .money { white-space: nowrap; }
.money { text-align: right; font-variant-numeric: tabular-nums; }
.memo, .line-table td:first-child { min-width: 9rem; overflow-wrap: anywhere; }
.marker { display: inline-block; min-width: 1.25rem; }
.closed { font-size: .88rem; white-space: nowrap; }
.period { margin: -.4rem 0 1rem; }
.details-cell { padding: .8rem; }
.details { padding: .65rem; border: 1px solid #000; margin-bottom: .8rem; }
.details-cell .details { border: 0; margin: 0; padding: .15rem 0; }
.details p { overflow-wrap: anywhere; }
.line-table { min-width: 25rem; }
.line-note { font-size: .88rem; margin: .15rem 0 0; }
.empty, .error { border: 1px solid #000; padding: .7rem .85rem; }
.pagination { margin-top: .85rem; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.skip:not(:focus) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
.skip:focus { display: inline-block; margin: .5rem; }
@media (max-width: 35rem) {
  .shell { padding-inline: .75rem; }
  main.shell { padding-block: 1.25rem; }
  th, td { padding: .4rem .5rem; }
  .filters label { flex: 1 1 8rem; }
}
`

function escapeHtml(value: string) {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

function document(title: string, content: string, header = '') {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>${escapeHtml(title)}</title>
	<style>${css}</style>
</head>
<body>
	<a class="skip" href="#main">Skip to content</a>
	<header class="site-header">
		<div class="shell"><a href="/">Build Plus Books</a>${header}</div>
	</header>
	<main class="shell" id="main" tabindex="-1">${content}</main>
</body>
</html>`
}

export function renderLogin({ error }: { error?: string } = {}) {
	return document('Open Ledger', `<section class="login">
		<h1>Open Ledger</h1>
		<p>Enter the view token for these Books.</p>
		${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
		<form action="/ledger/login" method="post">
			<label for="token">View token</label>
			<input id="token" name="token" type="password" autocomplete="current-password" required>
			<button class="primary" type="submit">Open Ledger</button>
		</form>
	</section>`)
}

function ledgerUrl(query: LedgerQuery, anchor?: string) {
	const params = new URLSearchParams()
	for (const [key, value] of Object.entries(query)) {
		if (value) params.set(key, value)
	}
	const search = params.toString()
	return escapeHtml(`/ledger${search ? `?${search}` : ''}${anchor ? `#${encodeURIComponent(anchor)}` : ''}`)
}

function moneyFormatter(currency: string, currencyScale: number) {
	const formatter = new Intl.NumberFormat('en', {
		style: 'currency', currency, minimumFractionDigits: currencyScale, maximumFractionDigits: currencyScale,
	})
	const divisor = 10n ** BigInt(currencyScale)
	return (amount: string | bigint) => {
		const value = BigInt(amount)
		if (value === 0n) return ''
		const magnitude = value < 0n ? -value : value
		const fraction = (magnitude % divisor).toString().padStart(currencyScale, '0')
		const formatted = formatter.formatToParts(magnitude / divisor)
			.map((part) => part.type === 'fraction' ? fraction : part.value).join('')
		return escapeHtml(value < 0n ? `-${formatted}` : formatted)
	}
}

function entryDetail(entry: EntryDetail, query: LedgerQuery, money: ReturnType<typeof moneyFormatter>) {
	const rows = entry.lines.map((line) => {
		const amount = BigInt(line.amount)
		const coding = Object.entries(line.coding ?? {}).map(([key, value]) => `${escapeHtml(key)} ${escapeHtml(value)}`).join(', ')
		const recoded = (entry.codingChanges ?? []).filter((change) => change.lineId === line.id).map((change) =>
			`<p class="line-note">${escapeHtml(change.dimensionId)} changed from ${escapeHtml(change.previousValue ?? 'none')}
				to ${escapeHtml(change.value ?? 'none')} by ${escapeHtml(change.changedBy)} on ${escapeHtml(change.changedAt.slice(0, 10))}.</p>`).join('')
		const statement = entry.statementRows?.find((row) => row.journalLineId === line.id)
		const source = line.source ? `${escapeHtml(line.source.type)} ${escapeHtml(line.source.id)}` : ''
		return `<tr>
			<td>${escapeHtml(line.accountName)}
				${coding ? `<p class="line-note">${coding}</p>` : ''}
				${recoded}
				${source ? `<p class="line-note">Source ${source}</p>` : ''}
				${statement ? `<p class="line-note">Statement row ${statement.rowNumber}, ${escapeHtml(statement.bankDate)}.
					${escapeHtml(statement.description)}. Recorded by ${escapeHtml(statement.linkedBy)}.
					File <code>${escapeHtml(statement.fileFingerprint.slice(0, 12))}</code>.</p>` : ''}
			</td>
			<td class="money">${amount > 0n ? money(amount) : ''}</td>
			<td class="money">${amount < 0n ? money(-amount) : ''}</td>
		</tr>`
	}).join('')
	const reversal = (id: string, label: string) => `<a href="${ledgerUrl({ ...query, entryId: id }, `entry-${id}`)}">${label}</a>`
	return `<section class="details" id="entry-${escapeHtml(entry.id)}" tabindex="-1">
		<h2>Journal Lines</h2>
		<div class="table-scroll"><table class="line-table">
			<caption class="sr-only">Journal Lines for ${escapeHtml(entry.memo || entry.postingDate)}</caption>
			<thead><tr><th scope="col">Account</th><th scope="col" class="money">Debit</th><th scope="col" class="money">Credit</th></tr></thead>
			<tbody>${rows}</tbody>
		</table></div>
		${entry.sequence ? `<p class="line-note">Entry number ${entry.sequence}${entry.postedBy ? `, posted by ${escapeHtml(entry.postedBy.name)}` : ''}</p>` : ''}
		${entry.eventDate ? `<p class="line-note">Event date ${escapeHtml(entry.eventDate)}</p>` : ''}
		${entry.source ? `<p class="line-note">Source ${escapeHtml(entry.source.type)} ${escapeHtml(entry.source.id)}</p>` : ''}
		${entry.contactId ? `<p class="line-note">Contact ${escapeHtml(entry.contactId)}</p>` : ''}
		${entry.reversesEntryId ? `<p class="line-note">${reversal(entry.reversesEntryId, 'Original entry')}</p>` : ''}
		${entry.reversedByEntryId ? `<p class="line-note">${reversal(entry.reversedByEntryId, 'Reversal entry')}</p>` : ''}
	</section>`
}

export function renderLedger({ config, page, selectedEntry, accountId, from, to, cursor, error }: LedgerView) {
	const logout = '<form method="post" action="/ledger/logout"><button type="submit">Sign out</button></form>'
	if (!config.books) {
		return document('Ledger', '<h1>Ledger</h1><p class="empty">Ask your agent to configure these Books.</p>', logout)
	}
	const { name, currency, currencyScale } = config.books
	const closedThrough = config.closedThrough ?? null
	const period = `<p class="period">${closedThrough
		? `Closed through <time datetime="${escapeHtml(closedThrough)}">${escapeHtml(closedThrough)}</time>. Entries on or before this date are locked.`
		: 'No period is closed.'}</p>`
	const money = moneyFormatter(currency, currencyScale)
	const query = { accountId, from, to, cursor }
	const tab = (label: string, id?: string) => `<a class="button" href="${ledgerUrl({ from, to, accountId: id })}"${accountId === id ? ' aria-current="page"' : ''}>${escapeHtml(label)}</a>`
	const tabs = `<nav class="tabs" aria-label="Ledger accounts">${tab('Journal')}${config.accounts.map(({ id, name: accountName }) => tab(accountName, id)).join('')}</nav>`
	const filters = `<form class="filters" action="/ledger" method="get" aria-label="Filter by posting date">
		${accountId ? `<input type="hidden" name="accountId" value="${escapeHtml(accountId)}">` : ''}
		<label>From<input type="date" name="from" value="${escapeHtml(from ?? '')}"></label>
		<label>Through<input type="date" name="to" value="${escapeHtml(to ?? '')}"></label><button type="submit">Filter</button>
		${from || to ? `<a href="${ledgerUrl({ accountId })}">Clear dates</a>` : ''}
	</form>`
	const rows = page.entries.map((entry) => {
		const expanded = selectedEntry?.id === entry.id
		const href = expanded ? ledgerUrl(query, `row-${entry.id}`) : ledgerUrl({ ...query, entryId: entry.id }, `entry-${entry.id}`)
		const details = expanded && selectedEntry
			? `<tr><td class="details-cell" colspan="${accountId ? 4 : 3}">${entryDetail(selectedEntry, query, money)}</td></tr>`
			: ''
		return `<tr id="row-${escapeHtml(entry.id)}">
			<td class="date"><time datetime="${escapeHtml(entry.postingDate)}">${escapeHtml(entry.postingDate)}</time>${closedThrough && entry.postingDate <= closedThrough ? ' <span class="closed">Closed</span>' : ''}</td>
			<td class="memo"><a href="${href}" aria-expanded="${expanded}"><span class="marker" aria-hidden="true">${expanded ? '−' : '+'}</span>${escapeHtml(entry.memo || 'Journal Entry')}</a></td>
			<td class="money">${money(entry.debit)}</td>
			${accountId ? `<td class="money">${money(entry.credit)}</td>` : ''}
		</tr>${details}`
	}).join('')
	const relatedEntry = selectedEntry && !page.entries.some((entry) => entry.id === selectedEntry.id)
		? `<p>${escapeHtml(selectedEntry.postingDate)} ${escapeHtml(selectedEntry.memo ?? '')} <a href="${ledgerUrl(query)}">Close entry</a></p>${entryDetail(selectedEntry, query, money)}`
		: ''
	const empty = `<p class="empty">${from || to ? 'No Journal Entries for these dates.' : 'Ask your agent to post a Journal Entry for this view.'}</p>`
	const table = rows ? `<div class="table-scroll"><table>
		<caption class="sr-only">Journal Entries in ${escapeHtml(name)}</caption>
		<thead><tr>
			<th scope="col">Posting date</th><th scope="col">Memo</th>
			<th scope="col" class="money">${accountId ? 'Debit' : 'Amount'}</th>
			${accountId ? '<th scope="col" class="money">Credit</th>' : ''}
		</tr></thead>
		<tbody>${rows}</tbody>
	</table></div>` : empty
	const pagination = cursor || page.nextCursor ? `<nav class="pagination" aria-label="Ledger pages">
		${cursor ? `<a href="${ledgerUrl({ accountId, from, to })}">First page</a>` : ''}
		${page.nextCursor ? `<a href="${ledgerUrl({ accountId, from, to, cursor: page.nextCursor })}">Next page</a>` : ''}
	</nav>` : ''
	return document(`${name} | Ledger`, `<h1>${escapeHtml(name)}</h1>${period}${tabs}${filters}${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}${relatedEntry}${table}${pagination}`, logout)
}
