import { z } from "zod";

export class LedgerError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "LedgerError";
  }
}

const identifier = z.string().trim().min(1).max(160);
const label = z.string().trim().min(1).max(240);
const dimensionId = z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const codingValue = z.string().trim().min(1).max(240);
const classification = z.enum(["asset", "liability", "equity", "revenue", "expense"]);
const normalBalance = z.enum(["debit", "credit"]);
const currencyCode = z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code.");
const currencyScale = z.number().int().min(0).max(4);
const source = z.object({
  type: z.string().max(64).regex(/^[a-z][a-z0-9_-]*$/),
  id: identifier,
});

const accountSchema = z.object({
  id: identifier,
  name: label,
  normalBalance,
  classification,
  description: z.string().max(2000).nullish(),
});

const dimensionSchema = z.object({
  id: dimensionId,
  name: label,
  values: z.array(codingValue).max(250),
});

const codingRuleSchema = z.object({ accountId: identifier, dimensionId });
const codingSchema = z.record(dimensionId, codingValue)
  .refine((coding) => Object.keys(coding).length <= 50, "Use at most 50 dimensions on a line.");

export const configureBooksSchema = z.object({
  name: label.optional(),
  currency: currencyCode.optional(),
  currencyScale: currencyScale.optional(),
  receivableAccountId: identifier.nullable().optional(),
  taxPayableAccountId: identifier.nullable().optional(),
  accounts: z.array(accountSchema).max(250).optional(),
  dimensions: z.array(dimensionSchema).max(50).optional(),
  requiredCoding: z.array(codingRuleSchema).max(250).optional(),
});

const maxLineAmount = 9_000_000_000_000_000n;
const lineAmount = z.string()
  .regex(/^-?[1-9][0-9]{0,15}$/, "Enter a nonzero amount in minor units as an integer string.")
  .refine(
    (amount) => {
      if (!/^-?[1-9][0-9]{0,15}$/.test(amount)) return false;
      const cents = BigInt(amount);
      return cents >= -maxLineAmount && cents <= maxLineAmount;
    },
    "The amount is outside the supported range.",
  );
const postLineSchema = z.object({
  accountId: identifier,
  amount: lineAmount,
  coding: codingSchema.optional(),
  source: source.optional(),
});

export const postJournalEntrySchema = z.object({
  postingDate: z.iso.date(),
  eventDate: z.iso.date().optional(),
  memo: z.string().max(2000).optional(),
  idempotencyKey: z.string().trim().min(1).max(240),
  source: source.optional(),
  contactId: identifier.optional(),
  lines: z.array(postLineSchema).min(2).max(200),
});

export const reverseJournalEntrySchema = postJournalEntrySchema.pick({
  postingDate: true,
  idempotencyKey: true,
}).extend({ entryId: identifier });

