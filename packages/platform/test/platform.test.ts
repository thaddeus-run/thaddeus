import { Workspace } from '@thaddeus.run/fs';
import { Identity, ready } from '@thaddeus.run/identity';
import { signHead } from '@thaddeus.run/log';
import { ProvenanceLog } from '@thaddeus.run/provenance';
import { ReputationLog, signContribution } from '@thaddeus.run/reputation';
import { VetoLog } from '@thaddeus.run/review';
import { type Backend, scanKeys } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { Platform, type Repo } from '../src/platform';
import {
  allowAll,
  blockOnConflict,
  blockOnVeto,
  type LandPolicy,
  requirePassingChecks,
  requireReputationTier,
} from '../src/policy';
import {
  canonicalRelease,
  type ReleaseFields,
  releaseId,
  signRelease,
  verifyRelease,
} from '../src/release';

beforeAll(ready);

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function memoryBackend(): Backend {
  const m = new Map<string, Uint8Array>();
  return {
    put: (k, b) => {
      m.set(k, new Uint8Array(b));
      return Promise.resolve();
    },
    get: (k) => {
      const v = m.get(k);
      return Promise.resolve(v === undefined ? undefined : new Uint8Array(v));
    },
    openScan: (p) => Promise.resolve(scanKeys(m.keys(), p)),
    list: (p) => Promise.resolve([...m.keys()].filter((k) => k.startsWith(p))),
    delete: (k) => {
      m.delete(k);
      return Promise.resolve();
    },
  };
}

async function branch(
  repo: Repo,
  name: string,
  path: string,
  body: string,
  author: Identity
) {
  const ws = Workspace.open(repo.log, repo.store, {
    source: 'main',
    reader: author,
    name,
  });
  ws.write(path, enc(body));
  return ws.commit(author);
}

function all(...policies: LandPolicy[]): LandPolicy {
  return async (p) => {
    for (const pol of policies) {
      const d = await pol(p);
      if (!d.allow) return d;
    }
    return { allow: true };
  };
}

describe('Platform scopes and signed releases', () => {
  test('repos are idempotent, auto-vivified on open, sorted, and isolated', async () => {
    const platform = new Platform();
    const a = platform.createRepo('acme/web');
    expect(a.heads('main')).toEqual([]);
    expect(platform.createRepo('acme/web')).toBe(a);
    const v = platform.open('acme/agent-run');
    expect(platform.repos()).toEqual(['acme/agent-run', 'acme/web']);

    const author = Identity.create();
    const op = await a.log.write('main', 'x.rs', enc('x'), author);
    expect(a.log.verify(op.id)).toBe(true);
    expect(v.log.verify(op.id)).toBe(false);
    expect(a.store).not.toBe(v.store);
  });

  test('signed releases are deterministic and reject tampering or malformed fields', () => {
    const signer = Identity.create();
    const fields: ReleaseFields = {
      repo: 'acme/web',
      tag: 'v1.2.3',
      view: 'main',
      at: '2026-07-09T12:00:00.000Z',
      heads: ['head-b', 'head-a'],
      commits: ['op-1', 'op-2'],
      notes: 'First public release',
      artifacts: [
        {
          name: 'web-linux-x64.tar.gz',
          uri: 'https://cdn.example/web-linux-x64.tar.gz',
          sha256:
            '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
          size: 5,
          mediaType: 'application/gzip',
        },
      ],
    };
    const rel = signRelease(fields, signer);
    expect(rel.id).toBe(releaseId(fields, signer.did));
    expect(rel.sig).toEqual(signer.sign(canonicalRelease(fields, signer.did)));
    expect(verifyRelease(rel)).toBe(true);
    expect(
      verifyRelease({ ...rel, artifacts: [{ ...rel.artifacts[0], size: 6 }] })
    ).toBe(false);
    expect(verifyRelease({ ...rel, commits: [...rel.commits, 'op-3'] })).toBe(
      false
    );
    expect(
      verifyRelease({
        ...rel,
        artifacts: [{ ...rel.artifacts[0], sha256: 'not-a-hash' }],
      })
    ).toBe(false);
    expect(verifyRelease({ ...rel, sig: new Uint8Array(2) })).toBe(false);
  });
});

