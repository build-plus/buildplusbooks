import type { ReactNode } from 'react'
import { RecordDocuments } from '../documents/parts'
import type { Application, BillDetail, BillRow, ContactDetail, ContactRow, InvoiceDetail, InvoiceRow, RecordChange } from '../lib/api'
import { type Books, useBooks } from '../lib/books'
import { longDate, plural, shortDate, timestamp } from '../lib/format'
import { CodingBadges, Facts, Heading, Section, StatusPill, TextLink } from '../ui/parts'
import { EmptyState } from '../ui/PromptSuggestion'
import { DocumentList, type ListColumn } from './DocumentList'

const entryHref = (id: string) => `/?${new URLSearchParams({ period: 'all', entry: id })}`
const contactHref = (id: string) => `/contacts/${encodeURIComponent(id)}`
const muted = (text: string | null | undefined) => (text ? text : <span className="text-muted-foreground">—</span>)
const documentSubject = (kind: 'Invoice' | 'Bill', { id, number }: { id: string; number: string }, date: string) =>
	`${kind} ${JSON.stringify(number)}, dated ${date}, ID ${JSON.stringify(id)}`

type TradeRow = InvoiceRow | BillRow
type TradeDetail = InvoiceDetail | BillDetail
const docDate = (doc: TradeRow | TradeDetail) => ('issueDate' in doc ? doc.issueDate : doc.billDate)

function tradeColumns<Row extends TradeRow>(books: Books, partyLabel: string, dateLabel: string): ListColumn<Row>[] {
	return [
		{ id: 'number', label: 'Number', width: '7rem', render: (row) => <span className="font-medium">{row.number}</span> },
		{ id: 'party', label: partyLabel, width: 'minmax(8rem, 1fr)', render: (row) => row.contactName },
		{ id: 'date', label: dateLabel, width: '7.5rem', wide: true, render: (row) => shortDate(docDate(row)) },
		{ id: 'due', label: 'Due', width: '7.5rem', wide: true, render: (row) => (row.dueDate ? shortDate(row.dueDate) : muted(null)) },
		{ id: 'status', label: 'Status', width: '6rem', render: (row) => <StatusPill status={row.status} settlement={row.settlement} /> },
		{ id: 'total', label: 'Total', width: '7.5rem', align: 'end', wide: true, render: (row) => books.money(row.total) },
		{ id: 'due-amount', label: 'Balance due', width: '7.5rem', align: 'end', render: (row) => (row.balanceDue === null ? muted(null) : books.money(row.balanceDue)) },
	]
}

export function InvoicesPage() {
	const books = useBooks()
	return (
		<DocumentList
			kind="invoices"
			title="Invoices"
			path="/invoices"
			noun={['Invoice', 'Invoices']}
			placeholder="Search number, customer, line, or amount"
			columns={tradeColumns<InvoiceRow>(books, 'Customer', 'Issued')}
			rowLabel={(row) => `${row.number}, ${row.contactName}, ${books.money(row.total)}`}
			detailLabel={(invoice) => `Invoice ${invoice.number}`}
			renderDetail={(invoice) => <TradeDocDetails doc={invoice} books={books} />}
			listPrompt="Review my customer invoices. Summarize outstanding balances, overdue invoices, and drafts that need attention."
			detailPrompt={(invoice) => ({
				request: invoice.status === 'draft'
					? 'Review this draft invoice. Summarize its lines and tax, then tell me what to check before issuing it.'
					: 'Explain the status and balance of this invoice. Trace its postings and any payments, credits, or write-offs.',
				subject: documentSubject('Invoice', invoice, invoice.issueDate),
			})}
			empty={{
				title: 'No invoices yet',
				context: { request: 'Help me draft my first customer invoice in Build Plus Books. Ask for the customer, line items, and due date, then show me the draft for review.' },
			}}
		/>
	)
}