export const listJournalEntriesSchema = z.object({
  accountId: identifier.optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  cursor: z.string().min(1).max(1000).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const getJournalEntrySchema = z.object({ entryId: identifier });
export const profitAndLossSchema = z.object({ from: z.iso.date(), to: z.iso.date() });
export const balanceSheetSchema = z.object({ asOf: z.iso.date() });

const booksSchema = z.object({
  name: label,
  currency: currencyCode,
  currencyScale,
  receivableAccountId: identifier.nullable(),
  taxPayableAccountId: identifier.nullable(),
});
type Books = z.infer<typeof booksSchema>;
type BooksConfig = {
  books: Books | null;
  accounts: z.infer<typeof accountSchema>[];
  dimensions: z.infer<typeof dimensionSchema>[];
  requiredCoding: z.infer<typeof codingRuleSchema>[];
};
type BooksInput = z.infer<typeof configureBooksSchema>;
type JournalInput = z.infer<typeof postJournalEntrySchema>;
type JournalListInput = z.infer<typeof listJournalEntriesSchema>;

const booksSelect = `
  SELECT name, currency, currency_scale AS currencyScale,
    receivable_account_id AS receivableAccountId, tax_payable_account_id AS taxPayableAccountId
  FROM books WHERE id = 1
`;

async function currentBooks(db: D1Database) {
  return db.prepare(booksSelect).first<Books>();
}

export async function getBooksConfig(db: D1Database): Promise<BooksConfig> {
  const snapshot = await db.prepare(`
    SELECT
      (SELECT json_object(
        'name', name, 'currency', currency, 'currencyScale', currencyScale,
        'receivableAccountId', receivableAccountId, 'taxPayableAccountId', taxPayableAccountId
      ) FROM (${booksSelect})) AS books,
      (SELECT json_group_array(json_object(
        'id', id, 'name', name, 'normalBalance', normal_balance,
        'classification', classification, 'description', description
      )) FROM (SELECT * FROM accounts ORDER BY name COLLATE NOCASE, id)) AS accounts,
      (SELECT json_group_array(json_object(
        'id', dimension.id, 'name', dimension.name, 'values', json(
          (SELECT json_group_array(value) FROM (
            SELECT value FROM dimension_values WHERE dimension_id = dimension.id ORDER BY value
          ))
        )
      )) FROM (SELECT * FROM dimensions ORDER BY name COLLATE NOCASE, id) AS dimension) AS dimensions,
      (SELECT json_group_array(json_object('accountId', account_id, 'dimensionId', dimension_id))
       FROM account_required_dimensions) AS requiredCoding
  `).first<{ books: string | null; accounts: string; dimensions: string; requiredCoding: string }>();

  if (!snapshot) throw new Error("The Books configuration query returned no data.");
  return {
    books: snapshot.books === null ? null : booksSchema.parse(JSON.parse(snapshot.books)),
    accounts: z.array(accountSchema).parse(JSON.parse(snapshot.accounts)),
    dimensions: z.array(dimensionSchema.extend({ values: z.array(codingValue) })).parse(JSON.parse(snapshot.dimensions)),
    requiredCoding: z.array(codingRuleSchema).parse(JSON.parse(snapshot.requiredCoding)),
  };
}

const knownDatabaseErrors = [
  ["Use an Asset account for receivables", "Use an Asset account for receivables and a Liability account for tax payable.", 400],
  ["The Books currency and scale stay fixed", "The Books currency and scale stay fixed after the first posting.", 409],
  ["This Ledger Account class is in use", "This Ledger Account class is in use.", 409],
  ["Configure the Books before posting", "Configure the Books before posting.", 409],
  ["missing required coding", "A Journal Line is missing required coding.", 400],
  ["A reversal must offset every line", "A reversal must offset every line in the original Journal Entry.", 409],
  ["FOREIGN KEY constraint failed", "An account, contact, or coding value does not exist.", 400],
] satisfies [string, string, number][];

function databaseError(error: unknown): never {
  if (error instanceof Error) {
    const match = knownDatabaseErrors.find(([fragment]) => error.message.includes(fragment));
    if (match) throw new LedgerError(match[1], match[2]);
  }
  throw error;
}

function defaultCurrencyScale(currency: string) {
  return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
}

export async function configureBooks(db: D1Database, input: BooksInput): Promise<BooksConfig> {
  const config = configureBooksSchema.parse(input);
  const existing = await currentBooks(db);
  const name = config.name ?? existing?.name;
  const currency = config.currency ?? existing?.currency;
  if (!name || !currency) throw new LedgerError("Set the Books name and currency first.");

  const scale = config.currencyScale
    ?? (existing && existing.currency === currency ? existing.currencyScale : defaultCurrencyScale(currency));
  const statements: D1PreparedStatement[] = [];

  if (config.accounts?.length) {
    statements.push(db.prepare(`
      INSERT INTO accounts (id, name, normal_balance, classification, description)
      SELECT json_extract(value, '$.id'), json_extract(value, '$.name'),
        json_extract(value, '$.normalBalance'), json_extract(value, '$.classification'),
        json_extract(value, '$.description')
      FROM json_each(?) WHERE 1
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, normal_balance = excluded.normal_balance,
        classification = excluded.classification, description = excluded.description
    `).bind(JSON.stringify(config.accounts)));
  }

  if (config.dimensions?.length) {
    const dimensions = JSON.stringify(config.dimensions);
    statements.push(db.prepare(`
      INSERT INTO dimensions (id, name)
      SELECT json_extract(value, '$.id'), json_extract(value, '$.name') FROM json_each(?) WHERE 1
      ON CONFLICT(id) DO UPDATE SET name = excluded.name
    `).bind(dimensions));
    statements.push(db.prepare(`
      INSERT INTO dimension_values (dimension_id, value)
      SELECT json_extract(dimension.value, '$.id'), code.value
      FROM json_each(?) AS dimension
      JOIN json_each(dimension.value, '$.values') AS code WHERE 1
      ON CONFLICT DO NOTHING
    `).bind(dimensions));
  }

  if (config.requiredCoding !== undefined) {
    statements.push(db.prepare("DELETE FROM account_required_dimensions"));
    statements.push(db.prepare(`
      INSERT INTO account_required_dimensions (account_id, dimension_id)
      SELECT json_extract(value, '$.accountId'), json_extract(value, '$.dimensionId')
      FROM json_each(?) WHERE 1 ON CONFLICT DO NOTHING
    `).bind(JSON.stringify(config.requiredCoding)));
  }

  statements.push(db.prepare(`
    INSERT INTO books (id, name, currency, currency_scale, receivable_account_id, tax_payable_account_id)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = CASE WHEN ? THEN excluded.name ELSE books.name END,
      currency = CASE WHEN ? THEN excluded.currency ELSE books.currency END,
      currency_scale = CASE WHEN ? THEN excluded.currency_scale ELSE books.currency_scale END,
      receivable_account_id = CASE WHEN ? THEN excluded.receivable_account_id ELSE books.receivable_account_id END,
      tax_payable_account_id = CASE WHEN ? THEN excluded.tax_payable_account_id ELSE books.tax_payable_account_id END
  `).bind(
    name, currency, scale,
    config.receivableAccountId === undefined ? (existing?.receivableAccountId ?? null) : config.receivableAccountId,
    config.taxPayableAccountId === undefined ? (existing?.taxPayableAccountId ?? null) : config.taxPayableAccountId,
    Number(config.name !== undefined), Number(config.currency !== undefined),
    Number(config.currencyScale !== undefined || config.currency !== undefined),
    Number(config.receivableAccountId !== undefined), Number(config.taxPayableAccountId !== undefined),
  ));

  try {
    await db.batch(statements);
  } catch (error) {
    databaseError(error);
  }
  return getBooksConfig(db);
}

type Source = z.infer<typeof source>;

function sourceRef(type: string | null, id: string | null): Source | null {
  return type !== null && id !== null ? { type, id } : null;
}

function orderedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderedJson);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, orderedJson(Reflect.get(value, key))]),
  );
}

