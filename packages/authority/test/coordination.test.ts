import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  type AuditRecord,
  Authority,
  type AuthorityError,
  type Authorization,
  KeyCustody,
  type LandInput,
  type ServiceHeadRecordV2,
  type ServiceSigner,
} from '../src';
import {
  bytes,
  changePolicy,
  Clock,
  Identity,
  issue,
  member,
  policy,
  refused,
  revoke,
  text,
  use,
  type World,
  world,
} from './helpers';
import {
  candidate,
  type Landing,
  landingWorld,
  MAIN_RULE,
  rejectsWith,
  TENANT,
} from './landing-helpers';

// THA-68. Several authorities over one backend stand in for several service
// processes: each has its own caches and in-process locks, and they meet
// only in storage, as separate processes would.

// Opens another authority over `w`'s backend, as a second process would.
async function another(
  w: World,
  options: { signer?: ServiceSigner; now?: () => number } = {}
): Promise<World> {
  const authority = await Authority.open({
    backend: w.backend,
    signer: options.signer ?? w.service,
    now: options.now ?? w.clock.now,
  });
  return {
    ...w,
    authority,
    custody: new KeyCustody({ authority, backend: w.backend, root: w.root }),
  };
}

// Authorizes `who` on `on` with the credential the landing world issued.
function authorizeOn(
  l: Landing,
  on: World,
  who: Identity,
  scope: 'integrate' | 'review' | 'execute' = 'integrate',
  paths: string[] = ['**']
): Promise<Authorization> {
  return use(on, who, l.tokens.get(who.did) ?? '', {
    scope,
    tenant: TENANT,
    repo: 'app',
    paths,
  });
}

function landing(
  input: Partial<LandInput> & { readonly attempt: string }
): LandInput {
  return {
    view: 'main',
    base: null,
    revision: 'rev-1',
    changedPaths: ['src/a.ts'],
    ...input,
  };
}

// A signer that waits at each signature until the test lets it go, so a
// landing can be held between its first read of the gates and its last.
function pausing(service: Identity): {
  signer: ServiceSigner;
  signing: () => Promise<void>;
  release: () => void;
} {
  let entered = () => {};
  let signing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release = () => {};
  let released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    signer: {
      did: service.did,
      sign: async (message) => {
        entered();
        await released;
        return service.sign(message);
      },
    },
    signing: () => signing,
    release: () => {
      release();
      // Later signatures go straight through.
      released = Promise.resolve();
      signing = Promise.resolve();
    },
  };
}

function landAudits(audit: readonly AuditRecord[]): AuditRecord[] {
  return audit.filter((record) => record.event === 'history.land');
}

