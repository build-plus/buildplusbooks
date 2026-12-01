# Sections of the statements and the statement of cash flows

Status: Accepted.

Each account can name its `section` in its statement. The Balance Sheet gives
current and noncurrent assets and liabilities. The P&L gives the gross
profit and the operating income. A new report, `get_cash_flow`, is the
statement of cash flows by the indirect method. The totals that the reports
gave before do not change.
[Sections of an account](../../migrations/0008_account_sections.sql)
[Reports](../../src/core.ts)

## The problem

The reports were a P&L with two totals, a Balance Sheet with three, and a
trial balance. An account had one of five classes and nothing else. The
Books could not show what a full set of statements shows: how much of the
assets turns into cash within a year, what the sales earn before overhead,
and where the cash of the year came from and went.

## The principle

- ASC 230-10-15-3: an entity that gives a balance sheet and an income
  statement also gives a statement of cash flows for each period of the
  income statement.
- ASC 230-10-45-10 to 45-17: the statement classifies cash receipts and
  payments as investing, financing, or operating activities. Operating is
  what is neither investing nor financing.
- ASC 230-10-45-28: an entity that does not report operating cash receipts
  and payments by the direct method reconciles net income to the net cash
  flow from operating activities. That is the indirect method.
- ASC 230-10-45-4: the statement explains the change in cash and cash
  equivalents, and its total is the amount on the balance sheet.
- ASC 210-10-45-1 to 45-12: current assets are cash and the assets that
  become cash, or are sold or used, within one year or the operating cycle.
  Current liabilities are those that use current assets within that time. An
  entity that separates them presents a classified balance sheet, with a
  total of each.
- ASC 220-10 presents net income, and the Codification gives a nonpublic
  entity no fixed list of its captions. Gross profit and operating income are
  the usual steps of a multi-step income statement, and SEC Regulation S-X
  Rule 5-03 gives the captions of a public company. The Worker gives the
  steps and leaves the layout to the preparer.

## The decision

1. **An account has an optional `section`.** An Asset account is `cash`,
   `current`, or `noncurrent`. A Liability account is `current` or
   `noncurrent`. A Revenue account is `operating` or `other`. An Expense
   account is `cost_of_sales`, `operating`, or `other`. An Equity account has
   none. The database refuses a section that does not fit the class.
2. **An account with no section takes the common case.** An Asset or
   Liability account is current, and a Revenue or Expense account is
   operating. Books from before this decision get the same totals as before,
   and one subtotal of each kind that holds everything. Each account row of a
   report shows its section, so a reader sees what a subtotal holds.
3. **The section is presentation.** It changes no posting and no total of a
   class, so an accountant can set it after the account is in use, unlike the
   class. The change log records each change. A change moves the account in
   the reports of each date, as a reclassification of the comparative period
   does.
4. **The P&L gives the steps.** `operatingRevenue` less `costOfSales` is
   `grossProfit`. Less `operatingExpenses` it is `operatingIncome`. Plus
   `otherIncome` and less `otherExpenses` it is `netProfit`. `revenue`,
   `expenses`, and `netProfit` are the totals of before.
5. **The Balance Sheet gives the classes of ASC 210.** `cash`,
   `currentAssets` (with the cash), `noncurrentAssets`, `currentLiabilities`,
   and `noncurrentLiabilities`, beside `assets`, `liabilities`, and `equity`.
6. **`get_cash_flow` uses the indirect method.** Cash is the accounts with
   the section `cash`. The operating activities start from the net profit of
   the range. Each other Asset, Liability, and Equity account explains the
   opposite of the change of its balance in the range: a debit to it uses
   cash, and a credit provides it. The three activities add up to the change
   in cash, because each Journal Entry balances, and the Worker checks that
   on each read. With no cash account, the tool refuses.
7. **`cashFlow` names the activity of an account, and the section gives the
   default.** A current account is operating. A noncurrent Asset account is
   investing. A noncurrent Liability account and an Equity account are
   financing. Accumulated depreciation is a noncurrent Asset account with
   `cashFlow: "operating"`, so depreciation is an adjustment of the net
   profit and not a receipt from investing.
8. **The statement is accrual.** The cash-basis reports are a view for a tax
   return, and a statement of cash flows reconciles accrual net income.
9. **The exports follow.** The P&L and Balance Sheet CSV files have a
   `subsection` column and `subtotal` rows. `cash-flow` is a CSV report, and
   the year-end package holds `cash-flow.csv` and checks it against the
   Balance Sheet and the P&L when the Books name a cash account.

## What the Worker does not do

These are for the preparer of the statements. The Worker reports what the
accounts hold and does not guess.

- **Gross cash flows.** ASC 230-10-45-7 to 45-9 presents most investing and
  financing receipts and payments gross. The statement shows the net change
  of each account in the range: a loan drawn and partly repaid in one year is
  one amount. `get_account_ledger` lists the debits and the credits of the
  account.
- **Noncash investing and financing.** ASC 230-10-50-3 discloses them apart
  from the statement, such as equipment bought with a loan from the seller.
  The statement shows the two changes as an investing use and a financing
  source of the same amount.
- **Interest and income taxes paid** (ASC 230-10-50-2), and restricted cash
  (ASC 230-10-45-4). Give a restricted cash account the section `cash` to
  have it in the total.
- **The current portion of long-term debt.** A loan account has one section.
  Keep the part due within a year in an account of its own, or post the
  reclassification at the year end.
- **Complex multi-activity disposals.** Single-activity asset disposals and debt
  extinguishments that pair an `investing` or `financing` account with a
  credit-normal operating contra-asset (such as accumulated depreciation) or a
  `section: "other"` gain/loss account are automatically reclassified out of
  operating activities into the transaction's investing or financing section
  (ASC 230-10-45-12, 230-10-45-28). Compound entries that mix both investing
  and financing accounts in one entry are left unadjusted; review those in
  `get_account_ledger`.
- **Balances on the other side.** A receivable account with a credit balance
  or a bank account with an overdraft stays in its section with a negative
  amount (rather than reclassifying bank overdrafts as current liabilities /
  financing under ASC 210-20 and ASC 230).
- **The other statements and the notes.** The Worker has no statement of
  changes in equity and no statement of comprehensive income. Books with no
  other comprehensive income need none of the second (ASC 220-10-15-3).
