# @thaddeus.run/authority

The authorization contract for a trusted Thaddeus service, as decided in
[ADR 0003](../../docs/adr/0003-trusted-code-processing-service.md) and
[ADR 0006](../../docs/adr/0006-the-service-records-actors-may-sign.md).
Browsers, external agents and integration workers all go through it.

- `Authority` keeps each tenant's versioned policy, issues short-lived
  credentials with separate `read`, `edit`, `execute`, `approve`, `veto`, and
  `integrate` scopes limited by repository and path, and revokes them. Every use
  is signed by the credential's holder key with a single-use nonce and checked
  against the policy current at that moment.
- `KeyCustody` encrypts repository content with a data key per repository,
  stored only wrapped by a root key provider. Plaintext goes in under an `edit`
  authorization and out under a `read` authorization, and every access is
  audited before plaintext is returned.
- `Authority.advance` moves a view's shared history under an `integrate`
  authorization that covers every changed path, and signs a record that keeps
  who asked (`requestedBy`, recorded by the service) apart from who signed
  (`actorClaims`).
- `Authority.land` lands a candidate on a view under an `integrate`
  authorization, only if the view's head is still the candidate's base. A retry
  of the same attempt gets the landed record back instead of landing twice. The
  record (format 2) names the attempt and the evidence it cited.
- `Authority.approve` and `recordCheck` record approvals (`approve` scope) and
  check results (`execute` scope) for one exact candidate under the current
  policy version. A tenant policy's `landing` rules say how many approvals and
  which passing checks a view needs.
- `Authority.veto` requires `veto` to block changes to a reviewer's paths on one
  view. It refuses every landing that changes those paths until the reviewer
  withdraws it. It also lapses when the credential that recorded it is revoked
  or the policy removes veto authority over those paths. The credential expiring
  does not lift it. Restoring veto authority does not revive a lapsed veto.
- `Authority.queue` and `redeem` carry an authorization through a work queue and
  re-check it when the work starts.

```ts
import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import {
  Authority,
  KeyCustody,
  LocalRootKey,
  proveAction,
  proveIssue,
} from '@thaddeus.run/authority';

await ready();
const backend = new FileBackend('./state');
const authority = await Authority.open({ backend, signer: serviceIdentity });
const custody = new KeyCustody({
  authority,
  backend,
  root: LocalRootKey.fromBytes(rootKeyBytes),
});

// An agent that is a member of tenant `acme` asks for a 15-minute credential.
const request = {
  service: authority.did,
  tenant: 'acme',
  principal: agent.did,
  subject: agent.did,
  kind: 'agent' as const,
  grants: [{ repo: 'app', scopes: ['read' as const], paths: ['src/**'] }],
};
const { token } = await authority.issue(request, proveIssue(agent, request));

// Each use is signed by the agent's key.
const action = {
  scope: 'read' as const,
  tenant: 'acme',
  repo: 'app',
  paths: ['src/a.ts'],
};
const auth = await authority.authorize(
  token,
  action,
  proveAction(agent, token, action)
);
const plaintext = await custody.open(auth, 'src/a.ts', sealed);
```

A grant can leave paths out with `except`, and so can an action:

```ts
// Everything in `app` but the environment file and the auth module.
const grant = {
  repo: 'app',
  scopes: ['read' as const],
  paths: ['**'],
  except: ['.env', 'src/auth/**'],
};
```

An exclusion wins over every other grant of the same scope in the same
repository. A request for one excluded file is refused. A request over a wider
pattern, such as `**`, is refused unless its own `except` covers each exclusion
it touches, and `Authorization.allows` then answers false for the excluded
paths. A grant without `except` signs and encodes as it did before exclusions
existed.

To narrow a grant to stable declarations, include `symbols` with the analyzer
`family`, `version` and one to 200 full symbol `ids`. The action must name a
subset under that analyzer. Each id needs the requested operation on every
requested path. Exclusions still win. Symbol actions never pass `allows(path)`
or `whole`. Their signed credentials and queued tickets use format 2.

