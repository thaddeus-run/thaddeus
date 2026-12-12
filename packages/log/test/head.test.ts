import { Identity, ready } from '@thaddeus.run/identity';
import { type Backend, encodeRecord, scanKeys } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  decodeHeadRecord,
  encodeHeadRecord,
  type HeadFields,
  headId,
  signHead,
  verifyHead,
  verifyHeadChain,
  verifyHeadSnapshot,
} from '../src/head';
import { HeadStore, HeadVerificationError } from '../src/headstore';
import { signOp } from '../src/op';

beforeAll(ready);

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

const mkHead = (owner: Identity, over: Partial<HeadFields> = {}) =>
  signHead(
    {
      repo: 'r',
      view: 'main',
      version: 0,
      previous: null,
      heads: [A],
      ...over,
    },
    owner
  );

const mkOp = (
  author: Identity,
  path: string,
  parents: readonly string[] = [],
  lamport = 0
) =>
  signOp(
    {
      path,
      parents: [...parents],
      lamport,
      at: '2026-07-13T00:00:00.000Z',
      payload: null,
    },
    author
  );

class MemoryBackend implements Backend {
  readonly records = new Map<string, Uint8Array>();
  put(k: string, b: Uint8Array): Promise<void> {
    this.records.set(k, new Uint8Array(b));
    return Promise.resolve();
  }
  putIfAbsent(k: string, b: Uint8Array): Promise<boolean> {
    if (this.records.has(k)) return Promise.resolve(false);
    this.records.set(k, new Uint8Array(b));
    return Promise.resolve(true);
  }
  get(k: string): Promise<Uint8Array | undefined> {
    const b = this.records.get(k);
    return Promise.resolve(b === undefined ? undefined : new Uint8Array(b));
  }
  list(p: string): Promise<readonly string[]> {
    return Promise.resolve(
      [...this.records.keys()].filter((k) => k.startsWith(p))
    );
  }
  openScan(p: string) {
    return Promise.resolve(scanKeys(this.records.keys(), p));
  }
  delete(k: string): Promise<void> {
    this.records.delete(k);
    return Promise.resolve();
  }
}

async function rejects(
  p: Promise<unknown>,
  errType?: new (...args: never[]) => Error
): Promise<Error> {
  try {
    await p;
  } catch (e) {
    if (errType !== undefined && !(e instanceof errType)) {
      throw new Error(`expected ${errType.name}, got ${String(e)}`);
    }
    return e instanceof Error ? e : new Error(String(e));
  }
  throw new Error('expected rejection');
}

