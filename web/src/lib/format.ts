/** Joins class names, leaving out the empty ones. */
export function cn(...names: (string | false | null | undefined)[]) {
	return names.filter(Boolean).join(' ')
}

/**
 * Formats signed minor units in the currency of the Books. BigInt keeps each
 * digit of a large amount; Intl only places the separators and the symbol.
 */
export function moneyFormatter(currency: string, scale: number) {
	const formatter = new Intl.NumberFormat('en-US', {
		style: 'currency',
		currency,
		minimumFractionDigits: scale,
		maximumFractionDigits: scale,
	})
	const divisor = 10n ** BigInt(scale)
	return (amount: string | bigint) => {
		const value = BigInt(amount)
		const magnitude = value < 0n ? -value : value
		const fraction = (magnitude % divisor).toString().padStart(scale, '0')
		const text = formatter
			.formatToParts(magnitude / divisor)
			.map((part) => (part.type === 'fraction' ? fraction : part.value))
			.join('')
		return value < 0n ? `-${text}` : text
	}
}

/** Minor units as a plain decimal, such as -1280.50, which a spreadsheet reads as a number. */
export function plainAmount(amount: string | bigint, scale: number) {
	const value = BigInt(amount)
	const magnitude = value < 0n ? -value : value
	const divisor = 10n ** BigInt(scale)
	const whole = (magnitude / divisor).toString()
	const text = scale ? `${whole}.${(magnitude % divisor).toString().padStart(scale, '0')}` : whole
	return value < 0n ? `-${text}` : text
}

const day = (value: string) => new Date(`${value}T12:00:00Z`)

/** Nov 3, 2026 */
export const shortDate = (value: string) =>
	day(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

/** November 3, 2026 */
export const longDate = (value: string) =>
	day(value).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

/** October 2026 */
export const monthLabel = (value: string) =>
	day(value).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })

/** November */
export const monthName = (value: string) =>
	day(value).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })

/** A timestamp of the Ledger in the time zone of the Books: Nov 3, 2026, 4:05 PM. */
export const timestamp = (value: string, timeZone: string) =>
	new Date(value).toLocaleString('en-US', {
		month: 'short',
		day: 'numeric',
		year: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		timeZone,
	})

export const plural = (count: number, one: string, many = `${one}s`) =>
	`${count.toLocaleString('en-US')} ${count === 1 ? one : many}`