describe('Repo.land and Pillar 10 gates', () => {
  test('clean land, conflict block/allowAll, incomingOps diff, mirror check, and unknown view rejection', async () => {
    const repo = new Platform().createRepo('acme/api');
    const [alice, bob] = [Identity.create(), Identity.create()];
    const [aliceOp] = await branch(
      repo,
      'alice/rate',
      'src/rate.rs',
      '100',
      alice
    );
    await branch(repo, 'bob/rate', 'src/rate.rs', '200', bob);

    let seen = 0;
    const first = await repo.land({
      from: 'alice/rate',
      author: alice,
      policy: (p) => {
        seen = p.incomingOps.length;
        expect(p.incomingOps[0]?.id).toBe(aliceOp.id);
        return { allow: true };
      },
    });
    expect([first.landed, seen, first.conflicts.length]).toEqual([true, 1, 0]);
    expect(repo.heads('main')).toEqual(first.heads);
    expect(repo.store.verify(aliceOp.payload!.id)).toBe(true);
    expect(repo.log.publicView(aliceOp.id).kind).toBe('open');

    // Default blockOnConflict rejects bob without touching main.
    const mainBefore = repo.heads('main');
    const rejected = await repo.land({ from: 'bob/rate', author: bob });
    expect(rejected.landed).toBe(false);
    expect(rejected.reason).toContain('src/rate.rs');
    expect(repo.heads('main')).toEqual(mainBefore);
    const ref = repo.log.materialize('main', alice).get('src/rate.rs')!.ref!;
    expect(dec(await repo.store.get(ref, alice))).toBe('100');

    // Unknown view fails cleanly.
    const typo = await repo.land({ from: 'feat/missing', author: alice });
    expect(typo.landed).toBe(false);
    expect(typo.reason).toContain('feat/missing');
    expect(repo.heads('main')).toEqual(mainBefore);

    // allowAll lands bob and surfaces the collision.
    const forced = await repo.land({
      from: 'bob/rate',
      author: bob,
      policy: allowAll,
    });
    expect(forced.landed).toBe(true);
    expect(repo.conflicts('main').map((c) => c.path)).toContain('src/rate.rs');
  });

  test('reputation-tier, passing-checks, and standing human veto gates enforce fail-closed', async () => {
    const repo = new Platform().createRepo('acme/svc');
    const reps = new ReputationLog();
    const prov = new ProvenanceLog(repo.store);
    const vetoes = new VetoLog();
    const [host, senior, junior, ci, reviewer] = Array.from({ length: 5 }, () =>
      Identity.create()
    );
    for (let i = 0; i < 3; i++) {
      reps.append(
        signContribution(
          {
            repo: 'acme/svc',
            ref: `m-${i}`,
            kind: 'merge',
            at: '2026-07-01T00:00:00Z',
          },
          senior,
          host
        )
      );
    }

    const repGate = requireReputationTier(reps, 3, new Set([host.did]));
    await branch(repo, 's/1', 'src/a.rs', 'a', senior);
    expect(
      (await repo.land({ from: 's/1', author: senior, policy: repGate })).landed
    ).toBe(true);
    const h1 = repo.heads('main');
    await branch(repo, 'j/1', 'src/b.rs', 'b', junior);
    const repDeny = await repo.land({
      from: 'j/1',
      author: junior,
      policy: repGate,
    });
    expect(repDeny.landed).toBe(false);
    expect(repDeny.reason).toContain('tier');
    expect(repo.heads('main')).toEqual(h1);

    const checkGate = requirePassingChecks(prov);
    const [checked] = await branch(repo, 's/chk', 'src/c.rs', 'c', senior);
    await prov.record(
      checked,
      { intent: 'ok', reasoning: 'green', actorKind: 'ci' },
      ci
    );
    expect(
      (await repo.land({ from: 's/chk', author: senior, policy: checkGate }))
        .landed
    ).toBe(true);
    const h2 = repo.heads('main');
    await branch(repo, 's/unchk', 'src/d.rs', 'd', senior);
    const chkDeny = await repo.land({
      from: 's/unchk',
      author: senior,
      policy: checkGate,
    });
    expect(chkDeny.landed).toBe(false);
    expect(chkDeny.reason).toContain('check');
    expect(repo.heads('main')).toEqual(h2);

    const vetoGate = all(
      allowAll,
      blockOnVeto(vetoes, [reviewer.did], () => true)
    );
    const [risky] = await branch(repo, 's/risk', 'src/e.rs', 'e', senior);
    await vetoes.record(
      risky,
      { reason: 'ships secret', at: '2026-07-01T00:00:00Z' },
      reviewer
    );
    const vetoDeny = await repo.land({
      from: 's/risk',
      author: senior,
      policy: vetoGate,
    });
    expect(vetoDeny.landed).toBe(false);
    expect(vetoDeny.reason).toContain('veto');
    expect(repo.heads('main')).toEqual(h2);
  });
});

