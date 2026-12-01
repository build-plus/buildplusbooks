import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { contentTypeOf, uploadDocument } from './upload.mjs'

// Stores a file in the Books as a document, with the token in
// LEDGER_AGENT_TOKEN: the owner token or the token of a grant with the role
// bookkeeper or higher.
//
//   npm run upload -- receipt.jpg --kind receipt
//   npm run upload -- receipt.pdf --kind receipt --link journal_entry:<entry ID>
//   npm run upload -- march.pdf --kind statement_pdf --link statement_balance:12
//   npm run upload -- bill.pdf --kind source --link bill:<Bill ID>
//
// A receipt with no --link waits in the Books until link_document matches it.

const usage = 'Set LEDGER_URL and LEDGER_AGENT_TOKEN. Run npm run upload -- <file> --kind receipt|statement_pdf|statement_csv|source [--link <type>:<id>]... [--type <content type>].'

async function run() {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: {
		kind: { type: 'string' }, link: { type: 'string', multiple: true }, type: { type: 'string' }, name: { type: 'string' },
	} })
	const [path] = positionals
	if (!path || positionals.length !== 1 || !values.kind || !process.env.LEDGER_URL || !process.env.LEDGER_AGENT_TOKEN) throw new Error(usage)
	const url = new URL('/mcp', process.env.LEDGER_URL)
	if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use an HTTPS Ledger URL.')
	const fileName = values.name ?? basename(path)
	const contentType = values.type ?? contentTypeOf(fileName)
	if (!contentType) throw new Error('Give the content type of the file with --type, such as --type application/pdf.')
	const links = (values.link ?? []).map((link) => {
		const at = link.indexOf(':')
		if (at < 1 || at === link.length - 1) throw new Error('Give a link as <type>:<id>, such as --link journal_entry:<entry ID>.')
		return { type: link.slice(0, at), id: link.slice(at + 1) }
	})
	const client = new Client({ name: 'ledger-upload', version: '0.1.0' })
	await client.connect(new StreamableHTTPClientTransport(url, {
		requestInit: { headers: { Authorization: 'Bearer ' + process.env.LEDGER_AGENT_TOKEN } },
	}))
	try {
		const document = await uploadDocument(client, { bytes: await readFile(path), kind: values.kind, fileName, contentType, links })
		process.stdout.write(JSON.stringify(document, null, 2) + '\n')
	} finally {
		await client.close()
	}
}

run().catch((error) => {
	process.stderr.write(error.message + '\n')
	process.exitCode = 1
})
