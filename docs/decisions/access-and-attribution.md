# Access and attribution

Status: Accepted.

Each person and each agent with access to a set of Books has one access grant
in the D1 database of those Books. A grant has a name, a kind (person or
agent), one role, and the hash of its own token. The roles are in order.
Each role can do what the role before it can do.

| Role | Adds |
| --- | --- |
| Viewer | Read the Journal, the documents, and the reports. |
| Bookkeeper | Post and reverse entries. Work with Contacts, Invoices, Bills, payments, and bank files. |
| Accountant | Change the settings and chart. Close and reopen periods. Write off Invoices. Review entries. Post a manual entry that names an Invoice, a Bill, or a customer credit as its source, or that has a line on the receivable, payable, or customer credit account of the Books. |
| Owner | Grant and revoke access. Read the access records. Turn dual control on and off. |

The owner token in the Worker secrets is the root grant with the owner role.
It sets up the Books and grants each other access. An owner gets the token of
a new grant once. A lost token needs a new grant. A person who signs in to the
browser gets an invite link in place of a token.
[Access implementation](../../src/access.ts)
[Roles of the tools](../../src/index.ts)

The grants are the audit trail of access. A grant cannot be deleted or
changed. A revoke marks it once with the time, the owner, and the reason. The
records hold grants and revokes. They do not hold each read.

