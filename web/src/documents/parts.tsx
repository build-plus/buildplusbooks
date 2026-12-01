import { useMutation } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { type DocumentKind, downloadDocument, type RecordDocument } from '../lib/api'
import { useBooks } from '../lib/books'
import { plural, shortDate } from '../lib/format'
import { iconButton, Section } from '../ui/parts'
import { PromptSuggestion } from '../ui/PromptSuggestion'

export const KIND_LABEL: Record<DocumentKind, string> = {
	statement_csv: 'Statement CSV',
	statement_pdf: 'Statement PDF',
	receipt: 'Receipt',
	source: 'Source file',
	export: 'Export',
}

/** A size in bytes as a person reads it, such as 482 KB. */
export function fileSize(bytes: number) {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`
}

/**
 * The download of one document. The page asks the Worker for a URL that
 * lasts 5 minutes when the reader chooses it.
 */
export function DownloadButton({ documentId, fileName, disabled }: { documentId: string; fileName: string; disabled?: boolean }) {
	const download = useMutation({ mutationFn: () => downloadDocument(documentId) })
	return (
		<span className="flex shrink-0 items-center gap-2">
			{download.isError ? <span role="alert" className="text-destructive text-xs">{download.error.message}</span> : null}
			<button
				type="button"
				className={iconButton}
				disabled={disabled || download.isPending}
				aria-label={`Download ${fileName}`}
				title={`Download ${fileName}`}
				onClick={() => download.mutate()}
			>
				<Download className="size-4" />
			</button>
		</span>
	)
}

export function DocumentPrompt({ document, needsLink = false }: { document: Pick<RecordDocument, 'id' | 'kind'>; needsLink?: boolean }) {
	return (
		<PromptSuggestion
			variant="icon"
			context={{
				request: needsLink
					? 'Review this stored document and find the record it supports. Show me the proposed link before saving it.'
					: 'Review this stored document. Explain which records it supports and whether the file is still available.',
				subject: `${KIND_LABEL[document.kind]}, document ID ${JSON.stringify(document.id)}`,
			}}
		/>
	)
}

/** The stored files of a record, in the details of the record. Nothing shows for a record with none. */
export function RecordDocuments({ documents }: { documents: RecordDocument[] }) {
	if (!documents.length) return null
	return (
		<Section title="Documents" aside={plural(documents.length, 'file')}>
			<ul className="flex flex-col gap-2 text-[13px]">
				{documents.map((document) => (
					<li key={`${document.id}:${document.link.type}:${document.link.id}`} className="flex items-center gap-3">
						<div className="min-w-0 flex-1">
							<p className="truncate">{document.fileName}</p>
							<p className="text-muted-foreground text-xs">
								{KIND_LABEL[document.kind]} · {fileSize(document.size)} · Stored {shortDate(document.storedAt.slice(0, 10))}
								{document.link.type === 'statement_file' ? ' · The statement file of a row' : document.link.type === 'statement_row' ? ' · For a statement row' : ''}
								{document.purged ? ' · Purged' : ''}
							</p>
						</div>
						<DocumentPrompt document={document} />
						<DownloadButton documentId={document.id} fileName={document.fileName} disabled={document.purged} />
					</li>
				))}
			</ul>
		</Section>
	)
}
