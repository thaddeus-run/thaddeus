# ThadHub

The web side of Thaddeus: sign-in, organizations, linked machine keys, and pages
for reading repositories that were moved in from a Thaddeus server. It runs as
one Cloudflare Worker that [Alchemy](https://alchemy.run) sets up
([`alchemy.run.ts`](./alchemy.run.ts)). This directory is under the Functional
Source License; see [`../README.md`](../README.md).

The design is in
[the THA-54 spec](../../docs/superpowers/specs/2026-11-29-tha-54-thadhub-sign-in-design.md),
[ADR 0007](../../docs/adr/0007-thadhub-holds-the-key-behind-a-web-session.md)
and
[ADR 0008](../../docs/adr/0008-an-organization-has-a-permanent-tenant-id.md).
[ThadHub's trust boundary](../../docs/thadhub-trust-boundary.md) says who can
read code and what each store holds;
[`test/conformance.test.ts`](./test/conformance.test.ts) checks it.

## How it fits together

- **Worker** ([`src/worker.ts`](./src/worker.ts)): the TanStack Start app, the
  HTTP routes and the test hooks. It holds nothing durable.
- **TenantObject**
  ([`src/trusted/tenant-object.ts`](./src/trusted/tenant-object.ts)): one
  Durable Object per organization, named by the organization's tenant ID and
  running the trusted service's `Authority`, `KeyCustody` and `Migrator` on its
  SQLite storage. Sealed file contents over 32 KiB go to the R2 bucket. Every
  repository read and every migration step is a signed request that this object
  authorizes.
- **Postgres** ([`src/server/db/schema.ts`](./src/server/db/schema.ts)): users,
  web sessions (Better Auth), linked keys, organizations, members and their
  grants, repositories. The tenant policy is derived from it after every change.
- **Organizations** ([`src/server/orgs.ts`](./src/server/orgs.ts)): each has a
  tenant ID that never changes and a handle, the first part of every address.
  The tenant ID names the tenant object and everything it stores, and no page or
  CLI output shows it. When the hub passes on a refusal from the tenant object,
  it puts the handle where the message names the tenant of one of the reader's
  organizations on the web, or of the organization in the address on a machine
  route. Any other tenant becomes "another organization". An admin renames the
  handle on the organization's settings page, `/:org/settings/general`, which
  posts to `/api/orgs/:org/rename`. The old handle stays with the organization
  for good and sends its signed-in members to the new one. A linked machine
  learns the tenant ID from the signed `POST /api/trusted/:org/resolve` and
  names it in everything it signs after that.
- **Web keys** ([`src/server/web-key.ts`](./src/server/web-key.ts)): one key per
  user, wrapped by the root key, that signs the authority requests a browser
  makes. The browser holds only the session cookie.

## Reading a repository

[`src/server/repo.ts`](./src/server/repo.ts) opens a repository for whoever asks
and reads it through the tenant object. The pages are `/:org/:repo/tree/…` for
files, `/:org/:repo/changes` for versions and `/:org/:repo/why/:version` for why
a version changed, and the web API is `/api/tree`, `/api/raw`, `/api/versions`,
`/api/changes` and `/api/why`.

- **Versions.** The file page names the version it shows and its revision.
  `?at=<version>` on the page, on `/api/tree` and on `/api/raw` reads that
  version: its tree, a file as it was, a file deleted since. Without it they
  read the newest version. A version the repository does not have is the
  shared 404. The tree starts with every folder closed, except the ones that
  lead to the open file. A file too large to travel with the page is sized from
  the facts stored at upload and downloaded from `/api/raw` at the page's
  version.
- **Changes.** `/api/changes/:org/:repo/:version` answers the changed paths the
  viewer may read, how many are hidden and the parts their patches come in;
  `?part=n` streams one part as NDJSON, signed for exactly its own paths.
  Expanding a diff's context reads both versions of that file from `/api/raw`
  with `?at=`. The file and change pages highlight in a pool of workers that
  only those two pages start.
- **Grants and exclusions.** A member reads what their read grants on the
  repository name. On the members page, `/:org/settings/members`, an admin gives
  each grant its paths (`**`, `dir/**` or one file) and, under "except", the
  paths it leaves out (`dir/**` or one file). An exclusion wins over every read
  grant on that repository. The tree, files, earlier versions, raw downloads and
  change pages all leave excluded paths out, and a change page counts them as
  hidden. A change to a grant applies to the member's next request.
- **Public repositories.** Every repository is private until an admin makes it
  public on its settings page, `/:org/:repo/settings`, which posts
  `{ "public": true }` to `/api/orgs/:org/repos/:repo/visibility`. Anyone with
  the address then reads all of it without signing in, including paths a
  member's grant leaves out. The organization's policy names its public reader
  key ([`src/server/public-reader.ts`](./src/server/public-reader.ts)) as a
  worker with read on that repository, and each read by someone without a grant
  is signed with that key and checked by the tenant object like any other.
  Making it private takes the grant out of the policy, so the next read is
  refused. A rollback makes a repository private too.
- **Visitors.** Someone who is not signed in gets 401 from the web API and is
  sent to sign in by the pages, unless the repository is public. They are
  limited to 120 requests a minute per address and, together, to 600 a minute
  per organization
  ([`src/server/public-limit.ts`](./src/server/public-limit.ts)), counted in
  `RateLimiter` objects. Over a limit the web API answers 429 and the pages send
  the visitor to sign in.

## Why a version changed

`/:org/:repo/why/:version` shows who asked for a version and why its changes
were made. The change page and the changes list link to it as "Why".
`GET /api/why/:org/:repo/:version` answers the same data as JSON, and `?from=n`
answers the operations from the nth on: up to 200 at a time, fewer once their
claims hold 1 MiB of text, so a page stays far inside what one Workers RPC value
carries.

The page has three parts:

- **Recorded by ThadHub.** The service head record that made the version the
  newest version of `main`: when, which key asked for it (`requestedBy`) and
  which actors signed its content themselves (`signedBy`). The tenant object
  refuses a record whose signature does not hold, so this part is always
  verified. `requestedBy` is ThadHub's attribution and never the person's
  signature
  ([ADR 0006](../../docs/adr/0006-the-service-records-actors-may-sign.md)). For
  a migrated version it is the linked machine that ran the cutover, and "Signed
  by" says nobody.
- **Signed by the owner.** The owner-signed head record on the keyless server
  that the version reproduces, checked against the owner's key. A version
  ThadHub recorded after the move has none, and the page says so.
- **Why.** Each operation the version added that carries a signed "why"
  (`thaddeus push -m`), with the author's signature on the operation and every
  claim on it: the actor and the kind it declared (`human` or
  `agent:<name>@<version>`), intent, reasoning and task. A prompt bound to a
  claim is never shown. Operations with no why and operations on paths the
  viewer may not read are only counted.

The Worker checks every signature against the record it signs, with
`@thaddeus.run/provenance`, `@thaddeus.run/log` and `@thaddeus.run/authority`.
One that does not check out is shown marked `[unverified]`, with its text and a
caution under it, and never dropped. The page has a loading note while its data
loads, an error with "Try again" when the data cannot be read, and a line for a
version with no why.

## Trust marks

Every signed record a page shows carries a mark from
[`@thaddeus.run/trust`](../../packages/trust/README.md), the same words the CLI
prints: `[verified]`, `[attributed]`, `[stale]`, `[revoked]`, `[unverified]`,
`[unverifiable]` or `[omitted]`.
[`src/components/trust.tsx`](./src/components/trust.tsx) is the only place in
the hub that renders one. A page passes it the state, the kind of record, its
id, the signer and who checked it. The mark is a button that opens a card naming
the signer, who checked it, what the signature covers and what the reader still
has to trust. The text a record carries, such as a why or an owner's record,
gets the state's caution under it unless it is `verified`.

On the why page, ThadHub's own record is `[verified]`, checked by the tenant
object. Who asked for the version is `[attributed]`: ThadHub signed that, and
the person did not, so they never appear under "Signed by". Operations hidden by
a grant are `[omitted]`. A verification that does not name its signer and its
checker shows as `[unverifiable]`, never `[verified]`.
[`test/trust.test.tsx`](./test/trust.test.tsx) snapshots every state, opens each
card from the keyboard in Chromium, checks the tone colours' contrast and fails
if another hub source writes a mark itself.

Keys are named as the hub knows them: a member's web session, a member's linked
machine, the organization's public reader, or a key ThadHub does not know, such
as an agent's. The web key or linked machine of someone outside the organization
counts as a key ThadHub does not know. Members of the organization also see the
member's name and the machine's label. Someone who signed in by email link has
no name: an admin then sees their email, which the members page already shows
admins, and other members see the role and the key. Anyone outside the
organization sees only the role and the key.

Reads are signed and filtered as every other read is. A path a grant leaves out
is counted in `hidden`, and its operation and claims never leave the tenant
object. The service head record names every path a version changed, so the page
gets only its attribution, not the record itself.

**The index.** The migration stores operations by id and claims by content hash,
so nothing in it says which version added an operation. The first read of any
version's why builds an index from the stored consent and evidence, under the
repository's migration lock: one record per version under
`migrate/<tenant>/<repo digest>/why/<consent>/` and a `built` marker last. It
works for repositories migrated before it existed. That first read reads every
operation the views reach and every claim once, less than the migration read in
one call when it checked the evidence. Later reads read one record and the
page's operations. Deleting the keys under that prefix makes the next read build
it again. A rollback leaves it in place with the evidence it came from.

Not built: a why for versions recorded after the move, which needs edits through
ThadHub (THA-89); links from a key to its reputation (THA-40); the shared
verified and unverified marks across ThadHub (THA-90); and a way to download the
signed records from ThadHub. The archive `Migrator.export` writes holds them,
but no route serves it yet. The owner's keyless server still holds every record
it signed.

## Run it locally

You need the repository set up as in [`CONTRIBUTING.md`](../../CONTRIBUTING.md).
Node must be 24.11.1 or newer (pinned in `.prototools`) because Alchemy runs
Vite under Node.

```bash
export AGENT=1
CI= moonx hub:db-up        # Postgres on 127.0.0.1:54329, database hub; keep it running

# In a second shell:
export HUB_SERVICE_SEED=$(openssl rand -hex 32)
export HUB_ROOT_KEY=$(openssl rand -hex 32)
export HUB_AUTH_SECRET=$(openssl rand -hex 32)
export HUB_ALLOWED_EMAILS=you@example.com
CI= moonx hub:dev -- --stage dev_$USER
```

The app answers on <http://localhost:1337>. Without `HUB_RESEND_API_KEY` the
sign-in email is printed to the dev server's log. Keep the same
`HUB_SERVICE_SEED` and `HUB_ROOT_KEY` between runs, or the service gets a new
DID and cannot unwrap what it stored.

Link a machine and move a repository in with the CLI:

```bash
thaddeus hub login http://localhost:1337
thaddeus hub migrate http://localhost:4000 acme/web --to myorg/web
```

## Moving a repository in

`thaddeus hub migrate` reads the whole source from the keyless server and checks
it on the machine. It then asks the hub to prepare the repository, gets a
credential, signs the owner's consent, and runs the hub's migration steps in
order. Each step is a request to `/api/trusted/<org>/<repo>/migrate/<step>`,
signed by the machine's key. The CLI repeats a step until the hub says it is
done and prints a line each time.

| Step       | One request                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------ |
| `prepare`  | Records the source and answers with the service DID the consent must name.                       |
| `open`     | Takes the owner's consent.                                                                       |
| `evidence` | Takes a part of the signed records: at most 4,000 records and 8 MiB, or one record up to 17 MiB. |
| `finish`   | Checks how all the records fit together and stores the summary the later steps read.             |
| `missing`  | Lists at most 5,000 files the hub still lacks.                                                   |
| `upload`   | Takes at most 200 files and 8 MiB of plaintext, or one file of up to 16 MiB.                     |
| `patches`  | Builds and seals the patches of at most 200 changed files, stopping once its diff work is spent. |
| `verify`   | Opens at most 500 stored files or 64 MiB again and checks them. The last one checks the history. |
| `cutover`  | Refuses if the source moved since it was read, then writes each source version as a head record. |

`status` and `rollback` are steps too, behind `thaddeus hub status` and
`thaddeus hub rollback`. The body of any of these steps is at most 32 MiB, and
an `evidence` or `upload` body at most 17 MiB.

If a run stops, run the same command again. The CLI keeps the consent it signed
in `~/.config/thaddeus/hub-consents/` until the cutover, and a rerun goes on
under it: it prints `continuing under the consent signed at ...`, sends only the
evidence the hub does not have yet, uploads only what `missing` lists, and
`patches` and `verify` go on from cursors the hub stores. It signs a new consent
instead when the source has moved, when the saved one has less than an hour
left, or when the hub's pending migration is under another consent.

thaddeus 0.1.12-alpha and older migrate with the steps `begin` and `put`, and so
do nightlies built before the new steps, such as 0.1.13-nightly.20261202.139.
The hub answers both steps with 410 and the code `cli_too_old`: "This hub needs
a newer thaddeus to migrate: the latest nightly, or 0.1.13-alpha or newer.
Update thaddeus and run the command again." It reads their body first, up to 64
MiB and not the 32 MiB cap above, so an old CLI still sending a large `begin`
gets that answer and not a closed connection.

[The scale verification record](../../docs/thadhub-scale-verification.md) has a
15,000-file migration on the KVM host and what it did not show.

## Environment

Alchemy reads these when it starts and binds them to the Worker.

| Variable                   | Meaning                                                                                             |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `HUB_SERVICE_SEED`         | 32 bytes as 64 hex characters. The trusted service's signing key, without KMS.                      |
| `HUB_ROOT_KEY`             | 32 bytes as 64 hex characters. Wraps data keys and web keys, without KMS.                           |
| `HUB_SERVICE_KMS_KEY_ARN`  | An Ed25519 AWS KMS key that signs instead of `HUB_SERVICE_SEED`.                                    |
| `HUB_ROOT_KMS_KEY_ARN`     | A symmetric AWS KMS key that wraps instead of `HUB_ROOT_KEY`.                                       |
| `HUB_AWS_ACCESS_KEY_ID`    | With `HUB_AWS_SECRET_ACCESS_KEY`: the access key that may use those two keys.                       |
| `HUB_AUTH_SECRET`          | Better Auth's secret for signing cookies and tokens. Required.                                      |
| `HUB_ORIGIN`               | The site's origin, such as `http://localhost:1337`. Writes must come from it.                       |
| `HUB_ALLOWED_EMAILS`       | Comma-separated emails that may sign in at all.                                                     |
| `HUB_GITHUB_CLIENT_ID`     | GitHub OAuth app. Without it the GitHub button reports it is unavailable.                           |
| `HUB_GITHUB_CLIENT_SECRET` | GitHub OAuth app secret.                                                                            |
| `HUB_RESEND_API_KEY`       | Sends sign-in email through Resend. Without it the email is only logged.                            |
| `HUB_EMAIL_FROM`           | Sender for that email. Defaults to `ThadHub <hub@thaddeus.run>`.                                    |
| `HUB_RATE_LIMIT`           | `1` turns on Better Auth's sign-in limits, counted across all isolates. On every stage but `test*`. |
| `HUB_LINK_START_LIMIT`     | Link starts per address per minute. Defaults to 10.                                                 |
| `HUB_DB_HOST`              | With `HUB_DB_PORT`, `HUB_DB_NAME`, `HUB_DB_USER`, `HUB_DB_PASSWORD`: Postgres.                      |
| `HUB_DEV_PORT`             | The local port. Defaults to 1337.                                                                   |
| `HUB_STATE`                | `cloudflare` keeps Alchemy state on the account. `hub:deploy` sets it.                              |

The database variables default to what `hub:db-up` starts. Either key may come
from KMS or from hex; a KMS ARN wins when both are set.

## Production

<https://hub.thaddeus.run> is the `prod` stage of `alchemy.run.ts`.

- **Cloudflare.** The Worker, one Durable Object per organization, the R2 bucket
  for sealed file contents, a Hyperdrive connection with its query cache off,
  and the custom domain. Alchemy keeps its state in the `thadhub-alchemy-state`
  Worker on the account, with its two secrets in the account's Secrets Store.
- **Postgres.** The `thadhub` database on the PlanetScale cluster, used as the
  `thadhub` role, whose name carries the branch id (`thadhub.<branch>`). The
  cluster's `postgres` admin inherits the role, so an admin connection can open
  the database too.
- **AWS KMS, eu-central-1.** `alias/thadhub-service`, an Ed25519 key that signs
  credentials and head records, and `alias/thadhub-root`, a symmetric key with
  yearly rotation that wraps every data key and web key. The Worker calls KMS as
  the IAM user `thadhub-runtime`, which may only sign with the first and encrypt
  and decrypt with the second.
- **Resend.** Sign-in email goes from `ThadHub <hub@thaddeus.run>` with a key
  that may only send for `thaddeus.run`.
- **GitHub.** The ThadHub OAuth app, with the callback
  `https://hub.thaddeus.run/api/auth/callback/github`.

### Deploying

`.github/workflows/hub-deploy.yml` deploys on every push to `main` that touches
the hub or the packages it builds from, and by hand from the Actions tab. It
reads every value from the `hub-production` environment, runs
`moon run hub:deploy -- --stage prod --yes`, which applies new migrations
(`hub:db-migrate`) before it updates Cloudflare, and then runs
`scripts/smoke.ts`: health, the sign-in page, and a machine link start, which
loads libsodium in the Worker and writes to Postgres.

To deploy from a machine, export the same values plus `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`, then:

```bash
CI=true moonx hub:deploy -- --stage prod --yes
bun ee/hub/scripts/smoke.ts https://hub.thaddeus.run
```

The Cloudflare token needs the Workers template's permissions plus Hyperdrive,
Secrets Store and DNS edit on the account and the `thaddeus.run` zone. A prod
deploy stops before it touches Cloudflare when a required value is missing. The
deploy applies database migrations before it updates the Worker, and a migration
stays applied if the Worker update then fails. So each migration must keep the
running Worker working. `0002_tenant_id` gives every existing organization its
handle as its tenant ID, so the old Worker's reads still match. Creating an
organization fails until the new Worker is live. `0002_tenant_id` sets a five
second lock timeout. If it cannot get its locks in that time, it fails and rolls
back, the deploy stops before it touches Cloudflare, and running the deploy
again is safe.

Rolling the Worker back to one from before tenant IDs leaves `0002_tenant_id` in
place, because it has no down migration. The old Worker then hides every
organization created or renamed under the new Worker: their members get a 404.
Creating an organization stays broken until the new Worker is back. No data is
lost, and deploying the new Worker again brings those organizations back.

`0003_public_repository` adds a nullable column and a table, so the Worker from
before it keeps working. Rolling the Worker back to one from before exclusions
and public repositories is not safe while either is in use. That Worker ignores
`except` on a grant, so a member reads the paths it leaves out. It also serves
no public repository to visitors, and drops the public reader from an
organization's policy the next time that policy is saved. Before such a
rollback, clear every "except" field on the members pages.

Release the hub before the CLI. A CLI built before tenant IDs keeps working on
an organization whose tenant ID is its handle. On a new or renamed organization
it gets `426 update_cli` until the user installs a CLI built after tenant IDs. A
CLI built after tenant IDs asks the hub's resolve route for the tenant ID first,
so it needs a hub that has that route.

### Operating it

- **Logs.** `wrangler tail <worker> --format json` streams requests and
  `console` output. An error that becomes a bare 500 is logged with its stack
  and cause as `unexpected error in …`.
- **Who may sign in.** Change `HUB_ALLOWED_EMAILS` in the environment and
  redeploy. Removing an address ends that person's sessions on their next
  request.
- **Rate limits.** Link starts are limited per address and approvals per user,
  across isolates, by Cloudflare rate-limit bindings on the prod stage only.
  Sign-in requests follow Better Auth's rules per address: 3 per 10 s on sign-in
  paths and 5 per minute for sign-in links. One `RateLimiter` Durable Object per
  address and path keeps the count in its storage, so every isolate and location
  shares it and an eviction does not reset it. If the object cannot be reached,
  the request fails.

## Tests

```bash
CI= moon run cli:compile   # the end-to-end matrix drives the compiled CLI
moonx hub:test
```

Each test file starts its own Postgres from the `embedded-postgres` binaries and
its own `alchemy dev` on a fresh stage and port, so nothing needs to be running.
The first request after a start takes up to half a minute while Vite loads the
app. Browser tests use Playwright's Chromium; install it once with
`node_modules/.bin/playwright install chromium` in this directory.

### Test hooks

Stages whose name starts with `test` get `HUB_TEST_HOOKS=1`, which switches on
routes under `/__test/`. On any other stage those paths are a plain 404, and
`test/health.test.ts` checks that.

| Hook                                 | Does                                                   |
| ------------------------------------ | ------------------------------------------------------ |
| `/__test/email?to=`                  | The last email sent to an address                      |
| `/__test/oauth/authorize`            | The fake GitHub's sign-in page (`github-fake`)         |
| `/__test/tenant/:id/{put,get,evict}` | Raw storage in a tenant object; eviction               |
| `/__test/ratelimit/evict?k=`         | Evicts the limiter object for one key                  |
| `/__test/ratelimit/reset?k=`         | Forgets the limiter's count for one key                |
| `/__test/trusted/:id/:method`        | One tenant object method                               |
| `/__test/backend/:id`                | One storage backend operation                          |
| `/__test/authorize/:org`             | Signs an action for the browser's session              |
| `/__test/seed-patches/:org`          | Seeds one version's stored patches with generated text |
| `/__test/replay/:id`                 | Uses a stored credential again with a fresh proof      |
| `/__test/next-tenant-id/:id`         | Gives the next organization created this tenant ID     |
| `/__test/webkey/*`                   | Web key checks next to the root key                    |
| `/__test/link-key`                   | Links a machine key without the device flow            |
| `/__test/db/roundtrip`               | Writes and reads Postgres through Hyperdrive           |

`:id` is a tenant ID and `:org` a handle.
