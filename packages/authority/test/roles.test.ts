import { expect, test } from 'bun:test';

import {
  type PolicyBody,
  proveChangePolicy,
  type Role,
  type Team,
} from '../src';
import {
  act,
  another,
  changePolicy,
  grant,
  Identity,
  issue,
  landInput,
  member,
  refused,
  TENANT,
  use,
  world,
} from './helpers';

test('THA-159: a team downgrade narrows live sessions and queued work without revoking independent grants', async () => {
  const w = await world();
  const admin = Identity.create();
  const alice = Identity.create();
  const agent = Identity.create();
  const worker = Identity.create();
  const docs = grant(['edit'], ['docs/**']);
  const team = (role: Role): Team => ({
    name: 'core',
    members: [alice.did, worker.did].sort(),
    roles: [{ role, repo: 'app', paths: ['src/**'] }],
  });
  const body = (teams: Team[]): PolicyBody => ({
    admins: [admin.did],
    members: [member(alice, 'human', [docs]), member(worker, 'worker', [])],
    teams,
  });
  const original = body([team('write')]);
  await w.authority.createTenant(TENANT, original);
  await w.authority.createTenant('second', original);
  const peer = await another(w);
  const grants = [grant(['read', 'edit'], ['src/**'])];
  const human = { kind: 'human' as const, grants: [...grants, docs] };
  const session = await issue(w, alice, human);
  const other = await issue(w, alice, { ...human, tenant: 'second' });
  const delegated = await issue(w, alice, {
    kind: 'agent',
    subject: agent.did,
    grants,
  });
  const work = await issue(w, worker, { kind: 'worker', grants });
  const edit = act('edit');
  const held = await use(peer, alice, session, edit);
  const ticket = await peer.authority.queue(
    await use(peer, worker, work, edit)
  );
  await use(peer, agent, delegated, edit);
  await refused(changePolicy(w, TENANT, alice, 0, body([])), 'not_an_admin');
  await changePolicy(w, TENANT, admin, 0, body([team('read')]));
  await refused(peer.authority.recheck(held), 'policy_denied');
  await refused(use(peer, agent, delegated, edit), 'policy_denied');
  await refused(peer.authority.redeem(ticket), 'policy_denied');
  await refused(issue(w, alice, human), 'policy_denied');
  await use(peer, alice, session, act('read'));
  await use(peer, alice, other, { ...edit, tenant: 'second' });
  await changePolicy(w, TENANT, admin, 1, body([]));
  await refused(use(peer, alice, session, act('read')), 'policy_denied');
  await use(peer, alice, session, act('edit', ['docs/a.md']));
  await changePolicy(w, TENANT, admin, 2, original);
  const restarted = await w.reopen();
  await refused(use(restarted, alice, session, edit), 'policy_denied');
  await refused(restarted.authority.redeem(ticket), 'policy_denied');
  await use(restarted, alice, await issue(restarted, alice, human), edit);
  const audit = await restarted.authority.audit(TENANT);
  expect(
    audit.find((r) => r.event === 'policy.change' && r.outcome === 'allow')
  ).toMatchObject({
    actor: admin.did,
    at: w.clock.now(),
    policy: {
      authority: 'tenant-admin',
      version: 1,
      removed: { teams: [team('write')] },
      added: { teams: [team('read')] },
    },
  });
});

