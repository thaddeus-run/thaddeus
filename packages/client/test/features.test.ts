import { signDelegation } from '@thaddeus.run/agent';
import { Workspace } from '@thaddeus.run/fs';
import { Identity, PublicIdentity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { type Repo, signRelease } from '@thaddeus.run/platform';
import {
  REPUTATION_ARCHIVE_FORMAT,
  signContribution,
} from '@thaddeus.run/reputation';
import {
  reviewerCapabilityId,
  signReviewerCapability,
  signReviewRevocation,
  signScopedVeto,
  signVetoWithdrawal,
  vetoId,
} from '@thaddeus.run/review';
import {
  createServer,
  encodeCapability,
  encodeDelegation,
  encodeRelease,
} from '@thaddeus.run/server';
import {
  issueCapability,
  MemoryStore,
  newContentKey,
  publicIdentity,
} from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { Client } from '../src/client';
import { reachablePids, reshareObjects } from '../src/share';

beforeAll(ready);

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const AT = '2026-07-09T12:00:00.000Z';

async function failMsg(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error('expected rejection');
}

async function seedFile(
  owner: Identity,
  fetchImpl: (req: Request) => Promise<Response>,
  path = 'a.txt',
  text = 'hello'
) {
  const client = new Client('http://t', owner, fetchImpl);
  await client.createRepo('r');
  const { repo } = await client.clone('r', new MemoryBackend());
  const ws = Workspace.open(repo.log, repo.store, {
    source: 'main',
    reader: owner,
    name: 'w',
  });
  ws.write(path, enc(text));
  await ws.commit(owner);
  const heads = [...repo.log.heads('w')];
  await client.push('r', repo, heads);
  await client.land('r', repo, heads, 'main');
  const ref = repo.log.materialize('w', owner).get(path)!.ref!;
  return { client, repo, heads, ref };
}

async function readMain(
  repo: Repo,
  who: Identity,
  path: string
): Promise<string> {
  const ref = repo.log.materialize('main', who).get(path)!.ref!;
  return dec(await repo.store.get(ref, who));
}

describe('Client grants, sharing, and timed reveals', () => {
  test('grant/revoke lifecycle, pinned-owner member filtering, reshare idempotency, and cap-union', async () => {
    const [owner, bob, cId, dId] = Array.from({ length: 4 }, () =>
      Identity.create()
    );
    const srv = createServer({ backend: new MemoryBackend() });
    const fetch = srv.fetch.bind(srv);
    const { client, repo, heads } = await seedFile(owner, fetch);

    expect(await client.members('r', repo)).toEqual([owner.did]);
    const del = signDelegation(
      { agent: bob.did, paths: ['src/**'], maxChanges: 10, maxSpend: 100 },
      owner
    );
    expect((await client.grant('r', del)).agent).toBe(bob.did);
    expect((await client.listGrants('r'))[0]?.agent).toBe(bob.did);
    expect((await client.members('r', repo)).sort()).toEqual(
      [owner.did, bob.did].sort()
    );

    // Hostile server grants: only valid delegations signed by locally pinned owner count.
    const hostile = new Client('http://t', owner, () =>
      Promise.resolve(
        Response.json({
          grants: [
            encodeDelegation(
              signDelegation(
                { agent: cId.did, paths: ['**'], maxChanges: 1, maxSpend: 1 },
                cId
              )
            ),
            encodeDelegation(
              signDelegation(
                {
                  agent: 'not-a-did',
                  paths: ['**'],
                  maxChanges: 1,
                  maxSpend: 1,
                },
                owner
              )
            ),
            encodeDelegation(del),
          ],
          nextCursor: null,
        })
      )
    );
    expect(await hostile.members('r', repo)).toEqual(
      [owner.did, bob.did].sort()
    );
    expect((await client.revoke('r', bob.did)).revoked).toBe(true);
    expect(await client.listGrants('r')).toHaveLength(0);
    expect(await client.members('r', repo)).toEqual([owner.did]);

    // Reshare, skip undecryptable granter, and preserve cap across stale push.
    const bobClient = new Client('http://t', bob, fetch);
    const before = await bobClient.clone('r', new MemoryBackend());
    expect(await failMsg(readMain(before.repo, bob, 'a.txt'))).toContain(
      'access denied'
    );
    const stale = await client.clone('r', new MemoryBackend());
    const pids = reachablePids(repo, heads);
    expect(
      await reshareObjects(repo, pids, [PublicIdentity.fromDid(bob.did)], owner)
    ).toBe(1);
    expect(
      await reshareObjects(repo, pids, [PublicIdentity.fromDid(bob.did)], owner)
    ).toBe(0);
    await client.push('r', repo, heads);
    await client.push('r', stale.repo, [...stale.heads]);
    expect(
      await readMain(
        (await bobClient.clone('r', new MemoryBackend())).repo,
        bob,
        'a.txt'
      )
    ).toBe('hello');

    const cRepo = (
      await new Client('http://t', cId, fetch).clone('r', new MemoryBackend())
    ).repo;
    expect(
      await reshareObjects(
        cRepo,
        reachablePids(cRepo, heads),
        [PublicIdentity.fromDid(dId.did)],
        cId
      )
    ).toBe(0);
  });

  test('timed reveal ignores forged/404 pending endpoints, schedules/triggers, and survives recall rotation', async () => {
    const [owner, attacker, delegate, outsider] = Array.from(
      { length: 4 },
      () => Identity.create()
    );
    const localStore = new MemoryStore();
    const localRef = await localStore.put(enc('private'), owner);
    const forgedCap = issueCapability({
      object: localRef.plaintext_id,
      contentKey: newContentKey(),
      grantee: publicIdentity().toPublic(),
      grantedBy: attacker,
      notBefore: AT,
    });
    const forgedClient = new Client('http://t', owner, () =>
      Promise.resolve(
        Response.json({ capabilities: [encodeCapability(forgedCap)] })
      )
    );
    expect(
      await forgedClient.syncPendingReveals('r', localStore, [
        localRef.plaintext_id,
      ])
    ).toBe(0);
    expect(localStore.pendingReveals(localRef.plaintext_id)).toHaveLength(0);
    const preP7 = new Client('http://t', owner, () =>
      Promise.resolve(new Response('not found', { status: 404 }))
    );
    expect(
      await preP7.syncPendingReveals('r', localStore, [localRef.plaintext_id])
    ).toBe(0);

    let clock = new Date().toISOString();
    const srv = createServer({
      backend: new MemoryBackend(),
      now: () => clock,
    });
    const { client, repo, ref } = await seedFile(
      owner,
      srv.fetch.bind(srv),
      'launch.md',
      'rotated'
    );
    const at = new Date(Date.parse(clock) + 60_000).toISOString();
    expect(await client.scheduleReveal('r', repo.store, ref, at)).toMatchObject(
      {
        object: ref.plaintext_id,
        at,
        scheduled: true,
        released: false,
        public: false,
      }
    );
    expect(await client.reveal('r', repo.store, ref)).toMatchObject({
      object: ref.plaintext_id,
      released: false,
      public: false,
    });

    // Sync pending reveals from a second owner clone while promotion races on server.
    let promoted = false;
    const otherClient = new Client('http://t', owner, async (req) => {
      if (
        !promoted &&
        new URL(req.url).pathname === '/repos/r/reveals/pending'
      ) {
        promoted = true;
        clock = at;
        expect(await srv.revealDue()).toBe(1);
      }
      return srv.fetch(req);
    });
    const { repo: other } = await otherClient.clone('r', new MemoryBackend());
    const otherRef = other.log
      .materialize('main', owner)
      .get('launch.md')!.ref!;
    expect(other.store.pendingReveals(otherRef.plaintext_id)).toHaveLength(0);
    expect(
      await otherClient.syncPendingReveals('r', other.store, [
        otherRef.plaintext_id,
      ])
    ).toBe(1);
    await other.store.grant(otherRef, delegate.toPublic(), owner);
    await other.store.revoke(otherRef, delegate.toPublic(), owner);
    await otherClient.revoke('r', delegate.did, {
      repo: other,
      heads: [...other.log.heads('main')],
    });
    expect(promoted).toBe(true);
    expect(await srv.revealDue()).toBe(1);

    const pubRepo = (
      await new Client('http://t', outsider, srv.fetch.bind(srv)).clone(
        'r',
        new MemoryBackend()
      )
    ).repo;
    const pubRef = pubRepo.log
      .materialize('main', outsider)
      .get('launch.md')!.ref!;
    expect(dec(await pubRepo.store.get(pubRef, outsider, at))).toBe('rotated');
  });
});

describe('Client releases, portable reputation, and HTTP review', () => {
  test('signed releases CRUD, duplicate rejection, and wrong-repo rejection', async () => {
    const owner = Identity.create();
    const srv = createServer({ backend: new MemoryBackend() });
    const c = new Client('http://t', owner, srv.fetch.bind(srv));
    await c.createRepo('r');
    const r1 = signRelease(
      {
        repo: 'r',
        tag: 'v1',
        view: 'main',
        at: AT,
        heads: [],
        commits: [],
        notes: 'seed',
        artifacts: [],
      },
      owner
    );
    const r2 = signRelease({ ...r1, tag: 'v2' }, owner);
    expect(await c.createRelease('r', r1)).toEqual(r1);
    expect(await c.createReleaseWithOutcome('r', r2)).toMatchObject({
      release: r2,
      attestations: { received: 0, issued: 0 },
    });
    expect(await c.listReleases('r')).toEqual([r1, r2]);
    expect(await c.getRelease('r', 'v1')).toEqual(r1);
    expect(await failMsg(c.createRelease('r', r1))).toContain(
      'release tag v1 already exists'
    );

    const wire = encodeRelease(
      signRelease({ ...r1, repo: 'other', notes: null }, owner)
    );
    const badSrv = new Client('http://t', owner, (req) =>
      Promise.resolve(
        Response.json(
          req.url.endsWith('/v1') ? { release: wire } : { releases: [wire] }
        )
      )
    );
    expect(await badSrv.listReleases('r')).toEqual([]);
    expect(await failMsg(badSrv.getRelease('r', 'v1'))).toContain(
      'invalid release record'
    );
  });

  test('portable reputation imports, exports, survives trusted-host restart, and rejects non-subject', async () => {
    const [subject, other, host] = [
      Identity.create(),
      Identity.create(),
      Identity.create(),
    ];
    const backend = new MemoryBackend();
    const srv = createServer({ backend });
    const c = new Client('http://dest', subject, srv.fetch.bind(srv));
    const contrib = signContribution(
      { repo: 'acme/web', ref: 'op-1', kind: 'merge', at: AT },
      subject,
      host
    );
    const archive = {
      format: REPUTATION_ARCHIVE_FORMAT,
      subject: subject.did,
      contributions: [contrib],
    } as const;

    expect(await c.importReputation(archive)).toEqual({
      subject: subject.did,
      imported: 1,
      duplicates: 0,
      total: 1,
    });
    expect(await c.reputation(subject.did)).toMatchObject({
      attested: 0,
      counted: 0,
      untrusted: 1,
      claimed: 0,
    });
    expect((await c.exportReputation(subject.did)).contributions[0]).toEqual(
      contrib
    );
    expect(await c.importReputation(archive)).toMatchObject({
      imported: 0,
      duplicates: 1,
      total: 1,
    });
    expect(
      await failMsg(
        new Client('http://dest', other, srv.fetch.bind(srv)).importReputation(
          archive
        )
      )
    ).toContain('only the archive subject');

    const restarted = createServer({
      backend,
      trustedReputationHosts: [host.did],
    });
    const after = new Client(
      'http://dest',
      subject,
      restarted.fetch.bind(restarted)
    );
    expect(await after.reputation(subject.did)).toMatchObject({
      attested: 1,
      counted: 1,
      untrusted: 0,
      byKind: { merge: 1 },
    });
  });

  test('live HTTP review lifecycle, cross-repo isolation, withdrawal, revocation, and mirror pull', async () => {
    const server = createServer({
      backend: new MemoryBackend(),
      defaultPageSize: 2,
    });
    const http = Bun.serve({ port: 0, fetch: server.fetch });
    const [owner, reviewer] = [Identity.create(), Identity.create()];
    const base = `http://localhost:${http.port}`;
    const writer = new Client(base, owner);
    const outside = new Client(base, reviewer);
    try {
      await writer.createRepo('r');
      await writer.createRepo('second');
      const { repo } = await writer.clone('r', new MemoryBackend());
      const ws1 = Workspace.open(repo.log, repo.store, {
        source: 'main',
        name: 'c1',
        reader: owner,
      });
      ws1.write('src/auth.ts', enc('first'));
      const [op1] = await ws1.commit(owner);
      expect((await writer.push('r', repo, [op1.id])).accepted.ops).toBe(1);

      const cap = signReviewerCapability(
        {
          repo: 'r',
          reviewer: reviewer.did,
          paths: ['src/**'],
          nonce: 'n1',
          at: new Date().toISOString(),
          maxVetoesPerHour: 60,
          maxActiveVetoes: 256,
        },
        owner
      );
      const grant = (await writer.grantReviewer('r', cap)).grant;
      expect(grant).toBe(reviewerCapabilityId(cap));
      expect(await outside.listReviewers('r', owner.did)).toHaveLength(1);
      expect(await outside.listReviewers('r', reviewer.did)).toHaveLength(0);

      const v1 = signScopedVeto(
        {
          repo: 'r',
          grant,
          op: op1.id,
          reason: 'guard',
          at: new Date().toISOString(),
        },
        reviewer
      );
      expect((await outside.pushVetoes('r', [v1])).accepted.veto).toBe(1);
      expect((await outside.pushVetoes('second', [v1])).accepted.veto).toBe(0);
      expect((await writer.land('r', repo, [op1.id])).landed).toBe(false);
      expect(await failMsg(outside.push('r', repo, [op1.id]))).toBeTruthy();
      expect(
        (await outside.reviewHistory('r')).some(
          (e) => e.id === vetoId(v1) && e.status === 'active'
        )
      ).toBe(true);

      const wd = signVetoWithdrawal(
        {
          repo: 'r',
          veto: vetoId(v1),
          reason: 'ok',
          at: new Date().toISOString(),
        },
        reviewer
      );
      expect((await outside.withdrawVeto('r', wd)).withdrawn).toBe(true);
      expect((await writer.land('r', repo, [op1.id])).landed).toBe(true);
      const mb = new MemoryBackend();
      const mirror = await outside.clone('r', mb, 'main', {
        expectedOwner: owner.did,
      });
      expect(mirror.reviews.status(v1, op1)).toBe('withdrawn');
      expect(mirror.vetoes.forOp(op1.id)).toHaveLength(1);

      const ws2 = Workspace.open(repo.log, repo.store, {
        source: 'main',
        name: 'c2',
        reader: owner,
      });
      ws2.write('src/second.ts', enc('second'));
      const [op2] = await ws2.commit(owner);
      expect(
        (await writer.push('r', repo, [op2.id])).accepted.ops
      ).toBeGreaterThan(0);
      const v2 = signScopedVeto(
        {
          repo: 'r',
          grant,
          op: op2.id,
          reason: 'check',
          at: new Date().toISOString(),
        },
        reviewer
      );
      await outside.pushVetoes('r', [v2]);
      await writer.revokeReviewer(
        'r',
        signReviewRevocation(
          { repo: 'r', grant, reason: 'done', at: new Date().toISOString() },
          owner
        )
      );
      expect(await outside.listReviewers('r', owner.did)).toHaveLength(0);
      expect((await writer.land('r', repo, [op2.id])).landed).toBe(true);

      const pulled = await outside.pull('r', mirror.repo, mb);
      expect(pulled.reviews.status(v2, op2)).toBe('revoked');
      expect(pulled.reviews.status(v1, op1)).toBe('withdrawn');
      const sec = await writer.clone('second', new MemoryBackend());
      expect([sec.heads.length, [...sec.reviews.events()].length]).toEqual([
        0, 0,
      ]);
    } finally {
      await http.stop(true);
      await server.close();
    }
  });
});
