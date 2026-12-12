import { Workspace } from '@thaddeus.run/fs';
import {
  HeuristicExtractor,
  signSymbolOp,
  SymbolGraph,
} from '@thaddeus.run/graph';
import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { type SemanticEvent, SemanticWatcher } from '../src/watcher';

beforeAll(async () => {
  await ready();
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const AUTH = 'fn refresh() {}\nfn login() {\n  refresh();\n}\n';
const SHARED = 'src/shared.rs';
const AB = 'fn alpha() {}\nfn beta() {}\n';
const id = () => Identity.create();
const renameOp = (symbol: string, from: string, to: string, signer: Identity) =>
  signSymbolOp({ kind: 'rename-symbol', symbol, from, to, base: null }, signer);

async function openGraph(
  code: string,
  path = 'src/auth.rs',
  dev = id(),
  name?: string
) {
  const store = new MemoryStore();
  const log = new OpLog(store);
  const ws = Workspace.open(log, store, { source: 'main', reader: dev, name });
  ws.write(path, enc(code));
  await ws.commit(dev);
  const graph = SymbolGraph.over(ws, { extractor: new HeuristicExtractor() });
  return { store, log, ws, graph, dev };
}

const shared = (code: string, dev: Identity) => openGraph(code, SHARED, dev);

async function write(ws: Workspace, dev: Identity, code: string, p = SHARED) {
  ws.write(p, enc(code));
  await ws.commit(dev);
}

async function birthClaims(dev: Identity, peer: Identity) {
  const { graph } = await shared(AB, dev);
  const alpha = (await graph.resolve('alpha'))!;
  const beta = (await graph.resolve('beta'))!;
  const claims = [
    renameOp(alpha, 'alpha', 'shared', dev),
    renameOp(beta, 'beta', 'shared', peer),
  ];
  return { alpha, beta, claims };
}

describe('SemanticWatcher', () => {
  test('emits rename, define, remove, and reference events scoped by filter and unwatch', async () => {
    const { ws, graph, dev } = await openGraph(AUTH);
    const [refresh, login] = [
      (await graph.resolve('refresh'))!,
      (await graph.resolve('login'))!,
    ];
    const watcher = await SemanticWatcher.over(graph);
    const onlyRefresh = watcher.watch({ symbol: refresh });
    const onlyLogin = watcher.watch({ symbol: login });
    const life = watcher.watch({ kinds: ['defined', 'removed'] });
    const refs = watcher.watch({
      symbol: refresh,
      kinds: ['references-changed'],
    });

    await graph.rename(refresh, 'refreshToken', dev);
    const ev: SemanticEvent = {
      kind: 'renamed',
      symbol: refresh,
      from: 'refresh',
      to: 'refreshToken',
    };
    expect(await watcher.poll()).toContainEqual(ev);
    expect(onlyRefresh.take()).toEqual([ev]);
    expect(onlyLogin.take()).toEqual([]);

    watcher.unwatch(onlyRefresh);
    ws.write('src/extra.rs', enc('fn helper() {}'));
    const next =
      'fn refreshToken() {}\nfn retry() {\n  refreshToken();\n}\nfn again() {\n  refreshToken();\n}\n';
    await write(ws, dev, next, 'src/auth.rs');
    await watcher.poll();

    const lifeEvs = life.take();
    expect(lifeEvs).toContainEqual(
      expect.objectContaining({ kind: 'defined', name: 'helper' })
    );
    expect(lifeEvs).toContainEqual(
      expect.objectContaining({ kind: 'removed', name: 'login' })
    );
    const [refEv] = refs.take();
    expect(refEv?.kind).toBe('references-changed');
    if (refEv?.kind === 'references-changed') {
      expect(refEv.added.map((r) => r.line)).toContain(6);
    }

    await graph.rename(refresh, 'refreshAgain', dev);
    await watcher.poll();
    expect(onlyRefresh.take()).toEqual([]);
  });

  test('poll advances the baseline and coalesces overlapping calls', async () => {
    const { graph, dev } = await openGraph(AUTH);
    const sym = (await graph.resolve('refresh'))!;
    const watcher = await SemanticWatcher.over(graph);
    const sub = watcher.watch({ symbol: sym, kinds: ['renamed'] });

    await graph.rename(sym, 'refreshToken', dev);
    const [a, b] = await Promise.all([watcher.poll(), watcher.poll()]);
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(0);
    expect(sub.take()).toHaveLength(1);
    expect(await watcher.poll()).toEqual([]);
  });

  test('pulled renames keep stable ids, reject forged/unlanded/colliding hints, and accept equivalent edges', async () => {
    const [dev, peer] = [id(), id()];
    const src = await openGraph(
      'fn refresh() {}\nfn login() {}\n',
      'src/auth.rs',
      dev,
      'remote'
    );
    const stable = (await src.graph.resolve('refresh'))!;
    const login = (await src.graph.resolve('login'))!;
    const mirror = SymbolGraph.over(
      Workspace.open(src.log, src.store, {
        source: 'remote',
        reader: dev,
        name: 'watch/mirror',
      }),
      { extractor: new HeuristicExtractor() }
    );
    await mirror.syncRenames([]);
    const watcher = await SemanticWatcher.over(mirror);
    const sub = watcher.watch();

    const collision = renameOp(stable, 'refresh', 'login', dev);
    await mirror.syncRenames([collision]);
    expect(await watcher.poll()).toEqual([]);
    expect(await mirror.resolve('refresh')).toBe(stable);
    expect(await mirror.resolve('login')).toBe(login);

    const first = await src.graph.rename(stable, 'refreshToken', dev);
    await mirror.syncRenames([collision, first.symbolOp]);
    expect(await watcher.poll()).toEqual([]);

    await src.log.repoint('watch/mirror', [...src.log.heads('remote')]);
    await mirror.syncRenames([collision, first.symbolOp]);
    await watcher.poll();
    expect(sub.take()).toEqual([
      { kind: 'renamed', symbol: stable, from: 'refresh', to: 'refreshToken' },
    ]);

    const fresh = await SemanticWatcher.over(mirror);
    const freshSub = fresh.watch({ symbol: stable, kinds: ['renamed'] });
    const second = await src.graph.rename(stable, 'refreshAgain', dev);
    await mirror.syncRenames([
      first.symbolOp,
      { ...second.symbolOp, to: 'forged' },
    ]);
    expect(await mirror.resolve('refreshToken')).toBe(stable);
    await src.log.repoint('watch/mirror', [...src.log.heads('remote')]);
    await mirror.syncRenames([first.symbolOp, second.symbolOp]);
    await fresh.poll();
    expect(freshSub.take()).toEqual([
      {
        kind: 'renamed',
        symbol: stable,
        from: 'refreshToken',
        to: 'refreshAgain',
      },
    ]);

    const eq = await shared('fn alpha() {}\n', dev);
    const alpha = (await eq.graph.resolve('alpha'))!;
    const eqWatch = await SemanticWatcher.over(eq.graph);
    const edges = [
      renameOp(alpha, 'alpha', 'beta', dev),
      renameOp(alpha, 'alpha', 'beta', peer),
    ];
    await write(eq.ws, dev, 'fn beta() {}\n');
    await eq.graph.syncRenames(edges);
    expect(await eq.graph.resolve('beta')).toBe(alpha);
    expect(await eqWatch.poll()).toEqual([
      { kind: 'renamed', symbol: alpha, from: 'alpha', to: 'beta' },
    ]);
    await eq.graph.syncRenames([...edges].reverse());
    expect(await eqWatch.poll()).toEqual([]);
  });

  test('conflicting claims are rejected in either order and never clobber birth ids', async () => {
    const [dev, peer] = [id(), id()];
    const { alpha, beta, claims } = await birthClaims(dev, peer);
    const chain = [
      renameOp(alpha, 'alpha', 'beta', dev),
      renameOp(beta, 'beta', 'gamma', peer),
    ];

    for (const rev of [false, true]) {
      const ord = rev ? [...claims].reverse() : claims;
      const fresh = await shared('fn shared() {}\n', dev);
      const prov = (await fresh.graph.resolve('shared'))!;
      const fw = await SemanticWatcher.over(fresh.graph);
      await fresh.graph.syncRenames(ord);
      expect(await fw.poll()).toEqual([]);
      expect(await fresh.graph.resolve('shared')).toBe(prov);
      expect(await fresh.graph.definitionOf(alpha)).toBeNull();

      const inc = await shared(AB, dev);
      await inc.graph.syncRenames([]);
      const iw = await SemanticWatcher.over(inc.graph);
      await write(inc.ws, dev, 'fn shared() {}\n');
      await inc.graph.syncRenames(ord);
      const evs = await iw.poll();
      const sh = (await inc.graph.resolve('shared'))!;
      expect(evs.filter((e) => e.kind === 'renamed')).toEqual([]);
      expect(evs).toContainEqual({
        kind: 'defined',
        symbol: sh,
        name: 'shared',
        path: SHARED,
      });
      expect(
        evs
          .filter((e) => e.kind === 'removed')
          .map((e) => e.symbol)
          .sort()
      ).toEqual([alpha, beta].sort());
      expect([alpha, beta]).not.toContain(sh);

      const kept = await shared('fn beta() {}\nfn gamma() {}\n', dev);
      const gamma = (await kept.graph.resolve('gamma'))!;
      const kw = await SemanticWatcher.over(kept.graph);
      await kept.graph.syncRenames(rev ? [...chain].reverse() : chain);
      expect(await kw.poll()).toEqual([]);
      expect(await kept.graph.resolve('beta')).toBe(beta);
      expect(await kept.graph.resolve('gamma')).toBe(gamma);
      expect(await kept.graph.definitionOf(alpha)).toBeNull();
    }
  });

  test('contention retries on competing birth return and promotes refuted provisionals', async () => {
    const [dev, peer] = [id(), id()];
    const { alpha, beta, claims } = await birthClaims(dev, peer);

    for (const cold of [false, true]) {
      const { ws, graph } = await shared(cold ? 'fn shared() {}\n' : AB, dev);
      let watcher: SemanticWatcher;
      if (cold) {
        await graph.syncRenames(claims);
        watcher = await SemanticWatcher.over(graph);
      } else {
        await graph.syncRenames([]);
        watcher = await SemanticWatcher.over(graph);
        await write(ws, dev, 'fn shared() {}\n');
        await graph.syncRenames(claims);
        await watcher.poll();
      }
      const prov = (await graph.resolve('shared'))!;
      expect([alpha, beta]).not.toContain(prov);

      await write(ws, dev, 'fn shared() {}\nfn beta() {}\n');
      await graph.syncRenames(claims);
      const evs = await watcher.poll();
      expect(await graph.resolve('shared')).toBe(alpha);
      expect(await graph.resolve('beta')).toBe(beta);
      expect(evs.filter((e) => e.kind === 'renamed')).toEqual([]);
      expect(evs).toContainEqual({
        kind: 'removed',
        symbol: prov,
        name: 'shared',
      });
      await graph.syncRenames(claims);
      expect(await watcher.poll()).toEqual([]);
    }

    const { ws, graph } = await shared(AB, dev);
    const localAlpha = (await graph.resolve('alpha'))!;
    const localBeta = (await graph.resolve('beta'))!;
    const localClaims = [
      renameOp(localAlpha, 'alpha', 'shared', dev),
      renameOp(localBeta, 'beta', 'shared', peer),
    ];
    await write(ws, dev, 'fn shared() {}\n');
    await graph.syncRenames(localClaims);
    await graph.symbols();
    await write(ws, dev, 'fn alpha() {}\nfn beta() {}\nfn shared() {}\n');
    await graph.syncRenames(localClaims);
    const sh = (await graph.resolve('shared'))!;
    expect((await graph.rename(sh, 'promoted', dev)).symbolOp.from).toBe(
      'shared'
    );
    expect(await graph.resolve('promoted')).toBe(sh);
  });

  test('dense adversarial rename histories stay bounded and are ignored', async () => {
    const dev = id();
    const { graph: birth } = await shared('fn alpha() {}\n', dev);
    const alpha = (await birth.resolve('alpha'))!;
    const names = Array.from({ length: 20 }, (_, i) => `step${i}`);
    const ops = [
      renameOp(alpha, 'alpha', 'target', dev),
      renameOp(alpha, 'alpha', 'step0', dev),
    ];
    for (const [i, from] of names.entries()) {
      for (const to of names.slice(i + 1)) {
        ops.push(renameOp(alpha, from, to, dev));
      }
    }

    const { graph } = await shared('fn target() {}\n', dev);
    const t0 = Date.now();
    await graph.syncRenames(ops);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(await graph.resolve('target')).not.toBe(alpha);
  }, 30_000);
});
