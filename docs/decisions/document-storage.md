# Document storage in R2

Status: Accepted.

The Books keep the files that the records came from and the files that went
out, in an R2 bucket in the Cloudflare account of the owner. D1 holds the
record of each file. A person can go from a Journal Line to the statement
file behind it and show that the file is the one the Books read.
[Storage](../../src/storage.ts) · [Uploads](../../src/uploads.ts) ·
[Stored exports](../../src/stored-exports.ts) ·
[Guide](../guide.md#documents)

## A document is addressed by its hash

The R2 key of a document is `sha256/<hash of its bytes>`, and `documents` is
unique by that hash.

- The same file stored twice is one object and one row.
- A key never changes its bytes, so the Worker never overwrites a document.
- The hash in D1 is the proof. Anyone with the file and the row can check
  that the file is the one the Books stored, with no trust in the bucket.
- The fingerprint that `import_bank_csv` already writes on each statement
  row is the SHA-256 of the CSV text, so it is also the hash of the stored
  file.

`documents` and `document_links` are append only. Triggers refuse each
delete, each update of a link, and each update of a document other than its
hold and one purge. One document can support many records, and a document
can wait with no link.

## The Worker signs its own URLs

An upload and a download are paths on the Worker with an expiry and an
HMAC-SHA256 signature. They need no bearer token and no session: the URL is
the permission. The body streams through the Worker to or from the bucket.

This is chosen over S3 presigned URLs of R2.

- A presigned URL needs an R2 access key in the Worker secrets and a CORS
  rule on the bucket. The deploy command would have to make both.
- A presigned PUT cannot hold an upload to its size, its type, and its hash.
  Through the Worker, the signature covers the upload ID, the size, the
  hash, the content type, and the expiry, and the Worker checks each one. So
  a URL cannot store another file, a larger file, or the same file later.
- The bucket has no public address at all.

The cost is the body limit of a Worker request, 100 MB on Workers Free. An
upload takes at most 25 MB.

The signing key is 32 random bytes that the Worker makes at first use and
keeps in D1. It is not a secret of the owner and is not derived from one, so
a change of the owner token breaks no URL, and a lost key costs only the
URLs of the last minutes. The Worker makes a new key each 30 days and keeps
the one before it, which still checks the URLs it signed.

A signed URL works for anyone who holds it until it expires. That is the
trade for a link that `curl` and a browser open with no header. An upload URL
lasts 15 minutes and takes one upload. A download URL lasts 5 minutes and
opens one document: the download must start in that time, not end. No row
records each download URL: a URL can be passed on, so a row would say who
asked, not who read.

## A file never passes through a tool call

An agent would pay for each byte of a PDF as tokens, and the limit of a tool
call is far below a statement PDF. `create_upload` returns a URL, and the
bytes go to it with `curl` or the CLI. The two files that the Worker already
holds from a tool call, the CSV text of an import post and the statement
file of a completed reconciliation, it stores itself.

The import puts the file in the bucket and records the source links
before it applies the first row. If a failed write leaves a file that
supports no posted row, an owner can review it in Documents.
`verify_documents` lists R2 objects that have no D1 record.

## A viewer downloads documents

A viewer reads every report and every record, so a viewer also reads the
files behind them. Uploads and links need a bookkeeper. A hold and a purge
need an owner.

## An export of a closed period is stored

An export is stored when its last date is on or before the closed-through
date, because the Journal cannot change under it. The first request builds
it into the bucket while it streams to its reader, and later requests read
the bucket. A reopen keeps the row with its close, and the next close gets a
new export.

- The package with tax IDs is never stored. A stored copy would put in clear
  text what D1 keeps encrypted with `LEDGER_TAX_KEY`. Encrypting the stored
  archive instead would need the whole archive in memory.
- The stored copy is what its first reader received. It is a record of what
  went out, more than a cache: a change that a closed period still allows,
  such as a new account name, is not in it.
- An export has no known length. A file below 5 MiB is collected and put in
  one call. A larger one goes to a multipart upload at a temporary key in
  parts of 5 MiB, and moves to the key of its hash when the hash is known.
  The Worker holds one part in memory. The temporary object is the one thing
  that the Worker deletes besides a purge, and it is no document.

## Retention and purge

`retainUntil` is the end of the fiscal year of the stored date plus
`documentRetentionYears`, 7 by default: the period that tax records are
commonly kept. The setting changes what later documents get. A purge exists
in the first release because a request to erase personal data has to have an
answer. It removes the bytes and keeps the row with its hash, who purged it,
and why. The database refuses a purge before the retention date and under a
hold, and the Worker also refuses it for a record in an open period.

## The owner of the Cloudflare account

A person with the Cloudflare account can delete or replace an object, and
the Books cannot stop it. `verify_documents` compares each row with the size
and the SHA-256 checksum that R2 keeps for the object, and the close runs it
for the documents of its period as an `info` check (`documents_verified`). An
`info` check is in the close record and does not stop the close: a lost receipt
should not hold the books of a month open. A bucket lock on the `sha256/`
prefix makes R2 itself refuse a delete.

## The bucket is required for posting imports

The `DOCUMENTS` binding holds each statement import's source files.
Without it, a statement can preview but cannot post. Other ledger
operations, including exports, can run without the binding.
`wrangler.jsonc` names the bucket, and `deploy:book` makes
`ledger-<slug>-documents`.

The CLI stores the original CSV before any batch posts. MCP posts store
the supplied CSV before applying rows. A caller can upload the original
PDF or CSV and pass its document ID in `sourceDocumentIds` to associate
it with an import. The Books keep originals by byte hash and make them
available from the journal. Existing entries can have no source file.

## Not here

The Books do not read a document. Reading the amount and the supplier from
a receipt, or the rows from a statement PDF, is extraction and builds on
this. A close check for each expense above an amount with no receipt belongs
to the review checks of the close.
