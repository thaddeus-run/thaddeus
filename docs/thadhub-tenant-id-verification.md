# ThadHub tenant ID verification record

What ran for the change that gives each organization a permanent tenant ID, and
what each run printed.
[ADR 0008](adr/0008-an-organization-has-a-permanent-tenant-id.md) records the
decisions. This file records the upgrade rehearsal and the test runs.

## Where it ran

The KVM dev host (Linux 7.0 x64, 7.7 GB RAM, no swap) on 2026-12-02, under
`alchemy dev` with Postgres from `embedded-postgres` and Bun 1.3.14. Nothing ran
against production at `hub.thaddeus.run`.

The host was short on memory throughout, because another session ran its own hub
stages. That shows up twice below and is named where it does.

## The upgrade rehearsal

Merging this change deploys it. The deploy applies
`ee/hub/drizzle/0002_tenant_id.sql` while the old Worker still serves, then
replaces the Worker. The rehearsal did the same on one machine, with one
Postgres and one set of Durable Object and R2 state kept across the swap. It
used two compiled `thaddeus` binaries: OLD built from `5e933c1` (main before
this change) and NEW built from `56e4b9f`.

The rehearsal ran at `56e4b9f`, before the review fixes in `45b72c6`, `3c5f090`
and `6a264f5`. Those fixes changed how refusal messages name an organization,
moved the settings page and added a lock timeout to the migration. The hub suite
below covers them. The rehearsal was not repeated after them.

Two earlier attempts lost the dev server's Worker to memory pressure partway
through. Everything below is from the third attempt, where the server stayed up
from start to end.

### Old hub and old CLI

With the hub at `5e933c1` and Postgres at migrations 0000 and 0001, Alice
created `acme-94d54c` and Bob created `beta-04dd46`. Alice linked her machine
and ran the OLD CLI:

```
$ thaddeus hub migrate <keyless server> web --to acme-94d54c/web
migrated 3 files, cut over at version 1                    exit 0
$ thaddeus hub status acme-94d54c/web
acme-94d54c/web: cut over at 2026-12-02T01:34:52.622Z      exit 0
```

One of the three files is 46,800 bytes, so its sealed copy is in R2.

### The deploy window: new schema, old Worker

`applyMigrations` applied 0002 in 35 ms. Both organizations ended with
`id = handle`, and `retired_handle` was empty. Still on the old Worker:

```
GET /api/tree/acme-94d54c/web (Alice's cookie from before)    -> 200, same body
GET /api/raw/acme-94d54c/web/assets/big.txt                   -> 200, 46800 bytes, same hash
$ thaddeus-old hub status acme-94d54c/web                     -> cut over ..., exit 0
POST /api/orgs/acme-94d54c/members (add Carol, read src/**)   -> 204, policy version 3
POST /api/orgs {"handle":"delta-cb9de0"}                      -> 500
```

Creating an organization fails in this window, as ADR 0008 says it does. The old
Worker inserts no `id`, and Postgres refuses with `23502`. The insert left no
`organization` or `member` row, and no tenant was created.

### New Worker, before any rename

After the Worker swap, the legacy organization's ID still equals its handle.

- Alice's cookie from before the upgrade read the tree and the raw file, with
  the same bytes.
- `hub status` worked with the OLD CLI and with the NEW CLI.
- The OLD CLI ran a whole second migration,
  `migrated 2 files, cut over at version 1`, and then `hub rollback --yes`,
  which printed `withdrew acme-94d54c/tools`. Afterwards a raw read of that
  repository answered 404.
- Bob's read of Alice's tree and raw file answered `404 {"error":"not_found"}`.

### Rename

Alice renamed `acme-94d54c` to `renamed-8edb64` through
`POST /api/orgs/acme-94d54c/rename`. The row kept `id = acme-94d54c`, and
`retired_handle` gained `acme-94d54c`.

```
GET /api/raw/acme-94d54c/web/assets/big.txt (Alice)
  -> 308, location /api/raw/renamed-8edb64/web/assets/big.txt, cache-control private, no-store
GET /api/tree/acme-94d54c/web      -> 308, location /api/tree/renamed-8edb64/web
GET /api/versions/acme-94d54c/web  -> 308, location /api/versions/renamed-8edb64/web
```

