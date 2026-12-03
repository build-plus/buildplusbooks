/** Shared SQL fragments used across ledger, reconciliation, exports, and scenario queries. */

/** Splits a 64-bit integer SUM into high/low columns to avoid IEEE-754 precision loss across D1 JSON. */
export const exactSumSql = (expr: string, prefix = '') =>
	`CAST(SUM((${expr}) / 1000000) AS TEXT) AS ${prefix}high, CAST(SUM((${expr}) % 1000000) AS TEXT) AS ${prefix}low`

export const parseExactSum = (high: string | number | null | undefined, low: string | number | null | undefined): bigint =>
	BigInt(high ?? 0) * 1_000_000n + BigInt(low ?? 0)

/** Subquery resolving an access grant's display name. */
export const grantNameSql = (column: string) => `(SELECT name FROM access_grants WHERE id = ${column})`

/** The effective date of a statement row on its bank statement: post date when present, else bank date. */
export const statementDateSql = (alias: string) => `COALESCE(${alias}.post_date, ${alias}.bank_date)`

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

/**
 * Recursive tail steps of the reclass chain CTE (`chain(row_id, entry_id, named)`):
 * follows entry-level reclasses, line-level reclasses, and their reversals.
 * Uses CROSS JOIN and unary `+` so D1 uses the source index without planner stats.
 */
export const reclassChainTailSql = `
	UNION
	SELECT chain.row_id, reclass.id, NULL FROM chain CROSS JOIN journal_entries AS reclass
		ON reclass.source_type = 'reclass' AND reclass.source_id = chain.entry_id AND reclass.posted = 1
			AND +reclass.reverses_entry_id IS NULL
	UNION
	SELECT chain.row_id, reclass.id, chain.entry_id FROM chain CROSS JOIN journal_lines AS named
		ON named.source_type = 'reclass' AND named.source_id = chain.entry_id
	JOIN journal_entries AS reclass ON reclass.id = named.entry_id AND reclass.posted = 1
		AND +reclass.reverses_entry_id IS NULL
		AND NOT (reclass.source_type IS 'reclass' AND reclass.source_id IS chain.entry_id)
	UNION
	SELECT chain.row_id, reversal.id, chain.named FROM chain JOIN journal_entries AS reversal
		ON reversal.reverses_entry_id = chain.entry_id AND reversal.posted = 1
`

/**
 * CTEs `counted` and `net` resolving the net counterpart lines of each statement
 * row after reclasses, excluding lines linked back to the statement account.
 */
export const reclassNetCtesSql = (fromExtra: string, accountExpr: string) => `
	counted AS (
		SELECT DISTINCT chain.row_id, line.id, line.account_id, line.amount
		FROM chain ${fromExtra}
		JOIN journal_lines AS line ON line.entry_id = chain.entry_id
		WHERE NOT EXISTS (SELECT 1 FROM bank_import_rows AS linked WHERE linked.journal_line_id = line.id AND linked.account_id = ${accountExpr})
			AND CASE WHEN chain.named IS NULL
				THEN line.source_type IS NOT 'reclass'
					OR line.source_id IN (SELECT entry_id FROM chain AS member WHERE member.row_id = chain.row_id)
				ELSE line.source_type = 'reclass' AND line.source_id = chain.named END
	),
	net AS (
		SELECT row_id, account_id, SUM(amount) AS amount FROM counted
		GROUP BY row_id, account_id HAVING SUM(amount) != 0
	)
`
