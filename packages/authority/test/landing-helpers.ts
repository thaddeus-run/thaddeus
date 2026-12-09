import { expect } from 'bun:test';

import {
  type Authorization,
  type Candidate,
  type CheckResult,
  type EvidenceRecord,
  type LandingRule,
  type LandInput,
  type PolicyBody,
  type ServiceHeadRecordV2,
} from '../src';
import {
  type Durable,
  Identity,
  issue,
  member,
  policy,
  use,
  world,
  type World,
} from './helpers';

export const TENANT = 'acme';

// The rule most landing tests run under: two approvals and a passing `test`
// check before anything lands on `main`. Other views have no rule.
export const MAIN_RULE: LandingRule = {
  repo: 'app',
  view: 'main',
  approvals: 2,
  checks: ['test'],
};

export interface Landing {
  readonly w: World;
  readonly admin: Identity;
  // Integrates the whole repository.
  readonly integrator: Identity;
  // A second integrator, for attempts and contention between principals.
  readonly integrator2: Identity;
  // Reviewers over the whole repository.
  readonly alice: Identity;
  readonly bob: Identity;
  // A reviewer over docs/** only.
  readonly docs: Identity;
  // Both reviews and integrates the whole repository.
  readonly lead: Identity;
  // Runs checks over the whole repository.
  readonly runner: Identity;
  readonly tokens: Map<string, string>;
  // The policy body the tenant started with, for policy changes.
  body(rules?: readonly LandingRule[]): PolicyBody;
  authorize(
    who: Identity,
    scope: 'integrate' | 'review' | 'execute',
    paths?: string[]
  ): Promise<Authorization>;
  approve(who: Identity, candidate: Candidate): Promise<EvidenceRecord>;
  check(candidate: Candidate, result?: CheckResult): Promise<EvidenceRecord>;
  // Two approvals and a passing test check: what MAIN_RULE asks for.
  evidence(candidate: Candidate): Promise<string[]>;
  land(
    input: Partial<LandInput> & { readonly attempt: string },
    who?: Identity
  ): Promise<ServiceHeadRecordV2>;
}

export async function landingWorld(
  options: { backend?: Durable; rules?: readonly LandingRule[] } = {}
): Promise<Landing> {
  const w = await world(
    options.backend === undefined ? {} : { backend: options.backend }
  );
  const admin = Identity.create();
  const integrator = Identity.create();
  const integrator2 = Identity.create();
  const alice = Identity.create();
  const bob = Identity.create();
  const docs = Identity.create();
  const lead = Identity.create();
  const runner = Identity.create();
  const whole = (scopes: ('integrate' | 'review' | 'execute')[]) => [
    { repo: 'app', scopes, paths: ['**'] },
  ];
  const members = [
    { who: integrator, kind: 'worker' as const, grants: whole(['integrate']) },
    { who: integrator2, kind: 'worker' as const, grants: whole(['integrate']) },
    { who: alice, kind: 'human' as const, grants: whole(['review']) },
    { who: bob, kind: 'human' as const, grants: whole(['review']) },
    {
      who: docs,
      kind: 'human' as const,
      grants: [
        { repo: 'app', scopes: ['review' as const], paths: ['docs/**'] },
      ],
    },
    {
      who: lead,
      kind: 'human' as const,
      grants: whole(['integrate', 'review']),
    },
    { who: runner, kind: 'worker' as const, grants: whole(['execute']) },
  ];
  const body = (
    rules: readonly LandingRule[] = options.rules ?? [MAIN_RULE]
  ) => ({
    ...policy(
      [admin],
      members.map((m) => member(m.who, m.kind, m.grants))
    ),
    landing: rules,
  });
  await w.authority.createTenant(TENANT, body());
  const tokens = new Map<string, string>();
  for (const m of members) {
    tokens.set(
      m.who.did,
      await issue(w, m.who, { tenant: TENANT, kind: m.kind, grants: m.grants })
    );
  }
  const authorize = (
    who: Identity,
    scope: 'integrate' | 'review' | 'execute',
    paths: string[] = ['**']
  ) =>
    use(w, who, tokens.get(who.did) ?? '', {
      scope,
      tenant: TENANT,
      repo: 'app',
      paths,
    });
  const approve = async (who: Identity, candidate: Candidate) =>
    w.authority.approve(await authorize(who, 'review'), candidate);
  const check = async (
    candidate: Candidate,
    result: CheckResult = { name: 'test', outcome: 'pass' }
  ) =>
    w.authority.recordCheck(
      await authorize(runner, 'execute'),
      candidate,
      result
    );
  return {
    w,
    admin,
    integrator,
    integrator2,
    alice,
    bob,
    docs,
    lead,
    runner,
    tokens,
    body,
    authorize,
    approve,
    check,
    evidence: async (candidate) => [
      (await approve(alice, candidate)).id,
      (await approve(bob, candidate)).id,
      (await check(candidate)).id,
    ],
    land: async (input, who = integrator) =>
      w.authority.land(await authorize(who, 'integrate'), {
        view: 'main',
        base: null,
        revision: 'rev-1',
        changedPaths: ['src/a.ts'],
        ...input,
      }),
  };
}

/** The candidate a landing with these fields would land. */
export function candidate(
  base: string | null,
  revision = 'rev-1',
  paths: string[] = ['src/a.ts'],
  view = 'main'
): Candidate {
  return { view, base, revision, paths };
}

/** Asserts that `promise` rejects with an error whose message has `text`. */
export async function rejectsWith(
  promise: Promise<unknown>,
  text: string
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain(text);
}
