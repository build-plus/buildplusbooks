# Build Plus Books docs

Use the [project README](../README.md) to install, run, or deploy Build Plus
Books. Agents load the
[Build Plus Books skill](../.agents/skills/build-plus-books/SKILL.md).

## Current behavior

- [Guide](./guide.md) gives the settings, roles, tools, Invoices and Bills,
  bank CSV import, period close, exports and the year-end package, stored
  documents, backups, custom scenarios, and verification.
- [Accounting scenarios](./accounting-scenarios.md) shows the Journal Entries,
  reports, period closes, a payroll accrual, access grants, Bills, Invoice
  settlements, a custom scenario with a statement rule, tiered coding with a
  flux acknowledgment, and database refusals.
  The test runs the Worker against local D1.
- [accounting-scenarios.beancount](./accounting-scenarios.beancount) holds the
  same Journal and the reported balances for a check with Beancount.
- [Report validation](./report-validation.md) checks the reports against
  Beancount and SlowBooks Pro.

## Decisions

- [One Worker and D1 database per set of Books](./decisions/one-database-per-books.md)
- [Separate marketing site](./decisions/separate-marketing-site.md)
- [Period close](./decisions/period-close.md)
- [Trial balance by fiscal year](./decisions/trial-balance.md)
- [Bank reconciliation](./decisions/bank-reconciliation.md)
- [Access and attribution](./decisions/access-and-attribution.md)
- [Document balances from the Journal](./decisions/document-balances.md)
- [Invoice Lines that defer revenue](./decisions/contract-liabilities.md)
- [Write-offs against an allowance for credit losses](./decisions/credit-loss-allowance.md)
- [Cash-basis reports from the accrual Journal](./decisions/cash-basis-reports.md)
- [Sections of the statements and the statement of cash flows](./decisions/financial-statements.md)
- [Exports and the year-end package](./decisions/exports.md)
- [Document storage in R2](./decisions/document-storage.md)
- [Unified scenario rulebook and automated close](./decisions/rulebook.md)

Each decision records one accepted choice and its reasons. If the choice
changes, write a new decision and mark the old one as superseded.

## Plans

Plans live in `docs/plans`, which stays out of the repository for now. Start
each plan with its status. When work is complete, record the current behavior
in these docs and update the plan.
