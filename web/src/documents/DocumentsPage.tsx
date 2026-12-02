import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Camera, Link2, Upload } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { contentTypeOf, type DocumentKind, type DocumentLinkType, documentQuery, documentsQuery, linkDocument, type StoredDocument, uploadDocument, type UploadState, uploadsQuery } from '../lib/api'
import { useBooks } from '../lib/books'
import { cn, plural, shortDate, timestamp } from '../lib/format'
import { Layout } from '../shell/AppShell'
import { type PageTab, TabbedPage } from '../shell/TabbedPage'
import { secondaryButton } from '../ui/parts'
import { EmptyState, PromptSuggestion } from '../ui/PromptSuggestion'
import { DocumentPrompt, DownloadButton, fileSize, KIND_LABEL } from './parts'

const input = 'bg-card h-8 rounded-md border px-2.5 text-[13px] focus-visible:outline-2 focus-visible:outline-offset-1'
const label = 'text-muted-foreground flex flex-col gap-1 text-xs'

const UPLOAD_KINDS: { kind: DocumentKind; label: string; accept: string; types: string[] }[] = [
	{ kind: 'receipt', label: 'Receipt', accept: 'image/*,application/pdf,.heic', types: ['image/jpeg', 'image/png', 'image/heic', 'image/webp', 'application/pdf'] },
	{ kind: 'statement_pdf', label: 'Statement PDF', accept: 'application/pdf', types: ['application/pdf'] },
	{ kind: 'statement_csv', label: 'Statement CSV', accept: '.csv,text/csv', types: ['text/csv'] },
	{ kind: 'source', label: 'Source file, such as a Bill', accept: 'image/*,application/pdf,.heic', types: ['image/jpeg', 'image/png', 'image/heic', 'image/webp', 'application/pdf'] },
]

const LINK_TYPES: { type: DocumentLinkType; label: string; hint: string }[] = [
	{ type: 'journal_entry', label: 'Journal Entry', hint: 'The ID of the entry' },
	{ type: 'bill', label: 'Bill', hint: 'The ID of the Bill' },
	{ type: 'invoice', label: 'Invoice', hint: 'The ID of the Invoice' },
	{ type: 'statement_row', label: 'Statement row', hint: 'The source key of the row' },
	{ type: 'statement_balance', label: 'Statement balance', hint: 'The ID of the balance' },
	{ type: 'reconciliation', label: 'Reconciliation', hint: 'The ID of the reconciliation' },
]

/** A file that this page sends, with how far it has come. */
type Sending = { key: number; name: string; size: number; sent: number; state: 'sending' | 'stored' | 'failed'; message?: string }

function Bar({ value, max, labelText }: { value: number; max: number; labelText: string }) {
	const part = max > 0 ? Math.min(1, value / max) : 0
	return (
		<div role="progressbar" aria-label={labelText} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(part * 100)} className="bg-muted h-1.5 w-full overflow-hidden rounded-full">
			<div className="bg-foreground h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none" style={{ width: `${part * 100}%` }} />
		</div>
	)
}

/**
 * The files that the Books keep: an upload with its progress, the uploads of
 * each client that are on their way or failed, the receipts that wait for a
 * link, and each stored document with its download.
 */
export function DocumentsPage() {
	const books = useBooks()
	if (!books.documents.stored) {
		return (
			<Layout title="Documents">
				<EmptyState
					title="Document storage is unavailable"
					description="These Books need an R2 bucket to store receipts, statement files, and exports of closed periods."
					context={{ request: 'Help me enable document storage in Build Plus Books. Review the existing deployment and explain how to add the DOCUMENTS R2 binding. Show me the proposed changes before deploying.' }}
				/>
			</Layout>
		)
	}
	return <Stored />
}

