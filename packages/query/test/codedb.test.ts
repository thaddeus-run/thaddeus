import { Workspace } from '@thaddeus.run/fs';
import { HeuristicExtractor, SymbolGraph } from '@thaddeus.run/graph';
import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { ProvenanceLog } from '@thaddeus.run/provenance';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { CodeDB } from '../src/codedb';

beforeAll(async () => {
  await ready();
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const PAST = '2000-01-01T00:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';

async function seed(at?: string) {
  const store = new MemoryStore();
  const log = new OpLog(store);
  const author = Identity.create();
  const code = enc('fn refresh() {}\nfn login() {\n  refresh();\n}\n');
  let ops;
  let ws;
  if (at !== undefined) {
    ops = [await log.write('main', 'src/auth.rs', code, author, { at })];
    ws = Workspace.open(log, store, { source: 'main', reader: author });
  } else {
    ws = Workspace.open(log, store, { source: 'main', reader: author });
    ws.write('src/auth.rs', code);
    ops = await ws.commit(author);
  }
  const graph = SymbolGraph.over(ws, { extractor: new HeuristicExtractor() });
  const provenance = new ProvenanceLog(store);
  const db = CodeDB.over({ graph, log, provenance });
  return { author, ops, graph, provenance, db };
}

describe('CodeDB', () => {
  test('why returns verified provenance, handles absent records, and isolates forgeries', async () => {
    const { ops, provenance, author, db } = await seed();
    const op = ops[0];
    expect(db.why(op.id)).toMatchObject({ why: [], verified: false });

    const good = await provenance.record(
      op,
      { intent: 'fix refresh', reasoning: 'race', actorKind: 'agent:x' },
      author
    );
    const verified = db.why(op.id);
    expect(verified).toMatchObject({ verified: true, op: { id: op.id } });
    expect(verified.why.map((p) => p.intent)).toContain('fix refresh');

    provenance.append({ ...good, reasoning: 'a plausible lie' });
    const mixed = db.why(op.id);
    expect(mixed.why).toHaveLength(2);
    expect(mixed.verified).toBe(true);
  });

  test('time-window and principal queries honor exact boundaries and reject invalid timestamps', async () => {
    const { ops, author, db } = await seed();
    const ids = ops.map((o) => o.id);
    expect(db.touchedSince(PAST).map((o) => o.id)).toEqual(
      expect.arrayContaining(ids)
    );
    expect(db.touchedSince(FUTURE)).toEqual([]);
    expect(db.touchedBetween(PAST, FUTURE).map((o) => o.id)).toEqual(
      expect.arrayContaining(ids)
    );
    expect(db.touchedBetween(PAST, '2000-01-02T00:00:00.000Z')).toEqual([]);
    expect(db.by(author.did).map((o) => o.id)).toEqual(
      expect.arrayContaining(ids)
    );
    expect(db.by(Identity.create().did)).toEqual([]);
    expect(db.by(author.did, { from: FUTURE })).toEqual([]);
    expect(() => db.touchedSince('not-a-date')).toThrow(RangeError);
    expect(() => db.touchedBetween(PAST, 'nope')).toThrow(RangeError);

    const at = '2026-07-07T12:00:00.000Z';
    const pinned = await seed(at);
    expect(pinned.db.touchedBetween(at, at).map((o) => o.id)).toEqual([
      pinned.ops[0].id,
    ]);
    expect(
      pinned.db.touchedBetween(
        '2026-07-07T12:00:00.001Z',
        '2026-07-07T13:00:00.000Z'
      )
    ).toEqual([]);
  });

  test('callers and references join symbols to definitions and call sites', async () => {
    const { graph, db } = await seed();
    const refresh = (await graph.resolve('refresh'))!;
    const login = (await graph.resolve('login'))!;
    const callers = await db.callers(refresh);
    expect(callers.map((c) => c.symbol.id)).toContain(login);
    expect(callers.find((c) => c.symbol.id === login)?.definition?.name).toBe(
      'login'
    );
    expect((await db.references('refresh')).map((r) => r.line)).toContain(3);
    expect(await db.references('does-not-exist')).toEqual([]);
  });

  test('THA-21: one CodeDB query parses the workspace once, and the next query sees a workspace write', async () => {
    const store = new MemoryStore();
    const log = new OpLog(store);
    const author = Identity.create();
    const ws = Workspace.open(log, store, { source: 'main', reader: author });
    ws.write('src/a.rs', enc('fn refresh() {}\n'));
    for (const name of ['b', 'c', 'd']) {
      ws.write(`src/${name}.rs`, enc(`fn ${name}() {\n  refresh();\n}\n`));
    }
    await ws.commit(author);
    const heuristic = new HeuristicExtractor();
    let parses = 0;
    const graph = SymbolGraph.over(ws, {
      extractor: {
        language: heuristic.language,
        extract: (path, text) => {
          parses++;
          return heuristic.extract(path, text);
        },
      },
    });
    const db = CodeDB.over({
      graph,
      log,
      provenance: new ProvenanceLog(store),
    });
    const refresh = (await graph.resolve('refresh'))!;

    parses = 0;
    const callers = await db.callers(refresh);
    expect(new Set(callers.map((c) => c.definition?.name))).toEqual(
      new Set(['b', 'c', 'd'])
    );
    expect(parses).toBe(4);
    parses = 0;
    expect(await db.references('refresh')).toHaveLength(3);
    expect(parses).toBe(4);

    // A snapshot keeps the state it was built from; a new query rebuilds.
    const before = await graph.snapshot();
    ws.write('src/e.rs', enc('fn e() {\n  refresh();\n}\n'));
    expect(before.callersOf(refresh)).toHaveLength(3);
    expect(await db.callers(refresh)).toHaveLength(4);
    expect(await graph.callersOf(refresh)).toHaveLength(4);
  });
});
