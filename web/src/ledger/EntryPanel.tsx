import { useQuery } from '@tanstack/react-query'
import { Lock } from 'lucide-react'
import { RecordDocuments } from '../documents/parts'
import { type EntryDetail, entryQuery } from '../lib/api'
import { type Books, useBooks } from '../lib/books'
import { longDate, plural, timestamp } from '../lib/format'
import { Facts, PanelBar, PanelLoading, Section, TextLink } from '../ui/parts'
import { PromptSuggestion } from '../ui/PromptSuggestion'
import { documentHref, documentLabel } from './model'

const entryHref = (id: string) => `/?${new URLSearchParams({ period: 'all', entry: id })}`

/**
 * The details of a Journal Entry beside the sheet: what it is, where it came
 * from, who posted it, each Journal Line with its coding, the bank statement
 * rows that it matches, and each change of its coding.
 */
export function EntryPanel({
	entryId,
	onClose,
	onPrevious,
	onNext,
	next,
}: {
	entryId: string
	onClose: () => void
	onPrevious: (() => void) | null
	onNext: (() => void) | null
	next: string | null
}) {
	const books = useBooks()
	const entry = useQuery(entryQuery(entryId))
	const record = entry.data
	return (
		<aside aria-label="Journal Entry" className="flex min-h-0 flex-1 flex-col">
			<div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
				<PanelBar onPrevious={onPrevious} onNext={onNext} next={next} onClose={onClose}>
					<PromptSuggestion
						variant="icon"
						context={{
							request: 'Explain this Journal Entry. Summarize the debits and credits and trace its source and any related entries.',
							subject: `${record ? `Journal Entry #${record.sequence}, posted ${record.postingDate}` : 'Journal Entry'}, ID ${JSON.stringify(entryId)}`,
						}}
					/>
				</PanelBar>
				{record ? <EntryBody entry={record} books={books} /> : <PanelLoading error={entry.error} />}
			</div>
		</aside>
	)
}

