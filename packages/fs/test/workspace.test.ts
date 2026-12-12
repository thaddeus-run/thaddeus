import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { Workspace } from '../src/workspace';

beforeAll(async () => {
  await ready();
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const id = () => Identity.create();

async function open(seed?: [string, string]) {
  const store = new MemoryStore();
  const log = new OpLog(store);
  const author = id();
  const base =
    seed !== undefined
      ? await log.write('main', seed[0], enc(seed[1]), author)
      : undefined;
  const ws = Workspace.open(log, store, { source: 'main', reader: author });
  return { store, log, author, base, ws };
}

describe('Workspace', () => {
  test('overlay reads pinned base, shadows writes, lists sorted by prefix, and stages tombstones', async () => {
    const { log, ws } = await open(['src/auth.rs', 'fn old() {}']);
    await log.write('main', 'src/auth.rs', enc('fn peer() {}'), id());
    expect(await ws.read('nope.rs')).toBeNull();
    expect(dec((await ws.read('src/auth.rs'))!)).toBe('fn old() {}');

    ws.write('src/auth.rs', enc('fn new() {}'));
    ws.write('src/a.rs', enc('a'));
    ws.write('docs/x.md', enc('x'));
    expect(dec((await ws.read('src/auth.rs'))!)).toBe('fn new() {}');
    expect(await ws.list('src/')).toEqual(['src/a.rs', 'src/auth.rs']);
    expect(await ws.list()).toEqual(['docs/x.md', 'src/a.rs', 'src/auth.rs']);
    expect(ws.status()).toContainEqual({ path: 'src/a.rs', change: 'write' });

    ws.rm('src/auth.rs');
    expect(await ws.read('src/auth.rs')).toBeNull();
    expect(await ws.list()).not.toContain('src/auth.rs');
    expect(ws.status()).toContainEqual({ path: 'src/auth.rs', change: 'rm' });
  });

  test('copies caller and returned buffers so mutations never corrupt staged content or forks', async () => {
    const { ws } = await open();
    const buf = enc('original');
    ws.write('a.rs', buf);
    const child = ws.fork();
    buf.fill(0);
    const got = (await ws.read('a.rs'))!;
    expect(dec(got)).toBe('original');
    got.fill(0);
    expect(dec((await ws.read('a.rs'))!)).toBe('original');
    expect(dec((await child.read('a.rs'))!)).toBe('original');
  });

  test('commit folds writes and tombstones parented at the pinned base', async () => {
    const { log, author, base, ws } = await open(['src/a.rs', 'a0']);
    expect(await ws.commit(author)).toEqual([]);
    await log.write('main', 'src/a.rs', enc('a-peer'), id());

    ws.write('src/a.rs', enc('a-mine'));
    ws.write('src/b.rs', enc('fn b() {}'));
    const ops = await ws.commit(author);
    expect(ops).toHaveLength(2);
    expect(ops[0]?.parents).toEqual([base!.id]);
    expect(ws.status()).toEqual([]);
    expect(dec((await ws.read('src/a.rs'))!)).toBe('a-mine');
    expect(dec((await ws.read('src/b.rs'))!)).toBe('fn b() {}');

    ws.rm('src/a.rs');
    const [tomb] = await ws.commit(author);
    expect(tomb?.payload).toBeNull();
    expect(await ws.read('src/a.rs')).toBeNull();
  });

  test('mid-batch commit failure clears committed paths and leaves remaining paths staged', async () => {
    const store = new MemoryStore();
    const real = new OpLog(store);
    let writes = 0;
    const flaky = {
      fork: (name: string, from: string) => real.fork(name, from),
      write: (v: string, p: string, b: Uint8Array, a: Identity) =>
        ++writes === 2
          ? Promise.reject(new Error('store down'))
          : real.write(v, p, b, a),
    } as unknown as OpLog;
    const author = id();
    const ws = Workspace.open(flaky, store, { source: 'main', reader: author });
    for (const p of ['a.rs', 'b.rs', 'c.rs']) ws.write(p, enc(p));
    await assert.rejects(ws.commit(author), /store down/);
    expect(ws.status().map((s) => s.path)).toEqual(['b.rs', 'c.rs']);
  });

  test('fork carries uncommitted edits and diverges on both staged and committed writes', async () => {
    const { author, ws: a } = await open();
    a.write('shared.rs', enc('base'));
    await a.commit(author);
    a.write('draft.rs', enc('wip'));

    const b = a.fork();
    expect(dec((await b.read('draft.rs'))!)).toBe('wip');
    b.write('draft.rs', enc('b-wip'));
    expect(dec((await a.read('draft.rs'))!)).toBe('wip');

    a.write('shared.rs', enc('from-a'));
    await a.commit(author);
    b.write('shared.rs', enc('from-b'));
    await b.commit(author);
    expect(dec((await a.read('shared.rs'))!)).toBe('from-a');
    expect(dec((await b.read('shared.rs'))!)).toBe('from-b');
  });

  test('grep matches committed + staged text with string/RegExp and skips undecryptable base objects', async () => {
    const { author, ws } = await open();
    ws.write('src/auth.rs', enc('fn login() {}\nfn refresh() {}\n'));
    await ws.commit(author);
    ws.write('src/new.rs', enc('fn refresh_token() {}\nfoo123bar'));
    expect(await ws.grep('refresh')).toEqual([
      { path: 'src/auth.rs', line: 2, text: 'fn refresh() {}' },
      { path: 'src/new.rs', line: 1, text: 'fn refresh_token() {}' },
    ]);
    expect(await ws.grep(/\d+/)).toEqual([
      { path: 'src/new.rs', line: 2, text: 'foo123bar' },
    ]);

    const store = new MemoryStore();
    const log = new OpLog(store);
    await log.write('main', 'secret.txt', enc('refresh SECRET'), id());
    const gated = Workspace.open(log, store, { source: 'main', reader: id() });
    expect(await gated.list()).toContain('secret.txt');
    expect(await gated.read('secret.txt')).toBeNull();
    expect(await gated.grep('refresh')).toEqual([]);
    gated.write('mine.txt', enc('refresh mine'));
    expect(await gated.grep('refresh')).toEqual([
      { path: 'mine.txt', line: 1, text: 'refresh mine' },
    ]);
  });
});
