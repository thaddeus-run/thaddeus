import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity } from '@thaddeus.run/identity';
import { contentKey } from '@thaddeus.run/migrate';
import { expect, test } from 'bun:test';

import { createWorkspaceHandler, WorkspaceClient } from '../src';
import {
  authorize,
  del,
  editor,
  id,
  migrated,
  put,
  refused,
  service,
  session,
} from './helpers';

const api = 'src/api.ts';
const app = 'src/app.ts';
const hidden = 'private.ts';
const history = { kind: 'history' } as const;

async function fixture(pageInspect?: number) {
  const s = await service({
    pageInspect,
    analyzer: () => new TypeScriptAnalyzer(),
  });
  const { owner } = await migrated(
    s,
    [],
    [
      {
        [api]: 'export function run() { return 0 }',
        [hidden]: 'old',
        'src/z.ts': 'deleted',
      },
      { [api]: 'export function run() { return 1 }', 'src/z.ts': null },
    ]
  );
  let fetch = createWorkspaceHandler(s);
  const target = {
    url: 'http://service/acme',
    tenant: 'acme',
    repo: 'web',
    fetch: (r: Request) => fetch(r),
  };
  const full = new WorkspaceClient({
    ...target,
    key: owner,
    token: await session(s, owner, { kind: 'human', grants: editor() }),
  });
  const ws = await full.create();
  const key = Identity.create();
  const shared = { did: key.did, scopes: ['read'], paths: ['src/**'] } as const;
  const token = await session(s, key, { via: owner, grants: editor() });
  const reader = new WorkspaceClient({ ...target, key, token });
  await full.write(ws.id, [
    put(api, 'export function run() { return 2 }'),
    put(app, "import {run} from './api'; run(); run()"),
    put(hidden, "import {run} from './src/api'; run()"),
  ]);
  return {
    s,
    owner,
    full,
    ws,
    key,
    shared,
    reader,
    target,
    token,
    restart: async () => {
      fetch = createWorkspaceHandler(await s.reopen());
    },
  };
}

test('THA-148 pages only visible records and pins both sides of a diff across restart', async () => {
  const { s, full, ws, reader, shared, restart, target, key, token } =
    await fixture();
  const w = ws.id;
  await refused(reader.indexed(w, history), 'not_found');
  await full.share(w, [shared], 0);
  const read = await authorize(s, key, 'read', { token });
  await refused(
    s.workspaces.queryPage(read, w, history, { limit: 201 }),
    'malformed'
  );
  const first = await reader.indexed(w, history, { limit: 1 });
  expect(first).toMatchObject({
    completeness: 'unproven',
    answer: { rows: [{ path: api, verification: 'service-signature' }] },
  });
  if (first.answer.kind !== 'history' || first.next === null)
    throw new Error('expected another page');
  const fromHead = first.answer.rows[0].id;
  const resume = { version: first.version, after: first.next };
  await restart();
  const rest = await reader.indexed(w, history, resume);
  expect(rest.answer.rows).toMatchObject([
    { path: 'src/z.ts' },
    { path: api },
    { path: 'src/z.ts' },
    { path: api, verification: 'journal-hash' },
    { path: app },
  ]);
  expect(rest.next).toBeNull();
  expect(JSON.stringify([first, rest])).not.toContain(hidden);
  const changed = await reader.indexed(
    w,
    { kind: 'changed-paths', fromHead },
    { version: first.version }
  );
  expect(changed.answer.rows).toEqual([
    {
      path: api,
      before: id('export function run() { return 0 }'),
      after: id('export function run() { return 2 }'),
    },
    {
      path: app,
      before: null,
      after: id("import {run} from './api'; run(); run()"),
    },
    { path: 'src/z.ts', before: id('deleted'), after: null },
  ]);
  expect(changed.next).toBeNull();
  const diff = await reader.indexed(
    w,
    { kind: 'diff', path: api, fromHead },
    { version: first.version }
  );
  expect(diff.answer.rows).toMatchObject([
    {
      kind: 'modified',
      text: expect.stringContaining('-export function run() { return 0 }\n'),
    },
  ]);
  for (const path of [hidden, 'missing.ts']) {
    expect(
      (await reader.indexed(w, { kind: 'diff', path })).answer.rows
    ).toEqual([]);
  }
  expect(
    (
      await reader.indexed(w, {
        kind: 'ancestor',
        ancestor: fromHead,
        descendant: ws.base.head,
      })
    ).answer.rows
  ).toEqual([true]);
  for (const [targetChange, code] of [
    [{ repo: 'elsewhere' }, 'scope_denied'],
    [{ url: 'http://service/other', tenant: 'other' }, 'wrong_tenant'],
  ] as const) {
    const other = new WorkspaceClient({
      ...target,
      key,
      token,
      ...targetChange,
    });
    await refused(other.indexed(w, history, resume), code);
  }
  await refused(
    reader.indexed(w, { ...history, path: app }, resume),
    'stale_result'
  );
  await refused(full.indexed(w, history, resume), 'stale_result');
  await refused(
    reader.indexed(w, history, {
      ...resume,
      after: { ...resume.after, offset: 2 },
    }),
    'stale_result'
  );
  await refused(reader.indexed(w, history, { limit: 201 }), 'malformed');
  await full.share(w, [{ ...shared, paths: [api] }], 1);
  await refused(reader.indexed(w, history, resume), 'stale_result');
  expect(
    (await reader.indexed(w, { kind: 'changed-paths' })).answer.rows
  ).toMatchObject([{ path: api }]);
});