async function requestHash(input: JournalInput, reversesEntryId: string | null) {
  const bytes = new TextEncoder().encode(JSON.stringify(orderedJson({ input, reversesEntryId })));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (part) => part.toString(16).padStart(2, "0")).join("");
}

async function existingEntry(db: D1Database, idempotencyKey: string, hash: string) {
  const existing = await db.prepare(`
    SELECT id, request_hash AS requestHash FROM journal_entries WHERE idempotency_key = ? AND posted = 1
  `).bind(idempotencyKey).first<{ id: string; requestHash: string }>();
  if (!existing) return null;
  if (existing.requestHash !== hash) {
    throw new LedgerError("This idempotency key already belongs to a different Journal Entry.", 409);
  }
  return getJournalEntry(db, existing.id);
}

type PostOptions = { after?: (entryId: string) => D1PreparedStatement[] };

export async function postJournalEntry(db: D1Database, input: JournalInput, options: PostOptions = {}) {
  return post(db, postJournalEntrySchema.parse(input), null, options);
}

async function post(
  db: D1Database,
  input: JournalInput,
  reversesEntryId: string | null,
  options: PostOptions = {},
) {
  if (input.lines.reduce((sum, line) => sum + BigInt(line.amount), 0n) !== 0n) {
    throw new LedgerError("A Journal Entry requires at least two nonzero lines that sum to zero.");
  }

  const hash = await requestHash(input, reversesEntryId);
  const retry = await existingEntry(db, input.idempotencyKey, hash);
  if (retry) return retry;

  const id = crypto.randomUUID();
  const statements = [db.prepare(`
    INSERT INTO journal_entries (id, posting_date, event_date, memo, idempotency_key, request_hash,
      recorded_at, source_type, source_id, contact_id, reverses_entry_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, input.postingDate, input.eventDate ?? null, input.memo ?? null, input.idempotencyKey, hash,
    new Date().toISOString(), input.source?.type ?? null, input.source?.id ?? null, input.contactId ?? null,
    reversesEntryId)];

  const lines = JSON.stringify(input.lines.map((line) => ({ ...line, id: crypto.randomUUID() })));
  statements.push(db.prepare(`
      INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount, source_type, source_id)
      SELECT json_extract(value, '$.id'), ?, CAST(key AS INTEGER) + 1, json_extract(value, '$.accountId'),
        CAST(json_extract(value, '$.amount') AS INTEGER), json_extract(value, '$.source.type'),
        json_extract(value, '$.source.id')
      FROM json_each(?)
    `).bind(id, lines));
  statements.push(db.prepare(`
    INSERT INTO journal_line_coding (line_id, dimension_id, value)
    SELECT json_extract(line.value, '$.id'), code.key, code.value
    FROM json_each(?) AS line JOIN json_each(line.value, '$.coding') AS code
  `).bind(lines));
  statements.push(db.prepare("UPDATE journal_entries SET posted = 1 WHERE id = ?").bind(id));
  statements.push(...(options.after?.(id) ?? []));

  try {
    await db.batch(statements);
  } catch (error) {
    const concurrent = await existingEntry(db, input.idempotencyKey, hash);
    if (concurrent) return concurrent;
    if (reversesEntryId) {
      const reversal = await db.prepare(`
        SELECT id FROM journal_entries WHERE reverses_entry_id = ? AND posted = 1
      `).bind(reversesEntryId).first<{ id: string }>();
      if (reversal) throw new LedgerError("This Journal Entry already has a reversal.", 409);
    }
    databaseError(error);
  }

  return getJournalEntry(db, id);
}

export async function reverseJournalEntry(db: D1Database, input: z.infer<typeof reverseJournalEntrySchema>) {
  const original = await getJournalEntry(db, input.entryId);
  const reversed = postJournalEntrySchema.parse({
    postingDate: input.postingDate,
    idempotencyKey: input.idempotencyKey,
    memo: original.memo ? `Reversal of ${original.memo}`.slice(0, 2000) : "Reversal",
    source: { type: "reversal", id: original.id },
    contactId: original.contactId ?? undefined,
    lines: original.lines.map((line) => ({
      accountId: line.accountId,
      amount: (-BigInt(line.amount)).toString(),
      coding: line.coding,
      source: line.source ?? undefined,
    })),
  });
  return post(db, reversed, original.id);
}

type JournalEntryRow = {
  id: string;
  postingDate: string;
  eventDate: string | null;
  memo: string | null;
  recordedAt: string;
  sourceType: string | null;
  sourceId: string | null;
  contactId: string | null;
  reversesEntryId: string | null;
  reversedByEntryId: string | null;
};

type JournalLineRow = {
  id: string;
  accountId: string;
  accountName: string;
  amount: string;
  sourceType: string | null;
  sourceId: string | null;
  coding: string;
};

export async function getJournalEntry(db: D1Database, id: string) {
  const entry = await db.prepare(`
    SELECT entry.id, entry.posting_date AS postingDate, entry.event_date AS eventDate, entry.memo,
      entry.recorded_at AS recordedAt, entry.source_type AS sourceType, entry.source_id AS sourceId,
      entry.contact_id AS contactId, entry.reverses_entry_id AS reversesEntryId,
      (SELECT reversal.id FROM journal_entries AS reversal
        WHERE reversal.reverses_entry_id = entry.id AND reversal.posted = 1) AS reversedByEntryId
    FROM journal_entries AS entry WHERE entry.id = ? AND entry.posted = 1
  `).bind(id).first<JournalEntryRow>();

  if (!entry) throw new LedgerError("Journal Entry not found.", 404);
  const { sourceType, sourceId, ...header } = entry;
  const entrySource = sourceRef(sourceType, sourceId);
  const { results } = await db.prepare(`
    SELECT line.id, account.id AS accountId, account.name AS accountName, CAST(line.amount AS TEXT) AS amount,
      line.source_type AS sourceType, line.source_id AS sourceId,
      (SELECT json_group_object(code.dimension_id, code.value) FROM journal_line_coding AS code
       WHERE code.line_id = line.id) AS coding
    FROM journal_lines AS line JOIN accounts AS account ON account.id = line.account_id
    WHERE line.entry_id = ? ORDER BY line.line_number
  `).bind(id).all<JournalLineRow>();

  return {
    ...header,
    source: entrySource,
    lines: results.map(({ sourceType: type, sourceId: ref, coding, ...line }) => ({
      ...line,
      coding: codingSchema.parse(JSON.parse(coding)),
      source: sourceRef(type, ref) ?? entrySource,
    })),
  };
}

const cursorSchema = z.object({
  postingDate: z.iso.date(),
  entryId: identifier,
  accountId: identifier.nullable(),
  from: z.iso.date().nullable(),
  to: z.iso.date().nullable(),
});

function checkDateRange(from?: string, to?: string) {
  if (from && to && from > to) throw new LedgerError("The start date must come before or equal the end date.");
}

function parsePageCursor(input: JournalListInput): z.infer<typeof cursorSchema> | null {
  if (!input.cursor) return null;
  try {
    const bytes = Uint8Array.from(atob(input.cursor), (character) => character.charCodeAt(0));
    const data = cursorSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
    if (data.accountId === (input.accountId ?? null) && data.from === (input.from ?? null)
      && data.to === (input.to ?? null)) return data;
  } catch {
    // Invalid cursors share one error.
  }
  throw new LedgerError("The page cursor is invalid for these filters.");
}

type JournalHeader = {
  id: string;
  postingDate: string;
  memo: string | null;
  debit: string;
  credit: string;
};

export async function listJournalEntries(db: D1Database, input: JournalListInput = {}) {
  checkDateRange(input.from, input.to);
  const cursor = parsePageCursor(input);
  const limit = input.limit ?? 50;
  const scope = {
    accountId: input.accountId ?? null,
    from: input.from ?? null,
    to: input.to ?? null,
  };
  const conditions = ["entry.posted = 1"];
  const params: (string | number)[] = [];

  if (scope.from) {
    conditions.push("entry.posting_date >= ?");
    params.push(scope.from);
  }
  if (scope.to) {
    conditions.push("entry.posting_date <= ?");
    params.push(scope.to);
  }
  if (cursor) {
    conditions.push("(entry.posting_date, entry.id) < (?, ?)");
    params.push(cursor.postingDate, cursor.entryId);
  }
  if (scope.accountId) {
    conditions.push("EXISTS (SELECT 1 FROM journal_lines WHERE entry_id = entry.id AND account_id = ?)");
    params.push(scope.accountId);
  }

  const { results } = await db.prepare(`
    WITH page AS (
      SELECT entry.id, entry.posting_date, entry.memo FROM journal_entries AS entry
      WHERE ${conditions.join(" AND ")}
      ORDER BY entry.posting_date DESC, entry.id DESC LIMIT ?
    )
    SELECT page.id, page.posting_date AS postingDate, page.memo,
      CAST(SUM(CASE WHEN line.amount > 0 THEN line.amount ELSE 0 END) AS TEXT) AS debit,
      CAST(SUM(CASE WHEN line.amount < 0 THEN -line.amount ELSE 0 END) AS TEXT) AS credit
    FROM page JOIN journal_lines AS line ON line.entry_id = page.id
    WHERE (? IS NULL OR line.account_id = ?)
    GROUP BY page.id, page.posting_date, page.memo ORDER BY page.posting_date DESC, page.id DESC
  `).bind(...params, limit + 1, scope.accountId, scope.accountId).all<JournalHeader>();

  const entries = results.slice(0, limit);
  const last = entries.at(-1);
  const nextCursor = results.length > limit && last
    ? btoa(String.fromCharCode(...new TextEncoder().encode(
      JSON.stringify({ ...scope, postingDate: last.postingDate, entryId: last.id }),
    )))
    : null;
  return { entries, nextCursor };
}

type TotalRow = {
  accountId: string;
  accountName: string;
  normalBalance: z.infer<typeof normalBalance>;
  classification: z.infer<typeof classification>;
  high: string;
  low: string;
  currency: string;
};

const totalBase = 1_000_000;

async function reportTotals(db: D1Database, from: string | null, to: string, profitOnly: boolean) {
  const { results } = await db.prepare(`
    WITH totals AS (
      SELECT line.account_id,
        CAST(SUM(line.amount / ${totalBase}) AS TEXT) AS high,
        CAST(SUM(line.amount % ${totalBase}) AS TEXT) AS low
      FROM journal_lines AS line JOIN journal_entries AS entry ON line.entry_id = entry.id
      WHERE entry.posted = 1 AND entry.posting_date <= ? AND (? IS NULL OR entry.posting_date >= ?)
      GROUP BY line.account_id
    )
    SELECT account.id AS accountId, account.name AS accountName, account.normal_balance AS normalBalance,
      account.classification, COALESCE(totals.high, '0') AS high, COALESCE(totals.low, '0') AS low, books.currency
    FROM books LEFT JOIN accounts AS account
      ON (? = 0 OR account.classification IN ('revenue', 'expense'))
    LEFT JOIN totals ON totals.account_id = account.id
    WHERE books.id = 1 ORDER BY account.name COLLATE NOCASE, account.id
  `).bind(to, from, from, Number(profitOnly)).all<TotalRow | (Omit<TotalRow, "accountId"> & { accountId: null })>();
  const first = results[0];
  if (!first) throw new LedgerError("Configure the Books before running reports.", 409);

  const accounts = results.flatMap(({ high, low, currency: _currency, ...account }) => {
    if (account.accountId === null) return [];
    const signed = BigInt(high) * BigInt(totalBase) + BigInt(low);
    return [{
      ...account,
      signedAmount: signed.toString(),
      amount: (account.normalBalance === "debit" ? signed : -signed).toString(),
    }];
  });
  const totals = { asset: 0n, liability: 0n, equity: 0n, revenue: 0n, expense: 0n };
  for (const account of accounts) totals[account.classification] += BigInt(account.signedAmount);

  return { currency: first.currency, accounts, totals };
}

export async function getProfitAndLoss(db: D1Database, { from, to }: z.infer<typeof profitAndLossSchema>) {
  checkDateRange(from, to);
  const { currency, accounts, totals } = await reportTotals(db, from, to, true);
  return {
    currency, from, to, accounts,
    revenue: (-totals.revenue).toString(),
    expenses: totals.expense.toString(),
    netProfit: (-totals.revenue - totals.expense).toString(),
  };
}

export async function getBalanceSheet(db: D1Database, { asOf }: z.infer<typeof balanceSheetSchema>) {
  const { currency, accounts, totals } = await reportTotals(db, null, asOf, false);
  const earnings = -totals.revenue - totals.expense;
  return {
    currency, asOf,
    accounts: accounts.filter((account) => account.classification !== "revenue" && account.classification !== "expense"),
    assets: totals.asset.toString(),
    liabilities: (-totals.liability).toString(),
    postedEquity: (-totals.equity).toString(),
    earnings: earnings.toString(),
    equity: (-totals.equity + earnings).toString(),
  };
}