Each Journal Entry records the grant that posted it. Each close and reopen
records its grant. The Worker checks the role before each tool call. The
database also refuses a posting or a close by a grant with no access or with
a lower role, and a grant or revoke by a grant that is not an owner.
[Schema and triggers](../../migrations/0001_schema.sql)
[Accounting scenarios](../accounting-scenarios.md#give-access-by-role)

A person and an unattended agent of that person have separate grants when
created with `grant_access`, so an entry shows which one posted it. The grant
does not link an agent to its person. The name carries that link. An
interactive MCP client connected over OAuth acts directly under the approving
person's grant (without access-management tools), so writes record under that
person's grant; under dual control, use a separate `grant_access` agent grant
when a person needs to review or reconcile what their agent posted.

## Control accounts

The receivable, payable, and customer credit accounts of the Books are
control accounts: the Invoices, the Bills, and the customer credits explain
their balances. A manual entry with a line on one of them needs the
accountant role, with or without a document as its source, and so does a bank
row that posts to one with no Invoice or Bill. A bookkeeper uses the tools of
the documents, which keep each balance due. The close still checks that the
lines with no document net to zero.

## Dual control

Many Books have one owner and one agent, so one grant can post, reconcile,
and close. `dualControl` in the Books settings is for Books with more than
one person. It is off by default, and only an owner changes it, since it
limits what an accountant does alone. With it on:

- **Each manual entry has a review before the close.** A manual entry is one
  that no document tool and no bank row posted, and a reversal is one. An
  accountant or an owner records the review with `review_journal_entries`.
  The database refuses the review of an entry by the grant that posted it,
  and keeps each review. The close check `manual_entries_reviewed` lists the
  entries that wait.
- **The grant that posts to an account does not reconcile it.** A
  reconciliation completes by a grant that posted no entry with a line of
  the account in its period.
- **A close over a failed check needs an owner.**

With or without dual control, a close over a failed check gives its reason
in `note`, and no close accepts a Journal that does not balance.
[Review table](../../migrations/0014_dual_control.sql)
[Period close](./period-close.md)

A review says that a second grant looked at the entry. It does not hold the
source document, and it is not an approval before the posting: the entry
posts first, and the close waits for the review.

## People and browser sign-in

A person signs in to the browser with a passkey, and each session runs as the
grant of that person. A grant stays the one identity of attribution and the
one role model: the `people` and `person_grants` tables say whose grant it
is, and the triggers of the Books keep checking the grant. A person has one
grant with access at a time. A role change is a revoke and a new grant for
the same person.

The sign-in is a small module in the Worker, on Web Crypto and D1, with
SimpleWebAuthn for the passkey checks. It has no password, so a sign-in costs
one signature check and fits the CPU limit of Workers Free, and each set of
Books signs in with no central service. An auth framework with its own users,
roles, and upgrade steps would add a second role model next to the grants.

- **The owner token makes the owner account** at `/ledger/setup`, and stays
  the way back in for an owner without a passkey. It makes no second owner.
- **An owner invites each other person.** The invite is a link that opens
  once, for 7 days. The grant of an invited person has a token that no one
  holds, so it opens only through sign-in.
- **A token no longer opens the browser.** The view token is gone. The token
  of a person grant from before this change opens `/ledger/enroll` once, to
  register a passkey.
- **Email is optional, and a passkey is optional with it.** With a mail
  sender, a code by email signs a person in, and a new person whose invite
  has an address can join with a code and no passkey. Without a sender, a
  passkey is the one way in. A session of a code changes no access, so the
  mailbox of an owner alone cannot give or take access.
- **A change of access needs a passkey check** in the last 10 minutes: an
  invite, a revoke, a change of a role, a change to a passkey or an email
  address, a change of how the Books send email, toggling MCP OAuth, and
  approving an MCP OAuth connection for any owner or any person with a
  passkey (an email-code-only non-owner needs a fresh sign-in within 10
  minutes). **Sign out everywhere** ends both browser sessions and active MCP
  OAuth connections of the person's grant.
- **A role change is one step for a person and two records for the Books.**
  `change_role` and the Access page revoke the grant and make the new one in
  one batch, so the role of a grant stays fixed and no person is left with
  no grant between the two.
- **An owner sets the mail sender in the browser.** Cloudflare is the
  default, since it needs no second account, and Resend takes an API key
  that the Books keep encrypted. The environment of the Worker is the
  fallback from before the setting.

Sign-in gives the browser a random session ID. The `browser_sessions` table
keeps its hash, its person, its grant, and its end, so sign-out ends the
session on the Worker and a copy of the cookie stops working. No session
depends on the owner token. A session ends 7 days after sign-in, 12 hours
after its last request, and when its grant is revoked. The cookie is
`SameSite=Lax`: a link from an email keeps the session, each GET only reads,
and each POST needs the `Origin` of the Worker. Sign-in stops for an IP
address after 10 failures in 15 minutes. The database keeps an HMAC of the
address, not the address. Sessions, failures, codes, and challenges are not
records of the Books, so the Worker ends sessions and deletes old rows. A
person, a passkey, and an invite are records of access and stay.
[People, passkeys, and sessions](../../migrations/0017_people.sql)
[Sign-in routes](../../src/auth.ts)
[Guide](../guide.md#sign-in-to-the-browser)

## Changes outside the Journal

A posting records its grant on the Journal Entry. The other writes record
their grant in the change log: a Contact, a draft Invoice or Bill, the issue,
approval, and void of a document, the Books settings and chart, and an
accounting scenario. Each change record has the grant, the time, the record,
the action (create, update, or configure), and the old and new values of each
field that changed. A new record has only new values. A configure_books record
holds the settings that changed, the accounts and dimensions that are new or
changed, and the required coding rules that go and come. A call that changes
nothing records nothing.
[Change log](../../src/changes.ts)
[Change log table](../../migrations/0002_change_log.sql)

The Worker writes the change record in the same D1 batch as the change, so
neither lands without the other. A save names the revision it read, and the
revision triggers refuse a save over a later revision, so the old values in the
record are the values the save replaced. configure_books has no revision. Its
change record compares the settings with those the Worker read and stops the
batch when they differ. Triggers on accounting_scenarios write their records
in the database. They also write each revision of a scenario with its full
definition, and the database keeps each recorded run of a scenario with its
grant. A revision and a run have no update and no delete.

A change record is permanent. The database refuses its update and its delete,
and refuses a record whose grant has no access or a lower role: a bookkeeper
for Contacts, Invoices, and Bills, and an accountant for the settings and the
scenarios.

The log never holds an encrypted value. The tax ID of a Contact shows as
`encrypted` or null, and a change record names it each time a save stores a
new number.

`list_changes` reads the log by record, grant, and day for each role. The
`get_contact`, `get_invoice`, and `get_bill` tools and the browser Ledger show
the changes of each record.

The log records writes, not reads. It is not hash-chained or signed: an
operator with direct access to the D1 database can drop the triggers.

## Seals of the Journal

The triggers stop a change to a posted entry through the Worker and through
plain SQL. They do not stop a person with direct access to the D1 database
who drops a trigger first. A seal makes that change visible.
`seal_journal` stores a SHA-256 hash of the entries posted after the latest
seal, in the order of their entry numbers, chained to the hash of the seal
before. `verify_journal` computes each seal again and names each run that
differs: a changed, removed, or added entry gives another hash.
[Seals](../../src/seal.ts)
[Seal table](../../migrations/0013_journal_seals.sql)

A seal holds what is fixed at a posting: the number, ID, dates, memo, source,
Contact, and reversal link of the entry, its grant and time, and each line
with its account, amount, and source. Coding is not in it, since coding can
change and each change has its own record.

The database keeps a seal as it keeps a posted entry, with triggers. A person
who rewrites an entry and its seal needs a copy of the hash to go unnoticed
too, so the owner keeps the hash outside the Books: the result of
`seal_journal`, and `journalSeal` in the manifest of each year-end package.
An agent seals after each period close and before a year-end package.

A seal is evidence, not prevention. It does not cover the entries after the
latest seal, the change log, the close records, or the documents. It is not
signed: it shows that the Journal changed, not who changed it.
