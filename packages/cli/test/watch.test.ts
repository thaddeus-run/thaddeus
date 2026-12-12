import { Workspace } from '@thaddeus.run/fs';
import { HeuristicExtractor, SymbolGraph } from '@thaddeus.run/graph';
import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import { MemoryStore } from '@thaddeus.run/store';
import type { SemanticEvent } from '@thaddeus.run/watch';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { loadIdentity } from '../src/identity';
import { run } from '../src/run';
import {
  formatSemanticEvent,
  parseWatchInterval,
  resolveWatchSymbol,
  watchRemote,
} from '../src/watch';

beforeAll(async () => {
  await ready();
});

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-cli-watch-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function snapshotTree(root: string, dir = root): [string, Uint8Array][] {
  const entries: [string, Uint8Array][] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      entries.push(...snapshotTree(root, path));
    } else {
      entries.push([relative(root, path), new Uint8Array(readFileSync(path))]);
    }
  }
  return entries;
}

async function watchGraph(
  path = 'src/auth.rs',
  text = 'fn refresh() {}\nfn login() {}\n'
): Promise<SymbolGraph> {
  const store = new MemoryStore();
  const log = new OpLog(store);
  const identity = Identity.create();
  const ws = Workspace.open(log, store, { source: 'main', reader: identity });
  ws.write(path, new TextEncoder().encode(text));
  await ws.commit(identity);
  return SymbolGraph.over(ws, { extractor: new HeuristicExtractor() });
}

async function seedWatchRepo() {
  const server = createServer({ backend: new MemoryBackend() });
  const fetchImpl = server.fetch.bind(server);
  const home = mkdtempSync(join(tmp, 'home-'));
  const writer = mkdtempSync(join(tmp, 'writer-'));
  const writerEnv = { cwd: writer, home, fetchImpl, out: () => {} };
  await run(['identity', 'init'], { ...writerEnv, cwd: home });
  await run(['create', 'http://t', 'proj'], { ...writerEnv, cwd: home });
  await run(['clone', 'http://t', 'proj', writer], writerEnv);
  writeFileSync(
    join(writer, 'auth.rs'),
    'fn refresh() {}\nfn login() {\n  refresh();\n}\n'
  );
  await run(['push', '-m', 'initial'], writerEnv);
  return { fetchImpl, home, writer, writerEnv };
}

test('parses intervals, formats all semantic events, and resolves symbol filters', async () => {
  expect(parseWatchInterval(undefined)).toBe(2_000);
  expect(parseWatchInterval('250ms')).toBe(250);
  expect(parseWatchInterval('1m')).toBe(60_000);
  expect(() => parseWatchInterval('99ms')).toThrow('at least 100ms');
  expect(() => parseWatchInterval('2')).toThrow('invalid watch interval');

  const formatted: [SemanticEvent, string][] = [
    [
      { kind: 'defined', symbol: 'abc', name: 'f', path: 'a.rs' },
      'defined  abc  f at a.rs',
    ],
    [{ kind: 'removed', symbol: 'abc', name: 'f' }, 'removed  abc  f'],
    [
      { kind: 'renamed', symbol: 'abc', from: 'f', to: 'g' },
      'renamed  abc  f → g',
    ],
    [
      {
        kind: 'moved',
        symbol: 'abc',
        from: { path: 'a.rs', line: 1 },
        to: { path: 'b.rs', line: 2 },
      },
      'moved  abc  a.rs:1 → b.rs:2',
    ],
    [
      {
        kind: 'references-changed',
        symbol: 'abc',
        added: [{ symbol: 'abc', path: 'b.rs', line: 8 }],
        removed: [{ symbol: 'abc', path: 'a.rs', line: 4 }],
      },
      'references-changed  abc  +b.rs:8 -a.rs:4',
    ],
  ];
  for (const [ev, line] of formatted)
    expect(formatSemanticEvent(ev)).toBe(line);

  const graph = await watchGraph();
  const id = (await graph.resolve('refresh'))!;
  expect(await resolveWatchSymbol(graph, 'refresh')).toBe(id);
  expect(await resolveWatchSymbol(graph, id.slice(0, 12))).toBe(id);
  expect(
    await resolveWatchSymbol(graph, 'missing').then(
      () => {
        throw new Error('expected rejection');
      },
      (err: unknown) => String(err)
    )
  ).toContain('no symbol matching missing');
  expect(
    await resolveWatchSymbol(graph, '').then(
      () => {
        throw new Error('expected rejection');
      },
      (err: unknown) => String(err)
    )
  ).toContain('ambiguous symbol prefix');
});

