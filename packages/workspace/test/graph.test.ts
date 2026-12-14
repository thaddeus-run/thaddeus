import type { Authorization } from '@thaddeus.run/authority';
import type { Analyzer } from '@thaddeus.run/graph';
import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity } from '@thaddeus.run/identity';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  entryId,
  type GraphResult,
  type JournalEntry,
  journalKey,
} from '../src';
import {
  authorize,
  DUMMY_READ,
  editor,
  fp,
  type Holder,
  holder,
  interceptBackend,
  migrated,
  put,
  refused,
  type Service,
  service,
} from './helpers';

// THA-36: the trusted service's symbol graph for a workspace, built from
// the journal, bound to the entry, revision and analyzer version it
// describes, the same for every reader, and rebuilt the same after a
// restart.

const TS_VERSIONS: readonly Record<string, string | null>[] = [
  {
    'README.md': 'readme\n',
    'src/auth.ts':
      'export function refresh() { return 1; }\nexport class Session { renew(): void {} }\n',
    'src/use.ts':
      "import { refresh, Session } from './auth';\nexport function login(s: Session) { refresh(); s.renew(); }\n",
    'src/other.ts': 'export const other = 1;\n',
  },
];

const analyzer = (): Analyzer => new TypeScriptAnalyzer();

let s: Service;
let alice: Holder;
let bob: Holder;
let workspace = '';
let retries = 0;
const retry = (): string => `g-${retries++}`;

beforeAll(async () => {
  s = await service({ analyzer });
  const [a, b] = [Identity.create(), Identity.create()];
  await migrated(
    s,
    [
      { who: a, grants: editor() },
      { who: b, grants: editor() },
    ],
    TS_VERSIONS
  );
  alice = await holder(s, a);
  bob = await holder(s, b);
});

// Every symbol id of the graph's files, by display name.
async function ids(
  on: Service,
  auth: Authorization,
  id: string,
  paths: readonly string[] = [
    'src/auth.ts',
    'src/use.ts',
    'src/other.ts',
    'src/new.ts',
  ]
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const path of paths) {
    const graph = await on.workspaces.graph(auth, id, { path });
    for (const symbol of graph.file?.symbols ?? []) {
      out[symbol.display] = symbol.id;
    }
  }
  return out;
}

// A read authorization for `who`'s session on another process's authority.
const reader = (on: Service, who: Holder): Promise<Authorization> =>
  authorize(on, who.who, 'read', { token: who.token });

const summary = (g: GraphResult) => ({
  state: g.state,
  head: g.head,
  at: g.at,
  analyzer: g.analyzer,
  identity: g.identity,
});

