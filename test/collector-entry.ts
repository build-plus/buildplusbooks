import { ObjectCollector } from '../src/stored-exports'

// A Worker for test/documents.test.mjs: it writes a file of a given size
// through the ObjectCollector of the stored exports into the local bucket, so
// the test runs the multipart path of a large export in the Workers runtime.
export default {
	async fetch(request: Request, env: { DOCUMENTS: R2Bucket }) {
		const url = new URL(request.url)
		if (url.pathname !== '/collect') return new Response('ok')
		const size = Number(url.searchParams.get('size'))
		const collector = new ObjectCollector(env.DOCUMENTS, 'building/test', 'application/zip')
		// Chunks that do not line up with the parts.
		for (let written = 0, index = 0; written < size; index++) {
			const chunk = new Uint8Array(Math.min(700_001, size - written)).fill(index % 251)
			await collector.write(chunk)
			written += chunk.length
		}
		const result = await collector.finish()
		const [stored, temporary] = await Promise.all([env.DOCUMENTS.head('sha256/' + result.sha256), env.DOCUMENTS.head('building/test')])
		return Response.json({ ...result, storedSize: stored?.size, checksum: stored?.checksums.toJSON().sha256, temporary: Boolean(temporary) })
	},
}
