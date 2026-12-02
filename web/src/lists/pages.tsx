import type { ReactNode } from 'react'
import { RecordDocuments } from '../documents/parts'
import type { Application, BillDetail, BillRow, ContactDetail, ContactRow, InvoiceDetail, InvoiceRow, RecordChange } from '../lib/api'
import { type Books, useBooks } from '../lib/books'
import { longDate, plural, shortDate, timestamp } from '../lib/format'
import { Facts, Section, StatusPill, TextLink } from '../ui/parts'
import { EmptyState } from '../ui/PromptSuggestion'
import { DocumentList, type ListColumn } from './DocumentList'

const entryHref = (id: string) => `/?${new URLSearchParams({ period: 'all', entry: id })}`
const contactHref = (id: string) => `/contacts/${encodeURIComponent(id)}`
const muted = (text: string | null | undefined) => (text ? text : <span className="text-muted-foreground">—</span>)
const documentSubject = (kind: 'Invoice' | 'Bill', { id, number }: { id: string; number: string }, date: string) =>
	`${kind} ${JSON.stringify(number)}, dated ${date}, ID ${JSON.stringify(id)}`

export function InvoicesPage() {
	const books = useBooks()
	const columns: ListColumn<InvoiceRow>[] = [
		{ id: 'number', label: 'Number', width: '7rem', render: (row) => <span className="font-medium">{row.number}</span> },
		{ id: 'customer', label: 'Customer', width: 'minmax(8rem, 1fr)', render: (row) => row.contactName },
		{ id: 'issued', label: 'Issued', width: '7.5rem', wide: true, render: (row) => shortDate(row.issueDate) },
		{ id: 'due', label: 'Due', width: '7.5rem', wide: true, render: (row) => (row.dueDate ? shortDate(row.dueDate) : muted(null)) },
		{ id: 'status', label: 'Status', width: '6rem', render: (row) => <StatusPill status={row.status} settlement={row.settlement} /> },
		{ id: 'total', label: 'Total', width: '7.5rem', align: 'end', wide: true, render: (row) => books.money(row.total) },
		{ id: 'due-amount', label: 'Balance due', width: '7.5rem', align: 'end', render: (row) => (row.balanceDue === null ? muted(null) : books.money(row.balanceDue)) },
	]
	return (
		<DocumentList
			kind="invoices"
			title="Invoices"
			path="/invoices"
			noun={['Invoice', 'Invoices']}
			placeholder="Search number, customer, line, or amount"
			columns={columns}
			rowLabel={(row) => `${row.number}, ${row.contactName}, ${books.money(row.total)}`}
			detailLabel={(invoice) => `Invoice ${invoice.number}`}
			renderDetail={(invoice) => <InvoiceDetails invoice={invoice} books={books} />}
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
	const columns: ListColumn<BillRow>[] = [
		{ id: 'number', label: 'Number', width: '7rem', render: (row) => <span className="font-medium">{row.number}</span> },
		{ id: 'supplier', label: 'Supplier', width: 'minmax(8rem, 1fr)', render: (row) => row.contactName },
		{ id: 'date', label: 'Bill date', width: '7.5rem', wide: true, render: (row) => shortDate(row.billDate) },
		{ id: 'due', label: 'Due', width: '7.5rem', wide: true, render: (row) => (row.dueDate ? shortDate(row.dueDate) : muted(null)) },
		{ id: 'status', label: 'Status', width: '6rem', render: (row) => <StatusPill status={row.status} settlement={row.settlement} /> },
		{ id: 'total', label: 'Total', width: '7.5rem', align: 'end', wide: true, render: (row) => books.money(row.total) },
		{ id: 'due-amount', label: 'Balance due', width: '7.5rem', align: 'end', render: (row) => (row.balanceDue === null ? muted(null) : books.money(row.balanceDue)) },
	]
	return (
		<DocumentList
			kind="bills"
			title="Payables"
			path="/payables"
			noun={['Bill', 'Bills']}
			placeholder="Search number, supplier, line, or amount"
			columns={columns}
			rowLabel={(row) => `${row.number}, ${row.contactName}, ${books.money(row.total)}`}
			detailLabel={(bill) => `Bill ${bill.number}`}
			renderDetail={(bill) => <BillDetails bill={bill} books={books} />}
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

/** The title block of a details panel: what the document is, its status, and its amount. */
function Heading({ kicker, title, amount, status }: { kicker: ReactNode; title: string; amount?: string; status?: ReactNode }) {
	return (
		<div className="flex items-start gap-4 px-4 pt-5 pb-5 sm:px-6">
			<div className="min-w-0 flex-1">
				<p className="text-muted-foreground flex items-center gap-2 text-xs">
					{kicker}
					{status}
				</p>
				<h2 className="mt-1 text-lg leading-snug font-semibold break-words">{title}</h2>
			</div>
			{amount ? <p className="tabular shrink-0 pt-4 text-lg font-semibold">{amount}</p> : null}
		</div>
	)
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
			<ul className="divide-y-thin rounded-md border-thin text-detail">
				<li className="flex items-center gap-3 px-3 py-2">
					<TextLink to={entryHref(journalEntryId)} className="flex-1">
						{posted}
					</TextLink>
				</li>
				{applications.map((application) => (
					<li key={application.entryId} className="flex items-center gap-3 px-3 py-2">
						<TextLink to={entryHref(application.entryId)} className="min-w-0 flex-1 truncate">
							{APPLICATION_LABELS[application.type ?? ''] ?? 'Entry'} #{application.sequence}
						</TextLink>
						<span className="text-muted-foreground shrink-0">{shortDate(application.postingDate)}</span>
						<span className="tabular w-24 shrink-0 text-right">{books.money(application.amount)}</span>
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
			<ul className="divide-y-thin rounded-md border-thin text-detail">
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

function Coding({ books, coding }: { books: Books; coding: Record<string, string> }) {
	const entries = Object.entries(coding)
	if (!entries.length) return null
	return (
		<span className="mt-1 flex flex-wrap gap-1">
			{entries.map(([dimension, value]) => (
				<span key={dimension} className="bg-muted inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-caption">
					<span className="text-muted-foreground">{books.dimensionName(dimension)}</span>
					{value}
				</span>
			))}
		</span>
	)
}

function InvoiceDetails({ invoice, books }: { invoice: InvoiceDetail; books: Books }) {
	return (
		<div className="pb-8">
			<Heading kicker="Invoice" status={<StatusPill status={invoice.status} settlement={invoice.settlement} />} title={invoice.number} amount={books.money(invoice.total)} />
			<div className="px-4 pb-5 sm:px-6">
				<Facts
					facts={[
						['Customer', <TextLink key="customer" to={contactHref(invoice.contactId)}>{invoice.contactName}</TextLink>],
						['Issued', longDate(invoice.issueDate)],
						['Due', invoice.dueDate ? longDate(invoice.dueDate) : '—'],
						['Balance due', invoice.balanceDue === null ? 'Not issued' : books.money(invoice.balanceDue)],
					]}
				/>
			</div>
			<Section title="Lines" aside={plural(invoice.lines.length, 'line')}>
				<table className="w-full table-fixed text-detail">
					<thead>
						<tr className="text-muted-foreground text-xs">
							<th className="pb-1.5 text-left font-medium">Description</th>
							<th className="w-24 pb-1.5 text-right font-medium">Tax</th>
							<th className="w-28 pb-1.5 text-right font-medium">Amount</th>
						</tr>
					</thead>
					<tbody>
						{invoice.lines.map((line) => (
							<tr key={line.id} className="border-t-thin align-top">
								<td className="py-2 pr-3">
									<span className="block break-words">{line.description}</span>
									<span className="text-muted-foreground block text-xs">
										{line.quantity} × {books.money(line.unitPrice)} · {books.accountName(line.accountId)}
									</span>
									<Coding books={books} coding={line.coding} />
								</td>
								<td className="tabular py-2 text-right">{line.taxAmount === '0' ? '' : books.money(line.taxAmount)}</td>
								<td className="tabular py-2 text-right">{books.money(line.netAmount)}</td>
							</tr>
						))}
					</tbody>
				</table>
				<dl className="tabular mt-2 ml-auto grid w-64 grid-cols-[1fr_auto] gap-x-6 gap-y-1 border-t-thin pt-2 text-detail">
					<dt className="text-muted-foreground">Subtotal</dt>
					<dd className="text-right">{books.money(invoice.subtotal)}</dd>
					<dt className="text-muted-foreground">Tax</dt>
					<dd className="text-right">{books.money(invoice.taxTotal)}</dd>
					<dt className="font-medium">Total</dt>
					<dd className="text-right font-medium">{books.money(invoice.total)}</dd>
					{invoice.balanceDue !== null ? (
						<>
							<dt className="font-medium">Balance due</dt>
							<dd className="text-right font-medium">{books.money(invoice.balanceDue)}</dd>
						</>
					) : null}
				</dl>
			</Section>
			<InTheBooks books={books} journalEntryId={invoice.journalEntryId} voidJournalEntryId={invoice.voidJournalEntryId} applications={invoice.applications} posted={`Issue, ${longDate(invoice.issueDate)}`} subject={documentSubject('Invoice', invoice, invoice.issueDate)} />
			<RecordDocuments documents={invoice.documents} />
			<History books={books} changes={invoice.changes} />
		</div>
	)
}

function BillDetails({ bill, books }: { bill: BillDetail; books: Books }) {
	return (
		<div className="pb-8">
			<Heading kicker="Bill" status={<StatusPill status={bill.status} settlement={bill.settlement} />} title={bill.number} amount={books.money(bill.total)} />
			<div className="px-4 pb-5 sm:px-6">
				<Facts
					facts={[
						['Supplier', <TextLink key="supplier" to={contactHref(bill.contactId)}>{bill.contactName}</TextLink>],
						['Bill date', longDate(bill.billDate)],
						['Due', bill.dueDate ? longDate(bill.dueDate) : '—'],
						['Balance due', bill.balanceDue === null ? 'Not approved' : books.money(bill.balanceDue)],
					]}
				/>
			</div>
			<Section title="Lines" aside={plural(bill.lines.length, 'line')}>
				<table className="w-full table-fixed text-detail">
					<thead>
						<tr className="text-muted-foreground text-xs">
							<th className="pb-1.5 text-left font-medium">Description</th>
							<th className="w-28 pb-1.5 text-right font-medium">Amount</th>
						</tr>
					</thead>
					<tbody>
						{bill.lines.map((line) => (
							<tr key={line.id} className="border-t-thin align-top">
								<td className="py-2 pr-3">
									<span className="block break-words">{line.description}</span>
									<span className="text-muted-foreground block text-xs">
										{line.quantity} × {books.money(line.unitPrice)} · {books.accountName(line.accountId)}
									</span>
									<Coding books={books} coding={line.coding} />
								</td>
								<td className="tabular py-2 text-right">{books.money(line.amount)}</td>
							</tr>
						))}
						<tr className="border-foreground border-t-thin font-medium">
							<td className="py-2">Total</td>
							<td className="tabular py-2 text-right">{books.money(bill.total)}</td>
						</tr>
					</tbody>
				</table>
			</Section>
			<InTheBooks books={books} journalEntryId={bill.journalEntryId} voidJournalEntryId={bill.voidJournalEntryId} applications={bill.applications} posted={`Approval, ${longDate(bill.billDate)}`} subject={documentSubject('Bill', bill, bill.billDate)} />
			<RecordDocuments documents={bill.documents} />
			<History books={books} changes={bill.changes} />
		</div>
	)
}

function ContactDetails({ contact, books }: { contact: ContactDetail; books: Books }) {
	const address = contact.billingAddress
		? [contact.billingAddress.line1, contact.billingAddress.line2, [contact.billingAddress.city, contact.billingAddress.region, contact.billingAddress.postalCode].filter(Boolean).join(' '), contact.billingAddress.country]
				.filter(Boolean)
				.join(', ')
		: null
	const facts: [string, ReactNode][] = [
		...(contact.businessName ? ([['Business', contact.businessName]] as [string, ReactNode][]) : []),
		...(contact.email ? ([['Email', <a key="email" href={`mailto:${contact.email}`} className="underline underline-offset-link">{contact.email}</a>]] as [string, ReactNode][]) : []),
		...(contact.phone ? ([['Phone', contact.phone]] as [string, ReactNode][]) : []),
		...(address ? ([['Billing address', address]] as [string, ReactNode][]) : []),
		...(contact.maskedTaxId ? ([['Tax number', <span key="tax" className="font-mono">{contact.maskedTaxId}</span>]] as [string, ReactNode][]) : []),
		...(contact.invoiceCount ? ([['Open on Invoices', books.money(contact.receivable)]] as [string, ReactNode][]) : []),
		...(contact.billCount ? ([['Open on Bills', books.money(contact.payable)]] as [string, ReactNode][]) : []),
		[
			'Journal Entries',
			contact.entryCount ? (
				<TextLink key="entries" to={`/?${new URLSearchParams({ period: 'all', q: contact.name })}`}>
					{plural(contact.entryCount, 'entry', 'entries')}
				</TextLink>
			) : (
				'None'
			),
		],
	]
	return (
		<div className="pb-8">
			<Heading kicker="Contact" title={contact.name} />
			<div className="px-4 pb-5 sm:px-6">
				<Facts facts={facts} />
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
			<ul className="divide-y-thin rounded-md border-thin text-detail">
				{rows.map((row) => (
					<li key={row.id} className="flex items-center gap-3 px-3 py-2">
						<TextLink to={row.href} className="min-w-0 flex-1 truncate font-medium">
							{row.number}
						</TextLink>
						<span className="text-muted-foreground shrink-0">{shortDate(row.date)}</span>
						<StatusPill status={row.status} settlement={row.settlement} />
						<span className="tabular w-24 shrink-0 text-right">{books.money(row.total)}</span>
					</li>
				))}
			</ul>
		</Section>
	)
}
