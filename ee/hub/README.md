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
  running the trusted service's `Authority`, `KeyCustody`, `Migrator` and
  `Workspaces` on its SQLite storage. Sealed file contents over 32 KiB go to the
  R2 bucket. Every repository read, every migration step and every workspace
  call is a signed request that this object authorizes.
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
- **UsageMeter** ([`src/trusted/usage-meter.ts`](./src/trusted/usage-meter.ts)):
  the Durable Objects behind the `USAGE` binding that count transfer, one named
  `org|<tenant ID>` per organization and one named `user|<user ID>` per user,
  each on its own SQLite storage. Each keeps a total per day of the bytes a
  limit counts, so checking a limit reads at most 30 rows. The tenant object
  counts storage itself. See [Usage and limits](#usage-and-limits).

## Reading a repository

The dashboard, sidebar and `GET /api/orgs` list repositories by organization. An
admin sees every repository that has cut over and has not been withdrawn. Other
members need a file read grant. The Workspaces link needs that grant even for an
admin or a public repository. Opening a public URL still works without a grant.
Each navigation checks the current session and membership. The directory API
returns the organization handle, display name, admin flag and repository names.
It omits grants and migration sources.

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
- **Search.** In a private repository, `/:org/:repo/search` finds literal text
  or an exact symbol name in the published files your session can read. Local
  stages also allow public search. The tenant object scans text and builds the
  symbol index. It counts only files in your grant and keys each cached index by
  repository, cutover, revision, paths and exclusions. A file page pinned with
  `?at=<version>` keeps that version when opening Search. Each result links to
  its file at the revision searched. The page shows the scan count or the symbol
  index's coverage for that revision. `POST /api/search/:org/:repo` takes `kind`
  (`code` or `symbols`), `text`, and optional `at`, `limit` (1 to 200) and
  `after`. Pass `next` back as `after` even on an empty page until it is null. A
  changed revision or permission can invalidate the cursor (409). Each request
  checks access again.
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

## Reading and creating releases

Open **Releases** at `/:org/:repo/releases` and choose a tag. The address
`/:org/:repo/releases?tag=v1` opens that release directly. Notes and manifests
can name any file, so both pages require a signed read over `**` without
exclusions. A private repository gives other members the shared 404, including
admins without that grant. A public repository uses its public reader.

### Policy-authorized release creation

Members with a full-repository `integrate` grant can create releases from
`/:org/:repo/releases` (`POST /api/releases/:org/:repo`) or with a signed
machine or agent credential (`POST /api/trusted/:org/:repo/releases`). Each
release binds its tag, notes and artifact manifest to the current published view
head, exact revision, applicable policy version and verified auditable evidence
(passing checks and any required approvals, with no standing veto). Untested
revisions are refused.

ThadHub signs the service release record in the tenant object and records the
requesting principal and credential under `requestedBy` as attribution, never as
the requester's signature (ADR 0006, ADR 0007). Browser sessions need no client
key custody. Callers that hold an Ed25519 key can attach optional `actorClaims`
over the canonical release content; ThadHub verifies every claim before storing
the release and lists only verified claims under **Signed by**.

Every creation request carries an `attempt` id scoped to the principal within a
tenant and repository. Repeating the same attempt returns the original release
(`200`) without creating a duplicate, even if the head, policy or storage usage
has moved since. Reusing a reserved attempt with different inputs returns
`409 attempt_reused`, an existing tag returns `409 exists`, and a moved head or
policy returns `409 stale_head` or `409 stale_result`. Damaged service records
stay visible as `[unverified]` with their payload hidden.

### Live source releases

Set `HUB_RELEASE_ORIGINS` on the Hub stage to a comma-separated list of trusted
Thaddeus API origins, such as `https://source.example.org`. Use exact HTTPS
origins without paths or trailing slashes. Local builds also accept HTTP on
loopback, for example `HUB_RELEASE_ORIGINS=http://127.0.0.1:4100`. Use that same
origin when migrating the repository. An empty list disables live source reads
while keeping ThadHub's own service releases enabled. Only allow servers whose
release metadata may be read this way. The keyless API itself serves these
records without Hub credentials.

On each visit the Hub checks the signed migration consent. The live head of
`main` (or the first migrated view) must match or extend the owner's signed head
at migration. The Hub checks `/views` and reads `/views/:view` for longer
history checks. It reads `/releases?verify=1` for the index or `/releases/:tag`
for a single record. It never follows redirects. New source tags appear without
another migration, even when the file snapshot predates the tag.

The mark covers the release signature and content ID, including the notes and
manifest. The repository and stored tag must match. The source enforces
publisher policy and the snapshot at creation. The Hub does not replay that
policy or download artifact bytes. Compare a file's SHA-256 with the manifest
before using it. **Download signed release** saves the same fields as
`thaddeus releases v1 --json`, with a base64 signature.

A damaged tag shows `[unverified]` and hides its contents. Inspect the source
with `thaddeus verify <source-repo> --server <origin>`. An empty list means the
source returned no records. **More tags** checks access again and continues the
list, up to 16 tags at a time. The Hub reduces the batch size when the source
requires smaller pages. Allow at least two source cursor slots when the view
history spans multiple pages. One holds the release list while the other checks
the history. If the cursor expires, reload to start over. For a load failure,
check source availability, owner and view history. Each read allows eight
seconds and 32 requests, including head history and empty scan pages. The 20 MiB
response budget accommodates a full 16 MiB API page plus 4 MiB for those
additional reads. If a page exceeds these limits, try a direct tag link or use
`thaddeus releases`. The source's single-tag URL cannot address the path
segments `.` and `..`.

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

## Remote workspaces

An external agent edits a repository in ThadHub without a checkout, through the
calls of [`@thaddeus.run/workspace`](../../packages/workspace/README.md). The
[design](../../docs/superpowers/specs/2026-12-10-tha-152-remote-workspace-api-design.md)
has the contract, and [`src/server/workspace.ts`](./src/server/workspace.ts) is
where the hub serves it.

| Route                                                 | Does                                              |
| ----------------------------------------------------- | ------------------------------------------------- |
| `POST /api/trusted/:org/issue`                        | Opens a session: a credential for a key           |
| `POST /api/trusted/:org/revoke`                       | Ends one                                          |
| `POST /api/trusted/:org/:repo/workspaces/<call>`      | `session`, `create` or `list`                     |
| `POST /api/trusted/:org/:repo/workspaces/<id>/<call>` | A call on one workspace                           |
| `POST /api/trusted/:org/:repo/delivery/authorize`     | Issues a short-lived scoped delivery credential   |
| `POST /api/delivery/:org/:repo/authorize`             | Same, from a signed-in browser session            |
| `POST /api/trusted/delivery/v1/manifest`              | Signed delivery manifest over authorized paths    |
| `POST /api/trusted/delivery/v1/objects`               | Bounded object slices under audited key custody   |
| `GET /api/workspaces/:org/:repo`                      | Every workspace of the repository, for its admins |

Delivery authorization grants read access to one repository and a set of path
patterns for up to five minutes. A machine sends a signed `IssueRequest` with
`ttlMs`. A signed-in member sends the holder's public `subject` DID, `paths`,
and optionally `except` and `ttlMs`. The hub signs with the member's web key.
Either request can name a `workspace` to check the holder's share before
issuance. The credential covers repository paths. Each workspace read also
requires current membership.

The holder signs each manifest and object request with a fresh proof. The hub
marks HTTP responses `private, no-store`. Only authorized delivery reads use the
internal cache. It encrypts the complete R2 file record, including its path and
content ID, under a separate tenant key wrapped by the root key provider. Cache
errors fall back to R2. Key custody still checks access and audits each file it
opens.

A member's linked machine opens a session for an agent key it runs, cut from the
member's own grants on the repository. The agent then signs every request with
its own key, which need not be linked to anyone. `WorkspaceClient` takes the
address `https://<hub>/api/trusted/<handle>`, the organization's tenant ID and
the repository:

```ts
const { tenant, handle } = await new HubClient(hub, machineKey).resolve('acme');
const url = `${hub}/api/trusted/${handle}`;
const session = await openSession({
  url,
  tenant,
  service,
  principal: machineKey,
  subject: agentKey.did,
  grants: [{ repo: 'web', scopes: ['read', 'edit'], paths: ['**'] }],
});
const client = new WorkspaceClient({
  url,
  tenant,
  repo: 'web',
  key: agentKey,
  token: session.token,
});
```

- **Who reaches a workspace.** The key that created it, and the keys it shared
  it with. Nobody else does, an admin included: a workspace the caller cannot
  reach answers 404 `not_found`.
- **What a workspace can open.** A repository that is in ThadHub and not
  withdrawn. A rollback deletes the repository's workspaces with its sealed
  files.
- **Refusals.** `{ "error": code, "message": …, "details": … }`. The codes and
  statuses are the package's: 409 `stale_write` with the paths and what they
  hold, 428 `expectation_required` in a shared workspace, 403 `expired` or
  `revoked` for a session that ended.
- **Usage.** Workspace calls count in route group `machine`, for the user behind
  the member key that opened the session, against the organization's and that
  user's transfer limits. A request whose proof does not hold counts under
  `none`. `create`, `write`, `patch` and `share` are refused with 403
  `storage_limit` at the organization's storage limit, once the tenant object
  has authorized them, so a caller without a credential learns nothing of the
  limit. Reads go on at the limit, and so does a request sent again with its
  retry id: it is answered from what it committed and stores nothing new.
- **Bounds.** A request body is at most about 11.7 MiB, a write carries and a
  read answers at most 8 MiB of file bytes, and a file over 8 MiB is read in
  slices and cannot be replaced.

### Run checkpoint checks in development

Use the same pinned Bun on an unprivileged Linux x64 host for the local Hub and
the runner. The runner needs Bubblewrap, libseccomp and a systemd user session
with delegated CPU, memory and process limits. With the local Hub environment
set up, run these in the same shell from the repository root.

```sh
export HUB_CHECK_PORT=43129
export HUB_CHECK_KEY=$(openssl rand -hex 32)
bun ee/hub/runner/dev.ts &
CI= moon run hub:dev
```

Keep the same key with Hub and its loopback runner across restarts. Neither
agents nor their commands need it. Before upgrading a local store that predates
the queue limit, finish or cancel its outstanding runs. The new index counts
runs admitted after the upgrade. The profile pins the launcher, bootstrap, Bun
executable and mounted libraries. A different profile cannot run a queued check.
Deployed stages do not bind the runner.

Set capacity on the Linux runner independently of the number of workspaces.
`HUB_CHECK_WORKERS` defaults to two slots. Each reserves one CPU and 384 MiB.
`HUB_CHECK_PER_TENANT` defaults to one slot and `HUB_CHECK_MEMORY_MIB` to 384
MiB per tenant. Both limits apply across repositories. To allow two concurrent
jobs from one tenant, set them to 2 and 768 respectively.

Each tenant can have eight outstanding runs, including active and lost runs. A
new queue or retry at the bound returns HTTP 429 with `queue_full` and
`Retry-After`. Finish or cancel a run to make room. Repeating an accepted queue
request returns the same run. Dispatch rotates between eligible tenants and
serves each one's waiting jobs in order. Up to 32 dispatches can wait for slots
without sending source to the runner. If the waiting list is full, dispatch
returns the original state. Try dispatch again later.

The workspace owner calls `checkpointCheck` with its `WorkspaceClient` options.
Its session needs whole-repository `read`, `edit` and `execute`. Each call signs
the exact request for all three scopes.

```ts
import { checkpointCheck } from './runner/check';

const check = { kind: 'build', checkpoint } as const;
await checkpointCheck(options, workspace, {
  ...check,
  action: 'queue',
  paths: ['src/main.ts'],
  args: ['src/main.ts', '--outfile=result.js'],
  artifacts: ['result.js'],
});
const result = await checkpointCheck(options, workspace, {
  ...check,
  action: 'dispatch',
});
```

Queue one build and one test per checkpoint. The command is `bun build` or
`bun test` followed by `args`. Select up to 200 checkpoint files totaling 8 MiB.
Use a new checkpoint to change the selection, command or artifact names. The
runner accepts up to 16 workspace-root artifacts totaling 4 MiB. It provides no
secrets or network access.

Dispatch waits for the result. A second call with `action: 'status'` reads it
during execution. To cancel or retry, send `action: 'cancel'` or
`action: 'retry'` and the current `attempt`. Retry queues the same job. Dispatch
again to run it. After a disconnect, check status first. A lost lease allows
another dispatch, with a new attempt and execution ID.

`queueMs` measures time from admission to the first running update, including
the wait for dispatch and preparation. On automatic reclamation it starts at
loss or lease expiry. `losses` counts lost attempts across redeliveries.
`serveChecks(...).stats()` and `RunnerPool.stats()` report current and peak slot
and wait counts, refusals and reserved slot time in `workerMs` since startup.
This includes staging and teardown. The standalone runner prints these aggregate
counters as JSON every ten seconds.

For local persistent development sessions, use a pool with at least two slots to
share it with builds and tests. The pool keeps one slot for finite jobs. A
single-slot pool running a session refuses dispatch until that session ends.

Open **Workspaces**, select the workspace and choose **Build** or **Test**
beside the checkpoint. Full repository and workspace access is required. Select
an artifact name to download it. Log and artifact links for completed attempts
remain valid after retry until the original output expires. The log includes the
attempt’s exit code and evidence. **Signed evidence** downloads a portable
[service observation](../../packages/authority/README.md#verify-a-portable-checkpoint-check).
Pin the checkpoint, command, environment returned at queue time, service, runner
and current attempt independently when verifying. The exit code stays in Hub.
The v1 signature covers the outcome and artifact digests.

### Check landed revisions

Set `HUB_POST_LAND` to a JSON array at stage configuration time. Use the
immutable tenant ID and public DIDs. Each repository names one view. For
example, generate the setting from the worker and reviewer identities.

```ts
const setting = JSON.stringify([
  {
    tenant,
    concurrency: 2,
    revertsPerHour: 3,
    repositories: [
      {
        repo: 'web',
        view: 'main',
        worker: worker.did,
        reviewer: reviewer.did,
        beforeLand: ['secure/**'],
        autoRevert: true,
        bisectSteps: 12,
        leaseMs: 120000,
        checks: [
          {
            name: 'values',
            args: ['test', 'values.test.ts'],
            files: ['values.test.ts', 'value'],
            query: 'paths',
          },
        ],
      },
    ],
  },
]);
```

Grant the worker whole-repository `read`, `edit`, `execute` and `integrate`. Run
one supervisor per check on the Linux runner described above. Supply a function
that returns current signed workspace client options and a callback that
delivers alerts to the named reviewer. Restart the supervisor if it exits.

```ts
import { claimCI, executeCI, watchCI } from './runner/post-land';

const agent = async () => ({ ...(await workerSession()), check: 'values' });
await watchCI(agent, notifyReviewer, signal);
```

The supervisor checks the latest head, then picks up any intervening landings as
one batch. The sandbox runs Bun with `args` and only the listed files. Optional
`query` adds `ci-input.json`. Use `paths` for changed paths or `diff` for rows
with `path`, `before` and `after` content IDs. A missing side is null. The
comparison starts at the last green head, or the previous revision for the first
batch. A query alone needs no checkout. The same 200-file and 8 MiB limits
apply, including the generated file.

Existing landing rules still apply. For `beforeLand` paths, share the checkpoint
with the worker for whole-workspace reads. Run each check against the proposed
checkpoint before landing. Preflight compares against the workspace base.

```ts
const options = { ...(await agent()), preflight: { workspace, seq } };
const job = await claimCI(options);
if (job.kind === 'run') await executeCI(options, job);
```

Only a pass on the landed head qualifies for release. Attestations expire after
seven days. The supervisor rechecks expired results and resumes lost attempts
after the lease expires. A confirmed failure starts a bisect from the last
passing batch. Hub proposes an inverse and lands it if policy allows. The
`reverted` result includes milliseconds since the breaking landing. Sensitive
paths keep their review requirements.

The reviewer gets the affected version, reason and any repair workspace. At the
concurrency limit the supervisor retries as slots open. For a conflict,
inconsistent results, a missing baseline or an exhausted repair budget, review
the proposal or land a correction. The next head starts a new check.

### Inspect a workspace

Open **Workspaces** in a repository. An admin can see the directory. Other
members see workspaces shared with their web key. To inspect a workspace, copy
**Your web key** and have its owner share read access with that key. This
applies to admins and public repositories too. Only paths allowed by both the
repository and workspace grants appear.

The page refreshes every five seconds while visible. A write or patch entering
or leaving storage wakes an open inspector sooner. A pending save is one the
service is storing. A save can finish between refreshes. Unsent drafts stay on
the agent's machine. The save number is the last durable journal sequence.
Checkpoints show their save, proposal and landing.

Choose **Since base** or **Last save**, then a file. The inspector shows the two
content IDs and a patch for UTF-8 text up to 512 KiB combined. For Rust it
computes a heuristic function outline from those same versions. Names can
collide and renames change the projected ID.

On local stages, **Show symbol graph** adds the workspace's symbol graph for
TypeScript and JavaScript (THA-36) to the inspector: which save it describes
against the newest save, the analyzer version, which files did not analyze and
why, generated and excluded files, ambiguous code, what the last refresh
analyzed, recent identity changes, and the selected file's symbols with their
stable ids. It is off until asked for, as `graph=1` on the page and its API
request, because the first graph a tenant object builds loads the compiler,
which holds the object for a few seconds; the panel says Building until a
refresh shows it. The tenant object builds the graph from the journal, so its
ids survive a restart and are the same for every reader. Only a web key that may
read every file of the workspace sees it; a narrower share sees how many files
it leaves out. A graph analyzes at most 200 supported files and 1 MiB, against
TypeScript's ES5 library so it fits in one tenant object's memory. Past that it
analyzes nothing, keeps no file text and holds every id until the workspace is
back within the bound. A deployed hub loads the analyzer only for private
repository search and proposals under semantic review. The workspace inspector
shows no graph there. No structured-edit intent is recorded yet (THA-145).

The original admin endpoint, `GET /api/workspaces/:org/:repo`, answers an
organization's admins every workspace of a repository as JSON: its id and name,
the version it was opened on, its owner key and the member key behind it, when
it was made and last written, its sequence, how many paths it changed and how
many keys it is shared with, 100 a page with `?after=<id>`. It names no path and
holds no content. A member who is not an admin gets the shared 404. So does an
admin with no read grant on a private repository, as on the repository's own
pages: the tenant object answers nothing without an authorization from the
authority, and grants are set on the members page. A public repository is read
through its public reader, so any admin of the organization gets the list. The
page's `?directory=1` and `?workspace=<id>` requests always use the signed-in
member's own read grant.

### Review a proposal

Open **Review queue** in a shared workspace. Each entry shows the proposed
checkpoint, its exact revision and base, the changed paths and the integration
attempt. The queue checks your access to every changed path. It can return an
empty page with a **Next proposals** link.

The queue shows what would block you from landing the proposal. Your own
approval only counts for another integrator. A semantic review rule can clear a
mechanical change or require a named human reviewer. Checks and standing vetoes
still apply. A landed entry links to **Why this version changed** and identifies
the signed head, evidence and policy that accepted it.

An admin grants `review` and `veto` separately in **Members**. **Approve**
records evidence for that proposal under the displayed policy. **Veto** blocks
landings on the same view that touch any of the proposal's paths. You can
withdraw your own veto, including after the base moves. ThadHub signs each
request with your session's web key.

## Usage and limits

ThadHub counts what each organization stores and what each organization and each
user transfers, and refuses work past a limit.
[ADR 0009](../../docs/adr/0009-usage-is-counted-where-the-bytes-move.md) says
why the counts live in Durable Objects and not in Postgres.
[The verification record](../../docs/tha-165-verification.md) has what a run
showed.

Storage is every record a tenant object holds, in SQLite or in R2, by the bytes
of the stored value. A workspace's records and the files it changed are filed
under its repository, so they count toward that repository. Keys, SQLite page
overhead and replay nonces are not counted. `DurableBackend` changes a record
and the totals in one synchronous transaction, so a restart or an eviction
neither loses a change nor counts it twice. A repository's count is the sum of
its `trusted/` and `migrate/` records, and everything else is the organization's
own. A rollback keeps a repository's evidence, so its count stays, marked
withdrawn.

Transfer is the bytes of request bodies the hub read and response bodies it
sent, on requests under an organization. One `UsageMeter` object per
organization and one per user count them per UTC day, payer, linked key and
route group (`read`, `raw`, `migrate`, `machine`, `manage`), with the number of
requests. Workspace calls are in `machine`. The window is the current UTC day
and the 29 before it, so a day's bytes leave at 00:00 UTC thirty days later.
Static assets, sign-in, linking and `/settings/…` belong to no organization and
are not counted. A request that fails authentication is counted as a request
under `none`, against no limit.

A credential token is not a secret: it does nothing without its holder's key. So
a signed migration step is charged to the user behind its credential's key only
once the Worker has checked that the caller holds that key. The token must be
this service's, for this organization and not expired, and the proof must be its
subject's signature over exactly this request, made no more than 5 minutes ago.
A proof or token dated ahead of the hub's clock passes this check and is left to
the tenant object, which reads the clock later; refusing it here would let a
step run charged to nobody. The key's user must still be a member of the
organization: a removed member's key is charged to nobody and checked against no
limit, so it learns nothing of the organization's limits. Until then, and for a
body or query the Worker refuses itself, the request is under `none` and no
limit is checked, so a token alone spends nobody's transfer and gets the same
answer whatever its holder's limits. A request the tenant object then refuses
for its credential or proof, or that gets no answer from it, moves to `none`
too. Resolve, prepare and the usage check verify the signature over their body
before anyone is charged. The issue route charges the user behind the key only
once the tenant object has issued the credential.

A limited request reads its organization's and its user's limits in one Postgres
query. The storing migration steps reuse that query's storage limit.

### The limits

| Limit                     | Default           | Counts                                                                           |
| ------------------------- | ----------------- | -------------------------------------------------------------------------------- |
| Storage per organization  | 5 GiB             | Everything the organization's tenant object stores                               |
| Transfer per organization | 50 GiB in 30 days | Its members' requests and its worker keys' requests, not public reads            |
| Transfer per user         | 25 GiB in 30 days | Everything one user transfers, in every organization and in others' public reads |

The defaults are in [`src/server/limits.ts`](./src/server/limits.ts). They are
guesses with no usage data behind them, and there is no unlimited value. The
Worker reads an organization's or a user's limits from Postgres in the request
that needs them, uncached, so `moonx hub:limits` changes one for the next
request, without a deploy.

Apart from the limits, a tenant object refuses writes once its SQLite storage
(`sql.databaseSize`) reaches 8,000,000,000 bytes, whatever the organization's
storage limit. Cloudflare caps a SQLite Durable Object at 10 GB, and at the cap
every write fails, including the nonce and audit record each read writes. The 2
GB left keep reads working. No setting raises this ceiling.
[THA-171](https://linear.app/thaddeus-run/issue/THA-171) tracks storing more
than one object holds.

### What each limit refuses

| Refusal                                    | Status | Code                  | `Retry-After`                              |
| ------------------------------------------ | ------ | --------------------- | ------------------------------------------ |
| Organization at or over its storage limit  | 403    | `storage_limit`       | none                                       |
| Tenant object at the fixed ceiling         | 403    | `storage_full`        | none                                       |
| Organization at or over its transfer limit | 429    | `transfer_limit`      | seconds until enough days leave the window |
| User at or over their transfer limit       | 429    | `user_transfer_limit` | seconds until enough days leave the window |
| Rows written before the count being sized  | 503    | `usage_sizing`        | 5                                          |

The storage limit and the ceiling refuse the migration steps that store data:
`prepare`, `open`, `evidence`, `upload` and `patches`. The tenant object checks
when a step starts, after it has authorized the request, so a caller without a
credential learns nothing. They never refuse a read, `status`, `missing`,
`finish`, `verify`, `cutover` or `rollback`. Writes that a read causes, such as
audit records, the why index and line counts, are counted and never refused.

The two storage refusals read, after `refused:` in the CLI:

```
this organization has reached its storage limit of 5 GiB; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence
this organization holds as much as ThadHub can store for one organization. A rollback frees only a repository's sealed files and patches, not its evidence
```

A rollback deletes a repository's sealed files, revisions and patches, its
`trusted/` records, and keeps its evidence under `migrate/`, which holds most of
its bytes. So a rollback frees less than the repository's row on the usage page
shows, and rolling back a migration refused at its first storing step frees
nothing.

The transfer limits refuse repository reads on the pages and the web API, and
every migration step except `rollback` and `status`. They never refuse
`rollback`, `status`, resolve, issue, the usage check, sign-in, linking, a
settings page or `/api/orgs/…`. A member is checked against the organization's
limit and their own, a worker key against the organization's, and a signed-in
user reading another organization's public repository against their own only. On
a repository page, a signed-in reader over a limit is sent to `/limit`, which
names the limit and when it eases, not to the shared 404. A request a transfer
limit refuses is counted under `none`, so asking again while over a limit does
not push the limit further out. If a meter cannot be reached, a limited request
fails, as the sign-in limiter does; an exempt one goes ahead and the failed
count is logged.

No limit blocks `thaddeus hub rollback`. The hub has no export route yet.
Whoever adds one must leave it out of every limit, as rollback is, so an
organization at a limit can still take its data out.

Both kinds of limit can be passed by a little:

- Storage, by one step's writes. A step that starts under the limit finishes,
  and an `evidence` or `upload` body is at most 17 MiB.
- Transfer, by the requests in flight when the limit is reached. The check runs
  when a request starts, and its bytes are added when its response ends.

### Public reads

Reads of a public repository by anyone outside the organization are signed by
its public reader key and counted on a "Public reads" line, against no limit of
the organization. A signed-in user's public reads count against their own
transfer limit. A visitor without a session has no byte limit. The 120 requests
a minute per address and 600 a minute per organization under "Visitors" above
are their only bound.

### How far a count may lag

| Count                   | Lag                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Storage, rows in SQLite | None. The count changes in the transaction that changes the row.                                                         |
| Storage, objects in R2  | An object no row points at, left by a write or delete that failed partway, is not counted. `hub:usage-check` reports it. |
| Transfer                | A request's bytes are added when its response ends. If the Worker dies first, they are lost. Nothing is added twice.     |
| Organization and user   | The two meters can differ by one request's bytes when one of the two adds fails.                                         |
| Daily copy in Postgres  | At most a day and an hour behind.                                                                                        |

### Older organizations

An organization whose records were written before the count existed sizes them
itself. When its tenant object opens and finds rows with no size, its alarm
reads them in slices of at most 5,000 rows, or 200 rows whose value is in R2,
one second apart, until every row is counted. Until then the storage steps
answer 503 `usage_sizing` and reads go on. Transfer has no past to recover, so
both pages say "Counted since" with the date of the first request a meter
counted.

### The pages

`/:org/settings/usage` is for the organization's admins; anyone else gets the
404 the other settings pages give. It shows a storage meter, storage per
repository with its records (a withdrawn one marked, and the organization's own
records on a row of their own), a transfer meter, transfer per member and each
of their keys with a "Public reads" and an "Other keys" row, and requests per
route group. Someone who left the organization is listed as "removed member".
While storage is being sized, a note says the numbers are low and migrations
wait.

`/settings/usage` is for every signed-in user. It shows their transfer meter
against their own limit, with their transfer by organization and by key, a
browser as "browser". An organization is named by its handle only while the user
is a member of it. Any other, such as one whose public repository they read or
one they left, is "another organization", and those share one row, so nobody
outside an organization learns its handle after a rename. The keys, sessions and
`/limit` pages link to it.

Neither page's loader data holds a tenant ID, a user ID or a key DID: rows are
keyed by their place in the table. A key that belongs to no user is shown on the
organization's page cut to its start and end, as the keys page shows a key.

Each meter shows how much of the limit is left and a bar. A transfer meter also
says what comes back at the next 00:00 UTC, such as "1.2 GiB back in 9h", when
anything does.

### The daily copy

Each tenant object's alarm writes today's storage per repository digest and for
the organization to `usage_storage_day`, and each organization meter's alarm
writes yesterday's transfer per payer to `usage_transfer_day`. Each alarm runs
once a day, in the hour after 00:00 UTC at a minute set by a hash of the
object's name, because Hyperdrive has five connections. It overwrites its own
day's rows and deletes the organization's rows older than 400 days. A failed
copy is logged and that day's rows are missing. Nothing in the hub reads these
tables yet.

A recount, like the first sizing of an older organization, replaces the object's
alarm. The run that finishes the scan copies that day's storage rows before it
arms the next day's run.

One behaviour to know about:

- The usage-check request is signed as resolve and prepare are, with the time it
  was made and no nonce, so the hub accepts it for 5 minutes either side of that
  time. Someone who captured a `--recount` request can send it again in that
  window and start the sizing again, which makes the organization's storage
  steps wait until it ends.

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

`0004_usage` adds four tables, `organization_limit`, `user_limit`,
`usage_storage_day` and `usage_transfer_day`, and changes none, so the Worker
from before it keeps working. It sets the same five second lock timeout as
`0002_tenant_id`. The same deploy adds the `UsageMeter` class, its `USAGE`
binding and a size column on each tenant object's `kv` table, which the new
Worker adds when an object opens. Rolling the Worker back to one from before the
counts leaves the tables, the meters and the size column unused and loses no
data. That Worker writes rows with no size, so when the new Worker is back, each
object it touched sizes its rows again from the start, and its storage steps
answer `usage_sizing` until that ends. A row the old Worker deleted leaves
nothing to find, so the count stays too high by that row's bytes until
`moonx hub:usage-check -- <origin> <handle> --recount`.

`0005_repository_served` indexes only the tenant ID and repository name for the
directory. Postgres updates the index on cutover and withdrawal. To rebuild it
from the `repository` table while reads and writes continue, run
`REINDEX INDEX CONCURRENTLY repository_served_idx` outside a transaction. The
index holds no permissions. Changing a grant requires no rebuild.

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
- **Usage limits.** `moonx hub:limits` reads and changes the limits in the
  database named by the `HUB_DB_*` variables and prints each value before and
  after. The next request uses the new value. A value is a positive whole number
  of bytes, a number with `MiB` or `GiB`, or `default`, which clears it.

  ```bash
  moonx hub:limits -- acme
  moonx hub:limits -- acme --storage 20GiB --transfer 100GiB
  moonx hub:limits -- --user ada@example.com --transfer 50GiB
  moonx hub:limits -- acme --storage default
  ```

- **Storage check.** `moonx hub:usage-check -- https://hub.thaddeus.run acme`
  compares the organization's storage count with what its rows and its R2
  objects hold, over the signed route `POST /api/trusted/:org/usage-check`, and
  deletes nothing. It signs with this machine's `thaddeus` key, or with the key
  in the home `--home <dir>` names. That key must be linked to an admin of the
  organization. There is no operator role, so an operator checks an organization
  they administer or asks its admin to run it. It exits 0 when everything
  agrees, 1 when anything differs, storage is still being sized or the hub
  refuses. Run it while the organization is quiet. The first check of an
  organization builds an index from R2 object names to records, which takes a
  moment for a large one. `--recount` makes the tenant object clear its totals
  and size its rows again from their stored sizes, which repairs a count that
  drifted, such as after a rolled-back Worker's deletes. A later check shows the
  result.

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

| Hook                                 | Does                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------- |
| `/__test/email?to=`                  | The last email sent to an address                                                           |
| `/__test/oauth/authorize`            | The fake GitHub's sign-in page (`github-fake`)                                              |
| `/__test/tenant/:id/{put,get,evict}` | Raw storage in a tenant object; eviction                                                    |
| `/__test/ratelimit/evict?k=`         | Evicts the limiter object for one key                                                       |
| `/__test/ratelimit/reset?k=`         | Forgets the limiter's count for one key                                                     |
| `/__test/trusted/:id/:method`        | One tenant object method                                                                    |
| `/__test/backend/:id`                | One storage backend operation                                                               |
| `/__test/authorize/:org`             | Signs an action for the browser's session                                                   |
| `/__test/seed-patches/:org`          | Seeds one version's stored patches with generated text                                      |
| `/__test/replay/:id`                 | Uses a stored credential again with a fresh proof                                           |
| `/__test/next-tenant-id/:id`         | Gives the next organization created this tenant ID                                          |
| `/__test/webkey/*`                   | Web key checks next to the root key                                                         |
| `/__test/link-key`                   | Links a machine key without the device flow                                                 |
| `/__test/db/roundtrip`               | Writes and reads Postgres through Hyperdrive                                                |
| `/__test/meter/:name/:method`        | One usage meter method; `:name` is `org\|<tenant ID>` or `user\|<user ID>`, percent-encoded |
| `/__test/tenant/:id/unsize`          | Clears every record's size and the totals, as before the count; `?manual=1` holds the alarm |
| `/__test/tenant/:id/size?rows=`      | Runs one slice of the sizing scan                                                           |
| `/__test/tenant/:id/recount`         | Starts a recount; `?manual=1` holds the alarm                                               |
| `/__test/tenant/:id/unsize-one`      | Writes one row as a Worker from before the count would                                      |
| `/__test/tenant/:id/drop-one`        | Deletes one row as a Worker from before the count would                                     |
| `/__test/tenant/:id/orphan?size=`    | Puts an R2 object no row points at                                                          |
| `/__test/tenant/:id/ceiling?bytes=`  | Lowers the fixed storage ceiling; without `bytes`, puts it back                             |
| `/__test/tenant/:id/alarm`           | Runs the tenant object's alarm now                                                          |

`:id` is a tenant ID and `:org` a handle.
