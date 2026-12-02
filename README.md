# BUILD+BOOKS

Books for your agent. A focused, sturdy ledger you own, your agent manages,
and your accountant reviews.

Each set of Books is one Cloudflare Worker and one D1 database. Agents work
through MCP. The Journal is append-only, and the browser Ledger shows the Books
without editing a record.

## Set up

You need Node.js 22.13 or newer. To deploy, you also need a Cloudflare account.

### Run locally

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

`npm run dev` builds the browser app in `web/` and builds it again when it
changes. For hot reload while you work on the browser app, also run
`npm run dev:web` and open the address it prints. It sends the reads and the
writes to `npm run dev`. A passkey belongs to one address, so sign in at
`http://localhost:8787/ledger` first, and open both servers as `localhost`:
the session then reaches the hot-reload server too.

In `.dev.vars`, set `LEDGER_AGENT_TOKEN`. Generate it with
`openssl rand -hex 32`.
`LEDGER_AGENT_TOKEN` is the owner token. `LEDGER_TAX_KEY` is optional. It
encrypts tax registration numbers. Without it, a key derived from the owner
token encrypts them. To keep that key apart from the owner token, generate one
with `openssl rand -base64 32` and keep a backup of it. Set it before you
replace the owner token: a number encrypted with the owner token cannot be
read after that token changes. The [guide](./docs/guide.md#access-and-roles)
has the steps.

### Deploy to Cloudflare

Deploy from a clone of this repository with one command. You or your agent
run it: it needs a Cloudflare account and no GitHub account. Each set of
Books gets its own deployment and its own tokens. Before you
deploy, confirm the Cloudflare account and the name of the Books. Keep one
secrets file per Books outside the repository. It uses the same names as
`.dev.vars.example`.

```sh
npx wrangler login
npm run deploy:book -- --book my-books --account YOUR_CLOUDFLARE_ACCOUNT_ID --secrets-file /absolute/path/to/secrets.env
```

The command applies the D1 migrations, makes the R2 bucket that keeps the
[documents](./docs/guide.md#documents) of the Books, deploys the Worker, and
prints the Worker URL. Enable R2 for the Cloudflare account before
deploying so the Books can retain statement imports. The command writes
`.books/my-books.json`. Keep that file. To update,
run the same command again. It reuses the same D1 database. Add `--email`
once to give the Worker the binding that Cloudflare sends email through; then
choose the sender in **Settings** > **Email**. Before a deploy
that changes the schema, run `npm run backup -- --book my-books`.

### Connect an agent

1. Open `<worker-url>/ledger/setup`, enter the owner token and your name, and
   register a passkey. From then on, sign in at `<worker-url>/ledger`.
2. Open **Settings** > **MCP** and copy the endpoint. Add it to your client
   and approve the connection in the browser. The endpoint uses the deployment’s
   own `/mcp` path. OAuth is on by default and works on Cloudflare Workers Free.
3. Call `get_books_config`. Then use `configure_books` to set the name,
   currency, time zone, fiscal year start, business details, control accounts,
   chart of accounts, and coding. The [guide](./docs/guide.md#example-settings-and-chart)
   has example settings.
4. Invite people from **Settings** > **Access**. Each person signs in and
   approves their own MCP client. For scripts and unattended agents, use
   `grant_access` with an owner token, then connect using
   `Authorization: Bearer <token>` with the new grant token.
5. Take the Books away: **Exports** downloads the Journal, the general
   ledger, and each report as CSV, and the year-end package for your tax
   preparer as one zip. For scripted downloads, use `npm run export` with a
   grant token.

| Client | Connect over OAuth |
| --- | --- |
| Codex | Run `codex mcp add build-plus-books --url <worker-url>/mcp`, then `codex mcp login build-plus-books` if Codex has yet to prompt you. |
| Claude Code | Run `claude mcp add --transport http build-plus-books <worker-url>/mcp`, then connect through `/mcp` in Claude Code. |
| Claude Desktop | Add a custom connector under **Customize** > **Connectors**. Use the public HTTPS endpoint and choose **Register automatically** under **OAuth client**. |

See [MCP connections](./docs/guide.md#mcp-connections) for roles, expiry, and
disconnecting a client.

Agents get their workflows from the
[Build Plus Books skill](./.agents/skills/build-plus-books/SKILL.md). The
Worker also serves it at `/skill.md`. To use it in Claude Code, copy its
directory to `.claude/skills/`. The [guide](./docs/guide.md) covers roles,
tools, Invoices and Bills, bank CSV import, bank reconciliation, period
close, exports, backups, and verification.

### Stay up to date

Each version of BUILD+BOOKS is a
[GitHub Release](https://github.com/build-plus/buildplusbooks/releases). To
hear of each one, open the repository on GitHub and choose
**Watch → Custom → Releases**. GitHub then notifies you of new releases only.

The Books also tell you. The sidebar of the browser Ledger shows the running
version and a quiet line when a newer release exists. The browser asks GitHub
for the latest release, so the Worker never calls out. `get_books_config`
returns the running version to your agent, and the agent skill tells the agent
to tell you of a newer release. To update, read the version's entry in
[CHANGELOG.md](./CHANGELOG.md), follow its migration steps, and run the deploy
again from the new version.

## Features

| Product | Auditable | Shareable | Any AI | Own your data | Free |
| --- | :-: | :-: | :-: | :-: | :-: |
| **BUILD+BOOKS** | ✓ | ✓ | ✓ | ✓ | ✓ |
| QuickBooks | ✓ | ✓ | ~ | ✗ | ~ |
| Xero | ✓ | ✓ | ~ | ✗ | ✗ |
| Puzzle | ✓ | ✓ | ✓ | ✗ | ✗ |
| Vult | ✓ | ~ | ✓ | ✗ | ✗ |
| SlowBooks Pro | ✓ | ✓ | ~ | ✓ | ✓ |
| Ekwo OS | ✓ | ✓ | ✓ | ~ | ✓ |
| ChatGPT for Accounting | ✗ | ~ | ✗ | ✗ | ✗ |

✓ yes · ~ partial · ✗ no. Checked on 30 November 2026 against each vendor's
public pages.

- **Auditable.** The ledger database is auditable. Every entry and every
  change records who made it and when. A seal of the Journal shows a later
  change to a posted entry. A change to a Contact, a draft, or the
  settings also records what changed.
- **Shareable.** Your staff and your accountant each get their own access,
  with a role that fits.
- **Any AI.** You bring your own AI agent, from any vendor, with write access.
- **Own your data.** The ledger, the agent endpoint, and the interface all run
  on your own infrastructure, in an account you own.
- **Free.** The software is free, so you pay only for your infrastructure and
  your agent.

## Roadmap

- **Document extraction.** Extract structured details from stored receipts,
  bills, and statement PDFs. (Document storage in R2 is already built.)
- **Partner integrations.** Banking feeds and document processing.
- **Extensions.** Public or private. Your agent writes one once and runs it
  many times.
- **Multiple entities.** Every set of Books in a single interface.
- **Document templates.** Consistent layouts for the documents you send.
