import {
  type LandingRule,
  MAX_EVIDENCE,
  proveChangePolicy,
} from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { expect, test } from 'bun:test';

import {
  closeSession,
  createWorkspaceHandler,
  openSession,
  WorkspaceClient,
} from '../src';
import {
  authorize,
  migrated,
  put,
  refused,
  type Service,
  service,
} from './helpers';

const grants = [
  {
    repo: 'web',
    paths: ['**'],
    scopes: ['read', 'edit', 'review', 'execute', 'integrate'] as const,
  },
];

async function withPolicy(s: Service, people: Identity[], rule: LandingRule) {
  const { owner } = await migrated(
    s,
    people.map((who) => ({ who, kind: 'human', grants }))
  );
  const policy = s.authority.policy('acme');
  const change = {
    tenant: 'acme',
    admin: owner.did,
    service: s.authority.did,
    expectedVersion: policy.version,
    policy: { ...policy, landing: [rule] },
  };
  await s.authority.changePolicy(change, proveChangePolicy(owner, change));
  return s.authority.policy('acme').version;
}

// Use a fresh credential after a service restart and for each delegated key.
async function client(
  s: Service,
  principal: Identity,
  paths = ['**'],
  key = principal
) {
  const target = {
    url: 'http://service.test/acme',
    tenant: 'acme',
    repo: 'web',
    service: s.authority.did,
    fetch: createWorkspaceHandler(s),
  };
  const session = await openSession({
    ...target,
    principal,
    subject: key.did,
    grants,
  });
  return {
    sdk: new WorkspaceClient({
      ...target,
      key,
      ...session,
      covered: { paths },
    }),
    close: () =>
      closeSession({
        ...target,
        actor: principal,
        target: { credential: session.token },
      }),
  };
}

test('THA-98 signed queue pages follow proposals, evidence, retries and the winning head across restart', async () => {
  let s = await service();
  const writer = Identity.create();
  const reviewer = Identity.create();
  const policyVersion = await withPolicy(s, [writer, reviewer], {
    repo: 'web',
    view: 'main',
    checks: ['test'],
    approvals: 1,
    automation: { paths: ['src/**'], maxAttempts: 1 },
  });
  let agent = (await client(s, writer)).sdk;
  const { sdk: human, close } = await client(s, reviewer);
  const { id } = await agent.create();
  await agent.write(id, [put('src/a.ts', 'edited')]);
  for (const name of ['first', 'second']) {
    await agent.checkpoint(id, name);
    await agent.propose(id, name);
  }
  await refused(human.queue(id), 'not_found');
  await refused(agent.queue(id, { limit: 1000 }), 'malformed');
  const { sdk: restricted } = await client(s, writer, ['docs/**']);
  expect((await restricted.queue(id)).items).toEqual([]);
  const page = await agent.queue(id, { limit: 1 });
  expect(page.next).toBe(1);
  const first = page.items![0];
  expect(first).toMatchObject({
    attemptedAt: null,
    state: {
      kind: 'pending',
      checks: [{ name: 'test', outcome: 'pending' }],
      requiredApprovals: 1,
      approvals: 0,
    },
  });
  expect(
    (await agent.queue(id, { limit: 1, known: page.version })).items
  ).toBeNull();
  await refused(agent.land(id, 'first'), 'requirements_unmet');
  expect((await agent.queue(id, { after: 1 })).items![0].state).toMatchObject({
    kind: 'escalated',
    escalation: 'attempt_limit',
  });
  const result = {
    checkpoint: 'first',
    proposal: first.proposal.id,
    policyVersion,
    name: 'test',
    run: 1,
    outcome: 'fail' as const,
  };
  await refused(
    agent.recordCheck(id, { ...result, checkpoint: 'second' }),
    'stale_result'
  );
  await refused(restricted.recordCheck(id, result), 'scope_denied');
  const [failed, retry] = await Promise.all([
    agent.recordCheck(id, result),
    agent.recordCheck(id, result),
  ]);
  expect(retry).toEqual(failed);
  await agent.share(
    id,
    [{ did: reviewer.did, scopes: ['read'], paths: ['**'] }],
    0
  );
  await human.approve(id, 'first');
  expect((await human.queue(id)).items![0].state).toMatchObject({
    approvals: 0,
  });
  await close();
  await refused(human.queue(id), 'revoked');
  expect((await agent.queue(id)).items![0].state).toMatchObject({
    approvals: 0,
  });
  const approved = await (await client(s, reviewer)).sdk.approve(id, 'first');
  s = await s.reopen();
  agent = (await client(s, writer)).sdk;
  expect(await agent.recordCheck(id, result)).toEqual(failed);
  await refused(
    agent.recordCheck(id, { ...result, outcome: 'pass' }),
    'retry_reused'
  );
  const update = await agent.queue(id, { limit: 1, known: page.version });
  expect(update.items![0]).toMatchObject({
    attemptedAt: expect.any(Number),
    state: {
      checks: [{ name: 'test', outcome: 'fail', run: 1 }],
      approvals: 1,
    },
  });
  const passed = await agent.recordCheck(id, {
    ...result,
    run: 2,
    outcome: 'pass',
  });
  expect(await agent.recordCheck(id, result)).toEqual(failed);
  const previous = (await agent.queue(id)).items![0].state;
  if (previous.kind !== 'ready') throw new Error(JSON.stringify(previous));
  expect([...previous.evidence].sort()).toEqual(
    [passed.id, approved.id].sort()
  );
  await agent.recordCheck(id, { ...result, run: 3 });
  const status = await s.authority.landingStatus(
    await authorize(s, writer, 'read', { kind: 'human' }),
    {
      ...approved,
      id: first.proposal.id,
      baseVersion: first.proposal.base.version,
    },
    previous.evidence
  );
  expect(status.checks).toEqual([{ name: 'test', run: 3, outcome: 'fail' }]);
  expect(status.evidence).toEqual([approved.id]);
  await refused(
    agent.land(id, 'first', { evidence: previous.evidence }),
    'stale_evidence'
  );
  await agent.recordCheck(id, { ...result, run: 4, outcome: 'pass' });
  const ready = (await agent.queue(id)).items![0].state;
  if (ready.kind !== 'ready') throw new Error(JSON.stringify(ready));
  await refused(
    agent.land(id, 'second', { evidence: [passed.id] }),
    'stale_evidence'
  );
  const landed = await agent.land(id, 'first', { evidence: ready.evidence });
  s = await s.reopen();
  agent = (await client(s, writer)).sdk;
  expect(await agent.land(id, 'first', { evidence: ready.evidence })).toEqual(
    landed
  );
  expect(
    (await agent.queue(id)).items?.map((item) => item.state)
  ).toMatchObject([
    { kind: 'landed', head: landed.head, version: landed.version },
    { kind: 'conflict', head: landed.head },
  ]);
});

