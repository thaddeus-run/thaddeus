# THA-54 verification record

What ran for [THA-54](https://linear.app/thaddeus-run/issue/THA-54), the first
ThadHub app, and what each run printed. The design is in
[the spec](superpowers/specs/2026-11-29-tha-54-thadhub-sign-in-design.md);
section 8 lists the cases below.

## Where it ran

| Run   | Machine                                                                       | Date                      |
| ----- | ----------------------------------------------------------------------------- | ------------------------- |
| Local | KVM dev host: Linux 7.0 x64, 4 vCPU AMD EPYC-Rome, 7.7 GB RAM, no swap        | 2026-11-29                |
| CI    | GitHub Actions `ubuntu-latest`, job `hub` of runs 46320014793 and 46346525412 | 2026-11-29 and 2026-11-30 |

Everything ran under `alchemy dev` (Alchemy 2.0.0-beta.87, local workerd), with
Postgres 17.12 from `embedded-postgres`, and a `thaddeus` binary compiled from
the branch. A keyless server ran from that binary with its own `--data`, and
each identity had its own `HOME`.

## The 14 cases

`ee/hub/test/e2e/matrix.test.ts` has one test per case, numbered as in the spec.
It drives only HTTP and the compiled CLI. Locally: 14 pass, 0 fail. In CI: 14
pass in both runs, 0 fail. The lines in quotes are what run 46320014793 printed.

1. **Two members, different path grants.** Alice holds read on `docs/**` and Bob
   on `src/**`. Each reads their own file (200). Each gets
   `{"error":"not_found"}` with status 404 for the other's.
2. **A second organization.** Alice migrates the same source into a second
   organization. Bob gets the identical 404 body for its file.
3. **Expiry.** A session row moved back 8 h 1 min gets 401 on `/api/me` and on
   the raw route. One idle for 61 min gets 401.
4. **Revocation from another browser.** Alice's second browser posts
   `/api/sessions/<id>/revoke` for the first (204). The first then gets 401 on
   `/api/me` and on the raw route.
5. **Removing a member.** Alice removes Bob (204), and his next read is the 404.
6. **CSRF and fixation.** A logout POST with `Origin: https://evil.test` gets
   403, and the session still answers `/api/me` with 200. A jar holding
   `__Host-thadhub.session=chosen-by-attacker` signs in, and holds a different
   cookie afterwards.
7. **Restart and eviction.** A link code is used and a signed `status` request
   is accepted. Then `alchemy dev` restarts and the tenant object is evicted.
   - Alice's live session reads with 200.
   - The session revoked in case 4 still gets 401.
   - The used link code is refused.
   - The same signed request answers 403 with `replayed`.
8. **One user for two sign-ins.** The fake GitHub and a magic link with
   `dave@hub.test` return the same user id.
9. **Link, migrate, open, view.** Printed:
   `[hub login] Open http://localhost:44399/link?code=PNQB-NGBW and enter PNQB-NGBW | … | linked did:key:z6MkuuAC… to alice@hub.test on http://localhost:44399`
   and
   `[case 9 hub migrate] uploaded 5 of 5 files | migrated 5 files, cut over at version 3`.
   The raw route returns `export const version = 2;\n`, the file page answers
   200, and version 3's change is `docs/guide.md` from `# Guide\n` to
   `# Guide\n\nUpdated.\n`.
10. **A second machine.** A second HOME links
    (`linked did:key:z6Mkvyu9… to alice@hub.test`). Removing the first key on
    the keys page makes the first machine print
    `refused: did:key:z6MkuuAC… holds nothing in acme-b6a3ab (not_a_member)`.
    The second prints `acme-b6a3ab/web: cut over at 2026-11-29T22:55:09.553Z`.
11. **Someone else's repository.** Bob is made admin and links his machine. His
    `hub migrate` of Alice's repository exits 1 with
    `acme/web is owned by did:key:z6MkuuAC…, not this machine's key did:key:z6MkfHEd…`,
    and no repository is created. The hub refuses the same attempt on its own
    with `not_owner`: `test/trusted-routes.test.ts`, "another admin's key cannot
    begin with a consent the owner signed".
12. **Link codes.** A code moved back 601 s is refused at approval (400). A
    fresh code completes once, and a second completion is refused.
13. **Interrupted migrations.** A 400-file migration is killed with SIGKILL
    after `uploaded 100 of 400 files`. The second run prints
    `resuming: 100 of 400 files are already on the hub | uploaded 100 of 300 files`.
    A runtime restart then cuts it off:
    `error: The socket connection was closed unexpectedly. … | Run the same command again to pick up where it stopped.`
    The third run prints
    `resuming: 202 of 400 files are already on the hub | … | migrated 400 files, cut over at version 1`.
14. **Rollback.** `hub rollback --yes` prints
    `withdrew acme-b6a3ab/web from http://localhost:44399; the keyless source is the only copy again`.
    The repository leaves `/api/orgs`, its URLs return the 404, and
    `thaddeus clone acme/web` prints `cloned acme/web into web (3 head(s))` with
    the original files.

## Other suites

| Suite                                                                           | Result                  |
| ------------------------------------------------------------------------------- | ----------------------- |
| `moonx hub:test` in CI on 1822c40 (17 files, with the matrix and browser tests) | 132 pass, 0 fail, 652 s |
| `moonx hub:test` locally, after the last fix (18 files)                         | 139 pass, 0 fail, 439 s |
| `ee/hub/test/e2e/browser.test.ts` (Chromium)                                    | 6 pass                  |
| `moonx cli:test`                                                                | 231 pass, 0 fail        |
| `packages/cli/test/hub.test.ts` after the service DID change                    | 13 pass                 |
| `moonx migrate:test`                                                            | 33 pass                 |
| `moonx authority:test`                                                          | 69 pass                 |
| `moonx identity:test` (includes the workerd fixture)                            | 7 pass                  |
| `moonx store:test`, `moonx persist:test`                                        | 50 and 36 pass          |
| CI `check` (every other project's tests and typecheck, format, lint)            | pass                    |

The browser test signs in by typing an email and opening the emailed link. It
creates an organization in the dashboard and opens a migrated file and a change.
It also clears a member's path field on the members page and saves, and sees the
refusal with the grant unchanged. It saves a pattern with a space and reads it
back whole, and it opens a file whose raw fetch fails and then another file,
which shows. I looked at its screenshots:

- the tree with `secret/` and `src/` folders;
- `export const a = 2;` highlighted with line numbers;
- the split diff with `-1 +1` and the M and A markers in the sidebar;
- the not-found page for Bob's forbidden file;
- the members page showing "a grant needs at least one path pattern" above Bob's
  blank field.

One local run of `link.test.ts` failed once with `ECONNRESET` on a reused
connection, before the request reached any changed code; two reruns passed.

## libsodium in workerd

`packages/identity/test/workerd/workerd.test.ts`, median of 5 runs. A workerd
time is a whole request minus an empty request, since workerd stops its clocks
while code runs.

| Work                                   | workerd, WebAssembly build | Bun     |
| -------------------------------------- | -------------------------- | ------- |
| 200 Ed25519 sign-and-verify pairs      | 45.1 ms                    | 72.4 ms |
| 5 MiB XChaCha20-Poly1305 seal and open | 92.7 ms                    | 40.1 ms |

The planning spike on 2026-11-29 measured libsodium's JavaScript fallback in
workerd at 1.5 to 1.7 s for the same 200 pairs.

## Performance targets

`ee/hub/test/perf/measure.ts` builds a repository on a keyless server inside its
own process. It moves the repository into the hub through the signed routes,
with the client calls `thaddeus hub migrate` makes. Then it opens each page in
Chromium at 1440×900 and times from navigation start until a check passes.
Everything ran under `alchemy dev` on the local machine above, with Vite's
development build, on 2026-11-30.

None of the three targets was shown at the size the spec names.

| Target (spec section 7)                                   | Measured                                                        | Result                 |
| --------------------------------------------------------- | --------------------------------------------------------------- | ---------------------- |
| A 50,000-file tree interactive within 1 s                 | 5,000 files: median 399 ms, worst 407 ms                        | Not measured at 50,000 |
| A 100,000-line file highlighted and scrollable within 3 s | median 3,777 ms; four loads 3,453 to 3,889 ms, one 32,313 ms    | Missed                 |
| A 200-file, 100,000-line change within 3 s                | the first changed line was not seen on screen within 10 minutes | Missed                 |

The tree and file figures come from five loads after one warm-up load (2,045 ms
and 3,660 ms). The change page was loaded once. What each check waits for:

- **Tree:** the `changing/` folder row answers a click by flipping
  `aria-expanded`.
- **File:** the first line is on screen; after a 400,000 px scroll, a line past
  `f1000` is.
- **Change:** the first file's first changed line is on screen; after a scroll,
  a line of a later file is.

A run at 1,000 files with the same full-size file gave a tree median of 287 ms
and a file median of 3,368 ms (worst 3,523 ms). The 1,000-file rehearsal
(`PERF_SCALE=small`: a 2,000-line file, 20 files of 50 lines changed) gave
medians of 321 ms for the tree, 486 ms for the file and 1,059 ms for the change.

**Why the tree was not measured at 50,000 files.**

- The keyless server refuses pushes into a repository past about 20,000 files
  (`quota_batch_too_large`, a fixed 64 MiB batch).
- The hub's migration did not finish at 15,000 files. `begin` passed in 47 s,
  then the first upload batch kept workerd at 100% CPU for over 1 h 45 min, in
  two runs. At 5,000 files the whole migration took 243 s: the first 500 files
  in 47 s, then about 13 s for each 500.
- Through the CLI, `thaddeus hub migrate` of the 15,000-file repository failed
  before uploading with "The socket connection was closed unexpectedly". Reading
  that source took 46 s in process, and the keyless server closes a request
  after 10 s without traffic (`packages/cli/src/serve.ts`). That is the likely
  cause; I did not confirm it.

**The change page.** A screenshot taken after 60 s shows the first file's diff
painted and highlighted, with `-500 +500`. The page builds a `MultiFileDiff` for
each of the 200 files, and the check, which runs inside the page, never passed.
With 20 files of 50 lines the same page passed in about 1 s. A page whose main
thread stays busy would explain this; I did not confirm it.

**Fixed because of these runs.** `begin` passed its evidence to the tenant
object as one RPC value. A 15,000-file repository's evidence is 37 MB, over
Workers RPC's 32 MiB limit, so the step failed with a 500. The Worker now
streams it (dae87e6).

## Review rounds

Codex reviewed the pull request after each push, and eight of its reviews had
findings. 26 were fixed and 5 were declined with a reason in their thread. Every
fix but two has a test that failed before the fix and passes after it. Two have
none: rechecking that an admin is still an admin before `prepare` adds grants,
since the race needs a demotion between two statements of one request, and
Better Auth's client-IP header, since its rate limiter is off in development;
`getIP` with that setting was checked by hand. The fixes:

- removals and organization creation that fail partway stay retryable;
- one admin, one source per repository and retryable key removal hold when
  requests race;
- a failed grant change is undone, so the members page shows what the tenant
  enforces;
- members see only repositories they hold a grant on;
- link codes that expired a day ago are deleted, and wrong codes are limited to
  ten a minute per user;
- JSON bodies are refused past 1 MiB before parsing;
- a withdrawn repository name takes back only its own source;
- a migration's evidence is streamed to the tenant object;
- of two users completing a link for one key at once, one is refused;
- a path field holds one pattern per line, so a path with spaces stays whole;
- a file that failed to load no longer hides the next one;
- the link-start limiter forgets addresses that have been quiet for a minute,
  and does not record starts past the limit;
- `prepare` adds grants only for a member who is still an admin;
- Better Auth reads the caller's address from `cf-connecting-ip`;
- a live session ends on its next request once its address leaves the allowlist.

Declined, and kept as follow-ups:

- reconciling Postgres after a cutover whose own write failed (a rollback and a
  new migration recover it today);
- a byte budget for a page of changes (a page fails only when its files total
  over 32 MiB);
- cancelling a reservation that `prepare` made but no migration began;
- limiting wrong link codes across Worker isolates, which needs the shared
  rate-limit binding THA-47 adds (the limit is per isolate today, as the
  link-start limit is);
- undoing a failed member save only when no later save has replaced it (it needs
  two admins saving one member while the tenant fails one of them).

## Follow-ups from these runs

- The migration that does not finish at 15,000 files.
- The change page with 200 changed files.
- The 100,000-line file page, at about 3.4 to 3.8 s against a 3 s target.
- `thaddeus hub migrate` of a large repository through a keyless server that
  closes idle requests after 10 s.

## Not exercised

- A real Cloudflare deploy, PlanetScale, Hyperdrive in the cloud, and the
  Cloudflare rate-limit binding for link starts. THA-47 creates these.
- AWS KMS for the service signer and the root key. The Worker refuses a KMS key
  ARN today.
- Resend delivery. Without `HUB_RESEND_API_KEY` the email is logged and kept for
  the test hook.
- A real GitHub OAuth sign-in. The plan asked for one by hand, which needs an
  OAuth app's credentials. The fake provider exercises Better Auth's account
  linking but not its GitHub provider code.
- Browsers other than Chromium.
- A production build of the pages. Every timing above is Vite's development
  build under `alchemy dev`.
