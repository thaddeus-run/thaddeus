import { Identity } from '@thaddeus.run/identity';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  boundTarget,
  changedPaths,
  type FileUpload,
  type MigrationTarget,
  transfer,
  transferTo,
} from '../src';
import { fileFacts } from '../src/patch';
import {
  audited,
  Author,
  buildPatches,
  keyless,
  readOnly,
  readSource,
  refused,
  service,
  steps,
  tenant,
  text,
} from './helpers';

async function migrated() {
  const owner = Identity.create();
  const server = keyless();
  const web = await Author.create(server, owner, 'acme/web');
  await web.publish({
    'README.md': 'hello readme',
    'docs/guide.md': 'guide one',
    'src/main.rs': 'fn main() {}',
  });
  await web.publish({
    'src/main.rs': 'fn main() { run() }',
    'src/lib.rs': 'pub fn run() {}',
  });
  await web.publish({
    'README.md': null,
    'docs/guide.md': 'guide two',
    'src/main.rs': 'fn main() { run(); }',
    'src/util.rs': 'pub fn util() {}',
  });
  const s = await service();
  await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
  const source = await readSource(server, owner, 'acme/web');
  const token = source.consent(owner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, owner, 'acme', 'web');
  await s.migrator.begin(st.edit, token, source.evidence);
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  await s.migrator.verify(st.read);
  await s.migrator.cutover(st.integrate, await source.latest());
  const main = source.views.find((v) => v.view === 'main')!;
  return { owner, s, source, st, main };
}