// An agent can propose work for its human principal without a separate share.
async function delegated(backend: MemoryBackend) {
  const s = await service({ backend });
  const principal = Identity.create();
  await migrated(s, [{ who: principal, kind: 'human', grants }]);
  const { sdk: agent } = await client(s, principal, ['**'], Identity.create());
  const { id } = await agent.create();
  await agent.write(id, [put('src/a.ts', 'edit')]);
  await agent.checkpoint(id, 'one');
  const { proposal } = await agent.propose(id, 'one');
  return { id, proposal, human: (await client(s, principal)).sdk };
}

test('the delegating integrator can review and land the proposed revision', async () => {
  const { id, proposal, human } = await delegated(new MemoryBackend());
  expect((await human.queue(id)).items![0].proposal).toEqual(proposal);
  expect((await human.land(id, 'one')).revision).toBe(proposal.revision);
});

test('approve still records evidence when only atomic creates are available', async () => {
  const backend = new MemoryBackend();
  Reflect.deleteProperty(backend, 'conditionalWrites');
  const { id, human } = await delegated(backend);
  expect((await human.approve(id, 'one')).id).toMatch(/^[a-f0-9]{64}$/);
});

test('delegated approvals preserve a full set of distinct reviewers', async () => {
  const s = await service();
  const people = Array.from({ length: MAX_EVIDENCE }, () => Identity.create());
  const author = Identity.create();
  await withPolicy(s, [author, ...people], {
    repo: 'web',
    view: 'main',
    checks: [],
    approvals: people.length,
  });
  const { sdk: writer } = await client(s, author);
  const { id } = await writer.create();
  await writer.write(id, [put('src/a.ts', 'edit')]);
  await writer.checkpoint(id, 'one');
  await writer.propose(id, 'one');
  const share = (keys: Identity[], version: number) =>
    writer.share(
      id,
      keys.map(({ did }) => ({ did, scopes: ['read'], paths: ['**'] })),
      version
    );
  await share(people, 0);
  for (const person of people)
    await (await client(s, person)).sdk.approve(id, 1);
  const agents = [Identity.create(), Identity.create()];
  await share(agents, 1);
  for (const [i, key] of agents.entries())
    await (await client(s, people[i + 1], ['**'], key)).sdk.approve(id, 1);
  expect((await writer.queue(id)).items![0].state).toMatchObject({
    approvals: people.length,
    kind: 'ready',
  });
});