Use the
[workspace service](../workspace/README.md#restrict-an-agent-to-selected-symbols)
to resolve the ids and check the journal. Share the same backend instance
between the service, authority and custody. Only that trusted service may open
the analyzer's file inputs for a symbol action. Workspace approvals use format 2
and sign the proposal id, candidate, policy version and symbol restriction
(`null` for a file reviewer). Direct candidate approvals keep format 1.

A landing names its base and an attempt, cites evidence by id, and the view's
rule decides what it needs:

```ts
const candidate = {
  view: 'main',
  base: head?.id ?? null,
  revision,
  paths: changed,
};
const approval = await authority.approve(reviewerAuth, candidate);
const check = await authority.recordCheck(runnerAuth, candidate, {
  name: 'test',
  outcome: 'pass',
});
const record = await authority.land(integratorAuth, {
  view: 'main',
  attempt: 'checkpoint-42',
  base: candidate.base,
  revision,
  changedPaths: changed,
  evidence: [approval.id, check.id],
});
```

On `stale_head` the base moved: rebuild on the new head and record the evidence
again. After an unknown outcome, retry with the same attempt and the same input.
An authorization belongs to the `Authority` that issued it, so after a restart,
or once it has expired, authorize the same principal again first.

## Grant access through a team

Each organization is one tenant. List each member DID once in `members`. A
member can have explicit grants, named roles, or both. A team has a unique name
within the tenant, a list of member DIDs and the roles they inherit.

| Repository role | Scopes                                                    |
| --------------- | --------------------------------------------------------- |
| `read`          | `read`                                                    |
| `write`         | `read`, `edit`                                            |
| `maintain`      | `read`, `edit`, `approve`, `integrate`                    |
| `admin`         | `read`, `edit`, `approve`, `integrate`, `execute`, `veto` |

Only the tenant's `admins` can sign policy changes. Even a repository `admin`
stays within its paths. Because execution and veto require file authority, use
`read`, `write` or `maintain` for symbol assignments.

```ts
const policy = await authority.createTenant('acme', {
  admins: [admin.did],
  members: [
    {
      subject: alice.did,
      kind: 'human',
      grants: [{ repo: 'app', paths: ['docs/**'], scopes: ['edit'] }],
    },
  ],
  teams: [
    {
      name: 'dev',
      members: [alice.did],
      roles: [{ repo: 'app', paths: ['src/**'], role: 'write' }],
    },
  ],
});
```

Use `effectiveMembers(policy)` to see the grants members can request with
`issue`. Edit the original assignments in `policy` and sign the replacement with
`proveChangePolicy`. Remove a departing member from the roster and every team in
that same change. The usual exclusions, delegation bounds and landing rules
apply to the combined grants.

Changing the team's role to `read` stops Alice's next edit under `src/`,
including edits delegated to an agent or waiting in a queue. Her session can
still read there and edit under `docs/`. Restoring `write` requires a fresh
credential for that edit. Members with only direct grants still follow the
current policy. For example, a public reader can resume when a repository
becomes public again. Explicit credential and DID revocations still apply. A
policy change cannot recall plaintext already delivered.

`authority.audit('acme')` returns the actor, time and policy version. The
`policy` field identifies provisioning or tenant admin authority and lists the
changed entries before and after the edit in `removed` and `added`. Successful
changes share their durable record with the policy version, so a retry produces
one entry. Use the same authority version on all processes before enabling
roles. Older readers cannot use a policy with roles or outstanding limits on
earlier credentials.

## Limit automated landings

The trusted workspace service passes the proposal's full diff to
`Authority.land`. The legacy server still uses owner-signed heads.

A tenant admin can add an `automation` rule to one repository and view. This
rule lets an integrator land changes under `src/` after the test passes. Changes
under `src/auth/` or outside `src/` also need human approval.

```ts
const landing = [
  {
    repo: 'app',
    view: 'main',
    approvals: 0,
    checks: ['test'],
    automation: {
      paths: ['src/**'],
      except: ['src/auth/**'],
      maxAttempts: 2,
    },
  },
];
```

Every changed path must match. Exclusions win. The service uses the current
policy and exact paths, so a stale or unknown semantic classification cannot
reduce review. A human approval must come from another principal using their own
human session. An agent acting for that person cannot supply it. The view's
approval count, checks and standing vetoes still apply.

The limit is 0 to 64 attempts per base across all integrators. A missing or
failed check spends an attempt. A retry of the same attempt and candidate can
add evidence without spending again. A new attempt ID, revision or path set
costs another attempt. The count survives restarts and policy changes. After the
limit, a new attempt needs human approval. A limit of zero requires human
approval every time. `advance` cannot cite evidence or an attempt, so use `land`
on these views. Without `automation`, the existing view rules apply.

The workspace API signs approval requests as `review`. Existing `review` grants
and credentials authorize approval only. Grant `veto` separately to record or
withdraw vetoes. Withdrawal must cover every vetoed path. Existing vetoes retain
their original grant check.

## Require review by change risk

Add `semanticReview` to a landing rule to name sensitive paths, declaration
names and the humans who can approve changes to them. For example, with
`approvals: 0` and `checks: ['test']`, this rule lets a comment in the login
code land after the test passes. Changing what login accepts also requires
approval from the security reviewer.

```ts
const semanticReview = {
  paths: ['src/auth/**'],
  symbols: ['verifySession'],
  reviewers: [securityReviewer.did],
};
```

Symbols match exact declaration names on either side of the change. A separate
assignment can change a binding, so the rule covers logical changes anywhere in
a file that declares it. Uncertain or missing analysis requires a listed human
too. Other logical changes need at least one independent approval.

List at least one reviewer with review authority over the whole proposal. They
must use their own human session. The integrator and anyone who created or
proposed the checkpoint cannot supply the independent approval. The service also
excludes everyone who wrote changes in the workspace up to that checkpoint,
including writers on batch sources and files that later moved or disappeared. A
qualifying approval also counts toward the view's minimum. Existing checks,
automation restrictions and vetoes always apply.

Upgrade every authority process before enabling this rule. Older versions cannot
use member grants under a policy that requires semantic review.

## What revocation stops

A human session, a delegated agent token and a worker credential each have their
own ID. Revoke a single token to close just that session. Revoke a DID to close
all credentials issued so far **to or through** that key in the tenant,
including the agent sessions its holder issued. A new session requires a new
signed request under current policy. Remove the member from policy to stop it
issuing more. A new token never revives an old one.

A queued ticket keeps the original credential and scope. Redeem it once, at
dispatch. A revocation that wins before redemption stops the job. Redemption
does not extend the credential's life. Check it again for each later action,
including work that resumes after a delay. A failed or interrupted redemption
may have spent the ticket. A restart cannot spend it again.

For a secret, the host selects an execution input and isolated destination under
its own job policy. Pass the redeemed execution authorization and the receiving
worker's execution authorization to `deliverSecret`. Both must cover the job
path in the same repository and tenant.

```ts
await authority.deliverSecret(job, worker, {
  path: executionPath,
  load: () => vault.load(inputId),
  deliver: (bytes) => isolatedWorker.sendInput(bytes),
});
```

The service checks both before lookup, orders the permission to release with
revocations, and checks again after writing the audit. The audit records
permission and the two credential IDs. It contains no input bytes and cannot
replay the handoff. Begin delivery directly in the callback. A host that queues
another step must check again there. The host owns process termination.
Revocation cannot erase secrets or plaintext a worker or client already has.

## Concurrent policy changes

Several service processes may open authorities over one backend whose
conditional writes are `shared`, such as `S3Backend`. Each reads its tenant's
policy versions and revocations, and a view's vetoes and head, forward from
storage before it decides, so a revocation, veto or policy change one process
acknowledged refuses the next decision in every process. `check` and `policy`
stay synchronous and answer from what the process last read; call
`await authority.recheck(authorization)` or `await authority.refresh(tenant)`
where another process's change must count. Pass `attempt` to `veto` to make a
retry safe, and `clockSkewMs` to `Authority.open` when the processes' clocks may
differ by more than a second.

The service orders head writes, workspace changes, evidence, ticket redemption,
secret permissions, policy changes, revocations and vetoes with atomic creates
in one sequence per tenant. A writer checks access after finding an empty slot.
If another writer takes the slot, it checks again. The winning create commits
the decision. Another process or a restart can finish the copy to the record's
normal key. Each completed write leaves a small marker. Upgrade all writers
together. Older workspace writers do not participate in this order.

## Verify a portable checkpoint check

A version 1 `CheckEvidence` record describes one observed build or test. It does
not run code or change what `Authority.land` accepts. Call `await ready()` from
`@thaddeus.run/identity` first.

Build the expected target from the trusted checkpoint and job request. Never
take the expected key, attempt or target from the record you are checking.

```ts
const target = checkTarget({
  checkpoint,
  command: { cwd: '.', argv: ['bun', 'test'] },
  environment: manifestDigest,
  runner: runnerDid,
  attempt: 1,
});
const record = await signCheckEvidence(
  {
    ...target,
    status: 'pass',
    artifacts: [artifactDigest],
    startedAt,
    finishedAt,
    expiresAt,
  },
  { kind: 'attestation', signer: runner }
);
const result = verifyCheckEvidence(record, {
  ...target,
  kind: 'attestation',
  now: Date.now(),
});
```

Pass the workspace checkpoint directly. Its ID binds the workspace, base,
revision and complete set of changes, even when the response hides some paths.
An unchanged checkpoint works too. To check a candidate against today's head,
set `base` in the expected target to the current head record ID. A different
head makes the record stale.

The command digest covers the working directory and ordered arguments. For the
environment, use the BLAKE3 digest of the immutable execution manifest,
including the image, platform, toolchain and nonsecret inputs. Artifact IDs are
BLAKE3 digests of public outputs. Encode digests as 64 lowercase hex digits.
Keep secrets out of arguments and manifests. The signed record contains no
arguments, paths, environment values, artifact URLs or logs.

For a service observation, sign with `{ kind: 'service', signer: service }` and
verify with `{ ...target, kind: 'service', service: trustedServiceDid, now }`.
This authenticates the service's attribution to the runner. Only an
`attestation` proves that the runner signed.

A completed check reports `pass` or `fail`. A `retry` ends the current attempt.
Increment the attempt for the next run and never reuse it for that target.
`cancelled` means the run stopped on request, `partial` means it produced
incomplete results, and `expired` means it missed its execution deadline. None
counts as a pass. Independently, the verifier rejects any record before
`finishedAt` or at or after `expiresAt`. Times are Unix milliseconds.

The [v1 fixture](test/fixtures/check-v1.json) pairs a signed record with an
independent expectation. Apply each outcome, retry or service override to the
original record to verify that case.
