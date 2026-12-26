import { proveChangePolicy } from '@thaddeus.run/authority';
import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity } from '@thaddeus.run/identity';
import { contentKey } from '@thaddeus.run/migrate';
import { expect, test } from 'bun:test';

import { createWorkspaceHandler, QUERY_LINE, WorkspaceClient } from '../src';
import {
  authorize,
  del,
  editor,
  fp,
  id,
  interceptBackend,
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

test('THA-11: history, symbols and checkpoint comparisons follow an explicit base change', async () => {
  const { full, restart, reader, shared } = await fixture(2);
  const { id: w } = await full.create({ base: { version: 1 } });
  const saved = await full.write(w, [
    put(app, 'export const local = 1'),
    del('src/z.ts'),
  ]);
  const before = await full.checkpoint(w, 'before');
  await full.share(w, [{ ...shared, paths: [app] }], 0);
  const cursor = (await reader.files(w)).next;
  if (cursor === null || typeof cursor === 'string')
    throw new Error('expected a hidden position');
  const symbols = { kind: 'symbols', name: 'local' } as const;
  const found = await full.indexed(w, symbols);
  const old = await full.indexed(w, history);
  const boundary = { expect: { seq: saved.seq }, retry: 'safe' };
  const update = await full.updateBase(w, boundary);
  const after = await full.checkpoint(w, 'after');
  expect(after.base.version).toBe(2);
  expect(after.changes.map((c) => c.path)).toEqual([app]);
  expect((await full.indexed(w, symbols)).answer).toEqual(found.answer);
  const changes = await full.indexed(w, { kind: 'changed-paths' });
  expect(changes.answer.rows).toEqual(after.changes);
  await refused(
    full.indexed(w, history, { version: old.version }),
    'stale_result'
  );
  const diff = { kind: 'semantic-diff', from: 'before', to: 'after' } as const;
  const compared = await full.indexed(w, diff);
  expect(compared.answer.rows).toContainEqual(
    expect.objectContaining({ kind: 'file', path: api })
  );
  const heads = await full.indexed(w, history);
  expect(heads.answer.rows).toContainEqual(
    expect.objectContaining({ id: update.to.head })
  );
  const precedes = async (ancestor: string, descendant: string) =>
    (await full.indexed(w, { kind: 'ancestor', ancestor, descendant })).answer
      .rows[0];
  expect(await precedes(saved.entry, update.to.head)).toBe(false);
  expect(await precedes(update.to.head, saved.entry)).toBe(false);
  expect(await precedes(saved.entry, update.entry)).toBe(true);
  expect(await precedes(update.to.head, update.entry)).toBe(true);
  await refused(reader.files(w, { after: cursor }), 'stale_result');
  const next = (await reader.files(w)).next;
  expect(next).toEqual({ position: 1, version: 2 });
  expect(
    (await reader.files(w, { after: next! })).entries.map((file) => file.path)
  ).toEqual([app]);
  await restart();
  expect((await full.indexed(w, diff)).answer).toEqual(compared.answer);
  expect((await full.indexed(w, history)).answer).toEqual(heads.answer);
  expect((await full.indexed(w, symbols)).answer).toEqual(found.answer);
  expect((await full.checkpoints(w)).checkpoints.map((c) => c.id)).toEqual([
    before.id,
    after.id,
  ]);
});

test('repository searches page the published revision, separate from workspace edits and other read grants', async () => {
  const { s, owner, key, token } = await fixture();
  const full = await authorize(s, owner, 'read', { kind: 'human' });
  const read = await authorize(s, key, 'read', { token, paths: ['src/**'] });
  const search = { kind: 'code', text: 'return', limit: 1 } as const;
  const first = await s.workspaces.searchRepository(read, 'main', search);
  expect(first).toMatchObject({
    version: 2,
    revision: (await s.authority.head('acme', 'web', 'main'))?.revision,
    rows: [{ path: api, text: 'export function run() { return 1 }' }],
  });
  if (first.next === null) throw new Error('expected a continuation');
  const resume = { ...search, after: first.next };
  expect(
    (await s.workspaces.searchRepository(read, 'main', resume)).rows
  ).toEqual([]);
  for (const [auth, request] of [
    [full, resume],
    [read, { ...resume, text: 'other' }],
    [read, { ...resume, at: 1 }],
  ] as const) {
    await refused(
      s.workspaces.searchRepository(auth, 'main', request),
      'stale_result'
    );
  }
  const symbols = { kind: 'symbols', text: 'run' } as const;
  const result = await s.workspaces.searchRepository(read, 'main', symbols);
  expect(result).toMatchObject({
    revision: first.revision,
    coverage: { supported: 1 },
    rows: [{ path: api, locator: { name: 'run' } }],
  });
  expect(await s.workspaces.list(read, {})).toMatchObject({ workspaces: [] });
  const old = await s.workspaces.searchRepository(read, 'main', {
    ...search,
    at: 1,
  });
  expect(old).toMatchObject({
    version: 1,
    head: 2,
    rows: [{ text: 'export function run() { return 0 }' }],
  });
});

test('published searches leave a full workspace graph cache intact', async () => {
  const s = await service({
    analyzer: () => new TypeScriptAnalyzer(),
    graph: { cachedGraphs: 1 },
  });
  const { owner } = await migrated(
    s,
    [],
    [{ [api]: 'export function run() {}' }]
  );
  const read = await authorize(s, owner, 'read', { kind: 'human' });
  const edit = await authorize(s, owner, 'edit', { kind: 'human' });
  const ws = await s.workspaces.create(edit, { retry: 'workspace' });
  const query = () =>
    s.workspaces.indexed(read, ws.id, { kind: 'symbols', name: 'run' });
  expect((await query()).work.indexedFiles).toBe(1);
  const page = await s.workspaces.searchRepository(read, 'main', {
    kind: 'symbols',
    text: 'run',
  });
  expect(page.rows).toHaveLength(1);
  expect((await query()).work.indexedFiles).toBe(0);
});

test('cached symbols disappear on interrupted rollback and return after a new cutover', async () => {
  const s = await service({ analyzer: () => new TypeScriptAnalyzer() });
  const { owner, rollback, again } = await migrated(
    s,
    [],
    [{ [api]: 'export function run() {}' }]
  );
  const read = await authorize(s, owner, 'read', { kind: 'human' });
  const search = () =>
    s.workspaces.searchRepository(read, 'main', {
      kind: 'symbols',
      text: 'run',
    });
  expect((await search()).rows).toHaveLength(1);
  const interrupted = new Error('rollback interrupted');
  const other = await s.reopen(
    interceptBackend(s.backend, {
      async delete(key, remove) {
        await remove();
        if (key.includes('/content/')) throw interrupted;
      },
    })
  );
  expect(await rollback(other).catch((error: unknown) => error)).toBe(
    interrupted
  );
  await refused(search(), 'wrong_state');
  await rollback();
  await refused(search(), 'wrong_state');
  await again();
  expect((await search()).rows).toHaveLength(1);
});

test('a pinned search previews late matches and refuses a gap in the published history', async () => {
  const s = await service();
  const line = 'x'.repeat(600) + 'target' + 'y'.repeat(600);
  const { owner } = await migrated(
    s,
    [],
    [{ [api]: line }, { [api]: 'second' }, { [api]: 'third' }]
  );
  const read = await authorize(s, owner, 'read', { kind: 'human' });
  const search = () =>
    s.workspaces.searchRepository(read, 'main', {
      kind: 'code',
      text: 'target',
      at: 1,
    });
  const page = await search();
  if (page.kind !== 'code') throw new Error('expected code matches');
  const [match] = page.rows;
  expect(match.column).toBe(601);
  expect(match.text.length).toBeLessThanOrEqual(QUERY_LINE);
  expect(match.text).toContain('xtargety');

  const keys = [...(await s.backend.list('authority/head/acme/'))].sort();
  await s.backend.delete(keys[2]);
  await refused(s.migrator.snapshot(read, 'main', 1), 'incomplete');
  await refused(search(), 'incomplete');
});

test('a symbol page resumes after restart only under the same analyzer version', async () => {
  const s = await service({ analyzer: () => new TypeScriptAnalyzer() });
  const { owner } = await migrated(
    s,
    [],
    [
      {
        [api]: 'export function run() {}',
        [app]: 'export function run() {}',
      },
    ]
  );
  const query = { kind: 'symbols', text: 'run', limit: 1 } as const;
  const read = (instance: typeof s) =>
    authorize(instance, owner, 'read', { kind: 'human' });
  const first = await s.workspaces.searchRepository(
    await read(s),
    'main',
    query
  );
  expect(first.rows).toMatchObject([{ path: api }]);
  if (first.next === null) throw new Error('expected a second symbol');
  const more = { ...query, after: first.next };
  const restarted = await s.reopen();
  expect(
    await restarted.workspaces.searchRepository(
      await read(restarted),
      'main',
      more
    )
  ).toMatchObject({ rows: [{ path: app }], next: null });
  const changed = await service({
    ...s,
    analyzer: () => new TypeScriptAnalyzer({ libRoot: 'lib.es5.d.ts' }),
  });
  await refused(
    changed.workspaces.searchRepository(await read(changed), 'main', more),
    'stale_result'
  );
});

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
  await refused(
    agent.indexed(w, { kind: 'semantic-diff', to: 'private' }),
    'scope_denied'
  );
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

test('THA-37 compares pinned entries, including a mixed rename and its callers, after later saves', async () => {
  const { full, ws, reader, shared, restart, s } = await fixture();
  const w = ws.id;
  await full.write(w, [
    put(
      app,
      "import {run} from './api'; export function start() { return run() }"
    ),
  ]);
  const start = await full.checkpoint(w, 'start');
  const graph = await full.editTargets(w, api);
  const run = graph.file!.symbols[0];
  const caller = (await full.editTargets(w, app)).file!.symbols[0].id;
  await full.transaction(w, {
    retry: 'mixed',
    observed: graph.at!,
    steps: [
      {
        kind: 'rename-symbol',
        target: run.id!,
        expect: { locator: run.locator },
        to: 'go',
      },
      {
        kind: 'write',
        path: 'extra.ts',
        expect: null,
        text: 'export const extra = 1',
      },
    ],
  });
  await full.patch(w, [fp(api, 'return 2', 'return 3')]);
  const end = await full.checkpoint(w, 'end');
  const query = { kind: 'semantic-diff', from: start.seq, to: 'end' } as const;
  const first = await full.indexed(w, query, { limit: 1 });
  expect(first.answer).toMatchObject({
    analysis: 'verified',
    binding: {
      workspace: w,
      base: ws.base,
      analyzer: graph.analyzer,
      policyVersion: s.authority.policy('acme').version,
      from: {
        checkpoint: start.id,
        journal: start.journal,
        revision: start.revision,
      },
      to: { checkpoint: end.id, journal: end.journal, revision: end.revision },
    },
  });
  await full.write(w, [del(api)]);
  await restart();
  const resume = { version: first.version, after: first.next! };
  const last = await full.indexed(w, query, resume);
  const rows = [...first.answer.rows, ...last.answer.rows];
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'intent',
        operation: 'rename-symbol',
        to: 'go',
      }),
      expect.objectContaining({
        kind: 'symbol',
        id: run.id,
        change: 'renamed',
      }),
      expect.objectContaining({
        kind: 'symbol',
        change: 'added',
        after: [expect.objectContaining({ name: 'extra' })],
      }),
      expect.objectContaining({
        kind: 'call',
        evidence: 'changed-symbol',
        target: run.id,
        caller,
        path: app,
        side: 'after',
      }),
      expect.objectContaining({
        kind: 'file',
        path: api,
        classification: 'logical',
        patch: expect.objectContaining({
          text: expect.stringContaining('+export function go() { return 3 }'),
        }),
      }),
    ])
  );
  await refused(
    full.indexed(w, { ...query, from: undefined }, resume),
    'stale_result'
  );
  await refused(
    full.indexed(w, { ...query, from: 'end', to: 'start' }),
    'malformed'
  );
  await full.share(w, [shared], 0);
  await refused(reader.indexed(w, query), 'scope_denied');
});