describe('a change one authority acknowledges, another sees at its next call', () => {
  test('a revoked credential is refused by the other authority, with no restart', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    const before = await authorizeOn(l, b, l.integrator);
    await revoke(l.w, TENANT, l.admin, {
      credential: l.tokens.get(l.integrator.did) ?? '',
    });
    await refused(authorizeOn(l, b, l.integrator), 'revoked');
    await refused(b.authority.recheck(before), 'revoked');
    await refused(
      b.authority.land(before, landing({ attempt: 'a' })),
      'revoked'
    );
    expect(await b.authority.head(TENANT, 'app', 'main')).toBeNull();
  });

  test('a DID revocation stops key custody on the other authority', async () => {
    const w = await world();
    const admin = Identity.create();
    const agent = Identity.create();
    const grants = [
      { repo: 'app', scopes: ['read', 'edit'] as const, paths: ['**'] },
    ];
    await w.authority.createTenant(
      'acme',
      policy([admin], [member(agent, 'agent', [...grants])])
    );
    const token = await issue(w, agent, {
      tenant: 'acme',
      kind: 'agent',
      grants: [...grants],
    });
    const b = await another(w);
    const action = (scope: 'read' | 'edit') => ({
      scope,
      tenant: 'acme',
      repo: 'app',
      paths: ['**'],
    });
    const edit = await use(b, agent, token, action('edit'));
    const read = await use(b, agent, token, action('read'));
    const sealed = await b.custody.seal(edit, 'a.txt', bytes('secret'));
    expect(text(await b.custody.open(read, 'a.txt', sealed))).toBe('secret');

    await revoke(w, 'acme', admin, { did: agent.did });
    await refused(b.custody.open(read, 'a.txt', sealed), 'revoked');
    await refused(b.custody.seal(edit, 'b.txt', bytes('more')), 'revoked');
  });

  test('a policy change on one authority holds on the other', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    const auth = await authorizeOn(l, b, l.integrator);
    // The integrator keeps review only: its integrate grant goes.
    const body = l.body([]);
    await changePolicy(l.w, TENANT, l.admin, 0, {
      ...body,
      members: body.members.filter((m) => m.subject !== l.integrator.did),
    });
    await refused(
      b.authority.land(auth, landing({ attempt: 'a' })),
      'policy_denied'
    );
    await refused(authorizeOn(l, b, l.integrator), 'policy_denied');
    expect((await b.authority.refresh(TENANT)).version).toBe(1);
  });

  test('a member added through one authority gets a credential through the other', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    const newcomer = Identity.create();
    const grants = [
      { repo: 'app', scopes: ['integrate' as const], paths: ['**'] },
    ];
    const body = l.body([]);
    await changePolicy(l.w, TENANT, l.admin, 0, {
      ...body,
      members: [...body.members, member(newcomer, 'worker', grants)],
    });
    // Before THA-68 the second authority answered not_a_member until it
    // was restarted.
    const token = await issue(b, newcomer, {
      tenant: TENANT,
      kind: 'worker',
      grants,
    });
    const auth = await use(b, newcomer, token, {
      scope: 'integrate',
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    });
    const record = await b.authority.land(auth, landing({ attempt: 'n' }));
    expect(record.requestedBy.principal).toBe(newcomer.did);
  });

  test('an admin changes the policy through an authority that missed the last change', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    await changePolicy(l.w, TENANT, l.admin, 0, l.body([]));
    // Before THA-68 this got `conflict` until the second authority restarted.
    const next = (await changePolicy(
      b,
      TENANT,
      l.admin,
      1,
      l.body([MAIN_RULE])
    )) as {
      version: number;
    };
    expect(next.version).toBe(2);
    expect(l.w.authority.policy(TENANT).version).toBe(1);
    expect((await l.w.authority.refresh(TENANT)).version).toBe(2);
  });

  test('a tenant created through one authority is usable through the other', async () => {
    const w = await world();
    const b = await another(w);
    const admin = Identity.create();
    const worker = Identity.create();
    const grants = [
      { repo: 'app', scopes: ['integrate' as const], paths: ['**'] },
    ];
    await w.authority.createTenant(
      'later',
      policy([admin], [member(worker, 'worker', grants)])
    );
    const token = await issue(b, worker, {
      tenant: 'later',
      kind: 'worker',
      grants,
    });
    await use(b, worker, token, {
      scope: 'integrate',
      tenant: 'later',
      repo: 'app',
      paths: ['**'],
    });
    await refused(
      b.authority.createTenant('later', policy([admin], [])),
      'tenant_exists'
    );
  });

  test('a veto through one authority refuses landings through the other, until withdrawn', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    // Warm the second authority's view of the vetoes and the head.
    const first = await b.authority.land(
      await authorizeOn(l, b, l.integrator),
      landing({ attempt: 'warm' })
    );
    const veto = await l.w.authority.veto(
      await l.authorize(l.alice, 'review'),
      {
        view: 'main',
        reason: 'not this week',
      }
    );
    const blocked = await refused(
      b.authority.land(
        await authorizeOn(l, b, l.integrator),
        landing({ attempt: 'next', base: first.id, revision: 'rev-2' })
      ),
      'vetoed'
    );
    expect(blocked.message).toContain(veto.id);
    expect(
      (await b.authority.vetoes(TENANT, 'app', 'main')).map((v) => v.status)
    ).toEqual(['standing']);

    await l.w.authority.withdrawVeto(await l.authorize(l.alice, 'review'), {
      view: 'main',
      veto: veto.id,
    });
    const landed = await b.authority.land(
      await authorizeOn(l, b, l.integrator),
      landing({ attempt: 'next', base: first.id, revision: 'rev-2' })
    );
    expect(landed.version).toBe(1);
  });

  test('a landing through one authority is the other authority head at once', async () => {
    const l = await landingWorld({ rules: [] });
    const b = await another(l.w);
    expect(await b.authority.head(TENANT, 'app', 'main')).toBeNull();
    const record = await l.land({ attempt: 'a' });
    expect((await b.authority.head(TENANT, 'app', 'main'))?.id).toBe(record.id);
    const next = await l.land({
      attempt: 'b',
      base: record.id,
      revision: 'rev-2',
    });
    expect((await b.authority.head(TENANT, 'app', 'main'))?.id).toBe(next.id);
  });

  test('a fresh authority and a warm one decide the same', async () => {
    const l = await landingWorld({ rules: [] });
    const warm = await another(l.w);
    await warm.authority.land(
      await authorizeOn(l, warm, l.integrator),
      landing({ attempt: 'warm' })
    );
    await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    await l.w.authority.veto(await l.authorize(l.alice, 'review'), {
      view: 'main',
      reason: 'hold',
    });
    const fresh = await another(l.w);
    for (const on of [warm, fresh]) {
      await refused(authorizeOn(l, on, l.integrator), 'revoked');
      expect(
        (await on.authority.vetoes(TENANT, 'app', 'main')).map((v) => v.status)
      ).toEqual(['standing']);
    }
  });
});

