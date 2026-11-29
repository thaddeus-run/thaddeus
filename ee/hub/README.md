# ThadHub

The web side of Thaddeus: sign-in, organizations, linked machine keys, and pages
for reading repositories that were moved in from a Thaddeus server. It runs as
one Cloudflare Worker that [Alchemy](https://alchemy.run) sets up
([`alchemy.run.ts`](./alchemy.run.ts)). This directory is under the Functional
Source License; see [`../README.md`](../README.md).

The design is in
[the THA-54 spec](../../docs/superpowers/specs/2026-11-29-tha-54-thadhub-sign-in-design.md)
and
[ADR 0007](../../docs/adr/0007-thadhub-holds-the-key-behind-a-web-session.md).

## How it fits together

- **Worker** ([`src/worker.ts`](./src/worker.ts)): the TanStack Start app, the
  HTTP routes and the test hooks. It holds nothing durable.
- **TenantObject**
  ([`src/trusted/tenant-object.ts`](./src/trusted/tenant-object.ts)): one
  Durable Object per organization, running the trusted service's `Authority`,
  `KeyCustody` and `Migrator` on its SQLite storage. Sealed file contents over
  32 KiB go to the R2 bucket. Every repository read and every migration step is
  a signed request that this object authorizes.
- **Postgres** ([`src/server/db/schema.ts`](./src/server/db/schema.ts)): users,
  web sessions (Better Auth), linked keys, organizations, members and their
  grants, repositories. The tenant policy is derived from it after every change.
- **Web keys** ([`src/server/web-key.ts`](./src/server/web-key.ts)): one key per
  user, wrapped by the root key, that signs the authority requests a browser
  makes. The browser holds only the session cookie.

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

## Environment

Alchemy reads these when it starts and binds them to the Worker.

| Variable                   | Meaning                                                                        |
| -------------------------- | ------------------------------------------------------------------------------ |
| `HUB_SERVICE_SEED`         | 32 bytes as 64 hex characters. The trusted service's signing key. Required.    |
| `HUB_ROOT_KEY`             | 32 bytes as 64 hex characters. Wraps data keys and web keys. Required.         |
| `HUB_AUTH_SECRET`          | Better Auth's secret for signing cookies and tokens. Required.                 |
| `HUB_ORIGIN`               | The site's origin, such as `http://localhost:1337`. Writes must come from it.  |
| `HUB_ALLOWED_EMAILS`       | Comma-separated emails that may sign in at all.                                |
| `HUB_GITHUB_CLIENT_ID`     | GitHub OAuth app. Without it the GitHub button reports it is unavailable.      |
| `HUB_GITHUB_CLIENT_SECRET` | GitHub OAuth app secret.                                                       |
| `HUB_RESEND_API_KEY`       | Sends sign-in email through Resend. Without it the email is only logged.       |
| `HUB_EMAIL_FROM`           | Sender for that email. Defaults to `ThadHub <hub@thaddeus.run>`.               |
| `HUB_LINK_START_LIMIT`     | Link starts per address per minute. Defaults to 10.                            |
| `HUB_DB_HOST`              | With `HUB_DB_PORT`, `HUB_DB_NAME`, `HUB_DB_USER`, `HUB_DB_PASSWORD`: Postgres. |
| `HUB_DEV_PORT`             | The local port. Defaults to 1337.                                              |
| `HUB_STATE`                | `cloudflare` keeps Alchemy state on the account, for deploys (THA-47).         |

The database variables default to what `hub:db-up` starts.
`HUB_SERVICE_KMS_KEY_ARN` and `HUB_ROOT_KMS_KEY_ARN` are reserved for AWS KMS
custody, which comes with the first deploy (THA-47). Setting either one stops
the Worker today rather than falling back to a local key.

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

| Hook                                | Does                                              |
| ----------------------------------- | ------------------------------------------------- |
| `/__test/email?to=`                 | The last email sent to an address                 |
| `/__test/oauth/authorize`           | The fake GitHub's sign-in page (`github-fake`)    |
| `/__test/tenant/:t/{put,get,evict}` | Raw storage in a tenant object; eviction          |
| `/__test/trusted/:t/:method`        | One tenant object method                          |
| `/__test/backend/:t`                | One storage backend operation                     |
| `/__test/authorize/:org`            | Signs an action for the browser's session         |
| `/__test/replay/:org`               | Uses a stored credential again with a fresh proof |
| `/__test/webkey/*`                  | Web key checks next to the root key               |
| `/__test/link-key`                  | Links a machine key without the device flow       |
| `/__test/db/roundtrip`              | Writes and reads Postgres through Hyperdrive      |
