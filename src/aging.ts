/** An issued Invoice or an approved Bill with a balance at the report date. */
export type OpenDocument = {
	id: string
	number: string
	contactId: string
	contactName: string
	date: string
	dueDate: string | null
	balance: bigint
}

const buckets = ['current', 'days1To30', 'days31To60', 'days61To90', 'over90'] as const

/**
 * Puts each open document in a bucket by the days past its due date at
 * `asOf`. A document with no due date is due on its own date.
 */
export function ageDocuments(documents: OpenDocument[], asOf: string) {
	const totals = { current: 0n, days1To30: 0n, days31To60: 0n, days61To90: 0n, over90: 0n }
	let total = 0n
	const rows = documents.map(({ balance, ...document }) => {
		const due = document.dueDate ?? document.date
		const daysPastDue = Math.round((Date.parse(asOf) - Date.parse(due)) / 86_400_000)
		const bucket = buckets[daysPastDue <= 0 ? 0 : Math.min(4, Math.ceil(daysPastDue / 30))]
		totals[bucket] += balance
		total += balance
		return { ...document, daysPastDue: Math.max(0, daysPastDue), bucket, balance: balance.toString() }
	})
	return {
		rows,
		totals: {
			...Object.fromEntries(buckets.map((bucket) => [bucket, totals[bucket].toString()])),
			total: total.toString(),
		} as Record<(typeof buckets)[number] | 'total', string>,
		total,
	}
}
