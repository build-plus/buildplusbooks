import type { ScenarioCheckRow, ScenarioChecks, ScenarioDetail, ScenarioRow, ScenarioRunStart } from './browser-types'
import { getBooksConfig } from './core'
import {
	checkAccountingScenarios, type CheckItem, checkIsActive, checkSeverity, effectiveCheckKey,
	readScenario, readScenarioHistory, recordAccountingScenarios, resolveScenarioPeriod,
	type RuleViolation, type Scenario, scenarioGrantNames, type ScenarioRun,
	statementRuleAccounts, statementRuleAllowedAccounts,
} from './scenarios'
import { grantNameSql } from './sql'
import { describeStatementMatch } from './statement-match'
import { VERSION } from './version'
import bundledScenarios from '../docs/accounting-scenarios.md'

/**
 * Browser Scenarios views and Markdown export. Both format checks through one
 * `describeCheck` helper so the UI and downloadable Markdown report agree.
 */

export type ScenarioPageQuery = { scenario?: string; bundled: boolean; periodEnd?: string }

export function scenarioPageQuery(url: URL): ScenarioPageQuery {
	const scenario = url.searchParams.get('scenario') ?? ''
	const periodEnd = url.searchParams.get('periodEnd') ?? ''
	return {
		...(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(scenario) && scenario.length <= 64 ? { scenario } : {}),
		...(/^\d{4}-\d{2}-\d{2}$/.test(periodEnd) ? { periodEnd } : {}),
		bundled: url.searchParams.get('bundled') === '1',
	}
}

type CheckRow = ScenarioCheckRow & { actual: string[]; passed: boolean }
type ScenarioSection = {
	id: string; title: string; rule: string | null; rationale: string | null
	confirmation: string; revision: string; passed: boolean; checks: CheckRow[]
}
type PageModel = {
	booksName: string; currency: string; closedThrough: string | null; ranAt: string
	passedCount: number; scenarioCount: number
	groups: { tag: string; scenarios: ScenarioSection[] }[]
	selected: string | null
	history: Awaited<ReturnType<typeof readScenarioHistory>> | null
	bundled: boolean
}

const kindNames = {
	profit_and_loss: 'P&L total', balance_sheet: 'Balance Sheet total', journal_entry: 'Journal Entry',
	account_activity: 'Account activity', account_balance: 'Account balance', statement_rule: 'Statement rule',
	large_entries: 'Large entries', new_counterpart: 'New counterpart', unusual_balance: 'Unusual balance',
	clearing_account: 'Clearing account', flux: 'Flux',
}
const metricNames = {
	revenue: 'Revenue', expenses: 'Expenses', netProfit: 'Net profit', assets: 'Assets', liabilities: 'Liabilities',
	equity: 'Equity', retainedEarnings: 'Retained earnings', currentYearEarnings: 'Current year earnings',
}
const startNames = { mcp: 'Scenario tool', close: 'Period close', import: 'Statement import', browser: 'Scenarios page' }
const partNames = {
	title: 'title', rule: 'rule', rationale: 'rationale', confirmedBy: 'confirmed by', confirmedOn: 'confirmed on',
	tags: 'tags', checks: 'checks',
}

function money(minor: string, scale: number) {
	const amount = BigInt(minor)
	const digits = (amount < 0n ? -amount : amount).toString().padStart(scale + 1, '0')
	const whole = digits.slice(0, digits.length - scale).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
	return (amount < 0n ? '-' : '') + whole + (scale ? '.' + digits.slice(-scale) : '')
}

const minute = (time: string) => time.slice(0, 16).replace('T', ' ') + ' UTC'
const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

