import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FileDown, ListChecks, RefreshCw } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router'
import { checkScenarios, type ScenarioCheckRow, type ScenarioDetail, type ScenarioRow, type ScenarioRunView, scenarioQuery, scenariosQuery } from '../lib/api'
import { useBooks } from '../lib/books'
import { useUrlSearch } from '../lib/hooks'
import { cn, longDate, plural, timestamp } from '../lib/format'
import { ListTable, type ListColumn } from '../lists/DocumentList'
import { Layout } from '../shell/AppShell'
import { TwoColumn } from '../shell/TwoColumn'
import { Facts, PanelBar, PanelLoading, SearchInput, Section, secondaryButton, TextLink } from '../ui/parts'
import { EmptyState, PromptSuggestion } from '../ui/PromptSuggestion'

const START_LABEL: Record<ScenarioRunView['startedBy'], string> = { mcp: 'Scenario tool', close: 'Period close', import: 'Statement import', browser: 'Scenarios page' }

/** The latest recorded run of the current revision of a scenario, or null when no run checked it. */
const currentRun = (row: Pick<ScenarioRow, 'revision' | 'lastRun'>) => (row.lastRun?.revision === row.revision ? row.lastRun : null)

/** A check from this page. Each one is a recorded run, so the list and the details read it again. */
function useCheck() {
	const client = useQueryClient()
	return useMutation({
		mutationFn: ({ id, periodEnd }: { id?: string; periodEnd?: string }) => checkScenarios(id, periodEnd),
		onSuccess: () => Promise.all([client.invalidateQueries({ queryKey: scenariosQuery.queryKey }), client.invalidateQueries({ queryKey: ['scenario'] })]),
	})
}

/**
 * The custom scenarios of the Books: the rulebook of the agent. The list
 * shows the result of the latest recorded run of each scenario, from a
 * scenario tool, a close, an import, or this page, and runs no check. The
 * reader checks each scenario, or one, against the Journal when they ask,
 * and that check is a recorded run of their grant.
 */
export function ScenariosPage() {
	const { id } = useParams()
	const [params] = useSearchParams()
	// The address of the earlier scenarios page, /ledger/scenarios?scenario=<id>.
	const earlier = params.get('scenario')
	if (!id && earlier) return <Navigate to={`/scenarios/${encodeURIComponent(earlier)}`} replace />
	return <Scenarios id={id ?? null} />
}