describe('Platform durable repos and signed head authority', () => {
  test('durable repos survive restart and remain isolated in a shared backend', async () => {
    const backend = memoryBackend();
    const dev = Identity.create();
    const a = await new Platform().createDurable('acme/web', backend);
    await branch(a, 'feat', 'src/auth.rs', 'fn refresh() {}', dev);
    expect(
      (
        await a.land({
          from: 'feat',
          into: 'main',
          author: dev,
          policy: blockOnConflict,
        })
      ).landed
    ).toBe(true);

    const b = await new Platform().openDurable('acme/web', backend);
    const ref = b.log.materialize('main', dev).get('src/auth.rs')?.ref;
    expect(ref).toBeDefined();
    expect(dec(await b.store.get(ref!, dev))).toBe('fn refresh() {}');
    expect(
      (await new Platform().openDurable('other', backend)).log.materialize(
        'main'
      ).size
    ).toBe(0);
  });

  test('signed land persists successor, policy denial leaves head intact, and repoint fault repairs without hiding local work', async () => {
    const inner = memoryBackend();
    let failRepoint = false;
    const backend: Backend = {
      ...inner,
      put: (k, b) => {
        if (failRepoint && k === 'repo/signed/view/main') {
          failRepoint = false;
          return Promise.reject(new Error('projected view write failed'));
        }
        return inner.put(k, b);
      },
    };
    const owner = Identity.create();
    const repo = await new Platform().createDurable('signed', backend);
    const g = signHead(
      { repo: 'signed', view: 'main', version: 0, previous: null, heads: [] },
      owner
    );
    await repo.headRecords.bootstrap(g);

    await branch(repo, 'feat', 'signed.rs', 'fn signed() {}', owner);
    const next = signHead(
      {
        repo: 'signed',
        view: 'main',
        version: 1,
        previous: g.id,
        heads: [...repo.log.heads('feat')].sort(),
      },
      owner
    );
    failRepoint = true;
    expect(
      await repo.land({ from: 'feat', author: owner, headRecord: next })
    ).toMatchObject({ landed: true, heads: [...next.heads] });
    expect(repo.log.heads('main')).toEqual(next.heads);

    // Policy denial must leave signed head unchanged across restart.
    await branch(repo, 'denied', 'denied.rs', 'denied', owner);
    const deniedHead = signHead(
      {
        repo: 'signed',
        view: 'main',
        version: 2,
        previous: next.id,
        heads: [
          ...new Set([...repo.log.heads('main'), ...repo.log.heads('denied')]),
        ].sort(),
      },
      owner
    );
    expect(
      await repo.land({
        from: 'denied',
        author: owner,
        headRecord: deniedHead,
        policy: () => ({ allow: false, reason: 'not today' }),
      })
    ).toMatchObject({ landed: false, reason: 'not today' });

    const repaired = await new Platform().openDurable('signed', backend);
    expect(repaired.headRecords.current('main')?.id).toBe(next.id);
    expect(repaired.headRecords.history('main')).toHaveLength(2);
    expect(repaired.log.heads('main')).toEqual(next.heads);

    // Local unpublished work on main stays visible across reopen without moving signed head.
    const local = Workspace.open(repaired.log, repaired.store, {
      source: 'main',
      reader: owner,
      name: 'main',
    });
    local.write('unpublished.rs', enc('local'));
    await local.commit(owner);
    const unpublishedHeads = [...repaired.log.heads('main')];
    const reopened = await new Platform().openDurable('signed', backend);
    expect(reopened.log.heads('main')).toEqual(unpublishedHeads);
    expect(reopened.headRecords.current('main')?.id).toBe(next.id);
  });
});
