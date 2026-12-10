# THA-68 multi-node coordination for the trusted service

**Date:** 2026-12-10 **Status:** Implemented in `@thaddeus.run/authority`
**Issue:** [THA-68](https://linear.app/thaddeus-run/issue/THA-68) (GitHub
[#122](https://github.com/thaddeus-run/thaddeus/issues/122)) **Verification:**
[`docs/tha-68-verification.md`](../../tha-68-verification.md)

## Intent

The trusted service (`Authority`, `KeyCustody`, `Migrator`) kept its decisions
right only inside one process. Its tenant lock ordered landings, revocations,
vetoes and policy changes, and it cached policy, revocations, heads and vetoes
from the moment it opened. A second process over the same backend could not fork
a view or land an attempt twice (THA-67), but it kept accepting a credential
another process had revoked, ignored a veto another process had recorded, and
refused a member another process had just added, until it was restarted.

THA-68 makes the backend the only thing that decides. Each process reads what it
needs from storage at the moment it decides, and its caches only save reads.

| Criterion                                                                                                                                  | Where                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| Linearization and acknowledgment boundaries for save/checkpoint, upload, integration, credential revocation, reviewer veto, budget updates | Sections 3 and 4                         |
| Caches are disposable; durable storage owns concurrency and idempotency                                                                    | Sections 1 and 2                         |
| Independent repositories and workspace streams are sharded, with no global repository lock                                                 | Section 5                                |
| Hot-repository contention, stale reads, retries, separate tenants, process death and lost responses, with tail latency and retry rates     | Section 10 and the verification document |

## Scope

The issue was rewritten under the October 16 redesign for the trusted-service
path, so this work targets `@thaddeus.run/authority` and its callers in
`@thaddeus.run/migrate`. It is a library change. No route calls the authority in
core yet, so the real path is the library driven from real processes over one
backend, as THA-67 and THA-70 verified theirs.

The keyless server (`thaddeus serve`) is not part of it. Its repositories,
delegations, meters, caps and quota journal live in process memory and in
records it overwrites in place, and THA-69's node guard keeps it to one process
per store. Earlier documents said THA-68 would make that server's writes
conditional and let a second server start. That was the issue's scope before the
redesign. The guard stays as it is, and those documents now say so.

Save and checkpoint (THA-153) and budget accounting (THA-116) do not exist in
core yet. Section 3 defines their boundaries so those issues build on the same
rules; nothing here implements them.

Several processes need a backend whose conditional writes are `shared`:
`S3Backend`, or ThadHub's `DurableBackend`. On `FileBackend` the logs below hold
between processes, because a create is a hard link, but a landing's attempt
reservation (`putIf` against a version) and the replay nonce store do not. Run
one process per `FileBackend` directory, as before.

## 1. Storage decides, caches remember

Every record the authority decides from is either immutable or one entry in a
sequential log. A log is a run of keys `…/<12-digit sequence>`, each created
once with `putIfAbsent`. Two rules follow:

- **Appending is the compare-and-swap.** A writer reads to the end of the log
  and creates the next sequence. Of two writers creating the same sequence,
  exactly one succeeds. The loser reads the entry that won, applies it and tries
  the next sequence, up to a bound.
- **Reading forward is cheap.** A process that has read a log to sequence `n`
  learns whether anything changed with one read of `n + 1`. Nothing changed is
  one read that finds no key.

Before every decision the authority reads its tenant's logs forward from what it
has cached. When nothing changed that is two reads, run at the same time.
Dropping every cache costs a reload and changes no decision. A fresh process and
a warm one decide the same way.

## 2. Records

| Record                              | Key                                                     | Kind                           | Written by                     |
| ----------------------------------- | ------------------------------------------------------- | ------------------------------ | ------------------------------ |
| Tenant policy                       | `authority/policy/<tenant>/<version>`                   | log (existing)                 | `createTenant`, `changePolicy` |
| Revocations                         | `authority/revocation/<tenant>/log/<seq>`               | log (new)                      | `revoke`                       |
| Revocations before THA-68           | `authority/revocation/<tenant>/credential/…`, `…/did/…` | immutable, read at open        | older releases only            |
| A view's vetoes and withdrawals     | `authority/vetolog/<view path>/<seq>`                   | log (new)                      | `veto`, `withdrawVeto`         |
| Vetoes, as older releases read them | `authority/veto/<view path>/<id>`, `…/<id>/withdrawn`   | immutable copy                 | `veto`, `withdrawVeto`         |
| A view's history                    | `authority/head/<view path>/<version>`                  | log (existing)                 | `land`, `advance`              |
| Landing attempts                    | `authority/attempt/<view path>/<hash>`                  | one record, `putIf` (existing) | `land`                         |
| Tickets redeemed                    | `authority/ticket/<tenant>/<id>`                        | create once (existing)         | `redeem`                       |
| Approvals and check results         | `authority/evidence/<tenant>/<id>`                      | content-addressed (existing)   | `approve`, `recordCheck`       |
| Audit                               | `authority/audit/<tenant>/<time>-<instance>-<seq>`      | unique per process (existing)  | every call                     |
| Replay nonces                       | the backend's nonce store                               | create once                    | every signed request           |
| Migration state                     | `migrate/…/state/<seq>`                                 | log (existing)                 | `Migrator` steps               |
| Sealed file content                 | `migrate/…/content/…`                                   | create once (existing)         | `Migrator.put`, `putMany`      |

A revocation log entry has the same fields older releases read from a revocation
record (`tenant`, `credential` or `did`, `at`, `by`), plus `seq` and, for a DID,
`through` (section 8). An older release that lists `authority/revocation/`
therefore reads every new revocation too, so rolling back never forgets one.

A veto log entry carries the whole veto or withdrawal. The copy under
`authority/veto/` is written after it, for older releases, and again by any
retry, so a try that logged the veto and lost its answer leaves the copy to the
retry. Readers in this release trust the log and use the copies only for vetoes
recorded before it. A veto with an `attempt` takes its id from the principal,
repository, view and attempt.

## 3. Linearization and acknowledgment boundaries

The linearization point is the one write that makes an operation take effect for
every process. The call returns only after that write has succeeded. Once it
returns, every decision any process starts afterwards sees the operation.

| Operation                   | Linearization point                                                      | Acknowledged when                                    | A retry after a lost answer                                                                                   |
| --------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Landing (`land`)            | creating the head record at the next version                             | the record exists and its audit entry is written     | the same attempt returns the landed record; another request with that attempt gets `attempt_reused`           |
| `advance` (format 1)        | creating the head record                                                 | as above                                             | `stale_head`; the caller reads the head and finds its own revision there                                      |
| Credential revocation       | creating the revocation log entry                                        | the entry exists                                     | writes a second entry; revoking twice changes nothing                                                         |
| Reviewer veto               | creating the veto log entry                                              | the entry exists                                     | with an `attempt`, returns the same veto; without one, records a second veto                                  |
| Veto withdrawal             | creating the withdrawal log entry                                        | the entry exists                                     | finds the veto withdrawn and keeps the first time                                                             |
| Policy change               | creating the next policy version                                         | the version exists                                   | returns that version when it holds the same change by the same admin, also when the change removed that admin |
| Ticket redemption           | creating the ticket record                                               | the record exists                                    | `ticket_used`; the work is queued again under a new ticket                                                    |
| Approval or check result    | creating the evidence record                                             | the record exists                                    | records a second, equal piece of evidence; rules count principals, not records                                |
| Upload (`Migrator.putMany`) | creating each sealed content record                                      | every file in the batch is sealed or already present | reports the files as `present`                                                                                |
| Save (THA-153)              | creating `save/<seq>` in the workspace's stream with the save's retry id | the entry exists                                     | the same retry id at that sequence returns the stored save; another save there gets `conflict`                |
| Checkpoint (THA-153)        | creating the checkpoint record naming the save sequence and revision     | the record exists                                    | the same name and save returns it; another gets `conflict`                                                    |
| Budget update (THA-116)     | `putIf` on the meter record that names the operation id                  | the meter holds the operation                        | finds its operation id in the meter and charges nothing                                                       |

Save, checkpoint and budget update are contracts for those issues. A workspace's
saves are a log like the ones in section 1, one per workspace, so two workspaces
never share a record.

## 4. Gate changes and a landing in flight

A revocation, a veto and a policy change are written to records the landing does
not write. The backend makes no write atomic across two keys, so a landing that
read the gates, then created its record, can commit after a gate change that
would have refused it. No order of reads closes that gap without a shared record
that every landing writes, and that record would serialize every landing in a
tenant.

The authority keeps the gap as small as storage allows and says where it is:

- A landing reads the tenant's logs and the view's veto log forward at its
  start, while it reads its reservation and the head, and notes where it read
  them to in the same tick, before anything else can apply a change to the
  cache. It checks everything, signs its record, then reads the three logs
  forward again. If any position moved, including through another call in the
  same process that read the tenant meanwhile, it starts over, up to eight
  times, then refuses with `conflict`. Only two writes follow the last read: the
  attempt reservation and the head record.
- Inside one process the gap does not exist. Revocations, policy changes and
  tenant creation take the tenant's lock exclusively; landings, advances,
  vetoes, withdrawals and redemptions take it shared. A view's landings,
  advances, vetoes and withdrawals also take that view's lock. So in one process
  a gate change either finishes before a landing reads or waits for it to
  commit, as THA-67's race table says.
- Across processes the boundary is this: a gate change is seen by every gate
  read that starts after its log entry exists. A landing whose last gate read
  finished before then may still commit. Its audit entry names the policy
  version, the revocation sequence and the veto sequence it decided under, so an
  auditor can find it.

Every other refusal holds the same way. A credential revoked on one process is
refused by `authorize`, `recheck`, key custody, evidence and tickets on every
other process from its next call. Before THA-68 that took a restart. A call
already past its read when the revocation is written finishes with what it read,
and the next gate it reaches reads again. `authorize`, for one, reads the
tenant's logs while it consumes the proof's nonce; an `Authorization` it returns
across a revocation is refused by the next `land`, custody call or migrator
step.

The extra reads cost one round trip per landing. With every backend call taking
2 ms and no contention, a landing took 13.2 ms at p50 before THA-68 and takes
14.7 ms now: 8 reads where it made 2, and the same 3 writes.

## 5. Sharding and locks

Across processes nothing is locked. Two landings conflict only when they write
the same view's next version, and a gate change writes its own tenant's log. Two
tenants share no record.

Inside one process the tenant's exclusive lock was the only lock, so every
landing in a tenant waited for the one before it, whatever its repository. Now a
landing holds its tenant's lock shared and its view's lock exclusively. Landings
on different views run at the same time; landings on one view still take turns,
which is what the head's compare-and-swap would enforce anyway. The tenant lock
is taken in the same tick as the call and prefers writers: a revocation waits
for the landings called before it, and landings called after it wait for it.
That keeps THA-67's rule that one process decides in call order.

The migrator already locks per repository, and its writes were already
conditional or content-addressed. It now rechecks authorizations against storage
like everything else.

## 6. Reading what other processes wrote

| Call                     | Reads before deciding                                                  |
| ------------------------ | ---------------------------------------------------------------------- |
| `authorize`              | tenant logs, while consuming the nonce                                 |
| `recheck` (new)          | tenant logs                                                            |
| `issue`                  | tenant logs, while consuming the nonce                                 |
| `revoke`, `changePolicy` | tenant logs while consuming the nonce, then appends                    |
| `redeem`                 | tenant logs                                                            |
| `approve`, `recordCheck` | tenant logs, so the evidence names the current policy version          |
| `veto`, `withdrawVeto`   | tenant logs and the view's veto log, then appends                      |
| `land`, `advance`        | tenant logs, veto log and head chain, then all three again (section 4) |
| `head`, `vetoes`         | head chain or veto log, and tenant logs for veto status                |
| Key custody              | tenant logs, through `recheck`                                         |
| `Migrator` steps         | tenant logs, through `recheck`                                         |

`check(authorization)` and `policy(tenant)` stay synchronous and answer from
what the process last read, because ThadHub and key custody call them where they
cannot wait. Gates that must see other processes call `recheck` first.

Concurrent reads of one tenant's logs in one process share a single read, but
only one that starts after the caller arrived. So a caller never accepts an
answer older than its own call.

## 7. Process death

The authority holds no lease and no lock in storage, so a dead process blocks
nothing. Every write in section 3 is one atomic create or `putIf`, so a process
that dies leaves it whole or absent.

| Died after                                | What is left                 | What happens next                                                            |
| ----------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------- |
| a revocation's log entry                  | the entry, no audit record   | every process refuses the credential; the caller's retry adds an equal entry |
| a veto's log entry, before its older copy | the entry                    | this release's readers see the veto; older releases do not until a retry     |
| a landing's reservation or record         | as in THA-67                 | as in THA-67: the retry lands once or returns the record                     |
| a policy version                          | the version, no audit record | every process uses it; the retry returns it                                  |

## 8. Clocks

A DID revocation revokes every credential issued to or through the DID "so far",
by comparing each credential's `issuedAt` with the revocation's time. Two
processes' clocks disagree a little. If the process that issued a credential ran
ahead of the one that revoked the DID, a credential issued just before the
revocation could carry a later time and survive it.

A DID revocation now records `through`, its own time plus `clockSkewMs` (an
option, 1 s by default, under half the proof window, so a credential dated past
`through` is never from the future on a process whose clock runs behind). It
revokes every credential with `issuedAt` at or before `through`. A process
issuing a credential after it has read such a revocation sets `issuedAt` past
`through`, so a credential issued after the revocation works at once. Such a
credential can be dated past the issuing process's own clock, so a later DID
revocation also reaches past every earlier one in the tenant: its `through` is
the larger of its own time plus `clockSkewMs` and one past the latest earlier
`through`. A revocation by a process whose clock reads earlier than the first
one's still catches every credential issued in between. A credential issued in
the short window where an issuer has not yet read the revocation may be revoked
with the rest. That errs towards refusing.

Expiry compares a credential's `expiresAt` with the deciding process's clock, so
a credential can stay usable up to the clock difference longer on a slow
process.

## 9. Compatibility and rollback

- Revocations written before THA-68 are read when the process opens. New ones go
  to the log, which older releases also read.
- Vetoes written before THA-68 are read from their old keys when a view is first
  loaded. New vetoes are written to the log, then copied to the old keys.
- Head records, attempts, tickets, evidence and audit are unchanged.
- Rolling back to an older release loses nothing: it reads every revocation and
  every veto copy. It loses the cross-process reads, so run one process after a
  rollback.
- An older and a newer release must not run side by side on one backend. The
  older one never reads the logs forward.

## 10. Testing and measurement

In-process tests open several authorities over one backend, which is what
separate processes look like to the backend, and drive each race and fault
deterministically:

- a revocation, policy change and veto on one authority, refused at once on
  another, with no restart;
- each gate change raced against a landing in flight on another authority: the
  landing starts over, or commits with the gate positions in its audit entry;
- lost answers for each write in section 3, from a backend that performs the
  write and then throws;
- many authorities landing on one view, and on separate views and tenants;
- a DID revocation by a process whose clock runs behind the issuer's.

Real processes cover the rest: over one `FileBackend` directory, a warm process
refuses after another process revokes or vetoes, also when the revoking process
was killed right after its write; and over one MinIO prefix,
`bench coordination` runs agents in several processes landing on one hot view,
on separate views and in a second tenant, with revocations and vetoes during the
run, a process killed and restarted, and answers dropped. It checks the history
each run leaves and reports landings, retries and `stale_head` per landing, and
p50, p95, p99 and maximum latency. The verification document records the runs.
The numbers describe one machine on loopback and are not capacity claims.

What the runs show about one hot view is worth saying here. Sixteen agents in
four processes on one view land 25 to 29 times a second, at p50 35 to 40 ms but
p99 near 5 s, and 85% of land calls end in `stale_head`. Landing is optimistic
and nothing orders the losers, so a slow agent can lose many rounds in a row.
That was already true within one process; THA-68 does not change it. A queue in
front of a hot view is THA-98's.
