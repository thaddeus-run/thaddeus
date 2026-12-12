import type { Scope } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import {
  revisionId,
  revisionKey,
  type StoredRevision,
  trustedPrefix,
} from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { address, decodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import { checkpointKey, proposalKey } from '../src';
import {
  authorize,
  bytes,
  editor,
  everything,
  HEAD_FILES,
  type Holder,
  holder,
  type Migrated,
  migrated,
  refused,
  type Service,
  service,
  stored,
  text,
} from './helpers';

// Checkpoints, proposals and landings: an agent names what its workspace
// holds, offers it for landing on the view its base came from, and lands
// it, all on the service. Every test that lands gets its own repository,
// since a landing moves `main` for everyone after it.

const id = (content: string): string => address(bytes(content));
const prefix = trustedPrefix('acme', 'web');

interface Setup {
  s: Service;
  repo: Migrated;
  agent: Holder;
  other: Holder;
}

// A migrated repository with two agents. `agent` may read, edit and
// integrate everywhere; `other` reads and edits only.
async function setup(s?: Service): Promise<Setup> {
  const on = s ?? (await service());
  const one = Identity.create();
  const two = Identity.create();
  const repo = await migrated(on, [
    { who: one, grants: everything() },
    { who: two, grants: editor() },
  ]);
  return {
    s: on,
    repo,
    agent: await holder(on, one, everything()),
    other: await holder(on, two),
  };
}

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

let retries = 0;
const retry = (): string => `retry-${retries++}`;

// Opens a workspace for `who` and writes `files` into it as one write.
async function edited(
  s: Service,
  who: Holder,
  files: Record<string, string | null>
): Promise<string> {
  const edit = await who.can('edit');
  const ws = await s.workspaces.create(edit, { retry: retry() });
  await s.workspaces.write(await who.can('edit'), ws.id, {
    retry: retry(),
    edits: Object.entries(files).map(([path, body]) =>
      body === null
        ? { kind: 'delete' as const, path }
        : { kind: 'write' as const, path, bytes: bytes(body) }
    ),
  });
  return ws.id;
}

// The revision id of `files`, as a revision record names it.
const revisionOf = (files: Record<string, string>): string =>
  revisionId(
    Object.entries(files).map(([path, body]) => ({ path, contentId: id(body) }))
  );

describe('a checkpoint', () => {
  test('binds the exact content to the journal entry, and stores one record of the change', async () => {
    const { s, agent } = await setup();
    const ws = await edited(s, agent, {
      'src/main.rs': 'fn main() { fixed(); }\n',
      'src/new.rs': 'pub fn fixed() {}\n',
      'docs/guide.md': null,
    });
    const before = await stored(s.backend, prefix);
    const checkpoint = await s.workspaces.checkpoint(
      await agent.can('edit'),
      ws,
      { name: 'fix main', retry: 'cp-1' }
    );
    const status = await s.workspaces.get(await agent.can('read'), ws);
    expect(checkpoint).toMatchObject({
      seq: 1,
      name: 'fix main',
      journal: { seq: 1, entry: status.head },
      changed: 3,
      hidden: 0,
      more: false,
      retried: false,
      proposal: null,
    });
    expect(checkpoint.base).toEqual(status.base);
    // The revision is the content as a whole: what a revision record of
    // exactly these files would be named.
    const { 'docs/guide.md': _gone, ...kept } = HEAD_FILES;
    expect(checkpoint.revision).toBe(
      revisionOf({
        ...kept,
        'src/main.rs': 'fn main() { fixed(); }\n',
        'src/new.rs': 'pub fn fixed() {}\n',
      })
    );
    expect(checkpoint.changes.map((c) => c.path)).toEqual([
      'docs/guide.md',
      'src/main.rs',
      'src/new.rs',
    ]);
    expect(checkpoint.changes[0]).toEqual({
      path: 'docs/guide.md',
      before: id(HEAD_FILES['docs/guide.md']),
      after: null,
    });
    // One record, under the workspace, and no revision record: the full
    // listing is written only when something lands.
    expect(await stored(s.backend, prefix)).toBe(before + 1);
    expect(
      await s.backend.get(checkpointKey('acme', 'web', ws, 1))
    ).toBeDefined();
    expect(
      await s.backend.get(revisionKey('acme', 'web', checkpoint.revision))
    ).toBeUndefined();
  });

  test('sent again with its retry id answers the checkpoint it made; another request with that id is refused', async () => {
    const { s, agent } = await setup();
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    const first = await s.workspaces.checkpoint(await edit(), ws, {
      name: 'one',
      retry: 'same',
    });
    // Another write after it: the retry still answers what was named then.
    await s.workspaces.write(await edit(), ws, {
      retry: retry(),
      edits: [{ kind: 'write', path: 'src/a.rs', bytes: bytes('b\n') }],
    });
    const again = await s.workspaces.checkpoint(await edit(), ws, {
      name: 'one',
      retry: 'same',
    });
    expect(again).toEqual({ ...first, retried: true });
    const reused = await refused(
      s.workspaces.checkpoint(await edit(), ws, { name: 'two', retry: 'same' }),
      'retry_reused'
    );
    expect(reused.details).toEqual({ checkpoint: 1 });
    expect(
      (await s.workspaces.checkpoints(await agent.can('read'), ws)).checkpoints
    ).toHaveLength(1);
  });

  test('a name is used once, and an expected sequence must still hold', async () => {
    const { s, agent } = await setup();
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    await s.workspaces.checkpoint(await edit(), ws, {
      name: 'one',
      retry: retry(),
    });
    const taken = await refused(
      s.workspaces.checkpoint(await edit(), ws, {
        name: 'one',
        retry: retry(),
      }),
      'name_taken'
    );
    expect(taken.details).toEqual({ checkpoint: 1 });
    const stale = await refused(
      s.workspaces.checkpoint(await edit(), ws, {
        name: 'two',
        retry: retry(),
        expect: { seq: 0 },
      }),
      'stale_write'
    );
    expect(stale.details).toEqual({ seq: 1, expected: 0 });
    const named = await s.workspaces.checkpoint(await edit(), ws, {
      name: 'two',
      retry: retry(),
      expect: { seq: 1 },
    });
    expect(named.seq).toBe(2);
  });

  test('a workspace that changed nothing checkpoints its base, which cannot be proposed', async () => {
    const { s, agent } = await setup();
    const ws = await s.workspaces.create(await agent.can('edit'), {
      retry: retry(),
    });
    const checkpoint = await s.workspaces.checkpoint(
      await agent.can('edit'),
      ws.id,
      { name: 'nothing', retry: retry() }
    );
    expect(checkpoint).toMatchObject({
      changed: 0,
      journal: { seq: 0, entry: null },
      revision: ws.base.revision,
    });
    await refused(
      s.workspaces.propose(await agent.can('edit'), ws.id, {
        checkpoint: 'nothing',
      }),
      'no_changes'
    );
  });

  test('a member sees only the changed paths it reaches, and needs edit to checkpoint', async () => {
    const { s, agent, other } = await setup();
    const ws = await edited(s, agent, {
      'src/a.rs': 'a\n',
      'docs/guide.md': 'secret\n',
    });
    await s.workspaces.share(await agent.can('edit'), ws, {
      expectedVersion: 0,
      members: [
        { did: other.who.did, scopes: ['read', 'edit'], paths: ['src/**'] },
      ],
    });
    const checkpoint = await s.workspaces.checkpoint(
      await other.can('edit'),
      ws,
      { name: 'by member', retry: retry() }
    );
    expect(checkpoint.changed).toBe(2);
    expect(checkpoint.hidden).toBe(1);
    expect(checkpoint.changes.map((c) => c.path)).toEqual(['src/a.rs']);
    expect(checkpoint.createdBy.subject).toBe(other.who.did);
    await s.workspaces.share(await agent.can('edit'), ws, {
      expectedVersion: 1,
      members: [{ did: other.who.did, scopes: ['read'], paths: ['**'] }],
    });
    await refused(
      s.workspaces.checkpoint(await other.can('edit'), ws, {
        name: 'read only',
        retry: retry(),
      }),
      'scope_denied'
    );
    // A key the workspace is not shared with learns nothing of it.
    const stranger = await holder(s, Identity.create(), editor(), {
      via: agent.who,
    });
    await refused(
      s.workspaces.checkpoints(await stranger.can('read'), ws),
      'not_found'
    );
  });

  test('checkpoints list in order with their proposals, a page at a time', async () => {
    const { s, agent } = await setup();
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    for (const name of ['one', 'two', 'three']) {
      await s.workspaces.checkpoint(await edit(), ws, {
        name,
        retry: retry(),
      });
    }
    await s.workspaces.propose(await edit(), ws, { checkpoint: 2 });
    const read = () => agent.can('read');
    const first = await s.workspaces.checkpoints(await read(), ws, {
      limit: 2,
    });
    expect(first.checkpoints.map((c) => c.name)).toEqual(['one', 'two']);
    expect(first.checkpoints[0]?.proposal).toBeNull();
    expect(first.checkpoints[1]?.proposal).toMatchObject({
      view: 'main',
      base: { version: 3 },
      changed: 1,
    });
    expect(first.next).toBe(2);
    const second = await s.workspaces.checkpoints(await read(), ws, {
      after: 2,
    });
    expect(second.checkpoints.map((c) => c.name)).toEqual(['three']);
    expect(second.next).toBeNull();
  });
});

describe('proposing and landing', () => {
  test('a landed checkpoint is the view’s next version, and a new workspace opens on it', async () => {
    const { s, agent } = await setup();
    const ws = await edited(s, agent, {
      'src/main.rs': 'fn main() { landed(); }\n',
      'src/landed.rs': 'pub fn landed() {}\n',
    });
    const edit = () => agent.can('edit');
    const checkpoint = await s.workspaces.checkpoint(await edit(), ws, {
      name: 'ready',
      retry: retry(),
    });
    const proposed = await s.workspaces.propose(await edit(), ws, {
      checkpoint: 'ready',
    });
    const head = await s.authority.head('acme', 'web', 'main');
    expect(proposed.proposal).toMatchObject({
      view: 'main',
      base: { version: 3, head: head?.id },
      revision: checkpoint.revision,
      changed: 2,
    });
    expect(proposed.head).toEqual({ version: 3, id: head?.id as string });
    // Proposing it again answers the same proposal and writes nothing.
    const count = await stored(s.backend, prefix);
    expect(
      (await s.workspaces.propose(await edit(), ws, { checkpoint: 1 })).proposal
    ).toEqual(proposed.proposal);
    expect(await stored(s.backend, prefix)).toBe(count);

    const landed = await s.workspaces.land(await agent.can('integrate'), ws, {
      checkpoint: 'ready',
    });
    expect(landed).toMatchObject({
      view: 'main',
      version: 4,
      revision: checkpoint.revision,
      previous: head?.id,
      attempt: proposed.proposal.id,
      checkpoint: { seq: 1, name: 'ready' },
    });
    const after = await s.authority.head('acme', 'web', 'main');
    expect(after).toMatchObject({
      version: 4,
      id: landed.head,
      revision: checkpoint.revision,
      paths: ['src/landed.rs', 'src/main.rs'],
      attempt: proposed.proposal.id,
    });
    expect(after?.requestedBy.subject).toBe(agent.who.did);
    // The revision record is stored in the migrator's format.
    const record = decodeRecord(
      (await s.backend.get(
        revisionKey('acme', 'web', checkpoint.revision)
      )) as Uint8Array
    ) as StoredRevision;
    expect(record.id).toBe(checkpoint.revision);
    expect(record.entries.map(([path]) => path)).toEqual([
      'docs/guide.md',
      'src/landed.rs',
      'src/lib.rs',
      'src/main.rs',
      'src/util.rs',
    ]);

    // A workspace opened now starts from the landed version and reads it.
    const next = await s.workspaces.create(await edit(), { retry: retry() });
    expect(next.base).toMatchObject({ version: 4, head: landed.head });
    const { files } = await s.workspaces.read(
      await agent.can('read'),
      next.id,
      { files: [{ path: 'src/landed.rs' }, { path: 'src/main.rs' }] }
    );
    expect(files.map((f) => text(f.bytes))).toEqual([
      'pub fn landed() {}\n',
      'fn main() { landed(); }\n',
    ]);
    // So do the migrator's served reads, which a hub's file and change
    // pages use.
    const reader = await agent.can('read');
    expect(text(await s.migrator.read(reader, 'main', 'src/landed.rs'))).toBe(
      'pub fn landed() {}\n'
    );
    const changes = await s.migrator.changes(
      await agent.can('read'),
      'main',
      4
    );
    expect(changes.changed.map((c) => c.path).sort()).toEqual([
      'src/landed.rs',
      'src/main.rs',
    ]);
    const listed = await s.workspaces.checkpoints(await agent.can('read'), ws);
    expect(listed.checkpoints[0]?.proposal?.id).toBe(proposed.proposal.id);
  });

  test('a withdrawal of the repository is refused once a landing went past what was migrated', async () => {
    const { s, repo, agent } = await setup();
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    await s.workspaces.checkpoint(await edit(), ws, {
      name: 'ready',
      retry: retry(),
    });
    await s.workspaces.propose(await edit(), ws, { checkpoint: 'ready' });
    await s.workspaces.land(await agent.can('integrate'), ws, {
      checkpoint: 'ready',
    });
    // Withdrawing now would lose the landed version, so the migrator
    // refuses it, and the landing and its workspace stay.
    await refused(repo.rollback(), 'diverged');
    expect((await s.authority.head('acme', 'web', 'main'))?.version).toBe(4);
  });

  test('a landing sent again, by its sender or another key, answers the version it wrote', async () => {
    const { s, agent } = await setup();
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    await s.workspaces.checkpoint(await edit(), ws, {
      name: 'ready',
      retry: retry(),
    });
    await s.workspaces.propose(await edit(), ws, { checkpoint: 'ready' });
    const first = await s.workspaces.land(await agent.can('integrate'), ws, {
      checkpoint: 'ready',
    });
    const count = await stored(s.backend, prefix);
    const again = await s.workspaces.land(await agent.can('integrate'), ws, {
      checkpoint: 1,
    });
    expect(again).toEqual(first);
    // An integrator the workspace is shared with, whose own landing of the
    // same proposal found it landed.
    const integrator = Identity.create();
    const lander = await holder(s, integrator, everything(), {
      via: agent.who,
    });
    await s.workspaces.share(await edit(), ws, {
      expectedVersion: 0,
      members: [{ did: integrator.did, scopes: ['read'], paths: ['**'] }],
    });
    expect(
      await s.workspaces.land(await lander.can('integrate'), ws, {
        checkpoint: 'ready',
      })
    ).toEqual(first);
    // Answering stored nothing but the share's own records.
    expect(await stored(s.backend, prefix)).toBeLessThanOrEqual(count + 2);
    expect((await s.authority.head('acme', 'web', 'main'))?.version).toBe(4);
  });

  test('a view that moved past the base refuses the proposal and the landing as stale_base', async () => {
    const { s, agent } = await setup();
    const edit = () => agent.can('edit');
    const first = await edited(s, agent, { 'src/a.rs': 'first\n' });
    const second = await edited(s, agent, { 'src/b.rs': 'second\n' });
    for (const ws of [first, second]) {
      await s.workspaces.checkpoint(await edit(), ws, {
        name: 'ready',
        retry: retry(),
      });
    }
    // The second is proposed while both are on version 3; the first lands.
    await s.workspaces.propose(await edit(), second, { checkpoint: 'ready' });
    await s.workspaces.propose(await edit(), first, { checkpoint: 'ready' });
    const landed = await s.workspaces.land(
      await agent.can('integrate'),
      first,
      { checkpoint: 'ready' }
    );
    const stale = await refused(
      s.workspaces.land(await agent.can('integrate'), second, {
        checkpoint: 'ready',
      }),
      'stale_base'
    );
    expect(stale.details).toMatchObject({
      view: 'main',
      base: { version: 3 },
      head: { version: 4, id: landed.head },
    });
    // A new checkpoint in the same workspace is still on version 3.
    await s.workspaces.write(await edit(), second, {
      retry: retry(),
      edits: [{ kind: 'write', path: 'src/b.rs', bytes: bytes('again\n') }],
    });
    await s.workspaces.checkpoint(await edit(), second, {
      name: 'again',
      retry: retry(),
    });
    await refused(
      s.workspaces.propose(await edit(), second, { checkpoint: 'again' }),
      'stale_base'
    );
    // The way on: a workspace on the new head, the same change, a landing.
    const redo = await edited(s, agent, { 'src/b.rs': 'second\n' });
    await s.workspaces.checkpoint(await edit(), redo, {
      name: 'redo',
      retry: retry(),
    });
    await s.workspaces.propose(await edit(), redo, { checkpoint: 'redo' });
    const after = await s.workspaces.land(await agent.can('integrate'), redo, {
      checkpoint: 'redo',
    });
    expect(after.version).toBe(5);
    // The landed proposal of the first workspace still answers.
    expect(
      (await s.workspaces.propose(await edit(), first, { checkpoint: 'ready' }))
        .proposal.id
    ).toBe(landed.attempt);
  });

  test('landing needs integrate over every changed path, a proposal, and a key that reaches the workspace', async () => {
    const { s, agent, other } = await setup();
    const ws = await edited(s, agent, {
      'src/a.rs': 'a\n',
      'docs/guide.md': 'b\n',
    });
    const edit = () => agent.can('edit');
    const checkpoint = await s.workspaces.checkpoint(await edit(), ws, {
      name: 'ready',
      retry: retry(),
    });
    await refused(
      s.workspaces.land(await agent.can('integrate'), ws, {
        checkpoint: 'ready',
      }),
      'not_proposed'
    );
    await refused(
      s.workspaces.land(await agent.can('integrate'), ws, {
        checkpoint: 'missing',
      }),
      'unknown_checkpoint'
    );
    await s.workspaces.propose(await edit(), ws, { checkpoint: 'ready' });
    // An edit authorization is not an integrate one.
    await refused(
      s.workspaces.land(await agent.can('edit'), ws, { checkpoint: 'ready' }),
      'scope_denied'
    );
    // An integrate credential over src/** cannot land a change to docs/,
    // and is refused before the revision record is written.
    const narrow = await refused(
      s.workspaces.land(await agent.can('integrate', ['src/**']), ws, {
        checkpoint: 'ready',
      }),
      'scope_denied'
    );
    expect(narrow.details).toEqual({ path: 'docs/guide.md' });
    expect(
      await s.backend.get(revisionKey('acme', 'web', checkpoint.revision))
    ).toBeUndefined();
    // A key with integrate that the workspace is not shared with.
    const outsider = await holder(s, Identity.create(), everything(), {
      via: agent.who,
    });
    await refused(
      s.workspaces.land(await outsider.can('integrate'), ws, {
        checkpoint: 'ready',
      }),
      'not_found'
    );
    // `other` holds no integrate at all: its credential cannot even ask.
    await refused(other.can('integrate'), 'scope_denied');
    expect((await s.authority.head('acme', 'web', 'main'))?.version).toBe(3);
  });

  test('a landing sent again for other evidence is refused, and the authority answers the same one', async () => {
    const { s, agent } = await setup();
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    await s.workspaces.checkpoint(await edit(), ws, {
      name: 'ready',
      retry: retry(),
    });
    await s.workspaces.propose(await edit(), ws, { checkpoint: 'ready' });
    const first = await s.workspaces.land(await agent.can('integrate'), ws, {
      checkpoint: 'ready',
    });
    const audited = (await s.authority.audit('acme')).filter(
      (r) => r.event === 'history.land'
    ).length;
    await refused(
      s.workspaces.land(await agent.can('integrate'), ws, {
        checkpoint: 'ready',
        evidence: ['a'.repeat(64)],
      }),
      'attempt_reused'
    );
    expect(
      await s.workspaces.land(await agent.can('integrate'), ws, {
        checkpoint: 'ready',
      })
    ).toEqual(first);
    // Each resend went through the authority, which audits it.
    expect(
      (await s.authority.audit('acme')).filter(
        (r) => r.event === 'history.land'
      ).length
    ).toBe(audited + 2);
  });

  test('a rollback that runs while a landing waits leaves nothing landed', async () => {
    const { s, repo, agent } = await setup();
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    await s.workspaces.checkpoint(await edit(), ws, {
      name: 'ready',
      retry: retry(),
    });
    await s.workspaces.propose(await edit(), ws, { checkpoint: 'ready' });
    // The repository is withdrawn while the landing waits at the host's
    // storage check, after it found the repository served.
    await refused(
      s.workspaces.land(
        await agent.can('integrate'),
        ws,
        { checkpoint: 'ready' },
        { storing: () => repo.rollback() }
      ),
      'wrong_state'
    );
    expect((await s.authority.head('acme', 'web', 'main'))?.version).toBe(3);
    expect(await s.migrator.served('acme', 'web')).toBeNull();
    expect(await stored(s.backend, prefix)).toBe(0);
  });

  test('a landing that died after storing its revision lands when sent again', async () => {
    const { s, agent } = await setup();
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    const checkpoint = await s.workspaces.checkpoint(await edit(), ws, {
      name: 'ready',
      retry: retry(),
    });
    await s.workspaces.propose(await edit(), ws, { checkpoint: 'ready' });
    // The authority's head write fails once, after the revision is stored.
    const backend = s.backend as MemoryBackend;
    const create = backend.putIfAbsent.bind(backend);
    let broken = true;
    backend.putIfAbsent = async (key, value) => {
      if (broken && key.includes('/head/')) {
        broken = false;
        throw new Error('the process died here');
      }
      return create(key, value);
    };
    try {
      await fails(
        s.workspaces.land(await agent.can('integrate'), ws, {
          checkpoint: 'ready',
        }),
        'the process died here'
      );
    } finally {
      backend.putIfAbsent = create;
    }
    expect(
      await s.backend.get(revisionKey('acme', 'web', checkpoint.revision))
    ).toBeDefined();
    expect((await s.authority.head('acme', 'web', 'main'))?.version).toBe(3);
    const landed = await s.workspaces.land(await agent.can('integrate'), ws, {
      checkpoint: 'ready',
    });
    expect(landed.version).toBe(4);
  });
});

describe('several processes', () => {
  test('two checkpoints made at once get two numbers, and one checkpoint proposed twice is one proposal', async () => {
    const { s, agent } = await setup();
    const other = await s.reopen();
    // The same credential, used through the second process's authority.
    const there = (scope: Scope) =>
      authorize(other, agent.who, scope, { token: agent.token });
    const ws = await edited(s, agent, { 'src/a.rs': 'a\n' });
    const edit = () => agent.can('edit');
    const [one, two] = await Promise.all([
      s.workspaces.checkpoint(await edit(), ws, {
        name: 'one',
        retry: retry(),
      }),
      other.workspaces.checkpoint(await there('edit'), ws, {
        name: 'two',
        retry: retry(),
      }),
    ]);
    expect([one.seq, two.seq].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(one.revision).toBe(two.revision);
    const [a, b] = await Promise.all([
      s.workspaces.propose(await edit(), ws, { checkpoint: 'one' }),
      other.workspaces.propose(await there('edit'), ws, { checkpoint: 'one' }),
    ]);
    expect(a.proposal.id).toBe(b.proposal.id);
    // Two processes landing it at once write one version.
    const [x, y] = await Promise.allSettled([
      s.workspaces.land(await agent.can('integrate'), ws, {
        checkpoint: 'one',
      }),
      other.workspaces.land(await there('integrate'), ws, {
        checkpoint: 'one',
      }),
    ]);
    const answers = [x, y]
      .filter((r) => r.status === 'fulfilled')
      .map((r) => (r as PromiseFulfilledResult<{ version: number }>).value);
    expect(answers.length).toBeGreaterThanOrEqual(1);
    for (const answer of answers) expect(answer.version).toBe(4);
    for (const r of [x, y]) {
      if (r.status === 'rejected') {
        // Two tries of one attempt at once: the authority asks the loser to
        // send it again, and sent again it answers the landing.
        expect((r.reason as { code: string }).code).toBe('conflict');
      }
    }
    expect(
      (
        await other.workspaces.land(await there('integrate'), ws, {
          checkpoint: 'one',
        })
      ).version
    ).toBe(4);
    expect((await s.authority.head('acme', 'web', 'main'))?.version).toBe(4);
    expect(
      await s.backend.get(proposalKey('acme', 'web', ws, 2))
    ).toBeUndefined();
  });
});
