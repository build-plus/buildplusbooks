# Build Plus Books docs

Use the [project README](../README.md) to install, run, or deploy Build Plus
Books. Agents load the
[Build Plus Books skill](../.agents/skills/build-plus-books/SKILL.md).

## Current behavior

- [Guide](./guide.md) gives the settings, roles, tools, Invoices and Bills,
  bank CSV import, period close, backups, custom scenarios, and verification.
- [Accounting scenarios](./accounting-scenarios.md) shows the Journal Entries,
  reports, period closes, access grants, Bills, Invoice settlements, and
  database refusals from a test that runs the Worker against local D1.
- [accounting-scenarios.beancount](./accounting-scenarios.beancount) holds the
  same Journal and the reported balances for a check with Beancount.

## Decisions

- [One Worker and D1 database per set of Books](./decisions/one-database-per-books.md)
- [Separate marketing site](./decisions/separate-marketing-site.md)
- [Period close](./decisions/period-close.md)
- [Bank reconciliation](./decisions/bank-reconciliation.md)
- [Access and attribution](./decisions/access-and-attribution.md)
- [Document balances from the Journal](./decisions/document-balances.md)
- [Cash-basis reports from the accrual Journal](./decisions/cash-basis-reports.md)

Each decision records one accepted choice and its reasons. If the choice
changes, write a new decision and mark the old one as superseded.

## Plans

- [Cloudflare release plan](./plans/cloudflare-ledger.md)
- [Report validation](./plans/cloudflare-ledger-report-validation.md)
- [Public example deployment](./plans/public-example-deployment.md)

Start each plan with its status. When work is complete, record the current
behavior in the docs and update the plan.
