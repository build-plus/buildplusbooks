# Separate marketing site

Status: Accepted.

Keep the public marketing site in a separate repository and deploy it
independently. The public site can describe Build Plus Books, give agents a
deployment prompt, and link to the application repository. It can link to
**Deploy to Cloudflare** after that deployment path passes a test.

The application repository contains the Worker, D1 migrations, deploy
command, and instructions to operate a set of Books. A clone starts the
read-only Ledger at the Worker root and serves agent setup instructions at
`/llms.txt`.

A change to the public site requires a deployment of that site. It needs no
release of the application and no change to an owner's D1 database.
[Cloudflare deploy buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