function Stored() {
	const books = useBooks()
	const client = useQueryClient()
	const canWrite = books.role === 'bookkeeper' || books.role === 'accountant' || books.role === 'owner'
	const documents = useQuery(documentsQuery())
	const uploads = useQuery(uploadsQuery)
	// A document that the search of the Books found. The list holds the latest 200, so an older one reads alone.
	const [params] = useSearchParams()
	const selectedId = params.get('document')
	const listed = documents.data?.documents.some(({ id }) => id === selectedId) ?? true
	const selected = useQuery({ ...documentQuery(selectedId ?? ''), enabled: Boolean(selectedId) && !listed })
	const shown = [...(selected.data && !listed ? [selected.data] : []), ...(documents.data?.documents ?? [])]
	const [kind, setKind] = useState(UPLOAD_KINDS[0]!)
	const [sending, setSending] = useState<Sending[]>([])
	const files = useRef<HTMLInputElement>(null)
	const camera = useRef<HTMLInputElement>(null)
	const next = useRef(0)

	const refresh = () => {
		void client.invalidateQueries({ queryKey: ['documents'] })
		void client.invalidateQueries({ queryKey: ['uploads'] })
	}
	const update = (key: number, change: Partial<Sending>) => setSending((list) => list.map((item) => (item.key === key ? { ...item, ...change } : item)))
	const send = (chosen: FileList | null) => {
		for (const file of chosen ?? []) {
			const key = next.current++
			const item: Sending = { key, name: file.name, size: file.size, sent: 0, state: 'sending' }
			const refuse = (message: string) => setSending((list) => [{ ...item, state: 'failed', message }, ...list])
			// The Worker checks both again. The page says so before it reads the file.
			if (file.size > books.documents.maxUploadBytes) refuse(`The file has ${fileSize(file.size)}. An upload takes at most ${fileSize(books.documents.maxUploadBytes)}.`)
			else if (!file.size) refuse('The file is empty.')
			else if (!kind.types.includes(contentTypeOf(file))) refuse(`A ${kind.label.toLowerCase()} is a ${kind.kind === 'statement_csv' ? 'CSV file' : kind.types.length > 1 ? 'photo or a PDF' : 'PDF'}.`)
			else {
				setSending((list) => [item, ...list])
				void client.invalidateQueries({ queryKey: ['uploads'] })
				uploadDocument(file, kind.kind, (sent) => update(key, { sent }))
					.then(() => update(key, { state: 'stored', sent: file.size }))
					.catch((error: Error) => update(key, { state: 'failed', message: error.message }))
					.finally(refresh)
			}
		}
	}

	// The uploads of other clients, such as an agent, that are on their way or failed. This page shows its own above.
	const others = (uploads.data?.uploads ?? []).filter(({ status }) => status !== 'stored')
	const waiting = (documents.data?.documents ?? []).filter((document) => !document.links.length && !document.purged && document.kind !== 'export')
	const tabs: PageTab[] = [
		{
			id: 'upload',
			label: 'Upload',
			content: (
				<>
					<section aria-labelledby="upload-title">
						<div className="flex items-center gap-2">
							<h2 id="upload-title" className="text-base font-semibold">Upload</h2>
							<PromptSuggestion
								variant="icon"
								context={{
									request: canWrite
										? 'Help me upload a document in Build Plus Books. Ask for the file and check its type before starting the upload.'
										: 'Explain which Build Plus Books role can upload a document and how I can ask someone with access to help.',
									subject: `Document kind ${KIND_LABEL[kind.kind]}`,
								}}
							/>
						</div>
						<p className="text-muted-foreground mt-1 text-[13px]">
							A receipt, the PDF of a statement, or a source file such as the Bill of a supplier, at most {fileSize(books.documents.maxUploadBytes)}. The Books check each file against its hash and keep it
							in your own Cloudflare account.
						</p>
						{canWrite ? (
							<div className="mt-4 flex flex-wrap items-end gap-3">
								<label className={label}>
									Kind
									<select className={input} value={kind.kind} onChange={(event) => setKind(UPLOAD_KINDS.find((item) => item.kind === event.target.value)!)}>
										{UPLOAD_KINDS.map((item) => (
											<option key={item.kind} value={item.kind}>
												{item.label}
											</option>
										))}
									</select>
								</label>
								<input ref={files} type="file" multiple accept={kind.accept} className="sr-only" tabIndex={-1} onChange={(event) => { send(event.target.files); event.target.value = '' }} />
								<input ref={camera} type="file" accept="image/*" capture="environment" className="sr-only" tabIndex={-1} onChange={(event) => { send(event.target.files); event.target.value = '' }} />
								<button type="button" className={secondaryButton} onClick={() => files.current?.click()}>
									<Upload className="size-3.5" />
									Choose files
								</button>
								{kind.kind === 'receipt' || kind.kind === 'source' ? (
									<button type="button" className={cn(secondaryButton, 'md:hidden')} onClick={() => camera.current?.click()}>
										<Camera className="size-3.5" />
										Take a photo
									</button>
								) : null}
							</div>
						) : (
							<p className="mt-3 text-[13px]">A bookkeeper, an accountant, or an owner uploads files. Your role is {books.role}.</p>
						)}
						{sending.length ? (
							<ul aria-live="polite" className="mt-4 flex flex-col gap-3 text-[13px]">
								{sending.map((item) => (
									<li key={item.key}>
										<div className="flex items-baseline gap-3">
											<span className="min-w-0 flex-1 truncate">{item.name}</span>
											<span className={cn('shrink-0 text-xs', item.state === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>
												{item.state === 'stored' ? 'Stored' : item.state === 'failed' ? 'Not stored' : item.sent < item.size ? `${fileSize(item.sent)} of ${fileSize(item.size)}` : 'The Books check the file…'}
											</span>
										</div>
										{item.state === 'sending' ? <div className="mt-1.5"><Bar value={item.sent} max={item.size} labelText={`Upload of ${item.name}`} /></div> : null}
										{item.message ? <p role="alert" className="text-destructive mt-1 text-xs break-words">{item.message}</p> : null}
									</li>
								))}
							</ul>
						) : null}
					</section>
					{others.length ? (
						<section aria-labelledby="uploads-title">
							<h2 id="uploads-title" className="text-base font-semibold">
								Uploads of the last day
							</h2>
							<p className="text-muted-foreground mt-1 text-[13px]">Uploads from each person and agent that are on their way, failed, or expired.</p>
							<ul className="mt-3 flex flex-col divide-y rounded-lg border text-[13px]">
								{others.map((upload) => (
									<UploadRow key={upload.id} upload={upload} timeZone={books.books.timeZone} />
								))}
							</ul>
						</section>
					) : null}
				</>
			),
		},
		{
			id: 'to-match',
			label: 'Receipts to match',
			count: waiting.length,
			content: (
				<section aria-labelledby="receipts-title">
					<div className="flex items-center gap-2">
						<h2 id="receipts-title" className="text-base font-semibold">Receipts to match</h2>
						{waiting.length ? (
							<PromptSuggestion variant="icon" context={{ request: 'Find my unlinked receipts in Build Plus Books and propose a matching Journal Entry or statement row for each one. Show me the matches before saving them.' }} />
						) : null}
					</div>
					<p className="text-muted-foreground mt-1 text-[13px]">
						Files with no link to a record yet. Your agent matches each one to its Journal Entry or to the statement row of its card charge, or you link it here.
					</p>
					{waiting.length ? (
						<ul className="mt-3 flex flex-col divide-y rounded-lg border text-[13px]">
							{waiting.map((document) => (
								<DocumentRow key={document.id} document={document} canLink={canWrite} onLinked={refresh} />
							))}
						</ul>
					) : documents.isPending ? (
						<p className="text-muted-foreground mt-3 text-detail">Reading the documents…</p>
					) : documents.data ? (
						<EmptyState
							title="No files are waiting for a link"
							context={{ request: 'Help me add a receipt to Build Plus Books and find the Journal Entry or statement row it supports. Show me the match before linking it.' }}
						/>
					) : null}
				</section>
			),
		},
		{
			id: 'all',
			label: 'All documents',
			content: (
				<section aria-labelledby="all-title">
					<div className="flex items-center gap-2">
						<h2 id="all-title" className="text-base font-semibold">All documents</h2>
						{documents.data?.documents.length ? (
							<PromptSuggestion variant="icon" context={{ request: 'Summarize the documents my Books store, grouped by kind. Flag files that still need a link to a record.' }} />
						) : null}
					</div>
					<p className="text-muted-foreground mt-1 text-[13px]">
						{documents.data ? `${documents.data.nextCursor ? 'The latest ' : ''}${plural(documents.data.documents.length, 'document')}, latest first.` : 'Statement files, receipts, source files, and exports of closed periods.'}
					</p>
					{documents.error ? <p role="alert" className="text-destructive mt-3 text-[13px]">{documents.error.message}</p> : null}
					{selected.error ? <p role="alert" className="text-destructive mt-3 text-[13px]">{selected.error.message}</p> : null}
					{shown.length ? (
						<ul className="mt-3 flex flex-col divide-y rounded-lg border text-[13px]">
							{shown.map((document) => (
								<DocumentRow key={document.id} document={document} canLink={false} onLinked={refresh} selected={document.id === selectedId} />
							))}
						</ul>
					) : documents.data ? (
						<EmptyState
							title="No documents yet"
							description="The Books keep a copy of each imported statement CSV."
							context={{ request: 'Help me choose which receipts, statements, or other source files to store in Build Plus Books. Ask for the files I have.' }}
						/>
					) : null}
				</section>
			),
		},
	]
	return <TabbedPage title="Documents" path="/documents" tabs={tabs} width="max-w-3xl" />
}

function UploadRow({ upload, timeZone }: { upload: UploadState; timeZone: string }) {
	const status =
		upload.status === 'waiting' ? 'Waits for the file' : upload.status === 'receiving' ? `${fileSize(upload.bytesReceived)} of ${fileSize(upload.size)}` : upload.status === 'expired' ? 'Expired: no file came' : 'Failed'
	return (
		<li className="px-3 py-2.5">
			<div className="flex items-baseline gap-3">
				<span className="min-w-0 flex-1 truncate">{upload.fileName}</span>
				<span className={cn('shrink-0 text-xs', upload.status === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>{status}</span>
			</div>
			<p className="text-muted-foreground text-xs">
				{KIND_LABEL[upload.kind]} · {upload.requestedBy.name ?? 'Unknown access'} · {timestamp(upload.createdAt, timeZone)}
			</p>
			{upload.status === 'receiving' ? <div className="mt-1.5"><Bar value={upload.bytesReceived} max={upload.size} labelText={`Upload of ${upload.fileName}`} /></div> : null}
			{upload.failure ? <p className="text-destructive mt-1 text-xs break-words">{upload.failure}</p> : null}
		</li>
	)
}

function DocumentRow({ document, canLink, onLinked, selected = false }: { document: StoredDocument; canLink: boolean; onLinked: () => void; selected?: boolean }) {
	const [open, setOpen] = useState(false)
	const row = useRef<HTMLLIElement>(null)
	useEffect(() => {
		if (selected) row.current?.scrollIntoView({ block: 'center' })
	}, [selected])
	const [type, setType] = useState(LINK_TYPES[0]!)
	const [id, setId] = useState('')
	const link = useMutation({
		mutationFn: () => linkDocument(document.id, { type: type.type, id: id.trim() }),
		onSuccess: onLinked,
	})
	return (
		<li ref={row} aria-current={selected ? 'true' : undefined} className={cn('px-3 py-2.5', selected && 'bg-selection shadow-selection')}>
			<div className="flex items-center gap-3">
				<div className="min-w-0 flex-1">
					<p className="truncate">{document.fileName}</p>
					<p className="text-muted-foreground text-xs">
						{KIND_LABEL[document.kind]} · {fileSize(document.size)} · Stored {shortDate(document.storedAt.slice(0, 10))} by {document.storedBy.name ?? 'unknown access'} · Kept until {shortDate(document.retainUntil)}
						{document.hold ? ' · On hold' : ''}
						{document.purged ? ` · Purged ${shortDate(document.purged.at.slice(0, 10))}` : ''}
					</p>
					{document.links.length ? (
						<p className="text-muted-foreground mt-0.5 text-xs">For {document.links.map((item) => item.label ?? `${item.type} ${item.id}`).join(', ')}</p>
					) : null}
				</div>
				{canLink ? (
					<button type="button" className={secondaryButton} aria-expanded={open} onClick={() => setOpen((current) => !current)}>
						<Link2 className="size-3.5" />
						Link
					</button>
				) : null}
				<DocumentPrompt document={document} needsLink={!document.links.length && !document.purged && document.kind !== 'export'} />
				<DownloadButton documentId={document.id} fileName={document.fileName} disabled={Boolean(document.purged)} />
			</div>
			{open ? (
				<form
					className="mt-3 flex flex-wrap items-end gap-3"
					onSubmit={(event) => {
						event.preventDefault()
						if (id.trim()) link.mutate()
					}}
				>
					<label className={label}>
						Record
						<select className={input} value={type.type} onChange={(event) => setType(LINK_TYPES.find((item) => item.type === event.target.value)!)}>
							{LINK_TYPES.map((item) => (
								<option key={item.type} value={item.type}>
									{item.label}
								</option>
							))}
						</select>
					</label>
					<label className={cn(label, 'min-w-0 flex-1')}>
						{type.hint}
						<input className={cn(input, 'w-full font-mono')} value={id} onChange={(event) => setId(event.target.value)} required />
					</label>
					<button type="submit" className={secondaryButton} disabled={!id.trim() || link.isPending}>
						Link the file
					</button>
					<p className="text-muted-foreground w-full text-xs">A link is permanent. The ID of a Journal Entry is in the address of its details.</p>
					{link.isError ? <p role="alert" className="text-destructive w-full text-xs">{link.error.message}</p> : null}
				</form>
			) : null}
		</li>
	)
}