describe('a gate change while a landing is in flight on another authority', () => {
  async function held(rules = [] as (typeof MAIN_RULE)[]) {
    const l = await landingWorld({ rules });
    const pause = pausing(l.w.service);
    const a = await another(l.w, { signer: pause.signer });
    return { l, a, pause };
  }

  test('revoked while it signs: the landing reads again and is refused', async () => {
    const { l, a, pause } = await held();
    const auth = await authorizeOn(l, a, l.integrator);
    const landingNow = a.authority.land(auth, landing({ attempt: 'x' }));
    await pause.signing();
    await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    pause.release();
    await refused(landingNow, 'revoked');
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toBeNull();
    expect(await l.w.backend.list('authority/attempt/')).toEqual([]);
  });

  test('vetoed while it signs: refused with vetoed', async () => {
    const { l, a, pause } = await held();
    const landingNow = a.authority.land(
      await authorizeOn(l, a, l.integrator),
      landing({ attempt: 'x' })
    );
    await pause.signing();
    await l.w.authority.veto(await l.authorize(l.bob, 'review', ['src/**']), {
      view: 'main',
      reason: 'wait',
    });
    pause.release();
    await refused(landingNow, 'vetoed');
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toBeNull();
  });

  test('the policy changed while it signs: its evidence is stale', async () => {
    const { l, a, pause } = await held([MAIN_RULE]);
    const evidence = await l.evidence(candidate(null));
    const landingNow = a.authority.land(
      await authorizeOn(l, a, l.integrator),
      landing({ attempt: 'x', evidence })
    );
    await pause.signing();
    await changePolicy(l.w, TENANT, l.admin, 0, l.body());
    pause.release();
    await refused(landingNow, 'stale_evidence');
  });

  test('a gate change after its last read: it commits, and its audit names the gates it read', async () => {
    const l = await landingWorld({ rules: [] });
    // Holds the landing's attempt reservation, which comes after its last
    // read of the gates.
    let reached = () => {};
    const reserving = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let go = () => {};
    const gone = new Promise<void>((resolve) => {
      go = resolve;
    });
    const backend = l.w.backend;
    const holding = new Proxy(backend, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'putIf') return call;
        return async (...args: unknown[]) => {
          if (String(args[0]).startsWith('authority/attempt/')) {
            reached();
            await gone;
          }
          return call(...args);
        };
      },
    });
    const a = await another({ ...l.w, backend: holding });
    const auth = await authorizeOn(l, a, l.integrator);
    const landingNow = a.authority.land(auth, landing({ attempt: 'x' }));
    await reserving;
    await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    go();
    const record = await landingNow;
    expect(record.version).toBe(0);
    // The audit says it decided before the revocation's entry (sequence 0).
    const [entry] = landAudits(await a.authority.audit(TENANT));
    expect(entry?.outcome).toBe('allow');
    expect(entry?.gates).toEqual({ policy: 0, revocations: 0, vetoes: 0 });
    // Every landing that reads after the revocation is refused.
    await refused(
      a.authority.land(
        auth,
        landing({ attempt: 'y', base: record.id, revision: 'rev-2' })
      ),
      'revoked'
    );
  });

  test('a revocation another call in the same process reads while the landing reads evidence: refused', async () => {
    const l = await landingWorld({ rules: [MAIN_RULE] });
    const evidence = await l.evidence(candidate(null));
    // Holds the landing's first evidence read.
    let reached = () => {};
    const reading = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let go = () => {};
    const gone = new Promise<void>((resolve) => {
      go = resolve;
    });
    let held = false;
    const backend = l.w.backend;
    const holding = new Proxy(backend, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop !== 'get') return call;
        return async (...args: unknown[]) => {
          if (!held && String(args[0]).startsWith('authority/evidence/')) {
            held = true;
            reached();
            await gone;
          }
          return call(...args);
        };
      },
    });
    const a = await another({ ...l.w, backend: holding });
    const landingNow = a.authority.land(
      await authorizeOn(l, a, l.integrator),
      landing({ attempt: 'x', evidence })
    );
    await reading;
    // Another process revokes the integrator, and another call in the
    // landing's process reads that before the landing reads its gates again.
    await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    await a.authority.refresh(TENANT);
    go();
    await refused(landingNow, 'revoked');
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toBeNull();
  });

  test('gates that keep changing: the landing gives up with conflict', async () => {
    const l = await landingWorld({ rules: [] });
    let signed = 0;
    const churn: ServiceSigner = {
      did: l.w.service.did,
      sign: async (message) => {
        signed += 1;
        // Another process revokes an unrelated credential every time.
        await revoke(l.w, TENANT, l.admin, {
          credential: await issue(l.w, l.runner, {
            tenant: TENANT,
            kind: 'worker',
            grants: [{ repo: 'app', scopes: ['execute'], paths: ['**'] }],
          }),
        });
        return l.w.service.sign(message);
      },
    };
    const a = await another(l.w, { signer: churn });
    await refused(
      a.authority.land(
        await authorizeOn(l, a, l.integrator),
        landing({ attempt: 'x' })
      ),
      'conflict'
    );
    expect(signed).toBe(8);
    expect(await l.w.authority.head(TENANT, 'app', 'main')).toBeNull();
  });
});

