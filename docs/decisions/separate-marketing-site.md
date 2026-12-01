# Separate marketing site

Status: Accepted.

Keep the public marketing site in a separate repository and deploy it
independently. The public site can describe Build Plus Books, give agents a
deployment prompt, and link to the application repository. It has no
**Deploy to Cloudflare** button: a person or their agent deploys from a clone
with `npm run deploy:book`, which is the one deployment path that the tests
and the guide cover. The button made a weaker deployment (no tax key, no
bucket setup, no email binding), copied the repository into the GitHub
account of the owner, and needed its own list of bindings here.

The application repository contains the Worker, D1 migrations, deploy
command, and instructions to operate a set of Books. A clone starts the
read-only Ledger at the Worker root and serves the agent skill at
`/skill.md`.

A change to the public site requires a deployment of that site. It needs no
release of the application and no change to an owner's D1 database.
[Deployment command](../../scripts/deploy-book.mjs)
