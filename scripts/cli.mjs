import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

/** Shared helpers for the Books CLI scripts: URL validation, MCP client, document upload, and Wrangler config. */

export const root = fileURLToPath(new URL('../', import.meta.url))
export const wranglerPath = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
export const BOOK_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/

export const readJsonc = (path) => JSON.parse(readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, ''))

export function ledgerUrl(pathname) {
	const url = new URL(pathname, process.env.LEDGER_URL)
	if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
		throw new Error('Use an HTTPS Ledger URL.')
	}
	return url
}

export async function callTool(client, name, args, fallback = `${name} failed.`) {
	const response = await client.callTool({ name, arguments: args })
	if (response.isError) throw new Error(response.content[0]?.text ?? fallback)
	return response.structuredContent?.result
}

export async function withMcp(clientName, fn) {
	const url = ledgerUrl('/mcp')
	const client = new Client({ name: clientName, version: '0.1.0' })
	await client.connect(new StreamableHTTPClientTransport(url, {
		requestInit: { headers: { Authorization: 'Bearer ' + process.env.LEDGER_AGENT_TOKEN } },
	}))
	try {
		return await fn(client)
	} finally {
		await client.close()
	}
}

export function runCli(fn) {
	Promise.resolve().then(fn).catch((error) => {
		process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
		process.exitCode = 1
	})
}

const contentTypes = {
	csv: 'text/csv', pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
	heic: 'image/heic', heif: 'image/heic', webp: 'image/webp',
}

/** The content type of a file from its name, or undefined. */
export const contentTypeOf = (fileName) => contentTypes[fileName.split('.').pop()?.toLowerCase() ?? '']

/**
 * Uploads `bytes` as a document of `kind` and links it to each of `links` ({ type, id }).
 * A file that the Books already hold is not sent again and gets the links.
 */
export async function uploadDocument(client, { bytes, kind, fileName, contentType, links = [] }) {
	const [first, ...rest] = links
	const asked = await callTool(client, 'create_upload', {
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
			document = await callTool(client, 'link_document', { documentId: document.id, link })
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			throw new Error(
				`The file was already stored as document ${document.id}, but linking ${link.type}:${link.id} failed: ${detail} Retry the remaining link(s) with link_document using documentId ${document.id}.`,
			)
		}
	}
	return document
}
