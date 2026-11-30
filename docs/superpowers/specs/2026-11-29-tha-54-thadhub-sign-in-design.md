# THA-54 ThadHub sign-in, organizations and the first repository pages

Design for [THA-54](https://linear.app/thaddeus-run/issue/THA-54). It records
the answers from a 46-question planning session on 2026-11-15 and 2026-11-29.
The [plan](../../plans/2026-11-29-tha-54-thadhub-sign-in.html) turns it into
tasks. Terms in bold on first use are defined in
[CONTEXT.md](../../../CONTEXT.md).

## What ships

One pull request adds `ee/hub`, the first ThadHub application, and the CLI
commands that feed it.

1. Sign-in with GitHub or an email magic link, **web sessions** that last 8
   hours, logout, and revocation from any signed-in browser.
2. **Organizations** that a **user** creates in the dashboard, with members
   added by email and grants set per repository, scope and path.
3. **Linked keys**: a machine links its own `did:key` to a user with
   `thaddeus hub login`.
4. `thaddeus hub migrate`, which moves a repository from any keyless Thaddeus
   server into an organization, and `thaddeus hub rollback`, which withdraws it.
5. A file page and a version-to-version change page, built with `@pierre/trees`,
   `@pierre/diffs` and `@pierre/highlights`.

## What does not ship

- Creating real Cloudflare, PlanetScale and DNS resources, and CI deploys.
  THA-47 owns them. THA-54 runs under `alchemy dev` only.
- A route that changes repository files from the browser. THA-89 owns it.
- Email invitations for people outside the allowlist, Google sign-in and
  passkeys. The Better Auth configuration leaves room for all three.
- Live work on a ThadHub repository after migration. THA-152 owns it. A
  migration is a one-time move, and later pushes to the source server do not
  appear in ThadHub.
- `export` of a migrated repository, and comparing two arbitrary versions.

## 1. Where things run

| Part                       | Runs on                                 | Holds                                                         |
| -------------------------- | --------------------------------------- | ------------------------------------------------------------- |
| Website and HTTP routes    | One Cloudflare Worker, TanStack Start   | Nothing durable                                               |
| Trusted service            | One Durable Object per tenant           | Policy, credentials, revocations, nonces, audit, head records |
| Sealed file contents       | R2                                      | Ciphertext, written by the tenant's Durable Object            |
| Product data               | PlanetScale Postgres through Hyperdrive | Users, linked keys, web sessions, organizations, members      |
| Root key                   | AWS KMS, `LocalRootKey` in development  | Wraps repository data keys and web keys                       |
| Infrastructure declaration | `ee/hub/alchemy.run.ts`                 | Worker, Durable Object, R2 bucket, Hyperdrive binding         |

The authority keeps a per-tenant lock in memory
(`packages/authority/src/authority.ts`), so one instance must handle a tenant. A
Durable Object is that instance. Core packages never import Postgres, and the
application never implements repository logic. It calls the tenant object.

A spike on 2026-11-29 ran `Authority` inside a Durable Object on its SQLite
storage under `wrangler dev`. A consumed nonce stayed refused after the dev
server restarted. libsodium's WebAssembly did not compile there, and it fell
back to a JavaScript build that took about 8 ms per sign-and-verify pair. The
first task of the plan makes the WebAssembly build load, with a one-day limit
before falling back and recording the numbers.

## 2. People, keys and organizations

- A user is a ThadHub profile reached by sign-in. A GitHub sign-in and a magic
  link with the same verified email are the same user.
- `HUB_ALLOWED_EMAILS` lists who may sign in at all.
- A user has many linked keys. Each machine keeps its own key, and only the
  public half reaches ThadHub. ThadHub creates one web key per user and keeps
  its private half wrapped by the root key provider
  ([ADR 0007](../../adr/0007-thadhub-holds-the-key-behind-a-web-session.md)).
- An organization is backed by exactly one tenant, and its handle is the tenant
  name. Handles match `^[a-z0-9][a-z0-9-]{0,38}$` and do not change in THA-54.
- A user belongs to any number of organizations. The organization is always in
  the URL. No request reads a "current organization" from the web session.
- Postgres is the source of truth for members and grants. After every change,
  ThadHub derives the tenant's `PolicyBody` and submits it with
  `Authority.changePolicy`, signed by the web key of the admin who made the
  change. Every linked key of a member appears in the policy as a `human` member
  with that user's grants.
- The creator's keys are the first admins. An organization always keeps one
  admin.
- Only admins create repositories, by starting a migration. The admin gets all
  five scopes on `**`. Other members get nothing until an admin grants it.

## 3. Web sessions

- Better Auth owns sign-in and the session table. A web session ends 8 hours
  after sign-in with no extension, or after 1 hour without a request.
- The cookie is `HttpOnly`, `Secure`, `SameSite=Lax` and carries the `__Host-`
  prefix. Sign-in always creates a new session reference.
- Every request that is not a GET or HEAD must carry an `Origin` header equal to
  the site's origin. GET routes change nothing.
- A **session credential** belongs to one tenant, so a web session holds one per
  organization it has touched. ThadHub issues each on first use with the web
  session's remaining lifetime. This refines the planning answer "one session
  credential per web session", which the authority's tenant binding does not
  allow.
- Ending a web session by logout, expiry, idle limit or revocation deletes its
  row and revokes each of its session credentials by token.
- The Worker unwraps a web key through the root key provider, signs proofs with
  it, and keeps the plaintext in memory for at most 5 minutes. The tenant object
  never receives a holder key.

## 4. Machines and the trusted routes

Linking follows the device flow that GitHub's CLI uses. `thaddeus hub login`
asks for a device code and a user code, opens the dashboard, and the signed-in
user approves the user code after reading the machine name and key fingerprint.
The CLI then signs `thaddeus.hub.link.v1` and the device code with the machine
key, and ThadHub stores the DID on the user. A code lasts 10 minutes and works
once.

A machine has no cookie. It asks `POST /api/trusted/:org/issue` for a credential
with a signed issue request, and signs every later request with `proveAction`,
binding the proof's `digest` to the method, path and body hash. These routes do
not apply the `Origin` rule. No bearer token exists.

The commands live in the Apache-2.0 CLI under `thaddeus hub`, because a
customer-hosted trusted service needs the same client.

## 5. Repositories

A repository enters through `@thaddeus.run/migrate`. The file and change pages
read the `thaddeus.trusted-repo.v1` format through the tenant object.
`@thaddeus.run/migrate` gains read access to earlier versions, which it stores
but does not yet expose.

- `/<org>/<repo>/tree/<path>` shows the tree and one file.
- `/<org>/<repo>/changes/<version>` compares a version with the one before it.
- A path the viewer cannot read, a repository in another organization and a path
  that does not exist all return the same 404.
- A change that touches unreadable files reports how many are hidden and never
  names them.
- A rolled-back repository is not served. The tenant object checks `status`
  before every read.

## 6. Agent identity evidence

ThadHub signs nothing as a user. A record made through the web names the web key
under `requestedBy` and carries no actor claim. Actor claims from agents pass
through the authority unchanged, and pages show `signedBy` only from verified
claims ([ADR 0006](../../adr/0006-the-service-records-actors-may-sign.md)).

## 7. Performance targets

These are targets. The verification record states what a run measured.

| Case                                       | Target                                      |
| ------------------------------------------ | ------------------------------------------- |
| File of 100,000 lines                      | Highlighted and scrollable within 3 seconds |
| Change touching 100,000 lines across files | Highlighted and scrollable within 3 seconds |
| Tree of 50,000 files                       | Interactive within 1 second                 |

Time runs from navigation start on the developer's Linux machine against
`alchemy dev`.

## 8. Verification

All cases run against a started `alchemy dev`, a local Postgres and a keyless
server started from the compiled CLI.

1. Alice and Bob in organization A with different path grants each open a file
   they may read and one they may not.
2. Alice also belongs to organization B. Bob gets the standard 404 for a B file.
3. A web session past 8 hours and one idle past 1 hour are refused.
4. Alice signs out browser 1 from browser 2, and browser 1's next request is
   refused.
5. An admin removes Bob, and his next request fails.
6. A cross-origin POST to logout is refused. A cookie planted before sign-in is
   not the session cookie afterwards.
7. The dev runtime restarts and the tenant object is evicted. A live session
   works, and a revoked session, a used link code and a used nonce stay refused.
8. GitHub and magic link with one email reach one user.
9. Link a key, migrate from the keyless server, open the repository, view a
   change.
10. A second machine key works, and removing the first leaves it working.
11. Bob cannot migrate a repository Alice's key signed.
12. A link code fails after 10 minutes and on second use.
13. A migration killed halfway finishes on the next run, and one interrupted by
    a runtime restart finishes too.
14. After rollback the repository leaves the dashboard and the keyless source
    still clones.

Tests reach GitHub sign-in through a fake OAuth provider that is registered only
when test hooks are on. Real GitHub is exercised once by hand.

## Open checks before building on them

- Whether `alchemy dev` keeps Durable Object storage across a restart. The spike
  observed it under `wrangler dev` only.
- Bundle size and CPU time of the tenant object on a real Cloudflare deploy.
  THA-47 measures them.