test('THA-148 restricts every site to the symbol grant and rejects a stale or cancelled read', async () => {
  const { s, owner, full, ws, key, target, shared, restart } = await fixture();
  const w = ws.id;
  await full.share(w, [shared], 0);
  const found = await full.indexed(w, { kind: 'symbols', name: 'run' });
  if (found.answer.kind !== 'symbols' || found.analyzer === null)
    throw new Error('missing analyzer');
  const symbol = found.answer.rows[0].id!;
  const covered = {
    paths: ['**'],
    symbols: { ...found.analyzer, ids: [symbol] },
  };
  const token = await session(s, key, {
    via: owner,
    grants: [{ repo: 'web', scopes: ['read'], ...covered }],
  });
  const agent = new WorkspaceClient({ ...target, key, token, covered });
  const visible = await agent.indexed(w, { kind: 'symbols' });
  expect(visible.answer.rows).toMatchObject([{ id: symbol }]);
  expect(visible.coverage).toBeNull();
  const { version } = visible;
  const calls = { kind: 'callers', symbol } as const;
  const first = await agent.indexed(w, calls, { version, limit: 1 });
  expect(first.answer.rows).toMatchObject([{ path: app, caller: null }]);
  const after = first.next!;
  const last = await agent.indexed(w, calls, { version, after, limit: 1 });
  expect(last.answer.rows).toMatchObject([{ path: app, caller: null }]);
  expect(last.answer.rows).not.toEqual(first.answer.rows);
  expect(last.next).toBeNull();
  const refs = await agent.indexed(
    w,
    { kind: 'references', symbol },
    { version }
  );
  expect(refs.answer.rows).toMatchObject([
    { path: app },
    { path: app },
    { path: app },
  ]);
  await refused(agent.indexed(w, { kind: 'diff', path: api }), 'scope_denied');
  await refused(agent.indexed(w, calls), 'malformed');
  const control = new AbortController();
  const interrupted = new WorkspaceClient({
    ...target,
    key,
    token,
    covered,
    fetch: (request) => {
      const response = target.fetch(request);
      control.abort();
      return response;
    },
  });
  const signal = control.signal;
  const stopped = await interrupted
    .indexed(w, calls, { version, signal })
    .catch((e: unknown) => e);
  expect(stopped).toBe(signal.reason);
  expect(await agent.indexed(w, calls, { version, after })).toEqual(last);
  await full.write(w, [del(app)], { expect: { seq: 1 } });
  await refused(agent.indexed(w, calls, { version, after }), 'stale_result');
  // A symbol grant needs the whole model. Damage outside its paths must
  // not put a private filename into a refusal during the cold rebuild.
  await s.backend.delete(
    contentKey('acme', 'web', { path: hidden, contentId: id('old') })
  );
  await restart();
  const fault = await refused(
    agent.indexed(w, { kind: 'symbols' }),
    'invalid_record'
  );
  expect(JSON.stringify([fault.message, fault.details])).not.toContain(hidden);
});

test('THA-148 a scoped reader can name the empty base and refuses a stale diff before reading a larger file', async () => {
  const { full, reader, shared } = await fixture();
  const { id, base } = await full.create({ base: { version: 0 } });
  await full.share(id, [shared], 0);
  const position = await reader.indexed(id, {
    kind: 'ancestor',
    ancestor: base.head,
  });
  expect(position.answer.rows).toEqual([true]);
  expect(
    (await reader.indexed(id, { kind: 'changed-paths', fromHead: base.head }))
      .answer.rows
  ).toEqual([]);
  await full.write(id, [put(api, new Uint8Array(4 * 1024 * 1024 + 1))], {
    expect: { seq: 0 },
  });
  const diff = { kind: 'diff', path: api } as const;
  const stale = await refused(
    reader.indexed(id, diff, { version: position.version }),
    'stale_result'
  );
  expect(stale.details?.reason).toBe('changed');
  await refused(reader.indexed(id, diff), 'too_large');
});

test('THA-148 interleaved comparisons resume bounded scans without exposing hidden candidates', async () => {
  const { full, reader, shared, ws } = await fixture(2);
  await full.share(ws.id, [shared], 0);
  const { version, answer } = await reader.indexed(ws.id, history);
  if (answer.kind !== 'history') throw new Error('expected history');
  const query = { kind: 'changed-paths', fromHead: answer.rows[0].id } as const;
  const read = () => reader.indexed(ws.id, query, { version, limit: 1 });
  const busy = await refused(read(), 'stale_result');
  expect(busy.details).toEqual({ reason: 'behind' });
  const pinned = () =>
    reader.indexed(
      ws.id,
      { kind: 'changed-paths', fromHead: ws.base.head },
      { version }
    );
  await refused(pinned(), 'stale_result');
  const first = await read();
  expect(first.answer.rows).toMatchObject([{ path: api }]);
  expect((await pinned()).answer.rows).toMatchObject([
    { path: api },
    { path: app },
  ]);
  const rest = await reader.indexed(ws.id, query, {
    version,
    after: first.next!,
  });
  expect(rest.answer.rows).toMatchObject([{ path: app }, { path: 'src/z.ts' }]);
  expect(rest.next).toBeNull();
});
