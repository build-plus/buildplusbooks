/** Shared SQL fragments used across ledger, reconciliation, exports, and scenario queries. */

/** Splits a 64-bit integer SUM into high/low columns to avoid IEEE-754 precision loss across D1 JSON. */
export const exactSumSql = (expr: string, prefix = '') =>
	`CAST(SUM((${expr}) / 1000000) AS TEXT) AS ${prefix}high, CAST(SUM((${expr}) % 1000000) AS TEXT) AS ${prefix}low`

export const parseExactSum = (high: string | number | null | undefined, low: string | number | null | undefined): bigint =>
	BigInt(high ?? 0) * 1_000_000n + BigInt(low ?? 0)

/** Subquery resolving an access grant's display name. */
export const grantNameSql = (column: string) => `(SELECT name FROM access_grants WHERE id = ${column})`

/** Condition for a live statement row (neither superseded by a later import nor marked duplicate). */
export const liveRowSql = (alias: string) => `(
	NOT EXISTS (SELECT 1 FROM bank_import_rows AS later WHERE later.supersedes_source_key = ${alias}.source_key)
	AND NOT EXISTS (SELECT 1 FROM bank_import_duplicates AS withdrawn WHERE withdrawn.source_key = ${alias}.source_key)
)`

/** Condition for a posted journal entry that has not been reversed (via reverses_entry_id). */
export const unreversedByIdSql = (entryExpr: string) =>
	`NOT EXISTS (SELECT 1 FROM journal_entries AS rev WHERE rev.reverses_entry_id = ${entryExpr} AND rev.posted = 1)`

/** Condition for a live statement row whose posted journal entry has not been reversed. */
export const liveUnreversedRowSql = (alias: string) =>
	`${liveRowSql(alias)} AND ${unreversedByIdSql(`${alias}.journal_entry_id`)}`
