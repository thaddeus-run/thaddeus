# THA-91 verification record

What ran for [THA-91](https://linear.app/thaddeus-run/issue/THA-91), the tenant,
credential and plaintext conformance checks for ThadHub, and what each run
printed. [ThadHub's trust boundary](thadhub-trust-boundary.md) states the model
these checks hold ThadHub to.

## Where it ran

The KVM dev host (Linux 7.0 x64, 4 vCPU AMD EPYC-Rome, 7.7 GB RAM, no swap) on
2026-12-01, under `alchemy dev` (Alchemy 2.0.0-beta.87, local workerd) with
Postgres 17.12 from `embedded-postgres` and Bun 1.3.14. Nothing ran against
production at `hub.thaddeus.run`.

## The suite

`ee/hub/test/conformance.test.ts` starts one `alchemy dev` stage whose root key,
service seed and auth secret the test chooses, so it can look for them later. It
sets up two organizations:

- `acme`, where Alice is admin and Bob reads `src/**` of `acme/web`. The
  repository has `src/app.ts`, a 48 KiB `src/big.ts` whose sealed copy goes to
  R2, and `secrets/prod.env`. Each file holds a random marker that exists
  nowhere else.
- `globex`, where Carol is admin, with its own repository and marker.

Another machine links to Alice through the device flow, so its device code is
one of the secrets the logs must not hold.

## The acceptance criteria

### Authorized processing, and no one else

| Check                                                                                                                        | Observed                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Alice reads `src/app.ts` by the raw route and by the file page; Bob reads it; Bob asks for `secrets/prod.env`                | Both see the marker. Bob gets 404 `{"error":"not_found"}`.                                                                                                                                         |
| Carol asks for 7 API reads and 6 pages of `acme/web`                                                                         | Every API read is 404 with that body. Every page is a 404 page, and none contains a marker.                                                                                                        |
| Carol tries 5 writes on `acme`: list members, add herself as admin, remove Alice, revoke Alice's session, remove Alice's key | `GET members 404`, `POST members 404`, `POST members/<alice>/remove 404`, `POST sessions/<alice's>/revoke 404`, `POST keys/<alice's>/remove 404`. The policy version did not move.                 |
| Carol's `globex` machine credential, used on `acme`: naming `acme`, naming `globex`, and over HTTP                           | `wrong_tenant` from the tenant object twice; 403 `wrong_tenant` from the signed route.                                                                                                             |
| A read worker for `src/**` asks for the tree and two files                                                                   | The tree is `src/app.ts` and `src/big.ts`; both files come back with their markers.                                                                                                                |
| The read worker asks for `secrets/prod.env`, the whole tree, and the five migration steps                                    | `scope_denied` for the file and the tree. The steps printed `status 403 scope_denied \| verify 403 scope_denied \| put 403 scope_denied \| cutover 403 scope_denied \| rollback 403 scope_denied`. |
| A worker holding only `execute` reads `src/app.ts`                                                                           | `scope_denied`.                                                                                                                                                                                    |
| `globex`'s worker reads `acme/web`, then asks `acme` for a credential                                                        | `wrong_tenant` for both reads; `not_a_member` for the credential.                                                                                                                                  |

ThadHub derives every tenant policy from its members, who are people, so no
worker reaches a policy through ThadHub today. The suite adds the workers with a
policy change signed by Alice's machine key, an admin of `acme`, and checks them
at the tenant object, the same trusted service the pages use.

### Keys, secrets and plaintext at rest

| Check                                                                                                                                                                                | Observed                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every row of each tenant object, its nonce table and every R2 object, searched for the four markers as bytes, hex, and base64 and base64url at each byte offset                      | `[storage acme] 143 rows and 2 R2 objects searched, 0 hits`, `[storage globex] 43 rows and 2 R2 objects searched, 0 hits`. The same search finds `src/app.ts`, so it does see stored paths.                                                                                     |
| `acme/web`'s data key, unwrapped by the test with the root key it chose                                                                                                              | 32 bytes, and in no row or object of either tenant. Its wrap refuses to open under `globex`'s context and under another repository's.                                                                                                                                           |
| Every table in Postgres, as text, searched for the markers, the stage's secrets, the data key and every user's web key seed (each unwrapped by the test and checked against its DID) | 0 hits.                                                                                                                                                                                                                                                                         |
| Alice's session token, read from Postgres, sent as the cookie: bare, signed with a wrong secret, signed with `HUB_AUTH_SECRET`                                                       | `{"bare":401,"wrongSecret":401,"realSecret":200}`. A database alone gives no session; the database and the secret together do.                                                                                                                                                  |
| Three refused signed requests: another key's proof, a token with a forged signature, a token that does not decode                                                                    | `403 bad_proof`, `403 bad_credential` ("the token was not signed by this service"), `400 malformed` ("expected a thc1 token"). No body repeats any part of the token.                                                                                                           |
| `logUnexpected` given a failed query whose message lists a bound session token                                                                                                       | It logs `failed query: select * from session where token = $1` and not the token.                                                                                                                                                                                               |
| The whole dev server log, after a restart, searched for every kept secret in the same eight forms                                                                                    | `[logs] 4167 bytes searched for 26 secrets in 208 forms`, 0 hits. The secrets are the root key, service seed and auth secret, the data key, every web key seed, every session token, every session, machine, worker and agent credential, the device code and the four markers. |
| Both tenants' storage again, after the restart, searched for all 26 secrets in the same eight forms                                                                                  | `[storage acme, at the end] 175 rows and 2 R2 objects searched for 26 secrets, 0 hits`, and the same for `globex` with 43 rows, 0 hits.                                                                                                                                         |

The log holds the sign-in emails, magic links included, because the stage has no
Resend key. That is by design, and the prod stage refuses to deploy without one.

### Caches, URLs, revocation and access checks

| Check                                                                                                                                                                                    | Observed                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 10 API answers and 9 pages Alice opens                                                                                                                                                   | Every one carries `cache-control: private, no-store`. The raw route keeps its own `private, no-store`, and `get-session` keeps Better Auth's.                                                                                                                            |
| R2 objects of `acme`                                                                                                                                                                     | Named `<acme>/<UUID>`, with no custom or HTTP metadata.                                                                                                                                                                                                                  |
| Every file under `src/routes/api`, called with no cookie and no signature                                                                                                                | Session routes answer 401. The signed routes answer 401 `unsigned`, or 400 for a body that is not a signed request. `link/start` and `link/complete` answer 400 for an empty body, `health` 200, `get-session` 200 `null`. A route missing from the list fails the test. |
| Five bodies in the right format with nothing usable in them: a record holding `null`, a record whose `request` is `null`, and JSON `null` to `prepare`, `link/start` and `link/complete` | Each answers 400 with a code, such as `{"error":"malformed","message":"the body holds no object"}` and `{"error":"bad_json","message":"the body must be a JSON object"}`.                                                                                                |
| A read worker issues an agent session for `**`, then for `src/**`                                                                                                                        | The first is refused, the second reads `src/app.ts` and gets `scope_denied` for `secrets/prod.env`.                                                                                                                                                                      |
| Alice revokes the read worker's DID                                                                                                                                                      | The worker's credential and the agent session it issued both answer `revoked`.                                                                                                                                                                                           |
| Bob signs out; the credential his session held is used again with a fresh proof from his web key                                                                                         | `revoked`.                                                                                                                                                                                                                                                               |
| `alchemy dev` restarts and `acme`'s tenant object is evicted                                                                                                                             | The worker, the agent session and Bob's credential still answer `revoked`. The worker is still in the policy, so revocation, not removal, refuses it. Alice still reads the marker; Bob's cookie gets 401.                                                               |

Search, semantic queries and subscriptions do not exist in ThadHub yet, so
nothing checks them. The tree is the only listing, and it is filtered by the
credential's paths: the read worker's tree above, and `test/repo-pages.test.ts`
"a member with src/\*\* sees only src".

### A compromised worker

| What the worker tried                                         | Answer                |
| ------------------------------------------------------------- | --------------------- |
| A credential for `**` instead of `src/**`                     | `policy_denied`       |
| A credential adding `edit`                                    | `policy_denied`       |
| A credential for another repository                           | `policy_denied`       |
| A credential for 2 hours, past the 1-hour ceiling for workers | `malformed`           |
| A credential as a `human`                                     | `policy_denied`       |
| A policy change making itself admin                           | `not_an_admin`        |
| Revoking Alice's machine key                                  | `not_an_admin`        |
| Its token with a proof from another key                       | `bad_proof`           |
| One of its own signed requests, sent twice                    | `ok`, then `replayed` |

The policy version stayed the same through all of it.

## What the checks found

The first run, on code unchanged from `main` except for the new test hooks,
failed 8 of 21 tests. Five were the new test's own mistakes: wrong table names
(three tests), a redirect it did not follow, and a connection reset described
below. The other three came from two faults in ThadHub:

1. **No cache policy on private answers.** 17 of the 19 private responses had no
   `Cache-Control` header: every page, including the file page with the file's
   text, and the tree, versions, changes, sessions, keys, organizations and
   members APIs. Only the raw route and Better Auth's `get-session` set one. A
   browser or proxy was free to keep them. The Worker now gives every response
   that names no policy `Cache-Control: private, no-store`
   (`ee/hub/src/worker.ts`).
2. **A malformed body crashed five routes.** `POST /api/trusted/:org/issue` with
   a body that is not a store record answered
   `500 {"status":500,"unhandled":true,"message":"HTTPError"}` and logged
   `unknown record version: undefined` with a stack, for anyone, before any
   check. A `cutover` with an empty body did the same with
   `SyntaxError: Unexpected end of JSON input`. These two now answer 400
   `malformed` before a tenant object sees the request
   (`ee/hub/src/server/machine.ts`). Neither leaked anything, but an anonymous
   caller could fill the error log.

   A review of the first fix found the rest of the same fault. A well-formed
   record holding `null`, or a `request` of `null`, still crashed the issue
   route. So did a `cutover` record whose `latest` is `null`. And a JSON body of
   `null` crashed `migrate/prepare`, `link/start` and `link/complete`, which are
   older than THA-91. With the first fix only, the suite printed
   `500 … "HTTPError"` for all five bodies and the `cutover`. Now the issue
   route and `cutover` refuse a record that holds no object or lacks their
   fields, `prepare` refuses a body that is no object, and `jsonBody` refuses
   one for every route that reads JSON (`ee/hub/src/server/session.ts`). All six
   answer 400 with a code.

The same review noted that the 403 for a write from another site skipped the
cache rule. It carries `private, no-store` now too. Run against the first fix,
the suite's check for it failed.

## Observed, and left as they are

- Tenant object storage keeps paths, sizes and content hashes in the clear,
  which the trust boundary page states.
- A request body the route never reads leaves the connection unusable under
  `alchemy dev`: the next request on it fails with `ECONNRESET`. It happened in
  two runs after `POST /api/orgs/:org/members/:id/remove` with a `{}` body, and
  once after `POST /api/hub/link/approve`. The pages send those requests with no
  body, and with no body it did not happen. This is the dev runtime's transport;
  the THA-54 record saw it once too.
- ThadHub's next membership change for `acme` would drop the workers the suite
  added, since policies come from Postgres. A worker dropped that way gets
  `policy_denied`, which fails closed.
- Twice, `alchemy dev` printed `Done: 3 succeeded` and then never answered
  `/api/health` within the 240 s the test helper waits: once for the second
  stage of `health.test.ts` in a full run, once for the conformance suite. Both
  passed on the next run with no change to the code. The host had under 3 GB
  free.
- The test hook that searches storage reads every object in the R2 bucket, every
  tenant's included. That is on purpose: no object anywhere may hold a secret.
  It runs only on test stages.

## Not checked

- Production. Cloudflare's own logs and traces were not read; the page says what
  Workers Logs records.
- AWS KMS. The suite uses the hex root key; `test/kms.test.ts` covers the KMS
  wrap and its context, and its two live-KMS tests skip without credentials.
- Search, subscriptions, execution workers and browser writes, which do not
  exist yet.

## Suites

| Suite                                           | Result                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun test test/conformance.test.ts`, final code | 24 pass, 0 fail                                                                                                                                                                                                                                                                                                                         |
| `moon run hub:test` on `main` before any change | 150 pass, 2 skip, 0 fail, 1008 s                                                                                                                                                                                                                                                                                                        |
| `moon run hub:test` with this change            | 171 pass, 2 skip, 1 fail, 723 s. The failure is `health.test.ts`, "test hooks are absent without HUB_TEST_HOOKS". Its second `alchemy dev` started (`Done: 3 succeeded (58.8s)`) but did not answer `/api/health` within the 240 s the helper waits, on a host with under 3 GB free. Run alone, `health.test.ts` passed 3 of 3 in 46 s. |
| `moon run root:format root:lint`                | 0 errors, and no warning on a changed line                                                                                                                                                                                                                                                                                              |
| `moon run hub:typecheck`                        | No errors                                                                                                                                                                                                                                                                                                                               |

The two skipped tests call a live AWS KMS key and skip without credentials.
