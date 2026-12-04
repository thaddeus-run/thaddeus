# THA-165 verification record

What ran for [THA-165](https://linear.app/thaddeus-run/issue/THA-165), the usage
counts, usage limits and usage pages of ThadHub, and what each run printed.
Section 12 of
[the design](superpowers/specs/2026-12-04-tha-165-thadhub-usage-limits-design.md)
lists what this record has to show.
[ADR 0009](adr/0009-usage-is-counted-where-the-bytes-move.md) says where the
counts live, and [the hub README](../ee/hub/README.md#usage-and-limits) says
what was built.

## Where it ran

The KVM dev host, on 2026-12-04:

```
$ uname -a
Linux kvm 7.0.0-27-generic #27-Ubuntu SMP PREEMPT_DYNAMIC Thu Jun 18 19:13:49 UTC 2026 x86_64 GNU/Linux
$ nproc
4
$ free -m
               total        used        free      shared  buff/cache   available
Mem:            7746        6332         382        1607        3418        1413
Swap:              0           0           0
```

`free` was taken while a hub test ran. Bun 1.3.14, moon 2.3.3 and Node 24.11.1,
as `.prototools` pins them, with `AGENT=1`. Each hub test file starts its own
`alchemy dev` on a fresh local stage with its own Postgres from
`embedded-postgres`. Nothing ran against hub.thaddeus.run or any deployed stage.

The code is `a84919b` on `tha-165-thadhub-usage-limits`. The commit after it
adds this file and changes only README wording and comments in two test files.

## The acceptance run

[`ee/hub/test/e2e/usage.test.ts`](../ee/hub/test/e2e/usage.test.ts) runs every
bullet of section 12 in one run, against one stage:

```bash
export AGENT=1
CI= moon run cli:compile
cd ee/hub && bun --smol test test/e2e/usage.test.ts
```

Like `test/e2e/matrix.test.ts`, it builds a `thaddeus` binary from
`packages/cli/src` in its setup and starts a keyless server from that binary.
Alice and Dave each get a HOME whose key `thaddeus hub login` links through the
device flow. Alice is the admin of `acme`, Dave the admin of `beta`, and Bob a
member of `acme` who only reads, in a browser session. The test changes limits
with `bun scripts/limits.ts`, the command `moonx hub:limits` runs, and checks
storage with `bun scripts/usage-check.ts`, the command `moonx hub:usage-check`
runs. On the keyless server, `alice/large` holds 1,200 files of 300 bytes and 3
of 40,000 bytes.

At the end of each of its 12 tests the run checks two things. For both tenant
objects, `storageCheck` must find the counted total equal to the sum over the
rows, every inline value as long as its recorded size, one R2 object for every
row that points at R2, and no object that no row points at. And Bob's transfer,
in acme's meter and in Bob's own meter, must equal the bytes the test received
for Bob.

In the full suite run at `a84919b` the file passed 12 of 12 tests, with 286
`expect()` calls, in 155.65 s. The quotes below come from that run, except the
text of the two storage refusals, `storage_limit` and `storage_full`. Those
quotes carry the text of `b251c3a`, which the same test asserted as the CLI
printed it on the commit "After the review" names. At `a84919b` they ended in
"ask for a higher limit or roll a repository back" and "; roll a repository back
to make room". Handles and ports are random per run. `<keyless>` stands for the
keyless server's address and `<hub>` for the hub's.

### A migration that crosses the storage limit partway

After its first repository, `acme` stored 136,971 bytes. The test set its
storage limit 64 KiB above that:

```
$ bun scripts/limits.ts acme-60c88e --storage 202507
org       acme-60c88e (org-8e2dd09f0320ba217fa8671563ea35fd64ad)
storage   5 GiB (default) -> 202507 bytes
transfer  50 GiB (default)
```

Then Alice moved `alice/large` in:

```
$ thaddeus hub migrate <keyless> alice/large --to acme-60c88e/large
reading alice/large from <keyless>
opened the migration into acme-60c88e/large
sent evidence part 1 of 2
refused: this organization has reached its storage limit of 202507 bytes; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence (storage_limit)
Run the same command again to pick up where it stopped.
exit 1
```

The first evidence part started under the limit and finished. It took the count
from 136,971 to 3,356,494 bytes, 3,153,987 bytes over the limit. That is one
step's overshoot, under the 17 MiB bound the README states. The second part
started over the limit and was refused.

At the limit, Alice read `/api/tree/acme-60c88e/one` and the 40,000-byte
`assets/big.txt` from `/api/raw` (both 200), and Bob read `docs/guide.md` (200).
Status and rollback worked:

```
$ thaddeus hub status acme-60c88e/large
acme-60c88e/large: receiving evidence since 2026-12-04T13:09:39.285Z
$ thaddeus hub rollback acme-60c88e/large --yes
withdrew acme-60c88e/large from <hub>; the keyless source is the only copy again
```

After the rollback, `storageCheck` counted 3,359,199 bytes in 8,094 records, and
the rows held the same. Of the 5 rows that point at R2, each had its object, and
no object lacked a row. The count did not drop. Rollback deletes the sealed copy
under `trusted/` and keeps the evidence under `migrate/`, and evidence was all
this migration had stored. The reads above added audit records.

The same command, still at the limit, stopped at `prepare` and stored nothing.
The count was the same before and after:

```
$ thaddeus hub migrate <keyless> alice/large --to acme-60c88e/large
reading alice/large from <keyless>
refused: this organization has reached its storage limit of 202507 bytes; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence (storage_limit)
exit 1
```

### The limit raised without a deploy, and the same command finishing

```
$ bun scripts/limits.ts acme-60c88e --storage 1GiB
org       acme-60c88e (org-8e2dd09f0320ba217fa8671563ea35fd64ad)
storage   202507 bytes -> 1 GiB
transfer  50 GiB (default)
```

The test then ran the same command again and, once it printed
`opened the migration`, lowered acme's transfer limit to 1 MiB. The run's next
step was refused:

```
$ thaddeus hub migrate <keyless> alice/large --to acme-60c88e/large
reading alice/large from <keyless>
opened the migration into acme-60c88e/large
refused: this organization has reached its transfer limit of 1 MiB for the last 30 days; wait 29d 11h for the oldest days to leave the window, or ask for a higher limit (transfer_limit)
Run the same command again to pick up where it stopped.
exit 1
```

With `--transfer default`, the same command went on under the consent it had
saved and finished:

```
$ thaddeus hub migrate <keyless> alice/large --to acme-60c88e/large
reading alice/large from <keyless>
opened the migration into acme-60c88e/large
continuing under the consent signed at 2026-12-04T13:10:31.963Z
sent evidence part 1 of 2
sent evidence part 2 of 2
checked the evidence of 1203 files
uploaded 200 of 1203 files
...
uploaded 1203 of 1203 files
built 200 of 1203 patches
...
built 1203 of 1203 patches
verified 500 of 1203 files
verified 1000 of 1203 files
verified 1203 of 1203 files
migrated 1203 files, cut over at version 1
exit 0
```

Alice's raw read of `files/f0.txt` then answered its 300 bytes.

### Two organizations

- While Alice's crossing migration ran and Alice and Bob read, beta's storage
  count (bytes, records and every scope), beta's meter and Dave's meter did not
  change.
- While Dave moved `dave/three` into beta and read `beta/two/big.txt`, acme's
  storage count, acme's meter, Alice's meter and Bob's meter did not change.
- Bob's own meter had rows for acme only, and beta's meter had no row of Bob's.

### A second member

Bob got read on `large` and read its tree and three files: 4 requests and
111,787 bytes as the test received them. Bob's row in acme's meter and Bob's own
meter each grew by exactly that, and Alice's row in acme's meter did not move.
Bob's `/settings/usage` page showed a transfer meter with `data-used` equal to
that meter's total, named acme, and did not contain `alice@hub.test`.

Then the operator set Bob's limit to exactly what Bob had used:

```
$ bun scripts/limits.ts --user bob@hub.test --transfer 111817
user      bob@hub.test
transfer  25 GiB (default) -> 111817 bytes
```

Bob's next raw read was refused, and Alice's read of the same file answered 200:

```
GET /api/raw/acme-60c88e/large/files/f8.txt (Bob)
429, retry-after: 2544545
{"error":"user_transfer_limit","message":"you have reached your transfer limit of 111817 bytes for the last 30 days; wait 29d 11h for the oldest days to leave the window, or ask for a higher limit"}
```

The repository page for the same file sent Bob to `/limit?…which=user…` with
a 307. All of Bob's bytes were from the same UTC day, so they leave the window
at the 30th midnight from now: 2,544,545 seconds, which the message rounds up to
"29d 11h".

### A restart and an eviction

Right after the crossing run, the test read both tenant objects' counts (bytes,
records and every scope) and the reports of five meters: acme's, beta's,
Alice's, Bob's and Dave's. It read them again after `dev.restart()`, which stops
`alchemy dev` and starts it on the same state, and again after evicting both
tenant objects and all five meters through the test hooks. All three readings
were equal. At that point acme stored 3,356,494 bytes in 8,089 records, and
acme's meter counted 3,068,683 bytes. The comparison leaves out the SQLite file
size, which a nonce moves without a counted write, and the seconds to midnight.

### The refusals as the CLI prints them

Each of these is
`thaddeus hub migrate <keyless> alice/one --to acme-60c88e/again`, which printed
`reading alice/one from <keyless>`, then the refusal on stderr, and exited 1.
Each stopped at `prepare`, so the CLI had nothing to resume and printed no
second line.

With Alice's own limit at 1 MiB (`--user alice@hub.test --transfer 1MiB`):

```
refused: you have reached your transfer limit of 1 MiB for the last 30 days; wait 29d 11h for the oldest days to leave the window, or ask for a higher limit (user_transfer_limit)
```

`thaddeus hub status acme-60c88e/one` still exited 0 at that limit.

With acme's transfer limit at 1 MiB:

```
refused: this organization has reached its transfer limit of 1 MiB for the last 30 days; wait 29d 11h for the oldest days to leave the window, or ask for a higher limit (transfer_limit)
```

With the fixed ceiling lowered to 1 byte through `/__test/tenant/:id/ceiling`:

```
refused: this organization holds as much as ThadHub can store for one organization. A rollback frees only a repository's sealed files and patches, not its evidence (storage_full)
```

With acme's storage limit at 1 MiB:

```
refused: this organization has reached its storage limit of 1 MiB; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence (storage_limit)
```

While storage was being sized, after `/__test/tenant/:id/unsize?manual=1`:

```
refused: ThadHub is still counting what this organization stores; try again in a few seconds (usage_sizing)
```

The two refusals that came partway through a run, each followed by the CLI's
"Run the same command again to pick up where it stopped.", are quoted above.

The first run of this test, on `b6e7649` with the test and the meter dump hook
added but not committed, printed two refusals that read wrong next to that line:

```
refused: this organization has reached its transfer limit for the last 30 days (transfer_limit)
Run the same command again to pick up where it stopped.
```

```
refused: this organization has reached its storage limit of 202507 bytes; ask for a higher limit or roll a repository back, then run the command again (storage_limit)
Run the same command again to pick up where it stopped.
```

The first says neither when the limit eases nor what else to do, and the second
says "run the command again" twice. `b8afb1f` changed the hub's messages, not
the CLI. Both transfer refusals now name the limit, the wait that `Retry-After`
gives rounded up to the hour, and asking for a higher limit. The storage refusal
drops its last clause. `test/transfer.test.ts` and `test/storage-limit.test.ts`
assert the new messages exactly, so they fail on the old ones.

At `a84919b` the `storage_full` and `storage_limit` refusals advised rolling a
repository back. As the crossing run showed, a rollback frees only the sealed
copy, since the evidence stays. Rolling back the partial migration above freed
nothing. From `b251c3a` both refusals say so: a rollback frees only a
repository's sealed files and patches, not its evidence.

### An organization sized from rows that had no sizes

The `unsize` hook clears every row's size and the totals, which is the state a
tenant object written before the count opens in. With `?manual=1` the alarm
leaves it alone. `storageUsage` answered `sized: false` and 0 bytes, and the CLI
got the `usage_sizing` refusal above. The hook without `manual` then let the
alarm size the rows on its own, 5,000 rows a slice, a second apart. Before and
after:

```
before  8715827 bytes  22178 records
after   8715827 bytes  22178 records
```

`storageCheck` found the rows holding the same 8,715,827 bytes in 22,178
records. These are the rows of a repository migrated through the CLI, not probe
rows.

### Every count against what the stores hold

At the end, for both organizations, `storageCheck` and the usage-check script,
signed by each admin's linked key:

```
$ bun scripts/usage-check.ts <hub> acme-60c88e --home <alice>
organization  acme-60c88e
sized  yes
counted  8715827 bytes  22178 records
rows  8715827 bytes  22178 records
inline values  7622722 bytes  7622722 bytes counted
rows pointing at R2  12  1093105 bytes counted
objects in R2  12  1093105 bytes
objects no row points at  0  0 bytes
agrees  yes
$ bun scripts/usage-check.ts <hub> beta-f921a0 --home <dave>
organization  beta-f921a0
sized  yes
counted  145421 bytes  109 records
rows  145421 bytes  109 records
inline values  38088 bytes  38088 bytes counted
rows pointing at R2  2  107333 bytes counted
objects in R2  2  107333 bytes
objects no row points at  0  0 bytes
agrees  yes
```

acme's check read its rows in 5 slices of at most 5,000 and its bucket in 1.
Bob's transfer, as the test received it and as both meters count it:

```
test saw    {"requests":8,"received":0,"sent":112015}
acme meter  {"requests":8,"received":0,"sent":112015}
bob meter   {"requests":8,"received":0,"sent":112015}
```

### Beyond section 12

- Sizing a real migrated repository rather than probe rows, compared with
  `storageCheck`: above.
- A check across more than one slice: acme's rows phase took 5 slices. The
  bucket phase took one, since acme had 12 R2 objects.
- After the partial migration was rolled back, the check found no R2 object that
  no row points at.

## A usage meter holds no path

`test/conformance.test.ts` has a new check. Bob, a member of acme with read on
`src/**`, reads two files by API, the tree, and one file page. The test then
reads every row of every table of Bob's meter and of acme's meter, and their
key-value storage, through `UsageMeter.testDump`. It searches them for the
paths, the file names and the file text of the repository, as is and as hex,
base64 and base64url. It first checks that the dump holds the payer it should,
so a dump that read nothing would fail.

```
[meter org] 13 stored rows searched for 96 needles
[meter user] 3 stored rows searched for 96 needles
```

No needle was found.

## Screenshots

These were taken on a local stage by the commits that added them, `93fe54c` and
`b6e7649`, not by this run:

- [`tha-165/org-usage-1440.png`](tha-165/org-usage-1440.png) and
  [`tha-165/org-usage-390.png`](tha-165/org-usage-390.png): an admin's
  `/:org/settings/usage` at 1,440 and 390 pixels wide.
- [`tha-165/my-usage-1440.png`](tha-165/my-usage-1440.png) and
  [`tha-165/my-usage-390.png`](tha-165/my-usage-390.png): a user's
  `/settings/usage`.
- [`tha-165/limit-page.png`](tha-165/limit-page.png): `/limit` for a user over
  their transfer limit.

Their "back in" chips, such as "1.3 GiB back in 13h", come from a meter row
written through the `/__test/meter` hook with the meter's clock moved back 29
days, because a fresh stage has no traffic old enough to leave the window.
`test/usage-pages.test.ts` makes its chip the same way.

## The hub suite

Every hub test file at `a84919b`, one at a time, from `ee/hub`, waiting before
each for 2.3 GB of free memory:

```bash
export AGENT=1
bun --smol test test/<file>
```

| File                          | Pass | Fail | Time |
| ----------------------------- | ---: | ---: | ---: |
| `authorize.test.ts`           |    7 |    0 |  16s |
| `browse.test.ts`              |   31 |    0 |  53s |
| `change-parts.test.ts`        |   11 |    0 |  69s |
| `change-stream.test.ts`       |   22 |    0 |   1s |
| `change-window.test.ts`       |    0 |    2 | 331s |
| `conformance.test.ts`         |   29 |    0 |  40s |
| `db.test.ts`                  |    1 |    0 |  15s |
| `durable-backend.test.ts`     |    8 |    0 |  29s |
| `e2e/browser.test.ts`         |   14 |    0 |  44s |
| `e2e/matrix.test.ts`          |   14 |    0 |  79s |
| `e2e/rename.test.ts`          |    7 |    0 |  42s |
| `e2e/usage-check.test.ts`     |    6 |    0 |  25s |
| `e2e/usage.test.ts`           |   12 |    0 | 156s |
| `health.test.ts`              |    3 |    0 |  60s |
| `kms.test.ts`                 |    5 |    0 |   0s |
| `limits.test.ts`              |    6 |    0 |  19s |
| `link.test.ts`                |   13 |    0 |  34s |
| `migration-recovery.test.ts`  |    9 |    0 |  29s |
| `orgs.test.ts`                |   13 |    0 |  19s |
| `origin.test.ts`              |    7 |    0 |   0s |
| `policy.test.ts`              |    6 |    0 |   0s |
| `prod.test.ts`                |    3 |    0 |  28s |
| `rate-limit.test.ts`          |    3 |    0 |   0s |
| `rename.test.ts`              |   25 |    0 |  46s |
| `repo-pages.test.ts`          |   32 |    0 | 218s |
| `session.test.ts`             |   11 |    0 |  31s |
| `sign-in-limit.test.ts`       |    3 |    0 |  16s |
| `sign-in.test.ts`             |    9 |    0 |  17s |
| `signed-request.test.ts`      |    1 |    0 |   0s |
| `storage-limit.test.ts`       |    6 |    0 |  19s |
| `storage-sizing.test.ts`      |    4 |    0 |  17s |
| `storage-usage.test.ts`       |    7 |    0 |  29s |
| `tenant-id-migration.test.ts` |   10 |    0 |   7s |
| `tenant-id.test.ts`           |    8 |    0 |  19s |
| `tenant-object.test.ts`       |    7 |    0 |  29s |
| `transfer.test.ts`            |   16 |    0 |  48s |
| `trust.test.tsx`              |   22 |    0 |   3s |
| `trusted-routes.test.ts`      |   27 |    0 |  43s |
| `usage-days.test.ts`          |    5 |    0 |  16s |
| `usage-meter.test.ts`         |    6 |    0 |  18s |
| `usage-pages.test.ts`         |   13 |    0 |  22s |
| `web-key.test.ts`             |    6 |    0 |  28s |
| `why.test.ts`                 |   19 |    0 |  29s |
| `with-handles.test.ts`        |   15 |    0 |   0s |

That is 482 tests passed and 2 failed, in one file. 43 of the 44 files passed on
the first pass. `change-window.test.ts` failed both its tests with a 300 s hook
timeout, after `ECONNRESET` on
`POST /__test/seed-patches/…?…&offset=182&limit=50` in its setup, one of the
known flakes on this host. Run alone twice more, it passed 4 of 4 both times, in
166 s and 168 s. During those reruns the working tree held the comment and
README edits of the next commit; `change-window.test.ts` and `src/` were as at
`a84919b`.

## Other checks

All from the repository root with `AGENT=1`:

| Command                              | Result                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------- |
| `moon run root:format root:lint`     | Exit 0. Lint: 70 warnings, 0 errors, none of them on a line this task added |
| `moon run hub:typecheck --force`     | Passed, 2.4 s                                                               |
| `moon run migrate:typecheck --force` | Passed                                                                      |
| `moonx migrate:test`                 | 136 pass, 0 fail, 1,929 `expect()` calls, 8 files                           |

`--force` skips moon's cache, so both typechecks ran on the code as it is.

## Not exercised

- Cloudflare's real 10 GB cap. The fixed ceiling was tested with the hook
  lowering it to 1 byte.
- Sizing on production's existing organizations. Sizing ran here on rows whose
  sizes a hook cleared. I cannot sign in to hub.thaddeus.run, so checking an
  existing organization's page after the deploy stays with the owner.
- The daily alarms firing on their own at 00:00 UTC. `test/usage-days.test.ts`
  runs them through the alarm hooks.
- Many alarms at once against Hyperdrive's five connections. The spread over the
  hour after midnight is not measured.
- The daily copy's failure path, a Postgres write that fails. An object whose
  organization has no row is tested in `test/usage-days.test.ts`.
- A limited request whose meter cannot be reached.
- The bucket phase of a check across more than one slice, which needs more than
  1,000 R2 objects.
- The 17 MiB storage overshoot bound itself. The largest overshoot seen was
  3,153,987 bytes, from one evidence part.
- Passing a transfer limit by the requests in flight. No test sends requests in
  parallel at a limit.
- Anything on a deployed stage, including the deploy of `0004_usage`, the new
  `UsageMeter` class, and a rollback of the Worker past it.
- The three default limits against real usage.

## After the review

A code review of the branch at `27e70b1` found a way for a credential token
alone to spend transfer, IDs in the usage pages' data, and per-request costs.
These commits answer it:

| Commit    | Change                                                                                  |
| --------- | --------------------------------------------------------------------------------------- |
| `cea9e33` | A migration step is charged only to a caller who holds the credential's key             |
| `0ee7ba7` | `/settings/usage` names only the user's own organizations; no IDs in either page's data |
| `1b19718` | One Postgres query for a request's limits, reused by the storing steps                  |
| `7abdffa` | A daily total in each usage meter, so a limit check reads at most 30 rows               |
| `bba3ad4` | The counting stream reads a chunk only when workerd asks for one                        |
| `a9a2d5a` | The `kv_r2` index is made by the first bucket check, not when an object opens           |
| `0bc4a93` | The cancelled-download test is named for what it checks                                 |
| `b251c3a` | The storage refusals say what a rollback frees                                          |
| `bd1aac8` | One byte prints as "1 byte"                                                             |
| `3d258c1` | README and trust boundary updated, and the storage refusals above requoted              |

The last commit that changes code is `bd1aac8`. `3d258c1` changes only docs, and
the commit after it adds this section. Everything below ran on the same host as
above.

### Each fix, before and after

Each new test that can show a fix was run on the code before it and failed, then
on the fix and passed. Commands from `ee/hub` with `bun --smol test <file>`, or
from `packages/authority` with `bun test <file>`.

- **A token alone spent transfer** (`cea9e33`). `test/machine-payer.test.ts`,
  run on `27e70b1` with only the test added: 1 pass, 3 fail. With Alice's token
  and a proof signed by a stranger's key, four requests the Worker refused
  (`open` and `cutover` with a megabyte of bytes that are not a store record,
  `verify` without a limit, `patches` without a read proof) grew Alice's rows,
  and the test failed on the check that they stay as they were. An expired token
  with a proof by her real key and 256 KiB of the same bytes on `open` added 1
  request and 262,144 received bytes to her row in the organization's meter and
  to her own meter (2,101,973 to 2,364,117 in each). With her limit at 1 byte,
  the forged proof and the expired token both got `429 user_transfer_limit`
  instead of the tenant's `403 bad_proof` and `403 expired`. On the fix: 4 pass,
  0 fail. Alice's rows do not move, the requests land under `none`, the answers
  are the same over the limit and under it, and a step signed by her own key is
  still charged to her and still refused at her limit.
  `test/signed-request.test.ts` checks `provenHolder` against a real
  `Authority`: 8 pass. `packages/authority/test/action-proof.test.ts` checks the
  new `checkActionProof` export: 4 pass. Before the fix neither file loaded,
  since neither export existed.
- **IDs and other organizations on the usage pages** (`0ee7ba7`).
  `test/usage-pages.test.ts` before the fix: 12 pass, 5 fail. The serialized
  loader data on `/settings/usage` held `org:<tenant ID>` and the linked key's
  DID as row ids, and the organization's page held `user:<id>` for each member
  and the removed member. An outsider who had read a public repository, and a
  member who had left, saw the organization's handle, the new one after a
  rename. On the fix: 17 pass, 0 fail. Every signed-in page also carries the
  viewer's own user ID in the `_app` layout's `me` object, which is not the
  usage loaders' data; the tests take out that one field before they search the
  page.
- **One query for a request's limits** (`1b19718`). No test can see a query
  count, so it was measured; see "What a request costs".
- **A daily total in each meter** (`7abdffa`). `test/usage-meter.test.ts` with
  the meter as it was before the fix: 6 pass, 2 fail. On the fix: 8 pass. One
  test checks the totals against the rows over three days, with public and
  failed requests left out, and that the alarm deletes a day older than the
  window from both tables. The other drops the totals table, as a meter from
  before it has none, and checks that the meter rebuilds the same totals when it
  opens again.
- **A chunk counted before anyone asked** (`bba3ad4`). Confirmed, but much
  smaller than the review supposed. On a local stage the raw route's 4 MiB file
  reaches the counting stream in 4 KiB chunks, not as one. A raw socket that
  sent `GET /api/raw/…/big.txt` and closed after 50 or 300 ms without reading
  was charged 12,288 bytes with the old stream, in two runs. With a high-water
  mark of 0 the same request was charged 8,192 bytes, in two runs. A request
  closed at once was not counted at all in either version, and in one of the two
  runs with the fix neither was the one closed after 50 ms. HEAD is answered by
  the GET handler, 200 with `content-length: 4194304`, and was counted with 0
  bytes sent before and after. `test/settle.test.ts` checks the stream reads
  nothing from a body until it is read: it failed on the old stream, 1 chunk
  pulled with nobody reading, and passes on the fix. `test/transfer.test.ts`
  adds the raw-socket download and the HEAD request and passed 18 of 18, with
  the streamed change part closed partway among them.
- **The `kv_r2` index** (`a9a2d5a`). `test/durable-backend.test.ts` reads the kv
  table's indexes through a new `indexes` backend probe. Before the fix: 8 pass,
  1 fail, `kv_r2` present right after the object opened. On the fix: 9 pass.
- **The cancelled-download test's name** (`0bc4a93`). Renamed; the file passed
  18 of 18.
- **What a rollback frees** (`b251c3a`). `test/storage-limit.test.ts` asserting
  the new text, on the old code: 5 pass, 1 fail. On the fix: 6 pass.
  `test/e2e/usage.test.ts`, which asserts both storage refusals as the compiled
  CLI prints them: 12 pass.
- **"1 byte"** (`bd1aac8`). The `byte values` tests in `test/limits.test.ts`
  before the fix: 1 pass, 1 fail, `formatBytes(1)` gave "1 bytes". On the fix: 2
  pass; the whole file 6 pass, and `test/transfer.test.ts`, whose refusals name
  a limit of 1 byte, 18 pass.

### What a request costs

A temporary patch, not committed, logged every Postgres query and every Durable
Object call per request in the Worker, and a script read the log after a
member's file page and after a whole migration of a second repository. It ran on
`0ee7ba7`, before the two cost fixes, and on `bd1aac8`. Every request used one
Postgres connection in both.

| Request                                 | Postgres queries, before | after | Durable Object calls, before | after |
| --------------------------------------- | -----------------------: | ----: | ---------------------------: | ----: |
| A member's file page, warm              |                       14 |    13 |                            7 |     7 |
| A member's file page, first             |                       15 |    14 |                            9 |     9 |
| `prepare`                               |                       21 |    19 |                           11 |    11 |
| `open`, `evidence`, `upload`, `patches` |                        5 |     3 |                            5 |     5 |
| `finish`, `missing`, `verify`           |                        4 |     3 |                            5 |     5 |
| `cutover`                               |                        5 |     4 |                            5 |     5 |

A warm file page's 7 calls are two meter checks, `snapshot`, `facts` and `read`
on the tenant object, and two meter adds; the first page in an isolate adds
`did` and `issue` for the web key's credential. Its 13 queries include the
session lookup twice and the membership with its session credential three times,
once per server function the page runs, which this change did not touch. A
migration step's 5 calls are two meter checks, the step, and two meter adds; its
3 queries are the organization by handle, the linked key, and the limits. A
meter check now reads at most 30 rows of daily totals instead of every row of
the window; the call count does not show that.

### The hub suite at 3d258c1

Every hub test file at `3d258c1`, one at a time, from `ee/hub`, waiting before
each for 2.3 GB of available memory:

```bash
export AGENT=1
CI= moon run cli:compile
bun --smol test test/<file>
```

| File                          | Pass | Fail | Time |
| ----------------------------- | ---: | ---: | ---: |
| `authorize.test.ts`           |    7 |    0 |  17s |
| `browse.test.ts`              |   31 |    0 |  53s |
| `change-parts.test.ts`        |   11 |    0 |  70s |
| `change-stream.test.ts`       |   22 |    0 |   1s |
| `change-window.test.ts`       |    4 |    0 | 171s |
| `conformance.test.ts`         |   29 |    0 |  40s |
| `db.test.ts`                  |    1 |    0 |  15s |
| `durable-backend.test.ts`     |    9 |    0 |  29s |
| `e2e/browser.test.ts`         |   14 |    0 |  47s |
| `e2e/matrix.test.ts`          |   14 |    0 |  76s |
| `e2e/rename.test.ts`          |    7 |    0 |  41s |
| `e2e/usage-check.test.ts`     |    6 |    0 |  24s |
| `e2e/usage.test.ts`           |   12 |    0 | 154s |
| `health.test.ts`              |    2 |    1 | 270s |
| `kms.test.ts`                 |    5 |    0 |   0s |
| `limits.test.ts`              |    6 |    0 |  19s |
| `link.test.ts`                |   13 |    0 |  33s |
| `machine-payer.test.ts`       |    4 |    0 |  27s |
| `migration-recovery.test.ts`  |    9 |    0 |  30s |
| `orgs.test.ts`                |   13 |    0 |  22s |
| `origin.test.ts`              |    7 |    0 |   0s |
| `policy.test.ts`              |    6 |    0 |   0s |
| `prod.test.ts`                |    3 |    0 |  30s |
| `rate-limit.test.ts`          |    3 |    0 |   1s |
| `rename.test.ts`              |   25 |    0 |  49s |
| `repo-pages.test.ts`          |   32 |    0 |  67s |
| `session.test.ts`             |   11 |    0 |  33s |
| `settle.test.ts`              |    1 |    0 |   0s |
| `sign-in-limit.test.ts`       |    3 |    0 |  16s |
| `sign-in.test.ts`             |    9 |    0 |  17s |
| `signed-request.test.ts`      |    8 |    0 |   1s |
| `storage-limit.test.ts`       |    6 |    0 |  19s |
| `storage-sizing.test.ts`      |    4 |    0 |  17s |
| `storage-usage.test.ts`       |    7 |    0 |  30s |
| `tenant-id-migration.test.ts` |   10 |    0 |   7s |
| `tenant-id.test.ts`           |    8 |    0 |  20s |
| `tenant-object.test.ts`       |    7 |    0 |  29s |
| `transfer.test.ts`            |   18 |    0 | 204s |
| `trust.test.tsx`              |   22 |    0 |   3s |
| `trusted-routes.test.ts`      |   27 |    0 |  46s |
| `usage-days.test.ts`          |    5 |    0 |  20s |
| `usage-meter.test.ts`         |    8 |    0 |  16s |
| `usage-pages.test.ts`         |   17 |    0 |  23s |
| `web-key.test.ts`             |    6 |    0 |  31s |
| `why.test.ts`                 |   19 |    0 |  32s |
| `with-handles.test.ts`        |   15 |    0 |   1s |

That is 506 tests passed and 1 failed, in one file. 45 of the 46 files passed on
the first pass. `health.test.ts` failed its test without hooks after 241 s with
"alchemy dev did not answer", the start hang known on this host, in the setup
that starts a stage without test hooks. Run alone twice more on the same commit,
it passed 3 of 3 both times, in 53 s and 70 s. The review added 21 tests: the 2
new files `machine-payer.test.ts` and `settle.test.ts`, and new tests in
`signed-request.test.ts`, `usage-pages.test.ts`, `usage-meter.test.ts`,
`transfer.test.ts` and `durable-backend.test.ts`.

### Other checks

All from the repository root with `AGENT=1`, at `3d258c1`:

| Command                                | Result                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `moon run :build`                      | Exit 0, all cached                                                                        |
| `moon run root:format root:lint`       | Exit 0. Lint: 70 warnings, 0 errors, none of them on a line this review's commits changed |
| `moon run hub:typecheck --force`       | Passed                                                                                    |
| `moon run authority:typecheck --force` | Passed                                                                                    |
| `moon run authority:test --force`      | 89 pass, 0 fail, 11 files                                                                 |

### Not exercised after the review

- A request on a deployed stage. Everything above ran on local `alchemy dev`
  stages.
- A replayed migration step. The Worker's check spends no nonce, so a request
  copied off the wire passes it within the 5-minute proof window and is checked
  against its holder's limits. Under the limits, the tenant object refuses it as
  `replayed` and its bytes move to `none`. Over a limit, it gets the
  holder's 429. At the commit this section describes its bytes then counted
  against the holder; since `eb1bbf5` they go to `none`, as the last section
  says. Copying one needs the TLS connection. Resolve, prepare and the usage
  check have no nonce at all, as before. No test sends a replay.
- A revoked credential with a good signature. The Worker cannot see revocation,
  so such a request is checked against the holder's limits and then moves to
  `none` when the tenant object refuses it as `revoked`. No test sends one.
- How chunks reach the counting stream on Cloudflare's runtime in production.
  The 4 KiB chunks and the 12,288 and 8,192 bytes were seen on a local stage
  only.
- A raw download closed before the Worker answers. On the local stage such a
  request was sometimes not counted at all, before and after the fix; whether it
  reached the Worker could not be told from the test.
- The `kv_r2` index built on a large organization's first check. It was built on
  a test object with one row in R2.
- The serialized loader data of the two usage pages on a production build. The
  tests read the HTML `alchemy dev` serves.

## After the fixes: a refused request counts against nobody

Commit `eb1bbf5`, on the same machine. Before it, a request that a transfer
limit refused was recorded against the member it refused. Asking again while
over a limit then pushed the limit further out.

| Command, from `ee/hub`                       | Before the fix                                        | After           |
| -------------------------------------------- | ----------------------------------------------------- | --------------- |
| `bun --smol test test/transfer.test.ts`      | 17 pass, 1 fail: `none` requests stayed 0, expected 1 | 18 pass, 0 fail |
| `bun --smol test test/e2e/usage.test.ts`     | not run                                               | 12 pass, 0 fail |
| `bun --smol test test/machine-payer.test.ts` | not run                                               | 4 pass, 0 fail  |
| `bun --smol test test/usage-pages.test.ts`   | not run                                               | 17 pass, 0 fail |

The acceptance test first failed 5 of its 12 tests after the fix. It had added
the second member's two refused requests to the bytes it expected on his row: 8
requests and 112,014 bytes expected, 6 requests and 111,817 bytes counted. The
test now leaves refused requests out of his total and checks that the
organization's `none` row grew by 2 requests.

This changes one note under "Not exercised after the review". A replayed step
whose holder is over a limit still gets the holder's 429, but its bytes now go
to `none`, not to the holder. No test sends a replay.

`moon run root:format root:lint` exits 0 with 70 warnings and 0 errors, and
`moonx hub:typecheck` passes. The whole hub suite was not run again on this
commit; the four files above are the ones that exercise a transfer refusal.

## After the second review

A second review read only the fix commits. It found one thing to fix and five
smaller ones. Commits `612f299` and `3d2a825`, on the same machine.

| Finding                                                                                             | Test, from `ee/hub`                           | Before the fix                             | After           |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------ | --------------- |
| A proof dated just over 5 minutes ahead named nobody in the Worker and could pass the tenant object | `bun --smol test test/signed-request.test.ts` | 8 pass, 1 fail: the holder was `undefined` | 10 pass, 0 fail |
| A removed member's key got the organization's 429                                                   | `bun --smol test test/machine-payer.test.ts`  | 4 pass, 1 fail: status 429                 | 5 pass, 0 fail  |
| A meter's daily totals went stale after a Worker rollback                                           | `bun --smol test test/usage-meter.test.ts`    | 7 pass, 1 fail: the totals stayed empty    | 8 pass, 0 fail  |

The first run of `machine-payer.test.ts` after the fix timed out in its setup
after 241 s, the known start hang. The second run passed 5 of 5.

Suites rerun on `3d2a825` because they drive the machine routes:

| File           | Pass | Fail |
| -------------- | ---: | ---: |
| transfer       |   18 |    0 |
| trusted-routes |   27 |    0 |
| e2e/usage      |   12 |    0 |
| e2e/matrix     |   14 |    0 |

`moon run root:format root:lint` exits 0 with 70 warnings and 0 errors, and
`moon run hub:typecheck --force` passes. The whole hub suite was not run again
after `3d258c1`.

Left as they are:

- A key linked to no user is still checked against the organization's limit, as
  a worker key is. A member's key that was unlinked keeps that until its
  credential runs out, 12 hours at most, and learns the limit and when it eases.
  Its bytes go to `none`.
- A step the tenant object answers with an exception is charged to nobody, even
  though the caller proved its key. No caller can cause that on demand.
- The future-dated proof was shown with the Worker's check and a real authority
  in a unit test. The gap between the two clocks on a deployed hub was not
  measured.

## After CodeRabbit's review

Commit `33351ca`. Three of its findings were real and are fixed, each with a
test that failed first:

| Finding                                                           | Test, from `ee/hub`                        | Before the fix                                    | After           |
| ----------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------- | --------------- |
| The run that finishes sizing did not copy that day's storage rows | `bun --smol test test/usage-days.test.ts`  | 5 pass, 1 fail: no rows for the day appeared      | 6 pass, 0 fail  |
| Two linked keys with one machine label were summed into one row   | `bun --smol test test/usage-pages.test.ts` | 17 pass, 1 fail: one row, expected two            | 18 pass, 0 fail |
| `hub:limits` took the second of two `--user` flags without a word | `bun --smol test test/limits.test.ts`      | 6 pass, 1 fail: exit 1 for the second user, not 2 | 7 pass, 0 fail  |

Also rerun on `33351ca`: `machine-payer` 5 pass, `storage-sizing` 4 pass,
`e2e/usage-check` 6 pass. `moon run root:format root:lint` exits 0 with 70
warnings and 0 errors, and `moon run hub:typecheck --force` passes.

CI ran the whole hub suite on `9b5da7b`, the commit before these: 512 tests in
46 files, 509 pass, 2 skip, 1 fail. The failure was "a body over the limit is
cut off while it streams in" in `trusted-routes.test.ts`, which expects under
100 one-MiB chunks to be sent and saw 125. It has failed the same way on `main`
and passes locally, 27 of 27 in every run on this branch.

Declined, with the reason on each review thread: retrying a daily copy that
failed, since nothing reads those tables yet and the README says a failed day is
missing; and printing the exact transition when two operators run `hub:limits`
at once.

## What CI showed, and one test it corrected

CI's `hub` job ran the whole hub suite on three commits of this branch. Each run
had failures. None was a failed assertion of the change itself, except one test
that asserted more than is true.

| Commit    | Tests | Pass | Fail | What failed                                                                                                  |
| --------- | ----: | ---: | ---: | ------------------------------------------------------------------------------------------------------------ |
| `9b5da7b` |   512 |  509 |    1 | `trusted-routes`: "a body over the limit is cut off while it streams in" sent 125 chunks, expected under 100 |
| `0d4eecd` |   516 |  512 |    2 | A 30 s teardown hook in `machine-payer`; the second was not looked up before the next push replaced the run  |
| `4cd5431` |   516 |  513 |    1 | A 30 s teardown hook in `authorize`                                                                          |
| `4cd5431` |   516 |  512 |    2 | A 30 s teardown hook in `storage-limit`; "a download closed early is charged far less than the file"         |

The 2 tests skipped in every run are `KMS against AWS` in `kms.test.ts`, which
need live AWS credentials.

The teardown hook is `afterAll`, which stops `alchemy dev` and its Postgres and
has 30 s to do it. It timed out in a different file each time. The same 30 s
hook timeout is in a CI run of another branch from 2026-12-02 (run 46991399492),
before this work, and `main`'s own run for #273 failed on a 600 s hook. I did
not find what makes the stop slow, and I cannot rule out that this change makes
it more likely: the one run with no hook timeout was the first.

The download test was wrong, not the code. It closed a raw connection after half
a second and expected the charge to be under a quarter of the 4 MiB file. On
this machine the reader got 8 to 12 KiB in that time. On the CI runner the whole
file arrived, and the Worker counted all 4,194,304 bytes, which is what it sent.
The test now asserts what holds anywhere: the request is counted once, for at
least what the reader received and at most the file. `transfer.test.ts` passes
18 of 18 here with the corrected test. That a stream cut off partway is counted
partway is still shown by the streamed change test, which closed a 6.2 MB part
after 118,843 bytes, and by `settle.test.ts`.
