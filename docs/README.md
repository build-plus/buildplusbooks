# Build Plus Books docs

Use the [project README](../README.md) to install, run, or deploy Build Plus
Books. Agents can start with [llms.txt](../llms.txt) and load the
[Build Plus Books skill](../.agents/skills/build-plus-books/SKILL.md).

## Current behavior

- [Accounting scenarios](./accounting-scenarios.md) shows the Journal Entries
  and reports from a test that runs the Worker against local D1.

## Decisions

- [One Worker and D1 database per set of Books](./decisions/one-database-per-books.md)
- [Separate marketing site](./decisions/separate-marketing-site.md)

Each decision records one accepted choice and its reasons. If the choice
changes, write a new decision and mark the old one as superseded.

## Plans

- [Cloudflare release plan](./plans/cloudflare-ledger.md)
- [Report validation](./plans/cloudflare-ledger-report-validation.md)

Start each plan with its status. When work is complete, record the current
behavior in the docs and update the plan.
