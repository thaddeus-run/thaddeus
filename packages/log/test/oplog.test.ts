import { Identity, ready } from '@thaddeus.run/identity';
import {
  type Backend,
  MemoryStore,
  publicIdentity,
  scanKeys,
} from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { type Op, signOp, verifyOp } from '../src/op';
import { OpLog } from '../src/oplog';

beforeAll(ready);

const AT = '2026-07-07T12:00:00.000Z';
const T = '2030-01-01T00:00:00.000Z';
const BEFORE_T = '2026-06-23T00:00:00.000Z';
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

async function rejects(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch {
    return;
  }
  throw new Error('expected rejection');
}

describe('Op signing and OpLog ordering', () => {
  test('signOp binds all fields/timestamp, rejects non-UTC timestamps, and verifyOp fails soft', () => {
    const author = Identity.create();
    const ref = { id: 'objid', plaintext_id: 'ptid' };
    const op = signOp(
      { path: 'a.ts', parents: [], lamport: 0, at: AT, payload: ref },
      author
    );
    expect([op.author, op.at, verifyOp(op)]).toEqual([author.did, AT, true]);
    expect(op.id.length).toBeGreaterThan(0);

    for (const bad of [
      { ...op, path: 'b.ts' },
      { ...op, lamport: 1 },
      { ...op, at: '2026-01-01T00:00:00.000Z' },
      { ...op, id: `${op.id}0` },
      { ...op, author: 'did:key:not-a-real-key' },
      { ...op, sig: new Uint8Array([1, 2, 3]) },
    ]) {
      expect(verifyOp(bad)).toBe(false);
    }

    for (const badAt of [
      'not-a-date',
      '2026-07-07T12:00:00',
      '2026-07-07T12:00:00+05:30',
      '',
    ]) {
      expect(() =>
        signOp(
          { path: 'a.ts', parents: [], lamport: 0, at: badAt, payload: null },
          author
        )
      ).toThrow();
    }
  });

  test('write/remove advance lamport, order by (lamport, id) despite wall-clock skew, and stamp ISO at', async () => {
    const log = new OpLog(new MemoryStore());
    const author = Identity.create();
    const a = await log.write('main', 'a.ts', enc('1'), author, {
      at: '2026-07-07T23:59:59.000Z',
    });
    const b = await log.write('main', 'a.ts', enc('2'), author, {
      at: '2026-07-07T00:00:00.000Z',
    });
    expect([a.lamport, b.lamport, b.parents]).toEqual([0, 1, [a.id]]);
    expect(log.ops().map((o) => o.id)).toEqual([a.id, b.id]);

    const tieLog = new OpLog(new MemoryStore());
    const t1 = await tieLog.write('main', 'a.ts', enc('a'), author);
    const t2 = await tieLog.write('feat', 'b.ts', enc('b'), author);
    expect(Number.isNaN(Date.parse(t1.at))).toBe(false);
    expect(tieLog.ops().map((o) => o.id)).toEqual([t1.id, t2.id].sort());

    const r = await tieLog.remove('main', 'a.ts', author, { at: AT });
    expect([r.at, verifyOp(r)]).toEqual([AT, true]);
    expect(tieLog.materialize('main').has('a.ts')).toBe(false);
  });

  test('materialize uses LWW, converges order-independently, and append/ingest enforce signatures and freeze ops', async () => {
    const store = new MemoryStore();
    const author = Identity.create();
    const src = new OpLog(store);
    await src.write('main', 'a.ts', enc('a1'), author);
    await src.write('main', 'b.ts', enc('b1'), author);
    const a2 = await src.write('main', 'a.ts', enc('a2'), author);

    const tree = src.materialize('main');
    expect([...tree.keys()].sort()).toEqual(['a.ts', 'b.ts']);
    expect(tree.get('a.ts')?.op.id).toBe(a2.id);
    expect(dec(await store.get(tree.get('a.ts')!.ref!, author))).toBe('a2');
    expect(src.verify(a2.id)).toBe(true);
    expect(src.verify('deadbeef')).toBe(false);

    const proj = (l: OpLog) =>
      [...l.materialize().entries()]
        .map(([p, { op }]) => `${p}=${op.id}`)
        .sort();
    const [fwd, rev] = [new OpLog(store), new OpLog(store)];
    for (const op of src.ops()) fwd.append(op);
    for (const op of [...src.ops()].reverse()) rev.append(op);
    expect(proj(fwd)).toEqual(proj(src));
    expect(proj(rev)).toEqual(proj(src));

    // append/ingest signature checks, verified bypass, and freeze-on-ingest.
    const dest = new OpLog(new MemoryStore());
    expect(() => dest.append({ ...a2, path: 'tampered.ts' })).toThrow();
    const unsigned = { ...a2, sig: new Uint8Array(64) };
    expect(() => dest.append(unsigned)).toThrow();
    dest.append(unsigned, { verified: true });
    expect(dest.ops().map((o) => o.id)).toEqual([a2.id]);

    const ing = new OpLog(new MemoryStore());
    await ing.ingest(a2);
    expect(ing.verify(a2.id)).toBe(true);
    expect(Object.isFrozen(ing.ops().find((o) => o.id === a2.id))).toBe(true);
    const badDest = new OpLog(new MemoryStore());
    await rejects(badDest.ingest(unsigned));
    expect(badDest.verify(a2.id)).toBe(false);
  });

  test('conflicts surface concurrent frontier, ignore linear history/ancestors, and views fork/merge zero-copy', async () => {
    const store = new MemoryStore();
    const author = Identity.create();
    const l1 = new OpLog(store);
    const a1 = await l1.write('main', 'p.ts', enc('a1'), author);
    const a2 = await l1.write('main', 'p.ts', enc('a2'), author);
    expect(l1.conflicts('main')).toHaveLength(0);

    const l2 = new OpLog(store);
    const d = await l2.write('main', 'p.ts', enc('d'), author);
    const merged = new OpLog(store);
    for (const op of [a1, a2, d]) merged.append(op);
    const [c] = merged.conflicts();
    expect(c.path).toBe('p.ts');
    expect([...c.ops].sort()).toEqual([a2.id, d.id].sort());
    expect(merged.materialize().get('p.ts')?.op.id).toBe(c.winner);

    // Concurrent root tie-break winner.
    const r1 = await new OpLog(store).write('main', 'x.ts', enc('1'), author);
    const r2 = await new OpLog(store).write('main', 'x.ts', enc('2'), author);
    const tie = new OpLog(store);
    tie.append(r1);
    tie.append(r2);
    expect(tie.conflicts()[0].winner).toBe(r1.id > r2.id ? r1.id : r2.id);

    // Named views: zero-copy fork + merge via unioned parents.
    const v = new OpLog(new MemoryStore());
    const base = await v.write('main', 'a.ts', enc('a1'), author);
    expect('view' in base).toBe(false);
    v.fork('feat', 'main');
    expect(v.heads('feat')).toEqual([base.id]);
    const m = await v.write('main', 'm.ts', enc('m'), author);
    const f = await v.write('feat', 'f.ts', enc('f'), author);
    expect(v.materialize('main').get('a.ts')?.op.id).toBe(base.id);
    v.view('merged', [...v.heads('main'), ...v.heads('feat')]);
    const mg = await v.write('merged', 'z.ts', enc('z'), author);
    expect([...mg.parents].sort()).toEqual([m.id, f.id].sort());
    expect([...v.materialize('merged').keys()].sort()).toEqual([
      'a.ts',
      'f.ts',
      'm.ts',
      'z.ts',
    ]);
  });
});