test('THA-37 comments, hand renames and unparsed changes never grant a review exemption', async () => {
  const { full, ws } = await fixture();
  const w = ws.id;
  const compare = async (from: string, to: string) => {
    await full.checkpoint(w, to);
    const { answer } = await full.indexed(w, {
      kind: 'semantic-diff',
      from,
      to,
    });
    if (answer.kind !== 'semantic-diff')
      throw new Error('expected semantic diff');
    expect(answer.review).toBe('preserve');
    return answer;
  };
  await full.checkpoint(w, 'base');
  await full.patch(w, [fp(api, 'return 2', '/* why */ return 2')]);
  expect(await compare('base', 'notes')).toMatchObject({
    analysis: 'heuristic',
    rows: [{ kind: 'file', classification: 'comment-only' }],
  });
  await full.patch(w, [fp(api, 'run()', 'manual()')]);
  const renamed = await compare('notes', 'manual');
  expect(
    renamed.rows
      .filter((r) => r.kind === 'symbol')
      .map((r) => r.change)
      .sort()
  ).toEqual(['added', 'removed']);
  await full.patch(w, [fp(api, 'manual()', 'manual(')]);
  expect(await compare('manual', 'broken')).toMatchObject({
    analysis: 'unavailable',
    rows: [
      { kind: 'file', classification: 'unavailable', reason: 'syntax' },
      {
        kind: 'symbol',
        change: 'unverified',
        id: renamed.rows
          .filter((r) => r.kind === 'symbol')
          .find((r) => r.change === 'added')?.id,
      },
    ],
  });
});

