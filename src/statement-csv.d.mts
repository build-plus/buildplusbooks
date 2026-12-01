export class StatementFileError extends Error {}

export const MAX_ROWS: number
export const MAX_CHARS: number
export const MAX_POST_ROWS: number

export function readStatementCsv(csv: string, maxRows?: number): {
	header: string
	names: string[]
	rows: { rowNumber: number; text: string; values: string[] }[]
}

export function parseStatementDate(value: string, format?: 'iso' | 'mdy' | 'dmy'): string
export function hashStatementText(text: string): Promise<string>
