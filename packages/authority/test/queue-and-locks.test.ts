import { decodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import { Authority, type TenantPolicy } from '../src';
import { Locks } from '../src/lock';
import {
  act,
  another,
  bytes,
  changePolicy,
  fileBackend,
  gate,
  grant,
  Identity,
  issue,
  member,
  MINUTE,
  policy,
  refused,
  revoke,
  runFixture,
  settle,
  tempDir,
  TENANT,
  text,
  use,
  world,
} from './helpers';

async function concurrencyWorld() {
  const w = await world();
  const admin1 = Identity.create();
  const admin2 = Identity.create();
  const worker = Identity.create();
  const g = [grant(['integrate'])];
  await w.authority.createTenant(
    TENANT,
    policy([admin1, admin2], [member(worker, 'worker', g)])
  );
  const token = await issue(w, worker, {
    tenant: TENANT,
    kind: 'worker',
    grants: g,
  });
  const auth = () => use(w, worker, token, act('integrate'));
  const withoutWorker = policy([admin1, admin2], []);
  return { w, admin1, admin2, worker, token, auth, withoutWorker };
}

async function queueWorld(backend?: ReturnType<typeof fileBackend>) {
  const w = await world(backend === undefined ? {} : { backend });
  const admin = Identity.create();
  const agent = Identity.create();
  const g = [grant(['read', 'edit', 'execute'])];
  await w.authority.createTenant(
    TENANT,
    policy([admin], [member(agent, 'agent', g)])
  );
  const token = await issue(w, agent, {
    tenant: TENANT,
    kind: 'agent',
    grants: g,
  });
  return { w, admin, agent, token };
}

describe('in-process and cross-authority concurrency', () => {
  test('concurrent policy changes on one or two authorities produce one winner and one conflict', async () => {
    const s1 = await concurrencyWorld();
    const r1 = await settle([
      changePolicy(s1.w, TENANT, s1.admin1, 0, s1.withoutWorker),
      changePolicy(s1.w, TENANT, s1.admin2, 0, policy([s1.admin2], [])),
    ]);
    expect(r1.won).toHaveLength(1);
    expect(r1.lost).toEqual(['conflict']);
    expect(s1.w.authority.policy(TENANT).version).toBe(1);

    const s2 = await concurrencyWorld();
    const other = await another(s2.w);
    const r2 = await settle([
      changePolicy(s2.w, TENANT, s2.admin1, 0, s2.withoutWorker),
      changePolicy(other, TENANT, s2.admin2, 0, policy([s2.admin2], [])),
    ]);
    expect(r2.won).toHaveLength(1);
    expect(r2.lost).toEqual(['conflict']);
    expect(await s2.w.backend.list('authority/policy/acme/')).toHaveLength(2);
    const reopened = await Authority.open({
      backend: s2.w.backend,
      signer: s2.w.service,
      now: s2.w.clock.now,
    });
    expect(reopened.policy(TENANT)).toEqual(r2.won[0] as TenantPolicy);
  });

  test('policy changes and revocations serialize cleanly with in-flight advancements', async () => {
    const s1 = await concurrencyWorld();
    const auth1 = await s1.auth();
    const advancing = s1.w.authority.advance(auth1, {
      view: 'main',
      expectedVersion: null,
      revision: 'r1',
      changedPaths: ['src/a.ts'],
    });
    const changing = changePolicy(s1.w, TENANT, s1.admin1, 0, s1.withoutWorker);
    expect((await advancing).policyVersion).toBe(0);
    await changing;
    await refused(
      s1.w.authority.advance(auth1, {
        view: 'main',
        expectedVersion: 0,
        revision: 'r2',
        changedPaths: ['src/a.ts'],
      }),
      'policy_denied'
    );

    const s2 = await concurrencyWorld();
    const auth2 = await s2.auth();
    const ch2 = changePolicy(s2.w, TENANT, s2.admin1, 0, s2.withoutWorker);
    const adv2 = s2.w.authority.advance(auth2, {
      view: 'main',
      expectedVersion: null,
      revision: 'r1',
      changedPaths: ['src/a.ts'],
    });
    await ch2;
    await refused(adv2, 'policy_denied');
    expect(await s2.w.authority.head(TENANT, 'app', 'main')).toBeNull();

    const s3 = await concurrencyWorld();
    const auth3 = await s3.auth();
    let advanced = false;
    const adv3 = s3.w.authority
      .advance(auth3, {
        view: 'main',
        expectedVersion: null,
        revision: 'r1',
        changedPaths: ['src/a.ts'],
      })
      .then(() => {
        advanced = true;
      });
    await revoke(s3.w, TENANT, s3.admin1, { did: s3.worker.did });
    expect(advanced).toBe(true);
    await adv3;
    await refused(
      s3.w.authority.advance(auth3, {
        view: 'main',
        expectedVersion: 0,
        revision: 'r2',
        changedPaths: ['src/a.ts'],
      }),
      'revoked'
    );
  });

  test('concurrent advancements on one or two authorities cannot fork a view', async () => {
    const s1 = await concurrencyWorld();
    const [a, b] = [await s1.auth(), await s1.auth()];
    const r1 = await settle([
      s1.w.authority.advance(a, {
        view: 'main',
        expectedVersion: null,
        revision: 'ra',
        changedPaths: ['src/a.ts'],
      }),
      s1.w.authority.advance(b, {
        view: 'main',
        expectedVersion: null,
        revision: 'rb',
        changedPaths: ['src/a.ts'],
      }),
    ]);
    expect(r1.won).toHaveLength(1);
    expect(r1.lost).toEqual(['stale_head']);

    const s2 = await concurrencyWorld();
    const other = await another(s2.w);
    const action = act('integrate');
    const r2 = await settle([
      s2.w.authority.advance(await use(s2.w, s2.worker, s2.token, action), {
        view: 'main',
        expectedVersion: null,
        revision: 'ra',
        changedPaths: ['src/a.ts'],
      }),
      other.authority.advance(await use(other, s2.worker, s2.token, action), {
        view: 'main',
        expectedVersion: null,
        revision: 'rb',
        changedPaths: ['src/a.ts'],
      }),
    ]);
    expect(r2.won).toHaveLength(1);
    expect(r2.lost).toEqual(['stale_head']);
    expect(await s2.w.backend.list('authority/head/')).toHaveLength(1);
  });
});

describe('Locks', () => {
  test('shared holders overlap, exclusive drains them, and later shared waits behind exclusive', async () => {
    const locks = new Locks();
    const order: string[] = [];
    const held = gate();
    const r1 = locks.shared('t', async () => {
      order.push('r1 start');
      await held.wait;
      order.push('r1 end');
    });
    const r2 = locks.shared('t', async () => {
      order.push('r2 start');
      await held.wait;
      order.push('r2 end');
    });
    const w = locks.exclusive('t', () => {
      order.push('w');
      return Promise.resolve();
    });
    const r3 = locks.shared('t', () => {
      order.push('r3');
      return Promise.resolve();
    });
    await Bun.sleep(5);
    expect(order).toEqual(['r1 start', 'r2 start']);
    held.open();
    await Promise.all([r1, r2, w, r3]);
    expect(order.slice(-2)).toEqual(['w', 'r3']);
  });

  test('lock names are independent, failures release, and mutex is FIFO', async () => {
    const locks = new Locks();
    const held = gate();
    const a = locks.exclusive('a', () => held.wait);
    let ranB = false;
    await locks.exclusive('b', () => {
      ranB = true;
      return Promise.resolve();
    });
    expect(ranB).toBe(true);
    held.open();
    await a;

    let failed: unknown;
    try {
      await locks.exclusive('a', () => Promise.reject(new Error('boom')));
    } catch (error) {
      failed = error;
    }
    expect((failed as Error).message).toBe('boom');
    expect(await locks.shared('a', () => Promise.resolve(7))).toBe(7);

    const order: number[] = [];
    let running = 0;
    await Promise.all(
      [1, 2, 3].map((n) =>
        locks.mutex('m', async () => {
          running += 1;
          expect(running).toBe(1);
          await Bun.sleep(2);
          order.push(n);
          running -= 1;
        })
      )
    );
    expect(order).toEqual([1, 2, 3]);
  });
});

describe('queued tickets and crash recovery', () => {
  test('ticket redeems once, works through custody, rejects tampering, and survives restart', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const { w, agent, token } = await queueWorld(fileBackend(dir));
      const exec = act('execute', ['**']);
      const ticket = await w.authority.queue(await use(w, agent, token, exec));
      const pending = await w.authority.queue(await use(w, agent, token, exec));
      w.clock.advance(MINUTE);
      const auth = await w.authority.redeem(ticket);
      expect(auth.scope).toBe('execute');
      expect(auth.subject).toBe(agent.did);
      expect(auth.ticket).toMatch(/^[0-9a-f]{32}$/);
      await refused(w.authority.redeem(ticket), 'ticket_used');

      const [prefix, body, sig] = ticket.split('.');
      const claims = JSON.parse(
        Buffer.from(body ?? '', 'base64url').toString()
      );
      claims.scope = 'edit';
      const forged = `${prefix}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${sig}`;
      await refused(w.authority.redeem(forged), 'bad_ticket');

      const editTicket = await w.authority.queue(
        await use(w, agent, token, act('edit'))
      );
      const sealed = await w.custody.seal(
        await w.authority.redeem(editTicket),
        'src/a.ts',
        bytes('queued')
      );
      expect(
        text(
          await w.custody.open(
            await use(w, agent, token, act('read')),
            'src/a.ts',
            sealed
          )
        )
      ).toBe('queued');

      const restarted = await w.reopen(fileBackend(dir));
      await refused(restarted.authority.redeem(ticket), 'ticket_used');
      await restarted.authority.redeem(pending);
    } finally {
      cleanup();
    }
  });

  test('queued tickets re-check revocation, expiry, and policy on redeem and audit denials', async () => {
    const exec = act('execute', ['**']);

    const s1 = await queueWorld();
    const t1 = await s1.w.authority.queue(
      await use(s1.w, s1.agent, s1.token, exec)
    );
    await revoke(s1.w, TENANT, s1.admin, { did: s1.agent.did });
    await refused(s1.w.authority.redeem(t1), 'revoked');

    const s2 = await queueWorld();
    const t2 = await s2.w.authority.queue(
      await use(s2.w, s2.agent, s2.token, exec)
    );
    s2.w.clock.advance(15 * MINUTE);
    await refused(s2.w.authority.redeem(t2), 'expired');

    const s3 = await queueWorld();
    const t3 = await s3.w.authority.queue(
      await use(s3.w, s3.agent, s3.token, exec)
    );
    await changePolicy(
      s3.w,
      TENANT,
      s3.admin,
      0,
      policy([s3.admin], [member(s3.agent, 'agent', [grant(['read'])])])
    );
    await refused(s3.w.authority.redeem(t3), 'policy_denied');
    const redeems = (await s3.w.authority.audit(TENANT)).filter(
      (r) => r.event === 'ticket.redeem'
    );
    expect(redeems.map((r) => [r.outcome, r.code])).toEqual([
      ['deny', 'policy_denied'],
    ]);
  });

  test('THA-83: a secret requires a live job and worker through handoff', async () => {
    const { w, admin, agent, token } = await queueWorld();
    const worker = Identity.create();
    const grants = [grant(['execute'], ['src/**'])];
    await changePolicy(
      w,
      TENANT,
      admin,
      0,
      policy(
        [admin],
        [
          member(agent, 'agent', [grant(['read', 'edit', 'execute'])]),
          member(worker, 'worker', grants),
        ]
      )
    );
    const peer = await another(w);
    const runner = await issue(w, worker, { kind: 'worker', grants });
    const target = await use(w, worker, runner, act('execute', ['src/**']));
    const execute = await use(w, agent, token, act('execute', ['**']));
    const job = await w.authority.redeem(await w.authority.queue(execute));
    const sent: string[] = [];
    const send = (path: string, load = () => Promise.resolve(bytes('input'))) =>
      w.authority.deliverSecret(job, target, {
        path,
        load,
        deliver: (secret) => {
          sent.push(text(secret));
        },
      });
    await refused(send('other/file'), 'scope_denied');
    const foreign = await use(peer, worker, runner, act('execute', ['src/**']));
    await refused(
      w.authority.deliverSecret(job, foreign, {
        path: 'src/a.ts',
        load: () => Promise.resolve(bytes('foreign')),
        deliver: () => {
          sent.push('foreign');
        },
      }),
      'bad_credential'
    );
    await send('src/a.ts');
    await refused(
      send('src/a.ts', async () => {
        await revoke(peer, TENANT, admin, { credential: runner });
        return bytes('late');
      }),
      'revoked'
    );
    expect(sent).toEqual(['input']);
    const events = (await peer.authority.audit(TENANT)).filter(
      (r) => r.event === 'worker.secret'
    );
    expect(events.map((r) => [r.outcome, r.code])).toEqual([
      ['allow', undefined],
      ['deny', 'revoked'],
    ]);
  });

  test('real process SIGKILL crash and restart preserves all authority state', () => {
    const { dir, cleanup } = tempDir();
    try {
      const crash = runFixture('crash', dir);
      expect(crash.signalCode).toBe('SIGKILL');
      const recover = runFixture('recover', dir);
      expect(recover.exitCode).toBe(0);
      const result = JSON.parse(recover.stdout.toString());
      expect(result).toMatchObject({
        read: 'ok',
        plaintext: 'survives a crash',
        revoked: 'revoked',
        replayed: 'replayed',
        headVersion: 0,
        headSame: true,
        redeem: 'ok',
        redeemAgain: 'ticket_used',
      });
      expect(result.audit.slice(0, 2)).toEqual([
        'tenant.create:allow',
        'credential.issue:allow',
      ]);
      expect(result.audit).toContain('history.advance:allow');
      expect(result.audit).toContain('credential.revoke:allow');
      expect(result.audit.at(-1)).toBe('ticket.redeem:deny');
    } finally {
      cleanup();
    }
  }, 30_000);
});

