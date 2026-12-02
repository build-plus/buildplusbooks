import { z } from "zod";
import { currentActor, hasRole } from "./actor";
import { type Basis, cashAdjustments, type DocumentEntryLine, unappliedAccounts } from "./cash";
import { booksEntityId, changeStatement, diff, diffByKey, isEmpty } from "./changes";

export class LedgerError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "LedgerError";
  }
}

const identifier = z.string().trim().min(1).max(160);
const label = z.string().trim().min(1).max(240);
export const dimensionId = z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const codingValue = z.string().trim().min(1).max(240);
const classification = z.enum(["asset", "liability", "equity", "revenue", "expense"]);
const normalBalance = z.enum(["debit", "credit"]);
const currencyCode = z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code.");
const currencyScale = z.number().int().min(0).max(4);
const source = z.object({
  type: z.string().max(64).regex(/^[a-z][a-z0-9_-]*$/),
  id: identifier,
});

const shortText = z.string().trim().min(1).max(200);
export const postalAddress = z.strictObject({
  line1: shortText,
  line2: shortText.optional(),
  city: shortText.optional(),
  region: shortText.optional(),
  postalCode: shortText.optional(),
  country: z.string().regex(/^[A-Z]{2}$/),
});
/** The details of the business that a customer Invoice shows for its seller. */
const businessSchema = z.strictObject({
  legalName: shortText.optional(),
  email: z.email().max(254).optional(),
  phone: z.string().trim().min(1).max(50).optional(),
  address: postalAddress.optional(),
  taxRegistrationNumber: z.string().trim().min(1).max(100).optional(),
});
const timeZone = z.string().min(1).max(64).refine((zone) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}, "Use an IANA time zone such as America/New_York.");
const fiscalYearStartMonth = z.number().int().min(1).max(12);

/** The part of its statement that an account is in. See migrations/0008_account_sections.sql. */
const accountSection = z.enum(["cash", "current", "noncurrent", "operating", "cost_of_sales", "other"]);
/** The activity of an Asset, Liability, or Equity account in the statement of cash flows. */
const cashFlowActivity = z.enum(["operating", "investing", "financing"]);
type Section = z.infer<typeof accountSection>;
type Activity = z.infer<typeof cashFlowActivity>;
const sectionsOf: Record<z.infer<typeof classification>, Section[]> = {
  asset: ["cash", "current", "noncurrent"],
  liability: ["current", "noncurrent"],
  equity: [],
  revenue: ["operating", "other"],
  expense: ["cost_of_sales", "operating", "other"],
};

/** The section of an account in its statement: the one given, or current for the Balance Sheet and operating for the P&L. */
export function sectionOf(account: { classification: string; section?: string | null }): Section | null {
  if (account.section) return account.section as Section;
  if (account.classification === "asset" || account.classification === "liability") return "current";
  return account.classification === "equity" ? null : "operating";
}

/** The activity of an account in the statement of cash flows. A cash account and a Revenue or Expense account have none. */
export function activityOf(account: { classification: string; section?: string | null; cashFlow?: string | null }): Activity | null {
  if (isProfit(account.classification)) return null;
  const section = sectionOf(account);
  if (section === "cash") return null;
  if (account.cashFlow) return account.cashFlow as Activity;
  if (account.classification === "equity") return "financing";
  if (section === "current") return "operating";
  return account.classification === "asset" ? "investing" : "financing";
}

const accountSchema = z.object({
  id: identifier,
  name: label,
  normalBalance,
  classification,
  description: z.string().max(2000).nullish(),
  /**
   * The part of its statement that the account is in. Asset: cash, current, or noncurrent. Liability: current or
   * noncurrent. Revenue: operating or other. Expense: cost_of_sales, operating, or other. Left out, it keeps its
   * value. null removes it.
   */
  section: accountSection.nullable().optional(),
  /**
   * The activity of an Asset, Liability, or Equity account in the statement of cash flows. Left out, it keeps its
   * value. null removes it, and the section of the account gives the activity.
   */
  cashFlow: cashFlowActivity.nullable().optional(),
  /** Reconcile this Asset or Liability account with bank statements before each close. Left out, it keeps its value. */
  reconcile: z.boolean().optional(),
  /**
   * The day the reconciliation of the account starts. A close of a period that ends before it needs no
   * reconciliation of the account. Left out, it keeps its value. null removes it.
   */
  reconcileFrom: z.iso.date().nullable().optional(),
  /** The bank balance at the start of reconcileFrom in minor units, debit positive. It defaults to 0. Left out, it keeps its value. */
  reconcileOpeningBalance: z.string().regex(/^(0|-?[1-9][0-9]{0,15})$/, "Enter the balance in minor units as an integer string.")
    .refine((value) => BigInt(value) >= -9_000_000_000_000_000n && BigInt(value) <= 9_000_000_000_000_000n,
      "The balance is outside the supported range.")
    .optional(),
});

const dimensionSchema = z.object({
  id: dimensionId,
  name: label,
  values: z.array(codingValue).max(250),
});

const codingRuleSchema = z.object({ accountId: identifier, dimensionId });
const codingSchema = z.record(dimensionId, codingValue)
  .refine((coding) => Object.keys(coding).length <= 50, "Use at most 50 dimensions on a line.");

/** When the coding of a posted entry can change: never, in the open period, or in closed periods too. */
const postedCoding = z.enum(["fixed", "open_periods", "any_period"]);

/** The basis of a report. The Journal is accrual. The cash basis is a view of it. */
export const basisSchema = z.enum(["accrual", "cash"])
  .describe("accrual (the default) or cash. On the cash basis, Invoice revenue and Bill costs count when paid, in proportion to each payment. The reportBasis of the Books in get_books_config is the basis the owner files taxes on.");
/** The basis the owner files taxes on. Context only: a report takes its basis from the request. */
const reportBasis = z.enum(["accrual", "cash"]).nullable();