Following each redirect gave the same bytes as before the rename. Bob got
`404 {"error":"not_found"}` for the tree and the raw file under the old handle,
the new handle and a handle that never existed. A signed-out caller got
`401 {"error":"sign in first"}` for all three. No header differed between the
three handles in any of these answers.

The NEW CLI:

```
$ thaddeus-new hub status renamed-8edb64/web
renamed-8edb64/web: cut over at 2026-12-02T01:34:52.622Z   exit 0
$ thaddeus-new hub status acme-94d54c/web
acme-94d54c is now renamed-8edb64
renamed-8edb64/web: cut over at 2026-12-02T01:34:52.622Z   exit 0
$ thaddeus-new hub migrate <keyless server> docs --to renamed-8edb64/docs
migrated 2 files, cut over at version 1                    exit 0
```

The OLD CLI, for `hub status` and for `hub migrate` under the new handle:

```
refused: this organization needs a newer thaddeus CLI; update the CLI and run the command again (update_cli)   exit 1
```

The refused migrate left no `repository` row. Under the retired handle the OLD
CLI printed `refused: not_found (not_found)`.

The storage probe on the tenant object named `acme-94d54c` found the bytes of
`renamed-8edb64` nowhere in its rows or in R2, and every R2 key still started
with `acme-94d54c/`. No stored data moved.

Alice's session credential kept its token across migration 0002, the Worker
swap, the rename and the restart. It changed once, when the second migration's
`prepare` reset the admin's credentials, which `prepare` also does on main.

### A new organization

Alice created `gamma-24e60f` on the new Worker. Its ID was
`org-3b6be36f1d678c5a8a3765958d1cfbcdfa7d`. The NEW CLI migrated a repository
in, and its R2 keys start with that ID. The OLD CLI got the `update_cli` message
for `hub status` and `hub migrate`.

```
POST /api/orgs/beta-04dd46/rename {"handle":"acme-94d54c"} (Bob)  -> 409 handle_taken
POST /api/orgs {"handle":"acme-94d54c"} (Alice)                   -> 409 handle_taken
```

### Restart

After `dev.restart()`, a read under the new handle, the 308 under the old
handle, `hub status` with the NEW CLI and Bob's 404 all gave the same answers.

## The hub suite

`moon run hub:test` at `6a264f5`, one full run: 229 pass, 9 fail.

- `test/tenant-id.test.ts` timed out waiting for `alchemy dev` to start. A rerun
  of the file passed 8 of 8.
- `test/repo-pages.test.ts` failed 8 tests. The dev Worker is killed during "a
  page answers with at most 8 MiB of file text", and the rest of the file then
  gets 502. Two reruns failed the same way, with a kernel out-of-memory kill
  during each. The same 8 fail on `5e933c1` on this host. The file passed once
  on this branch, in the full run at `6de6c2a`, when more memory was free.

Every other file passed, including `test/rename.test.ts`,
`test/e2e/rename.test.ts`, which drives the compiled CLI, and
`test/e2e/browser.test.ts`.

One more commit followed that run. It adds a test that the sources still word
each refusal the way the hub's message rewriting expects, and stops `createOrg`
from having its refusal rewritten twice. After it, `test/with-handles.test.ts`
passed 15 of 15 and `test/orgs.test.ts` 13 of 13. The full suite was not run
again on this host after that commit.

## What was not checked

- The 8 MiB change-page test has not passed on this host since `6de6c2a`. CI has
  to show it.
- The deadlock mapping in `renameOrg`. Two organizations swapping handles at
  once ran 40 rounds and never deadlocked, so no run shows Postgres `40P01`
  becoming `409 handle_taken`.
- Production Postgres itself: its version, and how long the migration waits for
  its locks there. The migration gives up after five seconds if it cannot get
  them, which fails the deploy and leaves the old Worker serving.
- The rehearsal after the review fixes, as said above.
- The issue route still lets a caller confirm a guessed old handle of a renamed
  older organization. ADR 0008 describes it. This change does not close it.
