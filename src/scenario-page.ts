import { getBooksConfig } from './core'
import {
	checkAccountingScenarios,
	readScenarioHistory,
	type RuleViolation,
	scenarioGrantNames,
	type ScenarioRun,
} from './scenarios'
import { VERSION } from './version'
import { escapeHtml, renderDocument } from './views'
import bundledScenarios from '../docs/accounting-scenarios.md'

/**
 * The scenarios page of the browser: each custom scenario of the Books with
 * its rule, who confirmed it, and the result of each check against the
 * Journal at the time of the request. The owner shares it with an accountant
 * as a page, a print, or a Markdown file. A request runs the checks and
 * writes nothing. The page and the Markdown file come from one model, so
 * they show the same results.
 */

export type ScenarioPageQuery = { scenario?: string; bundled: boolean }

/** The search parameters of the page: one scenario with its history, and whether to add the bundled scenarios. */
export function scenarioPageQuery(url: URL): ScenarioPageQuery {
	const scenario = url.searchParams.get('scenario') ?? ''
	return {
		...(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(scenario) && scenario.length <= 64 ? { scenario } : {}),
		bundled: url.searchParams.get('bundled') === '1',
	}
}

type CheckRow = {
	label: string
	kind: string
	expected: string[]
	actual: string[]
	passed: boolean
	/** The Journal Entry of the check. */
	entryId?: string
	/** The statement rows that break a statement rule, and how many do. */
	violations?: { count: number; rows: (Omit<RuleViolation, 'amount' | 'counterparts'> & { amount: string; otherSide: string })[] }
}

type ScenarioSection = {
	id: string
	title: string
	rule: string | null
	rationale: string | null
	confirmation: string
	revision: string
	passed: boolean
	checks: CheckRow[]
}

type PageModel = {
	booksName: string
	currency: string
	closedThrough: string | null
	ranAt: string
	passedCount: number
	scenarioCount: number
	/** The scenarios by their first tag, in the order of the tags. Scenarios with no tag are last. */
	groups: { tag: string; scenarios: ScenarioSection[] }[]
	/** One scenario: its ID, and its history when the Books have it. */
	selected: string | null
	history: Awaited<ReturnType<typeof readScenarioHistory>> | null
	bundled: boolean
}

const kindNames = {
	profit_and_loss: 'P&L total',
	balance_sheet: 'Balance Sheet total',
	journal_entry: 'Journal Entry',
	account_activity: 'Account activity',
	account_balance: 'Account balance',
	statement_rule: 'Statement rule',
}
const metricNames = {
	revenue: 'Revenue', expenses: 'Expenses', netProfit: 'Net profit', assets: 'Assets', liabilities: 'Liabilities',
	equity: 'Equity', retainedEarnings: 'Retained earnings', currentYearEarnings: 'Current year earnings',
}
const startNames = { mcp: 'Scenario tool', close: 'Period close', import: 'Statement import' }
const partNames = {
	title: 'title', rule: 'rule', rationale: 'rationale', confirmedBy: 'confirmed by', confirmedOn: 'confirmed on',
	tags: 'tags', checks: 'checks',
}

/** An amount in minor units as money, such as -1,234.50. */
function money(minor: string, scale: number) {
	const amount = BigInt(minor)
	const digits = (amount < 0n ? -amount : amount).toString().padStart(scale + 1, '0')
	const whole = digits.slice(0, digits.length - scale).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
	return (amount < 0n ? '-' : '') + whole + (scale ? '.' + digits.slice(-scale) : '')
}

/** A UTC time to the minute, such as 2026-03-01 14:05 UTC. */
const minute = (time: string) => time.slice(0, 16).replace('T', ' ') + ' UTC'

const count = (number: number, one: string, many: string) => `${number.toLocaleString('en-US')} ${number === 1 ? one : many}`

