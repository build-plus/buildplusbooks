# Exports and the year-end package

Status: Accepted.

The Books export a CSV file of the Journal, the general ledger, or one report,
and a year-end package for a tax preparer. An agent asks for an export through
MCP, and a person downloads it from the browser Ledger. Both follow the rules
of the reports: a viewer or a higher role reads them.
[Export implementation](../../src/exports.ts)

## One zip for the year-end package

The year-end package is one zip archive with a `manifest.json` inside it. It
is not a set of separate files with a manifest.

- **One download, one attachment.** A person downloads one file and sends it
  to the tax preparer as it is. The files cannot drift apart, and none goes
  missing on the way. Each desktop system opens a zip with no extra software.
- **One reading of the Books.** One request writes every file from the same
  Journal, through one entry number. Separate downloads would each read the
  Books again, and an entry posted between two of them would make the general
  ledger disagree with the trial balance.
- **Memory stays flat.** The Worker deflates each file as it writes it and
  sends the archive as a stream, so a large general ledger never sits in
  memory at once. Deflate makes the CSV and Beancount text about eight times
  smaller.
- **The manifest still describes it.** `manifest.json` lists each file with
  its rows and bytes, the totals of the reports, and the checks that the
  package ran on its own files. `export_year_end_package` returns the same
  manifest to an agent without a download, so the agent can report what the
  package holds and whether each check passed.

The cost is that a download that ends early leaves no usable file. The zip has
no end record then, so no tool opens it, and the CLI deletes it and says to
run the command again.

## The amounts are the amounts of the reports

Each report file writes the result of the same function as its MCP tool, so
an export cannot compute an amount of its own. The Journal and the general
ledger read the posted lines in pages. The package reads its reports, then
reads the pages through the last entry number that those reports saw. If an
entry posts while the reports are read, the package reads them again. The
package then checks itself: the general ledger opens and closes at the trial
balances, its lines of the year add up to the P&L, and each entry balances. The
Beancount Journal ends with the trial balance and the P&L as balance
assertions, so `bean-check` recomputes them on its own.

## The basis of the owner

The P&L and the Balance Sheet export on either basis, as their tools do. The
Journal, the general ledger, and the trial balance are accrual, because the
Journal is accrual. A year-end package on the cash basis adds the cash-basis
P&L and Balance Sheet and keeps the accrual files, so the general ledger and
the Beancount Journal still tie to reports in the package, and the preparer
sees both bases. A package without a basis follows the `reportBasis` of the
Books. Extra files cannot change an amount, so the package can follow the
setting, while a report without a basis stays accrual.
[Cash-basis reports](./cash-basis-reports.md)

## Tax identification numbers

The list of Contacts paid at or above a threshold is for 1099 review, which
needs the full tax identification number. The package holds it in clear text
only for an owner or an accountant, the roles that already change the
settings and close periods. For a viewer, a bookkeeper, and the view token,
the file has no tax ID column, not even the last four characters. The Worker
decrypts each number while it writes the file. No tool result and no log holds
it.
[Access and attribution](./access-and-attribution.md)

## Limits

One request writes at most 250,000 Journal Lines. A Journal or general ledger
CSV with more fails before it writes anything and says to split the dates. A
fiscal year with more has no package: export its reports at the year end and
its general ledger and Journal by quarter. On a laptop, the package of 250,000
lines takes about six seconds with local D1, well inside the CPU limit of a
Worker on the Workers Paid plan. The Workers Free plan allows 10 ms of CPU and
50 D1 queries per request, which only small exports fit.
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