test('THA-159: named roles respect symbol restrictions, exclusions and human review', async () => {
  const w = await world();
  const admin = Identity.create();
  const owner = Identity.create();
  const bot = Identity.create();
  const symbols = { family: 'ts', version: 'v1', ids: ['a'.repeat(64)] };
  const source = { repo: 'app', paths: ['src/**'] };
  const policy: PolicyBody = {
    admins: [admin.did],
    members: [
      {
        ...member(owner, 'human', [grant(['edit'], ['src/private/**'])]),
        roles: [
          { ...source, role: 'write', symbols, except: ['src/private/**'] },
          { repo: 'app', paths: ['lib/**'], role: 'maintain' },
        ],
      },
    ],
    landing: [
      {
        repo: 'app',
        view: 'main',
        checks: [],
        approvals: 0,
        automation: {
          paths: ['lib/**'],
          except: ['lib/auth/**'],
          maxAttempts: 2,
        },
      },
    ],
  };
  await w.authority.createTenant(TENANT, policy);
  const request = { kind: 'agent' as const, subject: bot.did };
  for (const bad of [
    grant(['edit'], ['src/a.ts']),
    grant(['edit'], ['src/private/key.ts']),
    grant(['veto'], ['lib/**']),
  ])
    await refused(
      issue(w, owner, { ...request, grants: [bad] }),
      'policy_denied'
    );
  const token = await issue(w, owner, {
    ...request,
    grants: [
      { ...grant(['edit'], ['src/a.ts']), symbols },
      grant(['integrate'], ['lib/**']),
    ],
  });
  const scoped = await use(w, bot, token, { ...act('edit'), symbols });
  expect(scoped.allows('src/a.ts')).toBe(false);
  const auth = await use(w, bot, token, act('integrate', ['lib/**']));
  const land = (path: string) =>
    w.authority.land(auth, landInput({ attempt: path, changedPaths: [path] }));
  await refused(land('lib/auth/key.ts'), 'requirements_unmet');
  expect((await land('lib/a.ts')).version).toBe(0);
});

test('THA-159: team updates bind the exact membership and role to the signed policy version', async () => {
  const w = await world();
  const admin = Identity.create();
  const alice = Identity.create();
  const body = { admins: [admin.did], members: [member(alice, 'human', [])] };
  await w.authority.createTenant(TENANT, body);
  const team: Team = {
    name: 'ops',
    members: [alice.did],
    roles: [{ role: 'admin', repo: 'app', paths: ['**'] }],
  };
  const policy = { ...body, teams: [team] };
  const change = {
    service: w.authority.did,
    tenant: TENANT,
    admin: admin.did,
    expectedVersion: 0,
    policy,
  };
  const proof = proveChangePolicy(admin, change, { now: w.clock.now() });
  await refused(
    () =>
      w.authority.changePolicy(
        { ...change, policy: { ...body, teams: [{ ...team, members: [] }] } },
        proof
      ),
    'bad_proof'
  );
  await w.authority.changePolicy(change, proof);
  await changePolicy(w, TENANT, admin, 0, policy);
  await refused(
    changePolicy(w, TENANT, admin, 0, { ...body, teams: [] }),
    'conflict'
  );
  await refused(
    () => changePolicy(w, TENANT, admin, 1, { ...policy, members: [] }),
    'malformed'
  );
  await refused(changePolicy(w, TENANT, alice, 1, body), 'not_an_admin');
  const token = await issue(w, alice, {
    kind: 'human',
    grants: [grant(['execute', 'veto'])],
  });
  expect(
    (await w.authority.audit(TENANT)).filter(
      (r) => r.event === 'policy.change' && r.outcome === 'allow'
    )
  ).toHaveLength(1);

  const veto = await use(w, alice, token, act('veto'));
  await w.authority.veto(veto, { view: 'main', reason: 'hold' });
  expect((await w.authority.vetoes(TENANT, 'app', 'main'))[0].status).toBe(
    'standing'
  );
  await changePolicy(w, TENANT, admin, 1, body);
  await changePolicy(w, TENANT, admin, 2, policy);
  const restarted = await w.reopen();
  expect(
    (await restarted.authority.vetoes(TENANT, 'app', 'main'))[0].status
  ).toBe('lapsed');
});

test('THA-159: a direct-only public reader follows repository visibility even alongside team roles', async () => {
  const w = await world();
  const admin = Identity.create();
  const reader = Identity.create();
  const grants = [grant(['read'])];
  const roster = [member(admin, 'human', [])];
  const hidden: PolicyBody = {
    admins: [admin.did],
    members: roster,
    teams: [
      {
        name: 'ops',
        members: [admin.did],
        roles: [{ role: 'maintain', repo: 'app', paths: ['**'] }],
      },
    ],
  };
  const visible = {
    ...hidden,
    members: [...roster, member(reader, 'worker', grants)],
  };
  await w.authority.createTenant(TENANT, visible);
  const cached = await issue(w, reader, { kind: 'worker', grants });
  await use(w, reader, cached, act('read'));
  await changePolicy(w, TENANT, admin, 0, hidden);
  await refused(use(w, reader, cached, act('read')), 'policy_denied');
  await changePolicy(w, TENANT, admin, 1, visible);
  await use(w, reader, cached, act('read'));
});
