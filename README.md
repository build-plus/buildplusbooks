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

The **Deploy to Cloudflare** button on the website asks for the owner token
and copies this repository into your GitHub account. If it reports that your
GitHub authorization has expired, uninstall the **Cloudflare Workers and
Pages** app at <https://github.com/settings/installations>, revoke it at
<https://github.com/settings/apps/authorizations>, and run the button again.

To deploy from the command line instead: each set of Books gets its own
deployment and its own tokens. Before you
deploy, confirm the Cloudflare account and the name of the Books. Keep one
secrets file per Books outside the repository. It uses the same names as
`.dev.vars.example`.

```sh
npx wrangler login
npm run deploy:book -- --book my-books --account YOUR_CLOUDFLARE_ACCOUNT_ID --secrets-file /absolute/path/to/secrets.env
```

The command applies the D1 migrations, makes the R2 bucket that keeps the
[documents](./docs/guide.md#documents) of the Books, deploys the Worker, and
prints the Worker URL. When R2 is not turned on for the account, it deploys
with no bucket and the Books store no file. It also writes `.books/my-books.json`. Keep that file. To update,
run the same command again. It reuses the same D1 database. Before a deploy
that changes the schema, run `npm run backup -- --book my-books`.

### Connect an agent

1. Connect an MCP client to `<worker-url>/mcp` over Streamable HTTP. Send
   `Authorization: Bearer <token>`.
2. Call `get_books_config`. Then use `configure_books` to set the name,
   currency, time zone, fiscal year start, business details, control accounts,
   chart of accounts, and coding. The [guide](./docs/guide.md#example-settings-and-chart)
   has example settings.
3. Use `grant_access` to give each agent its own token and role. Use the
   owner token only for setup and for access changes.
4. Open `<worker-url>/ledger/setup`, enter the owner token and your name, and
   register a passkey. From then on you sign in at `<worker-url>/ledger` with
   the passkey. The Ledger has the Journal and each Ledger Account as a
   sheet, and the Invoices, Payables, Contacts, Exports, and Settings.
   Invite each other person from **Settings** > **Access**, or ask your agent
   to call `invite_person`: they open the link once and register their own
   passkey. See [Sign in to the browser](./docs/guide.md#sign-in-to-the-browser).
5. Take the Books away: **Exports** downloads the Journal, the general
   ledger, and each report as CSV, and the year-end package for your tax
   preparer as one zip. Agents call `export_csv` and
   `export_year_end_package`, and download with `npm run export`.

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

- **Document storage and extraction.** Keep source files beside the entries
  they support.
- **Partner integrations.** Banking feeds and document processing.
- **Extensions.** Public or private. Your agent writes one once and runs it
  many times.
- **Multiple entities.** Every set of Books in a single interface.
- **Document templates.** Consistent layouts for the documents you send.
