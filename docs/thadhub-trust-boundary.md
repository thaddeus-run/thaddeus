# ThadHub's trust boundary

ThadHub reads repository code to answer requests it authorized, as
[ADR 0003](adr/0003-trusted-code-processing-service.md) decided. This page says
who else can read it, what each store holds, and what one leaked piece gives
away. [THA-91](https://linear.app/thaddeus-run/issue/THA-91) checked it against
a running ThadHub; [the verification record](tha-91-verification.md) has what
each check printed.

## The people who run ThadHub are trusted

Whoever operates ThadHub can read every repository in it. ThadHub does not
defend against them, and nothing in this page claims otherwise. That covers
anyone who can do one of these:

- deploy or change the `ThadHub` Worker on the Cloudflare account, or read its
  secrets;
- merge to `main` or run the deploy workflow, since `main` deploys to production
  with the `hub-production` environment's secrets;
- use the `thadhub-runtime` AWS user, which may call the KMS root key and the
  service signing key;
- read the tenant objects' storage and also call the KMS root key.

Any of them can get at every file. Code running in the Worker can unwrap any
repository's data key, and so can someone holding storage and the root key. Code
in the Worker can also act as any signed-in user, because ThadHub holds each
user's web key
([ADR 0007](adr/0007-thadhub-holds-the-key-behind-a-web-session.md)). The
service signing key alone mints credentials the service accepts. A team that
cannot extend this trust needs customer hosting, a separate trust boundary that
THA-91 does not cover.

## Who else can read code

Only a request the trusted service authorized gets plaintext. The tenant object
of the organization checks a credential, a single-use proof from the holder's
key, the scope, the paths and the current policy, then decrypts through key
custody and writes an audit record. That holds for:

- a signed-in member, inside their grant, through the pages and the API;
- a linked machine, inside its user's grant, through the signed routes;
- a worker or agent credential, inside its grant and its organization;
- anyone at all, for a repository an admin made public (see below).

A grant names path patterns and may leave some out. A member reads a file only
when a read grant names it and no read grant on that repository excludes it. The
tree, a file, an earlier version, a raw download and a change page are all
filtered the same way, and a change page only counts the files it hides.

The why page of a version (`/api/why`) is filtered by the same grant. It shows
the signed "why" claims on the operations a version added, and an operation on a
path the reader may not read is only counted: neither its path nor its claim
leaves the tenant object. ThadHub's own record of a version lists every path the
version changed, so the page sends who asked for the version and who signed it,
never that list.

## Public repositories

Every repository is private until an admin of its organization makes it public
on its settings page. A public repository is readable in full by anyone with its
address, without signing in: every file, every earlier version and every change,
including paths a member's grant excludes.

The trusted service still authorizes each of those reads. Each organization has
a public reader key, which ThadHub holds wrapped by the root key, like a web
key. While a repository is public, the tenant policy names that key as a worker
with read over that repository and nothing else. ThadHub signs a visitor's read
with it, and the tenant object checks the credential, the proof and the current
policy, decrypts through key custody and writes an audit record that names the
public reader. Making the repository private removes the grant from the policy,
so the next read is refused, whatever credential an isolate still holds. A
rollback makes a repository private as well.

A visitor without a session gets 401 from the web API and is sent to sign in by
the pages for every repository that is not public, so a private one and a
missing one look the same. Inside a public repository, a path or a version it
does not have is the shared 404 for the visitor as for anyone. A signed-in user
outside the organization gets the shared 404 for a private or missing
repository. Nobody outside an organization learns where it went after a rename,
whether it has public repositories or not.

Visitors without a session are counted: 120 requests a minute per address, and
600 a minute for all visitors of one organization together. Each such read
spends a nonce and writes an audit record in the organization's tenant object,
and the second limit keeps that well inside what the object holds.

On the pages and the web API, everyone else gets the same 404,
`{"error":"not_found"}`, for a path outside their grant, a repository in another
organization, and one that does not exist. The signed machine routes answer with
the refusal's code instead, such as 403 `wrong_tenant` for a credential from
another organization. Resolve and prepare check the caller's key and its
membership first and give everyone else that 404. The issue route passes the
request to the tenant object before any proof. Its answers tell a caller without
a key whether a handle exists and whether a tenant name they guessed is right,
which for a renamed older organization confirms a guessed old handle.
[ADR 0008](adr/0008-an-organization-has-a-permanent-tenant-id.md) says why this
stays open.

An organization's tenant ID names its tenant object, its authority tenant, its
data keys, its head records and its R2 objects. It never changes, and no page or
CLI output shows it. An older organization's tenant ID is a handle it once had,
so after a rename it would tell a stranger the old handle. A refusal from a
tenant object can name a tenant. The hub shows a handle there only for the
reader's own organizations on the pages and the web API, and for the
organization in the address on the signed machine routes. Any other tenant,
including one the caller sent, becomes "another organization".

The usage pages follow the same rule. `/settings/usage` lists a user's transfer
under an organization's handle only while they are a member of it. An
organization whose public repository they read, or one they left, is "another
organization". The data either usage page sends to the browser holds no tenant
ID, user ID or key DID. A key that belongs to no user is named on the
organization's page cut to its start and end, as the keys page names a key.

The handle in an address only finds the organization in Postgres, so an admin
can rename it with `POST /api/orgs/:org/rename` and nothing the tenant object
holds changes. An old handle stays with its organization for good. It sends a
signed-in member's reads to the same address under the new handle. On the pages
and the web API, everyone else gets the 404 of a handle that never existed. A
linked machine learns the tenant ID from the signed
`POST /api/trusted/:org/resolve`, which answers a key whose user is a member and
gives any other linked key the same 404.
[ADR 0008](adr/0008-an-organization-has-a-permanent-tenant-id.md) has the
reasons.

## What each store holds

| Store                          | Holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Holds no                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Postgres (PlanetScale)         | Users and emails, Better Auth sessions with their tokens, session credential tokens, web keys and public reader keys wrapped by the root key, linked key DIDs, hashed link codes, organizations with their tenant IDs, handles and past handles, members and grants, repository names, sources and which are public, usage limits per organization and per user, and daily usage totals: stored bytes and records per repository digest and for the organization, and transfer per payer: a member's user ID, public reads, other keys or failed requests | File text, unwrapped keys                  |
| Tenant object storage (SQLite) | Policy versions, revocations, nonces, audit records, head records, the owner-signed migration evidence and a marker for each record a consent received, the summary the migration steps read, the why index, the repository's wrapped data key, sealed file contents and sealed patches up to 32 KiB, each file's facts, and every path, size and content hash in the clear. Beside each record, the byte length of its value, and the stored bytes and records per repository digest and for the organization                                            | File text, unwrapped keys                  |
| R2                             | Every stored record over 32 KiB, named `<tenant ID>/<random UUID>`, with no metadata. A file record holds its file's path, size and content hash in the clear beside the sealed text. A patch record holds the byte sizes of both sides and of its text beside the sealed patch.                                                                                                                                                                                                                                                                          | File text                                  |
| `UsageMeter` objects (SQLite)  | Bytes received, bytes sent and requests per UTC day, payer, key and route group. The payer is a user ID, `public`, `other` or `none` in an organization's meter, and a tenant ID in a user's. The key is a linked key's DID, or `web` for a browser. Also the bytes a limit counts per UTC day, and the day the meter first counted.                                                                                                                                                                                                                      | File text, paths, file or repository names |
| AWS KMS                        | The service signing key and the root key. Neither leaves KMS.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Anything else                              |
| Worker memory                  | A user's unwrapped web key and an organization's unwrapped public reader key for up to 5 minutes, the public reader's credential for a repository for up to 15 minutes, a repository's data key while its tenant object runs                                                                                                                                                                                                                                                                                                                              | Nothing durable                            |

A usage meter counts bytes, not what they held. `test/conformance.test.ts` reads
every row a member's meter and their organization's meter store after the member
read two files, a tree and a page, and finds no path, file name or file text in
them.

Paths, sizes and content hashes are not secret from someone who reads tenant
object storage or R2. Content hashes let that reader confirm a guess about a
file's contents. File text itself is sealed with XChaCha20-Poly1305 under the
repository's data key, bound to its organization's tenant ID, repository and
path.

A migration stores more in the clear beside each file:

- A facts record holds the file's path, content hash, size, line count and
  whether it is binary.
- The summary lists the paths and content hashes of every migrated version, as
  revisions do.
- Each patch is sealed per path, like a file. The sealed part holds the patch
  text and the view, version, revision and kind it belongs to, so a record moved
  to another key does not open, and one left from an earlier migration's history
  is not served. The record holds the sizes of both sides and of the patch text
  in the clear, and its key names the version.
- Beside each patch, a size record holds how many bytes of patch text it serves
  and the revisions it was built for, in the clear, so the change page is cut
  into parts without opening any patch.
- The evidence holds every signed "why" claim as the keyless server served it,
  with its intent, reasoning and task in the clear. A prompt bound to a claim
  stays encrypted to the keys it was granted to; ThadHub never opens it.
- The why index lists, for each version, the operations it added with their
  paths and the keys of the claims on them, in the clear. The first read of any
  version's why builds it from the evidence.

## What one leaked piece gives away

| Leaked                                             | Gives                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Postgres dump                                    | Who uses ThadHub, organizations and every handle they have had, grants, repository names, and how much each organization stored and each member transferred per day. No code. A session token forms no cookie without `HUB_AUTH_SECRET`, and a credential token is useless without the web key, which only KMS unwraps.      |
| A copy of tenant object storage or R2              | Paths, sizes, line counts, which files are binary, content hashes, the size of each change, history and the text of every signed why. No file text without the data key, which only KMS unwraps.                                                                                                                             |
| A Postgres dump and `HUB_AUTH_SECRET`              | A working cookie for every live web session, so that user's access until the session ends or is revoked.                                                                                                                                                                                                                     |
| Storage and the KMS runtime access key             | Everything. This is the operator's position.                                                                                                                                                                                                                                                                                 |
| A session cookie                                   | That user's access for at most 8 hours, less after an hour without use, or until they sign that browser out.                                                                                                                                                                                                                 |
| A credential token (web, machine, worker or agent) | Nothing. Every use needs a fresh proof signed by the holder's key, and each proof works once. A signed request is charged to a user, and checked against their transfer limits, only once the holder's signature over that request checks out, so a token alone spends nobody's transfer and learns nothing of their limits. |
| A linked machine key                               | Its user's grants until the user removes the key, which revokes it by DID.                                                                                                                                                                                                                                                   |
| A worker key                                       | Its own grant in its own organization, through credentials that last at most 1 hour, until an admin revokes its DID and drops it from the policy. It cannot widen its grant, change the policy, revoke others or read another organization. Agent sessions it issued end with it.                                            |

## Logs, traces and caches

- Cloudflare Workers Logs keep invocation logs, which include request URLs. No
  long-lived secret travels in a URL. The magic-link token and the GitHub OAuth
  code do, and the request that logs each one also uses it up.
- Credentials travel in the session cookie and the `x-thaddeus-token` header. A
  credential token does nothing without its holder's key.
- The Worker logs an unexpected database error by its SQL, never the values
  bound to it. Refusals carry a code and a message, never the credential they
  refused.
- A sign-in email is printed to the log only on a stage without a Resend key.
  The prod stage refuses to deploy without one.
- Every Worker response that names no cache policy gets
  `Cache-Control: private, no-store`, so no browser or proxy keeps a page or an
  API answer. Hyperdrive's query cache is off, so a revocation is never served
  stale.

## Not built yet

THA-91 checks what ThadHub runs today. These do not exist in ThadHub yet, so
nothing here vouches for them:

- Search over a repository's history, semantic queries and subscriptions. The
  authority's `Authorization.allows` and `Authority.check` are where they will
  filter and re-check (THA-148).
- Remote workspaces exist since THA-152, and THA-91's checks predate them. An
  agent's key, which is linked to no user, holds a credential cut from a
  member's grants and reaches the tenant object through
  `/api/trusted/:org/:repo/workspaces/`. What a workspace call may read is
  bounded by that credential and by the workspace's membership, and
  [`test/workspaces.test.ts`](../ee/hub/test/workspaces.test.ts) checks it.
  `test/conformance.test.ts` checks that each of these routes refuses a caller
  with no session and no signature.
- Execution workers and their isolation from other tenants and from service
  credentials. ThadHub derives every policy from its people and its public
  repositories. The only worker it adds itself is the public reader, so no
  execution worker can join a policy through ThadHub yet. The checks add workers
  to a tenant policy directly, which the next policy update in ThadHub removes
  again.
- Changing repository files from the browser (THA-89). A version ThadHub records
  after the move carries no why until then, and the why page says that no
  owner-signed record stands behind it.
- Revocation that holds across more than one instance of a tenant object.
  Cloudflare runs one instance per organization, which the authority needs
  (THA-83).