// A MemoryBackend whose next create of a key under `prefix` writes and then
// throws, the way a connection lost after the write leaves it.
class LosingBackend extends MemoryBackend {
  lose: string | undefined;

  override async putIfAbsent(key: string, value: Uint8Array): Promise<boolean> {
    const lose = this.lose !== undefined && key.startsWith(this.lose);
    const result = await super.putIfAbsent(key, value);
    if (lose) {
      this.lose = undefined;
      throw new Error('connection lost');
    }
    return result;
  }
}

describe('lost answers', () => {
  async function losing() {
    const backend = new LosingBackend();
    const l = await landingWorld({ backend, rules: [] });
    const b = await another(l.w);
    return { l, b, backend };
  }

  test('a revocation whose answer was lost is in force everywhere; the retry changes nothing', async () => {
    const { l, b, backend } = await losing();
    backend.lose = 'authority/revocation/';
    await rejectsWith(
      revoke(l.w, TENANT, l.admin, { did: l.integrator.did }),
      'connection lost'
    );
    await refused(authorizeOn(l, b, l.integrator), 'revoked');
    await revoke(l.w, TENANT, l.admin, { did: l.integrator.did });
    await refused(authorizeOn(l, b, l.integrator), 'revoked');
    expect(
      (await backend.list('authority/revocation/')).filter((k) =>
        k.includes('/log/')
      )
    ).toHaveLength(2);
  });

  test('a policy change whose answer was lost: the retry gets its version back', async () => {
    const { l, b, backend } = await losing();
    backend.lose = 'authority/policy/';
    await rejectsWith(
      changePolicy(l.w, TENANT, l.admin, 0, l.body([MAIN_RULE])),
      'connection lost'
    );
    // Retried through the other authority, which never saw the first try.
    const retried = (await changePolicy(
      b,
      TENANT,
      l.admin,
      0,
      l.body([MAIN_RULE])
    )) as {
      version: number;
    };
    expect(retried.version).toBe(1);
    expect(await backend.list('authority/policy/')).toHaveLength(2);
    // Another change written against the same version is still a conflict.
    await refused(changePolicy(b, TENANT, l.admin, 0, l.body([])), 'conflict');
  });

  test('a lost policy change that removed its own admin: the retry still gets its version', async () => {
    const { l, b, backend } = await losing();
    const other = Identity.create();
    const body = l.body([]);
    // The admin hands the tenant to another admin and leaves.
    const handover = { ...body, admins: [other.did] };
    backend.lose = 'authority/policy/';
    await rejectsWith(
      changePolicy(l.w, TENANT, l.admin, 0, handover),
      'connection lost'
    );
    // The other authority has read the new policy, so it no longer knows
    // the departed admin.
    expect((await b.authority.refresh(TENANT)).admins).toEqual([other.did]);
    const retried = (await changePolicy(b, TENANT, l.admin, 0, handover)) as {
      version: number;
    };
    expect(retried.version).toBe(1);
    // Anything else from the departed admin is still refused.
    await refused(
      changePolicy(b, TENANT, l.admin, 1, l.body([])),
      'not_a_member'
    );
  });

  test('a veto with an attempt whose answer was lost: the retry gets the same veto', async () => {
    const { l, b, backend } = await losing();
    backend.lose = 'authority/vetolog/';
    await rejectsWith(
      l.w.authority.veto(await l.authorize(l.alice, 'review'), {
        view: 'main',
        reason: 'hold',
        attempt: 'v-1',
      }),
      'connection lost'
    );
    const retried = await b.authority.veto(
      await authorizeOn(l, b, l.alice, 'review'),
      { view: 'main', reason: 'hold', attempt: 'v-1' }
    );
    const states = await l.w.authority.vetoes(TENANT, 'app', 'main');
    expect(states.map((s) => s.veto.id)).toEqual([retried.id]);
    expect(await backend.list('authority/vetolog/')).toHaveLength(1);
    // The retry wrote the copy older releases read, which the lost try had
    // not reached.
    expect(
      (await backend.list('authority/veto/')).filter((k) =>
        k.endsWith(retried.id)
      )
    ).toHaveLength(1);
    // The same attempt asking for another veto is refused.
    await refused(
      b.authority.veto(await authorizeOn(l, b, l.alice, 'review'), {
        view: 'main',
        reason: 'something else',
        attempt: 'v-1',
      }),
      'attempt_reused'
    );
  });

  test('a withdrawal whose answer was lost: the retry keeps the first time', async () => {
    const { l, b, backend } = await losing();
    const veto = await l.w.authority.veto(
      await l.authorize(l.alice, 'review'),
      {
        view: 'main',
        reason: 'hold',
      }
    );
    backend.lose = 'authority/vetolog/';
    await rejectsWith(
      l.w.authority.withdrawVeto(await l.authorize(l.alice, 'review'), {
        view: 'main',
        veto: veto.id,
      }),
      'connection lost'
    );
    const at = l.w.clock.now();
    l.w.clock.advance(60_000);
    await b.authority.withdrawVeto(await authorizeOn(l, b, l.alice, 'review'), {
      view: 'main',
      veto: veto.id,
    });
    const [state] = await b.authority.vetoes(TENANT, 'app', 'main');
    expect(state?.status).toBe('withdrawn');
    expect(state?.withdrawnAt).toBe(at);
    expect(await backend.list('authority/vetolog/')).toHaveLength(2);
    // And the copy of the withdrawal older releases read, with that time.
    const copy = (await backend.list('authority/veto/')).find((k) =>
      k.endsWith(`${veto.id}/withdrawn`)
    );
    const stored = await backend.get(copy ?? '');
    expect(
      stored === undefined ? null : (decodeRecord(stored) as { at: number }).at
    ).toBe(at);
  });

  test('a landing whose answer was lost: the retry through another authority gets the record', async () => {
    const { l, b, backend } = await losing();
    backend.lose = 'authority/head/';
    await rejectsWith(l.land({ attempt: 'once' }), 'connection lost');
    const record = await b.authority.land(
      await authorizeOn(l, b, l.integrator),
      landing({ attempt: 'once' })
    );
    expect(record.attempt).toBe('once');
    expect(await backend.list('authority/head/')).toHaveLength(1);
  });

  test('one attempt on two views makes two vetoes with their own ids', async () => {
    const { l } = await losing();
    const auth = await l.authorize(l.alice, 'review');
    const main = await l.w.authority.veto(auth, {
      view: 'main',
      reason: 'hold',
      attempt: 'same',
    });
    const other = await l.w.authority.veto(auth, {
      view: 'release',
      reason: 'hold',
      attempt: 'same',
    });
    expect(main.id).not.toBe(other.id);
  });

  test('a revocation log entry stored under another sequence is refused', async () => {
    const { b, backend } = await losing();
    await backend.put(
      `authority/revocation/${TENANT}/log/${'0'.repeat(12)}`,
      encodeRecord({
        tenant: TENANT,
        seq: 7,
        credential: 'x',
        at: 0,
        by: '',
      })
    );
    await refused(b.authority.refresh(TENANT), 'invalid_claim');
    // A process that opens on that store refuses it the same way.
    await refused(
      Authority.open({ backend, signer: b.service, now: b.clock.now }),
      'invalid_claim'
    );
  });

  test('a redemption whose answer was lost cannot be redeemed again', async () => {
    const { l, b, backend } = await losing();
    const ticket = await l.w.authority.queue(
      await l.authorize(l.integrator, 'integrate')
    );
    backend.lose = 'authority/ticket/';
    await rejectsWith(l.w.authority.redeem(ticket), 'connection lost');
    await refused(b.authority.redeem(ticket), 'ticket_used');
  });
});

