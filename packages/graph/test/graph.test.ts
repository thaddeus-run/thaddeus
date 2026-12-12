import { Workspace } from '@thaddeus.run/fs';
import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog, verifyOp } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { StaleRename, SymbolGraph } from '../src/graph';
import { HeuristicExtractor } from '../src/symbol';
import { signSymbolOp, verifySymbolOp } from '../src/symbolop';
import { SymbolOpLog } from '../src/symboloplog';

beforeAll(async () => {
  await ready();
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const AUTH = 'fn refresh() {}\nfn login() {\n  refresh();\n}\n';
const SYM = {
  kind: 'rename-symbol' as const,
  symbol: 'sym-abc',
  from: 'refresh',
  to: 'refreshToken',
  base: null,
};

async function seed() {
  const store = new MemoryStore();
  const log = new OpLog(store);
  const dev = Identity.create();
  const ws = Workspace.open(log, store, { source: 'main', reader: dev });
  ws.write('src/auth.rs', enc(AUTH));
  await ws.commit(dev);
  return {
    ws,
    g: SymbolGraph.over(ws, { extractor: new HeuristicExtractor() }),
    dev,
  };
}

describe('HeuristicExtractor & SymbolGraph', () => {
  test('extracts definitions and call references without matching keywords', () => {
    const ex = new HeuristicExtractor();
    expect(ex.extract('src/auth.rs', 'fn refresh() {}\n')).toEqual({
      defs: [{ name: 'refresh', kind: 'function', line: 1 }],
      refs: [],
    });
    const { defs, refs } = ex.extract('src/auth.rs', AUTH);
    expect(defs.map((d) => d.name).sort()).toEqual(['login', 'refresh']);
    expect(refs).toEqual([{ name: 'refresh', line: 3 }]);
    expect(refs.some((r) => r.name === 'fn')).toBe(false);
  });

  test('resolves stable ids, refs, callers, edges, and respects the decryption boundary', async () => {
    const { g } = await seed();
    const refresh = (await g.resolve('refresh'))!;
    const login = (await g.resolve('login'))!;
    expect(await g.resolve('refresh')).toBe(refresh);
    expect(await g.definitionOf(refresh)).toMatchObject({
      name: 'refresh',
      path: 'src/auth.rs',
      line: 1,
    });
    expect(await g.referencesTo(refresh)).toEqual([
      { symbol: refresh, path: 'src/auth.rs', line: 3 },
    ]);
    expect((await g.callersOf(refresh)).map((s) => s.id)).toContain(login);
    expect(await g.symbols()).toHaveLength(2);
    expect(await g.edges()).toEqual(
      expect.arrayContaining([
        { kind: 'calls', from: login, to: refresh },
        { kind: 'references', from: login, to: refresh },
      ])
    );

    const store = new MemoryStore();
    const log = new OpLog(store);
    const [dev, other] = [Identity.create(), Identity.create()];
    await log.write('main', 'src/secret.rs', enc('fn hidden() {}'), other);
    const ws = Workspace.open(log, store, { source: 'main', reader: dev });
    const gated = SymbolGraph.over(ws, { extractor: new HeuristicExtractor() });
    expect(await ws.list()).toContain('src/secret.rs');
    expect(await gated.resolve('hidden')).toBeNull();
    expect(await gated.symbols()).toHaveLength(0);
  });

  test('rename renders def + references as one signed SymbolOp and tracks causal history', async () => {
    const { ws, g, dev } = await seed();
    const sym = (await g.resolve('refresh'))!;
    const { symbolOp, ops } = await g.rename(sym, 'refreshToken', dev);

    expect(verifySymbolOp(symbolOp)).toBe(true);
    expect(symbolOp).toMatchObject({
      kind: 'rename-symbol',
      symbol: sym,
      from: 'refresh',
      to: 'refreshToken',
    });
    const src = dec((await ws.read('src/auth.rs'))!);
    expect(src).toContain('fn refreshToken()');
    expect(src).toContain('refreshToken();');
    expect(src).not.toContain('refresh(');
    expect(ops.length > 0 && ops.every((o) => verifyOp(o))).toBe(true);
    expect(await g.resolve('refreshToken')).toBe(sym);
    expect(await g.resolve('refresh')).toBeNull();

    await g.rename(sym, 'refreshV2', dev);
    expect(g.history(sym).map((h) => `${h.from}->${h.to}`)).toEqual([
      'refresh->refreshToken',
      'refreshToken->refreshV2',
    ]);
  });

  test('rename rejects no-ops, failed commits, and stale targets without phantom history', async () => {
    const { ws, g, dev } = await seed();
    const sym = (await g.resolve('refresh'))!;
    await assert.rejects(g.rename(sym, 'refresh', dev), RangeError);
    expect(g.history(sym)).toEqual([]);

    const realCommit = ws.commit.bind(ws);
    (ws as unknown as { commit: () => Promise<never> }).commit = () =>
      Promise.reject(new Error('commit failed'));
    await assert.rejects(g.rename(sym, 'refreshToken', dev), /commit failed/);
    expect(g.history(sym)).toEqual([]);

    ws.commit = realCommit;
    ws.write(
      'src/auth.rs',
      enc('fn renamed() {}\nfn login() {\n  renamed();\n}\n')
    );
    await ws.commit(dev);
    await assert.rejects(g.rename(sym, 'other', dev), StaleRename);
    expect(dec((await ws.read('src/auth.rs'))!)).toContain('fn renamed()');
  });
});

describe('SymbolOp & SymbolOpLog', () => {
  test('signSymbolOp verifies round-trips, rejects tampering, and rejects empty fields', () => {
    const author = Identity.create();
    const op = signSymbolOp(SYM, author);
    expect(verifySymbolOp(op)).toBe(true);
    expect(op).toMatchObject({ kind: 'rename-symbol', symbol: 'sym-abc' });
    for (const patch of [
      { to: 'evil' },
      { symbol: 'other' },
      { id: 'deadbeef' },
    ]) {
      expect(verifySymbolOp({ ...op, ...patch })).toBe(false);
    }
    expect(() => signSymbolOp({ ...SYM, to: '' }, author)).toThrow();
  });

  test('SymbolOpLog dedups in-memory and persists ingested ops across load(), skipping torn records', async () => {
    const op = signSymbolOp(SYM, Identity.create());
    const mem = new SymbolOpLog();
    mem.append(op);
    mem.append(op);
    expect(mem.forSymbol('sym-abc')).toHaveLength(1);
    expect(mem.verify(op)).toBe(true);

    const backend = new MemoryBackend();
    await new SymbolOpLog(backend).ingest(op);
    await new SymbolOpLog(backend).ingest(op);
    await backend.put('symop/torn', enc('{not valid record'));

    const reopened = await SymbolOpLog.load(backend);
    const found = reopened.forSymbol('sym-abc');
    expect(found).toHaveLength(1);
    expect(found[0]?.to).toBe('refreshToken');
    expect(reopened.verify(found[0])).toBe(true);
  });
});
