import {
  type LandingRule,
  MAX_EVIDENCE,
  proveChangePolicy,
} from '@thaddeus.run/authority';
import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { expect, test } from 'bun:test';

import {
  closeSession,
  createWorkspaceHandler,
  openSession,
  WorkspaceClient,
  WorkspaceError,
} from '../src';
import {
  authorize,
  del,
  interceptBackend,
  migrated,
  put,
  refused,
  type Service,
  service,
  text,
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
  return changeRules(s, owner, [rule]);
}

async function changeRules(
  s: Service,
  owner: Identity,
  landing: LandingRule[]
) {
  const policy = s.authority.policy('acme');
  const change = {
    tenant: 'acme',
    admin: owner.did,
    service: s.authority.did,
    expectedVersion: policy.version,
    policy: { ...policy, landing },
  };
  await s.authority.changePolicy(change, proveChangePolicy(owner, change));
  return s.authority.policy('acme').version;
}

// Use a fresh credential after a service restart and for each delegated key.
async function client(
  s: Service,
  principal: Identity,
  paths = ['**'],
  key = principal,
  restricted = false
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
    grants: restricted
      ? [{ repo: 'web', paths, scopes: ['read', 'edit', 'integrate'] }]
      : grants,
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

async function offer(
  writer: WorkspaceClient,
  agent: Identity,
  path: string,
  value: string | null
) {
  const { id: workspace } = await writer.create();
  await writer.write(workspace, [
    value === null ? del(path) : put(path, value),
  ]);
  await writer.checkpoint(workspace, 'ready');
  const { proposal } = await writer.propose(workspace, 'ready');
  await writer.share(
    workspace,
    [{ did: agent.did, scopes: ['read'], paths: ['src/**'] }],
    0
  );
  return { workspace, proposal };
}

test('THA-155 rechecks an isolated batch after head movement and recovers one landing across workers', async () => {
  const s = await service();
  const writer = Identity.create();
  const agent = Identity.create();
  const policyVersion = await withPolicy(s, [writer], {
    repo: 'web',
    view: 'main',
    checks: ['test'],
    approvals: 0,
    automation: {
      paths: ['src/**'],
      except: ['src/private/**'],
      maxAttempts: 3,
    },
  });
  const { sdk: author } = await client(s, writer);
  const connect = async (on: Service) =>
    (await client(on, writer, ['src/**'], agent, true)).sdk;
  const bot = await connect(s);
  const a = await offer(author, agent, 'src/a', 'first');
  const b = await offer(author, agent, 'src/b', 'second');
  await author.write(a.workspace, [put('src/a', 'later')], {
    expect: { seq: 1 },
  });
  const privateFile = await offer(author, agent, 'src/private/key', 'review');
  expect(await bot.coordinate([a, privateFile])).toMatchObject({
    kind: 'escalated',
    reason: 'human_review',
  });
  expect(await bot.coordinate([privateFile])).toMatchObject({
    kind: 'escalated',
    reason: 'human_review',
  });
  const narrow = (await client(s, writer, ['src/a'], agent, true)).sdk;
  await refused(narrow.coordinate([a, b]), 'scope_denied');
  const isolated = await bot.coordinate([a]);
  if (isolated.kind !== 'pending') throw new Error(JSON.stringify(isolated));
  expect(
    text((await bot.readFile(isolated.candidate.workspace, 'src/a'))?.bytes)
  ).toBe('first');
  await bot.share(
    isolated.candidate.workspace,
    [{ did: writer.did, scopes: ['read'], paths: ['src/**'] }],
    0
  );
  const pending = await bot.coordinate([a, b]);
  if (pending.kind !== 'pending') throw new Error(JSON.stringify(pending));
  const check = (
    candidate: typeof pending.candidate,
    outcome: 'pass' | 'fail',
    run = 1
  ) =>
    author.recordCheck(candidate.workspace, {
      checkpoint: candidate.checkpoint,
      proposal: candidate.proposal.id,
      policyVersion,
      name: 'test',
      outcome,
      run,
    });
  const old = pending.candidate;
  expect(old.workspace).not.toBe(a.workspace);
  expect(text((await bot.readFile(old.workspace, 'src/a'))?.bytes)).toBe(
    'first'
  );
  expect(text((await author.readFile(a.workspace, 'src/a'))?.bytes)).toBe(
    'later'
  );
  await refused(author.readFile(old.workspace, 'src/a'), 'not_found');
  await check(old, 'pass');
  const third = await offer(author, agent, 'src/c', 'elsewhere');
  await check({ ...third, checkpoint: 1 }, 'pass');
  const moved = await bot.coordinate([third]);
  if (moved.kind !== 'landed') throw new Error(JSON.stringify(moved));
  const rebuilt = await bot.coordinate([b, a]);
  if (rebuilt.kind !== 'pending') throw new Error(JSON.stringify(rebuilt));
  const { candidate } = rebuilt;
  expect(candidate.proposal.base.head).toBe(moved.head);
  expect(candidate.proposal.revision).not.toBe(old.proposal.revision);
  await refused(check(old, 'pass', 2), 'stale_base');
  await check(candidate, 'fail');
  expect(await bot.coordinate([a, b])).toMatchObject({
    kind: 'escalated',
    reason: 'failed_check',
  });
  const pass = await check(candidate, 'pass', 2);
  const other = await connect(await s.reopen());
  const [left, right] = await Promise.all([
    bot.coordinate([a, b]),
    other.coordinate([b, a]),
  ]);
  expect(left).toMatchObject({
    kind: 'landed',
    version: moved.version + 1,
    revision: candidate.proposal.revision,
    evidence: [pass.id],
  });
  expect(right).toEqual(left);
  const again = await connect(await s.reopen());
  expect(await again.coordinate([a, b])).toEqual(left);
  expect(await again.coordinate([a])).toEqual(left);
  expect((await again.queue(b.workspace)).items?.[0].state).toMatchObject({
    kind: 'landed',
    version: moved.version + 1,
  });
  const fresh = await author.create();
  expect(fresh.base.version).toBe(moved.version + 1);
  for (const [file, value] of [
    ['a', 'first'],
    ['b', 'second'],
    ['c', 'elsewhere'],
  ])
    expect(text((await author.readFile(fresh.id, 'src/' + file))?.bytes)).toBe(
      value
    );
});

test('THA-155 merges independent lines, escalates collisions and keeps spent resolution budget on restart', async () => {
  const s = await service();
  const writer = Identity.create();
  const agent = Identity.create();
  await withPolicy(s, [writer], {
    repo: 'web',
    view: 'main',
    checks: [],
    approvals: 0,
    automation: { paths: ['src/**'], maxAttempts: 1 },
  });
  const { sdk: author } = await client(s, writer);
  const connect = async (on: Service) =>
    (await client(on, writer, ['src/**'], agent, true)).sdk;
  const bot = await connect(s);
  const offerText = (body: string) => offer(author, agent, 'src/text', body);
  await bot.coordinate([await offerText('a\nb\nc\n')]);
  const first = await offerText('A\nb\nc\n');
  const last = await offerText('a\nb\nC\n');
  const conflict = await offerText('X\nb\nc\n');
  const more = await offerText('Y\nb\nc\n');
  await bot.coordinate([first]);
  expect(await bot.coordinate([last])).toMatchObject({ kind: 'landed' });
  expect(
    text((await author.readFile((await author.create()).id, 'src/text'))?.bytes)
  ).toBe('A\nb\nC\n');
  expect(await bot.coordinate([conflict])).toMatchObject({
    kind: 'escalated',
    reason: 'conflict',
  });
  const again = await connect(await s.reopen());
  expect(await again.coordinate([await offerText('fresh')])).toMatchObject({
    kind: 'escalated',
    reason: 'attempt_limit',
  });
  expect(await again.coordinate([more])).toMatchObject({
    kind: 'escalated',
    reason: 'attempt_limit',
  });
});

test('THA-155 an exhausted analyzer budget cannot silently turn into a text-only landing', async () => {
  const s = await service({
    analyzer: () => new TypeScriptAnalyzer(),
    graph: { graphLimits: { files: 1 } },
  });
  const writer = Identity.create();
  const agent = Identity.create();
  await withPolicy(s, [writer], {
    repo: 'web',
    view: 'main',
    checks: [],
    approvals: 0,
    automation: { paths: ['src/**'], maxAttempts: 2 },
  });
  const { sdk: author } = await client(s, writer);
  const { sdk: bot } = await client(s, writer, ['src/**'], agent, true);
  const a = await offer(author, agent, 'src/a.ts', 'export const a=1;');
  const b = await offer(author, agent, 'src/b.ts', 'export const b=2;');
  const c = await offer(author, agent, 'src/c.ts', 'export const c=3;');
  const accepted = await bot.coordinate([a]);
  if (accepted.kind !== 'landed') throw new Error(JSON.stringify(accepted));
  expect(await bot.coordinate([b, c])).toMatchObject({
    kind: 'escalated',
    reason: 'compute_limit',
  });
  expect((await author.create()).base.head).toBe(accepted.head);
});

test('THA-155 narrowing automation while storage waits stops the landing without spending the slot', async () => {
  const s = await service();
  const writer = Identity.create();
  const agent = Identity.create();
  const { owner } = await migrated(s, [{ who: writer, kind: 'human', grants }]);
  const rule = (paths: string[]) => ({
    repo: 'web',
    view: 'main',
    checks: [],
    approvals: 0,
    automation: { paths, maxAttempts: 1 },
  });
  await changeRules(s, owner, [rule(['src/**'])]);
  const { sdk: author } = await client(s, writer);
  const a = await offer(author, agent, 'src/a', 'first');
  const host = {
    ...s,
    storing: async () => {
      await changeRules(s, owner, [rule(['src/b'])]);
    },
  };
  const { sdk: bot } = await client(host, writer, ['src/**'], agent, true);
  expect(await bot.coordinate([a])).toMatchObject({
    kind: 'escalated',
    reason: 'human_review',
  });
  expect((await author.create()).base.head).toBe(a.proposal.base.head);
  const b = await offer(author, agent, 'src/b', 'second');
  const other = (await client(s, writer, ['src/**'], agent, true)).sdk;
  expect((await other.coordinate([b])).kind).toBe('landed');
});

test('THA-155 a single path collision and a cross-proposal import each stop automatic landing', async () => {
  const s = await service({ analyzer: () => new TypeScriptAnalyzer() });
  const writer = Identity.create();
  const agent = Identity.create();
  await withPolicy(s, [writer], {
    repo: 'web',
    view: 'main',
    checks: [],
    approvals: 0,
    automation: { paths: ['src/**'], maxAttempts: 4 },
  });
  const { sdk: author } = await client(s, writer);
  const { sdk: bot } = await client(s, writer, ['src/**'], agent, true);
  const { id: workspace } = await author.create();
  await author.write(workspace, [put('src/a', 'x'), put('src/a/b', 'y')]);
  await author.checkpoint(workspace, 'collision');
  const { proposal } = await author.propose(workspace, 1);
  await author.share(
    workspace,
    [{ did: agent.did, scopes: ['read'], paths: ['src/**'] }],
    0
  );
  const api = await offer(author, agent, 'src/api.ts', 'export const run=1;');
  const app = await offer(
    author,
    agent,
    'src/app.ts',
    "import {run} from './api'; console.log(run);"
  );
  const results = await Promise.all([
    bot.coordinate([{ workspace, proposal }]),
    bot.coordinate([api, app]),
  ]);
  expect(results).toMatchObject([
    { reason: 'conflict' },
    { reason: 'conflict' },
  ]);
  expect((await author.create()).base.head).toBe(proposal.base.head);
  const added = await author.land(api.workspace, 1);
  const remove = await offer(author, agent, 'src/api.ts', null);
  const caller = await offer(
    author,
    agent,
    'src/app.ts',
    "import {run} from './api'; console.log(run);"
  );
  expect(await bot.coordinate([remove, caller])).toMatchObject({
    reason: 'conflict',
  });
  expect((await author.create()).base.head).toBe(added.head);
  const independent = await offer(author, agent, 'src/api.ts', null);
  const deleted = await author.land(independent.workspace, 1);
  expect(await bot.coordinate([remove, caller])).toMatchObject({
    reason: 'conflict',
  });
  expect((await author.create()).base.head).toBe(deleted.head);
  const index = await offer(
    author,
    agent,
    'src/api/index.ts',
    'export const run=1;'
  );
  await author.land(index.workspace, 1);
  const importer = await offer(
    author,
    agent,
    'src/app.ts',
    "import {run} from './api'; console.log(run);"
  );
  const shadow = await offer(
    author,
    agent,
    'src/api.ts',
    'export const other=1;'
  );
  const moved = await author.land(shadow.workspace, 1);
  expect(await bot.coordinate([importer])).toMatchObject({
    reason: 'conflict',
  });
  expect((await author.create()).base.head).toBe(moved.head);
});

test('THA-155 a lower limit excludes an existing preparation, an exhausted source cannot spend a new head', async () => {
  const s = await service();
  const writer = Identity.create();
  const agent = Identity.create();
  const { owner } = await migrated(s, [{ who: writer, kind: 'human', grants }]);
  const setLimit = (maxAttempts: number) =>
    changeRules(s, owner, [
      {
        repo: 'web',
        view: 'main',
        checks: ['test'],
        approvals: 0,
        automation: { paths: ['src/**'], maxAttempts },
      },
    ]);
  await setLimit(2);
  const { sdk: author } = await client(s, writer);
  const { sdk: bot } = await client(s, writer, ['src/**'], agent, true);
  const offerFile = (path: string) => offer(author, agent, 'src/' + path, path);
  const a = await offerFile('a');
  const b = await offerFile('b');
  const fresh = await offerFile('fresh');
  const first = await offerFile('slot1');
  expect((await bot.coordinate([first])).kind).toBe('pending');
  expect((await bot.coordinate([a, b])).kind).toBe('pending');
  await setLimit(1);
  expect(await bot.coordinate([a, b])).toMatchObject({
    reason: 'attempt_limit',
  });
  for (let i = 0; i < 4; i++) {
    const step = await offerFile('move' + i);
    const pass = await author.recordCheck(step.workspace, {
      checkpoint: 1,
      proposal: step.proposal.id,
      policyVersion: s.authority.policy('acme').version,
      name: 'test',
      run: 1,
      outcome: 'pass',
    });
    await author.land(step.workspace, 1, { evidence: [pass.id] });
    if (i < 3) {
      const other = (
        await client(await s.reopen(), writer, ['src/**'], agent, true)
      ).sdk;
      const [one, two] = await Promise.all([
        bot.coordinate([a]),
        other.coordinate([a]),
      ]);
      expect(one.kind).toBe('pending');
      expect(two).toEqual(one);
    }
  }
  expect(await bot.coordinate([a, fresh])).toMatchObject({
    reason: 'attempt_limit',
  });
  expect((await bot.coordinate([fresh])).kind).toBe('pending');
});

test('THA-155 a failed check and its pending sibling can rerun on the original bytes', async () => {
  const s = await service();
  const writer = Identity.create();
  const agent = Identity.create();
  const policyVersion = await withPolicy(s, [writer], {
    repo: 'web',
    view: 'main',
    checks: ['test', 'lint'],
    approvals: 0,
    automation: { paths: ['src/**'], maxAttempts: 1 },
  });
  const { sdk: author } = await client(s, writer);
  const { sdk: bot } = await client(s, writer, ['src/**'], agent, true);
  const a = await offer(author, agent, 'src/a', 'first');
  await author.recordCheck(a.workspace, {
    checkpoint: 1,
    proposal: a.proposal.id,
    name: 'test',
    run: 1,
    outcome: 'fail',
    policyVersion,
  });
  await author.write(a.workspace, [put('src/a', 'later')], {
    expect: { seq: 1 },
  });
  const failed = await bot.coordinate([a]);
  if (failed.kind !== 'escalated' || failed.candidate === undefined)
    throw new Error(JSON.stringify(failed));
  expect(failed.reason).toBe('failed_check');
  const { workspace, checkpoint, proposal } = failed.candidate;
  expect(text((await bot.readFile(workspace, 'src/a'))?.bytes)).toBe('first');
  for (const name of ['lint', 'test']) {
    await author.recordCheck(workspace, {
      checkpoint,
      proposal: proposal.id,
      name,
      run: 1,
      outcome: 'pass',
      policyVersion,
    });
    if (name === 'lint')
      expect(await bot.coordinate([a])).toMatchObject({
        reason: 'failed_check',
      });
    // The original checks finish while the isolated rerun is in flight.
    await author.recordCheck(a.workspace, {
      checkpoint: 1,
      proposal: a.proposal.id,
      name,
      run: name === 'lint' ? 1 : 2,
      outcome: 'pass',
      policyVersion,
    });
  }
  // Lose the response after the authority spends the only slot but
  // before it publishes a head. The retry must find the isolated attempt.
  const interrupted = await s.reopen(
    interceptBackend(s.backend, {
      async putIfAbsent(key, _value, next) {
        const created = await next();
        if (created && key.startsWith('authority/resolution/'))
          throw new Error('lost write acknowledgement');
        return created;
      },
    })
  );
  const first = (await client(interrupted, writer, ['src/**'], agent, true))
    .sdk;
  await refused(first.coordinate([a]), 'internal');
  const again = (
    await client(await s.reopen(), writer, ['src/**'], agent, true)
  ).sdk;
  expect((await again.queue(a.workspace)).items?.[0].state).toMatchObject({
    escalation: 'attempt_limit',
  });
  expect(await again.coordinate([a])).toMatchObject({
    kind: 'landed',
    attempt: proposal.id,
  });
});

test('THA-155 a human can approve a ready original with no automatic attempts left', async () => {
  const s = await service();
  const writer = Identity.create();
  const agent = Identity.create();
  const reviewer = Identity.create();
  await withPolicy(s, [writer, reviewer], {
    repo: 'web',
    view: 'main',
    checks: [],
    approvals: 0,
    automation: { paths: ['src/**'], maxAttempts: 0 },
  });
  const { sdk: author } = await client(s, writer);
  const { sdk: bot } = await client(s, writer, ['src/**'], agent, true);
  const job = await offer(author, agent, 'src/a', 'first');
  expect(await bot.coordinate([job])).toMatchObject({
    reason: 'attempt_limit',
  });
  await author.share(
    job.workspace,
    [agent, reviewer].map(({ did }) => ({
      did,
      scopes: ['read'],
      paths: ['src/**'],
    })),
    1
  );
  const approval = await (
    await client(s, reviewer)
  ).sdk.approve(job.workspace, 1);
  expect(await bot.coordinate([job])).toMatchObject({
    kind: 'landed',
    attempt: job.proposal.id,
    evidence: [approval.id],
  });
});

test('THA-155 active work renews its claim and takeover checks storage permission on append', async () => {
  const s = await service();
  const writer = Identity.create();
  const agent = Identity.create();
  await withPolicy(s, [writer], {
    repo: 'web',
    view: 'main',
    checks: ['test'],
    approvals: 0,
    automation: { paths: ['src/**'], maxAttempts: 1 },
  });
  const job = await offer(
    (await client(s, writer)).sdk,
    agent,
    'src/a',
    'first'
  );
  const interrupted = await s.reopen(
    interceptBackend(s.backend, {
      putIfAbsent(key, _value, next) {
        if (key.includes('/proposal/'))
          throw new Error('interrupted before proposal');
        return next();
      },
    })
  );
  const connect = async (host: Service) =>
    (await client(host, writer, ['src/**'], agent, true)).sdk;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const slow = await s.reopen(
    interceptBackend(s.backend, {
      async putIfAbsent(key, _value, next) {
        if (key.includes('/journal/')) s.clock.advance(20_000);
        if (key.includes('/checkpoint/')) {
          started.resolve();
          await release.promise;
        }
        return next();
      },
    })
  );
  const original = (await connect(slow)).coordinate([job]);
  await started.promise;
  const replacement = await connect(interrupted);
  // The initial claim would have expired, but the worker made progress.
  s.clock.advance(11_000);
  expect(await replacement.coordinate([job])).toEqual({ kind: 'preparing' });
  s.clock.advance(20_000);
  await refused(replacement.coordinate([job]), 'internal');
  const host = {
    ...(await s.reopen()),
    storing: () => {
      throw new WorkspaceError('scope_denied', 'storage refused');
    },
  };
  const limited = await connect(host);
  await refused(limited.coordinate([job]), 'scope_denied');
  const pending = await (await connect(s)).coordinate([job]);
  expect(pending.kind).toBe('pending');
  release.resolve();
  expect(await original).toEqual(pending);
  expect(await limited.coordinate([job])).toEqual(pending);
});

test('THA-155 scoped batches ignore unrelated private sources and require access to analysis rules', async () => {
  const s = await service({ analyzer: () => new TypeScriptAnalyzer() });
  const writer = Identity.create();
  const agent = Identity.create();
  const { owner } = await migrated(
    s,
    [{ who: writer, kind: 'human', grants }],
    [{ 'private/secret.ts': 'export const secret=42;' }]
  );
  await changeRules(s, owner, [
    {
      repo: 'web',
      view: 'main',
      checks: [],
      approvals: 0,
      automation: { paths: ['**'], maxAttempts: 1 },
    },
  ]);
  const author = (await client(s, writer)).sdk;
  const bot = (await client(s, writer, ['src/**'], agent, true)).sdk;
  const file = (name: string) =>
    offer(author, agent, 'src/' + name + '.ts', 'export const ' + name + '=1;');
  const first = [await file('a'), await file('b')];
  expect((await bot.coordinate(first)).kind).toBe('landed');
  const rules = await offer(
    author,
    agent,
    '.gitattributes',
    'src/*.ts linguist-generated\n'
  );
  await author.land(rules.workspace, 1);
  const next = [await file('c'), await file('d')];
  expect(await bot.coordinate(next)).toMatchObject({
    kind: 'escalated',
    reason: 'analysis_unavailable',
  });
  const allowed = (
    await client(s, writer, ['src/**', '.gitattributes'], agent, true)
  ).sdk;
  expect((await allowed.coordinate(next)).kind).toBe('landed');
});

test('THA-160 only mechanical edits clear semantic review of the proposed revision', async () => {
  const s = await service({ analyzer: () => new TypeScriptAnalyzer() });
  const [writer, lead, other] = Array.from({ length: 3 }, () =>
    Identity.create()
  );
  const path = 'src/auth.ts';
  const code = 'export function allow() { return false; }';
  const consumer = "import { pay } from './api'; export const submit = pay;";
  const reference = '/// <reference path="globals.d.ts" />\nexport {};';
  const { owner } = await migrated(
    s,
    [writer, lead, other].map((who) => ({ who, kind: 'human', grants })),
    [
      {
        [path]: code,
        'src/api.ts': 'export function pay() {}',
        'src/use.ts': consumer,
        'src/types.ts': reference,
        'src/ledger.ts': 'export let pay = false; pay = false;',
        'src/private.ts': 'export const x = 1;',
        'src/out.ts': 'export const value = 1;',
        '.gitattributes': 'src/out.ts linguist-generated\n',
      },
    ]
  );
  const rule = {
    repo: 'web',
    view: 'main',
    checks: [],
    approvals: 0,
    automation: {
      paths: ['src/**'],
      except: ['src/private.ts'],
      maxAttempts: 3,
    },
    semanticReview: {
      paths: [path],
      symbols: ['pay'],
      reviewers: [lead.did, writer.did],
    },
  };
  const logical = code.replace('false', 'true');
  const legacy = await offer(
    (await client(s, other)).sdk,
    writer,
    path,
    logical
  );
  const policyVersion = await changeRules(s, owner, [rule]);
  const author = (await client(s, writer)).sdk;
  const integrator = (await client(s, other)).sdk;
  const propose = async (...edits: Parameters<WorkspaceClient['write']>[1]) => {
    const { id } = await author.create();
    await author.write(id, edits);
    await author.checkpoint(id, 'review');
    const { proposal } = await author.propose(id, 1);
    return { workspace: id, proposal };
  };
  const state = async (id: string, sdk = author) =>
    (await sdk.queue(id)).items![0].state;
  const old = await author.approve(legacy.workspace, 1);
  expect(await state(legacy.workspace, integrator)).toMatchObject({
    kind: 'escalated',
    approvals: 0,
    review: { reason: 'authorship', reviewers: [] },
  });
  await refused(
    integrator.land(legacy.workspace, 1, { evidence: [old.id] }),
    'requirements_unmet'
  );
  const { id: moved } = await integrator.create();
  await integrator.share(
    moved,
    [{ did: writer.did, scopes: ['read', 'edit'], paths: ['**'] }],
    0
  );
  await author.write(moved, [put('src/draft.ts', logical)], {
    expect: { seq: 0 },
  });
  await integrator.write(moved, [del('src/draft.ts'), put(path, logical)], {
    expect: { seq: 1 },
  });
  await integrator.checkpoint(moved, 'moved');
  await integrator.propose(moved, 1);
  const original = await author.approve(moved, 1);
  expect(await state(moved, integrator)).toMatchObject({
    kind: 'escalated',
    approvals: 0,
    review: { reviewers: [lead.did] },
  });
  await refused(
    integrator.land(moved, 1, { evidence: [original.id] }),
    'requirements_unmet'
  );
  const cases = [
    ['comment-only', 'ready', put(path, '// clarify\n' + code)],
    ['comment-only', 'ready', put('src/use.ts', '// note\n' + consumer)],
    ['uncertain', 'escalated', put('src/types.ts', reference + ' // note')],
    [
      'uncertain',
      'escalated',
      put('src/use.ts', consumer.replace('./api', './missing')),
    ],
    ['formatting', 'ready', put(path, '  ' + code)],
    ['generated', 'ready', put('src/out.ts', 'export const value = 2;')],
    ['formatting', 'escalated', put('src/private.ts', 'export const x=1;')],
    ['logical', 'escalated', put('src/api.ts', 'export function buy() {}')],
    [
      'logical',
      'escalated',
      put('src/ledger.ts', 'export let pay = false; pay = true;'),
    ],
    [
      'uncertain',
      'escalated',
      put('src/new.ts', 'export function f(x: any) { return x.missing(); }'),
    ],
    ['unavailable', 'escalated', put(path, 'function broken(')],
    ['unavailable', 'escalated', put('src/data.bin', 'unsupported')],
    [
      'logical',
      'escalated',
      put(path, logical),
      put('src/out.ts', '// note\nexport const value = 1;'),
    ],
    ['logical', 'escalated', del(path), put('src/new.ts', code)],
    ['logical', 'pending', put('src/new.ts', logical)],
  ] as const;
  for (const [classification, kind, ...edits] of cases) {
    const { workspace } = await propose(...edits);
    expect(await state(workspace)).toMatchObject({
      kind,
      review: { classification, policyVersion },
    });
    if (kind !== 'ready')
      await refused(author.land(workspace, 1), 'requirements_unmet');
  }
  const disguised = await propose(put(path, '// @generated\n' + logical));
  const id = disguised.workspace;
  await author.write(id, [put(path, '// harmless\n' + code)]);
  const review = {
    classification: 'logical',
    reason: 'sensitive_path',
    path,
    policyVersion,
    reviewers: [lead.did],
  };
  expect(await author.coordinate([disguised])).toMatchObject({
    kind: 'escalated',
    reason: 'human_review',
    status: { review, requiredApprovals: 1 },
  });
  const agent = Identity.create();
  await author.share(
    id,
    [other, agent, lead].map(({ did }) => ({
      did,
      scopes: ['read'],
      paths: ['**'],
    })),
    0
  );
  const self = await author.approve(id, 1);
  expect(await state(id, integrator)).toMatchObject({
    kind: 'escalated',
    review,
  });
  await refused(
    integrator.land(id, 1, { evidence: [self.id] }),
    'requirements_unmet'
  );
  const generated = await offer(
    author,
    other,
    'src/out.ts',
    'export const value = 2;'
  );
  const batch = await integrator.coordinate([disguised, generated]);
  if (batch.kind !== 'escalated' || batch.candidate === undefined)
    throw new Error(JSON.stringify(batch));
  const merged = batch.candidate.workspace;
  await integrator.share(
    merged,
    [{ did: writer.did, scopes: ['read'], paths: ['**'] }],
    0
  );
  const signed = await author.approve(merged, 1);
  expect(await state(merged, integrator)).toMatchObject({
    kind: 'escalated',
    review,
  });
  await refused(
    integrator.land(merged, 1, { evidence: [signed.id] }),
    'requirements_unmet'
  );
  const evidence = [];
  for (const sdk of [integrator, (await client(s, lead, ['**'], agent)).sdk])
    evidence.push((await sdk.approve(id, 1)).id);
  await refused(author.land(id, 1, { evidence }), 'requirements_unmet');
  const approval = await (await client(s, lead)).sdk.approve(id, 1);
  expect(await state(id)).toMatchObject({
    kind: 'ready',
    evidence: [approval.id],
    review,
  });
  await author.land(id, 1, { evidence: [approval.id] });
  const fresh = await propose(put(path, '// clarify\n' + logical));
  const reopened = await s.reopen();
  const next = (await client(reopened, writer)).sdk;
  expect(await state(fresh.workspace, next)).toMatchObject({ kind: 'ready' });
  await changeRules(reopened, owner, [{ ...rule, approvals: 2 }]);
  expect(await state(fresh.workspace, next)).toMatchObject({
    kind: 'escalated',
    requiredApprovals: 2,
    review: { classification: 'unavailable', reason: 'policy_changed' },
  });
  await refused(next.land(fresh.workspace, 1), 'requirements_unmet');
  expect(await state(id, next)).toMatchObject({ kind: 'landed', review });
});