export function PayablesPage() {
	const books = useBooks()
	return (
		<DocumentList
			kind="bills"
			title="Payables"
			path="/payables"
			noun={['Bill', 'Bills']}
			placeholder="Search number, supplier, line, or amount"
			columns={tradeColumns<BillRow>(books, 'Supplier', 'Bill date')}
			rowLabel={(row) => `${row.number}, ${row.contactName}, ${books.money(row.total)}`}
			detailLabel={(bill) => `Bill ${bill.number}`}
			renderDetail={(bill) => <TradeDocDetails doc={bill} books={books} />}
			listPrompt="Review my supplier bills. Summarize outstanding balances, upcoming payments, and drafts that need attention."
			detailPrompt={(bill) => ({
				request: bill.status === 'draft'
					? 'Review this draft supplier bill. Summarize its lines and accounts, then tell me what to check before approving it.'
					: 'Explain the status and balance of this supplier bill. Trace its approval and any payment or reversal entries.',
				subject: documentSubject('Bill', bill, bill.billDate),
			})}
			empty={{
				title: 'No supplier bills yet',
				context: { request: 'Help me draft my first supplier bill in Build Plus Books. Ask for the supplier and bill details, then show me the proposed accounts and amounts for review.' },
			}}
		/>
	)
}

export function ContactsPage() {
	const books = useBooks()
	const columns: ListColumn<ContactRow>[] = [
		{ id: 'name', label: 'Name', width: 'minmax(9rem, 1fr)', render: (row) => <span className="font-medium">{row.name}</span> },
		{ id: 'business', label: 'Business', width: 'minmax(8rem, 1fr)', wide: true, render: (row) => muted(row.businessName) },
		{ id: 'email', label: 'Email', width: 'minmax(10rem, 1fr)', wide: true, render: (row) => muted(row.email) },
		{ id: 'documents', label: 'Documents', width: '9rem', align: 'end', render: (row) => <span className="text-muted-foreground">{documentCount(row)}</span> },
	]
	return (
		<DocumentList
			kind="contacts"
			title="Contacts"
			path="/contacts"
			noun={['Contact', 'Contacts']}
			placeholder="Search name, business, or email"
			columns={columns}
			rowLabel={(row) => row.name}
			detailLabel={(contact) => contact.name}
			renderDetail={(contact) => <ContactDetails contact={contact} books={books} />}
			listPrompt="Review my contacts. Identify apparent duplicates and summarize open invoices and bills by contact."
			detailPrompt={(contact) => ({
				request: 'Review this contact in Build Plus Books. Summarize its invoices, bills, and open balances, and explain any recent changes.',
				subject: `Contact ID ${JSON.stringify(contact.id)}`,
			})}
			empty={{
				title: 'No contacts yet',
				context: { request: 'Help me add a customer or supplier to Build Plus Books. Ask for the details you need, then show me the contact before saving it.' },
			}}
		/>
	)
}

function documentCount(row: ContactRow) {
	const parts = [row.invoiceCount ? plural(row.invoiceCount, 'Invoice') : null, row.billCount ? plural(row.billCount, 'Bill') : null].filter(Boolean)
	return parts.length ? parts.join(', ') : '—'
}

const APPLICATION_LABELS: Record<string, string> = {
	invoice_payment: 'Payment',
	invoice_credit: 'Credit',
	invoice_write_off: 'Write-off',
	bill_payment: 'Payment',
	reversal: 'Reversal',
	bank_csv: 'Bank statement',
}

/** The entries of the Journal that a document posted: its own entry, each payment, credit, or write-off, and its void. */
function InTheBooks({ books, journalEntryId, voidJournalEntryId, applications, posted, subject }: { books: Books; journalEntryId: string | null; voidJournalEntryId: string | null; applications: Application[]; posted: string; subject: string }) {
	if (!journalEntryId) return (
		<Section title="In the books">
			<EmptyState
				title="No entries posted yet"
				description="Drafts stay out of the Journal."
				context={{ request: 'Show me the Journal Entry this draft would create and explain how to post it once I approve.', subject }}
			/>
		</Section>
	)
	return (
		<Section title="In the books" aside={plural(1 + applications.length + (voidJournalEntryId ? 1 : 0), 'entry', 'entries')}>
			<ul className="divide-y rounded-md border text-detail">
				<li className="flex items-center gap-3 px-3 py-2">
					<TextLink to={entryHref(journalEntryId)} className="flex-1">{posted}</TextLink>
				</li>
				{applications.map((application) => (
					<li key={application.entryId} className="flex items-center gap-3 px-3 py-2">
						<TextLink to={entryHref(application.entryId)} className="min-w-0 flex-1 truncate">
							{APPLICATION_LABELS[application.type ?? ''] ?? 'Entry'} #{application.sequence}
						</TextLink>
						<span className="text-muted-foreground shrink-0">{shortDate(application.postingDate)}</span>
						<span className="tabular-nums w-24 shrink-0 text-right">{books.money(application.amount)}</span>
					</li>
				))}
				{voidJournalEntryId ? (
					<li className="flex items-center gap-3 px-3 py-2">
						<TextLink to={entryHref(voidJournalEntryId)}>Void</TextLink>
					</li>
				) : null}
			</ul>
		</Section>
	)
}