function checkRow({ check, actual, passed }: ScenarioRun['results'][number], scale: number, accountName: (id: string) => string): CheckRow {
	const amount = (value: unknown) => typeof value === 'string' ? money(value, scale) : 'None'
	const row = (label: string, expected: string[], shown: string[]) =>
		({ label: check.label ?? label, kind: kindNames[check.kind], expected, actual: shown, passed })
	switch (check.kind) {
		case 'profit_and_loss':
			return row(`${metricNames[check.metric]} from ${check.from} through ${check.to}${check.basis === 'cash' ? ', cash basis' : ''}`,
				[amount(check.expected)], [amount(actual)])
		case 'balance_sheet':
			return row(`${metricNames[check.metric]} at ${check.asOf}${check.basis === 'cash' ? ', cash basis' : ''}`,
				[amount(check.expected)], [amount(actual)])
		case 'journal_entry': {
			const entry = (value: typeof check.expected | null) => value
				? [value.postingDate, ...value.lines.map((line) => `${accountName(line.accountId)} ${money(line.amount, scale)}`)]
				: ['No posted entry']
			return {
				...row('The date and the lines of one Journal Entry', entry(check.expected), entry(actual as typeof check.expected | null)),
				entryId: check.entryId,
			}
		}
		case 'account_activity':
			return row(`Net activity of ${accountName(check.accountId)} from ${check.from} through ${check.to}`, [amount(check.expected)], [amount(actual)])
		case 'account_balance':
			return row(`Balance of ${accountName(check.accountId)} at ${check.asOf}`, [amount(check.expected)], [amount(actual)])
		case 'statement_rule': {
			const found = actual as { rows: number; violations: number; violatingRows: RuleViolation[] }
			const { from, to } = check.match
			const range = from && to ? ` from ${from} through ${to}` : from ? ` from ${from}` : to ? ` through ${to}` : ''
			return {
				...row(
					`Rows of ${accountName(check.accountId)} with ${check.match.descriptionIncludes.map((part) => `"${part}"`).join(' or ')}${range}`,
					[
						'Other side in ' + check.allowedAccountIds.map(accountName).join(', '),
						...(check.minRows ? ['At least ' + count(check.minRows, 'row', 'rows')] : []),
					],
					[count(found.rows, 'row', 'rows'), found.violations.toLocaleString('en-US') + ' outside the rule'],
				),
				...(found.violations ? { violations: {
					count: found.violations,
					rows: found.violatingRows.map(({ counterparts, amount: rowAmount, ...violation }) => ({
						...violation,
						amount: money(rowAmount, scale),
						otherSide: counterparts.map((part) => `${accountName(part.accountId)} ${money(part.amount, scale)}`).join('; '),
					})),
				} } : {}),
			}
		}
	}
}

/** Runs the checks of the page and reads what it shows. It writes nothing. */
export async function readScenarioPage(db: D1Database, query: ScenarioPageQuery): Promise<PageModel> {
	const [config, runs, grants, history] = await Promise.all([
		getBooksConfig(db),
		checkAccountingScenarios(db, query.scenario ? [query.scenario] : undefined),
		scenarioGrantNames(db),
		query.scenario ? readScenarioHistory(db, query.scenario) : null,
	])
	const ranAt = new Date().toISOString()
	const scale = config.books?.currencyScale ?? 2
	const names = new Map(config.accounts.map((account) => [account.id, account.name]))
	const accountName = (id: string) => names.get(id) ?? id
	const groups = new Map<string, ScenarioSection[]>()
	for (const run of runs) {
		const { scenario } = run
		const section: ScenarioSection = {
			id: scenario.id,
			title: scenario.title,
			rule: scenario.rule ?? null,
			rationale: scenario.rationale ?? null,
			confirmation: scenario.confirmedBy && scenario.confirmedOn
				? `${scenario.confirmedBy} on ${scenario.confirmedOn}` : 'No confirmation is recorded',
			revision: `Revision ${scenario.revision}, saved by ${grants.get(scenario.updatedBy) ?? 'Unknown access'} on ${minute(scenario.updatedAt)}`,
			passed: run.passed,
			checks: run.results.map((result) => checkRow(result, scale, accountName)),
		}
		const tag = scenario.tags[0] ?? ''
		groups.set(tag, [...(groups.get(tag) ?? []), section])
	}
	return {
		booksName: config.books?.name ?? 'Books',
		currency: config.books?.currency ?? '',
		closedThrough: config.closedThrough,
		ranAt,
		passedCount: runs.filter(({ passed }) => passed).length,
		scenarioCount: runs.length,
		groups: [...groups].sort(([a], [b]) => a === '' ? 1 : b === '' ? -1 : a < b ? -1 : 1)
			.map(([tag, scenarios]) => ({ tag: tag || 'No tag', scenarios })),
		selected: query.scenario ?? null,
		history: runs.length ? history : null,
		bundled: query.bundled,
	}
}