describe('reading versions, snapshots, facts, and path exclusions', () => {
  test('versions, treeAt, readAt, changes, facts, snapshot, path grants, exclusions, and refusals', async () => {
    const { owner, s, st, main } = await migrated();

    const versions = await s.migrator.versions(st.read, 'main');
    expect(versions.map((v) => v.version)).toEqual([0, 1, 2, 3]);
    expect(versions.map((v) => v.revision)).toEqual(
      main.history.map((h) => h.revision)
    );
    expect(versions.at(-1)?.revision).toBe(
      (await s.authority.head('acme', 'web', 'main'))?.revision
    );

    expect(await s.migrator.treeAt(st.read, 'main', 2)).toEqual([
      ...(main.history[2]?.entries ?? []),
    ]);
    expect(await s.migrator.treeAt(st.read, 'main', 3)).toEqual(
      await s.migrator.tree(st.read, 'main')
    );
    expect(await s.migrator.treeAt(st.read, 'main', 0)).toEqual([]);

    expect(text(await s.migrator.readAt(st.read, 'main', 2, 'README.md'))).toBe(
      'hello readme'
    );
    expect(
      text(await s.migrator.readAt(st.read, 'main', 1, 'src/main.rs'))
    ).toBe('fn main() {}');
    expect(text(await s.migrator.read(st.read, 'main', 'src/main.rs'))).toBe(
      'fn main() { run(); }'
    );
    await refused(
      s.migrator.readAt(st.read, 'main', 3, 'README.md'),
      'not_in_evidence'
    );
    await refused(
      s.migrator.read(st.read, 'main', 'README.md'),
      'not_in_evidence'
    );

    const before = main.history[2]?.entries ?? [];
    const after = main.history[3]?.entries ?? [];
    const third = await s.migrator.changes(st.read, 'main', 3);
    expect(third.hidden).toBe(0);
    expect(third.changed.map((c) => c.path)).toEqual(
      changedPaths(before, after)
    );
    expect(
      third.changed.find((c) => c.path === 'src/util.rs')?.before
    ).toBeNull();
    expect(third.changed.find((c) => c.path === 'README.md')?.after).toBeNull();
    expect(await s.migrator.changes(st.read, 'main', 0)).toEqual({
      changed: [],
      hidden: 0,
    });

    const latestSnap = await s.migrator.snapshot(st.read, 'main', null);
    expect(latestSnap).toEqual({
      version: 3,
      revision: main.history[3]?.revision ?? '',
      at: s.clock.now(),
      head: 3,
      entries: await s.migrator.tree(st.read, 'main'),
    });
    const snap2 = await s.migrator.snapshot(st.read, 'main', 2);
    expect([snap2.version, snap2.head]).toEqual([2, 3]);
    expect(snap2.entries).toEqual(await s.migrator.treeAt(st.read, 'main', 2));

    // Narrow grants and path exclusions apply uniformly across read APIs.
    const narrow = await readOnly(s, owner, ['src/**']);
    expect(
      (await s.migrator.treeAt(narrow, 'main', 2)).map((e) => e.path)
    ).toEqual(['src/lib.rs', 'src/main.rs']);
    expect(
      (await s.migrator.snapshot(narrow, 'main', 2)).entries.map((e) => e.path)
    ).toEqual(['src/lib.rs', 'src/main.rs']);
    const narrowChanges = await s.migrator.changes(narrow, 'main', 3);
    expect(narrowChanges.changed.map((c) => c.path)).toEqual([
      'src/main.rs',
      'src/util.rs',
    ]);
    expect(narrowChanges.hidden).toBe(2);
    await refused(
      s.migrator.readAt(narrow, 'main', 2, 'README.md'),
      'not_in_evidence'
    );

    const most = await readOnly(s, owner, ['**'], ['docs/**', 'src/lib.rs']);
    expect((await s.migrator.tree(most, 'main')).map((e) => e.path)).toEqual([
      'src/main.rs',
      'src/util.rs',
    ]);
    expect((await s.migrator.changes(most, 'main', 3)).hidden).toBe(1);
    expect(await s.migrator.facts(most, 'main', 'README.md', 2)).toEqual(
      fileFacts(new TextEncoder().encode('hello readme'))
    );
    for (const path of ['docs/guide.md', 'src/lib.rs']) {
      await refused(s.migrator.read(most, 'main', path), 'not_in_evidence');
      await refused(
        s.migrator.readAt(most, 'main', 2, path),
        'not_in_evidence'
      );
      await refused(s.migrator.facts(most, 'main', path, 2), 'not_in_evidence');
      await refused(
        s.migrator.patchesAt(most, 'main', 2, [path]),
        'scope_denied'
      );
      await refused(
        s.migrator.patchSizes(most, 'main', 2, [path]),
        'scope_denied'
      );
    }
    await refused(s.migrator.export(most), 'scope_denied');
    expect(typeof (await s.migrator.export(st.read))).toBe('string');

    // Facts reads stored facts without opening plaintext, and falls back if absent.
    const opened = await audited(s, 'plaintext.read');
    expect(await s.migrator.facts(st.read, 'main', 'src/main.rs')).toEqual(
      fileFacts(new TextEncoder().encode('fn main() { run(); }'))
    );
    expect(await audited(s, 'plaintext.read')).toBe(opened);

    // Invalid versions, views, and non-read scopes are refused.
    for (const v of [-1, 4, 1.5, Number.NaN]) {
      await refused(s.migrator.treeAt(st.read, 'main', v), 'not_in_evidence');
      await refused(
        s.migrator.readAt(st.read, 'main', v, 'src/main.rs'),
        'not_in_evidence'
      );
      await refused(s.migrator.changes(st.read, 'main', v), 'not_in_evidence');
      await refused(s.migrator.snapshot(st.read, 'main', v), 'not_in_evidence');
    }
    await refused(s.migrator.versions(st.read, 'release'), 'wrong_state');
    for (const wrong of [st.edit, st.integrate]) {
      await refused(s.migrator.versions(wrong, 'main'), 'scope_denied');
      await refused(s.migrator.treeAt(wrong, 'main', 1), 'scope_denied');
      await refused(
        s.migrator.readAt(wrong, 'main', 1, 'README.md'),
        'scope_denied'
      );
      await refused(s.migrator.changes(wrong, 'main', 1), 'scope_denied');
      await refused(
        s.migrator.facts(wrong, 'main', 'src/main.rs'),
        'scope_denied'
      );
      await refused(s.migrator.snapshot(wrong, 'main', null), 'scope_denied');
    }

    for (const key of await s.backend.list('trusted/acme/')) {
      if (key.includes('/content-facts/')) await s.backend.delete(key);
    }
    expect(await s.migrator.facts(st.read, 'main', 'docs/guide.md')).toEqual(
      fileFacts(new TextEncoder().encode('guide two'))
    );
    expect(await audited(s, 'plaintext.read')).toBe(opened + 1);
  });

  test('readContent and contentFacts read directly by id, detect storage tampering, and enforce grants and rollback', async () => {
    const { owner, s, st } = await migrated();
    const { changed } = await s.migrator.changes(st.read, 'main', 3);
    const side = (path: string, which: 'before' | 'after') => {
      const id = changed.find((c) => c.path === path)?.[which];
      if (!id) throw new Error(`no ${which} side`);
      return { path, contentId: id };
    };
    const reads: string[] = [];
    const get = s.backend.get.bind(s.backend);
    s.backend.get = (key: string) => {
      reads.push(key);
      return get(key);
    };

    const readme = side('README.md', 'before');
    const util = side('src/util.rs', 'after');
    const opened = await audited(s, 'plaintext.read');
    expect(await s.migrator.contentFacts(st.read, [readme, util])).toEqual([
      { size: 'hello readme'.length, binary: false, lines: 1 },
      { size: 'pub fn util() {}'.length, binary: false, lines: 1 },
    ]);
    expect(reads.filter((k) => k.includes('/content/'))).toEqual([]);
    expect(reads.filter((k) => k.includes('/revision/'))).toEqual([]);
    expect(await audited(s, 'plaintext.read')).toBe(opened);

    expect(text(await s.migrator.readContent(st.read, readme))).toBe(
      'hello readme'
    );
    expect(text(await s.migrator.readContent(st.read, util))).toBe(
      'pub fn util() {}'
    );
    expect(await audited(s, 'plaintext.read')).toBe(opened + 2);
    expect(reads.filter((k) => k.startsWith('authority/head/'))).toEqual([]);

    const narrow = await readOnly(s, owner, ['src/**']);
    const except = await readOnly(s, owner, ['**'], ['README.md']);
    for (const auth of [narrow, except, st.edit]) {
      await refused(s.migrator.readContent(auth, readme), 'scope_denied');
      await refused(s.migrator.contentFacts(auth, [readme]), 'scope_denied');
    }
    for (const contentId of ['', 'abc', `${readme.contentId}/x`]) {
      await refused(
        s.migrator.readContent(st.read, { path: 'README.md', contentId }),
        'malformed'
      );
    }
    await refused(
      s.migrator.contentFacts(st.read, [{ path: 'README.md', contentId: 'x' }]),
      'malformed'
    );
    await refused(
      s.migrator.readContent(st.read, {
        path: 'src/main.rs',
        contentId: readme.contentId,
      }),
      'not_in_evidence'
    );

    // Swapped content and tampered/missing facts records are caught.
    const keys = await s.backend.list('trusted/acme/');
    const factsKey = keys.find(
      (k) => k.includes('/content-facts/') && k.endsWith(`/${readme.contentId}`)
    )!;
    const savedFacts = (await get(factsKey))!;
    await s.backend.delete(factsKey);
    expect(await s.migrator.contentFacts(st.read, [readme])).toEqual([null]);
    await s.backend.put(
      factsKey,
      encodeRecord({
        ...(decodeRecord(savedFacts) as Record<string, unknown>),
        contentId: util.contentId,
      })
    );
    await refused(
      s.migrator.contentFacts(st.read, [readme]),
      'invalid_evidence'
    );

    const now = side('src/main.rs', 'after');
    const was = side('src/main.rs', 'before');
    const keyOf = (id: string) =>
      keys.find((k) => k.includes('/content/') && k.endsWith(`/${id}`))!;
    const older = decodeRecord((await get(keyOf(was.contentId)))!) as Record<
      string,
      unknown
    >;
    await s.backend.put(
      keyOf(now.contentId),
      encodeRecord({ ...older, contentId: now.contentId })
    );
    await refused(s.migrator.readContent(st.read, now), 'content_mismatch');

    await s.migrator.rollback(st.integrate);
    await refused(s.migrator.readContent(st.read, readme), 'wrong_state');
    await refused(s.migrator.contentFacts(st.read, [util]), 'wrong_state');
    await refused(s.migrator.versions(st.read, 'main'), 'wrong_state');
  });

  test('served follows state log without re-listing and detects tampered or missing head records', async () => {
    const { s, st, owner } = await migrated();
    const cutover = (await s.migrator.status('acme', 'web'))?.seq;
    expect(cutover).toBeGreaterThan(0);
    expect(await s.migrator.served('acme', 'web')).toBe(cutover as number);
    expect(await s.migrator.served('acme', 'never-migrated')).toBeNull();

    // Tampered or missing earlier head record is refused while later versions still read.
    const keys = [...(await s.backend.list('authority/head/acme/'))].sort();
    const [zero, one] = keys as [string, string];
    const rec1 = decodeRecord((await s.backend.get(one))!) as Record<
      string,
      unknown
    >;
    await s.backend.put(
      one,
      encodeRecord({ ...rec1, revision: 'f'.repeat(64) })
    );
    await refused(s.migrator.treeAt(st.read, 'main', 1), 'invalid_evidence');
    await refused(s.migrator.versions(st.read, 'main'), 'invalid_evidence');
    expect(await s.migrator.treeAt(st.read, 'main', 2)).toHaveLength(4);

    const rec0 = (await s.backend.get(zero))!;
    await s.backend.delete(zero);
    await s.backend.put(one, encodeRecord(rec1));
    await refused(s.migrator.changes(st.read, 'main', 1), 'incomplete');
    expect((await s.migrator.changes(st.read, 'main', 2)).changed).toHaveLength(
      2
    );
    await s.backend.put(zero, rec0);

    // Cross-process rollback is observed without calling list().
    let lists = 0;
    const origList = s.backend.list.bind(s.backend);
    s.backend.list = (p: string) => {
      lists += 1;
      return origList(p);
    };
    try {
      expect(await s.migrator.served('acme', 'web')).toBe(cutover as number);
      expect(await s.migrator.served('acme', 'never-migrated')).toBeNull();
      expect(lists).toBe(0);
      const other = await s.reopen();
      const theirs = await steps(other, owner, 'acme', 'web');
      await other.migrator.rollback(theirs.integrate);
      lists = 0;
      expect(await s.migrator.served('acme', 'web')).toBeNull();
      expect(lists).toBe(0);
      await refused(s.migrator.tree(st.read, 'main'), 'wrong_state');
    } finally {
      s.backend.list = origList;
    }
  });
});

