import { createHash } from 'node:crypto'

// Sends a file to the Books as a document. The file does not pass through a
// tool call: create_upload gives a URL that takes the bytes once, and the
// Worker checks their size, their type, and their SHA-256.

const types = {
	csv: 'text/csv', pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
	heic: 'image/heic', heif: 'image/heic', webp: 'image/webp',
}

/** The content type of a file from its name, or undefined. */
export function contentTypeOf(fileName) {
	return types[fileName.split('.').pop()?.toLowerCase() ?? '']
}

async function call(client, name, args) {
	const response = await client.callTool({ name, arguments: args })
	if (response.isError) throw new Error(response.content[0]?.text ?? name + ' failed.')
	return response.structuredContent?.result
}

/**
 * Uploads `bytes` as a document of `kind` and links it to each of `links`
 * ({ type, id }). The result is the document. A file that the Books already
 * hold is not sent again and gets the links.
 */
export async function uploadDocument(client, { bytes, kind, fileName, contentType, links = [] }) {
	const [first, ...rest] = links
	const asked = await call(client, 'create_upload', {
		kind, fileName, contentType, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
		...(first ? { link: first } : {}),
	})
	let document = asked.document
	if (!asked.stored) {
		const response = await fetch(asked.uploadUrl, { method: asked.method, headers: asked.headers, body: bytes })
		const body = await response.json().catch(() => ({}))
		if (!response.ok) throw new Error(body.error ?? 'The upload failed with status ' + response.status + '.')
		document = body.document
	}
	for (const link of rest) {
		try {
			document = await call(client, 'link_document', { documentId: document.id, link })
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			throw new Error(
				`The file was already stored as document ${document.id}, but linking ${link.type}:${link.id} failed: ${detail} Retry the remaining link(s) with link_document using documentId ${document.id}.`,
			)
		}
	}
	return document
}