function Scenarios({ id }: { id: string | null }) {
	const books = useBooks()
	const navigate = useNavigate()
	const list = useQuery(scenariosQuery)
	const detail = useQuery({ ...scenarioQuery(id ?? ''), enabled: Boolean(id) })
	const check = useCheck()
	// The search is in the URL, so "See all" of the search of the Books opens it here.
	const [params, setParams] = useSearchParams()
	const [search, setSearch] = useUrlSearch(params.get('q') ?? '', (next) =>
		setParams((current) => {
			const updated = new URLSearchParams(current)
			if (next) updated.set('q', next)
			else updated.delete('q')
			return updated
		}, { replace: true }),
	)
	const q = search.trim().toLowerCase()
	const suffix = params.size ? `?${params}` : ''
	const [periodEnd, setPeriodEnd] = useState('')
	const activePeriodEnd = /^\d{4}-\d{2}-\d{2}$/.test(periodEnd) ? periodEnd : undefined
	const markdownHref = activePeriodEnd ? `/ledger/scenarios.md?periodEnd=${encodeURIComponent(activePeriodEnd)}` : '/ledger/scenarios.md'

	const rows = useMemo(
		() => (list.data?.scenarios ?? []).filter((row) => !q || [row.title, row.id, ...row.tags].some((text) => text.toLowerCase().includes(q))),
		[list.data, q],
	)
	const go = (rowId: string | null) => navigate(`${rowId ? `/scenarios/${encodeURIComponent(rowId)}` : '/scenarios'}${suffix}`, { replace: Boolean(rowId && id) })
	const index = rows.findIndex((row) => row.id === id)
	const previous = index > 0 ? rows[index - 1]! : null
	const next = index >= 0 ? (rows[index + 1] ?? null) : null

	useEffect(() => {
		if (!id) return
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && !event.defaultPrevented && event.target instanceof Element && !event.target.closest('input, [role="dialog"], [role="menu"]')) go(null)
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	})

	const counts = { pass: 0, fail: 0, none: 0 }
	for (const row of list.data?.scenarios ?? []) {
		const run = currentRun(row)
		counts[!run ? 'none' : run.passed ? 'pass' : 'fail']++
	}
	const checkingAll = check.isPending && check.variables?.id === undefined

	const columns: ListColumn<ScenarioRow>[] = [
		{ id: 'title', label: 'Scenario', width: 'minmax(10rem, 1fr)', render: (row) => <span className="font-medium">{row.title}</span> },
		{ id: 'tag', label: 'Tag', width: 'minmax(6rem, 10rem)', wide: true, render: (row) => (row.tags[0] ? row.tags[0] : <span className="text-muted-foreground">—</span>) },
		{ id: 'checks', label: 'Checks', width: '5rem', align: 'end', wide: true, render: (row) => row.checkCount.toLocaleString() },
		{ id: 'last', label: 'Last checked', width: '16.5rem', wide: true, render: (row) => <LastChecked row={row} timeZone={books.books.timeZone} /> },
		{ id: 'status', label: 'Status', width: '7.5rem', render: (row) => <ScenarioStatus passed={currentRun(row)?.passed ?? null} /> },
	]

	const listView = (
		<div className="flex min-h-0 flex-1 flex-col">
			<SearchInput value={search} onChange={setSearch} label="Search the scenarios" placeholder="Search title, ID, or tag">
				<PromptSuggestion
					variant="icon"
					context={{ request: 'Run my accounting scenarios in Build Plus Books with run_accounting_scenarios. Summarize which pass, and explain what caused each failure.' }}
				/>
			</SearchInput>
			<div className="scroll-thin relative min-h-0 flex-1 overflow-auto [container-type:inline-size]">
				<ListTable label="Scenarios" columns={columns} rows={rows} href={(row) => `/scenarios/${encodeURIComponent(row.id)}${suffix}`} selectedId={id} onMove={(rowId) => (id ? go(rowId) : undefined)} />
				{list.isPending ? (
					<p className="text-muted-foreground px-4 py-8 text-sm sm:px-6">Reading the scenarios…</p>
				) : list.error ? (
					<p role="alert" className="text-destructive px-4 py-8 text-sm sm:px-6">
						{list.error.message}
					</p>
				) : !rows.length ? (
					q ? (
						<EmptyState title="No matching scenarios" description={`No scenario matches “${search.trim()}”.`} context={{ request: 'Find the accounting scenario I’m looking for in Build Plus Books. List the closest matches and describe what each checks.', subject: `Search text ${JSON.stringify(search.trim())}` }} />
					) : (
						<EmptyState
							title="No custom scenarios yet"
							description="Scenarios save accounting decisions and check them against the Books."
							context={{ request: 'Help me define my first accounting scenario in Build Plus Books. Ask which treatment I want to verify and propose a rule and checks for me to confirm before saving it.' }}
						/>
					)
				) : null}
				{list.data?.scenarios.length ? (
					<div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 px-4 py-3 text-xs sm:px-6">
						<span>
							{[plural(list.data.scenarios.length, 'scenario'), counts.pass ? `${counts.pass} pass` : null, counts.fail ? `${counts.fail} fail` : null, counts.none ? `${counts.none} not checked` : null].filter(Boolean).join(' · ')}
						</span>
						{check.isError && check.variables?.id === undefined ? <span role="alert" className="text-destructive">{check.error.message}</span> : null}
						<a href="/ledger/scenarios.md?bundled=1" className="hover:text-foreground ml-auto underline underline-offset-link">
							Markdown with the bundled scenarios
						</a>
					</div>
				) : null}
			</div>
		</div>
	)

	return (
		<Layout
			title="Scenarios"
			titleTo="/scenarios"
			crumbs={id ? [{ label: detail.data?.title ?? rows[index]?.title ?? '…' }] : []}
			actions={
				<>
					<label className="text-muted-foreground flex items-center gap-1.5 text-xs max-sm:hidden" title="Optional period end for review and flux checks">
						<span>Period end</span>
						<input
							type="date"
							value={periodEnd}
							onChange={(event) => setPeriodEnd(event.target.value)}
							aria-label="Period end"
							className="border-thin bg-card text-foreground h-7 rounded-md px-2 text-xs"
						/>
					</label>
					<a href={markdownHref} className={cn(secondaryButton, 'max-sm:hidden')} title="Each scenario with the result of each check now, as a Markdown file">
						<FileDown className="size-3.5" />
						Markdown
					</a>
					<button type="button" className={secondaryButton} disabled={check.isPending || !list.data?.scenarios.length} onClick={() => check.mutate({ periodEnd: activePeriodEnd })}>
						<ListChecks className={cn('size-3.5', checkingAll && 'animate-pulse')} />
						{checkingAll ? 'Checking…' : 'Check all'}
					</button>
				</>
			}
		>
			<TwoColumn
				layoutKey="scenarios"
				list={listView}
				onBack={() => go(null)}
				backLabel="Scenarios"
				detail={
					id ? (
						<aside aria-label="Scenario" className="flex min-h-0 flex-1 flex-col">
							<div className="scroll-thin relative min-h-0 flex-1 overflow-y-auto">
								<PanelBar onClose={() => go(null)} onPrevious={previous ? () => go(previous.id) : null} onNext={next ? () => go(next.id) : null} next={next?.title ?? null}>
									<PromptSuggestion
										variant="icon"
										context={{
											request: 'Review this accounting scenario in Build Plus Books. Explain the rule, run it with run_accounting_scenarios, and explain what caused any failure.',
											subject: `Scenario ID ${JSON.stringify(id)}${detail.data ? `, ${detail.data.title}, revision ${detail.data.revision}` : ''}`,
										}}
									/>
								</PanelBar>
								{detail.data ? (
									<Details scenario={detail.data} checking={check.isPending && check.variables?.id === id} checkError={check.isError && check.variables?.id === id ? check.error : null} onCheck={() => check.mutate({ id, periodEnd: activePeriodEnd })} />
								) : (
									<PanelLoading error={detail.error} />
								)}
							</div>
						</aside>
					) : null
				}
			/>
		</Layout>
	)
}