test('THA-37 the base diff keeps patches without an analyzer and rejects an old policy version', async () => {
  const s = await service({ graph: { graphEntries: 1 } });
  const { owner } = await migrated(s);
  const client = new WorkspaceClient({
    url: 'http://service/acme',
    tenant: 'acme',
    repo: 'web',
    key: owner,
    token: await session(s, owner, { kind: 'human', grants: editor() }),
    fetch: createWorkspaceHandler(s),
  });
  const w = await client.create();
  const query = { kind: 'semantic-diff', to: 'candidate' } as const;
  await client.write(w.id, [put(api, 'let n = 1')]);
  await client.patch(w.id, [fp(api, '1', '2')]);
  await client.checkpoint(w.id, query.to);
  const behind = await refused(client.indexed(w.id, query), 'stale_result');
  expect(behind.details?.reason).toBe('behind');
  const { version, answer } = await client.indexed(w.id, query);
  expect(answer).toMatchObject({
    analysis: 'unavailable',
    review: 'preserve',
    binding: { from: { revision: w.base.revision }, analyzer: null },
    rows: [
      {
        path: api,
        classification: 'unavailable',
        patch: { text: expect.stringContaining('+let n = 2') },
      },
    ],
  });
  const policy = s.authority.policy('acme');
  const change = {
    tenant: 'acme',
    service: s.authority.did,
    admin: owner.did,
    expectedVersion: policy.version,
    policy: { admins: policy.admins, members: policy.members },
  };
  await s.authority.changePolicy(
    change,
    proveChangePolicy(owner, change, { now: s.clock.now() })
  );
  await refused(client.indexed(w.id, query, { version }), 'stale_result');
});