function describeCheck(
	check: Scenario['checks'][number],
	index: number,
	result: { actual: unknown; passed: boolean; items?: CheckItem[]; active?: boolean } | null,
	scale: number,
	accountName: (id: string) => string,
): ScenarioCheckRow {
	const key = effectiveCheckKey(check, index)
	const severity = checkSeverity(check)
	const active = checkIsActive(check)
	const actual = result?.actual
	const rawItems = result?.items ?? []
	const formattedItems = rawItems.length
		? {
			count: rawItems.length,
			rows: rawItems.slice(0, 50).map((item) => ({
				key: item.key,
				...(item.detail ? { detail: item.detail } : {}),
				...(item.accountId ? { accountId: item.accountId } : {}),
				...(item.entryId ? { entryId: item.entryId } : {}),
				...(item.amount ? { amount: money(item.amount, scale) } : item.current ? { amount: `${money(item.current, scale)} (prior ${money(item.prior ?? '0', scale)})` } : {}),
			})),
		}
		: undefined
	const fmt = (v: unknown) => typeof v === 'string' ? money(v, scale) : 'None'
	const row = (label: string, expected: string[], shown: string[]): ScenarioCheckRow => ({
		key, severity, active, label: check.label ?? label, kind: kindNames[check.kind],
		expected, actual: result ? (active ? shown : ['Inactive']) : null, passed: result?.passed ?? null,
		...(formattedItems ? { items: formattedItems } : {}),
	})
	const cnt = () => ((actual ?? { count: 0 }) as { count: number; detail?: string })

	switch (check.kind) {
		case 'profit_and_loss':
			return row(`${metricNames[check.metric]} from ${check.from} through ${check.to}${check.basis === 'cash' ? ', cash basis' : ''}`, [fmt(check.expected)], [fmt(actual)])
		case 'balance_sheet':
			return row(`${metricNames[check.metric]} at ${check.asOf}${check.basis === 'cash' ? ', cash basis' : ''}`, [fmt(check.expected)], [fmt(actual)])
		case 'journal_entry': {
			const show = (v: typeof check.expected | null) =>
				v ? [v.postingDate, ...v.lines.map((l) => `${accountName(l.accountId)} ${money(l.amount, scale)}`)] : ['No posted entry']
			return { ...row('The date and the lines of one Journal Entry', show(check.expected), show(actual as typeof check.expected | null)), entryId: check.entryId }
		}
		case 'account_activity':
			return row(`Net activity of ${accountName(check.accountId)} from ${check.from} through ${check.to}`, [fmt(check.expected)], [fmt(actual)])
		case 'account_balance':
			return row(`Balance of ${accountName(check.accountId)} at ${check.asOf}`, [fmt(check.expected)], [fmt(actual)])
		case 'statement_rule': {
			const found = (actual ?? { rows: 0, violations: 0, violatingRows: [] }) as { rows: number; violations: number; violatingRows: RuleViolation[] }
			const codeLines: string[] = []
			if (check.code) {
				if (check.code.offsetAccountId) codeLines.push('Post to ' + accountName(check.code.offsetAccountId))
				if (check.code.split) {
					codeLines.push('Split: ' + check.code.split.map((p) => 'remainder' in p ? `${accountName(p.accountId)} (remainder)` : `${accountName(p.accountId)} ${p.percent}%`).join(', '))
				}
				codeLines.push(`Priority ${check.code.priority ?? 100} · ${check.code.autoPost === false ? 'Confirm before posting' : 'Auto-post'}`)
				if (check.code.contactId) codeLines.push(`Contact ${check.code.contactId}`)
				if (check.code.coding && Object.keys(check.code.coding).length) {
					codeLines.push('Coding ' + Object.entries(check.code.coding).map(([k, v]) => `${k}=${v}`).join(', '))
				}
				if (check.code.memo) codeLines.push(`Memo "${check.code.memo}"`)
			}
			return {
				...row(
					`Rows of ${statementRuleAccounts(check).map(accountName).join(', ')} matching ${describeStatementMatch(check.match)}`,
					['Other side in ' + statementRuleAllowedAccounts(check).map(accountName).join(', '), ...(check.minRows ? ['At least ' + count(check.minRows, 'row', 'rows')] : [])],
					[count(found.rows, 'row', 'rows'), found.violations.toLocaleString('en-US') + ' outside the rule'],
				),
				...(codeLines.length ? { code: codeLines } : {}),
				...(result && found.violations ? {
					violations: {
						count: found.violations,
						rows: found.violatingRows.map(({ counterparts, amount: rowAmount, ...v }) => ({
							...v, amount: money(rowAmount, scale),
							otherSide: counterparts.map((p) => `${accountName(p.accountId)} ${money(p.amount, scale)}`).join('; '),
						})),
					},
				} : {}),
			}
		}
		case 'large_entries':
			return row(`Entries at or above ${money(check.amount, scale)}`, [`No unreviewed entry >= ${money(check.amount, scale)}`], [count(cnt().count, 'entry', 'entries')])
		case 'new_counterpart':
			return row(`New account for a contact (${check.minRows ?? 3}+ prior entries in ${check.lookbackMonths ?? 12} months)`, ['No new contact/account pair'], [count(cnt().count, 'pair', 'pairs')])
		case 'unusual_balance':
			return row('Balances matching normal balance sign', ['No account opposite its normal balance'], [count(cnt().count, 'account', 'accounts')])
		case 'clearing_account':
			return row(
				`Clearing accounts: ${check.accountIds.map(accountName).join(', ')}`,
				[`Balance within ${money(check.tolerance ?? '0', scale)}`, ...(check.maxAgeDays ? [`Zero within ${check.maxAgeDays} days`] : [])],
				[count(cnt().count, 'account', 'accounts')],
			)
		case 'flux': {
			const found = cnt()
			return row(`Period flux >= ${money(check.amount, scale)} and ${check.percent}%`, [`No account moving >= ${money(check.amount, scale)} and ${check.percent}%`], [found.detail ?? count(found.count, 'account', 'accounts')])
		}
	}
}