describe('THA-36 workspace symbol graph', () => {
  test('follows the journal, binds to the revision, and answers the same for a second identity, a second workspace and after a restart', async () => {
    const read = await alice.can('read');
    const ws = await s.workspaces.create(await alice.can('edit'), {
      retry: retry(),
    });
    workspace = ws.id;
    const first = await s.workspaces.graph(read, ws.id);
    expect(first).toMatchObject({
      state: 'ready',
      head: { seq: 0, entry: null },
      at: { seq: 0, entry: null, revision: ws.base.revision },
      analyzer: { family: 'typescript' },
      coverage: { supported: 3, analyzed: 3, unsupported: 1 },
      update: { rebuilt: true, entries: 0 },
    });
    const base = await ids(s, read, ws.id);
    expect(Object.keys(base).sort()).toEqual([
      'src/auth.ts#Session',
      'src/auth.ts#Session.renew',
      'src/auth.ts#refresh',
      'src/other.ts#other',
      'src/use.ts#login',
    ]);

    // A save that edits a body and adds a file analyzes the changed files
    // and the one that imports them, and keeps every id.
    const saved = await s.workspaces.write(await alice.can('edit'), ws.id, {
      retry: retry(),
      edits: [
        put(
          'src/auth.ts',
          'export function refresh() { return 2; }\nexport class Session { renew(): void {} }\n'
        ),
        put(
          'src/new.ts',
          "import { refresh } from './auth';\nexport function signIn() { refresh(); }\n"
        ),
      ],
    });
    const second = await s.workspaces.graph(read, ws.id, {
      path: 'src/auth.ts',
    });
    expect(second).toMatchObject({
      state: 'ready',
      head: { seq: 1, entry: saved.entry },
      at: { seq: 1, entry: saved.entry },
      update: { rebuilt: false, entries: 1, parsed: 2, resolved: 3, reused: 1 },
    });
    expect(
      second.file?.symbols.find((x) => x.display === 'src/auth.ts#refresh')
    ).toMatchObject({
      id: base['src/auth.ts#refresh'],
      references: 4,
      callers: 2,
    });
    expect(await ids(s, read, ws.id)).toMatchObject(base);
    // The checkpoint of this entry names the revision the graph describes.
    const point = await s.workspaces.checkpoint(
      await alice.can('edit'),
      ws.id,
      {
        name: 'saved',
        retry: retry(),
      }
    );
    expect(point.revision).toBe(second.at?.revision as string);

    // A rename by hand through a patch ends one identity and starts another.
    await s.workspaces.patch(await alice.can('edit'), read, ws.id, {
      retry: retry(),
      files: [
        fp('src/auth.ts', 'refresh', 'rotate'),
        fp('src/use.ts', 'refresh', 'rotate', { all: true }),
        fp('src/new.ts', 'refresh', 'rotate', { all: true }),
      ],
      read: DUMMY_READ,
    });
    const renamed = await s.workspaces.graph(read, ws.id);
    const last = renamed.identity.at(-1);
    expect(last).toMatchObject({
      at: { seq: 2 },
      born: [{ display: 'src/auth.ts#rotate' }],
      ended: [
        {
          id: base['src/auth.ts#refresh'],
          display: 'src/auth.ts#refresh',
          reason: 'removed',
        },
      ],
    });

    // A half-typed autosave: the file is unanalyzed, its symbol keeps its
    // id, flagged unverified.
    await s.workspaces.write(await alice.can('edit'), ws.id, {
      retry: retry(),
      edits: [
        put(
          'src/use.ts',
          "import { rotate, Session } from './auth';\nexport function login(s: Session) { rot\n"
        ),
      ],
    });
    const half = await s.workspaces.graph(read, ws.id, { path: 'src/use.ts' });
    expect(half.coverage?.unanalyzed.map((u) => [u.path, u.reason])).toEqual([
      ['src/use.ts', 'syntax'],
    ]);
    expect(half.file?.symbols).toMatchObject([
      {
        display: 'src/use.ts#login',
        id: base['src/use.ts#login'],
        unverified: true,
      },
    ]);
    const before = await ids(s, read, ws.id);

    // A second identity with read over every file sees the same graph.
    await s.workspaces.share(await alice.can('edit'), ws.id, {
      expectedVersion: 0,
      members: [{ did: bob.who.did, scopes: ['read'], paths: ['**'] }],
    });
    const bobRead = await bob.can('read');
    expect(summary(await s.workspaces.graph(bobRead, ws.id))).toEqual(
      summary(await s.workspaces.graph(read, ws.id))
    );
    expect(await ids(s, bobRead, ws.id)).toEqual(before);

    // A second workspace on the same base shares the base's ids and keeps
    // its own journal.
    const other = await s.workspaces.create(await bob.can('edit'), {
      retry: retry(),
    });
    expect(await ids(s, bobRead, other.id)).toEqual(base);

    // After a restart, a new process rebuilds the graph from the journal
    // and computes the same ids at the same position.
    const restarted = await s.reopen();
    const readAfter = await reader(restarted, alice);
    const again = await restarted.workspaces.graph(readAfter, ws.id);
    expect(again.update).toMatchObject({ rebuilt: true, entries: 3 });
    expect(summary(again)).toEqual(
      summary(await s.workspaces.graph(read, ws.id))
    );
    expect(await ids(restarted, readAfter, ws.id)).toEqual(before);

    // A file of many `eval`s answers with a bounded list: each `eval` may use
    // every declaration of the file, so the answer lists the first
    // GRAPH_AMBIGUITIES sites with GRAPH_CANDIDATES ids each, and counts the
    // rest.
    const evals = await s.workspaces.create(await alice.can('edit'), {
      retry: retry(),
    });
    const declared = Array.from(
      { length: 30 },
      (_, i) => `export function f${i}() {}`
    );
    await s.workspaces.write(await alice.can('edit'), evals.id, {
      retry: retry(),
      expect: { seq: 0 },
      edits: [
        put(
          'src/evals.ts',
          [
            ...declared,
            ...Array.from({ length: 600 }, () => "eval('x');"),
          ].join('\n')
        ),
      ],
    });
    const many = await s.workspaces.graph(read, evals.id, {
      path: 'src/evals.ts',
    });
    expect([
      many.file?.ambiguities.length,
      many.file?.omitted,
      many.file?.ambiguities[0]?.candidates.length,
      many.file?.ambiguities[0]?.more,
    ]).toEqual([500, 100, 20, 10]);
    expect(
      many.file?.symbols.find((sym) => sym.display === 'src/evals.ts#f0')
        ?.ambiguities
    ).toBe(600);
  }, 30_000);

  test('refuses partial readers and reports bounds, analyzer failure and damaged entries without guessing, then recovers', async () => {
    const read = await alice.can('read');
    // A reader who may not read every file gets no graph, only a count.
    await s.workspaces.share(await alice.can('edit'), workspace, {
      expectedVersion: 1,
      members: [
        {
          did: bob.who.did,
          scopes: ['read'],
          paths: ['**'],
          except: ['README.md'],
        },
      ],
    });
    const partial = await refused(
      s.workspaces.graph(await bob.can('read'), workspace),
      'scope_denied'
    );
    expect(partial.details).toEqual({ hidden: 1 });

    const reopen = (options: Parameters<typeof service>[0]) =>
      service({
        backend: s.backend,
        clock: s.clock,
        identity: s.identity,
        rootBytes: s.rootBytes,
        ...options,
      });

    // A service without an analyzer, and a workspace over the bounds.
    const none = await reopen({});
    expect(
      await none.workspaces.graph(await reader(none, alice), workspace)
    ).toMatchObject({
      state: 'unavailable',
      reason: 'this service runs no analyzer',
      at: null,
    });
    const small = await reopen({
      analyzer,
      graph: { graphLimits: { files: 2 } },
    });
    const over = await small.workspaces.graph(
      await reader(small, alice),
      workspace
    );
    expect(over).toMatchObject({ state: 'unavailable', at: null });
    expect(over.reason).toContain("over the analyzer's bound of 2");

    // One entry per call: the graph says how far behind it is.
    const slow = await reopen({ analyzer, graph: { graphEntries: 1 } });
    const steps: [string, number][] = [];
    const slowRead = await reader(slow, alice);
    for (;;) {
      const g = await slow.workspaces.graph(slowRead, workspace);
      steps.push([g.state, g.at?.seq ?? -1]);
      if (g.state === 'ready') break;
    }
    expect(steps).toEqual([
      ['behind', 1],
      ['behind', 2],
      ['ready', 3],
    ]);

    // An analyzer that fails leaves the graph at the last entry it
    // analyzed, says so, and goes on once it succeeds.
    let explode = true;
    const fragile = (): Analyzer => {
      const inner = new TypeScriptAnalyzer();
      return {
        version: inner.version,
        supports: (path) => inner.supports(path),
        analyze: (request) => {
          if (
            explode &&
            [...request.files.values()].some(
              (f) => f.text?.includes('EXPLODE') === true
            )
          ) {
            throw new Error('parser crashed');
          }
          return inner.analyze(request);
        },
      };
    };
    const shaky = await reopen({ analyzer: fragile });
    const shakyRead = await reader(shaky, alice);
    await shaky.workspaces.write(
      await authorize(shaky, alice.who, 'edit', { token: alice.token }),
      workspace,
      {
        retry: retry(),
        expect: { seq: 3 },
        edits: [put('src/boom.ts', '// EXPLODE\n')],
      }
    );
    expect(await shaky.workspaces.graph(shakyRead, workspace)).toMatchObject({
      state: 'failed',
      reason: 'the analyzer failed: parser crashed',
      head: { seq: 4 },
      at: { seq: 3 },
    });
    explode = false;
    expect(await shaky.workspaces.graph(shakyRead, workspace)).toMatchObject({
      state: 'ready',
      at: { seq: 4 },
    });

    // A journal entry that is not the entry its place calls for is a
    // damaged record, never a graph built on it. Entry 2 rewritten with an
    // id that matches its new body folds, and the damage shows at entry 3.
    // The process that folded it cannot tell which history is genuine, so
    // it keeps refusing after the store is repaired, also once the
    // workspace has left its cache; a restarted process reads the repaired
    // journal and answers.
    const cold = await reopen({ analyzer, graph: { cachedWorkspaces: 1 } });
    const coldRead = await reader(cold, alice);
    const key = journalKey('acme', 'web', workspace, 2);
    const original = (await s.backend.get(key)) as Uint8Array;
    const { id: _two, ...second } = decodeRecord(original) as JournalEntry;
    const rewritten = { ...second, at: second.at + 1 };
    await s.backend.put(
      key,
      encodeRecord({ ...rewritten, id: entryId(rewritten) })
    );
    await refused(cold.workspaces.graph(coldRead, workspace), 'invalid_record');
    await s.backend.put(key, original);
    await refused(cold.workspaces.graph(coldRead, workspace), 'invalid_record');
    await cold.workspaces.create(
      await authorize(cold, alice.who, 'edit', { token: alice.token }),
      { retry: retry() }
    );
    await refused(cold.workspaces.graph(coldRead, workspace), 'invalid_record');
    const restarted = await reopen({ analyzer });
    const restartedRead = await reader(restarted, alice);
    expect(
      await restarted.workspaces.graph(restartedRead, workspace)
    ).toMatchObject({ state: 'ready', at: { seq: 4 } });
    expect(await ids(restarted, restartedRead, workspace)).toEqual(
      await ids(s, read, workspace)
    );

    // A file a reader may not read, written and deleted again: that reader's
    // graph is never built through it, the refusal names no path, and it
    // holds up nobody, the reader included, once the graph is past it.
    const narrow = await reopen({ analyzer, graph: { graphEntries: 1 } });
    const aliceNarrow = await reader(narrow, alice);
    const catchUp = async (by: Authorization) => {
      for (;;) {
        const g = await narrow.workspaces.graph(by, workspace);
        if (g.state === 'ready') return g;
      }
    };
    await catchUp(aliceNarrow);
    await narrow.workspaces.share(
      await authorize(narrow, alice.who, 'edit', { token: alice.token }),
      workspace,
      {
        expectedVersion: 2,
        members: [
          {
            did: bob.who.did,
            scopes: ['read'],
            paths: ['**'],
            except: ['src/secret.ts'],
          },
        ],
      }
    );
    const aliceEdit = await authorize(narrow, alice.who, 'edit', {
      token: alice.token,
    });
    await narrow.workspaces.write(aliceEdit, workspace, {
      retry: retry(),
      expect: { seq: 4 },
      edits: [put('src/secret.ts', 'export const key = 1;\n')],
    });
    await narrow.workspaces.write(aliceEdit, workspace, {
      retry: retry(),
      expect: { seq: 5 },
      edits: [{ kind: 'delete', path: 'src/secret.ts' }],
    });
    const bobNarrow = await reader(narrow, bob);
    const denied = await refused(
      narrow.workspaces.graph(bobNarrow, workspace),
      'scope_denied'
    );
    expect(denied.message).not.toContain('secret');
    expect(denied.details).toBeUndefined();
    expect((await catchUp(aliceNarrow)).at?.seq).toBe(6);
    expect(await narrow.workspaces.graph(bobNarrow, workspace)).toMatchObject({
      state: 'ready',
      at: { seq: 6 },
    });

    // Past the bounds after the base, saves are applied with nothing
    // analyzed: the graph keeps up with the head, says why it shows no
    // analysis, and holds every id until the workspace is back within them.
    const bounded = await reopen({
      analyzer,
      graph: { graphLimits: { files: 4 } },
    });
    const boundedRead = await reader(bounded, alice);
    const past = await bounded.workspaces.graph(boundedRead, workspace, {
      path: 'src/auth.ts',
    });
    expect(past).toMatchObject({
      state: 'unavailable',
      head: { seq: 6 },
      at: { seq: 6 },
      coverage: { analyzed: 0 },
      file: { status: 'unanalyzed', reason: 'bounds' },
    });
    expect(past.reason).toContain("over the analyzer's bound of 4");
    expect(await ids(bounded, boundedRead, workspace)).toEqual(
      await ids(s, read, workspace)
    );

    // The journal is append-only: when the entry a graph was built to has
    // changed in the store, the graph says the record is damaged instead of
    // building on it, and that process refuses the workspace, writes
    // included, until it restarts; a restarted process reads the repaired
    // store. A record stored under another sequence is a damaged record too,
    // never a read that goes on forever.
    const key1 = journalKey('acme', 'web', workspace, 1);
    const first = (await s.backend.get(key1)) as Uint8Array;
    const fresh = await reopen({ analyzer });
    const freshRead = await reader(fresh, alice);
    await fresh.workspaces.graph(freshRead, workspace);
    const sixth = journalKey('acme', 'web', workspace, 6);
    const six = (await s.backend.get(sixth)) as Uint8Array;
    const moved = decodeRecord(six) as JournalEntry;
    const { id: _id, ...body } = { ...moved, at: moved.at + 1 };
    await s.backend.put(sixth, encodeRecord({ ...body, id: entryId(body) }));
    await refused(
      fresh.workspaces.graph(freshRead, workspace),
      'invalid_record'
    );
    // The same rewrite in a process that folded the journal before it and
    // builds its first graph after it.
    const folded = await reopen({ analyzer });
    const foldedRead = await reader(folded, alice);
    await s.backend.put(sixth, six);
    await folded.workspaces.get(foldedRead, workspace);
    await s.backend.put(sixth, encodeRecord({ ...body, id: entryId(body) }));
    await refused(
      folded.workspaces.graph(foldedRead, workspace),
      'invalid_record'
    );
    await s.backend.put(sixth, six);
    await refused(
      fresh.workspaces.graph(freshRead, workspace),
      'invalid_record'
    );
    await refused(
      fresh.workspaces.write(
        await authorize(fresh, alice.who, 'edit', { token: alice.token }),
        workspace,
        {
          retry: retry(),
          expect: { seq: 6 },
          edits: [put('src/after.ts', 'export const after = 1;\n')],
        }
      ),
      'invalid_record'
    );
    const repaired = await reopen({ analyzer });
    expect(
      await repaired.workspaces.graph(await reader(repaired, alice), workspace)
    ).toMatchObject({ state: 'ready', at: { seq: 6 } });
    await s.backend.put(
      key1,
      encodeRecord({ ...(decodeRecord(first) as JournalEntry), seq: 0 })
    );
    const damaged = await reopen({ analyzer });
    await refused(
      damaged.workspaces.graph(await reader(damaged, alice), workspace),
      'invalid_record'
    );
    // Bytes that hold no record are a damaged record too, never the end of
    // the journal.
    await s.backend.put(key1, new TextEncoder().encode('{"v":"tplv1"}'));
    const empty = await reopen({ analyzer });
    await refused(
      empty.workspaces.graph(await reader(empty, alice), workspace),
      'invalid_record'
    );
    await s.backend.put(key1, first);
    // So is a record whose change names no valid path, even with an id that
    // matches its body; the fold keeps nothing of it, so the same process
    // reads the journal once the original is back.
    const { id: _one, ...one } = decodeRecord(first) as JournalEntry;
    const climbing = {
      ...one,
      changes: one.changes.map((c) => ({ ...c, path: `../${c.path}` })),
    };
    await s.backend.put(
      key1,
      encodeRecord({ ...climbing, id: entryId(climbing) })
    );
    const pathless = await reopen({ analyzer });
    const pathlessRead = await reader(pathless, alice);
    await refused(
      pathless.workspaces.graph(pathlessRead, workspace),
      'invalid_record'
    );
    await s.backend.put(key1, first);
    expect(
      await pathless.workspaces.graph(pathlessRead, workspace)
    ).toMatchObject({ state: 'ready' });
    // A process that folded the original first has seen the journal change
    // when its graph replays that record: the workspace stays refused.
    const seen = await reopen({ analyzer });
    const seenRead = await reader(seen, alice);
    await seen.workspaces.get(seenRead, workspace);
    await s.backend.put(
      key1,
      encodeRecord({ ...climbing, id: entryId(climbing) })
    );
    await refused(seen.workspaces.graph(seenRead, workspace), 'invalid_record');
    await s.backend.put(key1, first);
    await refused(seen.workspaces.graph(seenRead, workspace), 'invalid_record');
    // A record this process has not read that names no valid change is
    // damaged, whatever entry it links to: the process reads on once the
    // record is gone.
    const unread = await reopen({ analyzer });
    const unreadRead = await reader(unread, alice);
    const top = (await unread.workspaces.get(unreadRead, workspace)).seq;
    const nextKey = journalKey('acme', 'web', workspace, top + 1);
    const stray = { ...climbing, seq: top + 1, previous: 'f'.repeat(64) };
    await s.backend.put(
      nextKey,
      encodeRecord({ ...stray, id: entryId(stray) })
    );
    await refused(
      unread.workspaces.get(unreadRead, workspace),
      'invalid_record'
    );
    await s.backend.delete(nextKey);
    expect(await unread.workspaces.get(unreadRead, workspace)).toMatchObject({
      seq: top,
    });

    // Content the store cannot give is a damaged record, not a changed
    // journal: the same process answers once the content is back.
    let hidden = true;
    const contentless = await reopen({
      analyzer,
      backend: interceptBackend(s.backend, {
        get: async (k, next) =>
          hidden && k.includes('/content/') ? undefined : next(),
      }),
    });
    const contentlessRead = await reader(contentless, alice);
    await refused(
      contentless.workspaces.graph(contentlessRead, workspace),
      'invalid_record'
    );
    hidden = false;
    expect(
      await contentless.workspaces.graph(contentlessRead, workspace)
    ).toMatchObject({ state: 'ready' });

    // A journal entry this process read that the store no longer holds is a
    // changed journal: the workspace is refused, a write included, also once
    // the store holds it again.
    let gone = '';
    const shrunk = await reopen({
      analyzer,
      backend: interceptBackend(s.backend, {
        get: async (k, next) => (k === gone ? undefined : next()),
      }),
    });
    const shrunkRead = await reader(shrunk, alice);
    const built = await shrunk.workspaces.graph(shrunkRead, workspace);
    expect(built).toMatchObject({ state: 'ready' });
    gone = journalKey('acme', 'web', workspace, built.head.seq);
    await refused(
      shrunk.workspaces.graph(shrunkRead, workspace, { path: 'src/auth.ts' }),
      'invalid_record'
    );
    gone = '';
    await refused(
      shrunk.workspaces.graph(shrunkRead, workspace),
      'invalid_record'
    );
    await refused(
      shrunk.workspaces.write(
        await authorize(shrunk, alice.who, 'edit', { token: alice.token }),
        workspace,
        {
          retry: retry(),
          expect: { seq: built.head.seq },
          edits: [put('src/after.ts', 'export const after = 1;\n')],
        }
      ),
      'invalid_record'
    );
    // It is refused only to its owner and members; anyone else is told it
    // does not exist. A list leaves it out and keeps every other row.
    await s.workspaces.share(await alice.can('edit'), workspace, {
      expectedVersion: (await s.workspaces.get(read, workspace)).membersVersion,
      members: [],
    });
    await refused(
      shrunk.workspaces.members(await reader(shrunk, bob), workspace),
      'not_found'
    );
    await refused(
      shrunk.workspaces.members(shrunkRead, workspace),
      'invalid_record'
    );
    expect(
      (await shrunk.workspaces.list(shrunkRead)).workspaces.map((w) => w.id)
    ).toEqual(
      (await s.workspaces.list(read)).workspaces
        .map((w) => w.id)
        .filter((id) => id !== workspace)
    );

    // A call that folded the journal, then waited while its state was
    // evicted and another state advanced the graph, folds again before it
    // compares: no damage is reported and the graph is kept.
    const hold = { key: '', release: () => {}, held: () => {} };
    const queued = await reopen({
      analyzer,
      backend: interceptBackend(s.backend, {
        get: async (key, next) => {
          if (key !== hold.key) return next();
          hold.key = '';
          // What the store held when the call read it, returned later.
          const value = await next();
          await new Promise<void>((resolve) => {
            hold.release = resolve;
            hold.held();
          });
          return value;
        },
      }),
      graph: { cachedWorkspaces: 1 },
    });
    const queuedRead = await reader(queued, alice);
    const queuedEdit = await authorize(queued, alice.who, 'edit', {
      token: alice.token,
    });
    const other = await queued.workspaces.create(queuedEdit, {
      retry: retry(),
    });
    const head = (await queued.workspaces.graph(queuedRead, workspace)).head
      .seq;
    hold.key = journalKey('acme', 'web', workspace, head + 1);
    const paused = new Promise<void>((resolve) => {
      hold.held = resolve;
    });
    const late = queued.workspaces.graph(queuedRead, workspace);
    await paused;
    await queued.workspaces.get(queuedRead, other.id);
    await queued.workspaces.write(queuedEdit, workspace, {
      retry: retry(),
      expect: { seq: head },
      edits: [put('src/late.ts', 'export const late = 1;\n')],
    });
    expect(await queued.workspaces.graph(queuedRead, workspace)).toMatchObject({
      state: 'ready',
      at: { seq: head + 1 },
    });
    hold.release();
    expect(await late).toMatchObject({
      state: 'ready',
      at: { seq: head + 1 },
      update: { rebuilt: false },
    });
  }, 30_000);
});