function LastChecked({ row, timeZone }: { row: ScenarioRow; timeZone: string }) {
	const run = currentRun(row)
	if (run) return <span title={`${START_LABEL[run.startedBy]} by ${run.ranBy}`}>{timestamp(run.ranAt, timeZone)} · {START_LABEL[run.startedBy]}</span>
	return <span className="text-muted-foreground">{row.lastRun ? `Revision ${row.lastRun.revision} only` : 'Never'}</span>
}

const STATUS = {
	pass: { label: 'Pass', className: 'bg-foreground text-card border-foreground' },
	fail: { label: 'Fail', className: 'border-destructive text-destructive' },
	none: { label: 'Not checked', className: 'border-style-dashed text-muted-foreground' },
}

/** Whether a scenario, or one of its checks, passed, failed, or has no result. */
function ScenarioStatus({ passed }: { passed: boolean | null }) {
	const { label, className } = STATUS[passed === null ? 'none' : passed ? 'pass' : 'fail']
	return <span className={cn('inline-flex h-5 items-center rounded-pill border-thin px-2 text-caption leading-single font-medium whitespace-nowrap', className)}>{label}</span>
}

const entryHref = (entryId: string) => `/?${new URLSearchParams({ period: 'all', entry: entryId })}`

function Details({ scenario, checking, checkError, onCheck }: { scenario: ScenarioDetail; checking: boolean; checkError: Error | null; onCheck: () => void }) {
	const books = useBooks()
	const time = (value: string) => timestamp(value, books.books.timeZone)
	const { checks, resultsOf: run } = scenario
	const passed = run ? run.passed : null
	const passing = checks.filter((item) => item.passed).length
	const facts: [string, ReactNode][] = [
		...(scenario.rule ? ([['Rule', scenario.rule]] as [string, ReactNode][]) : []),
		...(scenario.rationale ? ([['Rationale', scenario.rationale]] as [string, ReactNode][]) : []),
		['Confirmed', scenario.confirmedBy && scenario.confirmedOn ? `${scenario.confirmedBy} on ${longDate(scenario.confirmedOn)}` : 'No confirmation is recorded'],
		['Revision', `${scenario.revision}, saved by ${scenario.updatedBy} on ${time(scenario.updatedAt)}`],
		...(scenario.tags.length ? ([['Tags', scenario.tags.join(', ')]] as [string, ReactNode][]) : []),
		['ID', <span key="id" className="font-mono text-xs">{scenario.id}</span>],
	]
	return (
		<div className="pb-8">
			<div className="px-4 pt-5 pb-5 sm:px-6">
				<p className="text-muted-foreground flex items-center gap-2 text-xs">
					Scenario
					<ScenarioStatus passed={passed} />
				</p>
				<h2 className="mt-1 text-lg leading-snug font-semibold break-words">{scenario.title}</h2>
			</div>
			<div className="px-4 pb-5 sm:px-6">
				<Facts facts={facts} />
			</div>
			<Section title="Checks" aside={passed === null ? plural(checks.length, 'check') : `${passing} of ${plural(checks.length, 'check')} pass`}>
				<div className="mb-4 flex items-center gap-3">
					<p className="text-muted-foreground min-w-0 flex-1 text-xs" role="status">
						{checkError ? (
							<span className="text-destructive">{checkError.message}</span>
						) : run ? (
							`The results of the run of ${time(run.ranAt)}: ${START_LABEL[run.startedBy].toLowerCase()}, by ${run.ranBy}.`
						) : (
							`No recorded run has checked revision ${scenario.revision}. Check it now to see the results.`
						)}
					</p>
					<button type="button" className={cn(secondaryButton, 'shrink-0')} disabled={checking} onClick={onCheck}>
						<RefreshCw className={cn('size-3.5', checking && 'animate-spin motion-reduce:animate-none')} />
						{checking ? 'Checking…' : 'Check now'}
					</button>
				</div>
				<ul className="divide-y-thin rounded-md border-thin text-detail">
					{checks.map((item, position) => (
						<CheckItem key={position} check={item} />
					))}
				</ul>
			</Section>
			<Section title="Revisions" aside={plural(scenario.revisions.length, 'revision')}>
				<ul className="divide-y-thin rounded-md border-thin text-detail">
					{scenario.revisions.map((revision) => (
						<li key={revision.revision} className="flex items-baseline gap-3 px-3 py-2">
							<span className="tabular text-muted-foreground w-6 shrink-0">{revision.revision}</span>
							<span className="min-w-0 flex-1">
								<span className="block break-words">
									{revision.changed === null
										? revision.revision === 1
											? 'First revision'
											: 'Earlier revisions are in the change log'
										: revision.changed.length
											? `Changed the ${revision.changed.join(', ')}`
											: 'No change'}
								</span>
								<span className="text-muted-foreground block text-xs break-words">
									{revision.savedBy} · {time(revision.savedAt)}
								</span>
							</span>
						</li>
					))}
				</ul>
			</Section>
			<Section title="Recorded runs" aside={scenario.runs.length ? `Latest ${scenario.runs.length}` : undefined}>
				{scenario.runs.length ? (
					<>
						<ul className="divide-y-thin rounded-md border-thin text-detail">
							{scenario.runs.map((run, position) => (
								<li key={position} className="flex items-center gap-3 px-3 py-2">
									<span className="min-w-0 flex-1">
										<span className="block break-words">{START_LABEL[run.startedBy]}</span>
										<span className="text-muted-foreground block text-xs break-words">
											{run.ranBy} · {time(run.ranAt)}
											{run.revision === scenario.revision ? null : ` · Revision ${run.revision}`}
										</span>
									</span>
									<ScenarioStatus passed={run.passed} />
								</li>
							))}
						</ul>
						<p className="text-muted-foreground mt-2 text-xs">Runs of a scenario tool, a close, a statement import, or a check on this page.</p>
					</>
				) : (
					<EmptyState
						title="No recorded runs yet"
						description="A run is recorded when you check the scenario here, an agent runs it, or a close or a statement import checks it."
						context={{ request: 'Run this accounting scenario in Build Plus Books and explain what its checks found.', subject: `Scenario ID ${JSON.stringify(scenario.id)}` }}
					/>
				)}
			</Section>
		</div>
	)
}