describe('signed view head protocol', () => {
  test('sign/encode/decode are deterministic, resist sig mutation, and reject tampering or malformed inputs', () => {
    const owner = Identity.create();
    const fields: HeadFields = {
      repo: 'r',
      view: 'main',
      version: 0,
      previous: null,
      heads: [A],
    };
    const r0 = signHead(fields, owner);
    expect(verifyHead(r0)).toEqual({ ok: true });
    expect(r0.id).toBe(headId(fields, owner.did));
    expect(signHead(fields, owner).id).toBe(r0.id);

    const decoded = decodeHeadRecord(encodeHeadRecord(r0));
    expect(decoded).toEqual(r0);
    r0.sig.fill(0);
    decoded.sig.fill(0);
    expect(verifyHead(r0)).toEqual({ ok: true });
    expect(verifyHead(decoded)).toEqual({ ok: true });
    expect(r0.sig.some((b) => b !== 0)).toBe(true);

    const r1 = mkHead(owner, { version: 1, previous: r0.id, heads: [A] });
    for (const bad of [
      { ...r0, repo: 'x' },
      { ...r0, view: 'other' },
      { ...r0, heads: [B] },
      { ...r0, id: B },
      { ...r0, owner: Identity.create().did },
      { ...r0, sig: new Uint8Array(64) },
      { ...r1, version: 2 },
      { ...r1, previous: B },
    ]) {
      expect(verifyHead(bad).ok).toBe(false);
    }

    const gen: HeadFields = {
      repo: 'r',
      view: 'main',
      version: 0,
      previous: null,
      heads: [],
    };
    for (const badFields of [
      { ...gen, version: -1 },
      { ...gen, version: 0.5 },
      { ...gen, previous: A },
      { ...gen, version: 1, previous: null },
      { ...gen, heads: [B, A] },
      { ...gen, heads: [A, A] },
      { ...gen, heads: ['ABC'] },
    ]) {
      expect(() => signHead(badFields, owner)).toThrow();
    }
    const wire = encodeHeadRecord(signHead(gen, owner));
    expect(() =>
      decodeHeadRecord({ ...wire, sig: wire.sig.toUpperCase() })
    ).toThrow();
    expect(() => decodeHeadRecord({ ...wire, extra: true })).toThrow();
  });

  test('verifyHeadChain accepts monotonic chains and rejects structural and scope attacks', () => {
    const owner = Identity.create();
    const g = mkHead(owner);
    const n = mkHead(owner, { version: 1, previous: g.id, heads: [A, B] });
    expect(verifyHeadChain([g, n], { repo: 'r', view: 'main' })).toEqual({
      ok: true,
    });

    const badChains: [
      Parameters<typeof verifyHeadChain>[0],
      Parameters<typeof verifyHeadChain>[1],
      string,
    ][] = [
      [[g], { prefix: [g, n] }, 'rollback'],
      [
        [g, mkHead(owner, { version: 1, previous: g.id, heads: [A, C] })],
        { prefix: [g, n] },
        'fork',
      ],
      [
        [g, mkHead(owner, { version: 2, previous: g.id, heads: [A, B] })],
        undefined,
        'gap',
      ],
      [
        [g, mkHead(owner, { version: 1, previous: B, heads: [A, B] })],
        undefined,
        'broken_previous',
      ],
      [
        [g, mkHead(owner, { version: 1, previous: g.id, heads: [] })],
        undefined,
        'dropped_heads',
      ],
      [[g, n], { repo: 'other' }, 'wrong_repo'],
      [[g, n], { view: 'other' }, 'wrong_view'],
      [[g, n], { owner: Identity.create().did }, 'wrong_owner'],
    ];
    for (const [chain, opts, code] of badChains) {
      expect(verifyHeadChain(chain, opts)).toMatchObject({ ok: false, code });
    }
  });

  test('verifyHeadSnapshot requires exact closure and opsVerified skips op signatures only', () => {
    const owner = Identity.create();
    const author = Identity.create();
    const root = mkOp(author, 'a');
    const child = mkOp(author, 'b', [root.id], 1);
    const extra = mkOp(author, 'x');
    const head = mkHead(owner, { heads: [child.id] });
    const badSig = { ...child, sig: new Uint8Array(64) };

    expect(verifyHeadSnapshot(head, [root, child])).toEqual({ ok: true });
    expect(
      verifyHeadSnapshot(head, [root, badSig], { opsVerified: true })
    ).toEqual({ ok: true });

    const cases: [
      typeof head,
      (typeof root)[],
      Parameters<typeof verifyHeadSnapshot>[2],
      string,
    ][] = [
      [head, [root], undefined, 'missing_operation'],
      [head, [child], undefined, 'missing_operation'],
      [head, [root, child, extra], undefined, 'extra_operation'],
      [head, [root, child, child], undefined, 'duplicate_operation'],
      [
        head,
        [root, { ...child, path: 'forged' }],
        undefined,
        'invalid_operation',
      ],
      [head, [root, badSig], undefined, 'invalid_operation'],
      [head, [badSig], { opsVerified: true }, 'missing_operation'],
      [
        head,
        [root, badSig, badSig],
        { opsVerified: true },
        'duplicate_operation',
      ],
      [
        { ...head, sig: new Uint8Array(64) },
        [root, child],
        { opsVerified: true },
        'bad_signature',
      ],
    ];
    for (const [h, ops, opts, code] of cases) {
      expect(verifyHeadSnapshot(h, ops, opts)).toMatchObject({
        ok: false,
        code,
      });
    }
  });
});