const checkRow = ({ check, ...result }: ScenarioRun['results'][number], index: number, scale: number, accountName: (id: string) => string) =>
	describeCheck(check, index, result, scale, accountName) as CheckRow

export async function readScenarioFile(db: D1Database, query: ScenarioPageQuery): Promise<PageModel> {
	const period = query.periodEnd ? await resolveScenarioPeriod(db, query.periodEnd) : undefined
	const [config, runs, grants, history] = await Promise.all([
		getBooksConfig(db),
		checkAccountingScenarios(db, query.scenario ? [query.scenario] : undefined, period),
		scenarioGrantNames(db),
		query.scenario ? readScenarioHistory(db, query.scenario) : null,
	])
	const scale = config.books?.currencyScale ?? 2
	const names = new Map(config.accounts.map((a) => [a.id, a.name]))
	const accountName = (id: string) => names.get(id) ?? id
	const groups = new Map<string, ScenarioSection[]>()
	for (const run of runs) {
		const { scenario: s } = run
		const section: ScenarioSection = {
			id: s.id, title: s.title, rule: s.rule ?? null, rationale: s.rationale ?? null,
			confirmation: s.confirmedBy && s.confirmedOn ? `${s.confirmedBy} on ${s.confirmedOn}` : 'No confirmation is recorded',
			revision: `Revision ${s.revision}, saved by ${grants.get(s.updatedBy) ?? 'Unknown access'} on ${minute(s.updatedAt)}`,
			passed: run.passed, checks: run.results.map((r, i) => checkRow(r, i, scale, accountName)),
		}
		const tag = s.tags[0] ?? ''
		groups.set(tag, [...(groups.get(tag) ?? []), section])
	}
	return {
		booksName: config.books?.name ?? 'Books', currency: config.books?.currency ?? '', closedThrough: config.closedThrough,
		ranAt: new Date().toISOString(), passedCount: runs.filter((r) => r.passed).length, scenarioCount: runs.length,
		groups: [...groups].sort(([a], [b]) => a === '' ? 1 : b === '' ? -1 : a < b ? -1 : 1).map(([tag, scenarios]) => ({ tag: tag || 'No tag', scenarios })),
		selected: query.scenario ?? null, history: runs.length ? history : null, bundled: query.bundled,
	}
}

const bundledNote = `The bundled scenarios prove the Ledger code, not these Books. \`npm test\` checks them against a temporary database. This is the document of version ${VERSION}.`
const passLabel = (passed: boolean) => passed ? 'Pass' : 'Fail'
const changedParts = (changed: readonly (keyof typeof partNames)[] | null, revision: number) =>
	changed === null ? (revision === 1 ? 'First revision' : 'Earlier revisions are in the change log')
		: changed.length ? 'Changed the ' + changed.map((p) => partNames[p]).join(', ') : 'No change'

