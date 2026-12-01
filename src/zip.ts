/**
 * A zip archive written as a stream. Each file is deflated as its text
 * arrives, so an archive of any size holds one chunk of each file in memory
 * at a time. Sizes and checksums follow each file in a data descriptor, as
 * the zip format allows when they are unknown at the start. No file or
 * archive reaches 4 GiB, so the archive needs no Zip64 records.
 */

const crcTable = (() => {
	const table = new Uint32Array(256)
	for (let index = 0; index < 256; index++) {
		let value = index
		for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
		table[index] = value >>> 0
	}
	return table
})()

export function crc32(bytes: Uint8Array, previous = 0) {
	let crc = ~previous >>> 0
	for (let index = 0; index < bytes.length; index++) crc = crcTable[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8)
	return ~crc >>> 0
}

/** The size of the chunks that go to the deflate stream. Smaller writes are joined. */
const chunkSize = 64 * 1024
const limit = 0xffffffff

/** The time of a file in the MS-DOS format of zip headers, in UTC. */
function dosTime(date: Date) {
	const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2)
	const day = ((Math.max(1980, date.getUTCFullYear()) - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate()
	return { time, day }
}

type Written = { name: Uint8Array; crc: number; compressed: number; size: number; offset: number }

/** A file of the archive: text that is written in parts. */
export interface FileWriter {
	write(text: string): Promise<void>
}

/** Where the files of an export go: a zip archive, or nowhere when only the counts matter. */
export interface ExportSink {
	file(name: string, write: (file: FileWriter) => Promise<void>): Promise<{ bytes: number }>
	finish(): Promise<void>
}

/** Where the bytes of an export go: the writer of a stream, or a writer that also keeps them. */
export interface ByteWriter {
	write(bytes: Uint8Array): Promise<void>
	close(): Promise<void>
}

/** Text in UTF-8 that is joined into chunks before it goes on. */
class Chunker {
	private parts: string[] = []
	private length = 0
	private readonly encoder = new TextEncoder()
	bytes = 0
	crc = 0

	constructor(private readonly send: (bytes: Uint8Array) => Promise<void>) {}

	async write(text: string) {
		this.parts.push(text)
		this.length += text.length
		if (this.length >= chunkSize) await this.flush()
	}

	async flush() {
		if (!this.parts.length) return
		const bytes = this.encoder.encode(this.parts.join(''))
		this.parts = []
		this.length = 0
		this.bytes += bytes.length
		this.crc = crc32(bytes, this.crc)
		await this.send(bytes)
	}
}

/** Counts the bytes of each file and writes nothing. */
export class CountingSink implements ExportSink {
	async file(_name: string, write: (file: FileWriter) => Promise<void>) {
		const chunker = new Chunker(async () => {})
		await write(chunker)
		await chunker.flush()
		return { bytes: chunker.bytes }
	}

	async finish() {}
}

/** Writes the one file of a download as it is, with no archive around it. */
export class StreamSink implements ExportSink {
	constructor(private readonly out: ByteWriter) {}

	async file(_name: string, write: (file: FileWriter) => Promise<void>) {
		const chunker = new Chunker((bytes) => this.out.write(bytes))
		await write(chunker)
		await chunker.flush()
		return { bytes: chunker.bytes }
	}

	async finish() {
		await this.out.close()
	}
}

export class ZipWriter implements ExportSink {
	private offset = 0
	private readonly files: Written[] = []
	private readonly encoder = new TextEncoder()
	private readonly stamp: { time: number; day: number }

	constructor(private readonly out: ByteWriter, date = new Date()) {
		this.stamp = dosTime(date)
	}

	private async emit(bytes: Uint8Array) {
		this.offset += bytes.length
		if (this.offset > limit) throw new Error('The archive is larger than 4 GiB.')
		await this.out.write(bytes)
	}

	/** Writes one file. `write` gives the text of the file in parts. */
	async file(path: string, write: (file: FileWriter) => Promise<void>) {
		const name = this.encoder.encode(path)
		const offset = this.offset
		const header = new DataView(new ArrayBuffer(30))
		header.setUint32(0, 0x04034b50, true)
		header.setUint16(4, 20, true)
		// Bit 3: sizes and CRC follow the data. Bit 11: the name is UTF-8.
		header.setUint16(6, 0x0808, true)
		header.setUint16(8, 8, true)
		header.setUint16(10, this.stamp.time, true)
		header.setUint16(12, this.stamp.day, true)
		header.setUint16(26, name.length, true)
		await this.emit(new Uint8Array(header.buffer))
		await this.emit(name)

		const deflate = new CompressionStream('deflate-raw')
		const input = deflate.writable.getWriter()
		let compressed = 0
		const pump = (async () => {
			const reader = deflate.readable.getReader()
			while (true) {
				const { done, value } = await reader.read()
				if (done) return
				compressed += value.length
				await this.emit(value)
			}
		})()
		const chunker = new Chunker((bytes) => input.write(bytes))
		try {
			await write(chunker)
			await chunker.flush()
			await input.close()
		} catch (error) {
			await input.abort(error).catch(() => {})
			await pump.catch(() => {})
			throw error
		}
		await pump
		if (chunker.bytes > limit) throw new Error(`${path} is larger than 4 GiB.`)

		const descriptor = new DataView(new ArrayBuffer(16))
		descriptor.setUint32(0, 0x08074b50, true)
		descriptor.setUint32(4, chunker.crc, true)
		descriptor.setUint32(8, compressed, true)
		descriptor.setUint32(12, chunker.bytes, true)
		await this.emit(new Uint8Array(descriptor.buffer))
		this.files.push({ name, crc: chunker.crc, compressed, size: chunker.bytes, offset })
		return { bytes: chunker.bytes }
	}

	/** Writes the central directory and the end record, and closes the stream. */
	async finish() {
		const start = this.offset
		for (const file of this.files) {
			const entry = new DataView(new ArrayBuffer(46))
			entry.setUint32(0, 0x02014b50, true)
			entry.setUint16(4, 20, true)
			entry.setUint16(6, 20, true)
			entry.setUint16(8, 0x0808, true)
			entry.setUint16(10, 8, true)
			entry.setUint16(12, this.stamp.time, true)
			entry.setUint16(14, this.stamp.day, true)
			entry.setUint32(16, file.crc, true)
			entry.setUint32(20, file.compressed, true)
			entry.setUint32(24, file.size, true)
			entry.setUint16(28, file.name.length, true)
			entry.setUint32(42, file.offset, true)
			await this.emit(new Uint8Array(entry.buffer))
			await this.emit(file.name)
		}
		const end = new DataView(new ArrayBuffer(22))
		end.setUint32(0, 0x06054b50, true)
		end.setUint16(8, this.files.length, true)
		end.setUint16(10, this.files.length, true)
		end.setUint32(12, this.offset - start, true)
		end.setUint32(16, start, true)
		await this.emit(new Uint8Array(end.buffer))
		await this.out.close()
	}
}