export const configureBooksSchema = z.object({
  name: label.optional(),
  currency: currencyCode.optional(),
  currencyScale: currencyScale.optional(),
  receivableAccountId: identifier.nullable().optional(),
  taxPayableAccountId: identifier.nullable().optional(),
  payableAccountId: identifier.nullable().optional(),
  customerCreditAccountId: identifier.nullable().optional(),
  timeZone: timeZone.optional(),
  fiscalYearStartMonth: fiscalYearStartMonth.optional(),
  business: businessSchema.optional(),
  postedCoding: postedCoding.optional(),
  dualControl: z.boolean().optional()
    .describe("Dual control, off by default. With it on, a close checks that each manual entry of the period has a review by a grant that did not post it, a reconciliation completes by a grant that posted no line of the account in its period, and a close over a failed check needs an owner. Only an owner changes it."),
  productFeedback: z.boolean().optional()
    .describe("Product feedback, off by default. With it off, the browser app shows no Feedback dialog, its page allows no connection to buildplusbooks.com, and an agent sends no feedback about these Books. With it on, a person can send a bug report or a feature request that they wrote to the Build Plus Books inbox. Only an owner changes it."),
  documentRetentionYears: z.number().int().min(0).max(100).optional()
    .describe("How many years the Books keep a stored document after the fiscal year in which it was stored, 7 by default. A change applies to the documents stored after it. purge_document is refused before that date."),
  reportBasis: reportBasis.optional()
    .describe("The basis the owner files taxes on: accrual or cash, or null when unknown. Agents pass it as the basis of reports. Reports use accrual when a request names no basis."),
  accounts: z.array(accountSchema).max(250).optional(),
  removeAccounts: z.array(identifier).min(1).max(250).optional()
    .describe("The IDs of accounts to take out of the chart, such as one added by mistake. An account is removed only when nothing uses it: no Journal Line, statement row, statement balance, or reconciliation, no Invoice or Bill or line of one, no control account setting of the Books, no required coding rule, and no custom scenario. Otherwise the call is refused with what uses it, and nothing changes. The change record keeps the definition of each removed account."),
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

/** Each line names the dimensions to change. A value sets the dimension, and null removes it. */
export const recodeJournalEntrySchema = z.object({
  entryId: identifier,
  lines: z.array(z.object({
    lineId: identifier,
    coding: z.record(dimensionId, codingValue.nullable())
      .refine((coding) => Object.keys(coding).length >= 1 && Object.keys(coding).length <= 50, "Name 1 to 50 dimensions on a line."),
  })).min(1).max(200)
    .refine((lines) => new Set(lines.map(({ lineId }) => lineId)).size === lines.length, "List each Journal Line once."),
  /** Also recode the same lines of the reversal of this entry, or of the entry that it reverses. */
  includeReversal: z.boolean().default(true),
});
export const profitAndLossSchema = z.object({ from: z.iso.date(), to: z.iso.date() });
export const balanceSheetSchema = z.object({ asOf: z.iso.date() });

const booksSchema = z.object({
  name: label,
  currency: currencyCode,
  currencyScale,
  receivableAccountId: identifier.nullable(),
  taxPayableAccountId: identifier.nullable(),
  payableAccountId: identifier.nullable(),
  customerCreditAccountId: identifier.nullable(),
  timeZone,
  fiscalYearStartMonth,
  business: businessSchema,
  postedCoding,
  reportBasis,
  dualControl: z.boolean(),
  productFeedback: z.boolean(),
  documentRetentionYears: z.number().int(),
});
export type Books = z.infer<typeof booksSchema>;
type BooksConfig = {
  books: Books | null;
  closedThrough: string | null;
  accounts: z.infer<typeof accountSchema>[];
  dimensions: z.infer<typeof dimensionSchema>[];
  requiredCoding: z.infer<typeof codingRuleSchema>[];
};
type BooksInput = z.infer<typeof configureBooksSchema>;
type JournalInput = z.infer<typeof postJournalEntrySchema>;
type JournalListInput = z.infer<typeof listJournalEntriesSchema>;

const booksJson = `
  SELECT json_object(
    'name', name, 'currency', currency, 'currencyScale', currency_scale,
    'receivableAccountId', receivable_account_id, 'taxPayableAccountId', tax_payable_account_id,
    'payableAccountId', payable_account_id, 'customerCreditAccountId', customer_credit_account_id,
    'timeZone', time_zone, 'fiscalYearStartMonth', fiscal_year_start_month, 'business', json(business),
    'postedCoding', posted_coding, 'reportBasis', report_basis,
    'dualControl', json(CASE WHEN dual_control = 1 THEN 'true' ELSE 'false' END),
    'productFeedback', json(CASE WHEN product_feedback = 1 THEN 'true' ELSE 'false' END),
    'documentRetentionYears', document_retention_years
  ) FROM books WHERE id = 1
`;

export async function currentBooks(db: D1Database) {
  const row = await db.prepare(`SELECT (${booksJson}) AS books`).first<{ books: string | null }>();
  return row?.books ? booksSchema.parse(JSON.parse(row.books)) : null;
}

/** The current day in a time zone, as `YYYY-MM-DD`. */
export function dayIn(zone: string, now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(now);
}

/** The first day of the fiscal year of `day`, for a fiscal year that starts in `startMonth`. */
export function fiscalYearStart(day: string, startMonth: number) {
  const year = Number(day.slice(0, 4)) - (Number(day.slice(5, 7)) < startMonth ? 1 : 0);
  return `${String(year).padStart(4, "0")}-${String(startMonth).padStart(2, "0")}-01`;
}

const closedThroughSelect = "SELECT MAX(period_end) FROM period_closes WHERE reopened_at IS NULL";

/** The last day of the latest closed period, or null when no period is closed. */
export async function getClosedThrough(db: D1Database) {
  const row = await db.prepare(`SELECT (${closedThroughSelect}) AS closedThrough`)
    .first<{ closedThrough: string | null }>();
  return row?.closedThrough ?? null;
}

export async function getBooksSummary(db: D1Database): Promise<Pick<BooksConfig, "books" | "closedThrough">> {
  const row = await db.prepare(`SELECT (${booksJson}) AS books, (${closedThroughSelect}) AS closedThrough`)
    .first<{ books: string | null; closedThrough: string | null }>();
  return {
    books: row?.books ? booksSchema.parse(JSON.parse(row.books)) : null,
    closedThrough: row?.closedThrough ?? null,
  };
}

/**
 * The settings and chart of the Books as one JSON text. configureBooks
 * compares it inside its batch, so the same state gives the same text.
 */
const configJson = `
  SELECT json_object(
    'books', json((${booksJson})),
    'accounts', json((SELECT json_group_array(json_patch(json_patch(json_patch(json_object(
      'id', id, 'name', name, 'normalBalance', normal_balance,
      'classification', classification, 'description', description,
      'reconcile', json(CASE WHEN reconcile = 1 THEN 'true' ELSE 'false' END)
    ), CASE WHEN reconcile_from IS NULL THEN '{}' ELSE json_object(
      'reconcileFrom', reconcile_from, 'reconcileOpeningBalance', CAST(reconcile_opening_balance AS TEXT)
    ) END), CASE WHEN section IS NULL THEN '{}' ELSE json_object('section', section) END),
    CASE WHEN cash_flow IS NULL THEN '{}' ELSE json_object('cashFlow', cash_flow) END))
    FROM (SELECT * FROM accounts ORDER BY name COLLATE NOCASE, id))),
    'dimensions', json((SELECT json_group_array(json_object(
      'id', dimension.id, 'name', dimension.name, 'values', json(
        (SELECT json_group_array(value) FROM (
          SELECT value FROM dimension_values WHERE dimension_id = dimension.id ORDER BY value
        ))
      )
    )) FROM (SELECT * FROM dimensions ORDER BY name COLLATE NOCASE, id) AS dimension)),
    'requiredCoding', json((SELECT json_group_array(json_object('accountId', account_id, 'dimensionId', dimension_id))
      FROM (SELECT * FROM account_required_dimensions ORDER BY account_id, dimension_id)))
  )
`;

async function readBooksConfig(db: D1Database) {
  const snapshot = await db.prepare(`SELECT (${configJson}) AS config, (${closedThroughSelect}) AS closedThrough`)
    .first<{ config: string; closedThrough: string | null }>();
  if (!snapshot) throw new Error("The Books configuration query returned no data.");
  const config = JSON.parse(snapshot.config);
  const parsed: BooksConfig = {
    books: config.books === null ? null : booksSchema.parse(config.books),
    closedThrough: snapshot.closedThrough,
    accounts: z.array(accountSchema).parse(config.accounts),
    dimensions: z.array(dimensionSchema.extend({ values: z.array(codingValue) })).parse(config.dimensions),
    requiredCoding: z.array(codingRuleSchema).parse(config.requiredCoding),
  };
  return { raw: snapshot.config, config: parsed };
}

export async function getBooksConfig(db: D1Database): Promise<BooksConfig> {
  return (await readBooksConfig(db)).config;
}

const reclassTargetError =
  "The source reclass names a posted Journal Entry that is not dated after this entry. Give the ID of the entry whose amount this entry moves.";

const knownDatabaseErrors = [
  ["NOT NULL constraint failed: bank_import_rows.journal_line_id", "A possible match is now available. Preview the statement again.", 409],
  ["bank_import_line_unavailable", "This Journal Line can no longer match the statement row. Preview the file again.", 409],
  ["bank_import_access_denied", "Your access cannot link a statement row.", 403],
  ["bank_import_fixed", "A statement row is fixed after it links to the Journal.", 409],
  ["bank_import_post_date_reconciled", "A completed reconciliation of the account covers this statement row, and its post date can move the row to another statement. Reopen the reconciliation, latest first, then post the row again to record its post date.", 409],
  ["bank_import_correction_conflict", "The previous bank posting has changed. Preview the file again.", 409],
  ["UNIQUE constraint failed: bank_import_rows.", "This statement row, transaction, or Journal Line already has an import. Preview the file again.", 409],
  ["UNIQUE constraint failed: journal_entries.reverses_entry_id", "This Journal Entry already has a reversal.", 409],
  ["account_section_invalid", "The section or the cashFlow does not fit the class of the account. Asset: cash, current, or noncurrent. Liability: current or noncurrent. Revenue: operating or other. Expense: cost_of_sales, operating, or other. cashFlow is for Asset, Liability, and Equity accounts that are not cash.", 400],
  ["account_reconcile_class", "Only an Asset or Liability account can be reconciled with bank statements.", 400],
  ["reconcile_account_class", "Reconcile an Asset or Liability account, such as a bank or card account.", 400],
  ["account_reconcile_start_used", "A reconciliation starts from the reconcileFrom and reconcileOpeningBalance of this account. Reopen it before you change them.", 409],
  ["account_reconcile_start_invalid", "Give reconcileFrom with reconcileOpeningBalance.", 400],
  ["reconciliation_actor_invalid", "Your access cannot record a statement balance or complete a reconciliation.", 403],
  ["customer_credit_account_in_use", "Customers hold credits in the customer credit account. Apply or refund each credit before you change the account. get_receivables_aging lists them.", 409],
  ["books_account_class", "Use an Asset account for receivables and Liability accounts for tax payable, payables, and customer credits.", 400],
  ["journal_actor_invalid", "Your access cannot post to the Journal.", 403],
  ["change_actor_invalid", "Your access cannot make this change.", 403],
  ["change_has_after", "The Books settings changed while this call saved them. Read them again and retry.", 409],
  ["The Books currency and scale stay fixed", "The Books currency and scale stay fixed after the first posting.", 409],
  ["This Ledger Account class is in use", "This Ledger Account class is in use.", 409],
  ["Configure the Books before posting", "Configure the Books before posting.", 409],
  ["missing required coding", "A Journal Line is missing required coding.", 400],
  ["coding_closed", "This Journal Entry or its reversal is in a closed period. Reopen the period to change its coding, or set postedCoding to any_period in the Books settings.", 409],
  ["coding_fixed", "These Books keep the coding of posted entries fixed. The postedCoding setting of the Books allows changes.", 409],
  ["coding_actor_invalid", "Your access cannot change coding.", 403],
  ["coding_change_stale", "The coding of this Journal Entry changed. Read the entry again.", 409],
  ["A reversal must offset every line", "A reversal must offset every line in the original Journal Entry.", 409],
  ["journal_date_invalid", "Use a real calendar date in YYYY-MM-DD form.", 400],
  ["journal_date_out_of_range", "The posting date or the event date is before 1900 or more than one year after today. Check the year.", 400],
  ["journal_recorded_at_invalid", "The time of the posting is not the current time. Try again.", 409],
  ["document_balance_exceeded", "The balance due of the document, or the credit of the customer, is less than this posting takes. Another posting may have changed it. Read the document and try again.", 409],
  ["invoice_credit_subtotal_exceeded", "The credits are more than the subtotal of the Invoice. Put the tax part in taxAmount.", 409],
  ["invoice_credit_tax_exceeded", "The tax of the credit is more than the tax of the Invoice.", 409],
  ["reversal_of_reversal", "This Journal Entry is a reversal, and a reversal has no reversal. To bring back the entry that it reversed, post that entry again with a new idempotency key.", 409],
  ["reversal_before_original", "A reversal posts on or after the date of the original Journal Entry.", 400],
  ["reclass_target_invalid", reclassTargetError, 400],
  ["account_in_use", "A record uses this account, so it stays in the chart. Read the Books again and try again.", 409],
  ["FOREIGN KEY constraint failed", "An account, contact, or coding value does not exist.", 400],
] satisfies [string, string, number][];

export async function databaseError(db: D1Database, error: unknown): Promise<never> {
  if (error instanceof Error) {
    if (error.message.includes("books_closed")) {
      const closedThrough = await getClosedThrough(db);
      throw new LedgerError(
        `The Books are closed through ${closedThrough ?? "a later date"}. Use a later posting date. Keep the original date as the event date.`,
        409,
      );
    }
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
  // One call names each account and dimension once, so the change record matches what the upsert writes.
  for (const [list, ids] of [
    ["accounts", config.accounts?.map(({ id }) => id)],
    ["removeAccounts", config.removeAccounts],
    ["dimensions", config.dimensions?.map(({ id }) => id)],
  ] as const) {
    const repeated = ids?.find((id, index) => ids.indexOf(id) !== index);
    if (repeated) throw new LedgerError(`List ${repeated} once in ${list}.`);
  }
  const { raw, config: current } = await readBooksConfig(db);
  const existing = current.books ?? undefined;
  const name = config.name ?? existing?.name;
  const currency = config.currency ?? existing?.currency;
  if (!name || !currency) throw new LedgerError("Set the Books name and currency first.");

  const scale = config.currencyScale
    ?? (existing && existing.currency === currency ? existing.currencyScale : defaultCurrencyScale(currency));
  const statements: D1PreparedStatement[] = [];

  if (config.accounts?.length) {
    const existingAccounts = new Map(current.accounts.map((account) => [account.id, account]));
    for (const account of config.accounts) {
      const effectiveFrom = account.reconcileFrom !== undefined
        ? account.reconcileFrom
        : existingAccounts.get(account.id)?.reconcileFrom ?? null;
      if (account.reconcileOpeningBalance !== undefined && !effectiveFrom) {
        throw new LedgerError(`Give reconcileFrom with reconcileOpeningBalance on account ${account.id}.`, 400);
      }
    }
    statements.push(db.prepare(`
      INSERT INTO accounts (
        id, name, normal_balance, classification, description, reconcile, reconcile_from, reconcile_opening_balance,
        section, cash_flow
      )
      SELECT id, name, normal_balance, classification, description, reconcile, start,
        -- A start has an opening balance: the one given, else the one it had, else 0.
        CASE WHEN start IS NOT NULL THEN COALESCE(opening, current_opening, 0) END, section, cash_flow
      FROM (
        SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.name') AS name,
          json_extract(value, '$.normalBalance') AS normal_balance, json_extract(value, '$.classification') AS classification,
          json_extract(value, '$.description') AS description,
          -- An account that leaves out reconcile, reconcileFrom, or reconcileOpeningBalance keeps its value.
          COALESCE(json_extract(value, '$.reconcile'), current.reconcile, 0) AS reconcile,
          CASE WHEN json_type(value, '$.reconcileFrom') IS NULL THEN current.reconcile_from
            ELSE json_extract(value, '$.reconcileFrom') END AS start,
          CAST(json_extract(value, '$.reconcileOpeningBalance') AS INTEGER) AS opening,
          current.reconcile_opening_balance AS current_opening,
          CASE WHEN json_type(value, '$.section') IS NULL THEN current.section ELSE json_extract(value, '$.section') END AS section,
          CASE WHEN json_type(value, '$.cashFlow') IS NULL THEN current.cash_flow
            ELSE json_extract(value, '$.cashFlow') END AS cash_flow
        FROM json_each(?) LEFT JOIN accounts AS current ON current.id = json_extract(value, '$.id')
      ) WHERE 1
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, normal_balance = excluded.normal_balance,
        classification = excluded.classification, description = excluded.description,
        reconcile = excluded.reconcile, reconcile_from = excluded.reconcile_from,
        reconcile_opening_balance = excluded.reconcile_opening_balance,
        section = excluded.section, cash_flow = excluded.cash_flow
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

  const setting = <Value>(next: Value | undefined, current: Value | undefined, initial: Value) =>
    next !== undefined ? next : current !== undefined ? current : initial;
  const books: Books = {
    name, currency, currencyScale: scale,
    receivableAccountId: setting(config.receivableAccountId, existing?.receivableAccountId, null),
    taxPayableAccountId: setting(config.taxPayableAccountId, existing?.taxPayableAccountId, null),
    payableAccountId: setting(config.payableAccountId, existing?.payableAccountId, null),
    customerCreditAccountId: setting(config.customerCreditAccountId, existing?.customerCreditAccountId, null),
    timeZone: setting(config.timeZone, existing?.timeZone, "UTC"),
    fiscalYearStartMonth: setting(config.fiscalYearStartMonth, existing?.fiscalYearStartMonth, 1),
    business: setting(config.business, existing?.business, {}),
    postedCoding: setting(config.postedCoding, existing?.postedCoding, "open_periods"),
    reportBasis: setting(config.reportBasis, existing?.reportBasis, null),
    dualControl: setting(config.dualControl, existing?.dualControl, false),
    productFeedback: setting(config.productFeedback, existing?.productFeedback, false),
    documentRetentionYears: setting(config.documentRetentionYears, existing?.documentRetentionYears, 7),
  };
  // Dual control limits what an accountant does alone, so an accountant does not turn it on or off.
  if (books.dualControl !== (existing?.dualControl ?? false) && !hasRole(currentActor(), "owner")) {
    throw new LedgerError("Only an owner changes the dualControl setting.", 403);
  }
  // Feedback leaves the Books for buildplusbooks.com, so the owner decides it.
  if (books.productFeedback !== (existing?.productFeedback ?? false) && !hasRole(currentActor(), "owner")) {
    throw new LedgerError("Only an owner changes the productFeedback setting.", 403);
  }
  statements.push(db.prepare(`
    INSERT INTO books (id, name, currency, currency_scale, receivable_account_id, tax_payable_account_id,
      payable_account_id, customer_credit_account_id, time_zone, fiscal_year_start_month, business, posted_coding,
      report_basis, dual_control, document_retention_years, product_feedback)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, currency = excluded.currency, currency_scale = excluded.currency_scale,
      receivable_account_id = excluded.receivable_account_id,
      tax_payable_account_id = excluded.tax_payable_account_id,
      payable_account_id = excluded.payable_account_id,
      customer_credit_account_id = excluded.customer_credit_account_id,
      time_zone = excluded.time_zone, fiscal_year_start_month = excluded.fiscal_year_start_month,
      business = excluded.business, posted_coding = excluded.posted_coding, report_basis = excluded.report_basis,
      dual_control = excluded.dual_control, document_retention_years = excluded.document_retention_years,
      product_feedback = excluded.product_feedback
  `).bind(
    books.name, books.currency, books.currencyScale, books.receivableAccountId, books.taxPayableAccountId,
    books.payableAccountId, books.customerCreditAccountId, books.timeZone, books.fiscalYearStartMonth,
    JSON.stringify(books.business), books.postedCoding, books.reportBasis, Number(books.dualControl),
    books.documentRetentionYears, Number(books.productFeedback),
  ));

  if (config.removeAccounts) {
    await checkAccountsUnused(db, config.removeAccounts, current, books, config);
    // After the settings and the rules, so a call that moves a control account to another account also removes it.
    statements.push(db.prepare("DELETE FROM accounts WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(config.removeAccounts)));
  }

  const change = configChange(current, books, config);
  // A call that changes nothing writes nothing and logs nothing.
  if (!change) return current;
  // The change record goes first: it compares the settings with those read above, so its `before` is exact.
  statements.unshift(changeStatement(db, change, { sql: configJson, value: raw }));
  try {
    await db.batch(statements);
  } catch (error) {
    await databaseError(db, error);
  }
  return getBooksConfig(db);
}

/**
 * Refuses the removal of an account that is not in the chart or that a
 * record uses: a Journal Line, a statement row, balance, or reconciliation,
 * an Invoice or a Bill or a line of one, a control account of the Books as
 * this call leaves them, a required coding rule as this call leaves them, or
 * a check of a custom scenario. The trigger account_in_use stops a removal
 * of an account with records in the same batch.
 */
async function checkAccountsUnused(db: D1Database, ids: string[], current: BooksConfig, books: Books, config: BooksInput) {
  const listed = new Set(config.accounts?.map(({ id }) => id));
  const both = ids.filter((id) => listed.has(id));
  if (both.length) throw new LedgerError(`List ${both.join(", ")} in accounts or in removeAccounts, not both.`);
  const known = new Set(current.accounts.map(({ id }) => id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) throw new LedgerError(`The chart of accounts has no account ${missing.join(", ")}.`, 404);

  const records = [
    ["Journal Lines", "SELECT 1 FROM journal_lines WHERE account_id = removed.value"],
    ["bank statement rows", "SELECT 1 FROM bank_import_rows WHERE account_id = removed.value"],
    ["statement balances", "SELECT 1 FROM bank_statement_balances WHERE account_id = removed.value"],
    ["reconciliations", "SELECT 1 FROM bank_reconciliations WHERE account_id = removed.value"],
    ["Invoice Lines", "SELECT 1 FROM invoice_lines WHERE revenue_account_id = removed.value"],
    ["Invoices", "SELECT 1 FROM invoices WHERE receivable_account_id = removed.value"],
    ["Bill Lines", "SELECT 1 FROM bill_lines WHERE account_id = removed.value"],
    ["Bills", "SELECT 1 FROM bills WHERE payable_account_id = removed.value"],
  ] as const;
  const [used, scenarios] = await db.batch<{ accountId: string; uses: string } | { accountId: string; scenarioId: string }>([
    db.prepare(`
      SELECT removed.value AS accountId, json_array(${records.map(([, sql]) => `EXISTS (${sql})`).join(", ")}) AS uses
      FROM json_each(?) AS removed
    `).bind(JSON.stringify(ids)),
    // Each account ID that a check names: accountId, offsetAccountId, allowedAccountIds, accountIds, and excludeAccountIds.
    db.prepare(`
      SELECT DISTINCT node.value AS accountId, scenario.id AS scenarioId
      FROM accounting_scenarios AS scenario, json_tree(scenario.checks) AS node
      WHERE node.type = 'text' AND (
          node.key IN ('accountId', 'offsetAccountId')
          OR node.path LIKE '%.allowedAccountIds'
          OR node.path LIKE '%.accountIds'
          OR node.path LIKE '%.excludeAccountIds'
        )
        AND node.value IN (SELECT value FROM json_each(?))
      ORDER BY scenario.id
    `).bind(JSON.stringify(ids)),
  ]);
  const rules = config.requiredCoding ?? current.requiredCoding;
  const controls = [
    ["the receivable account", books.receivableAccountId], ["the tax payable account", books.taxPayableAccountId],
    ["the payable account", books.payableAccountId], ["the customer credit account", books.customerCreditAccountId],
  ] as const;
  const refusals = ids.flatMap((id) => {
    const row = used.results.find((result) => result.accountId === id) as { uses: string } | undefined;
    const flags = JSON.parse(row?.uses ?? "[]") as number[];
    const uses = [
      ...records.filter((_, index) => flags[index]).map(([name]) => name),
      ...controls.filter(([, accountId]) => accountId === id).map(([name]) => name + " of the Books"),
      ...rules.some(({ accountId }) => accountId === id) ? ["required coding"] : [],
      ...(scenarios.results as { accountId: string; scenarioId: string }[])
        .filter(({ accountId }) => accountId === id).map(({ scenarioId }) => "scenario " + scenarioId),
    ];
    return uses.length ? [`${id} (${uses.join(", ")})`] : [];
  });
  if (refusals.length) {
    throw new LedgerError(`An account in use stays in the chart, so nothing changed: ${refusals.join("; ")}.`, 409);
  }
}

/**
 * The change record of a configure_books call: the old and new value of each
 * setting that changes, of each account and dimension that is new or changes,
 * and the required coding rules that go and come. It follows the upserts of
 * configureBooks: accounts and dimensions merge by ID, coding values only add,
 * and a list of required coding replaces the rules. Null when nothing changes.
 */
function configChange(current: BooksConfig, books: Books, config: BooksInput) {
  const settings = diff(current.books ?? {}, books);

  const accounts = new Map(current.accounts.map((account) => [account.id, account]));
  for (const account of config.accounts ?? []) {
    const { reconcileFrom: from, reconcileOpeningBalance: opening, section: givenSection, cashFlow: givenActivity, ...fields } = account;
    const previous = accounts.get(account.id);
    const reconcileFrom = from !== undefined ? from : previous?.reconcileFrom ?? null;
    const section = givenSection !== undefined ? givenSection : previous?.section ?? null;
    const cashFlow = givenActivity !== undefined ? givenActivity : previous?.cashFlow ?? null;
    accounts.set(account.id, {
      ...fields,
      description: account.description ?? null,
      reconcile: account.reconcile ?? previous?.reconcile ?? false,
      ...reconcileFrom && { reconcileFrom, reconcileOpeningBalance: opening ?? previous?.reconcileOpeningBalance ?? "0" },
      ...section && { section },
      ...cashFlow && { cashFlow },
    });
  }
  // A removed account has its definition before and null after.
  for (const id of config.removeAccounts ?? []) accounts.delete(id);
  const chart = diffByKey(current.accounts, [...accounts.values()], (account) => account.id);

  const sortedValues = (dimension: z.infer<typeof dimensionSchema>) => ({ ...dimension, values: [...dimension.values].sort() });
  const dimensions = new Map(current.dimensions.map((dimension) => [dimension.id, sortedValues(dimension)]));
  for (const dimension of config.dimensions ?? []) {
    const values = new Set([...dimensions.get(dimension.id)?.values ?? [], ...dimension.values]);
    dimensions.set(dimension.id, sortedValues({ id: dimension.id, name: dimension.name, values: [...values] }));
  }
  const coding = diffByKey(current.dimensions.map(sortedValues), [...dimensions.values()], (dimension) => dimension.id);

  const ruleKey = (rule: z.infer<typeof codingRuleSchema>) => rule.accountId + "/" + rule.dimensionId;
  const rules = diffByKey(current.requiredCoding, config.requiredCoding ?? current.requiredCoding, ruleKey);
  const removed = Object.values(rules.before).filter((rule) => rule !== null);
  const added = Object.values(rules.after).filter((rule) => rule !== null);

  if (isEmpty(settings.before) && isEmpty(chart.before) && isEmpty(coding.before) && !removed.length && !added.length) {
    return null;
  }
  const side = (part: "before" | "after", rulesOfSide: unknown[]) => ({
    ...settings[part],
    ...(isEmpty(chart[part]) ? {} : { accounts: chart[part] }),
    ...(isEmpty(coding[part]) ? {} : { dimensions: coding[part] }),
    ...(removed.length || added.length ? { requiredCoding: rulesOfSide } : {}),
  });
  return {
    entityType: "books" as const, entityId: booksEntityId, action: "configure" as const,
    before: side("before", removed), after: side("after", added),
  };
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

/** The SHA-256 of a text as hex. */
async function sha256(text: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (part) => part.toString(16).padStart(2, "0")).join("");
}

async function existingEntryId(db: D1Database, idempotencyKey: string, hash: string) {
  const existing = await db.prepare(`
    SELECT id, request_hash AS requestHash FROM journal_entries WHERE idempotency_key = ? AND posted = 1
  `).bind(idempotencyKey).first<{ id: string; requestHash: string }>();
  if (!existing) return null;
  if (existing.requestHash !== hash) {
    throw new LedgerError("This idempotency key already belongs to a different Journal Entry.", 409);
  }
  return existing.id;
}

async function existingEntry(db: D1Database, idempotencyKey: string, hash: string) {
  const id = await existingEntryId(db, idempotencyKey, hash);
  return id ? getJournalEntry(db, id) : null;
}

type PostOptions = { after?: (entryId: string) => D1PreparedStatement[]; skipPrecheck?: boolean };

export async function postJournalEntry(db: D1Database, input: JournalInput, options: PostOptions = {}) {
  const parsed = postJournalEntrySchema.parse(input);
  await checkReclassSources(db, parsed);
  return getJournalEntry(db, await postId(db, parsed, null, options));
}

/** Posts a Journal Entry and returns its ID without reading the entry back. */
export async function postJournalEntryId(db: D1Database, input: JournalInput, options: PostOptions = {}) {
  const parsed = postJournalEntrySchema.parse(input);
  await checkReclassSources(db, parsed);
  return postId(db, parsed, null, options);
}

/**
 * A corrective entry names the entry whose amount it moves with the source
 * `reclass`, on the entry or on a line. That entry is posted and is not dated
 * after the corrective entry. The database checks the same at the posting.
 */
async function checkReclassSources(db: D1Database, input: JournalInput) {
  const ids = [...new Set([input.source, ...input.lines.map((line) => line.source)]
    .flatMap((named) => named?.type === "reclass" ? [named.id] : []))];
  if (!ids.length) return;
  const { results } = await db.prepare(`
    SELECT id, posting_date AS postingDate FROM journal_entries
    WHERE posted = 1 AND id IN (SELECT value FROM json_each(?))
  `).bind(JSON.stringify(ids)).all<{ id: string; postingDate: string }>();
  const dates = new Map(results.map((entry) => [entry.id, entry.postingDate]));
  for (const id of ids) {
    const postingDate = dates.get(id);
    if (postingDate === undefined) {
      throw new LedgerError(`The source reclass names ${id}, which is not a posted Journal Entry. Give the ID of the entry whose amount this entry moves.`);
    }
    if (input.postingDate < postingDate) {
      throw new LedgerError(`A reclass posts on or after the date of the entry that it corrects, ${postingDate}.`);
    }
  }
}

async function postId(
  db: D1Database,
  input: JournalInput,
  reversesEntryId: string | null,
  options: PostOptions = {},
) {
  checkJournalBalance(input);
  const hash = await requestHash(input, reversesEntryId);
  if (!options.skipPrecheck) {
    const retry = await existingEntryId(db, input.idempotencyKey, hash);
    if (retry) return retry;
  }

  const { id, statements } = journalPostStatements(db, input, reversesEntryId, hash, options);
  try {
    await db.batch(statements);
  } catch (error) {
    const concurrent = await existingEntryId(db, input.idempotencyKey, hash);
    if (concurrent) return concurrent;
    if (reversesEntryId) {
      const reversal = await db.prepare(`
        SELECT id FROM journal_entries WHERE reverses_entry_id = ? AND posted = 1
      `).bind(reversesEntryId).first<{ id: string }>();
      if (reversal) throw new LedgerError("This Journal Entry already has a reversal.", 409);
    }
    await databaseError(db, error);
  }

  return id;
}

async function post(
  db: D1Database,
  input: JournalInput,
  reversesEntryId: string | null,
  options: PostOptions = {},
) {
  return getJournalEntry(db, await postId(db, input, reversesEntryId, options));
}

function checkJournalBalance(input: JournalInput) {
  if (input.lines.reduce((sum, line) => sum + BigInt(line.amount), 0n) !== 0n) {
    throw new LedgerError("A Journal Entry requires at least two nonzero lines that sum to zero.");
  }
}

function journalPostStatements(
  db: D1Database,
  input: JournalInput,
  reversesEntryId: string | null,
  hash: string,
  options: PostOptions = {},
) {
  const id = crypto.randomUUID();
  const statements = [db.prepare(`
    INSERT INTO journal_entries (id, posting_date, event_date, memo, idempotency_key, request_hash,
      recorded_at, source_type, source_id, contact_id, reverses_entry_id, posted_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, input.postingDate, input.eventDate ?? null, input.memo ?? null, input.idempotencyKey, hash,
    new Date().toISOString(), input.source?.type ?? null, input.source?.id ?? null, input.contactId ?? null,
    reversesEntryId, currentActor().id)];

  const lines = JSON.stringify(input.lines.map((line) => ({ ...line, id: crypto.randomUUID() })));
  statements.push(db.prepare(`
      INSERT INTO journal_lines (id, entry_id, line_number, account_id, amount, source_type, source_id)
      SELECT json_extract(value, '$.id'), ?, CAST(key AS INTEGER) + 1, json_extract(value, '$.accountId'),
        CAST(json_extract(value, '$.amount') AS INTEGER),
        COALESCE(json_extract(value, '$.source.type'), ?), COALESCE(json_extract(value, '$.source.id'), ?)
      FROM json_each(?)
    `).bind(id, input.source?.type ?? null, input.source?.id ?? null, lines));
  if (input.lines.some((line) => line.coding && Object.keys(line.coding).length > 0)) {
    statements.push(db.prepare(`
      INSERT INTO journal_line_coding (line_id, dimension_id, value)
      SELECT json_extract(line.value, '$.id'), code.key, code.value
      FROM json_each(?) AS line JOIN json_each(line.value, '$.coding') AS code
    `).bind(lines));
  }
  statements.push(db.prepare(`
    UPDATE journal_entries
    SET posted = 1, sequence = (SELECT COALESCE(MAX(sequence), 0) + 1 FROM journal_entries WHERE posted = 1)
    WHERE id = ?
  `).bind(id));
  statements.push(...(options.after?.(id) ?? []));
  return { id, statements };
}

/**
 * Posts the equal and opposite entry of a posted entry. The issue entry of an
 * Invoice and the entry of its void reverse only through the Invoice, so the
 * status of the Invoice agrees with the Journal. `options.document` is set by
 * the function that owns that document.
 */
export async function reverseJournalEntry(
  db: D1Database,
  input: z.infer<typeof reverseJournalEntrySchema>,
  options: PostOptions & { document?: boolean; memo?: string } = {},
) {
  const reversed = await reversalInput(db, input, options);
  return post(db, reversed, input.entryId, options);
}

async function reversalInput(
  db: D1Database,
  input: z.infer<typeof reverseJournalEntrySchema>,
  options: { document?: boolean; memo?: string } = {},
) {
  const original = await getJournalEntry(db, input.entryId);
  if (!options.document) {
    const document = await db.prepare(`
      SELECT 'Invoice' AS kind, number FROM invoices WHERE journal_entry_id = ?1 OR void_journal_entry_id = ?1
      UNION ALL
      SELECT 'Bill', number FROM bills WHERE journal_entry_id = ?1 OR void_journal_entry_id = ?1
    `).bind(original.id).first<{ kind: string; number: string }>();
    if (document) {
      throw new LedgerError(
        `This entry belongs to ${document.kind} ${document.number}. Use void_${document.kind.toLowerCase()} to reverse the posting of the document. A void document stays void.`,
        409,
      );
    }
  }
  if (original.reversesEntryId) throw new LedgerError("This Journal Entry is a reversal, and a reversal has no reversal. To bring back the entry that it reversed, post that entry again with a new idempotency key.", 409);
  if (input.postingDate < original.postingDate) {
    throw new LedgerError("A reversal posts on or after the date of the original Journal Entry.");
  }
  return postJournalEntrySchema.parse({
    postingDate: input.postingDate,
    idempotencyKey: input.idempotencyKey,
    memo: options.memo ?? (original.memo ? `Reversal of ${original.memo}`.slice(0, 2000) : "Reversal"),
    source: { type: "reversal", id: original.id },
    contactId: original.contactId ?? undefined,
    lines: original.lines.map((line) => ({
      accountId: line.accountId,
      amount: (-BigInt(line.amount)).toString(),
      coding: line.coding,
      source: line.source ?? undefined,
    })),
  });
}

/**
 * The control accounts of the Books: the documents and the customer credits
 * keep their balances, so a line with no document on one of them is an
 * unlinked balance.
 */
export const controlAccounts = (books: Pick<Books, "receivableAccountId" | "payableAccountId" | "customerCreditAccountId"> | null) =>
  [books?.receivableAccountId, books?.payableAccountId, books?.customerCreditAccountId].filter((id): id is string => Boolean(id));

export const controlAccountError =
  "A line on the receivable, payable, or customer credit account of the Books needs the role accountant or a higher role. Use the tools of the Invoice or the Bill, or name the Invoice or the Bill of a bank row.";

export const reviewJournalEntriesSchema = z.strictObject({
  entryIds: z.array(identifier).min(1).max(200)
    .refine((ids) => new Set(ids).size === ids.length, "List each Journal Entry once."),
  note: z.string().trim().min(1).max(2000).optional(),
});

/**
 * The entries that a close counts as manual: no document tool and no bank
 * row posted them. A person or an agent chose their accounts and amounts, so
 * with dual control a second grant reviews each one. A reversal is one.
 */
export const manualEntrySql = (alias: string) => `(${alias}.source_type IS NULL OR ${alias}.source_type NOT IN (
  'invoice', 'bill', 'invoice_payment', 'invoice_credit', 'invoice_write_off', 'customer_credit_application',
  'bill_payment', 'bank_csv'))`;

/**
 * Records the review of posted entries by the grant of the request. A review
 * is permanent, and the grant that posted an entry does not review it. An
 * entry with a review stays as it is, so a retry changes nothing.
 */
export async function reviewJournalEntries(db: D1Database, input: z.infer<typeof reviewJournalEntriesSchema>) {
  const actor = currentActor();
  const ids = JSON.stringify(input.entryIds);
  const { results } = await db.prepare(`
    SELECT entry.id, entry.sequence, entry.posted_by AS postedBy,
      EXISTS (SELECT 1 FROM journal_entry_reviews WHERE entry_id = entry.id) AS reviewed
    FROM journal_entries AS entry WHERE entry.posted = 1 AND entry.id IN (SELECT value FROM json_each(?))
  `).bind(ids).all<{ id: string; sequence: number; postedBy: string; reviewed: number }>();
  const missing = input.entryIds.find((id) => !results.some((entry) => entry.id === id));
  if (missing) throw new LedgerError(`Journal Entry ${missing} not found.`, 404);
  const own = results.filter((entry) => entry.postedBy === actor.id && !entry.reviewed);
  if (own.length) {
    throw new LedgerError(
      `You posted entry ${own.map(({ sequence }) => sequence).join(", ")}. The grant that posted an entry does not review it.`,
      403,
    );
  }
  try {
    const written = await db.prepare(`
      INSERT INTO journal_entry_reviews (entry_id, reviewed_at, reviewed_by, note)
      SELECT value, ?2, ?3, ?4 FROM json_each(?1)
      WHERE NOT EXISTS (SELECT 1 FROM journal_entry_reviews WHERE entry_id = value)
    `).bind(ids, new Date().toISOString(), actor.id, input.note ?? null).run();
    return { reviewed: written.meta.changes, alreadyReviewed: input.entryIds.length - written.meta.changes };
  } catch (error) {
    if (error instanceof Error && error.message.includes("journal_review_actor_invalid")) {
      throw new LedgerError("Your access cannot review a Journal Entry.", 403);
    }
    if (error instanceof Error && error.message.includes("journal_review_by_poster")) {
      throw new LedgerError("The grant that posted an entry does not review it.", 403);
    }
    return databaseError(db, error);
  }
}

export async function replaceJournalEntryId(
  db: D1Database,
  entryId: string,
  input: JournalInput,
  options: PostOptions,
) {
  checkJournalBalance(input);
  const hash = await requestHash(input, null);
  const retry = await existingEntryId(db, input.idempotencyKey, hash);
  if (retry) return retry;
  const reversal = await reversalInput(db, {
    entryId,
    postingDate: input.postingDate,
    idempotencyKey: 'reverse:' + input.idempotencyKey,
  });
  const reverseHash = await requestHash(reversal, entryId);
  const reversed = journalPostStatements(db, reversal, entryId, reverseHash);
  const replacement = journalPostStatements(db, input, null, hash, options);
  try {
    await db.batch([...reversed.statements, ...replacement.statements]);
  } catch (error) {
    const concurrent = await existingEntryId(db, input.idempotencyKey, hash);
    if (concurrent) return concurrent;
    const previous = await getJournalEntry(db, entryId);
    if (previous.reversedByEntryId) throw new LedgerError("The previous bank posting has changed. Preview the file again.", 409);
    await databaseError(db, error);
  }
  return replacement.id;
}

export async function replaceJournalEntry(
  db: D1Database,
  entryId: string,
  input: JournalInput,
  options: PostOptions,
) {
  return getJournalEntry(db, await replaceJournalEntryId(db, entryId, input, options));
}

/**
 * Changes the coding of the lines of a posted entry. Coding is the one part
 * of a posted entry that can change. Each change is a permanent record with
 * the old value, the new value, and the actor. A dimension that already has
 * the given value takes no record, so a retry changes nothing. By default
 * the same lines of each entry linked by a reversal take the same change, so
 * the entries still offset in each dimension. The database gives the line of
 * an Invoice or a Bill the coding of its Journal Line.
 */
export async function recodeJournalEntry(db: D1Database, input: z.infer<typeof recodeJournalEntrySchema>) {
  const entry = await getJournalEntry(db, input.entryId);
  const lineIds = new Set(entry.lines.map(({ id }) => id));
  if (input.lines.some(({ lineId }) => !lineIds.has(lineId))) {
    throw new LedgerError("A Journal Line is not part of this Journal Entry.", 404);
  }
  const changes = input.lines.flatMap(({ lineId, coding }) =>
    Object.entries(coding).map(([dimension, value]) => ({ lineId, dimension, value })));
  try {
    await db.prepare(`
      WITH RECURSIVE linked(id) AS (
        SELECT ?4
        UNION
        SELECT other.id FROM linked
        JOIN journal_entries AS entry ON entry.id = linked.id
        JOIN journal_entries AS other ON other.reverses_entry_id = entry.id OR other.id = entry.reverses_entry_id
        WHERE ?5 AND other.posted = 1
      )
      INSERT INTO journal_coding_changes (line_id, dimension_id, previous_value, value, changed_at, changed_by)
      SELECT line.id, change.value ->> '$.dimension', code.value, change.value ->> '$.value', ?2, ?3
      FROM json_each(?1) AS change
      JOIN journal_lines AS named ON named.id = change.value ->> '$.lineId'
      -- A reversal has the lines of its original in the same order.
      JOIN journal_lines AS line ON line.line_number = named.line_number AND line.entry_id IN (SELECT id FROM linked)
      LEFT JOIN journal_line_coding AS code
        ON code.line_id = line.id AND code.dimension_id = change.value ->> '$.dimension'
      WHERE change.value ->> '$.value' IS NOT code.value
    `).bind(JSON.stringify(changes), new Date().toISOString(), currentActor().id, entry.id, input.includeReversal ? 1 : 0).run();
  } catch (error) {
    await databaseError(db, error);
  }
  return getJournalEntry(db, input.entryId);
}

type JournalEntryRow = {
  id: string;
  sequence: number;
  postingDate: string;
  eventDate: string | null;
  memo: string | null;
  recordedAt: string;
  sourceType: string | null;
  sourceId: string | null;
  contactId: string | null;
  reversesEntryId: string | null;
  reversedByEntryId: string | null;
  postedById: string;
  postedByName: string;
  /** The review of the entry by a second grant, as JSON. */
  review: string | null;
  /** The entries that move an amount of this entry to another account, as JSON. */
  reclassedBy: string;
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
    SELECT entry.id, entry.sequence, entry.posting_date AS postingDate, entry.event_date AS eventDate, entry.memo,
      entry.recorded_at AS recordedAt, entry.source_type AS sourceType, entry.source_id AS sourceId,
      entry.contact_id AS contactId, entry.reverses_entry_id AS reversesEntryId,
      entry.posted_by AS postedById,
      (SELECT name FROM access_grants WHERE id = entry.posted_by) AS postedByName,
      (SELECT reversal.id FROM journal_entries AS reversal
        WHERE reversal.reverses_entry_id = entry.id AND reversal.posted = 1) AS reversedByEntryId,
      (SELECT json_object('reviewedAt', review.reviewed_at, 'note', review.note, 'reviewedBy', json_object(
          'id', review.reviewed_by, 'name', (SELECT name FROM access_grants WHERE id = review.reviewed_by)))
        FROM journal_entry_reviews AS review WHERE review.entry_id = entry.id) AS review,
      (SELECT json_group_array(json_object('id', id, 'sequence', sequence, 'postingDate', posting_date)) FROM (
        SELECT reclass.id, reclass.sequence, reclass.posting_date FROM journal_entries AS reclass
        WHERE reclass.posted = 1 AND reclass.reverses_entry_id IS NULL AND reclass.id IN (
          SELECT id FROM journal_entries WHERE source_type = 'reclass' AND source_id = entry.id
          UNION SELECT entry_id FROM journal_lines WHERE source_type = 'reclass' AND source_id = entry.id
        )
        ORDER BY reclass.sequence
      )) AS reclassedBy
    FROM journal_entries AS entry WHERE entry.id = ? AND entry.posted = 1
  `).bind(id).first<JournalEntryRow>();

  if (!entry) throw new LedgerError("Journal Entry not found.", 404);
  const { sourceType, sourceId, postedById, postedByName, review, reclassedBy, ...header } = entry;
  const entrySource = sourceRef(sourceType, sourceId);
  const { results } = await db.prepare(`
    SELECT line.id, account.id AS accountId, account.name AS accountName, CAST(line.amount AS TEXT) AS amount,
      line.source_type AS sourceType, line.source_id AS sourceId,
      (SELECT json_group_object(code.dimension_id, code.value) FROM journal_line_coding AS code
       WHERE code.line_id = line.id) AS coding
    FROM journal_lines AS line JOIN accounts AS account ON account.id = line.account_id
    WHERE line.entry_id = ? ORDER BY line.line_number
  `).bind(id).all<JournalLineRow>();

  const { results: statementRows } = await db.prepare(`
    SELECT row.bank_date AS bankDate, row.post_date AS postDate, row.account_id AS accountId,
      account.name AS accountName, row.amount, row.description,
      row.row_number AS rowNumber, row.file_fingerprint AS fileFingerprint, row.source_key AS sourceKey,
      row.journal_line_id AS journalLineId, grant.name AS linkedBy,
      row.rule_scenario_id AS ruleScenarioId, row.rule_key AS ruleKey,
      row.rule_revision AS ruleRevision, row.coding_tier AS codingTier
    FROM bank_import_rows AS row JOIN accounts AS account ON account.id = row.account_id
    JOIN access_grants AS grant ON grant.id = row.linked_by
    WHERE row.journal_entry_id = ? ORDER BY row.bank_date, row.source_key
  `).bind(id).all<{
    bankDate: string; postDate: string | null; accountId: string; accountName: string; amount: string; description: string;
    rowNumber: number; fileFingerprint: string; sourceKey: string; journalLineId: string; linkedBy: string;
    ruleScenarioId: string | null; ruleKey: string | null; ruleRevision: number | null; codingTier: string | null;
  }>();

  const { results: codingChanges } = await db.prepare(`
    SELECT change.line_id AS lineId, change.dimension_id AS dimensionId, change.previous_value AS previousValue,
      change.value, change.changed_at AS changedAt, grant.name AS changedBy
    FROM journal_coding_changes AS change
    JOIN journal_lines AS line ON line.id = change.line_id
    JOIN access_grants AS grant ON grant.id = change.changed_by
    WHERE line.entry_id = ? ORDER BY change.id
  `).bind(id).all<{
    lineId: string; dimensionId: string; previousValue: string | null; value: string | null;
    changedAt: string; changedBy: string;
  }>();

  return {
    ...header,
    // The corrective entries that name this entry with the source reclass, on the entry or on a line.
    reclassedBy: JSON.parse(reclassedBy) as { id: string; sequence: number; postingDate: string }[],
    statementRows,
    codingChanges,
    postedBy: { id: postedById, name: postedByName },
    // The review of the entry by a grant that did not post it.
    ...(review ? { review: JSON.parse(review) as { reviewedAt: string; note: string | null; reviewedBy: { id: string; name: string } } } : {}),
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
  sequence: z.number().int().positive(),
  accountId: identifier.nullable(),
  from: z.iso.date().nullable(),
  to: z.iso.date().nullable(),
});

/**
 * The cursor of the next page of a list: the filters of the list and the sort
 * key of the last row of the page, as base64 JSON.
 */
export function writeListCursor(filters: Record<string, unknown>, after: Record<string, unknown>) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ filters: orderedJson(filters), after }))));
}

/**
 * The sort key of the last row of the page before, or null for the first
 * page. A cursor of other filters is refused.
 */
export function readListCursor<T>(cursor: string | undefined, filters: Record<string, unknown>, after: z.ZodType<T>): T | null {
  if (!cursor) return null;
  try {
    const bytes = Uint8Array.from(atob(cursor), (character) => character.charCodeAt(0));
    const data = z.object({ filters: z.unknown(), after: z.unknown() }).parse(JSON.parse(new TextDecoder().decode(bytes)));
    if (JSON.stringify(data.filters) === JSON.stringify(orderedJson(filters))) return after.parse(data.after);
  } catch {
    // Invalid cursors share one error.
  }
  throw new LedgerError("The page cursor is invalid for these filters.");
}

export function checkDateRange(from?: string, to?: string) {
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
  sequence: number;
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
    conditions.push("(entry.posting_date, entry.sequence) < (?, ?)");
    params.push(cursor.postingDate, cursor.sequence);
  }
  if (scope.accountId) {
    conditions.push("EXISTS (SELECT 1 FROM journal_lines WHERE entry_id = entry.id AND account_id = ?)");
    params.push(scope.accountId);
  }

  const { results } = await db.prepare(`
    WITH page AS (
      SELECT entry.id, entry.sequence, entry.posting_date, entry.memo FROM journal_entries AS entry
      WHERE ${conditions.join(" AND ")}
      ORDER BY entry.posting_date DESC, entry.sequence DESC LIMIT ?
    )
    SELECT page.id, page.sequence, page.posting_date AS postingDate, page.memo,
      CAST(SUM(CASE WHEN line.amount > 0 THEN line.amount ELSE 0 END) AS TEXT) AS debit,
      CAST(SUM(CASE WHEN line.amount < 0 THEN -line.amount ELSE 0 END) AS TEXT) AS credit
    FROM page JOIN journal_lines AS line ON line.entry_id = page.id
    WHERE (? IS NULL OR line.account_id = ?)
    GROUP BY page.id, page.sequence, page.posting_date, page.memo
    ORDER BY page.posting_date DESC, page.sequence DESC
  `).bind(...params, limit + 1, scope.accountId, scope.accountId).all<JournalHeader>();

  const entries = results.slice(0, limit);
  const last = entries.at(-1);
  const nextCursor = results.length > limit && last
    ? btoa(String.fromCharCode(...new TextEncoder().encode(
      JSON.stringify({ ...scope, postingDate: last.postingDate, sequence: last.sequence }),
    )))
    : null;
  return { entries, nextCursor };
}

type TotalRow = {
  accountId: string;
  accountName: string;
  normalBalance: z.infer<typeof normalBalance>;
  classification: z.infer<typeof classification>;
  /** The section of the account in its statement. Null for an Equity account. */
  section: Section | null;
  /** The activity of an Asset, Liability, or Equity account in the statement of cash flows. Null for a cash account. */
  cashFlow?: Activity | null;
  currency: string;
};

const totalBase = 1_000_000;

/** Only lines with one of these values in each named dimension. Null selects lines with no value. */
export const codingFilterSchema = z.record(dimensionId, z.array(codingValue.nullable()).min(1).max(250))
  .refine((coding) => Object.keys(coding).length >= 1 && Object.keys(coding).length <= 10, "Name 1 to 10 dimensions.");
/** A date means the end of that day in the time zone of the Books. A time with an offset is exact. */
export const codingAsOfSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

/** Which lines a report or ledger reads, beyond the dates and the accounts. */
export type LineScope = {
  coding?: Record<string, (string | null)[]>;
  /** The UTC time of the coding to read, as `toISOString` writes it. Null reads the current coding. */
  codingAt?: string | null;
  /** A Contact ID, or null for entries with no Contact. Undefined reads every entry. */
  contactId?: string | null;
};

/** Numbered SQL parameters, so a fragment can use a value twice and go in any part of a statement. */
export class SqlParams {
  readonly values: (string | number | null)[] = [];
  constructor(...initial: (string | number | null)[]) {
    this.values.push(...initial);
  }
  add(value: string | number | null) {
    this.values.push(value);
    return "?" + this.values.length;
  }
}

/**
 * The value of a dimension on `line` at a time. A change after that time
 * holds the value before it, so the first such change gives the value. With
 * no change after the time, or no time, the value is the current coding.
 * JSON keeps "no change" apart from a change from no value.
 */
export function codingAtSql(params: SqlParams, dimension: string, codingAt: string | null) {
  const dimensionRef = params.add(dimension);
  const atRef = params.add(codingAt);
  return `(COALESCE(
    (SELECT json_array(change.previous_value) FROM journal_coding_changes AS change
      WHERE change.line_id = line.id AND change.dimension_id = ${dimensionRef} AND change.changed_at > ${atRef}
      ORDER BY change.id LIMIT 1),
    json_array((SELECT code.value FROM journal_line_coding AS code
      WHERE code.line_id = line.id AND code.dimension_id = ${dimensionRef}))
  ) ->> '$[0]')`;
}

/** SQL conditions on `line` and `entry` for a scope, each starting with AND. */
export function lineScopeSql(params: SqlParams, scope: LineScope) {
  let sql = "";
  for (const [dimension, values] of Object.entries(scope.coding ?? {})) {
    // A coding value is never empty, so '' stands for no value.
    const list = params.add(JSON.stringify(values.map((value) => value ?? "")));
    sql += ` AND IFNULL(${codingAtSql(params, dimension, scope.codingAt ?? null)}, '') IN (SELECT value FROM json_each(${list}))`;
  }
  if (scope.contactId !== undefined) sql += ` AND entry.contact_id IS ${params.add(scope.contactId)}`;
  return sql;
}

/**
 * The UTC time of a codingAsOf input. A date means the end of that day in
 * the time zone of the Books, so a change made that day counts.
 */
export async function codingInstant(db: D1Database, codingAsOf: string | undefined) {
  if (codingAsOf === undefined) return null;
  if (codingAsOf.length > 10) return new Date(codingAsOf).toISOString();
  const zone = (await currentBooks(db))?.timeZone ?? "UTC";
  const nextMidnight = Date.parse(codingAsOf + "T00:00:00Z") + 86_400_000;
  const nextDate = new Date(nextMidnight).toISOString().slice(0, 10);
  // The day ends before the first minute whose date in the zone is the next day. That minute is within 16 hours
  // of the next UTC midnight, since offsets run from -12 to +14 hours, and a zone can skip its midnight.
  let low = nextMidnight / 60_000 - 16 * 60;
  let high = nextMidnight / 60_000 + 16 * 60;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (dayIn(zone, new Date(middle * 60_000)) >= nextDate) high = middle;
    else low = middle;
  }
  return new Date(high * 60_000 - 1).toISOString();
}

/** Refuses a dimension that the Books do not have. */
export async function checkDimensions(db: D1Database, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const { results } = await db.prepare("SELECT id, name FROM dimensions WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ id: string; name: string }>();
  const names = new Map(results.map(({ id, name }) => [id, name]));
  const missing = ids.find((id) => !names.has(id));
  if (missing) throw new LedgerError(`The Books have no dimension ${missing}. Read the dimensions with get_books_config.`, 404);
  return names;
}

/**
 * Each line of each posted entry that has the receivable line of an issued
 * Invoice, the payable line of an approved Bill, or a customer credit line,
 * with the value of each of `dimensions` at `codingAt`, in posting order.
 * The cash basis of the reports reads them. The issue entry of a void
 * document stays its issue entry. A customer credit line is a line of a
 * Liability account with the source customer_credit. The class of an account
 * is fixed after posting, so a change of the customer credit account of the
 * Books leaves earlier reports as they were.
 */
function documentLinesStatement(db: D1Database, dimensions: string[], codingAt: string | null, maxDate: string) {
  const params = new SqlParams();
  const maxDateRef = params.add(maxDate);
  const coding = `json_array(${dimensions.map((dimension) => codingAtSql(params, dimension, codingAt)).join(", ")})`;
  return [db.prepare(`
    WITH max_seq (seq) AS (
      SELECT COALESCE(MAX(sequence), 0) FROM journal_entries WHERE posted = 1 AND posting_date <= ${maxDateRef}
    ),
    document (type, id, control, issue, contact) AS (
      SELECT 'invoice', id, receivable_account_id, journal_entry_id, contact_id FROM invoices WHERE journal_entry_id IS NOT NULL
      UNION ALL
      SELECT 'bill', id, payable_account_id, journal_entry_id, contact_id FROM bills WHERE journal_entry_id IS NOT NULL
    ),
    credit (account) AS (SELECT id FROM accounts WHERE classification = 'liability'),
    touched AS (
      SELECT line.entry_id AS id FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      JOIN document ON line.source_type = document.type AND line.source_id = document.id AND line.account_id = document.control
      WHERE entry.posted = 1 AND entry.sequence <= (SELECT seq FROM max_seq)
      UNION
      SELECT line.entry_id FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      JOIN credit ON line.account_id = credit.account
      WHERE entry.posted = 1 AND entry.sequence <= (SELECT seq FROM max_seq) AND line.source_type = 'customer_credit'
    )
    SELECT entry.id AS entryId, entry.posting_date AS postingDate,
      entry.source_type AS entrySourceType, entry.source_id AS entrySourceId,
      entry.reverses_entry_id AS reversesEntryId, entry.contact_id AS contactId,
      line.id AS lineId, line.account_id AS accountId, CAST(line.amount AS TEXT) AS amount,
      document.type AS documentType, document.id AS documentId, document.contact AS documentContactId,
      document.issue = entry.id AS isIssue,
      line.source_type = 'customer_credit' AND line.account_id IN (SELECT account FROM credit) AS isCustomerCredit,
      ${coding} AS coding
    FROM touched
    JOIN journal_entries AS entry ON entry.id = touched.id
    JOIN journal_lines AS line ON line.entry_id = entry.id
    LEFT JOIN document ON line.source_type = document.type AND line.source_id = document.id AND line.account_id = document.control
    WHERE entry.posted = 1 AND entry.sequence <= (SELECT seq FROM max_seq)
    ORDER BY entry.sequence, line.line_number
  `).bind(...params.values)];
}

/** What a report adds up each account by: nothing, the value of a dimension, or the Contact of the entry. */
export type Grouping = { kind: "none" } | { kind: "dimension"; dimensionId: string } | { kind: "contact" };

/** The lines that one sum reads: from `from` (or the first entry) through `to`, of the revenue and expense accounts or of every account. */
export type SumRange = { from: string | null; to: string; profitOnly: boolean };

type SumRow = { rangeId: number; accountId: string; groupKey: string | null; high: string; low: string };
type ChartRow = TotalRow | (Omit<TotalRow, "accountId"> & { accountId: null });

const isProfit = (classification: string) => classification === "revenue" || classification === "expense";

/** The accounts of `rows` that a range reports, with the two accounts of the cash basis in name order. */
function rangeChart(rows: ChartRow[], range: SumRange, cash: boolean, currency: string) {
  const chart = rows.filter((row): row is TotalRow => row.accountId !== null && (!range.profitOnly || isProfit(row.classification)));
  if (cash) {
    for (const account of Object.values(unappliedAccounts)) {
      const name = account.accountName.toLowerCase();
      const at = chart.findIndex((row) => row.accountName.toLowerCase() > name);
      chart.splice(at === -1 ? chart.length : at, 0, { ...account, currency });
    }
  }
  return chart;
}

/**
 * The accounts of the chart in report order, and the signed sum of the lines
 * of each account in the dates and scope of each range, by group. A group
 * key is a coding value or a Contact ID, and null for no value or no
 * Contact. The reads of every range run in one batch of two statements, or
 * three on the cash basis, so a report of many dates runs as many queries as
 * a report of one date, and each range sees the same Journal.
 */
export async function rangeSums(
  db: D1Database,
  input: { ranges: SumRange[]; scope?: LineScope; grouping?: Grouping; basis?: Basis },
) {
  const { ranges } = input;
  const scope = input.scope ?? {};
  const grouping = input.grouping ?? { kind: "none" };
  const profitOnly = ranges.every((range) => range.profitOnly);
  const params = new SqlParams();
  const groupKey = grouping.kind === "dimension" ? codingAtSql(params, grouping.dimensionId, scope.codingAt ?? null)
    : grouping.kind === "contact" ? "entry.contact_id" : "NULL";
  // The lines of the day query cover every range. The join to the ranges picks the days of each one.
  const froms = ranges.map(({ from }) => from);
  const fromRef = params.add(froms.includes(null) ? null : (froms as string[]).reduce((a, b) => a < b ? a : b));
  const maxDate = ranges.map(({ to }) => to).reduce((a, b) => a > b ? a : b);
  const conditions = `entry.posted = 1
    AND entry.posting_date <= ${params.add(maxDate)}
    AND (${fromRef} IS NULL OR entry.posting_date >= ${fromRef})
    AND (${params.add(Number(profitOnly))} = 0 OR account.classification IN ('revenue', 'expense'))`;
  const where = conditions + lineScopeSql(params, scope);
  const rangesRef = params.add(JSON.stringify(ranges.map(({ from, to, profitOnly }) => [from, to, Number(profitOnly)])));
  // The cash basis reads the dimensions of the filter and of the grouping on each document line.
  const dimensions = [...new Set([
    ...Object.keys(scope.coding ?? {}),
    ...(grouping.kind === "dimension" ? [grouping.dimensionId] : []),
  ])];
  const cash = input.basis === "cash" ? documentLinesStatement(db, dimensions, scope.codingAt ?? null, maxDate) : [];
  const [chart, sums, documentLines] = await db.batch<ChartRow | SumRow | DocumentEntryLine>([
    db.prepare(`
      SELECT account.id AS accountId, account.name AS accountName, account.normal_balance AS normalBalance,
        account.classification, account.section, account.cash_flow AS cashFlow, books.currency
      FROM books LEFT JOIN accounts AS account ON (? = 0 OR account.classification IN ('revenue', 'expense'))
      WHERE books.id = 1 ORDER BY account.name COLLATE NOCASE, account.id
    `).bind(Number(profitOnly)),
    // The sum of each account, group, and day, then the sum of the days of each range.
    db.prepare(`
      WITH span (id, from_date, to_date, profit_only) AS (
        SELECT key, value ->> '$[0]', value ->> '$[1]', value ->> '$[2]' FROM json_each(${rangesRef})
      ),
      daily AS (
        SELECT line.account_id AS accountId, ${groupKey} AS groupKey, entry.posting_date AS postingDate,
          account.classification IN ('revenue', 'expense') AS profit,
          SUM(line.amount / ${totalBase}) AS high, SUM(line.amount % ${totalBase}) AS low
        FROM journal_lines AS line
        JOIN journal_entries AS entry ON entry.id = line.entry_id
        JOIN accounts AS account ON account.id = line.account_id
        WHERE ${where}
        GROUP BY line.account_id, groupKey, entry.posting_date
      )
      SELECT span.id AS rangeId, daily.accountId, daily.groupKey,
        CAST(SUM(daily.high) AS TEXT) AS high, CAST(SUM(daily.low) AS TEXT) AS low
      FROM span JOIN daily ON daily.postingDate <= span.to_date
        AND (span.from_date IS NULL OR daily.postingDate >= span.from_date)
        AND (span.profit_only = 0 OR daily.profit = 1)
      GROUP BY span.id, daily.accountId, daily.groupKey
    `).bind(...params.values),
    ...cash,
  ]);
  // Each account takes its section, and each Balance Sheet account its activity. A P&L account has no activity.
  const rows = (chart.results as ChartRow[]).map((row): ChartRow => {
    if (row.accountId === null) return row;
    const { cashFlow: _stored, ...account } = row;
    const placed = { ...account, section: sectionOf(row) };
    return isProfit(row.classification) ? placed : { ...placed, cashFlow: activityOf(row) };
  });
  const first = rows[0];
  if (!first) throw new LedgerError("Configure the Books before running reports.", 409);
  // The cash basis reports unapplied payments on two accounts of its own, in name order with the chart.
  const charts = ranges.map((range) => rangeChart(rows, range, Boolean(documentLines), first.currency));
  const groups = ranges.map(() => new Map<string, Map<string | null, bigint>>());
  const addTo = (index: number, accountId: string, key: string | null, amount: bigint) => {
    if (!groups[index].has(accountId)) groups[index].set(accountId, new Map());
    const group = groups[index].get(accountId)!;
    group.set(key, (group.get(key) ?? 0n) + amount);
  };
  for (const row of sums.results as SumRow[]) {
    addTo(row.rangeId, row.accountId, row.groupKey, BigInt(row.high) * BigInt(totalBase) + BigInt(row.low));
  }
  if (documentLines) {
    // The posted lines are the accrual basis. The cash adjustments in the same dates and scope turn them into the cash basis.
    const reported = charts.map((accounts) => new Set(accounts.map(({ accountId }) => accountId)));
    const filters = Object.entries(scope.coding ?? {}).map(([dimension, values]) => ({
      index: dimensions.indexOf(dimension),
      values: new Set(values.map((value) => value ?? "")),
    }));
    const groupIndex = grouping.kind === "dimension" ? dimensions.indexOf(grouping.dimensionId) : -1;
    for (const line of cashAdjustments(documentLines.results as DocumentEntryLine[])) {
      if (!filters.every(({ index, values }) => values.has(line.coding[index] ?? ""))) continue;
      if (scope.contactId !== undefined && line.contactId !== scope.contactId) continue;
      const key = grouping.kind === "dimension" ? line.coding[groupIndex] ?? null
        : grouping.kind === "contact" ? line.contactId : null;
      for (const [index, range] of ranges.entries()) {
        if (line.postingDate > range.to || (range.from !== null && line.postingDate < range.from)) continue;
        if (!reported[index].has(line.accountId)) continue;
        addTo(index, line.accountId, key, line.amount);
      }
    }
  }
  return {
    currency: first.currency,
    ranges: charts.map((accounts, index) => accounts.map(({ currency: _currency, ...account }) => ({
      ...account,
      groups: groups[index].get(account.accountId) ?? new Map<string | null, bigint>(),
    }))),
  };
}

/** The sums of one range: rangeSums with one range. */
export async function accountSums(
  db: D1Database,
  input: { from: string | null; to: string; profitOnly: boolean; scope?: LineScope; grouping?: Grouping; basis?: Basis },
) {
  const { currency, ranges: [accounts] } = await rangeSums(db, { ...input, ranges: [input] });
  return { currency, accounts };
}

/** The balance of each account and the total of each class, for each range, in one batch. */
export async function rangeTotals(db: D1Database, ranges: SumRange[], scope: LineScope = {}, basis: Basis = "accrual") {
  const { currency, ranges: sums } = await rangeSums(db, { ranges, scope, basis });
  return sums.map((range) => {
    const accounts = range.map(({ groups, ...account }) => {
      const signed = [...groups.values()].reduce((sum, amount) => sum + amount, 0n);
      return {
        ...account,
        signedAmount: signed.toString(),
        amount: (account.normalBalance === "debit" ? signed : -signed).toString(),
      };
    });
    const totals = { asset: 0n, liability: 0n, equity: 0n, revenue: 0n, expense: 0n };
    for (const account of accounts) totals[account.classification] += BigInt(account.signedAmount);
    return { currency, accounts, totals };
  });
}

export async function reportTotals(
  db: D1Database, from: string | null, to: string, profitOnly: boolean, scope: LineScope = {}, basis: Basis = "accrual",
) {
  const [totals] = await rangeTotals(db, [{ from, to, profitOnly }], scope, basis);
  return totals;
}

/**
 * The subtotals of a multi-step P&L from the section of each account:
 * operating revenue less cost of sales is the gross profit, less operating
 * expenses is the operating income, plus other income and less other
 * expenses is the net profit. An account with no section is operating.
 */
export function profitSections(accounts: { classification: string; section: string | null; signedAmount: string }[]) {
  const sum = (kind: string, section: string) => accounts
    .filter((account) => account.classification === kind && account.section === section)
    .reduce((total, { signedAmount }) => total + BigInt(signedAmount), 0n);
  const operatingRevenue = -sum("revenue", "operating");
  const costOfSales = sum("expense", "cost_of_sales");
  const operatingExpenses = sum("expense", "operating");
  const otherIncome = -sum("revenue", "other");
  const otherExpenses = sum("expense", "other");
  const grossProfit = operatingRevenue - costOfSales;
  const operatingIncome = grossProfit - operatingExpenses;
  return {
    operatingRevenue: operatingRevenue.toString(),
    costOfSales: costOfSales.toString(),
    grossProfit: grossProfit.toString(),
    operatingExpenses: operatingExpenses.toString(),
    operatingIncome: operatingIncome.toString(),
    otherIncome: otherIncome.toString(),
    otherExpenses: otherExpenses.toString(),
  };
}

export type RangeTotal = Awaited<ReturnType<typeof rangeTotals>>[number];

export function profitAndLossFrom(from: string, to: string, basis: Basis, { currency, accounts, totals }: RangeTotal) {
  return {
    currency, basis, from, to, accounts,
    revenue: (-totals.revenue).toString(),
    expenses: totals.expense.toString(),
    ...profitSections(accounts),
    netProfit: (-totals.revenue - totals.expense).toString(),
  };
}

export async function getProfitAndLoss(
  db: D1Database, { from, to, basis = "accrual" }: z.infer<typeof profitAndLossSchema> & { basis?: Basis },
) {
  checkDateRange(from, to);
  return profitAndLossFrom(from, to, basis, await reportTotals(db, from, to, true, {}, basis));
}

export function balanceSheetFrom(asOf: string, yearStart: string, basis: Basis, all: RangeTotal, year: RangeTotal) {
  const { currency, accounts, totals } = all;
  const earnings = -totals.revenue - totals.expense;
  const currentYearEarnings = -year.totals.revenue - year.totals.expense;
  const part = (kind: string, sections: string[]) => accounts
    .filter((account) => account.classification === kind && sections.includes(account.section ?? ""))
    .reduce((total, { signedAmount }) => total + BigInt(signedAmount), 0n);
  return {
    currency, basis, asOf,
    accounts: accounts.filter((account) => account.classification !== "revenue" && account.classification !== "expense"),
    // The classified Balance Sheet: an account with no section is current. Cash is part of the current assets.
    cash: part("asset", ["cash"]).toString(),
    currentAssets: part("asset", ["cash", "current"]).toString(),
    noncurrentAssets: part("asset", ["noncurrent"]).toString(),
    assets: totals.asset.toString(),
    currentLiabilities: (-part("liability", ["current"])).toString(),
    noncurrentLiabilities: (-part("liability", ["noncurrent"])).toString(),
    liabilities: (-totals.liability).toString(),
    postedEquity: (-totals.equity).toString(),
    fiscalYearStart: yearStart,
    retainedEarnings: (earnings - currentYearEarnings).toString(),
    currentYearEarnings: currentYearEarnings.toString(),
    earnings: earnings.toString(),
    equity: (-totals.equity + earnings).toString(),
  };
}

/**
 * The Balance Sheet of each date, from one read of the Books and one batch:
 * two sums for each date, every account through the date and the profit of
 * its fiscal year.
 */
export async function getBalanceSheets(db: D1Database, dates: string[], basis: Basis = "accrual") {
  const books = await currentBooks(db);
  // Profit before the fiscal year of the cutoff is retained earnings.
  const yearStarts = dates.map((asOf) => fiscalYearStart(asOf, books?.fiscalYearStartMonth ?? 1));
  const sums = await rangeTotals(db, dates.flatMap((asOf, index) => [
    { from: null, to: asOf, profitOnly: false },
    { from: yearStarts[index], to: asOf, profitOnly: true },
  ]), {}, basis);
  return dates.map((asOf, index) => balanceSheetFrom(asOf, yearStarts[index], basis, sums[2 * index], sums[2 * index + 1]));
}

export async function getBalanceSheet(
  db: D1Database, { asOf, basis = "accrual" }: z.infer<typeof balanceSheetSchema> & { basis?: Basis },
) {
  const [sheet] = await getBalanceSheets(db, [asOf], basis);
  return sheet;
}

export const cashFlowSchema = z.object({ from: z.iso.date(), to: z.iso.date() });

/** The day before a day. */
function dayBefore(day: string) {
  const value = new Date(day + "T00:00:00.000Z");
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

/**
 * The statement of cash flows of a date range by the indirect method, on the
 * accrual basis. Cash is the accounts with the section cash. Each other
 * Asset, Liability, and Equity account explains part of the change in cash:
 * the opposite of the change of its signed balance, in the activity of the
 * account. The operating activities start from the net profit. The three
 * activities add up to the change in cash, since each entry balances.
 * See docs/decisions/financial-statements.md.
 */
export async function getCashFlow(db: D1Database, { from, to }: z.infer<typeof cashFlowSchema>) {
  checkDateRange(from, to);
  const [start, end, period] = await rangeTotals(db, [
    { from: null, to: dayBefore(from), profitOnly: false },
    { from: null, to, profitOnly: false },
    { from, to, profitOnly: true },
  ]);
  return cashFlowFrom(db, from, to, start, end, period);
}

export async function cashFlowFrom(db: D1Database, from: string, to: string, start: RangeTotal, end: RangeTotal, period: RangeTotal) {
  if (!end.accounts.some(({ section }) => section === "cash")) {
    throw new LedgerError(
      "The Books name no cash account. Give each bank and cash account the section cash with configure_books, and the other accounts their section.",
      409,
    );
  }
  const before = new Map(start.accounts.map(({ accountId, signedAmount }) => [accountId, BigInt(signedAmount)]));
  const byId = new Map(end.accounts.map((account) => [account.accountId, account]));
  const netProfit = -period.totals.revenue - period.totals.expense;
  let cashAtStart = 0n;
  let cashAtEnd = 0n;
  const effects: Record<Activity, Map<string, bigint>> = {
    operating: new Map(),
    investing: new Map(),
    financing: new Map(),
  };
  const totals: Record<Activity, bigint> = { operating: netProfit, investing: 0n, financing: 0n };
  const addEffect = (activity: Activity, accountId: string, delta: bigint) => {
    if (delta === 0n) return;
    totals[activity] += delta;
    effects[activity].set(accountId, (effects[activity].get(accountId) ?? 0n) + delta);
  };
  for (const account of end.accounts) {
    if (isProfit(account.classification)) continue;
    const opening = before.get(account.accountId) ?? 0n;
    const closing = BigInt(account.signedAmount);
    if (account.section === "cash") {
      cashAtStart += opening;
      cashAtEnd += closing;
      continue;
    }
    // A debit to an account that is not cash uses cash, and a credit provides it.
    addEffect(account.cashFlow ?? "operating", account.accountId, opening - closing);
  }

  // ASC 230-10-45-12 & 230-10-45-28: when an entry disposes of an investing asset or extinguishes
  // a financing liability alongside a credit-normal operating contra-asset (such as accumulated
  // depreciation) or a non-operating gain/loss (section 'other'), reclassify those lines out of
  // operating activities and into the investing or financing activity of the transaction.
  const nonOperatingIds = end.accounts
    .filter((account) => !isProfit(account.classification) && account.section !== "cash" && (account.cashFlow === "investing" || account.cashFlow === "financing"))
    .map((account) => account.accountId);
  const contraOperatingIds = new Set(end.accounts
    .filter((account) => account.classification === "asset" && account.normalBalance === "credit" && account.section !== "cash" && (account.cashFlow ?? "operating") === "operating")
    .map((account) => account.accountId));
  const otherProfitIds = new Set(end.accounts
    .filter((account) => isProfit(account.classification) && account.section === "other")
    .map((account) => account.accountId));
  const candidateIds = [...contraOperatingIds, ...otherProfitIds];
  if (nonOperatingIds.length && candidateIds.length) {
    const { results: disposalLines } = await db.prepare(`
      SELECT line.entry_id AS entryId, line.account_id AS accountId, CAST(line.amount AS TEXT) AS amount
      FROM journal_lines AS line
      JOIN journal_entries AS entry ON entry.id = line.entry_id
      WHERE entry.posted = 1 AND entry.posting_date BETWEEN ?1 AND ?2
        AND entry.id IN (
          SELECT DISTINCT l1.entry_id FROM journal_lines AS l1
          JOIN journal_entries AS e1 ON e1.id = l1.entry_id
          WHERE e1.posted = 1 AND e1.posting_date BETWEEN ?1 AND ?2
            AND l1.account_id IN (SELECT value FROM json_each(?3))
        )
        AND entry.id IN (
          SELECT DISTINCT l2.entry_id FROM journal_lines AS l2
          JOIN journal_entries AS e2 ON e2.id = l2.entry_id
          WHERE e2.posted = 1 AND e2.posting_date BETWEEN ?1 AND ?2
            AND l2.account_id IN (SELECT value FROM json_each(?4))
        )
    `).bind(from, to, JSON.stringify(nonOperatingIds), JSON.stringify(candidateIds))
      .all<{ entryId: string; accountId: string; amount: string }>();
    const byEntry = new Map<string, { accountId: string; amount: string }[]>();
    for (const line of disposalLines) {
      const list = byEntry.get(line.entryId) ?? [];
      list.push(line);
      byEntry.set(line.entryId, list);
    }
    for (const lines of byEntry.values()) {
      const activities = new Set<Activity>();
      for (const line of lines) {
        const account = byId.get(line.accountId);
        if (account && !isProfit(account.classification) && account.section !== "cash" && (account.cashFlow === "investing" || account.cashFlow === "financing")) {
          activities.add(account.cashFlow);
        }
      }
      if (activities.size !== 1) continue;
      const target = [...activities][0]!;
      for (const line of lines) {
        if (!contraOperatingIds.has(line.accountId) && !otherProfitIds.has(line.accountId)) continue;
        const delta = BigInt(line.amount);
        addEffect("operating", line.accountId, delta);
        addEffect(target, line.accountId, -delta);
      }
    }
  }

  const itemsOf = (activity: Activity) => end.accounts
    .flatMap((account) => {
      const amount = effects[activity].get(account.accountId) ?? 0n;
      return amount === 0n ? [] : [{
        accountId: account.accountId, accountName: account.accountName, classification: account.classification,
        amount: amount.toString(),
      }];
    });
  const items: Record<Activity, { accountId: string; accountName: string; classification: string; amount: string }[]> = {
    operating: itemsOf("operating"),
    investing: itemsOf("investing"),
    financing: itemsOf("financing"),
  };
  const netChange = totals.operating + totals.investing + totals.financing;
  if (netChange !== cashAtEnd - cashAtStart) throw new Error("The cash flows do not add up to the change in cash.");
  return {
    currency: end.currency, basis: "accrual" as const, method: "indirect" as const, from, to,
    operating: { netProfit: netProfit.toString(), adjustments: items.operating, total: totals.operating.toString() },
    investing: { items: items.investing, total: totals.investing.toString() },
    financing: { items: items.financing, total: totals.financing.toString() },
    netChange: netChange.toString(),
    cashAtStart: cashAtStart.toString(),
    cashAtEnd: cashAtEnd.toString(),
    cashAccounts: end.accounts.filter(({ section }) => section === "cash")
      .map(({ accountId, accountName, signedAmount }) => ({ accountId, accountName, amount: signedAmount })),
  };
}

export const trialBalanceSchema = z.object({ asOf: z.iso.date() });

type BalanceRow = { accountId: string; accountName: string; classification: z.infer<typeof classification>; debit: string; credit: string };

/** A signed amount in the debit or the credit column. */
const columns = (signed: bigint) => ({
  debit: signed > 0n ? signed.toString() : "0",
  credit: signed < 0n ? (-signed).toString() : "0",
});

/**
 * Each account with its balance from the first entry through `asOf` in the
 * debit or the credit column. A Revenue or Expense account holds every year.
 * The general ledger and the checks of the exports read it. A reader gets
 * the trial balance, which holds one fiscal year.
 */
export function ledgerBalancesFrom(asOf: string, { currency, accounts }: RangeTotal) {
  const rows: BalanceRow[] = accounts.map(({ accountId, accountName, classification, signedAmount }) =>
    ({ accountId, accountName, classification, ...columns(BigInt(signedAmount)) }));
  return { currency, asOf, accounts: rows };
}

export async function getLedgerBalances(db: D1Database, { asOf }: z.infer<typeof trialBalanceSchema>) {
  return ledgerBalancesFrom(asOf, await reportTotals(db, null, asOf, false));
}

export function trialBalanceFrom(asOf: string, yearStart: string, all: RangeTotal, year: RangeTotal) {
  const ofYear = new Map(year.accounts.map(({ accountId, signedAmount }) => [accountId, BigInt(signedAmount)]));
  // Signed amounts are debit positive, so a profit of the earlier years is a credit.
  const retained = all.totals.revenue + all.totals.expense - year.totals.revenue - year.totals.expense;
  let totalDebit = retained > 0n ? retained : 0n;
  let totalCredit = retained < 0n ? -retained : 0n;
  const rows: BalanceRow[] = all.accounts.map(({ accountId, accountName, classification, signedAmount }) => {
    const signed = isProfit(classification) ? ofYear.get(accountId) ?? 0n : BigInt(signedAmount);
    if (signed > 0n) totalDebit += signed;
    else totalCredit -= signed;
    return { accountId, accountName, classification, ...columns(signed) };
  });
  return {
    currency: all.currency, asOf, fiscalYearStart: yearStart, accounts: rows,
    retainedEarnings: columns(retained),
    totalDebit: totalDebit.toString(), totalCredit: totalCredit.toString(),
  };
}

/**
 * The trial balance at the end of `asOf`. An Asset, Liability, or Equity
 * account has its balance from the first entry. A Revenue or Expense account
 * has its balance of the fiscal year of `asOf`, and the profit of the earlier
 * fiscal years is `retainedEarnings`, so the trial balance is the one of
 * Books that post a closing entry at each year end. The two totals are equal.
 * See docs/decisions/trial-balance.md.
 */
export async function getTrialBalance(db: D1Database, { asOf }: z.infer<typeof trialBalanceSchema>) {
  const books = await currentBooks(db);
  const yearStart = fiscalYearStart(asOf, books?.fiscalYearStartMonth ?? 1);
  const [all, year] = await rangeTotals(db, [
    { from: null, to: asOf, profitOnly: false },
    { from: yearStart, to: asOf, profitOnly: true },
  ]);
  return trialBalanceFrom(asOf, yearStart, all, year);
}

export const accountLedgerSchema = z.object({
  accountId: identifier,
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  coding: codingFilterSchema.optional()
    .describe("Only lines with one of these values in each named dimension. null selects lines with no value. A column of a grouped P&L gives its filter."),
  codingAsOf: codingAsOfSchema.optional()
    .describe("Read the coding as it was at this time. A date means the end of that day in the time zone of the Books."),
  contactId: identifier.nullable().optional()
    .describe("Only lines of entries with this Contact. null selects entries with no Contact."),
  cursor: z.string().min(1).max(1000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
const ledgerCursor = z.object({
  accountId: identifier,
  from: z.iso.date().nullable(),
  to: z.iso.date().nullable(),
  /** The SHA-256 of the filters of the first page as JSON, or null without filters. */
  filters: z.string().nullable().default(null),
  postingDate: z.iso.date(),
  sequence: z.number().int().positive(),
  lineNumber: z.number().int().positive(),
});

type LedgerLineRow = {
  lineId: string;
  entryId: string;
  sequence: number;
  lineNumber: number;
  postingDate: string;
  memo: string | null;
  amount: string;
  sourceType: string | null;
  sourceId: string | null;
};

/**
 * The lines of one account in the order of the Journal, each with the
 * balance of the account after it. Amounts are signed: a debit is positive.
 * The opening balance is the balance before the first line of the page.
 * A coding or Contact filter limits every line and balance to the lines that
 * it selects, so the lines of a P&L cell add up to that cell.
 */
export async function getAccountLedger(db: D1Database, input: z.infer<typeof accountLedgerSchema>) {
  checkDateRange(input.from, input.to);
  const scope = { accountId: input.accountId, from: input.from ?? null, to: input.to ?? null };
  const filterInput = {
    ...(input.coding ? { coding: input.coding } : {}),
    ...(input.codingAsOf !== undefined ? { codingAsOf: input.codingAsOf } : {}),
    ...(input.contactId !== undefined ? { contactId: input.contactId } : {}),
  };
  // The cursor keeps a hash of the filters, so its length does not grow with them.
  const filters = isEmpty(filterInput) ? null : await sha256(JSON.stringify(orderedJson(filterInput)));
  let cursor: z.infer<typeof ledgerCursor> | null = null;
  if (input.cursor) {
    try {
      cursor = ledgerCursor.parse(JSON.parse(decodeURIComponent(atob(input.cursor))));
    } catch {
      cursor = null;
    }
    if (!cursor || cursor.accountId !== scope.accountId || cursor.from !== scope.from || cursor.to !== scope.to
      || cursor.filters !== filters) {
      throw new LedgerError("The page cursor is invalid for these filters.");
    }
  }
  const account = await db.prepare(`
    SELECT id, name, normal_balance AS normalBalance, classification FROM accounts WHERE id = ?
  `).bind(scope.accountId).first<{ id: string; name: string; normalBalance: string; classification: string }>();
  if (!account) throw new LedgerError("Ledger Account not found.", 404);
  await checkDimensions(db, Object.keys(input.coding ?? {}));

  const limit = input.limit ?? 100;
  const key = "(entry.posting_date, entry.sequence, line.line_number)";
  const after = cursor ? [cursor.postingDate, cursor.sequence, cursor.lineNumber] : [null, null, null];
  // ?1 to ?7 are the parameters below. The filter takes the next numbers.
  const params = new SqlParams(scope.accountId, scope.from, ...after, scope.to, limit + 1);
  const filter = lineScopeSql(params, {
    coding: input.coding,
    codingAt: await codingInstant(db, input.codingAsOf),
    contactId: input.contactId,
  });
  const lines = "FROM journal_lines AS line JOIN journal_entries AS entry ON entry.id = line.entry_id"
    + " WHERE entry.posted = 1 AND line.account_id = ?1" + filter;
  const [opening, page] = await db.batch<{ balance: string } | LedgerLineRow>([
    db.prepare(`
      SELECT CAST(COALESCE(SUM(line.amount), 0) AS TEXT) AS balance ${lines}
        AND CASE WHEN ?3 IS NULL THEN ?2 IS NOT NULL AND entry.posting_date < ?2 ELSE ${key} <= (?3, ?4, ?5) END
        -- Both statements name each parameter, so they bind the same list.
        AND ?6 IS ?6 AND ?7 IS ?7
    `).bind(...params.values),
    db.prepare(`
      SELECT line.id AS lineId, entry.id AS entryId, entry.sequence, line.line_number AS lineNumber,
        entry.posting_date AS postingDate, entry.memo, CAST(line.amount AS TEXT) AS amount,
        line.source_type AS sourceType, line.source_id AS sourceId
      ${lines} AND (?2 IS NULL OR entry.posting_date >= ?2) AND (?6 IS NULL OR entry.posting_date <= ?6)
        AND (?3 IS NULL OR ${key} > (?3, ?4, ?5))
      ORDER BY entry.posting_date, entry.sequence, line.line_number LIMIT ?7
    `).bind(...params.values),
  ]);
  const openingBalance = BigInt((opening.results[0] as { balance: string }).balance);
  let balance = openingBalance;
  const rows = (page.results as LedgerLineRow[]).slice(0, limit).map(({ sourceType, sourceId, ...row }) => {
    balance += BigInt(row.amount);
    return { ...row, source: sourceRef(sourceType, sourceId), balance: balance.toString() };
  });
  const last = rows.at(-1);
  return {
    account,
    ...scope,
    ...filterInput,
    openingBalance: openingBalance.toString(),
    lines: rows,
    closingBalance: balance.toString(),
    nextCursor: page.results.length > limit && last
      ? btoa(encodeURIComponent(JSON.stringify({
        ...scope, filters, postingDate: last.postingDate, sequence: last.sequence, lineNumber: last.lineNumber,
      })))
      : null,
  };
}