const FIELD_LABELS: Record<string, string> = { contactId: 'contact', taxId: 'tax number', tax: 'tax details' }
const STATUS_LABELS: Record<string, string> = { issued: 'Issued', approved: 'Approved', void: 'Voided' }

/** What a change did, in words: created, issued, or the fields it changed. */
function changeLabel(change: RecordChange) {
	if (change.action === 'create') return 'Created'
	const status = change.after?.status
	if (typeof status === 'string' && STATUS_LABELS[status]) return STATUS_LABELS[status]
	const fields = Object.keys(change.after ?? change.before ?? {})
		.filter((field) => field !== 'revision')
		.map((field) => FIELD_LABELS[field] ?? field.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`))
	return fields.length ? `Changed ${fields.join(', ')}` : 'Saved with no change'
}

/** Each change to a Contact or a document outside the Journal, and who made it. */
function History({ books, changes }: { books: Books; changes: RecordChange[] }) {
	if (!changes.length) return null
	return (
		<Section title="History" aside={plural(changes.length, 'change')}>
			<ul className="divide-y rounded-md border text-detail">
				{changes.map((change) => (
					<li key={change.id} className="flex items-baseline gap-3 px-3 py-2">
						<span className="min-w-0 flex-1 break-words">{changeLabel(change)}</span>
						<span className="text-muted-foreground shrink-0 text-right">
							{change.changedBy.name} · {timestamp(change.changedAt, books.books.timeZone)}
						</span>
					</li>
				))}
			</ul>
		</Section>
	)
}

function TradeDocDetails({ doc, books }: { doc: TradeDetail; books: Books }) {
	const isInvoice = 'issueDate' in doc
	const kind = isInvoice ? 'Invoice' : 'Bill'
	const date = docDate(doc)
	return (
		<div className="pb-8">
			<Heading kicker={kind} status={<StatusPill status={doc.status} settlement={doc.settlement} />} title={doc.number} amount={books.money(doc.total)} />
			<div className="px-4 pb-5 sm:px-6">
				<Facts
					facts={[
						[isInvoice ? 'Customer' : 'Supplier', <TextLink key="party" to={contactHref(doc.contactId)}>{doc.contactName}</TextLink>],
						[isInvoice ? 'Issued' : 'Bill date', longDate(date)],
						['Due', doc.dueDate ? longDate(doc.dueDate) : '—'],
						['Balance due', doc.balanceDue === null ? (isInvoice ? 'Not issued' : 'Not approved') : books.money(doc.balanceDue)],
					]}
				/>
			</div>
			<Section title="Lines" aside={plural(doc.lines.length, 'line')}>
				<table className="w-full table-fixed text-detail">
					<thead>
						<tr className="text-muted-foreground text-xs">
							<th className="pb-1.5 text-left font-medium">Description</th>
							{isInvoice ? <th className="w-24 pb-1.5 text-right font-medium">Tax</th> : null}
							<th className="w-28 pb-1.5 text-right font-medium">Amount</th>
						</tr>
					</thead>
					<tbody>
						{doc.lines.map((line) => (
							<tr key={line.id} className="border-t align-top">
								<td className="py-2 pr-3">
									<span className="block break-words">{line.description}</span>
									<span className="text-muted-foreground block text-xs">
										{line.quantity} × {books.money(line.unitPrice)} · {books.accountName(line.accountId)}
									</span>
									<CodingBadges books={books} coding={line.coding} />
								</td>
								{'taxAmount' in line ? (
									<>
										<td className="tabular-nums py-2 text-right">{line.taxAmount === '0' ? '' : books.money(line.taxAmount)}</td>
										<td className="tabular-nums py-2 text-right">{books.money(line.netAmount)}</td>
									</>
								) : (
									<td className="tabular-nums py-2 text-right">{books.money(line.amount)}</td>
								)}
							</tr>
						))}
						{!isInvoice ? (
							<tr className="border-foreground border-t font-medium">
								<td className="py-2">Total</td>
								<td className="tabular-nums py-2 text-right">{books.money(doc.total)}</td>
							</tr>
						) : null}
					</tbody>
				</table>
				{isInvoice ? (
					<dl className="tabular-nums mt-2 ml-auto grid w-64 grid-cols-[1fr_auto] gap-x-6 gap-y-1 border-t pt-2 text-detail">
						<dt className="text-muted-foreground">Subtotal</dt>
						<dd className="text-right">{books.money(doc.subtotal)}</dd>
						<dt className="text-muted-foreground">Tax</dt>
						<dd className="text-right">{books.money(doc.taxTotal)}</dd>
						<dt className="font-medium">Total</dt>
						<dd className="text-right font-medium">{books.money(doc.total)}</dd>
						{doc.balanceDue !== null ? (
							<>
								<dt className="font-medium">Balance due</dt>
								<dd className="text-right font-medium">{books.money(doc.balanceDue)}</dd>
							</>
						) : null}
					</dl>
				) : null}
			</Section>
			<InTheBooks
				books={books}
				journalEntryId={doc.journalEntryId}
				voidJournalEntryId={doc.voidJournalEntryId}
				applications={doc.applications}
				posted={`${isInvoice ? 'Issue' : 'Approval'}, ${longDate(date)}`}
				subject={documentSubject(kind, doc, date)}
			/>
			<RecordDocuments documents={doc.documents} />
			<History books={books} changes={doc.changes} />
		</div>
	)
}

function ContactDetails({ contact, books }: { contact: ContactDetail; books: Books }) {
	const address = contact.billingAddress
		? [
				contact.billingAddress.line1,
				contact.billingAddress.line2,
				[contact.billingAddress.city, contact.billingAddress.region, contact.billingAddress.postalCode].filter(Boolean).join(' '),
				contact.billingAddress.country,
			].filter(Boolean).join(', ')
		: null
	return (
		<div className="pb-8">
			<Heading kicker="Contact" title={contact.name} />
			<div className="px-4 pb-5 sm:px-6">
				<Facts
					facts={[
						contact.businessName && ['Business', contact.businessName],
						contact.email && ['Email', <a key="email" href={`mailto:${contact.email}`} className="underline underline-offset-link">{contact.email}</a>],
						contact.phone && ['Phone', contact.phone],
						address && ['Billing address', address],
						contact.maskedTaxId && ['Tax number', <span key="tax" className="font-mono">{contact.maskedTaxId}</span>],
						contact.invoiceCount > 0 && ['Open on Invoices', books.money(contact.receivable)],
						contact.billCount > 0 && ['Open on Bills', books.money(contact.payable)],
						[
							'Journal Entries',
							contact.entryCount ? (
								<TextLink key="entries" to={`/?${new URLSearchParams({ period: 'all', q: contact.name })}`}>
									{plural(contact.entryCount, 'entry', 'entries')}
								</TextLink>
							) : 'None',
						],
					]}
				/>
			</div>
			<DocumentLinks title="Invoices" books={books} count={contact.invoiceCount} rows={contact.invoices.map((row) => ({ id: row.id, href: `/invoices/${encodeURIComponent(row.id)}`, number: row.number, date: row.issueDate, status: row.status, settlement: row.settlement, total: row.total }))} />
			<DocumentLinks title="Bills" books={books} count={contact.billCount} rows={contact.bills.map((row) => ({ id: row.id, href: `/payables/${encodeURIComponent(row.id)}`, number: row.number, date: row.billDate, status: row.status, settlement: row.settlement, total: row.total }))} />
			<History books={books} changes={contact.changes} />
		</div>
	)
}

function DocumentLinks({ title, books, count, rows }: { title: string; books: Books; count: number; rows: { id: string; href: string; number: string; date: string; status: string; settlement: InvoiceRow['settlement']; total: string }[] }) {
	if (!rows.length) return null
	return (
		<Section title={title} aside={rows.length < count ? `Latest ${rows.length} of ${count}` : String(count)}>
			<ul className="divide-y rounded-md border text-detail">
				{rows.map((row) => (
					<li key={row.id} className="flex items-center gap-3 px-3 py-2">
						<TextLink to={row.href} className="min-w-0 flex-1 truncate font-medium">{row.number}</TextLink>
						<span className="text-muted-foreground shrink-0">{shortDate(row.date)}</span>
						<StatusPill status={row.status} settlement={row.settlement} />
						<span className="tabular-nums w-24 shrink-0 text-right">{books.money(row.total)}</span>
					</li>
				))}
			</ul>
		</Section>
	)
}
