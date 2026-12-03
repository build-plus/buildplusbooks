import { useQuery } from '@tanstack/react-query'
import { Lock } from 'lucide-react'
import { RecordDocuments } from '../documents/parts'
import { type EntryDetail, entryQuery } from '../lib/api'
import { type Books, useBooks } from '../lib/books'
import { longDate, plural, timestamp } from '../lib/format'
import { CodingBadges, DetailPanel, Facts, Heading, Section, TextLink } from '../ui/parts'
import { PromptSuggestion } from '../ui/PromptSuggestion'
import { documentHref, documentLabel } from './model'

const entryHref = (id: string) => `/?${new URLSearchParams({ period: 'all', entry: id })}`

/**
 * The details of a Journal Entry beside the sheet: source, poster, lines with coding,
 * matched bank statement rows, and coding change history.
 */
export function EntryPanel({
	entryId, onClose, onPrevious, onNext, next,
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
		<DetailPanel
			label="Journal Entry"
			onPrevious={onPrevious}
			onNext={onNext}
			next={next}
			onClose={onClose}
			loaded={Boolean(record)}
			error={entry.error}
			bar={
				<PromptSuggestion
					context={{
						request: 'Explain this Journal Entry. Summarize the debits and credits and trace its source and any related entries.',
						subject: `${record ? `Journal Entry #${record.sequence}, posted ${record.postingDate}` : 'Journal Entry'}, ID ${JSON.stringify(entryId)}`,
					}}
				/>
			}
		>
			{record ? <EntryBody entry={record} books={books} /> : null}
		</DetailPanel>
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
	const href = documentHref(entry.document)
	const closed = books.isClosed(entry.postingDate)
	return (
		<div className="pb-8">
			<Heading
				kicker={
					<>
						Journal Entry #{entry.sequence}
						{closed ? <span className="flex items-center gap-1">· <Lock className="size-3" /> Closed period</span> : null}
						{entry.reversedByEntryId ? <span>· Reversed</span> : null}
					</>
				}
				title={entry.memo || 'Journal Entry'}
				amount={books.money(debit)}
			/>
			<div className="px-4 pb-5 sm:px-6">
				<Facts
					facts={[
						['Posting date', longDate(entry.postingDate)],
						entry.eventDate && entry.eventDate !== entry.postingDate && ['Event date', longDate(entry.eventDate)],
						['Entry number', `#${entry.sequence}`],
						entry.contactId && ['Contact', <TextLink key="contact" to={`/contacts/${encodeURIComponent(entry.contactId)}`}>{entry.contactName ?? entry.contactId}</TextLink>],
						entry.document && ['Source', href ? <TextLink key="source" to={href}>{documentLabel(entry.document)}</TextLink> : documentLabel(entry.document)],
						entry.reversesEntryId && ['Reverses', <TextLink key="reverses" to={entryHref(entry.reversesEntryId)}>The original entry</TextLink>],
						entry.reversedByEntryId && ['Reversed by', <TextLink key="reversed" to={entryHref(entry.reversedByEntryId)}>Its reversal</TextLink>],
						entry.reclassedBy.length > 0 && [
							'Reclassed by',
							entry.reclassedBy.map((reclass, index) => (
								<span key={reclass.id}>
									{index ? ', ' : null}
									<TextLink to={entryHref(reclass.id)}>Entry {reclass.sequence}</TextLink>
								</span>
							)),
						],
						['Posted by', entry.postedBy.name],
						['Recorded', timestamp(entry.recordedAt, books.books.timeZone)],
					]}
				/>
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
							const lineHref = documentHref(line.document)
							const changes = entry.codingChanges.filter((change) => change.lineId === line.id)
							return (
								<tr key={line.id} className="border-t align-top">
									<td className="py-2 pr-3">
										<TextLink to={`/?${new URLSearchParams({ account: line.accountId, period: 'all', entry: entry.id })}`} className="font-medium no-underline hover:underline">
											{line.accountName}
										</TextLink>
										<CodingBadges books={books} coding={line.coding} />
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
									<td className="tabular-nums py-2 text-right">{amount > 0n ? books.money(amount) : ''}</td>
									<td className="tabular-nums py-2 text-right">{amount < 0n ? books.money(-amount) : ''}</td>
								</tr>
							)
						})}
						<tr className="border-foreground border-t font-medium">
							<td className="py-2">Total</td>
							<td className="tabular-nums py-2 text-right">{books.money(debit)}</td>
							<td className="tabular-nums py-2 text-right">{books.money(credit)}</td>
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
								<span className="tabular-nums shrink-0">{books.money(row.amount)}</span>
							</li>
						))}
					</ul>
				</Section>
			) : null}
			<RecordDocuments documents={entry.documents} />
		</div>
	)
}
