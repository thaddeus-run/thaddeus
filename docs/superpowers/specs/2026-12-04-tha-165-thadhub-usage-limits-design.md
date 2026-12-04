# ThadHub usage: counts, limits and two usage pages

Design from a planning conversation on 2026-12-04 for
[THA-165](https://linear.app/thaddeus-run/issue/THA-165). Terms in bold on first
use are defined in [CONTEXT.md](../../../CONTEXT.md).
[ADR 0009](../../adr/0009-usage-is-counted-where-the-bytes-move.md) records
where the counts live.

## Why

ThadHub records no usage. The keyless server charges repositories, objects and
bytes to their owner ([repository quotas](../../repository-quotas.md)), and
ThadHub's only limits are on sign-in, link starts, approvals and the size of one
migration request. Account-free use (THA-166) and retiring ams1 (THA-167) both
need counts. Plans, billing and invoices stay in THA-95.

## What ships

1. A count of **storage** per organization and per repository, kept in the
   organization's tenant object.
2. A count of **transfer** per organization, per **member**, per linked key and
   per route group, and of requests per route group.
3. Three **usage limits**: storage per organization, transfer per organization,
   transfer per **user**. An operator changes one without a deploy.
4. A fixed ceiling that stops writes before a tenant object's SQLite storage is
   full.
5. `/:org/settings/usage` for an organization's admins and `/settings/usage` for
   every user.
6. A daily copy of the totals in Postgres.
7. A check that compares each count with what the stores hold, and a
   verification record.

## Two departures from the issue

- The issue asks for "a transfer limit per member". The limit belongs to the
  user: everything a user transfers counts against one limit, in every
  organization they belong to and in other organizations' public repositories.
  The organization's page still lists transfer per member, without a limit per
  member.
- The issue puts a non-admin's numbers "in the organization's settings". A
  member who is not an admin gets the 404 the other settings pages give them,
  and sees their own numbers on `/settings/usage`.

## Decisions

| Topic                 | Decision                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storage counts        | Every record the tenant object holds, in SQLite or R2, by the bytes of the stored value. Keys and SQLite page overhead are not counted.                           |
| Storage per scope     | A repository is the sum of its `trusted/` and `migrate/` records. Everything else is the organization's own records. The limit applies to the total.              |
| Withdrawn repository  | Its evidence stays stored, so its row stays, marked withdrawn.                                                                                                    |
| Transfer counts       | Bytes of request bodies the hub read and of response bodies it sent, on requests under an organization. Static assets never reach the Worker and are not counted. |
| Transfer window       | The current UTC day and the 29 before it. Usage leaves the window at 00:00 UTC.                                                                                   |
| Public reads          | Reads signed by the public reader are counted on a "Public reads" line. They count against no organization limit.                                                 |
| Signed-in outsider    | Reads another organization's public repository through the public reader. Their bytes go on that organization's "Public reads" line and against their own limit.  |
| Visitor               | No byte limit. The existing 120 requests a minute per address and 600 per organization stay the only bound, about 9.6 GiB a minute per organization at worst.     |
| Failed authentication | Counted as a request in its route group. Its bytes count against no limit.                                                                                        |
| Keys with no user     | A worker key's bytes go on an "Other keys" line, against the organization's limit and no user's.                                                                  |
| Defaults              | Storage 5 GiB. Transfer 50 GiB per organization and 25 GiB per user, per 30 days. There is no unlimited value.                                                    |
| Removed members       | Their bytes stay in the window and in the organization's total. The page lists them as "removed member" or "removed key".                                         |

The three defaults are guesses with no data behind them.

## 1. Storage count

`DurableBackend` is the only code that writes a tenant object's records. Its
`kv` table gets a column `n`, the byte length of the stored value, and the
object gets a `usage` table with one row per scope: bytes and records.

- `put`, `putIfAbsent` and `delete` change the row and the scope's totals in one
  synchronous transaction. A Durable Object commits such a step whole, so an
  eviction between the two cannot happen.
- A value over 32 KiB is written to R2 before its row, as today. Its `n` is the
  length of the bytes sent to R2.
- The scope comes from the key. A key under `trusted/<tenant>/<digest>/` or
  `migrate/<tenant>/<digest>/` belongs to the repository with that digest, and
  any other key to `org`. `@thaddeus.run/migrate` exports `repositoryKey(name)`,
  the digest it already computes, so the Worker can put a name on each row. That
  export is the one change outside `ee/hub`.
- The replay nonce table is not part of `kv` and is not counted. Its rows are a
  few dozen bytes each and expire. They do count toward `sql.databaseSize`,
  which the fixed ceiling reads.
- `TenantObject.storageUsage()` answers the totals, the rows per scope, whether
  sizing is done, and `sql.databaseSize`.

## 2. Existing organizations

Organizations on production hold rows with no `n`. A tenant object sizes them
itself, without a second migration:

- An object that is not sized scans `kv` in key order. The cursor is stored
  between slices, so an eviction mid-scan resumes where the last slice ended,
  and a scan with no cursor starts at the first key.
- When the object opens, it clears its totals and its cursor, and so scans again
  from the first key, in two cases: a finished count has a row with no `n`, or a
  scan in progress has such a row at or before its cursor. Either means a Worker
  from before the count wrote a row the totals do not cover.
- One slice covers at most 5,000 rows or 200 R2 rows. An inline row's size is
  `length(v)`. An R2 row's size comes from `head` on its object.
- A slice runs in the object's alarm, which arms itself again in one second
  until the scan ends and then writes `sized`.
- A write that arrives during the scan sets `n` on its row. It changes the
  totals only when its key is at or before the cursor, because the scan adds
  every later key itself.
- Until `sized` is written, the five writing steps answer 503 `usage_sizing`
  with `Retry-After: 5`. Reads are not affected.

A Worker from before this change writes rows without `n`. If the Worker is
rolled back and deployed again, the next open finds such rows and sizes again
from the start, so a row it wrote or replaced is not counted twice. A row it
only deleted leaves nothing to find, and the count stays too high by that row's
bytes. `hub:usage-check` shows the difference, and its `--recount` flag clears
the totals and sizes again (section 10).

Transfer has no past to recover. Both pages say "counted since" with the date of
the meter's first request.

## 3. Fixed ceiling

Cloudflare caps a SQLite Durable Object at 10 GB (10,000,000,000 bytes), and its
limits page, read on 2026-12-04, names no way to raise it. At the cap writes
fail with `SQLITE_FULL`, and every authorized read writes a nonce and an audit
record.

The tenant object refuses the five writing steps with `storage_full` once
`sql.databaseSize` is 8,000,000,000 or more, whatever storage limit the
organization has. The 2 GB left are for audit records and nonces, so reads keep
working. No operator setting raises this.
[THA-171](https://linear.app/thaddeus-run/issue/THA-171) tracks storing more
than one object holds.

## 4. Transfer count

A new Durable Object class, `UsageMeter`, SQLite-backed. One object is named
`org|<tenant ID>` and one `user|<user ID>`. Its table holds one row per UTC day,
payer, key and route group: bytes received, bytes sent, requests.

| Meter        | Payer (`who`)                            |
| ------------ | ---------------------------------------- |
| Organization | `user:<id>`, `public`, `other` or `none` |
| User         | `org:<tenant ID>`                        |

`key` is a linked key's DID, or `web` for a browser. `none` holds requests that
failed authentication.

- `check(limit)` sums the window, leaving out `public` and `none`, and answers
  whether the sum is under the limit, the sum, and `retryAfter`: the seconds
  until the first 00:00 UTC at which the days still in the window sum to under
  the limit.
- `add(entry)` adds one request to today's row.
- `report()` answers the window grouped for the pages, and the bytes that leave
  at the next midnight.
- Rows older than 30 days are deleted by the object's alarm.

### Where a request is charged

Server code calls `charge()` once it knows the organization and who is asking.
The first call in a request checks the limits and remembers the payer. Later
calls in the same request do nothing.

| Caller                                    | Organization meter | User meter | Limits checked     |
| ----------------------------------------- | ------------------ | ---------- | ------------------ |
| Member reading a repository               | `user:<id>`        | yes        | organization, user |
| Signed-in outsider reading a public one   | `public`           | yes        | user               |
| Visitor reading a public one              | `public`           | no         | none               |
| Linked key on a migration step            | `user:<id>`        | yes        | organization, user |
| Linked key on resolve or issue            | `user:<id>`        | yes        | none               |
| Worker key                                | `other`            | no         | organization       |
| Settings page or organization API         | `user:<id>`        | yes        | none               |
| Machine request that fails authentication | `none`             | no         | none               |
| Admin's linked key on usage-check         | `user:<id>`        | yes        | none               |

`worker.ts` wraps the response body in a counting stream. When the body ends, it
adds the request to the meters with `ctx.waitUntil`. Bytes received are the
bytes `boundedBody` read, so a chunked body with no `Content-Length` is counted
too.

On a migration step the payer is the user behind the key the credential names. A
token is not a secret: it does nothing without its holder's key. So the Worker
charges and limit-checks a step only after it has checked, without spending the
nonce, that the token is this service's, live and for this organization, and
that its subject signed the proof over this exact request. A request the Worker
refuses before that, such as a malformed body, is recorded under `none`. So is
one the tenant object then refuses for its proof or credential.

A request a transfer limit refuses is recorded under `none` as well. Asking
again while over a limit must not push the limit further out.

A visitor's request for a repository that is not public is not counted. The hub
answers it 401 without resolving the handle, and counting it would need that
lookup.

### Route groups

| Group     | Requests                                                                      |
| --------- | ----------------------------------------------------------------------------- |
| `read`    | Repository pages and `/api/tree`, `/api/versions`, `/api/changes`, `/api/why` |
| `raw`     | `/api/raw`                                                                    |
| `migrate` | `/api/trusted/:org/:repo/migrate/:step`                                       |
| `machine` | `/api/trusted/:org/resolve` and `/issue`                                      |
| `manage`  | Organization settings pages and `/api/orgs/:org/…`                            |

Sign-in, linking and `/settings/…` belong to no organization and are not
counted.

## 5. Limits and the operator

Two tables in Postgres, both additive:

- `organization_limit (org, storage_bytes, transfer_bytes)`
- `user_limit (user_id, transfer_bytes)`

A missing row or a null column means the default in `src/server/limits.ts`. The
Worker reads the row in the request that needs it, uncached, so a change applies
to the next request.

`moonx hub:limits` reads and writes them with the `HUB_DB_*` variables and
prints the values before and after:

```bash
moonx hub:limits -- acme
moonx hub:limits -- acme --storage 20GiB --transfer 100GiB
moonx hub:limits -- --user ada@example.com --transfer 50GiB
moonx hub:limits -- acme --storage default
```

A value is a positive whole number of bytes, or a number with `MiB` or `GiB`.
There is no operator page and no operator role.

## 6. What each limit refuses

| Case                                       | Status | Code                  | `Retry-After`                     |
| ------------------------------------------ | ------ | --------------------- | --------------------------------- |
| Organization at or over its storage limit  | 403    | `storage_limit`       | none                              |
| Tenant object at the fixed ceiling         | 403    | `storage_full`        | none                              |
| Organization at or over its transfer limit | 429    | `transfer_limit`      | seconds until enough days age out |
| User at or over their transfer limit       | 429    | `user_transfer_limit` | the same                          |
| Existing rows still being sized            | 503    | `usage_sizing`        | 5                                 |

**Storage.** The tenant object checks when a step starts, after it has
authorized the request, so a caller without a credential learns nothing. It
refuses `prepare`, `open`, `evidence`, `upload` and `patches`. It never refuses
a read, `status`, `missing`, `finish`, `verify`, `cutover` or `rollback`. A step
that starts under the limit finishes, so the organization can pass its limit by
one step's writes, at most 17 MiB for `evidence` and `upload`. Writes a read
causes (audit records, the why index, line counts) are counted and never
refused.

**Transfer.** The limits refuse repository reads on the pages and the web API,
and every migration step except `rollback` and `status`. They never refuse
`rollback`, `status`, resolve, issue, sign-in, linking, or any settings page.
The check runs when a request starts and its bytes are added when its response
ends, so a limit can be passed by the bytes of the requests in flight when it is
reached.

On a repository page, a member or a reader of a public repository who is over a
limit sees a page that names the limit and when it eases, not the shared 404.

**No limit blocks export or `thaddeus hub rollback`.** The hub has no export
route today. The README says that whoever adds one must leave it out of every
limit.

**A counter that cannot be reached.** A limited route fails the request, as the
sign-in limiter does. An exempt route goes ahead uncounted and logs it.

## 7. Pages

Both pages show one meter per limit, after the layout the owner supplied: the
limit's name, a large "N% left", a bar, and a chip.

- Storage has no chip, since it never resets.
- A transfer meter's chip shows what comes back at the next 00:00 UTC, such as
  "1.2 GiB back in 9h". It is hidden when nothing leaves that night.
- No pace marker and no chart over time.

`/:org/settings/usage`, for admins, 404 for anyone else:

- Storage meter. A table with a row per repository (name, bytes, records,
  withdrawn or not) and a row for the organization's own records.
- Transfer meter. A table with a row per member and their keys, a "Public reads"
  row and an "Other keys" row, each with bytes received and sent.
- Requests per route group.
- "Counted since" and, while sizing runs, a line that says storage is still
  being counted.

`/settings/usage`, for the signed-in user:

- Transfer meter against the user's limit.
- A table by organization and a table by linked key, with the web key as
  "browser".
- An organization is named only while the user is a member of it. Any other is
  "another organization", so nobody outside an organization learns its handle
  after a rename. The usage data carries no tenant ID, no user ID and no key
  DID. Every signed-in page already carries the viewer's own user ID in the
  layout's session data, and that is unchanged.

An admin sees a member's name or email and machine labels, as the members page
already shows them.

## 8. Daily copy

Two more additive tables:

- `usage_storage_day (org, day, scope, bytes, records)`
- `usage_transfer_day (org, day, who, received, sent, requests)`

The tenant object's alarm writes the storage rows once a day, and the
organization meter's alarm writes yesterday's transfer rows. Each upserts, so a
repeat is harmless. Alarms are spread over the hour after 00:00 UTC by a hash of
the object's name, because Hyperdrive has five connections. The same alarm
deletes the organization's rows older than 400 days. Nothing in this change
reads these tables.

## 9. How far a count may lag

| Count                   | Lag                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Storage, rows in SQLite | None. The count changes in the transaction that changes the row.                                                     |
| Storage, objects in R2  | An object no row points at is not counted. `hub:usage-check` reports it.                                             |
| Transfer                | A request's bytes are added when its response ends. If the Worker dies first, they are lost. Nothing is added twice. |
| Organization and user   | The two meters can differ by one request's bytes when one of the two adds fails.                                     |
| Daily copy in Postgres  | At most one day and one hour.                                                                                        |

## 10. Checking the counts

`TenantObject.storageCheck()` runs in bounded slices and reports four numbers
beside the counted totals: the sum of `n` over all rows, the sum of the real
lengths of inline values, the bytes R2 lists under the tenant's prefix, and the
objects in R2 that no row points at. It deletes nothing. With `--recount` the
tenant object clears its totals and sizes its rows again from their stored
sizes, which is the repair for a count that drifted.

`moonx hub:usage-check -- <hub origin> <handle>` calls it through a signed
machine route, `POST /api/trusted/:org/usage-check`, as resolve is signed. The
key must be linked to an admin of the organization. That is a consequence of
having no operator role: an operator checks an organization they administer, or
asks its admin to run the command.

## 11. Deploy and rollback

- Migration `0004_usage` adds four tables and changes none, so the Worker from
  before it keeps working.
- The deploy adds the `UsageMeter` class and the `USAGE` binding.
- A rollback of the Worker leaves the tables, the meters and the `n` column
  unused. Section 2 covers the rows it writes meanwhile.

## 12. Verification

Recorded in `docs/tha-165-verification.md`, from a local `alchemy dev` stage. I
cannot sign in to hub.thaddeus.run, so the check of a production organization's
page stays with the owner.

- A migration that crosses the storage limit partway: the step that starts over
  the limit gets 403 `storage_limit`, reads of an earlier repository still
  answer, `thaddeus hub rollback` works, and after `hub:limits` raises the limit
  the same command finishes.
- Two organizations: neither count moves when the other writes or reads.
- A second member: their transfer is on their own row and their own page, and
  their limit refuses them while the first member reads on.
- A restart between writes, and an eviction of the tenant object and of both
  meters: every count is the same after as before.
- After each scenario, `storageCheck` agrees with the counted totals and the
  meters agree with bytes summed from the test's own requests.
- The refusals as the CLI prints them, from `thaddeus hub migrate` against the
  running hub.
- An organization whose rows were written before the counts existed is sized,
  and its total equals `storageCheck`'s.

## Non-goals

- Plans, prices and invoices (THA-95).
- What a visitor without a session may transfer (THA-166).
- Storing more than one tenant object holds (THA-171).
- A chart over time, an operator page or an operator role.
- Deleting R2 objects that no row points at.
- Counting static assets, sign-in or linking.
