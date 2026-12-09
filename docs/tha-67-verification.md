# THA-67 verification — December 9, 2026

Implementation: [THA-67](https://linear.app/thaddeus-run/issue/THA-67) /
[GitHub #121](https://github.com/thaddeus-run/thaddeus/issues/121). Design:
[the THA-67 spec](superpowers/specs/2026-12-09-tha-67-shared-head-advancement-design.md).
Branch `tha-67-atomic-shared-head-advancement`, based on `dff5e57`. Toolchain:
the repository's pinned Bun 1.3.14 and moon, with `AGENT=1`.

`Authority.land` is a library API with no route yet, so there is no CLI or HTTP
path to drive. The user path here is a host process calling the library over a
real `FileBackend` directory, as ThadHub's Durable Object or a future server
route would. Everything below was observed in this session.

## The suites

```bash
export AGENT=1
moonx authority:test   # 144 pass, 0 fail (89 before this change)
moonx migrate:test     # 136 pass, 0 fail
moonx authority:typecheck migrate:typecheck hub:typecheck   # clean
moon run root:format root:lint   # 0 errors after `moon run :build`
```

ThadHub's own tests run in workerd and were left to CI. ThadHub calls only
`advance`, through the migrator, and `advance` still writes format 1.

## Real processes over one directory

`packages/authority/test/landing-process.test.ts` runs every landing in its own
`bun` process from `test/fixtures/landing-process.ts`, over one `FileBackend`
directory. The tenant's `main` needs one approval and a passing `test` check,
recorded by a reviewer and a runner identity in a setup process.

| Scenario                            | Observed                                                                                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Killed after reserving its version  | The process ends with `SIGKILL`. A new process sees an empty chain. The retry of the same attempt lands at version 0, and the chain holds one record with that attempt.                         |
| Killed after writing its record     | The process ends with `SIGKILL`. A new process sees one record and no `history.land` audit entry. The retry returns that record's id, the chain is unchanged, and the audit then reads `allow`. |
| Two processes landing from one base | One lands, one gets `stale_head`, the chain holds one record.                                                                                                                                   |
| Two processes retrying one attempt  | The chain holds one record. Each process either returned that record's id or got `conflict`.                                                                                                    |

The racing processes authorize first, then wait for a shared start time, so
their landings overlap. The second process starts only once the first has
authorized. Started together, the two failed about one full-suite run in four
with `ENOENT` on a `link` in `.replay-nonces-v1/.staging`. That is
`FileBackend`'s replay nonce store, not landing: the first nonce a process
consumes makes it delete every staging file it does not own, including the other
process's write in flight (`#cleanNonceStagingDirectory` in
`packages/persist/src/file.ts`). `FileBackend` is documented as one process per
root, so this change leaves it alone. Landing spends no nonce, so the landings
still race.

With the staggered start, five runs of each racing test printed the loser's
refusal. The loser of the two-base race always reported
`another landing already wrote main version 0`: both processes had passed the
base check and the version create decided. The loser of the one-attempt race
always reported `another try of attempt same is landing on main; retry it`, the
reservation's `putIf { absent: true }` deciding. Which process won varied
between runs. The print was taken out of the committed test. After the change,
eight full runs of `bun test` in `packages/authority` passed 137 of 137, before
the review fixes below added tests; four more full runs after CodeRabbit's fixes
passed 144 of 144.

## In-process races

`test/landing-races.test.ts` and `test/vetoes.test.ts` call each pair of
operations in both orders against one authority and check the outcome section 7
of the spec gives: the integrator revoked, an approver revoked, a policy change
and a veto, each before and after a landing. Also:

- Twenty landings from one base: one record, nineteen `stale_head`.
- Five integrators contending for `main` under its rule: each rebuilds on the
  new head, records evidence again and lands once. The chain reads versions 0 to
  4 with five distinct attempts, every cited record names the base its landing
  used, and the loop ran more rounds than integrators, so the race happened.
- Twenty tries of one attempt: one record, and every try returned it.
- Two authorities over one backend: one record from a shared base, one record
  for a shared attempt, and an authority with a stale cached head landing on the
  real one.
- A try held just before its reservation write while the other authority lands
  the same attempt: the held try gets `conflict` and nothing else is written.

## Format 1 history

`test/fixtures/v1-chain.json` was written by the authority at `dff5e57`, before
format 2, and is checked in. `test/format.test.ts` loads it into a fresh backend
and observes that both records verify and read as format 1, the actor claim on
the second still verifies as the agent's, a landing on top writes format 2 at
version 2 with `previous` set to the fixture's tip, every fixture byte is
unchanged afterwards, and a reopened authority reads the mixed chain. A format 1
record given `attempt` and `evidence`, or relabelled `v: 2`, is refused.

## Each guard is needed

A script broke one guard at a time in `src/authority.ts`, `src/head.ts`,
`src/evidence.ts` and `src/policy.ts` and ran the suite. All 39 mutations failed
at least one test: the base check, each of the five evidence bindings, the
evidence signature, id and storage-place checks, re-checking the authorization
when recording evidence and when landing, the path scope of landings and of
evidence, own approvals not counting, required approvals, required checks,
failing checks, the veto check in `land` and in `advance`, the rule check in
`advance`, a veto's path match, lapse on revocation, lapse without a grant,
withdrawal by the vetoing principal only, both retry lookups, the same-request
comparison, the reservation's version condition and its conflict refusal, the
attempt match, the head cache refresh, `land` always reading forward, the second
reservation read when the head moved past the base, `land` needing a changed
path, a retried withdrawal keeping its stored time, the cap on what a rule may
need, the format 1 field check, and format 2 signing the attempt and the
evidence.

## Review findings fixed

An independent reviewer (a separate Claude agent given the diff, not Sol, which
was unreachable) found two bugs in the first version, both from `land` trusting
a cached head that matched the base:

- A landing whose create succeeded but whose answer was lost, retried after a
  policy change, got `stale_evidence` for a landing that had happened.
- With two authorities over one backend, a delayed try through an authority with
  a stale cache moved the attempt's reservation down, and a later retry landed
  the same attempt a second time.

Both reproduced as tests that failed (`stale_head` where `attempt_reused` was
expected, and `stale_evidence` where the record was expected). `land` now always
reads forward from its cached head, and both pass. The reviewer also noted that
a rule could ask for more evidence than a landing may cite; policies now refuse
such a rule.

CodeRabbit then found that a try which read the reservation before another try
of the same attempt landed, and the head after, got `stale_head` for an attempt
that had landed. Its suggested fix, reading the reservation after the head,
would let a stale try move a reservation down again, so `land` instead reads the
reservation a second time when the head has moved past the base, and only reads.
A test that holds one authority between the two reads failed with `stale_head`
before and passes now. Its other findings, also fixed: `land` now refuses an
empty `changedPaths`, a retried withdrawal keeps the time first stored,
`vetoes()` reads the policy after loading the vetoes, and the racing process
tests release both processes through a file once both have authorized, failing
if either is not ready within 30 s.

## Not verified here

- Multi-node behaviour on a `shared` backend such as S3 or ThadHub's. The tests
  use `MemoryBackend` and `FileBackend`.
- Two processes sharing one `FileBackend` root in general. The racing tests
  stagger start-up around the replay nonce store, described above.
- Any HTTP route or ThadHub page. None exists for `land` yet.
- Performance. No benchmark covers landing, and this document makes no
  throughput claim.
