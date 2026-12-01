# Report validation for Build Plus Books

Status: Beancount and SlowBooks Pro passed the reference fixture on November
29, 2026, including the period lock. SlowBooks Pro passed the cash-basis case
on November 30, 2026. `npm test` runs Beancount on the Journal of the Worker
when Beancount or `uv` is installed.

Use Beancount to check dated postings and exact account totals. Use SlowBooks
Pro to check reports from a second accounting engine and to test native
Invoices, Bills, and receipts. Compare both with an independently calculated
result. The first comparison uses accrual accounting and one currency.

The reference versions are Beancount `3.2.3`, Beanquery `0.2.0`, and SlowBooks
Pro `v2.31.14` at `ccc067f`. Use original synthetic fixtures and run the
reference tools separately. Beancount and Beanquery publish GPLv2 licenses.
SlowBooks Pro publishes a source-available license that permits independent API
interoperability. [Beancount release](https://pypi.org/project/beancount/3.2.3/)
[Beanquery release](https://pypi.org/project/beanquery/0.2.0/)
[SlowBooks release](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/releases/tag/v2.31.14)
[SlowBooks license](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/LICENSE)

## How the reference systems treat the Books

| Concept                            | Beancount                                                                                                                                                                                                                                                                                                                                                   | SlowBooks Pro                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chart and amounts                  | Dated transactions contain signed postings. Account paths begin with Assets, Liabilities, Equity, Income, or Expenses. An `open` directive establishes the account and can restrict its currency. [Language syntax](https://beancount.github.io/docs/beancount_language_syntax/)                                                                            | Accounts have a type and can have parent accounts. The General Ledger returns separate debit and credit amounts. It derives normal balance from account type. [General Ledger source](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/routes/reports/financial.py#L1092)                                                                                                                                                                        |
| P&L                                | Query Income and Expenses with both posting-date limits. Sum signed amounts for each account. [Beanquery posting fields](https://github.com/beancount/beanquery/blob/v0.2.0/beanquery/sources/beancount.py#L476-L492)                                                                                                                                       | The accrual report includes both boundary dates. It presents cost of goods sold separately from operating expenses. Include both groups in the Build Plus Books Expense comparison. [SlowBooks P&L](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/routes/reports/financial.py#L197)                                                                                                                                                           |
| Balance Sheet and earnings         | `CLOSE ON` excludes its date. Use the day after the required date. `CLEAR` adds the earnings transfer for the report. `OPEN ON` can separate earnings before and during the selected period. [Beancount summarization](https://github.com/beancount/beancount/blob/3.2.3/beancount/ops/summarize.py#L39-L179)                                               | Includes balances through the requested date. It shows prior fiscal years' earnings and current-year profit as two calculated Equity rows. Keep posted Equity separate and combine the calculated rows for comparison with Build Plus Books. [SlowBooks Balance Sheet](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/routes/reports/financial.py#L926)                                                                                        |
| Trial balance                      | Query all account classes through the cutoff and leave out `CLEAR` to get the signed account balances before synthesized earnings entries. [Trial balance method](https://github.com/beancount/docs/blob/master/docs/the_double_entry_counting_method.md#trial-balance)                                                                                     | The native Trial Balance uses cumulative balance sheet accounts, period P&L accounts, and a calculated prior earnings row. Use General Ledger debit minus credit from the start of the fixture to compare raw balances. [SlowBooks Trial Balance](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/routes/reports/financial.py#L1460)                                                                                                            |
| Invoices, receipts, and open items | A shared transaction link can connect Invoice and receipt postings. A `balance` assertion checks the account at the start of the stated date. [Invoice link example](https://beancount.github.io/docs/beancount_language_syntax/#links) [Balance assertion test](https://github.com/beancount/beancount/blob/3.2.3/beancount/ops/balance_test.py#L193-L207) | Creating an Invoice posts its entry. Match that event to issuing an Invoice in Build Plus Books. Historical aging uses allocations through the report date, so a later receipt leaves an earlier Invoice open. [Invoice creation](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/routes/invoices/crud.py#L273) [Historical open balances](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/services/open_balances.py#L1) |
| Coding                             | Tags and links can identify transactions. Posting metadata can identify individual lines. In Beanquery, `FROM` filters transactions and `WHERE` filters lines. [Language syntax](https://beancount.github.io/docs/beancount_language_syntax/) [Query language](https://beancount.github.io/docs/beancount_query_language/)                                  | A Class can come from the line or its transaction. Class and Job reports can select lines across accounts. Compare the first Balance Sheet for the full Books so the comparison includes both sides. [Class grouping](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/routes/reports/financial.py#L38)                                                                                                                                          |
| Close and reversal                 | The `close` directive retires an account. Query closing only changes the report input. A dated correction can be represented by equal and opposite postings. [Account directives](https://beancount.github.io/docs/beancount_language_syntax/) [Report closing](https://github.com/beancount/beancount/blob/3.2.3/beancount/ops/summarize.py#L39-L179)      | The closing date protects activity through that day. A native Journal Entry void reverses on the original date. Use a dated Journal Entry when testing the effect of a later reversal on the two periods. [Period guard](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/services/closing_date.py#L134) [Journal void](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/routes/journal.py#L715)                           |

SlowBooks also produces cash-basis reports and allocates partly paid documents
by payment amount. The second SlowBooks case pays a taxed Invoice and a Bill
in two parts each and compares the cash and accrual P&L and Balance Sheet. The
Worker test of the same events expects the same amounts. The Worker follows
the SlowBooks rules for credits, write-offs, and unapplied cash. It differs on
the date that a later application of a customer credit moves income, and in
the last cent of a line over several payments, so the case leaves those out.
The Worker test covers them on its own. Beancount has no cash-basis reading.
A cash fixture in Beancount would restate the rules of the Worker, so the
comparison uses SlowBooks only.
[SlowBooks cash-basis source](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/app/services/cash_basis.py)
[Cash-basis rules](./decisions/cash-basis-reports.md)

## Baseline run and expected results

Start on December 31 with $100 of owner capital and a $20 cash sale. Issue a
$120 Invoice with $8 tax in January, collect $128, and record a $40 unpaid cost
on January 31. Reverse that cost on February 1. The SlowBooks fixture uses its
native Invoice, receipt, and Bill APIs. It posts the February correction as a
dated Journal Entry to test the report cutoff. It then sets the closing date
to January 31. SlowBooks refuses a bill dated January 28 and posts the same
bill on February 5, and the January 31 Balance Sheet stays the same. The
Worker gives the same result in its close scenario.
[Beancount fixture](../test/fixtures/cloudflare-ledger-baseline.beancount)
[SlowBooks fixture](../test/fixtures/test_cloudflare_ledger_reference.py)

| Check                                                       | Matched result                                                                                       |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Profit for December, January, and February 1                | $20, $80, and $40                                                                                    |
| Accounts Receivable before and after the January 20 receipt | $128, then $0                                                                                        |
| January 31 Balance Sheet                                    | $248 Assets, $48 Liabilities, $200 Equity                                                            |
| January 31 Equity detail                                    | $100 contributed capital, $20 prior earnings, and $80 current earnings                               |
| February 1 Balance Sheet                                    | $248 Assets, $8 Liabilities, $240 Equity                                                             |
| January 31 signed account balances                          | Cash $248, Receivables $0, Payables −$40, Tax Payable −$8, Capital −$100, Revenue −$140, Expense $40 |

Beancount passed its balance assertions. Beanquery returned the statement and
account balances. Beancount rejected an unbalanced transaction and a wrong
same-day balance assertion in separate checks. The custom SlowBooks test passed
against its reporting API with isolated SQLite. It also verified historical
Accounts Receivable aging. Five upstream SlowBooks report checks passed. The
Build Plus Books test uses the same events and checks the local Worker and D1.
[Accounting scenarios](./accounting-scenarios.md)

### Check the Worker with Beancount

The scenario test writes each posted entry of the Worker to a Beancount file.
It writes each account balance from the P&L and the Balance Sheet of the
Worker as a balance assertion at five dates. `bean-check` computes each
balance from the entries. Each assertion uses `~ 0`, because Beancount accepts
a difference of one cent by default. The test also changes one balance by one
cent and one entry to an unbalanced entry, and checks that `bean-check` fails
on each.
[Beancount file of the scenarios](./accounting-scenarios.beancount)
[Export and check](../test/beancount.mjs)

```bash
npm run check:beancount
npm run check:slowbooks
```

The SlowBooks command runs the fixture in a temporary checkout of the pinned
release. It installs a wheel of an earlier `cryptography` release, because
the pinned one needs a Rust build on some platforms.
[SlowBooks command](../scripts/check-slowbooks.sh)

### Repeat the reference runs

Install the pinned Beancount and Beanquery releases in a separate Python
environment. Use the next day's balance assertion to check a bank statement's
ending balance. Run these commands from the Build Plus Books repository root.

```bash
fixture=test/fixtures/cloudflare-ledger-baseline.beancount
bean-check --no-cache "$fixture"
bean-query --format csv "$fixture" "SELECT account, sum(number) WHERE currency = 'USD' AND date BETWEEN 2026-01-01 AND 2026-01-31 AND account ~ '^(Income|Expenses):' GROUP BY account ORDER BY account"
bean-query --format csv "$fixture" "SELECT account, sum(number) FROM OPEN ON 2026-01-01 CLOSE ON 2026-02-01 CLEAR WHERE currency = 'USD' AND account ~ '^(Assets|Liabilities|Equity):' GROUP BY account ORDER BY account"
```

In a temporary SlowBooks checkout of `v2.31.14`, install its runtime and test
requirements. Copy the SlowBooks fixture into its `tests/` directory. Run each
file separately. The upstream test setup creates an isolated SQLite test
database.
[SlowBooks test setup](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/tests/conftest.py#L402)
[Upstream report cases](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/tests/test_reports.py)

```bash
DATABASE_URL='sqlite:///:memory:' python -m pytest -q tests/test_reports.py
DATABASE_URL='sqlite:///:memory:' python -m pytest -q tests/test_balance_sheet_net_income_rounding.py
DATABASE_URL='sqlite:///:memory:' python -m pytest -q tests/test_cloudflare_ledger_reference.py
```

## Compare the reports

Run `npm test` from the Build Plus Books repository root to check the local
baseline. Use these checks when you add more cases.
[Worker test](../test/ledger.test.mjs)

1. Run the same events through the Worker tools with a temporary D1
   database. Save the chart mapping, input events, report options, and raw
   results. Use the Invoice and CSV tools for the native workflow when they
   support the event.
2. Compare dates and source links on the posted entries. Map all systems to the
   same account IDs for comparison. Compare signed account amounts and debit and
   credit totals in exact integer cents. Verify that all signed amounts sum to
   zero before changing the display signs. Compare the entries as well as the
   totals. Two missing entries can cancel each other in the totals.
3. Compare report rows and totals at each cutoff. Verify open Invoice amounts
   before and after settlement. Combine only the calculated Equity rows. Keep
   cash, receivables, payables, tax, and posted capital distinct. Store an
   explanation with any difference in date rules, sign, or grouping. Require
   zero unexplained cents.

| Next fixture                             | Expected result                                                                                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same-day range and later reversal        | Include the first and last dates. A February correction affects February and preserves the January report.                                                     |
| Credit-normal Expense and account rename | A credit reduces total expense. Renaming an account keeps its postings on the same account ID.                                                                 |
| Partial receipt, tax, and rounding       | The Invoice posts net Revenue and a tax Liability. A partial receipt changes Cash and Receivables. Test a half-cent extension with an explicit rounding rule.  |
| Bank CSV overlap and identical payments  | Retry the exact file. Check an overlapping export and two valid payments with the same amount. Check each source event so a net match cannot hide a duplicate. |
| Fiscal year close                        | The period lock is in the scenario test and the SlowBooks fixture. If closing entries ship, recognize cumulative earnings once before and after them.          |

The Build Plus Books scenario test uses production code and checks the posted
Journal Lines. Add original fixtures for cases from Beancount's balance
assertions and SlowBooks' sign and rounding tests.
[Accounting scenarios](./accounting-scenarios.md)
[Beancount precision rules](https://beancount.github.io/docs/precision_tolerances/)
[SlowBooks rounding regression](https://github.com/VonHoltenCodes/SlowBooks-Pro-2026/blob/v2.31.14/tests/test_balance_sheet_net_income_rounding.py)