test('THA-115: symbol restrictions survive delegation, dispatch and worker redemption', async () => {
  const w = await world();
  const admin = Identity.create();
  const worker = Identity.create();
  const symbols = {
    family: 'typescript',
    version: 'v1',
    ids: Array.from({ length: 200 }, (_, i) =>
      i.toString(16).padStart(64, '0')
    ),
  };
  // A ticket nests the credential and a second copy of the selected ids.
  const readGrant = {
    ...grant(['read'], ['src/**'], 'app', ['src/secret.ts']),
    symbols,
  };
  const grants = [
    readGrant,
    { ...readGrant, scopes: ['edit', 'review', 'integrate'] as const },
  ];
  const memberPolicy = policy([admin], [member(worker, 'worker', grants)]);
  await w.authority.createTenant(TENANT, memberPolicy);
  // Legacy workers read this record directly and only recognize paths.
  const [key] = await w.backend.list('authority/policy/');
  const stored = decodeRecord((await w.backend.get(key))!) as TenantPolicy;
  expect(stored.members[0].grants[0].paths).toEqual([]);
  const request = { tenant: TENANT, kind: 'worker' as const, grants };
  const token = await issue(w, worker, request);
  const action = { ...act('read'), symbols };
  const read = await use(w, worker, token, action);
  expect(read.allows('src/a.ts')).toBe(false);
  const can = (scope: 'edit' | 'review' | 'integrate') =>
    use(w, worker, token, { ...action, scope });
  const candidate = {
    view: 'main',
    base: null,
    revision: 'r',
    paths: action.paths,
  };
  await refused(
    async () => w.custody.seal(await can('edit'), 'src/a.ts', bytes('file')),
    'scope_denied'
  );
  await refused(
    async () => w.authority.approve(await can('review'), candidate),
    'scope_denied'
  );
  await refused(
    async () =>
      w.authority.land(await can('integrate'), {
        ...candidate,
        changedPaths: action.paths,
        attempt: 'raw',
      }),
    'scope_denied'
  );
  await refused(
    issue(w, worker, { ...request, grants: [grant(['edit'], ['src/a.ts'])] }),
    'policy_denied'
  );
  for (const outside of [
    act('read'),
    { ...action, symbols: { ...symbols, version: 'v2' } },
    { ...action, symbols: { ...symbols, ids: ['b'.repeat(64)] } },
    { ...action, paths: ['src/secret.ts'] },
    { ...action, paths: ['other.ts'] },
  ])
    await refused(use(w, worker, token, outside), 'scope_denied');
  await refused(
    () =>
      use(w, worker, token, { ...action, symbols: { ...symbols, ids: [] } }),
    'malformed'
  );
  const oversized = await use(w, worker, token, {
    ...action,
    paths: Array.from({ length: 20 }, (_, i) => `src/${i}/${'x'.repeat(4000)}`),
  });
  await refused(w.authority.queue(oversized), 'malformed');
  const ticket = await w.authority.queue(read);
  const other = await another(w);
  const redeemed = await other.authority.redeem(ticket);
  expect(redeemed.symbols).toEqual(symbols);
  expect(redeemed.allows('src/a.ts')).toBe(false);
  const pending = await w.authority.queue(read);
  await changePolicy(
    w,
    TENANT,
    admin,
    0,
    policy(
      [admin],
      [
        member(worker, 'worker', [
          { ...grants[0], symbols: { ...symbols, ids: ['c'.repeat(64)] } },
        ]),
      ]
    )
  );
  await refused(other.authority.redeem(pending), 'policy_denied');
  await refused(other.authority.recheck(redeemed), 'policy_denied');
});
