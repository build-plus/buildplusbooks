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
| Accountant | Change the settings and chart. Close and reopen periods. Write off Invoices. Post a manual entry that names an Invoice, a Bill, or a customer credit as its source. |
| Owner | Grant and revoke access. Read the access records. |

The owner token in the Worker secrets is the root grant with the owner role.
It sets up the Books and grants each other access. An owner gets the token of
a new grant once. A lost token needs a new grant.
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

A person and the agent of that person have separate grants, so an entry
shows which one posted it. The grant does not link an agent to its person.
The name carries that link. Contact and draft changes record no grant. Their
postings do.