// The pre-THA-21 algorithms, kept as the reference: full ancestor walks, a full
// (lamport, id) sort, and an LWW fold for materialize; pairwise walks for
// conflicts.
function closureOf(byId: Map<string, Op>, heads: readonly string[]) {
  const seen = new Set<string>();
  const stack = [...heads];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.parents ?? []));
  }
  return seen;
}

function referenceMaterialize(all: readonly Op[], heads: readonly string[]) {
  const byId = new Map(all.map((o) => [o.id, o]));
  const reachable = closureOf(byId, heads);
  const tree = new Map<string, string>();
  for (const op of all.filter((o) => reachable.has(o.id))) {
    if (op.payload === null) tree.delete(op.path);
    else tree.set(op.path, op.id);
  }
  return [...tree].map(([p, id]) => `${p}=${id}`).sort();
}

function referenceConflicts(all: readonly Op[], heads: readonly string[]) {
  const byId = new Map(all.map((o) => [o.id, o]));
  const reachable = closureOf(byId, heads);
  const isAnc = (a: string, b: string) => closureOf(byId, [b]).has(a);
  const byPath = new Map<string, Op[]>();
  for (const op of all.filter((o) => reachable.has(o.id))) {
    byPath.set(op.path, [...(byPath.get(op.path) ?? []), op]);
  }
  const out = [];
  for (const [path, ops] of byPath) {
    const concurrent = ops
      .filter((a) =>
        ops.some(
          (b) => a.id !== b.id && !isAnc(a.id, b.id) && !isAnc(b.id, a.id)
        )
      )
      .filter(
        (a, _i, kept) => !kept.some((b) => a.id !== b.id && isAnc(a.id, b.id))
      );
    if (concurrent.length > 1) {
      out.push({
        path,
        ops: concurrent.map((o) => o.id),
        winner: concurrent.at(-1)!.id,
      });
    }
  }
  return out;
}

