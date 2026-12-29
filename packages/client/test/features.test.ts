import { signDelegation } from '@thaddeus.run/agent';
import { Workspace } from '@thaddeus.run/fs';
import { Identity, PublicIdentity, ready } from '@thaddeus.run/identity';
import { signHead, signServedHead } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { type Repo, signRelease } from '@thaddeus.run/platform';
import {
  REPUTATION_ARCHIVE_FORMAT,
  signClaim,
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
  encodeContribution,
  encodeDelegation,
  encodeRelease,
  encodeReviewRecord,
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

      expect(await outside.verifyRepository('r')).toMatchObject({
        code: 'unverifiable_host',
        unresolvedVetoTargets: [op1.id],
      });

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

      await writer.revokeReviewer(
        'r',
        signReviewRevocation(
          { repo: 'r', grant: 'a'.repeat(64), reason: 'preemptive', at: AT },
          owner
        )
      );
      expect(await outside.verifyRepository('r')).toMatchObject({
        code: 'unverifiable_host',
        unresolvedVetoTargets: [],
      });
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

test('THA-58: verify fresh paged history and distinguish a trusted rollback from omission', async () => {
  const owner = Identity.create();
  const host = Identity.create();
  const guest = Identity.create();
  const srv = createServer({
    backend: new MemoryBackend(),
    host,
    servedHeadSigner: host,
    defaultPageSize: 1,
  });
  const { client, heads, repo } = await seedFile(owner, srv.fetch.bind(srv));
  const release = signRelease(
    {
      repo: 'r',
      view: 'main',
      at: AT,
      tag: 'v1',
      heads,
      commits: heads,
      artifacts: [],
      notes: null,
    },
    owner
  );
  await client.createRelease(
    'r',
    release,
    signClaim({ repo: 'r', kind: 'release', ref: release.id, at: AT }, owner)
  );
  const delegation = signDelegation(
    { agent: guest.did, paths: ['**'], maxChanges: 2, maxSpend: 1 },
    owner
  );
  await client.grant('r', delegation);
  const veto = signScopedVeto(
    { repo: 'r', grant: 'owner', op: heads[0], reason: 'pause', at: AT },
    owner
  );
  await client.pushVetoes('r', [veto]);
  // A portable proof can name a different server's repository with the same name.
  await client.importReputation({
    format: REPUTATION_ARCHIVE_FORMAT,
    subject: owner.did,
    contributions: [
      signContribution(
        { repo: 'r', kind: 'release', ref: 'foreign-release', at: AT },
        owner,
        guest
      ),
    ],
  });
  const first = await client.verifyRepository('r');
  expect(first).toMatchObject({
    code: 'unverifiable_host',
    counts: {
      ops: 1,
      capabilities: 1,
      delegations: 1,
      releases: 1,
      vetoes: 1,
      contributions: 1,
      attestations: 1,
    },
  });
  const [pin] = first.checkpoints;
  const verify = (checkpoint: unknown) =>
    client.verifyRepository('r', { checkpoints: [checkpoint] });
  expect(await verify(pin)).toMatchObject({
    code: 'verified',
    compared: ['main'],
  });
  const tip = (await client.clone('r', new MemoryBackend())).head;
  const next = signHead(
    {
      repo: 'r',
      view: 'main',
      version: tip.version + 1,
      previous: tip.id,
      heads: tip.heads,
    },
    owner
  );
  const later = await signServedHead(next, host, { previous: pin, at: pin.at });
  expect((await verify(later)).code).toBe('rollback');
  const fork = await signServedHead(tip, host, { at: AT });
  expect((await verify(fork)).code).toBe('known_checkpoint_omission');
  expect((await verify({ ...pin, sig: '0'.repeat(128) })).code).toBe(
    'bad_signature'
  );

  // Change one record in an otherwise genuine response. Ordinary list/clone
  // calls can silently skip invalid records, which an audit must never do.
  const forged = new Uint8Array(64);
  const other = signDelegation(delegation, guest);
  const proof = signContribution(
    { repo: 'r', ref: release.id, kind: 'release', at: AT },
    owner,
    host
  );
  const cases: [string, string, string, typeof first.code][] = [
    ['grants', 'records', encodeDelegation(other), 'inconsistent_binding'],
    [
      'grants',
      'records',
      encodeDelegation({ ...delegation, sig: forged }),
      'bad_signature',
    ],
    [
      'releases',
      'records',
      encodeRelease({ ...release, sig: forged }),
      'bad_signature',
    ],
    [
      'releases',
      'records',
      encodeRelease(signRelease({ ...release, commits: [] }, owner)),
      'inconsistent_binding',
    ],
    [
      'contributions',
      'contributions',
      encodeContribution({ ...proof, host_sig: forged }),
      'bad_signature',
    ],
    [
      'contributions',
      'contributions',
      encodeContribution({ ...proof, subj_sig: forged }),
      'bad_signature',
    ],
    [
      'contributions',
      'contributions',
      encodeContribution(signContribution(proof, guest, host)),
      'inconsistent_binding',
    ],
    [
      'contributions',
      'contributions',
      encodeContribution(signContribution(proof, owner, guest)),
      'unverifiable_host',
    ],
    [
      'pull',
      'caps',
      encodeCapability({
        ...issueCapability({
          object: 'other',
          contentKey: newContentKey(),
          grantee: owner.toPublic(),
          grantedBy: owner,
        }),
        sig: forged,
      }),
      'bad_signature',
    ],
    [
      'pull',
      'review',
      encodeReviewRecord({
        kind: 'veto',
        veto: { ...veto, sig: forged },
        receivedAt: 1,
      }),
      'bad_signature',
    ],
  ];
  for (const [path, field, wire, code] of cases) {
    const reader = new Client('http://t', guest, async (req) => {
      const response = await srv.fetch(req);
      if (!new URL(req.url).pathname.endsWith('/' + path)) return response;
      const body = (await response.json()) as Record<
        string,
        (string | { record: string })[]
      >;
      const first = body[field]?.[0];
      if (typeof first === 'string') body[field][0] = wire;
      else if (first !== undefined) first.record = wire;
      return Response.json(body);
    });
    expect(
      (await reader.verifyRepository('r', { checkpoints: [pin] })).code,
      field
    ).toBe(code);
  }
  // The new view shares main's operation, but needs its own independent evidence.
  await client.createView('r', repo, 'feature', heads);
  const partial = await verify(pin);
  expect(partial).toMatchObject({
    code: 'unverifiable_host',
    counts: { views: 2, ops: 1 },
  });
  await client.revoke('r', guest.did);
  expect(await client.listGrants('r')).toEqual([]);
  expect(
    await client.verifyRepository('r', { checkpoints: partial.checkpoints })
  ).toMatchObject({
    code: 'verified',
    counts: { delegations: 1, ops: 1 },
  });
  await srv.close();
});

test('verification reports missing signed operations and an offline receipt signer', async () => {
  const backend = new MemoryBackend();
  const owner = Identity.create();
  const server = createServer({ backend });
  const { heads } = await seedFile(owner, server.fetch.bind(server));
  await server.close();
  const offline = createServer({
    backend,
    servedHeadSigner: {
      did: Identity.create().did,
      sign() {
        throw new Error('offline');
      },
    },
  });
  const audit = (srv: typeof server) =>
    new Client('http://t', owner, srv.fetch.bind(srv)).verifyRepository('r');
  expect(await audit(offline)).toMatchObject({
    code: 'unverifiable_host',
    message: 'served head unavailable',
  });
  await offline.close();
  await backend.delete(`repo/r/op/${heads[0]}`);
  const incomplete = createServer({ backend });
  expect(await audit(incomplete)).toMatchObject({
    code: 'inconsistent_binding',
    message: 'snapshot omits a signed head or ancestor',
  });
  await incomplete.close();
});