describe('a hot view, separate views and separate tenants', () => {
  test('eight authorities landing on one view: every landing lands once, in one chain', async () => {
    const l = await landingWorld({ rules: [] });
    const authorities = [
      l.w,
      ...(await Promise.all([1, 2, 3, 4, 5, 6, 7].map(() => another(l.w)))),
    ];
    let staleHeads = 0;
    const landed: ServiceHeadRecordV2[] = [];
    await Promise.all(
      authorities.map(async (on, n) => {
        for (let i = 0; i < 5; i++) {
          const attempt = `p${n}-${i}`;
          for (;;) {
            const base =
              (await on.authority.head(TENANT, 'app', 'main'))?.id ?? null;
            try {
              landed.push(
                await on.authority.land(
                  await authorizeOn(l, on, l.integrator),
                  landing({ attempt, base, revision: attempt })
                )
              );
              break;
            } catch (error) {
              if ((error as AuthorityError).code !== 'stale_head') throw error;
              staleHeads += 1;
            }
          }
        }
      })
    );
    expect(landed).toHaveLength(40);
    const chain: ServiceHeadRecordV2[] = [];
    for (let v = 0; ; v++) {
      const record = await l.w.authority.headAt(TENANT, 'app', 'main', v);
      if (record === null) break;
      chain.push(record as ServiceHeadRecordV2);
    }
    expect(chain).toHaveLength(40);
    chain.forEach((record, v) => {
      expect(record.version).toBe(v);
      expect(record.previous).toBe(v === 0 ? null : (chain[v - 1]?.id ?? ''));
    });
    expect(new Set(chain.map((r) => r.attempt)).size).toBe(40);
    // They really contended.
    expect(staleHeads).toBeGreaterThan(0);
  });

  test('in one process, landings on different views sign at the same time; on one view they take turns', async () => {
    const l = await landingWorld({ rules: [] });
    let inFlight = 0;
    let most = 0;
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const counting: ServiceSigner = {
      did: l.w.service.did,
      sign: async (message) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        if (inFlight === 4) open();
        // Waits until four landings sign together, or 200 ms.
        await Promise.race([opened, Bun.sleep(200)]);
        inFlight -= 1;
        return l.w.service.sign(message);
      },
    };
    const a = await another(l.w, { signer: counting });
    const auth = await authorizeOn(l, a, l.integrator);
    await Promise.all(
      ['v1', 'v2', 'v3', 'v4'].map((view) =>
        a.authority.land(auth, landing({ attempt: view, view }))
      )
    );
    expect(most).toBe(4);

    most = 0;
    const results = await Promise.allSettled(
      ['s1', 's2', 's3', 's4'].map((attempt) =>
        a.authority.land(
          auth,
          landing({ attempt, view: 'same', revision: attempt })
        )
      )
    );
    expect(most).toBe(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  test('a revocation in one tenant does not wait for a landing held in another', async () => {
    const l = await landingWorld({ rules: [] });
    const pause = pausing(l.w.service);
    const a = await another(l.w, { signer: pause.signer });
    const other = Identity.create();
    const agent = Identity.create();
    await a.authority.createTenant(
      'beta',
      policy(
        [other],
        [
          member(agent, 'agent', [
            { repo: 'x', scopes: ['read'], paths: ['**'] },
          ]),
        ]
      )
    );
    const landingNow = a.authority.land(
      await authorizeOn(l, a, l.integrator),
      landing({ attempt: 'held' })
    );
    await pause.signing();
    // Same authority, other tenant: done while acme's landing is held.
    await revoke(a, 'beta', other, { did: agent.did });
    pause.release();
    expect((await landingNow).version).toBe(0);
  });
});

describe('clocks', () => {
  test('a DID revocation catches a credential a process with a fast clock issued just before', async () => {
    const l = await landingWorld({ rules: [] });
    const fast = new Clock(l.w.clock.now() + 500);
    const ahead = await another(l.w, { now: fast.now });
    const agent = Identity.create();
    const token = await issue(ahead, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants: [{ repo: 'app', scopes: ['integrate'], paths: ['**'] }],
    });
    // The revoking process's clock is 500 ms behind the issuer's.
    await revoke(l.w, TENANT, l.admin, { did: agent.did });
    const action = {
      scope: 'integrate' as const,
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    };
    await refused(use(l.w, agent, token, action), 'revoked');
    await refused(use(ahead, agent, token, action), 'revoked');
  });

  test('with no allowance for clock skew, that credential would have survived', async () => {
    const l = await landingWorld({ rules: [] });
    const fast = new Clock(l.w.clock.now() + 500);
    const ahead = await another(l.w, { now: fast.now });
    const strict = await Authority.open({
      backend: l.w.backend,
      signer: l.w.service,
      now: l.w.clock.now,
      clockSkewMs: 0,
    });
    const agent = Identity.create();
    const token = await issue(ahead, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants: [{ repo: 'app', scopes: ['integrate'], paths: ['**'] }],
    });
    await revoke({ ...l.w, authority: strict }, TENANT, l.admin, {
      did: agent.did,
    });
    const authorization = await use(ahead, agent, token, {
      scope: 'integrate',
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    });
    expect(authorization.subject).toBe(agent.did);
  });

  test('a second DID revocation by a process whose clock reads earlier still catches credentials dated past the first', async () => {
    const l = await landingWorld({ rules: [] });
    const ahead = await another(l.w, {
      now: new Clock(l.w.clock.now() + 500).now,
    });
    const behind = await another(l.w, {
      now: new Clock(l.w.clock.now() - 500).now,
    });
    const agent = Identity.create();
    const grants = [
      { repo: 'app', scopes: ['integrate' as const], paths: ['**'] },
    ];
    // The first revocation, by the process whose clock runs ahead.
    await revoke(ahead, TENANT, l.admin, { did: agent.did });
    // A credential issued after it is dated just past its reach.
    const token = await issue(l.w, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants,
    });
    const action = {
      scope: 'integrate' as const,
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    };
    await use(l.w, agent, token, action);
    // A second revocation, later in real time, by the process whose clock
    // runs behind both.
    await revoke(behind, TENANT, l.admin, { did: agent.did });
    for (const on of [l.w, ahead, behind]) {
      await refused(use(on, agent, token, action), 'revoked');
    }
  });

  test('a credential issued after a DID revocation works at once, wherever it is issued', async () => {
    const l = await landingWorld({ rules: [] });
    const slow = new Clock(l.w.clock.now() - 200);
    const behind = await another(l.w, { now: slow.now });
    const agent = Identity.create();
    const grants = [
      { repo: 'app', scopes: ['integrate' as const], paths: ['**'] },
    ];
    const old = await issue(l.w, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants,
    });
    await revoke(l.w, TENANT, l.admin, { did: agent.did });
    const fresh = await issue(behind, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants,
    });
    const action = {
      scope: 'integrate' as const,
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    };
    await refused(use(behind, agent, old, action), 'revoked');
    await use(behind, agent, fresh, action);
    await use(l.w, agent, fresh, action);
  });

  test('clockSkewMs is checked', async () => {
    const backend = new MemoryBackend();
    const service = Identity.create();
    for (const clockSkewMs of [-1, 1.5, 6 * 60 * 1000]) {
      await rejectsWith(
        Authority.open({ backend, signer: service, clockSkewMs }),
        'clockSkewMs'
      );
    }
    // Under half the proof window, so a credential dated past a revocation
    // is never from the future.
    await rejectsWith(
      Authority.open({
        backend,
        signer: service,
        proofSkewMs: 1000,
        clockSkewMs: 500,
      }),
      'clockSkewMs must be 0..499'
    );
  });

  test('with a short proof window, a credential issued after a DID revocation still works', async () => {
    const l = await landingWorld({ rules: [] });
    const tight = await Authority.open({
      backend: l.w.backend,
      signer: l.w.service,
      now: l.w.clock.now,
      proofSkewMs: 1000,
    });
    const on: World = { ...l.w, authority: tight };
    const agent = Identity.create();
    const grants = [
      { repo: 'app', scopes: ['integrate' as const], paths: ['**'] },
    ];
    await revoke(on, TENANT, l.admin, { did: agent.did });
    const token = await issue(on, l.lead, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants,
    });
    await use(on, agent, token, {
      scope: 'integrate',
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    });
  });
});
