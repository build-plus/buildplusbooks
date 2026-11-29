# One Worker and D1 database per set of Books

Status: Accepted.

Deploy one Worker and one D1 database for each set of Books in the owner's
Cloudflare account. Each Worker URL identifies one set of Books. The Worker
uses its `DB` binding for all access to accounting data.

The owner can deploy a second set of Books with a different name. The deploy
command records each D1 database ID with its Worker configuration. On an
update, the command applies pending migrations to that same database. This
gives each set of Books an independent database and deployment.

Agents use an authenticated MCP endpoint to read and write accounting records.
The browser uses a separate credential for the read-only Ledger.
[Deployment command](../../scripts/deploy-book.mjs)
[Worker routes](../../src/index.ts)