const summary = (model: PageModel) =>
	`${model.passedCount} of ${count(model.scenarioCount, 'scenario passes', 'scenarios pass')}`
const bundledNote = `The bundled scenarios prove the Ledger code, not these Books. \`npm test\` checks them against a temporary database. This is the document of version ${VERSION}.`
const result = (passed: boolean) => passed ? 'Pass' : 'Fail'
const entryHref = (entryId: string) => '/ledger?' + new URLSearchParams({ entry: entryId, period: 'all' })
const changedParts = (changed: readonly (keyof typeof partNames)[] | null, revision: number) =>
	changed === null ? (revision === 1 ? 'First revision' : 'Earlier revisions are in the change log')
		: changed.length ? 'Changed the ' + changed.map((part) => partNames[part]).join(', ') : 'No change'

// ---------------------------------------------------------------------------
// Markdown

const cell = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ')
function markdownTable(columns: string[], rows: string[][]) {
	const line = (cells: string[]) => '| ' + cells.join(' | ') + ' |'
	return [line(columns), line(columns.map(() => '---')), ...rows.map((cells) => line(cells.map(cell)))].join('\n')
}

/** The page as a Markdown document, to attach to an email. */
export function renderScenarioMarkdown(model: PageModel) {
	const parts = [
		`# Scenarios of ${cell(model.booksName)}`,
		[
			model.currency ? `All amounts are in ${model.currency}.` : '',
			model.closedThrough ? `The Books are closed through ${model.closedThrough}.` : 'The Books have no closed period.',
			`Checked against the Journal on ${minute(model.ranAt)}.`,
		].filter(Boolean).join(' '),
		`**${summary(model)}.**`,
	]
	if (model.selected && !model.scenarioCount) parts.push(`The Books have no scenario ${model.selected}.`)
	else if (!model.scenarioCount) parts.push('The Books have no custom scenario yet.')
	for (const { tag, scenarios } of model.groups) {
		parts.push(`## ${cell(tag)}`)
		for (const scenario of scenarios) {
			parts.push(
				`### ${cell(scenario.title)}: ${result(scenario.passed)}`,
				[
					`- Scenario: \`${scenario.id}\``,
					...(scenario.rule ? [`- Rule: ${cell(scenario.rule)}`] : []),
					...(scenario.rationale ? [`- Rationale: ${cell(scenario.rationale)}`] : []),
					`- Confirmed: ${cell(scenario.confirmation)}`,
					`- ${cell(scenario.revision)}`,
				].join('\n'),
				markdownTable(['Check', 'Kind', 'Expected', 'Actual', 'Result'], scenario.checks.map((check) => [
					check.label, check.kind, check.expected.join('; '), check.actual.join('; '), result(check.passed),
				])),
			)
			for (const check of scenario.checks) {
				if (!check.violations) continue
				const { count: total, rows } = check.violations
				parts.push(
					`Rows outside the rule "${cell(check.label)}"${rows.length < total ? `, the first ${rows.length} of ${total}` : ''}:`,
					markdownTable(['Bank date', 'Description', 'Amount', 'Entry', 'Other side'], rows.map((row) => [
						row.bankDate, row.description, row.amount, 'Entry ' + row.sequence, row.otherSide,
					])),
				)
			}
		}
	}
	if (model.history) {
		parts.push(
			'## Revisions',
			markdownTable(['Revision', 'Saved', 'Saved by', 'Change'], model.history.revisions.map((revision) => [
				String(revision.revision), minute(revision.savedAt), revision.savedBy, changedParts(revision.changed, revision.revision),
			])),
			'## Recorded runs',
			model.history.runs.length
				? markdownTable(['Run', 'Started by', 'Run by', 'Revision', 'Result'], model.history.runs.map((run) => [
					minute(run.ranAt), startNames[run.startedBy], run.ranBy, String(run.revision),
					run.passed ? 'Pass' : `Fail, ${count(run.failedChecks, 'check', 'checks')}`,
				]))
				: 'No run is recorded.',
		)
	}
	if (model.bundled) {
		// The headings of the bundled document go one level down, under the heading of this section.
		parts.push('## Bundled scenarios', bundledNote, bundledScenarios.trim().replace(/^#/gm, '##'))
	}
	return parts.join('\n\n') + '\n'
}

// ---------------------------------------------------------------------------
// HTML

const styles = `
body { margin: 0; padding: calc(var(--books-space) * 8) calc(var(--books-space) * 6) calc(var(--books-space) * 16); }
main { max-width: 60rem; margin: 0 auto; }
a { color: inherit; text-underline-offset: var(--books-underline-offset-document); }
a:focus-visible { outline: var(--books-focus-width) var(--books-border-style) var(--books-color-ring); outline-offset: var(--books-focus-offset-spacious); }
.mark { font-weight: var(--books-weight-bold); letter-spacing: var(--books-tracking-brand); font-size: var(--books-text-detail); margin: 0 0 calc(var(--books-space) * 6); }
h1 { font-size: var(--books-text-scenarios-title); line-height: var(--books-leading-document-title); margin: 0 0 var(--books-space); font-weight: var(--books-weight-semibold); }
h2 { font-size: var(--books-text-detail); text-transform: uppercase; letter-spacing: var(--books-tracking-document-heading); color: var(--books-color-document-muted-foreground); margin: calc(var(--books-space) * 10) 0 calc(var(--books-space) * 3); font-weight: var(--books-weight-semibold); }
h3 { font-size: var(--books-text-document-heading); line-height: var(--books-leading-document-heading); margin: 0; font-weight: var(--books-weight-semibold); }
h4 { font-size: var(--books-text-document-base); margin: calc(var(--books-space) * 6) 0 calc(var(--books-space) * 2); font-weight: var(--books-weight-semibold); }
p { margin: 0 0 calc(var(--books-space) * 3); }
.meta { color: var(--books-color-document-muted-foreground); margin: 0 0 calc(var(--books-space) * 4); }
.summary { font-size: var(--books-text-document-heading); font-weight: var(--books-weight-semibold); margin: 0 0 calc(var(--books-space) * 4); }
.links { display: flex; flex-wrap: wrap; gap: var(--books-space) calc(var(--books-space) * 5); margin: 0 0 calc(var(--books-space) * 4); padding: var(--books-space-none); list-style: none; }
.scenario { background: var(--books-color-card); border: var(--books-border-width) var(--books-border-style) var(--books-color-document-border); border-radius: var(--books-radius-scenario); padding: calc(var(--books-space) * 4.4) calc(var(--books-space) * 5); margin: 0 0 calc(var(--books-space) * 4); }
.scenario header { display: flex; align-items: baseline; justify-content: space-between; gap: calc(var(--books-space) * 4); margin: 0 0 calc(var(--books-space) * 3); }
.scenario-actions { display: flex; flex: none; gap: calc(var(--books-space) * 2); align-items: center; }
.scenario-empty-fallback { text-align: center; padding: calc(var(--books-space) * 12) calc(var(--books-space) * 4); color: var(--books-color-document-muted-foreground); }
.scenario-empty-fallback p { margin: 0 0 var(--books-space); }
.scenario-empty-fallback strong { color: var(--books-color-foreground); }
[data-scenario-prompt]:empty { display: none; }
[data-scenario-prompt] button { cursor: pointer; }
[data-scenario-prompt] button:focus-visible { outline: var(--books-focus-width) var(--books-border-style) var(--books-color-ring); outline-offset: var(--books-focus-offset); }
.books-empty-state-copy p { margin: 0; }
[data-scenario-prompt] .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media screen { [data-scenario-prompt]:not(:empty) + .scenario-empty-fallback { display: none; } }
.badge { flex: none; font-size: var(--books-text-compact); font-weight: var(--books-weight-semibold); border-radius: var(--books-radius-full); padding: calc(var(--books-space) * .4) calc(var(--books-space) * 2.4); border: var(--books-border-width) var(--books-border-style); }
.pass { color: var(--books-color-success-foreground); border-color: var(--books-color-success-border); background: var(--books-color-success-background); }
.fail { color: var(--books-color-error-foreground); border-color: var(--books-color-error-border); background: var(--books-color-error-background); }
dl { display: grid; grid-template-columns: 7rem 1fr; gap: calc(var(--books-space) * 1.2) calc(var(--books-space) * 4); margin: 0 0 calc(var(--books-space) * 4); }
dt { color: var(--books-color-document-muted-foreground); }
dd { margin: 0; overflow-wrap: anywhere; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: var(--books-text-detail); margin: 0 0 calc(var(--books-space) * 3); }
th, td { text-align: left; vertical-align: top; padding: calc(var(--books-space) * 1.6) calc(var(--books-space) * 3) calc(var(--books-space) * 1.6) var(--books-space-none); border-top: var(--books-border-width) var(--books-border-style) var(--books-color-document-border); overflow-wrap: anywhere; }
th { color: var(--books-color-document-muted-foreground); font-weight: var(--books-weight-medium); border-top: var(--books-border-none); white-space: nowrap; }
td.result, th.result { white-space: nowrap; padding-right: var(--books-space-none); }
td.fail, td.pass { background: var(--books-color-transparent); font-weight: var(--books-weight-semibold); }
.number { font-variant-numeric: var(--books-numerals-tabular); }
.note { color: var(--books-color-document-muted-foreground); font-size: var(--books-text-detail); }
code { font: var(--books-text-compact) var(--books-font-mono); overflow-wrap: anywhere; }
.bundled { border-top: var(--books-border-width) var(--books-border-style) var(--books-color-document-border); margin-top: calc(var(--books-space) * 12); }
@media print {
	:root { background: var(--books-color-card); font-size: var(--books-text-caption); }
	body { padding: var(--books-space-none); }
	main { max-width: none; }
	.links, [data-scenario-prompt], .agent-prompt-tooltip-positioner { display: none; }
	.scenario-empty-fallback { padding: var(--books-space-none); text-align: left; }
	.scenario { border: var(--books-border-none); border-top: var(--books-border-width) var(--books-border-style) var(--books-color-print-border); border-radius: var(--books-radius-none); padding: calc(var(--books-space) * 3) var(--books-space-none) var(--books-space-none); break-inside: avoid; }
	h2 { break-after: avoid; }
	tr, dl { break-inside: avoid; }
	a { text-decoration: none; }
	.scroll { overflow: visible; }
}
`

function htmlTable(columns: string[], rows: string[][], resultColumn = -1) {
	const cells = (tag: string, values: string[], classes: (index: number) => string) =>
		'<tr>' + values.map((value, index) => `<${tag}${classes(index)}>${value}</${tag}>`).join('') + '</tr>'
	return `<div class="scroll"><table>
<thead>${cells('th', columns.map(escapeHtml), (index) => index === resultColumn ? ' class="result"' : '')}</thead>
<tbody>
${rows.map((row) => cells('td', row, (index) => index === resultColumn ? ` class="result ${row[index] === 'Pass' ? 'pass' : 'fail'}"` : '')).join('\n')}
</tbody>
</table></div>`
}

const lines = (values: string[]) => values.map(escapeHtml).join('<br>')
const entryLink = (entryId: string, text: string) => `<a href="${escapeHtml(entryHref(entryId))}">${escapeHtml(text)}</a>`
const scenarioSubject = (scenario: ScenarioSection) => `${scenario.title} (${scenario.id}). Current result: ${result(scenario.passed)}.`

function scenarioEmpty({ title, description, request, subject }: { title: string; description: string; request: string; subject?: string }) {
	return `<div data-scenario-prompt="${escapeHtml(request)}" data-prompt-subject="${escapeHtml(subject ?? '')}" data-empty-title="${escapeHtml(title)}" data-empty-description="${escapeHtml(description)}"></div>
<div class="scenario-empty-fallback"><p><strong>${escapeHtml(title)}</strong></p><p>${escapeHtml(description)}</p></div>`
}

function scenarioHtml(scenario: ScenarioSection, pageQuery: (changes: Record<string, string | null>) => string) {
	const facts = [
		...(scenario.rule ? [['Rule', scenario.rule]] : []),
		...(scenario.rationale ? [['Rationale', scenario.rationale]] : []),
		['Confirmed', scenario.confirmation],
		['Revision', scenario.revision.replace(/^Revision /, '')],
	]
	const violations = scenario.checks.flatMap((check) => {
		if (!check.violations) return []
		const { count: total, rows } = check.violations
		return [
			`<h4>Rows outside the rule “${escapeHtml(check.label)}”${rows.length < total ? `, the first ${rows.length} of ${total}` : ''}</h4>`,
			htmlTable(['Bank date', 'Description', 'Amount', 'Entry', 'Other side'], rows.map((row) => [
				escapeHtml(row.bankDate), escapeHtml(row.description), `<span class="number">${escapeHtml(row.amount)}</span>`,
				entryLink(row.entryId, 'Entry ' + row.sequence), escapeHtml(row.otherSide),
			])),
		]
	})
	return `<article class="scenario" id="${escapeHtml(scenario.id)}">
<header>
<h3><a href="${escapeHtml(pageQuery({ scenario: scenario.id }))}">${escapeHtml(scenario.title)}</a></h3>
<div class="scenario-actions">
<span class="badge ${scenario.passed ? 'pass' : 'fail'}">${result(scenario.passed)}</span>
<span data-scenario-prompt="Review this accounting scenario in Build Plus Books. Explain the rule and summarize the latest check results, including what caused any failures." data-prompt-subject="${escapeHtml(scenarioSubject(scenario))}"></span>
</div>
</header>
<dl>
${facts.map(([name, value]) => `<dt>${escapeHtml(name)}</dt><dd>${escapeHtml(value)}</dd>`).join('\n')}
</dl>
${htmlTable(['Check', 'Kind', 'Expected', 'Actual', 'Result'], scenario.checks.map((check) => [
		check.entryId ? `${escapeHtml(check.label)}<br>${entryLink(check.entryId, 'Open the entry')}` : escapeHtml(check.label),
		escapeHtml(check.kind), `<span class="number">${lines(check.expected)}</span>`, `<span class="number">${lines(check.actual)}</span>`,
		result(check.passed),
	]), 4)}
${violations.join('\n')}
</article>`
}

/** The inline marks of the bundled document: code, bold, and links to another site. */
function inlineHtml(text: string) {
	return escapeHtml(text)
		.replace(/`([^`]+)`/g, '<code>$1</code>')
		.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
		.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, href: string) =>
			/^https:\/\//.test(href) ? `<a href="${href}" rel="noreferrer">${label}</a>` : label)
}

/**
 * The bundled scenario document as HTML. The test writes that document with
 * headings, paragraphs, and tables only, and this reads no more of Markdown.
 * Each heading goes two levels down, under the heading of its section.
 */
function bundledHtml(markdown: string) {
	const splitRow = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/)
		.map((value) => value.trim().replaceAll('\\|', '|'))
	return markdown.trim().split(/\n{2,}/).map((block) => {
		const heading = block.match(/^(#{1,3}) (.+)$/)
		if (heading) {
			const level = Math.min(heading[1].length + 2, 4)
			return `<h${level}>${inlineHtml(heading[2])}</h${level}>`
		}
		const rows = block.split('\n')
		if (rows.length >= 2 && rows.every((row) => row.startsWith('|'))) {
			const [header, , ...body] = rows
			return htmlTable(splitRow(header).map((value) => value.replaceAll('`', '')), body.map((row) => splitRow(row).map(inlineHtml)))
		}
		return `<p>${inlineHtml(rows.join(' '))}</p>`
	}).join('\n')
}