test('THA-37 identical file revisions can retire and replace a symbol', async () => {
  const { full, ws } = await fixture();
  const start = await full.checkpoint(ws.id, 'original');
  const original = (await full.editTargets(ws.id, api)).file!.symbols[0].id;
  await full.write(ws.id, [del(api)]);
  await full.write(ws.id, [put(api, 'export function run() { return 2 }')]);
  const end = await full.checkpoint(ws.id, 'replaced');
  expect(end.revision).toBe(start.revision);
  const { answer } = await full.indexed(ws.id, {
    kind: 'semantic-diff',
    from: start.seq,
    to: end.seq,
  });
  if (answer.kind !== 'semantic-diff')
    throw new Error('expected semantic diff');
  expect(answer.rows.some((r) => r.kind === 'file')).toBeFalse();
  expect(answer.rows.filter((r) => r.kind === 'symbol')).toMatchObject([
    { change: 'removed', id: original },
    {
      change: 'added',
      id: (await full.editTargets(ws.id, api)).file!.symbols[0].id,
    },
  ]);
});

test('THA-37 follows a redirected call and separates comment edits from declaration changes', async () => {
  const {
    full,
    ws: { id: w },
  } = await fixture();
  const source = `export function a() { return 1 }
export function b() { return 2 }
export { a as run, b as stop }
export const n = 1`;
  await full.write(w, [
    put(api, source),
    put(app, "import {run, stop} from './api'; run(); stop();"),
    put('left.ts', "export {a as f} from './src/api'"),
    put('right.ts', 'export {}'),
    put('aliases.ts', "export {a as f, a as foo} from './src/api'"),
    put('short.ts', "import * as api from './aliases'; api.f()"),
    put('other.js', 'export class Widget {}'),
    put(
      'both.ts',
      "import * as left from './left'; import * as right from './right'; left.f?.(); right.f?.()"
    ),
    put(
      'types.js',
      `/**
 * @typedef {object} Options
 * @property {string} title old description
 */
export const v = 1;
/** @returns {keyof [string]} */
export function typed() {}
/** @returns {import("./other.js").Widget} */
export function widget() {}`
    ),
  ]);
  const [a, b] = (await full.editTargets(w, api)).file!.symbols;
  await full.checkpoint(w, 'before');
  await full.patch(w, [
    {
      path: api,
      edits: [
        { find: 'a as run, b as stop', replace: 'b as run, a as stop' },
        { find: 'return 1', replace: '/* Contact dev@example.com */ return 1' },
        { find: 'const n', replace: 'let n' },
      ],
    },
    fp(app, 'stop();', 'stop(); run();'),
    fp('short.ts', 'api.f()', 'api.foo()'),
    fp('left.ts', "export {a as f} from './src/api'", 'export {}'),
    fp('right.ts', 'export {}', "export {a as f} from './src/api'"),
    fp('both.ts', 'import * as left', '// note\nimport * as left'),
    {
      path: 'types.js',
      edits: [
        { find: 'keyof', replace: 'readonly' },
        { find: 'import(', replace: 'typeof import(' },
        { find: 'old description', replace: 'new description' },
      ],
    },
  ]);
  await full.checkpoint(w, 'after');
  const { answer } = await full.indexed(w, {
    kind: 'semantic-diff',
    from: 'before',
    to: 'after',
  });
  if (answer.kind !== 'semantic-diff')
    throw new Error('expected semantic diff');
  expect(
    answer.rows.filter((r) => r.kind === 'call' && r.path === app)
  ).toMatchObject([
    { side: 'before', target: a.id, evidence: 'changed-edge' },
    { side: 'before', target: b.id, evidence: 'changed-edge' },
    { side: 'after', target: b.id, evidence: 'changed-edge' },
    { side: 'after', target: a.id, evidence: 'changed-edge' },
    { side: 'after', target: b.id, evidence: 'edited-range' },
  ]);
  expect(
    answer.rows.filter((r) => r.kind === 'reference' && r.path === app)
  ).toHaveLength(9);
  expect(
    answer.rows
      .filter((r) => r.kind === 'call' || r.kind === 'reference')
      .filter((r) => r.path === 'both.ts' && r.target === a.id)
      .map((r) => [r.kind, r.side])
  ).toEqual([
    ['reference', 'before'],
    ['call', 'before'],
    ['reference', 'after'],
    ['call', 'after'],
  ]);
  expect(
    answer.rows.filter((r) => r.kind === 'call' && r.path === hidden)
  ).toMatchObject([
    { side: 'before', target: a.id },
    { side: 'after', target: b.id },
  ]);
  expect(
    answer.rows
      .filter((r) => r.kind === 'symbol')
      .map((r) => r.after[0].name)
      .sort()
  ).toEqual(['n', 'typed', 'widget']);
  expect(
    answer.rows.filter(
      (r) =>
        (r.kind === 'reference' || r.kind === 'call') && r.path === 'short.ts'
    )
  ).toMatchObject([
    { kind: 'reference', side: 'before', evidence: 'edited-range' },
    { kind: 'call', side: 'before', evidence: 'edited-range' },
    { kind: 'reference', side: 'after', evidence: 'edited-range' },
    { kind: 'call', side: 'after', evidence: 'edited-range' },
  ]);
});
