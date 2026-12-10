# THA-67 atomic, policy-authorized shared-head advancement

**Date:** 2026-12-09 **Status:** Implemented in `@thaddeus.run/authority`
**Issue:** [THA-67](https://linear.app/thaddeus-run/issue/THA-67) (GitHub
[#121](https://github.com/thaddeus-run/thaddeus/issues/121)) **Verification:**
[`docs/tha-67-verification.md`](../../tha-67-verification.md)

## Intent

THA-150 gave the trusted service `Authority.advance`: an integrate credential
moves a view's history and the service signs the record, so no owner has to be
online for each landing. Three things were missing for an integration service
that lands under contention. A caller whose answer was lost had no safe way to
retry. Nothing tied a landing to the approvals and checks it relied on. And no
reviewer could stop a landing. THA-67 adds `Authority.land`, which does all
three, and a second head record format to hold the result.

| Criterion                                                                                                                               | Where                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Versioned compare-and-swap, idempotent retries and auditable service authority, without an offline owner signature for each new landing | `Authority.land`, `LandInput.base` and `attempt`, the attempt reservation; sections 1 to 3           |
| Checks and approvals bound to exact candidate content and policy versions, revalidated when the base changes                            | `Authority.approve`, `recordCheck`, `EvidenceRecord`, the policy's `landing` rules; sections 4 and 5 |
| Landing raced with revocation, vetoes, concurrent landings and process death                                                            | `Authority.veto`, the tenant lock, the tests in section 7                                            |
| Old signed history still verifies through a versioned migration, with no existing signature reinterpreted                               | head record format 2 beside format 1; section 9                                                      |

## Non-goals

- HTTP routes and ThadHub wiring. The hosted product is separate work. The
  shipped server stays keyless, and ThadHub keeps calling `advance` through the
  migrator, which still writes format 1.
- Linearizing revocations and vetoes with landings across processes. One
  authority owns a tenant: one process, or one ThadHub Durable Object. Across
  processes this design guarantees no fork and no second landing of an attempt,
  and nothing more. THA-83 owns revocation across nodes and THA-68 multi-node
  coordination.
- Path-sensitive integration rules and reviewer roles (THA-97), the review and
  integration queue (THA-98) and integration agents (THA-155). The rules here
  count approvals and name checks per view, which is the least those items can
  build on.
- Actor signatures on approvals and checks. ADR 0006 allows them; nothing needs
  them yet.

## 1. A landing is a compare-and-swap on the view

A view's history is a chain of head records, one per version, each created at
`authority/head/<tenant>/<repo>/<view>/<version>` with `putIfAbsent`. The key is
fixed by the version, so of two writers creating the same version exactly one
succeeds. That create is the compare-and-swap. A landing names its base, the id
of the record it was built on, or null for an empty view:

1. The authority reads the view's head: its cached head, then forward from that
   version until a version is missing. Its cache can be behind, because another
   authority over the same backend landed, or because a create succeeded but its
   answer was lost. A base that is not the head gets `stale_head`.
2. The new record goes at the head's version plus one, with `previous` set to
   the base.
3. If the create finds the version taken, the landing lost a race and gets
   `stale_head`, unless the record there is its own attempt (section 2).

The base is an id, not a version number, so a landing can never commit onto a
different record that happens to hold the same version after a restore.
`advance` keeps its `expectedVersion` and reads forward only when the cached
head does not match it. `land` always reads forward, because a cache that
happens to match the base can still hide this attempt's own landing (section 2).
That costs one extra read per landing.

The loser of a race rebuilds its candidate on the new head. Its evidence names
the old base, so it records approvals and checks again (section 4).

## 2. Attempts and retries

A caller cannot always tell whether a landing happened. The connection can drop
after the record was written. `LandInput.attempt` is the caller's identifier for
one landing, unique per principal and view. The rule is that an attempt lands at
most once, and a retry of exactly the same request gets the landed record back.

The authority keeps a reservation per attempt at
`authority/attempt/<tenant>/<repo>/<view>/<hash of principal and attempt>`. It
holds the version the attempt is landing at. A landing:

1. Reads the reservation with its backend version (`getVersioned`).
2. Reads the head as in section 1.
3. If the reservation names a version at or below the head, reads the record
   there. If it is this principal's landing of this attempt, the landing has
   happened. The authority returns that record when the request matches it
   exactly (view, base, revision, changed paths and cited evidence), and refuses
   with `attempt_reused` otherwise. When nothing was found and the head has
   moved past the base, it reads the reservation again and repeats this step
   with that read, because another try may have landed between steps 1 and 2. It
   never writes with the second read.
4. Checks the base, vetoes, evidence and rules.
5. Writes the reservation with `putIf` against the version it read in step 1, or
   `{ absent: true }` when there was none. A `conflict` means another try of the
   same attempt moved the reservation in between, and the caller gets `conflict`
   and retries.
6. Creates the record. If the version is taken, it reads the record there and
   returns it when it is this attempt's (another try won the create), or refuses
   with `stale_head`.

The reservation is written before the record, so wherever an attempt has landed,
its reservation names that version. The reservation is read before the head, and
the head only grows, so the version a try reserves is never below the one it
read: a stale try cannot move an attempt's reservation down and hide its
landing. The second read in step 3 finds a landing that finished between steps 1
and 2. Two tries of one attempt can only race for the same version, and the
create settles that. A try whose reservation changed under it stops at step 5.

A retry that names a newer base, for example after reading the head and seeing
someone else's record on top, still finds its own landing through the
reservation and gets `attempt_reused`, not a second landing. A retry is expected
to repeat its request exactly.

Attempts are scoped to their principal. Two integrators cannot collide on an
attempt name, and one cannot block another by guessing its attempt names.

Landing needs a backend with conditional writes (`hasConditionalWrites`).
`MemoryBackend`, `FileBackend`, `S3Backend` and ThadHub's `DurableBackend` all
have them. `land` throws a `TypeError` on a backend without them.

## 3. Service authority and audit

Landing needs an `integrate` authorization that reaches every changed path, and
at least one changed path: an empty `changedPaths` is `malformed`, as an empty
candidate is when recording evidence. The service signs the record, and
`requestedBy` names the credential it came from, as in format 1. No owner
signature is involved. `actorClaims` stay optional signatures by actors over the
head content, with the same content tuple and domain as format 1.

Every landing that reaches the gate is audited as `history.land`, whether it
lands or is refused with an `AuthorityError`. Malformed input and an
authorization of the wrong scope are refused before the gate, as `advance`
refuses them, and leave no audit entry. A successful landing's detail names the
view, version, revision and attempt. A process that dies after creating the
record and before writing the audit leaves the record without an audit entry.
The record is itself the service's signed account of the landing, and the retry
that finds it writes the audit entry (section 8).

Recording evidence is audited as `evidence.record`, a veto as `veto.record` and
a withdrawal as `veto.withdraw`.

## 4. Evidence: approvals and checks

A candidate is what a landing would land: the view, the base id, the exact
revision and the paths it changes against the base.

- `approve(authorization, candidate)` needs a `review` authorization that
  reaches every changed path.
- `recordCheck(authorization, candidate, { name, outcome })` needs an `execute`
  authorization that reaches every changed path. The outcome is `pass` or
  `fail`.

Each returns an `EvidenceRecord` that names the candidate, the tenant and
repository, the current policy version, who recorded it (`requestedBy` and the
credential's issue time) and, for a check, its name and outcome. The service
signs it under `thaddeus.authority.evidence.v1`, and its id is the hash of the
signed bytes. It is stored at `authority/evidence/<tenant>/<id>`.

A landing cites evidence by id. For each one the authority checks, and refuses
with `stale_evidence` when any fails:

- the repository and view are the landing's;
- the base is the landing's base, so evidence from before the head moved does
  not count;
- the revision and the set of changed paths are the landing's;
- the policy version is the current one;
- the credential that recorded it has not been revoked since.

An id the tenant has no record for, or a record that fails its signature, id or
place in storage, is `invalid_claim`. A cited `fail` refuses the landing with
`requirements_unmet`.

The record that lands lists every cited id, sorted, in its signed `evidence`
field. A reader can fetch each record with `Authority.evidence` and check it
against the head.

Recording evidence takes no lock. A landing re-checks everything about each
record when it cites it, so evidence recorded during a revocation or a policy
change cannot slip through.

**Why bind to the policy version.** The policy decides who may approve and what
a view needs. Evidence gathered under one version answered that version's rules.
When the policy changes, the integration service records the evidence again, as
it does when the base moves. This is strict: adding a member to the tenant also
invalidates pending evidence. THA-97 can define a finer validity rule once rules
are path-sensitive.

**Why expiry does not invalidate evidence.** An approval was valid when
recorded, and a human session ending eight hours later says nothing against it.
Revocation does: it says the key or the person is no longer trusted.

## 5. Landing rules

A tenant policy may carry `landing` rules, one per repository and view:

```ts
{ repo: 'app', view: 'main', approvals: 2, checks: ['test', 'lint'] }
```

A landing on that view needs approvals from at least `approvals` distinct
principals, not counting the principal landing, and a cited passing check for
every name in `checks`. A view without a rule needs nothing. A policy without
rules leaves `landing` out entirely, so it encodes and signs as it did before
rules existed.

`advance` passes the same gate with no evidence. A view whose rule asks for
anything refuses `advance` with `requirements_unmet`. That keeps `advance` from
becoming a way around the rules.

## 6. Vetoes

`veto(authorization, { view, reason })` needs a `review` authorization. The veto
covers that authorization's paths less its `except`, and it refuses every
landing on the view that changes a path it reaches, with `vetoed`. `advance` is
refused the same way.

A veto stands until one of these happens:

- the principal who recorded it withdraws it with `withdrawVeto`, under any live
  `review` authorization in the repository;
- the credential that recorded it is revoked, directly or through its DID;
- the policy stops granting that principal review over the vetoed paths.

The last two make it `lapsed`, not deleted, and `vetoes(tenant, repo, view)`
reports each veto as `standing`, `withdrawn` or `lapsed`. An admin who needs to
lift someone else's veto revokes or narrows that reviewer. The credential
expiring does not lift a veto, so a reviewer's objection outlives their session.

Vetoes are stored at `authority/veto/<tenant>/<repo>/<view>/<id>`, with a
withdrawal at `<id>/withdrawn`, and loaded per view on first use.

## 7. Races

Landings, `advance`, vetoes, withdrawals, revocations, policy changes and ticket
redemptions for a tenant run one at a time inside the authority, in call order.
That gives each pair a clear outcome:

| Race                             | Called first wins                          | Called second loses                                                |
| -------------------------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| Landing, then integrator revoked | The record lands and names the credential. | The revocation returns after it. Later landings are refused.       |
| Integrator revoked, then landing | The revocation holds.                      | `revoked`. Nothing is stored.                                      |
| Approver revoked, then landing   | The approval no longer counts.             | `stale_evidence`.                                                  |
| Landing, then approver revoked   | The record lands, citing the approval.     | The revocation applies to later landings.                          |
| Policy change, then landing      | Evidence names the old version.            | `stale_evidence`.                                                  |
| Veto, then landing               | The veto stands.                           | `vetoed` when a changed path is covered.                           |
| Landing, then veto               | The record stays.                          | The veto stands for every later landing.                           |
| Two landings from one base       | The first create wins.                     | `stale_head`, then rebuild, record evidence again, land.           |
| Two tries of one attempt         | One record.                                | The same record back, or `conflict` and a retry that gets it back. |

Two authorities over one backend with conditional writes atomic between them,
such as one `shared` backend, still cannot fork a view or land an attempt twice:
the version create and the reservation's `putIf` are atomic between them. They
can disagree about revocations and vetoes until they reopen, which is the limit
THA-83 and THA-68 remove. THA-68 has since made every authority read revocations
and vetoes forward before it lands; its
[design](2026-12-10-tha-68-multi-node-coordination-design.md), section 4, says
what overlap remains.

Two processes over one `FileBackend` directory cannot fork a view either,
because the version create is a hard link. But `FileBackend`'s `putIf` against a
version is atomic only within one process, so two processes retrying one attempt
with different bases could each move its reservation. One attempt landing twice
is then possible in principle. Run one process per directory, as `FileBackend`
requires.

## 8. Process death

Nothing a landing holds outlives it. There is no lease or lock in storage, so a
dead process cannot block a view. What it can leave:

| Died after                   | Left in storage                    | What the retry of the same attempt does                                                                    |
| ---------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Reading, before reserving    | Nothing                            | Lands normally.                                                                                            |
| Reserving, before the record | A reservation for version N        | Lands at N if the base is still the head. If another landing took N, it lands on top of that once rebuilt. |
| Creating the record          | The record, without an audit entry | Finds the record through the reservation, returns it and writes the audit entry.                           |

The verification document records the last two with a process killed by SIGKILL
at that point.

## 9. Format 2 and the history before it

Format 1 records keep their meaning. Format 2 is a new format beside them, not a
reinterpretation:

- Format 1 (`v: 1`) is signed under `thaddeus.authority.head.v1` and has no
  attempt and no evidence. `advance` still writes it byte for byte as before.
- Format 2 (`v: 2`) is signed under `thaddeus.authority.head.v2` over everything
  format 1 signs plus `attempt` and the sorted `evidence` ids.
- `verifyHeadRecord` checks each record under its own format. A format 1 record
  that carries `attempt` or `evidence` is refused with `invalid_claim`, so
  nobody can add evidence to a record whose signature never covered it.
  Relabelling it as format 2 fails the signature.
- A chain may hold format 1 records followed by format 2 records. `previous`
  links them as before, and `head`, `headAt` and the migrator read both.

`ServiceHeadRecord` is now the union
`ServiceHeadRecordV1 | ServiceHeadRecordV2`. Code that reads only the shared
fields, as the migrator and ThadHub's why page do, needs no change.

The test fixture `packages/authority/test/fixtures/v1-chain.json` is a tenant
and a two-record chain written by the code before this change. The format tests
load it unchanged, verify it, land on top of it and check that no byte of it
moved.

Owner-signed head records from the keyless server (`@thaddeus.run/log`) are
untouched. THA-151 already keeps them as migration evidence.

**Rollback.** The change adds keys and never rewrites one. An older library
reads format 1 chains as before. It refuses a chain whose head is format 2,
because its `verifyHeadRecord` knows only `v: 1`. ThadHub writes no format 2
records, since it does not call `land`, so rolling ThadHub back is safe. A host
that adopts `land` must not roll back below this version once a format 2 record
exists. Rules and vetoes in a policy or a store are ignored by an older library,
which would let a landing through that this version refuses.

## 10. Limits

- One authority owns a tenant. See the non-goals and section 7.
- Two processes over one `FileBackend` root are outside that backend's contract.
  Its replay nonce store deletes another process's in-flight staging file the
  first time a process consumes a nonce, which the racing process tests had to
  work around. Landing itself spends no nonce.
- `FileBackend.list` walks every shard, so the first read of a view's head or
  vetoes in a process costs time proportional to all stored keys, as with head
  records today.
- A migration replays history through `advance`. A view with a landing rule that
  asks for evidence, or a standing veto over migrated paths, refuses the replay.
  Set rules after migrating.
- Evidence and veto records are never deleted. Retention is THA-157's question.
- The landing principal's own approvals do not count, but two principals run by
  the same person do. Separating people from keys is THA-97's.

## 11. Errors

New codes: `stale_evidence` (cited evidence does not hold for this landing),
`requirements_unmet` (the view's rule is not met, or a cited check failed),
`vetoed` (a standing veto covers a changed path) and `attempt_reused` (the
attempt already landed a different request). Landing also uses `stale_head`,
`conflict`, `invalid_claim`, `scope_denied`, `revoked` and the other
authorization codes.

## Decisions taken without a grill round

The issue was worked end to end without a planning conversation. These are the
choices a reviewer should check first:

1. `land` is new and writes format 2; `advance` keeps writing format 1. This
   keeps ThadHub, which deploys from `main`, writing exactly what it wrote
   before, and keeps a ThadHub rollback safe.
2. The base is a record id, and the compare-and-swap is the per-version create
   the chain already had, not a separate tip pointer.
3. Attempts are reserved before the record is written, with `putIf`, and are
   scoped per principal and view.
4. Evidence is bound to the base, revision, changed paths and policy version,
   all exactly. Any change means recording it again.
5. Revocation invalidates evidence and lifts vetoes; expiry does neither.
6. Rules live in the tenant policy and only count approvals and name checks. The
   landing principal's own approvals do not count.
7. Vetoes are path-scoped per view, withdrawn only by their principal, and
   lifted for others by revoking or narrowing the reviewer.
8. `advance` passes the same veto and rule gate as `land`.

## Verification

`moonx authority:test` runs 144 tests, 55 of them new. Four start real processes
over one `FileBackend` directory: a landing killed after reserving its version,
one killed after writing its record, two processes landing from one base and two
processes retrying one attempt. Breaking each of 39 guards in turn makes at
least one test fail.
[`docs/tha-67-verification.md`](../../tha-67-verification.md) records the runs.
