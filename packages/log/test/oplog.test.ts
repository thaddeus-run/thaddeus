import { Identity, ready } from '@thaddeus.run/identity';
import {
  type Backend,
  MemoryStore,
  publicIdentity,
  scanKeys,
} from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { signOp, verifyOp } from '../src/op';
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