/** The page as a printable document, with interactive agent prompts on screen. */
export function renderScenarioPage(model: PageModel) {
	// A link to this page with other search parameters. Null leaves a parameter out.
	const pageQuery = (changes: Record<string, string | null>, path = '/ledger/scenarios') => {
		const search = new URLSearchParams()
		const current: Record<string, string | null> = { scenario: model.selected, bundled: model.bundled ? '1' : null, ...changes }
		for (const [name, value] of Object.entries(current)) if (value) search.set(name, value)
		return path + (search.size ? '?' + search : '')
	}
	const links = [
		['/ledger', 'Ledger'],
		...(model.selected ? [[pageQuery({ scenario: null }), 'All scenarios']] : []),
		[pageQuery({}, '/ledger/scenarios.md'), 'Markdown file'],
		[pageQuery({ bundled: model.bundled ? null : '1' }), model.bundled ? 'Hide the bundled scenarios' : 'Show the bundled scenarios'],
	]
	const empty = model.selected ? {
		title: 'Scenario not found',
		description: `The Books have no scenario ${model.selected}.`,
		request: 'Find the accounting scenario I’m looking for in Build Plus Books. List the closest matches and describe what each checks.',
		subject: `Requested scenario ID ${model.selected}.`,
	} : {
		title: 'No custom scenarios yet',
		description: 'Scenarios save accounting decisions and check them against the Books.',
		request: 'Help me define my first accounting scenario in Build Plus Books. Ask which treatment I want to verify and propose a rule and checks for me to confirm before saving it.',
	}
	const history = model.history ? `
<h2>Revisions</h2>
${htmlTable(['Revision', 'Saved', 'Saved by', 'Change'], model.history.revisions.map((revision) => [
		String(revision.revision), escapeHtml(minute(revision.savedAt)), escapeHtml(revision.savedBy),
		escapeHtml(changedParts(revision.changed, revision.revision)),
	]))}
<h2>Recorded runs</h2>
${model.history.runs.length ? htmlTable(['Run', 'Started by', 'Run by', 'Revision', 'Result'], model.history.runs.map((run) => [
		escapeHtml(minute(run.ranAt)), startNames[run.startedBy], escapeHtml(run.ranBy), String(run.revision),
		run.passed ? 'Pass' : 'Fail',
	]), 4) + '<p class="note">The latest 20 runs of a scenario tool, a close, or a statement import. This page records no run.</p>'
		: scenarioEmpty({
			title: 'No recorded runs yet',
			description: 'Recorded runs appear after an agent runs the scenario or a close or statement import checks it.',
			request: 'Run this accounting scenario in Build Plus Books and explain what its checks found.',
			subject: `Scenario ID ${model.selected}.`,
		})}` : ''
	return renderDocument({
		title: `Scenarios · ${model.booksName}`,
		styles,
		module: '/ledger/assets/scenario-prompts.js',
		body: `
<main>
<p class="mark">BUILD+BOOKS</p>
<h1>Scenarios of ${escapeHtml(model.booksName)}</h1>
<p class="meta">${[
			model.currency ? `All amounts are in ${escapeHtml(model.currency)}.` : '',
			model.closedThrough ? `The Books are closed through ${escapeHtml(model.closedThrough)}.` : 'The Books have no closed period.',
			`Checked against the Journal on ${escapeHtml(minute(model.ranAt))}.`,
		].filter(Boolean).join(' ')}</p>
<p class="summary">${escapeHtml(summary(model))}</p>
<ul class="links">
${links.map(([href, text]) => `<li><a href="${escapeHtml(href)}">${escapeHtml(text)}</a></li>`).join('\n')}
</ul>
${model.scenarioCount ? '' : scenarioEmpty(empty)}
${model.groups.map(({ tag, scenarios }) => `<section>
<h2>${escapeHtml(tag)}</h2>
${scenarios.map((scenario) => scenarioHtml(scenario, pageQuery)).join('\n')}
</section>`).join('\n')}
${history}
${model.bundled ? `<section class="bundled">
<h2>Bundled scenarios</h2>
<p class="note">${inlineHtml(bundledNote)}</p>
${bundledHtml(bundledScenarios)}
</section>` : ''}
<div id="scenario-prompts"></div>
</main>`,
	})
}