// With --json a failure is the error envelope as one stderr line, also one
// after watch has started, such as a working copy whose home has no identity.
test('routes all text and JSON preflight diagnostics to stderr with empty stdout', async () => {
  const malformed = mkdtempSync(join(tmp, 'malformed-'));
  mkdirSync(join(malformed, '.thaddeus'));
  writeFileSync(join(malformed, '.thaddeus', 'config.json'), 'not json\n');
  const { writer } = await seedWatchRepo();
  const cases: [string[], string, number, string][] = [
    [['watch', '--interval', '99ms'], tmp, 2, 'at least 100ms'],
    [
      ['watch', '--json', '--kind', 'signature-changed'],
      tmp,
      2,
      'invalid watch kind',
    ],
    [['watch', '--json', 'a', 'b'], tmp, 2, 'usage: thaddeus watch'],
    [['watch', '--json', '--unknown'], tmp, 2, '--unknown'],
    [['watch', '--json'], tmp, 2, 'not a thaddeus working copy'],
    [['watch', '--json'], malformed, 1, 'JSON Parse error'],
    [['watch', '--json'], writer, 1, 'no identity'],
  ];
  for (const [args, cwd, code, msg] of cases) {
    const out: string[] = [];
    const err: string[] = [];
    expect(
      await run(args, {
        cwd,
        home: tmp,
        out: (l) => out.push(l),
        err: (l) => err.push(l),
      })
    ).toBe(code);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain(msg);
    if (args.includes('--json')) {
      const { error } = JSON.parse(err[0] ?? '') as {
        error: { code: string; message: string };
      };
      expect([args.join(' '), typeof error.code]).toEqual([
        args.join(' '),
        'string',
      ]);
    }
  }
});