describe('THA-21 OpLog projections', () => {
  test('incremental materialize and memoized conflicts equal a full re-sort across forks, merges, tombstones and late parents', async () => {
    const author = Identity.create();
    const log = new OpLog(new MemoryStore());
    let seed = 21;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const ref = { id: 'obj', plaintext_id: 'pt' };
    const views = new Map<string, string[]>([['main', []]]);
    const sign = (
      path: string,
      parents: readonly string[],
      tomb: boolean,
      tag = '',
      forcedLamport?: number
    ) => {
      const lamport =
        forcedLamport ??
        (parents.length === 0
          ? 0
          : 1 + Math.max(...parents.map((p) => log.get(p)?.lamport ?? 0)));
      return signOp(
        {
          path,
          parents,
          lamport,
          at: AT,
          payload: tomb ? null : { ...ref, id: `obj${tag}` },
        },
        author
      );
    };
    const mismatches: string[] = [];
    let withConflicts = 0;
    const check = (step: number) => {
      // The oracle orders by (lamport, id) itself rather than trusting ops().
      const sorted = [...log.ops()].sort((x, y) =>
        x.lamport !== y.lamport ? x.lamport - y.lamport : x.id < y.id ? -1 : 1
      );
      for (const [name, heads] of [...views, ['(frontier)', log.heads()]] as [
        string,
        readonly string[],
      ][]) {
        const got = [
          ...log.materialize(name === '(frontier)' ? undefined : name),
        ]
          .map(([p, e]) => `${p}=${e.op.id}`)
          .sort();
        if (
          JSON.stringify(got) !==
          JSON.stringify(referenceMaterialize(sorted, heads))
        ) {
          mismatches.push(`materialize ${name} at step ${step}`);
        }
        const conflicts = log.conflicts(
          name === '(frontier)' ? undefined : name
        );
        const expected = referenceConflicts(sorted, heads);
        if (expected.length > 0) withConflicts++;
        if (JSON.stringify(conflicts) !== JSON.stringify(expected)) {
          mismatches.push(`conflicts ${name} at step ${step}`);
        }
      }
    };

    for (let step = 0; step < 160; step++) {
      const names = [...views.keys()];
      const name = names[rand(names.length)];
      const action = rand(10);
      if (action < 6) {
        // A write or tombstone on one of a few hot paths.
        const op = sign(`f${rand(5)}.ts`, views.get(name)!, rand(5) === 0);
        log.append(op);
        views.set(name, [op.id]);
      } else if (action < 8 && views.size < 4) {
        views.set(`v${step}`, [...views.get(name)!]);
      } else {
        // Merge another view's heads into this one, unioned and sorted.
        const other = names[rand(names.length)];
        views.set(
          name,
          [...new Set([...views.get(name)!, ...views.get(other)!])].sort()
        );
      }
      for (const [view, heads] of views) log.view(view, heads);
      check(step);
    }

    // A child whose parent is missing, then the parent arrives late: the
    // projection cached without the parent must not be reused.
    const parent = sign('late.ts', views.get('main')!, false);
    const child = sign('late.ts', [parent.id], true);
    log.append(child);
    log.view('main', [child.id]);
    views.set('main', [child.id]);
    check(1000);
    // Extend the projection past the child while the parent is still missing.
    log.materialize('main');
    const grandchild = sign('late2.ts', [child.id], false, 'grandchild');
    log.append(grandchild);
    log.view('main', [grandchild.id]);
    views.set('main', [grandchild.id]);
    const before = log.materialize('main');
    log.append(parent);
    expect(log.materialize('main').size).toBeGreaterThan(before.size);
    check(1001);

    // A same-path op merging two concurrent ones is comparable to both, so the
    // pair is still reported, as before THA-21.
    const root = sign('m.ts', [], false);
    const [x, y] = [
      sign('m.ts', [root.id], false),
      sign('m.ts', [root.id], true),
    ];
    for (const op of [root, x, y]) log.append(op);
    const merge = sign('m.ts', [x.id, y.id].sort(), false);
    log.append(merge);
    log.view('merge', [merge.id]);
    views.set('merge', [merge.id]);
    check(2000);
    expect(log.conflicts('merge').map((c) => [...c.ops].sort())).toEqual([
      [x.id, y.id].sort(),
    ]);
    // Forking again after the merge: x and y now have concurrent descendants
    // through the merge op, so only the new pair is reported.
    const [v, w] = [
      sign('m.ts', [merge.id], false),
      sign('m.ts', [merge.id], true),
    ];
    for (const op of [v, w]) log.append(op);
    log.view('merge', [v.id, w.id].sort());
    views.set('merge', [v.id, w.id].sort());
    check(2001);
    expect(log.conflicts('merge').map((c) => [...c.ops].sort())).toEqual([
      [v.id, w.id].sort(),
    ]);

    // Every tip neighbours every root through one merge on another path, so
    // conflicts() stops storing neighbours and walks on every lookup. The
    // tips stay reported after a same-path merge, as before THA-21.
    const roots = Array.from({ length: 70 }, (_, k) =>
      sign('w.ts', [], false, `root${k}`)
    );
    for (const op of roots) log.append(op);
    const join = sign('j.ts', roots.map((r) => r.id).sort(), false);
    log.append(join);
    const tips = Array.from({ length: 70 }, (_, k) => {
      const tip = sign('w.ts', [join.id], false, `tip${k}`);
      log.append(tip);
      return tip;
    });
    // A last op merging every tip is comparable to all of them.
    const close = sign('w.ts', tips.map((t) => t.id).sort(), false, 'close');
    log.append(close);
    log.view('wide', [close.id]);
    views.set('wide', [close.id]);
    check(3000);
    expect(
      log.conflicts('wide').find((c) => c.path === 'w.ts')?.ops
    ).toHaveLength(70);

    // A head the log lacks, which arrives after its projection was cached.
    const ghost = sign('ghost.ts', views.get('main')!, false, 'ghost');
    log.view('main', [ghost.id]);
    views.set('main', [ghost.id]);
    expect(log.materialize('main').size).toBe(0);
    log.append(ghost);
    expect(log.materialize('main').has('ghost.ts')).toBe(true);
    check(4000);

    // A conflicting path whose lamports run backwards and whose newest op's
    // parent is missing until later.
    const nmA = sign('nm.ts', [], false, 'nmA', 5);
    const nmB = sign('nm.ts', [nmA.id], false, 'nmB', 1);
    const nmC = sign('nm.ts', [nmA.id], false, 'nmC', 2);
    const hidden = sign('nm.ts', [nmA.id], false, 'hidden', 9);
    const nmD = sign('nm.ts', [hidden.id], false, 'nmD', 0);
    for (const op of [nmA, nmB, nmC, nmD]) log.append(op);
    const nmHeads = [nmB.id, nmC.id, nmD.id].sort();
    log.view('nm', nmHeads);
    views.set('nm', nmHeads);
    check(5000);
    expect(log.conflicts('nm').length).toBe(1);
    log.append(hidden);
    check(5001);

    // A re-ingested op with its parents reordered keeps its id and signature;
    // materialize() then returns the stored replacement, as before.
    log.view('re', [merge.id]);
    expect(log.materialize('re').get('m.ts')?.op).toBe(merge);
    const replacement = { ...merge, parents: [...merge.parents].reverse() };
    await log.ingest(replacement);
    expect(log.materialize('re').get('m.ts')?.op).toBe(log.get(merge.id));
    expect(log.get(merge.id)).not.toBe(merge);

    expect(mismatches).toEqual([]);
    expect(withConflicts).toBeGreaterThan(50);
    expect(log.get(parent.id)).toEqual(parent);
    expect(log.get('not-an-op')).toBeUndefined();
  });
});