function EntryBody({ entry, books }: { entry: EntryDetail; books: Books }) {
	let debit = 0n
	let credit = 0n
	for (const line of entry.lines) {
		const amount = BigInt(line.amount)
		if (amount > 0n) debit += amount
		else credit -= amount
	}
	const changesOf = (lineId: string) => entry.codingChanges.filter((change) => change.lineId === lineId)
	const href = documentHref(entry.document)
	const closed = books.isClosed(entry.postingDate)
	const facts: [string, React.ReactNode][] = [
		['Posting date', longDate(entry.postingDate)],
		...(entry.eventDate && entry.eventDate !== entry.postingDate ? ([['Event date', longDate(entry.eventDate)]] as [string, React.ReactNode][]) : []),
		['Entry number', `#${entry.sequence}`],
		...(entry.contactId
			? ([['Contact', <TextLink key="contact" to={`/contacts/${encodeURIComponent(entry.contactId)}`}>{entry.contactName ?? entry.contactId}</TextLink>]] as [string, React.ReactNode][])
			: []),
		...(entry.document
			? ([['Source', href ? <TextLink key="source" to={href}>{documentLabel(entry.document)}</TextLink> : documentLabel(entry.document)]] as [string, React.ReactNode][])
			: []),
		...(entry.reversesEntryId ? ([['Reverses', <TextLink key="reverses" to={entryHref(entry.reversesEntryId)}>The original entry</TextLink>]] as [string, React.ReactNode][]) : []),
		...(entry.reversedByEntryId ? ([['Reversed by', <TextLink key="reversed" to={entryHref(entry.reversedByEntryId)}>Its reversal</TextLink>]] as [string, React.ReactNode][]) : []),
		...(entry.reclassedBy.length
			? ([['Reclassed by', entry.reclassedBy.map((reclass, index) => (
				<span key={reclass.id}>
					{index ? ', ' : null}
					<TextLink to={entryHref(reclass.id)}>Entry {reclass.sequence}</TextLink>
				</span>
			))]] as [string, React.ReactNode][])
			: []),
		['Posted by', entry.postedBy.name],
		['Recorded', timestamp(entry.recordedAt, books.books.timeZone)],
	]
	return (
		<div className="pb-8">
			<div className="flex items-start gap-4 px-4 pt-5 pb-5 sm:px-6">
				<div className="min-w-0 flex-1">
					<p className="text-muted-foreground flex items-center gap-1.5 text-xs">
						Journal Entry #{entry.sequence}
						{closed ? (
							<span className="flex items-center gap-1">
								· <Lock className="size-3" /> Closed period
							</span>
						) : null}
						{entry.reversedByEntryId ? <span>· Reversed</span> : null}
					</p>
					<h2 className="mt-1 text-lg leading-snug font-semibold break-words">{entry.memo || 'Journal Entry'}</h2>
				</div>
				<p className="tabular shrink-0 pt-4 text-lg font-semibold">{books.money(debit)}</p>
			</div>
			<div className="px-4 pb-5 sm:px-6">
				<Facts facts={facts} />
			</div>
			<Section title="Journal Lines" aside={plural(entry.lines.length, 'line')}>
				<table className="w-full table-fixed text-detail">
					<thead>
						<tr className="text-muted-foreground text-xs">
							<th className="pb-1.5 text-left font-medium">Account</th>
							<th className="w-28 pb-1.5 text-right font-medium">Debit</th>
							<th className="w-28 pb-1.5 text-right font-medium">Credit</th>
						</tr>
					</thead>
					<tbody>
						{entry.lines.map((line) => {
							const amount = BigInt(line.amount)
							const coding = Object.entries(line.coding)
							const lineHref = documentHref(line.document)
							const changes = changesOf(line.id)
							return (
								<tr key={line.id} className="border-t-thin align-top">
									<td className="py-2 pr-3">
										<TextLink to={`/?${new URLSearchParams({ account: line.accountId, period: 'all', entry: entry.id })}`} className="font-medium no-underline hover:underline">
											{line.accountName}
										</TextLink>
										{coding.length ? (
											<span className="mt-1 flex flex-wrap gap-1">
												{coding.map(([dimension, value]) => (
													<span key={dimension} className="bg-muted inline-flex max-w-full items-center gap-1 truncate rounded-sm px-1.5 py-0.5 text-caption">
														<span className="text-muted-foreground">{books.dimensionName(dimension)}</span>
														{value}
													</span>
												))}
											</span>
										) : null}
										{line.document && line.document.kind !== entry.document?.kind ? (
											<span className="text-muted-foreground mt-1 block text-xs">
												{lineHref ? <TextLink to={lineHref}>{documentLabel(line.document)}</TextLink> : documentLabel(line.document)}
											</span>
										) : null}
										{changes.map((change, index) => (
											<span key={index} className="text-muted-foreground mt-1 block text-xs">
												{books.dimensionName(change.dimensionId)} changed from {change.previousValue ?? 'none'} to {change.value ?? 'none'} by {change.changedBy},{' '}
												{timestamp(change.changedAt, books.books.timeZone)}.
											</span>
										))}
									</td>
									<td className="tabular py-2 text-right">{amount > 0n ? books.money(amount) : ''}</td>
									<td className="tabular py-2 text-right">{amount < 0n ? books.money(-amount) : ''}</td>
								</tr>
							)
						})}
						<tr className="border-foreground border-t-thin font-medium">
							<td className="py-2">Total</td>
							<td className="tabular py-2 text-right">{books.money(debit)}</td>
							<td className="tabular py-2 text-right">{books.money(credit)}</td>
						</tr>
					</tbody>
				</table>
			</Section>
			{entry.statementRows.length ? (
				<Section title="Bank statement" aside={plural(entry.statementRows.length, 'row')}>
					<ul className="flex flex-col gap-3 text-detail">
						{entry.statementRows.map((row) => (
							<li key={`${row.fileFingerprint}:${row.rowNumber}`} className="flex items-start gap-4">
								<div className="min-w-0 flex-1">
									<p className="break-words">{row.description}</p>
									<p className="text-muted-foreground text-xs">
										{row.accountName} · {longDate(row.bankDate)}{row.postDate && row.postDate !== row.bankDate ? ` · Posted ${longDate(row.postDate)}` : ''} · Row {row.rowNumber} of file <code className="font-mono">{row.fileFingerprint.slice(0, 12)}</code> · Matched by {row.linkedBy}
										{row.ruleScenarioId && row.ruleKey ? ` · Rule ${row.ruleScenarioId}/${row.ruleKey} (rev ${row.ruleRevision})` : row.codingTier ? ` · Tier ${row.codingTier}` : ''}
									</p>
								</div>
								<span className="tabular shrink-0">{books.money(row.amount)}</span>
							</li>
						))}
					</ul>
				</Section>
			) : null}
			<RecordDocuments documents={entry.documents} />
		</div>
	)
}