const cell = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ')
const markdownTable = (columns: string[], rows: string[][]) =>
	['| ' + columns.join(' | ') + ' |', '| ' + columns.map(() => '---').join(' | ') + ' |', ...rows.map((r) => '| ' + r.map(cell).join(' | ') + ' |')].join('\n')

export function renderScenarioMarkdown(model: PageModel) {
	const parts = [
		`# Scenarios of ${cell(model.booksName)}`,
		[
			model.currency ? `All amounts are in ${model.currency}.` : '',
			model.closedThrough ? `The Books are closed through ${model.closedThrough}.` : 'The Books have no closed period.',
			`Checked against the Journal on ${minute(model.ranAt)}.`,
		].filter(Boolean).join(' '),
		`**${model.passedCount} of ${count(model.scenarioCount, 'scenario passes', 'scenarios pass')}.**`,
	]
	if (model.selected && !model.scenarioCount) parts.push(`The Books have no scenario ${model.selected}.`)
	else if (!model.scenarioCount) parts.push('The Books have no custom scenario yet.')
	for (const { tag, scenarios } of model.groups) {
		parts.push(`## ${cell(tag)}`)
		for (const s of scenarios) {
			parts.push(
				`### ${cell(s.title)}: ${passLabel(s.passed)}`,
				[
					`- Scenario: \`${s.id}\``,
					...(s.rule ? [`- Rule: ${cell(s.rule)}`] : []),
					...(s.rationale ? [`- Rationale: ${cell(s.rationale)}`] : []),
					`- Confirmed: ${cell(s.confirmation)}`, `- ${cell(s.revision)}`,
				].join('\n'),
				markdownTable(['Check', 'Kind', 'Severity', 'Expected', 'Actual', 'Result'], s.checks.map((c) => [
					c.label + (c.active ? '' : ' (inactive)'), c.kind, c.severity,
					[...c.expected, ...(c.code ?? [])].join('; '), c.actual.join('; '), passLabel(c.passed),
				])),
			)
			for (const c of s.checks) {
				if (c.violations) {
					const { count: total, rows } = c.violations
					parts.push(
						`Rows outside the rule "${cell(c.label)}"${rows.length < total ? `, the first ${rows.length} of ${total}` : ''}:`,
						markdownTable(['Bank date', 'Description', 'Amount', 'Entry', 'Other side'], rows.map((r) => [r.bankDate, r.description, r.amount, 'Entry ' + r.sequence, r.otherSide])),
					)
				} else if (c.items) {
					const { count: total, rows } = c.items
					parts.push(
						`Flagged items for "${cell(c.label)}"${rows.length < total ? `, the first ${rows.length} of ${total}` : ''}:`,
						markdownTable(['Item key', 'Amount', 'Detail'], rows.map((i) => [i.key, i.amount ?? '', i.detail ?? ''])),
					)
				}
			}
		}
	}
	if (model.history) {
		parts.push(
			'## Revisions',
			markdownTable(['Revision', 'Saved', 'Saved by', 'Change'], model.history.revisions.map((r) => [String(r.revision), minute(r.savedAt), r.savedBy, changedParts(r.changed, r.revision)])),
			'## Recorded runs',
			model.history.runs.length
				? markdownTable(['Run', 'Started by', 'Run by', 'Revision', 'Result'], model.history.runs.map((r) => [
					minute(r.ranAt), startNames[r.startedBy], r.ranBy, String(r.revision),
					r.passed ? 'Pass' : `Fail, ${count(r.failedChecks, 'check', 'checks')}`,
				]))
				: 'No run is recorded.',
		)
	}
	if (model.bundled) parts.push('## Bundled scenarios', bundledNote, bundledScenarios.trim().replace(/^#/gm, '##'))
	return parts.join('\n\n') + '\n'
}

// --- Scenarios browser API ---------------------------------------------------

async function wording(db: D1Database) {
	const config = await getBooksConfig(db)
	const names = new Map(config.accounts.map((a) => [a.id, a.name]))
	return { scale: config.books?.currencyScale ?? 2, accountName: (id: string) => names.get(id) ?? id }
}

type StoredRun = { ranAt: string; startedBy: ScenarioRunStart; ranBy: string | null; revision: number; passed: number; failedChecks: number }
const runView = (run: StoredRun) => ({ ...run, ranBy: run.ranBy ?? 'Unknown access', passed: run.passed === 1 })

export async function readScenarioList(db: D1Database): Promise<{ scenarios: ScenarioRow[] }> {
	const { results } = await db.prepare(`
		SELECT scenario.id, scenario.title, scenario.tags, scenario.revision, scenario.updated_at AS updatedAt,
			json_array_length(scenario.checks) AS checkCount,
			run.ran_at AS ranAt, run.started_by AS startedBy, run.revision AS runRevision, run.passed,
			${grantNameSql('run.ran_by')} AS ranBy,
			(SELECT COUNT(*) FROM json_each(run.results) WHERE json_extract(value, '$.passed') = 0) AS failedChecks
		FROM accounting_scenarios AS scenario
		LEFT JOIN accounting_scenario_runs AS run ON run.id = (SELECT MAX(id) FROM accounting_scenario_runs WHERE scenario_id = scenario.id)
		ORDER BY scenario.id
	`).all<Omit<ScenarioRow, 'tags' | 'lastRun'> & { tags: string } & Partial<Omit<StoredRun, 'revision'>> & { runRevision: number | null }>()
	return {
		scenarios: results.map(({ id, title, tags, revision, updatedAt, checkCount, runRevision, ranAt, startedBy, ranBy, passed, failedChecks }) => ({
			id, title, tags: JSON.parse(tags) as string[], revision, updatedAt, checkCount,
			lastRun: runRevision === null || !ranAt || !startedBy ? null
				: runView({ ranAt, startedBy, ranBy: ranBy ?? null, revision: runRevision, passed: passed ?? 0, failedChecks: failedChecks ?? 0 }),
		})),
	}
}

export async function readScenarioDetail(db: D1Database, id: string): Promise<ScenarioDetail | null> {
	const scenario = await readScenario(db, id)
	if (!scenario) return null
	const [words, history, latest, saved] = await Promise.all([
		wording(db), readScenarioHistory(db, id),
		db.prepare(`
			SELECT ran_at AS ranAt, started_by AS startedBy, revision, passed, results,
				${grantNameSql('run.ran_by')} AS ranBy,
				(SELECT COUNT(*) FROM json_each(run.results) WHERE json_extract(value, '$.passed') = 0) AS failedChecks
			FROM accounting_scenario_runs AS run WHERE scenario_id = ? AND revision = ? ORDER BY id DESC LIMIT 1
		`).bind(id, scenario.revision).first<StoredRun & { results: string }>(),
		db.prepare('SELECT name FROM access_grants WHERE id = ?').bind(scenario.updatedBy).first<{ name: string }>(),
	])
	const results = latest ? JSON.parse(latest.results) as { actual: unknown; passed: boolean; items?: CheckItem[]; active?: boolean }[] : []
	return {
		id: scenario.id, title: scenario.title, rule: scenario.rule ?? null, rationale: scenario.rationale ?? null,
		confirmedBy: scenario.confirmedBy ?? null, confirmedOn: scenario.confirmedOn ?? null,
		tags: scenario.tags, revision: scenario.revision, updatedAt: scenario.updatedAt, updatedBy: saved?.name ?? 'Unknown access',
		checks: scenario.checks.map((c, i) => describeCheck(c, i, results[i] ?? null, words.scale, words.accountName)),
		resultsOf: latest ? runView(latest) : null,
		revisions: history.revisions.map((r) => ({ ...r, changed: r.changed?.map((p) => partNames[p]) ?? null })),
		runs: history.runs,
	}
}

export async function checkScenarios(db: D1Database, id?: string, periodEnd?: string): Promise<ScenarioChecks | null> {
	if (id && !await readScenario(db, id)) return null
	const period = periodEnd ? await resolveScenarioPeriod(db, periodEnd) : undefined
	const [words, { runs, ranAt }] = await Promise.all([wording(db), recordAccountingScenarios(db, 'browser', id ? [id] : undefined, period)])
	return {
		ranAt,
		scenarios: runs.map(({ scenario, passed, results }) => ({
			id: scenario.id, revision: scenario.revision, passed,
			failedChecks: results.filter((r) => !r.passed).length,
			checks: results.map((r, i) => checkRow(r, i, words.scale, words.accountName)),
		})),
	}
}
