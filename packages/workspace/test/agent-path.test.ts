import { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import {
  BODY_LIMIT,
  CALL_FILES,
  createWorkspaceHandler,
  type FetchLike,
  journalKey,
  openSession,
  WorkspaceClient,
} from '../src';
import {
  bytes,
  everything,
  HEAD_FILES,
  id,
  migrated,
  put,
  refused,
  type Service,
  service,
  text,
} from './helpers';

// The whole change an external agent makes, over HTTP and through the SDK
// only: open a workspace, read, edit, checkpoint, propose and land. Then
// the ways a change goes wrong in the middle: the credential expires, the
// answer to a request is lost, and another agent lands first.

// Asserts that `run` fails with an error whose message holds `text`.
async function fails(run: Promise<unknown>, text: string): Promise<void> {
  let caught: unknown;
  try {
    await run;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain(text);
}

let s: Service;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let member: Identity;
// Another member of the tenant, who runs none of the agents here.
let colleague: Identity;
// Bytes of every request and answer body, by call, newest last.
const wire: { call: string; sent: number; received: number }[] = [];

beforeAll(async () => {
  s = await service();
  member = Identity.create();
  colleague = Identity.create();
  await migrated(s, [
    { who: member, kind: 'human', grants: everything() },
    { who: colleague, kind: 'human', grants: everything() },
  ]);
  const handler = createWorkspaceHandler({
    authority: s.authority,
    workspaces: s.workspaces,
    prefix: '/api/trusted',
    now: s.clock.now,
  });
  server = Bun.serve({
    port: 0,
    maxRequestBodySize: BODY_LIMIT * 2,
    fetch: async (request) => {
      const sent = (await request.clone().arrayBuffer()).byteLength;
      const response = await handler(request);
      const received = (await response.clone().arrayBuffer()).byteLength;
      wire.push({
        call: new URL(request.url).pathname.split('/').at(-1) ?? '',
        sent,
        received,
      });
      return response;
    },
  });
  url = `http://localhost:${server.port}/api/trusted/acme`;
});

afterAll(async () => {
  await server.stop(true);
});

// An agent key and a session the member opens for it: read, edit and
// integrate over the whole repository unless `scopes` says less.
async function agent(
  options: {
    ttlMs?: number;
    fetch?: FetchLike;
    scopes?: ('read' | 'edit' | 'integrate')[];
  } = {}
) {
  const key = Identity.create();
  const open = () =>
    openSession({
      url,
      tenant: 'acme',
      service: s.authority.did,
      principal: member,
      subject: key.did,
      grants: [
        {
          repo: 'web',
          scopes: options.scopes ?? ['read', 'edit', 'integrate'],
          paths: ['**'],
        },
      ],
      ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    });
  const session = await open();
  const client = new WorkspaceClient({
    url,
    tenant: 'acme',
    repo: 'web',
    key,
    token: session.token,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  return { key, client, renew: async () => (await open()).token };
}

describe('one agent, one change, no checkout', () => {
  test('open, read, edit, checkpoint, propose and land, each one signed call', async () => {
    const { client } = await agent();
    const ws = await client.create({ name: 'rename run', retry: 'ws-1' });
    const read = await client.read(ws.id, ['src/lib.rs', 'src/main.rs']);
    expect(read.files.map((f) => text(f.bytes))).toEqual([
      HEAD_FILES['src/lib.rs'],
      HEAD_FILES['src/main.rs'],
    ]);
    const found = await client.query(ws.id, { text: 'run' });
    expect(found.matches.map((m) => m.path)).toEqual([
      'src/lib.rs',
      'src/main.rs',
    ]);
    const patched = await client.patch(ws.id, [
      { path: 'src/lib.rs', edits: [{ find: 'run', replace: 'start' }] },
      { path: 'src/main.rs', edits: [{ find: 'run', replace: 'start' }] },
    ]);
    expect(patched.changed).toHaveLength(2);
    const checkpoint = await client.checkpoint(ws.id, 'renamed', {
      expect: { seq: patched.seq },
    });
    expect(checkpoint).toMatchObject({ seq: 1, changed: 2, retried: false });
    const proposed = await client.propose(ws.id, 'renamed');
    expect(proposed.proposal.base.version).toBe(ws.base.version);
    const landed = await client.land(ws.id, 'renamed');
    expect(landed).toMatchObject({
      version: ws.base.version + 1,
      revision: checkpoint.revision,
      attempt: proposed.proposal.id,
    });
    // The change is on main: a workspace opened now reads it.
    const next = await client.create({ retry: 'ws-2' });
    expect(next.base.version).toBe(landed.version);
    const after = await client.read(next.id, ['src/lib.rs']);
    expect(text(after.files[0]?.bytes)).toBe('pub fn start() {}\n');
    const listed = await client.checkpoints(ws.id);
    expect(listed.checkpoints[0]?.proposal?.id).toBe(proposed.proposal.id);
  });

  test('an agent without integrate proposes, and its member lands it', async () => {
    const { client, key } = await agent({ scopes: ['read', 'edit'] });
    const ws = await client.create({ retry: 'proposer' });
    await client.write(ws.id, [
      { kind: 'write', path: 'docs/proposed.md', bytes: bytes('hi\n') },
    ]);
    await client.checkpoint(ws.id, 'ready');
    await client.propose(ws.id, 'ready');
    const refusal = await refused(client.land(ws.id, 'ready'), 'scope_denied');
    expect(refusal.message).toContain('integrate');
    // The member that runs the agent lands it with no share: the agent's
    // session was cut from its grants.
    const integrator = async (key: Identity) =>
      new WorkspaceClient({
        url,
        tenant: 'acme',
        repo: 'web',
        key,
        token: (
          await openSession({
            url,
            tenant: 'acme',
            service: s.authority.did,
            principal: key,
            kind: 'human',
            grants: everything(),
          })
        ).token,
      });
    // A member with integrate everywhere whose grants the agent's session
    // was not cut from, and that the workspace is not shared with, does not
    // reach it.
    await refused(
      (await integrator(colleague)).land(ws.id, 'ready'),
      'not_found'
    );
    const landed = await (await integrator(member)).land(ws.id, 'ready');
    expect(landed.checkpoint.name).toBe('ready');
    const head = await s.authority.head('acme', 'web', 'main');
    expect(head?.requestedBy.subject).toBe(member.did);
    expect(key.did).not.toBe(member.did);
  });
});

describe('what goes wrong in the middle of a change', () => {
  test('a credential that expires mid-change: the member opens a new session for the same key, and the work goes on', async () => {
    const { client, renew } = await agent({ ttlMs: 60_000 });
    const ws = await client.create({ retry: 'expiring' });
    const first = await client.write(ws.id, [
      { kind: 'write', path: 'src/half.rs', bytes: bytes('half\n') },
    ]);
    s.clock.advance(61_000);
    await refused(
      client.write(ws.id, [
        { kind: 'write', path: 'src/half.rs', bytes: bytes('done\n') },
      ]),
      'expired'
    );
    client.renew(await renew());
    // Same key, same workspace, nothing lost.
    const status = await client.get(ws.id);
    expect(status.seq).toBe(first.seq);
    await client.write(ws.id, [
      { kind: 'write', path: 'src/half.rs', bytes: bytes('done\n') },
    ]);
    const checkpoint = await client.checkpoint(ws.id, 'after renewal');
    expect(checkpoint.journal.seq).toBe(2);
  });

  test('a lost answer: the same write, checkpoint and landing sent again commit once', async () => {
    // A transport that delivers each request and drops the answer of the
    // first try of every call named in `lose`.
    const lose = new Set(['write', 'checkpoint', 'propose', 'land']);
    const lost: string[] = [];
    const dropping: FetchLike = async (request) => {
      const call = new URL(request.url).pathname.split('/').at(-1) ?? '';
      const response = await fetch(request);
      if (lose.delete(call)) {
        lost.push(call);
        throw new TypeError('the connection closed before the answer came');
      }
      return response;
    };
    const { client } = await agent({ fetch: dropping });
    const ws = await client.create({ retry: 'lossy' });
    const edit = {
      kind: 'write' as const,
      path: 'src/lossy.rs',
      bytes: bytes('x\n'),
    };
    await fails(client.write(ws.id, [edit], { retry: 'w-1' }), 'closed');
    const written = await client.write(ws.id, [edit], { retry: 'w-1' });
    expect(written).toMatchObject({ seq: 1, retried: true });

    await fails(client.checkpoint(ws.id, 'cp', { retry: 'c-1' }), 'closed');
    const checkpoint = await client.checkpoint(ws.id, 'cp', { retry: 'c-1' });
    expect(checkpoint).toMatchObject({ seq: 1, retried: true });

    await fails(client.propose(ws.id, 'cp'), 'closed');
    const proposed = await client.propose(ws.id, 'cp');

    const before = (await s.authority.head('acme', 'web', 'main'))?.version;
    await fails(client.land(ws.id, 'cp'), 'closed');
    const landed = await client.land(ws.id, 'cp');
    expect(landed.attempt).toBe(proposed.proposal.id);
    expect(landed.version).toBe((before ?? 0) + 1);
    // One version, not two.
    expect((await s.authority.head('acme', 'web', 'main'))?.version).toBe(
      landed.version
    );
    expect(lost).toEqual(['write', 'checkpoint', 'propose', 'land']);
    expect((await client.get(ws.id)).seq).toBe(1);
  });

  test('a stale base: the second agent is told where the view is, and lands from a new workspace', async () => {
    const one = await agent();
    const two = await agent();
    const a = await one.client.create({ retry: 'stale-a' });
    const b = await two.client.create({ retry: 'stale-b' });
    expect(a.base).toEqual(b.base);
    await one.client.write(a.id, [
      { kind: 'write', path: 'src/a.rs', bytes: bytes('a\n') },
    ]);
    await two.client.write(b.id, [
      { kind: 'write', path: 'src/b.rs', bytes: bytes('b\n') },
    ]);
    await one.client.checkpoint(a.id, 'a');
    await two.client.checkpoint(b.id, 'b');
    await one.client.propose(a.id, 'a');
    const won = await one.client.land(a.id, 'a');
    const stale = await refused(two.client.propose(b.id, 'b'), 'stale_base');
    expect(stale.details).toEqual({
      view: 'main',
      base: { version: b.base.version, head: b.base.head },
      head: { version: won.version, id: won.head },
    });
    // What the refusal says is enough to go on: a workspace on the new
    // head, the same edit, and a landing after the first one's.
    const again = await two.client.create({ retry: 'stale-b-2' });
    expect(again.base.version).toBe(won.version);
    await two.client.write(again.id, [
      { kind: 'write', path: 'src/b.rs', bytes: bytes('b\n') },
    ]);
    await two.client.checkpoint(again.id, 'b');
    await two.client.propose(again.id, 'b');
    const landed = await two.client.land(again.id, 'b');
    expect(landed.version).toBe(won.version + 1);
    const read = await two.client.read(
      (await two.client.create({ retry: 'stale-check' })).id,
      ['src/a.rs', 'src/b.rs']
    );
    expect(read.files.map((f) => text(f.bytes))).toEqual(['a\n', 'b\n']);
  });
});

describe('what a change costs on the wire', () => {
  test('three edited files send and receive about what three files and the calls weigh', async () => {
    const { client } = await agent();
    const ws = await client.create({ retry: 'cost' });
    const start = wire.length;
    // Earlier tests landed on main, so each edit appends to the one line
    // these files hold, whatever it says now.
    const append = { find: '\n', replace: ' // cost\n' };
    await client.patch(ws.id, [
      { path: 'src/lib.rs', edits: [append] },
      { path: 'src/main.rs', edits: [append] },
      { path: 'docs/guide.md', edits: [append] },
    ]);
    await client.checkpoint(ws.id, 'cost');
    await client.propose(ws.id, 'cost');
    await client.land(ws.id, 'cost');
    const calls = wire.slice(start);
    expect(calls.map((c) => c.call)).toEqual([
      'patch',
      'checkpoint',
      'propose',
      'land',
    ]);
    // Each body carries the change and the call's own fields, never the
    // repository: a few kilobytes at most for a few short files.
    for (const call of calls) {
      expect(call.sent).toBeLessThan(4096);
      expect(call.received).toBeLessThan(4096);
    }
  });
});

test('THA-85: resume from a shared acknowledgment without skipping hidden edits or repeating a write', async () => {
  const { client } = await agent();
  const peer = await agent();
  const { id: ws } = await client.create();
  const first = await client.write(ws, [put('a', 'one')]);
  const after = { seq: first.seq, entry: first.entry };
  await refused(peer.client.sync(ws, { after }), 'not_found');
  await client.share(
    ws,
    [{ did: peer.key.did, paths: ['src/**'], scopes: ['read', 'edit'] }],
    0
  );
  const edits = [put('src/a', 'two')];
  const attempt = { expect: after, retry: 'second' };
  const second = await peer.client.write(ws, edits, attempt);
  const third = await client.write(ws, [put('private', 'secret')], {
    expect: second,
  });
  const page = await peer.client.sync(ws, { after, limit: 1 });
  expect(page).toEqual({
    entries: [
      {
        seq: 2,
        entry: second.entry,
        changes: [{ path: 'src/a', before: null, after: id('two') }],
      },
    ],
    through: { seq: 2, entry: second.entry },
    more: true,
  });
  expect(await peer.client.sync(ws, { after, limit: 1 })).toEqual(page);
  expect(await peer.client.write(ws, edits, attempt)).toMatchObject({
    seq: 2,
    retried: true,
  });
  await refused(
    peer.client.write(ws, edits, { expect: page.through }),
    'stale_write'
  );
  const last = await peer.client.sync(ws, { after: page.through });
  expect(last).toEqual({
    entries: [{ seq: 3, entry: third.entry, changes: [] }],
    through: { seq: 3, entry: third.entry },
    more: false,
  });
  expect((await peer.client.sync(ws, { after: last.through })).entries).toEqual(
    []
  );
  await refused(
    client.sync(ws, { after: { seq: 3, entry: first.entry } }),
    'missing_state'
  );
  await refused(
    client.write(ws, edits, { expect: { seq: 3, entry: first.entry } }),
    'stale_write'
  );
  await client.share(ws, [], 1);
  await refused(peer.client.sync(ws, { after }), 'not_found');
});

test.each(['write', 'reopen', 'sync'])(
  'THA-85: %s refuses a missing cached head on first access',
  async (first) => {
    const { client } = await agent();
    const { id: ws } = await client.create();
    const options = { store: new MemoryBackend() };
    const saves = await client.autosave(ws, options);
    await saves.edit('a', bytes('saved'));
    await saves.flush();
    const next = await client.write(ws, [put('a', 'newer')]);
    await s.backend.delete(journalKey('acme', 'web', ws, next.seq));
    const write = () =>
      client.write(ws, [put('a', 'lost')], { expect: { seq: next.seq } });
    const calls = {
      write,
      reopen: () => client.autosave(ws, options),
      sync: () => client.sync(ws, { after: saves.saved }),
    };
    await refused(calls[first](), 'invalid_record');
    await refused(write(), 'invalid_record');
  }
);

describe('durable autosave (THA-153)', () => {
  test('the timer coalesces edits and a checkpoint excludes later edits, even during a save', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { client } = await agent({
      fetch: async (request) => {
        // Hosts route autosave calls by exactly the workspace ID and operation.
        if (/\/(get|write|checkpoint)$/.test(request.url))
          expect(new URL(request.url).pathname).toMatch(
            /\/workspaces\/[^/]+\/(get|write|checkpoint)$/
          );
        if (request.url.endsWith('/write')) {
          started.resolve();
          await release.promise;
        }
        return fetch(request);
      },
    });
    const ws = await client.create();
    const store = new MemoryBackend();
    const autosave = await client.autosave(ws.id, { store, delayMs: 40 });
    expect(autosave.state).toBe('saved');
    const data = bytes('two');
    await autosave.edit('notes', bytes('one'));
    const edit = autosave.edit('notes', data);
    data.fill(0);
    await edit;
    expect(autosave.state).toBe('unsaved');
    await started.promise;
    expect(autosave.state).toBe('saving');
    expect((await client.get(ws.id)).seq).toBe(0);
    const checkpoint = autosave.checkpoint('keep two');
    // Editing stays local while the first request awaits the service.
    await autosave.edit('notes', bytes('three'));
    release.resolve();
    const cut = await checkpoint;
    expect(cut.base).toEqual(ws.base);
    expect(cut.journal).toMatchObject({ seq: 1 });
    expect(cut.changes).toEqual([
      { path: 'notes', before: null, after: id('two') },
    ]);
    await autosave.flush();
    const now = await client.get(ws.id);
    expect(autosave.saved).toMatchObject({
      seq: 2,
      clientSeq: 2,
      entry: now.head,
    });
    expect(autosave.state).toBe('saved');
    expect(text((await client.readFile(ws.id, 'notes'))?.bytes)).toBe('three');

    await autosave.edit('notes', null);
    await autosave.edit('other', bytes('four'));
    const last = await autosave.checkpoint('final');
    expect(last.journal).toEqual({ seq: 3, entry: autosave.saved.entry });
    expect(last.changes).toEqual([
      { path: 'other', before: null, after: id('four') },
    ]);
    expect(autosave.state).toBe('checkpointed');
    const reopened = await client.autosave(ws.id, { store });
    expect(reopened.state).toBe('checkpointed');
    expect(reopened.saved).toEqual(autosave.saved);
  });

  test('lost answers leave both the frozen batch and the checkpoint retryable after restart', async () => {
    const lose = new Set(['write', 'checkpoint']);
    const { client, renew } = await agent({
      fetch: async (request) => {
        const response = await fetch(request);
        if (
          lose.delete(new URL(request.url).pathname.split('/').at(-1) ?? '')
        ) {
          throw new TypeError('lost answer');
        }
        return response;
      },
    });
    const ws = await client.create();
    const options = { store: new MemoryBackend(), delayMs: 60_000 };
    const first = await client.autosave(ws.id, options);
    await first.edit('a', bytes('before'));
    await fails(first.checkpoint('point'), 'lost answer');
    expect(first.state).toBe('unsaved');
    expect(first.saved.seq).toBe(0);
    client.renew(await renew());
    const second = await client.autosave(ws.id, options);
    await second.edit('a', bytes('after'));
    await fails(second.flush(), 'lost answer');
    expect(second.saved.seq).toBe(1);
    expect(second.state).toBe('unsaved');
    const recovered = await client.autosave(ws.id, options);
    await recovered.flush();
    expect(recovered.saved).toMatchObject({ seq: 2, clientSeq: 2 });
    expect(
      (await client.checkpoints(ws.id)).checkpoints.map((c) => [
        c.name,
        c.journal.seq,
      ])
    ).toEqual([['point', 1]]);
    expect(text((await client.readFile(ws.id, 'a'))?.bytes)).toBe('after');
  });

  test('a name collision leaves the saved batch available for a different name, and a stale writer keeps its edits', async () => {
    const { client } = await agent();
    const peer = await agent();
    const ws = await client.create();
    await client.share(
      ws.id,
      [{ did: peer.key.did, paths: ['**'], scopes: ['read', 'edit'] }],
      0
    );
    const store = new MemoryBackend();
    const options = { store, delayMs: 60_000 };
    const first = await client.autosave(ws.id, options);
    const second = await peer.client.autosave(ws.id, options);
    await first.edit('file', bytes('a'));
    await second.edit('file', bytes('b'));
    const [cut, same] = await Promise.all([
      first.checkpoint('a'),
      first.checkpoint('a'),
    ]);
    expect(cut.id).toBe(same.id);
    await first.edit('file', bytes('c'));
    await refused(first.checkpoint('a'), 'name_taken');
    expect(first.state).toBe('saved');
    const next = await first.checkpoint('c');
    expect(next.journal.seq).toBe(2);

    await refused(second.checkpoint('b'), 'stale_write');
    const reopened = await peer.client.autosave(ws.id, options);
    await refused(reopened.flush(), 'stale_write');
    expect(reopened.state).toBe('unsaved');
    expect(reopened.pending).toEqual([
      { kind: 'write', path: 'file', bytes: bytes('b') },
    ]);
    expect(
      (await client.checkpoints(ws.id)).checkpoints.map((c) => c.name)
    ).toEqual(['a', 'c']);
    expect(text((await client.readFile(ws.id, 'file'))?.bytes)).toBe('c');

    // With no pending work the first key can start again at the newer
    // position, without losing its own batch count.
    await peer.client.write(
      ws.id,
      [{ kind: 'write', path: 'file', bytes: bytes('peer') }],
      { expect: { seq: 2 } }
    );
    const clean = await client.autosave(ws.id, options);
    expect(clean.saved).toMatchObject({
      seq: 3,
      clientSeq: 2,
      checkpoint: null,
    });
    await clean.edit('file', bytes('peer plus me'));
    await clean.flush();
    expect(clean.saved).toMatchObject({ seq: 4, clientSeq: 3 });
  });

  test('a recovered checkpoint refusal stays visible and the timer still saves later edits', async () => {
    let drop = false;
    const { client } = await agent({
      fetch: async (request) => {
        const response = await fetch(request);
        if (drop && request.url.endsWith('/checkpoint'))
          throw new Error('answer lost');
        return response;
      },
    });
    const ws = await client.create();
    await client.checkpoint(ws.id, 'taken');
    const store = new MemoryBackend();
    const first = await client.autosave(ws.id, { store, delayMs: 60_000 });
    drop = true;
    await fails(first.checkpoint('taken'), 'answer lost');
    await first.edit('later', bytes('still here'));
    await fails(first.flush(), 'answer lost');
    drop = false;

    const reopened = await client.autosave(ws.id, { store, delayMs: 0 });
    for (let i = 0; i < 100 && reopened.state !== 'saved'; i++)
      await Bun.sleep(10);
    expect(reopened.state).toBe('saved');
    expect(reopened.error).toMatchObject({ code: 'name_taken' });
    expect(text((await client.readFile(ws.id, 'later'))?.bytes)).toBe(
      'still here'
    );

    // An explicit checkpoint can also reach the old refusal before the
    // recovery timer runs. Its caller needs the result for the new name.
    drop = true;
    await fails(reopened.checkpoint('taken'), 'answer lost');
    drop = false;
    const again = await client.autosave(ws.id, { store, delayMs: 60_000 });
    const point = await again.checkpoint('after reopen');
    expect(point.name).toBe('after reopen');
    expect(point.journal.seq).toBe(1);
    expect(again.state).toBe('checkpointed');
  });

  test('a second local handle cannot overwrite a draft, a damaged draft cannot be sent, and a checkpoint drains more than one batch', async () => {
    const { client } = await agent();
    const ws = await client.create();
    const store = new MemoryBackend();
    const options = { store, delayMs: 60_000 };
    const first = await client.autosave(ws.id, options);
    const stale = await client.autosave(ws.id, options);
    await first.edit('a', bytes('mine'));
    await refused(stale.edit('a', bytes('other')), 'conflict');
    await refused(stale.flush(), 'conflict');
    expect(stale.state).toBe('unsaved');

    const [key] = await store.list('autosave/');
    const original = (await store.get(key))!;
    const corrupt = original.slice();
    // Change a byte inside the base64 data while leaving the JSON intact.
    const offset = Buffer.from(corrupt).indexOf(
      Buffer.from('mine').toString('base64')
    );
    expect(offset).toBeGreaterThan(0);
    corrupt[offset] ^= 1;
    const damaged = new MemoryBackend();
    await damaged.put(key, corrupt);
    await refused(client.autosave(ws.id, { store: damaged }), 'invalid_record');
    for (let i = 0; i < CALL_FILES; i++) await first.edit('gone-' + i, null);
    const result = await first.checkpoint('many');
    expect(result.journal.seq).toBe(2);
    expect(result.changes).toEqual([
      { path: 'a', before: null, after: id('mine') },
    ]);
  });
});

test('THA-13: signed reads pin the visible revision, journal and membership', async () => {
  const { client } = await agent();
  const peer = await agent();
  const { id: ws } = await client.create();
  const { seq, entry } = await client.write(ws, [put('src/a', 'first')]);
  const { revision } = await client.checkpoint(ws, 'first');
  const at = { seq, entry, revision, membersVersion: 0 };
  const page = await client.files(ws, { at, prefix: 'src/a' });
  expect(page.at).toEqual(at);
  expect(page.entries[0]?.contentId).toBe(id('first'));
  const read = await client.read(ws, [{ path: 'src/a', offset: 2 }], at);
  expect(text(read.files[0]?.bytes)).toBe('rst');
  await refused(peer.client.read(ws, ['src/a'], at), 'not_found');
  for (const wrong of [{ revision: id('other') }, { entry: id('fork') }]) {
    await refused(
      client.read(ws, ['src/a'], { ...at, ...wrong }),
      'stale_result'
    );
  }
  await client.share(
    ws,
    [{ did: peer.key.did, paths: ['src/**'], scopes: ['read'] }],
    0
  );
  await refused(client.files(ws, { at }), 'stale_result');
  const scoped = await peer.client.files(ws, {
    at: { seq, entry, membersVersion: 1 },
  });
  expect(scoped.at?.revision).not.toBe(revision);
  await refused(
    peer.client.read(ws, ['docs/guide.md'], scoped.at),
    'scope_denied'
  );
  await client.write(ws, [put('src/a', 'second')], { expect: at });
  await refused(peer.client.read(ws, ['src/a'], scoped.at), 'stale_result');
});