describe('sending files to a migration target', () => {
  async function begun() {
    const owner = Identity.create();
    const server = keyless();
    const web = await Author.create(server, owner, 'acme/web');
    await web.publish({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
    await web.publish({ 'd.txt': 'd', 'e.txt': 'e', 'a.txt': 'a two' });
    const s = await service();
    await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
    const source = await readSource(server, owner, 'acme/web');
    const token = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const st = await steps(s, owner, 'acme', 'web');
    const { files } = await s.migrator.begin(st.edit, token, source.evidence);
    return { owner, s, source, token, st, files };
  }

  function remote(
    inner: MigrationTarget,
    options: { page?: number; batches?: number } = {}
  ) {
    const sent: FileUpload[] = [];
    let asked = 0;
    let uploads = 0;
    const target: MigrationTarget = {
      service: inner.service,
      missing: async (limit) => {
        asked += 1;
        const files = await inner.missing(limit);
        return files.slice(0, options.page ?? files.length);
      },
      putMany: async (files) => {
        if (uploads >= (options.batches ?? Infinity)) {
          throw new Error('connection dropped');
        }
        uploads += 1;
        sent.push(...files);
        return inner.putMany(files);
      },
    };
    return { target, sent, asked: () => asked };
  }

  test('transferTo resumes after drop, drains paged missing lists, and honors limit', async () => {
    const { owner, s, source, token, st, files } = await begun();
    expect(files).toBe(6);

    const dropped = remote(boundTarget(s.migrator, st.edit), {
      page: 2,
      batches: 1,
    });
    let err: unknown;
    try {
      await transferTo(source, owner, dropped.target, token);
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).toBe('connection dropped');
    expect(dropped.sent).toHaveLength(2);

    // Limit at page boundary asks once more to report remaining; inside page does not.
    const lim1 = remote(boundTarget(s.migrator, st.edit), { page: 2 });
    expect(
      await transferTo(source, owner, lim1.target, token, { limit: 2 })
    ).toEqual({
      stored: 2,
      present: 0,
      remaining: 2,
    });
    expect(lim1.asked()).toBe(2);

    const lim2 = remote(boundTarget(s.migrator, st.edit), { page: 2 });
    expect(
      await transferTo(source, owner, lim2.target, token, { limit: 1 })
    ).toEqual({
      stored: 1,
      present: 0,
      remaining: 1,
    });
    expect(lim2.asked()).toBe(1);

    const batches: number[] = [];
    const rest = remote(boundTarget(s.migrator, st.edit), { page: 2 });
    expect(
      await transferTo(source, owner, rest.target, token, {
        onBatch: (sent) => batches.push(sent.stored + sent.present),
      })
    ).toEqual({ stored: 1, present: 0, remaining: 0 });
    expect(batches).toEqual([1]);
    expect(await s.migrator.missing(st.edit)).toEqual([]);
    await buildPatches(s.migrator, st);
    expect((await s.migrator.verify(st.read)).files).toBe(files);
  });

  test('transferTo refuses wrong service, non-owner, and non-progressing target without leaking data', async () => {
    const { owner, s, source, token, st } = await begun();
    const elsewhere = remote({
      ...boundTarget(s.migrator, st.edit),
      service: Identity.create().did,
    });
    await refused(
      transferTo(source, owner, elsewhere.target, token),
      'wrong_service'
    );
    const stranger = remote(boundTarget(s.migrator, st.edit));
    await refused(
      transferTo(source, Identity.create(), stranger.target, token),
      'not_owner'
    );
    for (const attempt of [elsewhere, stranger]) {
      expect(attempt.asked()).toBe(0);
      expect(attempt.sent).toHaveLength(0);
    }

    const inner = boundTarget(s.migrator, st.edit);
    let uploads = 0;
    const forgetful: MigrationTarget = {
      service: inner.service,
      missing: (limit) => inner.missing(limit),
      putMany: (fs) => {
        uploads += 1;
        return Promise.resolve({ stored: fs.length, present: 0 });
      },
    };
    await refused(transferTo(source, owner, forgetful, token), 'incomplete');
    expect(uploads).toBe(1);
  });
});