const SEVERITY_LABEL: Record<ScenarioCheckRow['severity'], string> = { blocking: 'Blocking', review: 'Review', info: 'Info' }

function CheckItem({ check }: { check: ScenarioCheckRow }) {
	return (
		<li className="px-3 py-2.5">
			<div className="flex items-start gap-3">
				<div className="min-w-0 flex-1">
					<p className="font-medium break-words">{check.label}</p>
					<p className="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
						<span>{check.kind}</span>
						<span>· {SEVERITY_LABEL[check.severity]}</span>
						<span className="font-mono">{check.key}</span>
						{!check.active ? <span>· Inactive</span> : null}
						{check.entryId ? (
							<>
								{' · '}
								<TextLink to={entryHref(check.entryId)}>Open the entry</TextLink>
							</>
						) : null}
					</p>
				</div>
				<ScenarioStatus passed={check.passed} />
			</div>
			<dl className="tabular mt-2 grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-1 text-xs">
				<dt className="text-muted-foreground">Expected</dt>
				<dd className="min-w-0 break-words">{lines(check.expected)}</dd>
				{check.code ? (
					<>
						<dt className="text-muted-foreground">Code</dt>
						<dd className="min-w-0 break-words">{lines(check.code)}</dd>
					</>
				) : null}
				{check.actual ? (
					<>
						<dt className="text-muted-foreground">Actual</dt>
						<dd className={cn('min-w-0 break-words', check.passed === false && 'text-destructive')}>{lines(check.actual)}</dd>
					</>
				) : null}
			</dl>
			{check.violations ? (
				<div className="mt-3">
					<p className="text-xs font-medium">
						Rows outside the rule{check.violations.rows.length < check.violations.count ? `, the first ${check.violations.rows.length} of ${check.violations.count}` : ''}
					</p>
					<ul className="divide-y-thin mt-1.5 rounded-md border-thin text-xs">
						{check.violations.rows.map((row, position) => (
							<li key={position} className="flex items-baseline gap-3 px-2.5 py-1.5">
								<span className="text-muted-foreground tabular shrink-0">{row.bankDate}</span>
								<span className="min-w-0 flex-1">
									<span className="block truncate">{row.description}</span>
									<span className="text-muted-foreground block truncate">Other side: {row.otherSide}</span>
								</span>
								<span className="tabular shrink-0">{row.amount}</span>
								<TextLink to={entryHref(row.entryId)} className="shrink-0">
									#{row.sequence}
								</TextLink>
							</li>
						))}
					</ul>
				</div>
			) : null}
			{!check.violations && check.items ? (
				<div className="mt-3">
					<p className="text-xs font-medium">
						Flagged items{check.items.rows.length < check.items.count ? `, the first ${check.items.rows.length} of ${check.items.count}` : ''}
					</p>
					<ul className="divide-y-thin mt-1.5 rounded-md border-thin text-xs">
						{check.items.rows.map((item) => (
							<li key={item.key} className="flex items-baseline gap-3 px-2.5 py-1.5">
								<span className="min-w-0 flex-1">
									<span className="block font-mono break-all">{item.key}</span>
									{item.detail ? <span className="text-muted-foreground block break-words">{item.detail}</span> : null}
								</span>
								{item.amount ? <span className="tabular shrink-0">{item.amount}</span> : null}
								{item.entryId ? (
									<TextLink to={entryHref(item.entryId)} className="shrink-0">
										Open
									</TextLink>
								) : null}
							</li>
						))}
					</ul>
				</div>
			) : null}
		</li>
	)
}

const lines = (values: string[]) =>
	values.map((value, position) => (
		<span key={position} className="block">
			{value}
		</span>
	))