describe('HeadStore durability, immutability, and concurrency', () => {
  test('persists histories across reload, imports idempotently, rejects rollback/forged/gap/fork, and keeps records immutable', async () => {
    const backend = new MemoryBackend();
    const owner = Identity.create();
    const g = mkHead(owner);
    const n = mkHead(owner, { version: 1, previous: g.id, heads: [A, B] });

    const store = await HeadStore.load('r', backend);
    await store.bootstrap(g);
    g.sig.fill(0);
    const exposed = store.current('main')!;
    exposed.sig.fill(0);
    expect(verifyHead(exposed)).toEqual({ ok: true });
    expect(() => (exposed.heads as string[]).push(B)).toThrow();
    await store.advance(n);

    const reopened = await HeadStore.load('r', backend);
    expect(reopened.owner).toBe(owner.did);
    expect(reopened.views()).toEqual(['main']);
    expect(reopened.history('main').map((h) => h.id)).toEqual([g.id, n.id]);

    // Idempotent import/advance and exact error codes on invalid transitions.
    const mem = new HeadStore('r');
    await mem.import([g, n], owner.did);
    await mem.import([g, n], owner.did);
    await mem.advance(n);
    await rejects(mem.import([g], owner.did));
    await rejects(
      mem.advance({ ...n, sig: new Uint8Array(64) }),
      HeadVerificationError
    );

    const cases = [
      [g, 'rollback'],
      [mkHead(owner, { version: 1, previous: g.id, heads: [A, C] }), 'fork'],
      [mkHead(owner, { version: 3, previous: n.id, heads: [A, B] }), 'gap'],
    ] as const;
    for (const [rec, code] of cases) {
      const err = (await rejects(
        mem.advance(rec),
        HeadVerificationError
      )) as HeadVerificationError;
      expect(err.verification.code).toBe(code);
    }
  });

  test('concurrent stores cannot publish conflicting successors and load fails closed on corrupt histories', async () => {
    const backend = new MemoryBackend();
    const owner = Identity.create();
    const g = mkHead(owner, { heads: [] });
    await (await HeadStore.load('r', backend)).bootstrap(g);
    const [left, right] = await Promise.all([
      HeadStore.load('r', backend),
      HeadStore.load('r', backend),
    ]);
    const lHead = mkHead(owner, { version: 1, previous: g.id, heads: [A] });
    const rHead = mkHead(owner, { version: 1, previous: g.id, heads: [B] });
    const results = await Promise.allSettled([
      left.advance(lHead),
      right.advance(rHead),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected');
    expect(
      failed?.status === 'rejected' ? failed.reason : undefined
    ).toBeInstanceOf(HeadVerificationError);

    const reopened = await HeadStore.load('r', backend);
    expect(reopened.history('main')).toHaveLength(2);
    expect([lHead.id, rHead.id]).toContain(reopened.current('main')!.id);
    expect(
      [left.history('main').length, right.history('main').length].sort(
        (a, b) => a - b
      )
    ).toEqual([1, 2]);

    // Missing genesis, corrupt bytes, and cross-view owner mismatch all fail closed.
    const noGenesis = new MemoryBackend();
    await noGenesis.put('head/main/0000000000000001', encodeRecord(lHead));
    await rejects(HeadStore.load('r', noGenesis));

    const corrupt = new MemoryBackend();
    await corrupt.put(
      'head/main/0000000000000000',
      new TextEncoder().encode('not a record')
    );
    await rejects(HeadStore.load('r', corrupt));

    const ownerFlip = new MemoryBackend();
    await ownerFlip.put('head/main/0000000000000000', encodeRecord(g));
    await ownerFlip.put(
      'head/feature/0000000000000000',
      encodeRecord(mkHead(Identity.create(), { view: 'feature', heads: [] }))
    );
    await rejects(HeadStore.load('r', ownerFlip), HeadVerificationError);
  });
});