describe('OpLog embargo and durability', () => {
  test('embargo hides metadata until T, rejects bad timestamps fail-closed, and survives reload', async () => {
    const author = Identity.create();
    const badLog = new OpLog(new MemoryStore());
    await rejects(
      badLog.write('main', 'x.ts', enc('y'), author, {
        embargoUntil: 'not-a-date',
      })
    );
    expect([
      badLog.ops().length,
      badLog.heads('main').length,
      badLog.materialize('main').size,
    ]).toEqual([0, 0, 0]);

    const backend = memoryBackend();
    const log = new OpLog(new MemoryStore(backend), backend);
    const op = await log.write('main', 'src/auth.ts', enc('fix'), author, {
      embargoUntil: T,
    });

    const store2 = await MemoryStore.open(backend);
    const log2 = await OpLog.load(store2, backend);
    expect(log2.heads('main')).toEqual([op.id]);
    expect(log2.materialize('main').has('src/auth.ts')).toBe(false);
    expect(log2.materialize('main', author).has('src/auth.ts')).toBe(true);

    const pv = log2.publicView(op.id);
    expect(pv.kind).toBe('embargoed');
    if (pv.kind === 'embargoed') {
      expect(pv.ordering_token.length).toBeGreaterThan(0);
      expect(JSON.stringify(pv)).not.toContain('src/auth.ts');
    }
    expect(await log2.reveal(op.id, BEFORE_T)).toBe(false);
    expect(await log2.reveal(op.id, T)).toBe(true);
    expect(log2.publicView(op.id).kind).toBe('open');
    expect(log2.materialize('main').get('src/auth.ts')?.op.id).toBe(op.id);
    if (pv.kind === 'embargoed') {
      const meta = await store2.get(pv.sealed_meta, publicIdentity(), T);
      expect(dec(meta).length).toBeGreaterThan(0);
    }
  });

  test('THA-21: materialize re-checks an embargoed winner per reader after grants and revokes', async () => {
    const owner = Identity.create();
    const reader = Identity.create();
    const store = new MemoryStore();
    const log = new OpLog(store);
    const open = await log.write('main', 'a.ts', enc('open'), owner);
    const sealed = await log.write('main', 'a.ts', enc('sealed'), owner, {
      embargoUntil: T,
    });
    const winner = (as?: Identity) =>
      log.materialize('main', as).get('a.ts')?.op.id;
    expect([winner(), winner(owner), winner(reader)]).toEqual([
      open.id,
      sealed.id,
      open.id,
    ]);
    const pv = log.publicView(sealed.id);
    if (pv.kind !== 'embargoed') throw new Error('expected an embargoed op');
    await store.grant(pv.sealed_meta, reader.toPublic(), owner);
    expect([winner(), winner(reader)]).toEqual([open.id, sealed.id]);
    await store.revoke(pv.sealed_meta, reader.toPublic(), owner);
    expect([winner(), winner(reader)]).toEqual([open.id, open.id]);
  });

  test('write-through, repoint, dropView, and undecodable blob recovery survive reload', async () => {
    const backend = memoryBackend();
    const author = Identity.create();
    const log = new OpLog(new MemoryStore(backend), backend);
    const op = await log.write('feat', 'src/a.rs', enc('fn a() {}'), author);
    await log.repoint('main', [op.id]);
    await log.repoint('land/inspect/feat', [op.id]);
    await log.dropView('land/inspect/feat');
    await backend.put('op/zzz', enc('not json'));

    const reloaded = await OpLog.load(await MemoryStore.open(backend), backend);
    expect(reloaded.heads('main')).toEqual([op.id]);
    expect(reloaded.materialize('main').get('src/a.rs')?.op.id).toBe(op.id);
    expect(reloaded.verify(op.id)).toBe(true);
    expect(reloaded.heads('land/inspect/feat')).toEqual([]);
    expect(reloaded.views()).not.toContain('land/inspect/feat');
    expect(reloaded.ops().find((o) => o.id === 'zzz')).toBeUndefined();
  });
});