test('streams JSONL without mutating observer, cleans up SIGINT, and recovers from pull 503', async () => {
  const { fetchImpl, home, writerEnv } = await seedWatchRepo();
  const observer = mkdtempSync(join(tmp, 'obs-'));
  await run(['clone', 'http://t', 'proj', observer], {
    ...writerEnv,
    cwd: observer,
  });
  writeFileSync(join(observer, 'dirty.txt'), 'uncommitted\n');
  const before = snapshotTree(observer);

  let pullCalls = 0;
  const flakyFetch = async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname.endsWith('/pull')) {
      pullCalls += 1;
      if (pullCalls === 2) {
        return new Response(JSON.stringify({ error: 'temporary' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return fetchImpl(request);
  };

  const controller = new AbortController();
  const jsonOut: string[] = [];
  const diagnostics: string[] = [];
  let ticks = 0;
  expect(
    await run(
      [
        'watch',
        'refresh',
        '--kind',
        'renamed',
        '--interval',
        '100ms',
        '--json',
      ],
      {
        cwd: observer,
        home,
        fetchImpl: flakyFetch,
        signal: controller.signal,
        sleep: async () => {
          ticks += 1;
          if (ticks === 1) {
            await run(
              ['rename', 'refresh', 'refreshToken', '-m', 'clearer'],
              writerEnv
            );
          } else if (ticks === 3) {
            controller.abort();
          }
        },
        out: (l) => jsonOut.push(l),
        err: (l) => diagnostics.push(l),
      }
    )
  ).toBe(0);
  expect(snapshotTree(observer)).toEqual(before);
  expect(jsonOut).toHaveLength(1);
  expect(JSON.parse(jsonOut[0]) as SemanticEvent).toMatchObject({
    kind: 'renamed',
    from: 'refresh',
    to: 'refreshToken',
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toContain('temporary');

  const beforeListeners = process.listeners('SIGINT');
  expect(
    await run(['watch', '--interval', '100ms'], {
      cwd: observer,
      home,
      fetchImpl,
      sleep: () => {
        const added = process
          .listeners('SIGINT')
          .find((l) => !beforeListeners.includes(l));
        expect(added).toBeDefined();
        (added as () => void)();
        return Promise.resolve();
      },
      out: () => {},
      err: () => {},
    })
  ).toBe(0);
  expect(process.listeners('SIGINT')).toEqual(beforeListeners);
});

test('retries an unlanded rename after landing and preserves one stable id across chained renames', async () => {
  const { fetchImpl, home, writerEnv } = await seedWatchRepo();
  const stable = (await (
    await watchGraph('auth.rs')
  ).resolveAt('auth.rs', 'refresh'))!;
  await run(
    ['rename', 'refresh', 'refreshToken', '--no-land', '-m', 'clearer'],
    writerEnv
  );

  const controller = new AbortController();
  const events: SemanticEvent[] = [];
  let ticks = 0;
  await watchRemote({
    server: 'http://t',
    repo: 'proj',
    view: 'main',
    identity: loadIdentity(home),
    fetchImpl,
    kinds: ['renamed'],
    intervalMs: 100,
    signal: controller.signal,
    sleep: async () => {
      ticks += 1;
      if (ticks === 1) expect(await run(['land'], writerEnv)).toBe(0);
      else if (ticks === 2) {
        await run(
          ['rename', 'refreshToken', 'refreshFinal', '-m', 'again'],
          writerEnv
        );
      } else controller.abort();
    },
    onEvent: (ev) => events.push(ev),
    onError: (err) => {
      throw err;
    },
  });
  expect(events).toEqual([
    { kind: 'renamed', symbol: stable, from: 'refresh', to: 'refreshToken' },
    {
      kind: 'renamed',
      symbol: stable,
      from: 'refreshToken',
      to: 'refreshFinal',
    },
  ]);
});

test('emits all semantic event kinds without overlapping pulls', async () => {
  const { fetchImpl, home, writer, writerEnv } = await seedWatchRepo();
  const initialGraph = await watchGraph('auth.rs');
  const refresh = (await initialGraph.resolve('refresh'))!;
  const login = (await initialGraph.resolve('login'))!;
  let activePulls = 0;
  let maxActivePulls = 0;
  const trackingFetch = async (request: Request): Promise<Response> => {
    const isPull = new URL(request.url).pathname.endsWith('/pull');
    if (isPull) {
      activePulls += 1;
      maxActivePulls = Math.max(maxActivePulls, activePulls);
    }
    try {
      return await fetchImpl(request);
    } finally {
      if (isPull) activePulls -= 1;
    }
  };

  const controller = new AbortController();
  const events: SemanticEvent[] = [];
  let ticks = 0;
  await watchRemote({
    server: 'http://t',
    repo: 'proj',
    view: 'main',
    identity: loadIdentity(home),
    fetchImpl: trackingFetch,
    intervalMs: 100,
    signal: controller.signal,
    sleep: async () => {
      ticks += 1;
      if (ticks === 1) {
        await run(
          ['rename', 'refresh', 'refreshToken', '-m', 'clearer'],
          writerEnv
        );
      } else if (ticks === 2) {
        writeFileSync(
          join(writer, 'auth.rs'),
          'fn helper() {}\nfn refreshToken() {}\nfn retry() {\n  refreshToken();\n}\n'
        );
        await run(['push', '-m', 'reshape'], writerEnv);
      } else controller.abort();
    },
    onEvent: (ev) => events.push(ev),
    onError: (err) => {
      throw err;
    },
  });
  expect(maxActivePulls).toBe(1);
  expect(events.filter((e) => e.kind === 'renamed')).toHaveLength(1);
  expect(events.filter((e) => e.kind === 'defined')).toHaveLength(2);
  expect(events.filter((e) => e.kind === 'removed')).toEqual([
    { kind: 'removed', symbol: login, name: 'login' },
  ]);
  expect(events.filter((e) => e.kind === 'moved')).toEqual([
    {
      kind: 'moved',
      symbol: refresh,
      from: { path: 'auth.rs', line: 1 },
      to: { path: 'auth.rs', line: 2 },
    },
  ]);
  expect(events.filter((e) => e.kind === 'references-changed')).toEqual([
    {
      kind: 'references-changed',
      symbol: refresh,
      added: [{ symbol: refresh, path: 'auth.rs', line: 4 }],
      removed: [{ symbol: refresh, path: 'auth.rs', line: 3 }],
    },
  ]);
});
