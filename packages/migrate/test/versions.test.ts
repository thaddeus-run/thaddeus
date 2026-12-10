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

// A keyless repository with three published versions on main, migrated and
// cut over. Version 0 is the empty tree `createRepo` signs, so the service
// holds versions 0 to 3:
//   1. adds README.md, docs/guide.md and src/main.rs
//   2. changes src/main.rs and adds src/lib.rs
//   3. deletes README.md, changes docs/guide.md and src/main.rs, adds
//      src/util.rs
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
  const main = source.views.find((v) => v.view === 'main');
  if (main === undefined) throw new Error('the source has no main view');
  return { owner, s, source, st, main };
}

describe('whether a repository is served', () => {
  test('served names the cutover and follows the state log without listing it again', async () => {
    const { s, st, owner } = await migrated();
    const cutover = (await s.migrator.status('acme', 'web'))?.seq;
    expect(cutover).toBeGreaterThan(0);
    expect(await s.migrator.served('acme', 'web')).toBe(cutover as number);
    expect(await s.migrator.served('acme', 'never-migrated')).toBeNull();
    // Once it has asked about a repository, a call lists nothing, also for
    // one that has no state at all.
    let lists = 0;
    const list = s.backend.list.bind(s.backend);
    s.backend.list = (prefix: string) => {
      lists += 1;
      return list(prefix);
    };
    try {
      expect(await s.migrator.served('acme', 'web')).toBe(cutover as number);
      expect(await s.migrator.served('acme', 'never-migrated')).toBeNull();
      expect(lists).toBe(0);
      // Another process rolls the repository back; this one sees it on its
      // next call.
      const other = await s.reopen();
      const theirs = await steps(other, owner, 'acme', 'web');
      await other.migrator.rollback(theirs.integrate);
      lists = 0;
      expect(await s.migrator.served('acme', 'web')).toBeNull();
      expect(lists).toBe(0);
      await refused(s.migrator.tree(st.read, 'main'), 'wrong_state');
    } finally {
      s.backend.list = list;
    }
  });
});

describe('reading earlier versions of a migrated repository', () => {
  test('versions lists every service head record of the view, oldest first', async () => {
    const { s, st, main } = await migrated();
    const versions = await s.migrator.versions(st.read, 'main');
    expect(versions.map((v) => v.version)).toEqual([0, 1, 2, 3]);
    expect(versions.map((v) => v.revision)).toEqual(
      main.history.map((h) => h.revision)
    );
    expect(versions.every((v) => v.at === s.clock.now())).toBe(true);
    const head = await s.authority.head('acme', 'web', 'main');
    expect(versions.at(-1)?.revision).toBe(head?.revision);
  });

  test('treeAt returns the source tree at that version, and tree is the latest one', async () => {
    const { s, st, main } = await migrated();
    expect(await s.migrator.treeAt(st.read, 'main', 2)).toEqual([
      ...(main.history[2]?.entries ?? []),
    ]);
    expect(
      (await s.migrator.treeAt(st.read, 'main', 2)).map((e) => e.path)
    ).toEqual(['README.md', 'docs/guide.md', 'src/lib.rs', 'src/main.rs']);
    expect(await s.migrator.treeAt(st.read, 'main', 3)).toEqual(
      await s.migrator.tree(st.read, 'main')
    );
    expect(await s.migrator.treeAt(st.read, 'main', 0)).toEqual([]);
  });

  test('readAt returns a file that a later version deleted', async () => {
    const { s, st } = await migrated();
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
  });

  test("readContent opens a side of a change by its id without reading any version's files, checked against the id", async () => {
    const { owner, s, st } = await migrated();
    const { changed } = await s.migrator.changes(st.read, 'main', 3);
    const side = (path: string, which: 'before' | 'after') => {
      const id = changed.find((c) => c.path === path)?.[which];
      if (id === undefined || id === null) throw new Error(`no ${which} side`);
      return { path, contentId: id };
    };
    // Every key the service reads from here on.
    const reads: string[] = [];
    const get = s.backend.get.bind(s.backend);
    s.backend.get = (key: string) => {
      reads.push(key);
      return get(key);
    };
    const opened = await audited(s, 'plaintext.read');
    expect(
      text(await s.migrator.readContent(st.read, side('README.md', 'before')))
    ).toBe('hello readme');
    expect(
      text(await s.migrator.readContent(st.read, side('src/util.rs', 'after')))
    ).toBe('pub fn util() {}');
    expect(await audited(s, 'plaintext.read')).toBe(opened + 2);
    // No revision's file list and no service head record was read.
    expect(reads.filter((k) => k.includes('/revision/'))).toEqual([]);
    expect(reads.filter((k) => k.startsWith('authority/head/'))).toEqual([]);
    expect(reads.filter((k) => k.includes('/content/'))).toHaveLength(2);

    // A path the credential may not read is refused before anything is
    // opened, as is a credential without read and an id that is not one.
    const narrow = await readOnly(s, owner, ['src/**']);
    const readme = side('README.md', 'before');
    await refused(s.migrator.readContent(narrow, readme), 'scope_denied');
    const except = await readOnly(s, owner, ['**'], ['README.md']);
    await refused(s.migrator.readContent(except, readme), 'scope_denied');
    await refused(s.migrator.readContent(st.edit, readme), 'scope_denied');
    for (const contentId of ['', 'abc', `${readme.contentId}/x`]) {
      await refused(
        s.migrator.readContent(st.read, { path: 'README.md', contentId }),
        'malformed'
      );
    }
    expect(await audited(s, 'plaintext.read')).toBe(opened + 2);
    // An id sealed under another path is not this path's content.
    await refused(
      s.migrator.readContent(st.read, {
        path: 'src/main.rs',
        contentId: readme.contentId,
      }),
      'not_in_evidence'
    );

    // Content stored under the id of other bytes at the same path, as if
    // swapped in storage, decrypts for that path but does not hash to the
    // id, and is refused.
    const now = side('src/main.rs', 'after');
    const was = side('src/main.rs', 'before');
    const keys = await s.backend.list('trusted/acme/');
    const keyOf = (id: string) => {
      const key = keys.find(
        (k) => k.includes('/content/') && k.endsWith(`/${id}`)
      );
      if (key === undefined) throw new Error(`no content ${id}`);
      return key;
    };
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
  });

  test('contentFacts reads the stored facts of each side by its id without opening any content', async () => {
    const { owner, s, st } = await migrated();
    const { changed } = await s.migrator.changes(st.read, 'main', 3);
    const side = (path: string, which: 'before' | 'after') => {
      const id = changed.find((c) => c.path === path)?.[which];
      if (id === undefined || id === null) throw new Error(`no ${which} side`);
      return { path, contentId: id };
    };
    const reads: string[] = [];
    const get = s.backend.get.bind(s.backend);
    s.backend.get = (key: string) => {
      reads.push(key);
      return get(key);
    };
    const opened = await audited(s, 'plaintext.read');
    const readme = side('README.md', 'before');
    expect(
      await s.migrator.contentFacts(st.read, [
        readme,
        side('src/util.rs', 'after'),
      ])
    ).toEqual([
      { size: 'hello readme'.length, binary: false, lines: 1 },
      { size: 'pub fn util() {}'.length, binary: false, lines: 1 },
    ]);
    expect(await s.migrator.contentFacts(st.read, [])).toEqual([]);
    // Only the facts records: no content, no file list, nothing opened.
    expect(reads.filter((k) => k.includes('/content/'))).toEqual([]);
    expect(reads.filter((k) => k.includes('/revision/'))).toEqual([]);
    expect(reads.filter((k) => k.includes('/content-facts/'))).toHaveLength(2);
    expect(await audited(s, 'plaintext.read')).toBe(opened);

    // A file whose facts were never stored, as one uploaded before they
    // were, has none.
    const keys = await s.backend.list('trusted/acme/');
    const factsKey = keys.find(
      (k) => k.includes('/content-facts/') && k.endsWith(`/${readme.contentId}`)
    );
    if (factsKey === undefined) throw new Error('no facts of README.md');
    const stored = await get(factsKey);
    await s.backend.delete(factsKey);
    expect(await s.migrator.contentFacts(st.read, [readme])).toEqual([null]);
    // Facts stored for another file are refused.
    if (stored === undefined) throw new Error('no facts record');
    const util = side('src/util.rs', 'after');
    await s.backend.put(
      factsKey,
      encodeRecord({
        ...(decodeRecord(stored) as Record<string, unknown>),
        contentId: util.contentId,
      })
    );
    await refused(
      s.migrator.contentFacts(st.read, [readme]),
      'invalid_evidence'
    );

    // Refused before reading anything, as readContent is.
    const narrow = await readOnly(s, owner, ['src/**']);
    await refused(s.migrator.contentFacts(narrow, [readme]), 'scope_denied');
    await refused(s.migrator.contentFacts(st.edit, [readme]), 'scope_denied');
    await refused(
      s.migrator.contentFacts(st.read, [{ path: 'README.md', contentId: 'x' }]),
      'malformed'
    );
    await s.migrator.rollback(st.integrate);
    await refused(s.migrator.contentFacts(st.read, [util]), 'wrong_state');
  });

  test('changes lists the paths changedPaths reports, with the content id on each side', async () => {
    const { s, st, main } = await migrated();
    const before = main.history[2]?.entries ?? [];
    const after = main.history[3]?.entries ?? [];
    const idBefore = new Map(before.map((e) => [e.path, e.contentId]));
    const idAfter = new Map(after.map((e) => [e.path, e.contentId]));

    const third = await s.migrator.changes(st.read, 'main', 3);
    expect(third.hidden).toBe(0);
    expect(third.changed.map((c) => c.path)).toEqual(
      changedPaths(before, after)
    );
    expect(third.changed.map((c) => c.path)).toEqual([
      'README.md',
      'docs/guide.md',
      'src/main.rs',
      'src/util.rs',
    ]);
    for (const change of third.changed) {
      expect(change.before).toBe(idBefore.get(change.path) ?? null);
      expect(change.after).toBe(idAfter.get(change.path) ?? null);
    }
    expect(third.changed.find((c) => c.path === 'src/util.rs')?.before).toBe(
      null
    );
    expect(third.changed.find((c) => c.path === 'README.md')?.after).toBe(null);

    // Version 1 follows the empty version 0, so every file in it is added.
    const first = await s.migrator.changes(st.read, 'main', 1);
    expect(first).toEqual({
      changed: (main.history[1]?.entries ?? []).map((e) => ({
        path: e.path,
        before: null,
        after: e.contentId,
      })),
      hidden: 0,
    });
    expect(first.changed).toHaveLength(3);
    expect(await s.migrator.changes(st.read, 'main', 0)).toEqual({
      changed: [],
      hidden: 0,
    });
  });

  test('a credential limited to src/** sees only those paths and a count of the rest', async () => {
    const { owner, s } = await migrated();
    const narrow = await readOnly(s, owner, ['src/**']);
    expect(
      (await s.migrator.treeAt(narrow, 'main', 2)).map((e) => e.path)
    ).toEqual(['src/lib.rs', 'src/main.rs']);
    expect((await s.migrator.tree(narrow, 'main')).map((e) => e.path)).toEqual([
      'src/lib.rs',
      'src/main.rs',
      'src/util.rs',
    ]);

    const third = await s.migrator.changes(narrow, 'main', 3);
    expect(third.changed.map((c) => c.path)).toEqual([
      'src/main.rs',
      'src/util.rs',
    ]);
    expect(third.hidden).toBe(2);
    const first = await s.migrator.changes(narrow, 'main', 1);
    expect(first.changed.map((c) => c.path)).toEqual(['src/main.rs']);
    expect(first.hidden).toBe(2);

    expect(text(await s.migrator.readAt(narrow, 'main', 2, 'src/lib.rs'))).toBe(
      'pub fn run() {}'
    );
    // Outside the grant, readAt refuses the way read does.
    await refused(
      s.migrator.readAt(narrow, 'main', 2, 'README.md'),
      'not_in_evidence'
    );
    await refused(
      s.migrator.read(narrow, 'main', 'docs/guide.md'),
      'not_in_evidence'
    );
  });

  test("facts gives a readable file's size, lines and type without opening it", async () => {
    const { owner, s, st } = await migrated();
    const opened = await audited(s, 'plaintext.read');
    expect(await s.migrator.facts(st.read, 'main', 'src/main.rs')).toEqual(
      fileFacts(new TextEncoder().encode('fn main() { run(); }'))
    );
    expect(await audited(s, 'plaintext.read')).toBe(opened);

    // A path the credential may not read, one the head no longer has and
    // one that never existed are refused alike, as read refuses them.
    const narrow = await readOnly(s, owner, ['src/**']);
    for (const path of ['docs/guide.md', 'README.md', 'src/nope.rs']) {
      await refused(s.migrator.facts(narrow, 'main', path), 'not_in_evidence');
    }
    await refused(
      s.migrator.facts(st.edit, 'main', 'src/main.rs'),
      'scope_denied'
    );

    // A file uploaded before facts were recorded has no facts record; it is
    // opened once to learn them.
    for (const key of await s.backend.list('trusted/acme/')) {
      if (key.includes('/content-facts/')) await s.backend.delete(key);
    }
    expect(await s.migrator.facts(st.read, 'main', 'docs/guide.md')).toEqual(
      fileFacts(new TextEncoder().encode('guide two'))
    );
    expect(await audited(s, 'plaintext.read')).toBe(opened + 1);
  });

  test('all four refuse a credential without read and a rolled-back repository', async () => {
    const { s, st } = await migrated();
    for (const wrong of [st.edit, st.integrate]) {
      await refused(s.migrator.versions(wrong, 'main'), 'scope_denied');
      await refused(s.migrator.treeAt(wrong, 'main', 1), 'scope_denied');
      await refused(
        s.migrator.readAt(wrong, 'main', 1, 'README.md'),
        'scope_denied'
      );
      await refused(s.migrator.changes(wrong, 'main', 1), 'scope_denied');
    }

    await s.migrator.rollback(st.integrate);
    await refused(s.migrator.versions(st.read, 'main'), 'wrong_state');
    await refused(s.migrator.treeAt(st.read, 'main', 1), 'wrong_state');
    await refused(
      s.migrator.readAt(st.read, 'main', 1, 'README.md'),
      'wrong_state'
    );
    await refused(s.migrator.changes(st.read, 'main', 1), 'wrong_state');
  });

  test('a version the view does not have is refused', async () => {
    const { s, st } = await migrated();
    for (const version of [-1, 4, 1.5, Number.NaN]) {
      await refused(
        s.migrator.treeAt(st.read, 'main', version),
        'not_in_evidence'
      );
      await refused(
        s.migrator.readAt(st.read, 'main', version, 'src/main.rs'),
        'not_in_evidence'
      );
      await refused(
        s.migrator.changes(st.read, 'main', version),
        'not_in_evidence'
      );
    }
    await refused(s.migrator.versions(st.read, 'release'), 'wrong_state');
  });

  test('an earlier head record that was changed or lost in storage is refused', async () => {
    const { s, st } = await migrated();
    // The only view is main, so its records sort by version.
    const keys = [...(await s.backend.list('authority/head/acme/'))].sort();
    expect(keys).toHaveLength(4);
    const [zero, one] = keys as [string, string];
    const record = decodeRecord((await s.backend.get(one))!) as {
      revision: string;
    };
    await s.backend.put(
      one,
      encodeRecord({ ...record, revision: 'f'.repeat(64) })
    );
    await refused(s.migrator.treeAt(st.read, 'main', 1), 'invalid_evidence');
    await refused(s.migrator.versions(st.read, 'main'), 'invalid_evidence');
    // Versions after the changed one never reach it.
    expect(await s.migrator.treeAt(st.read, 'main', 2)).toHaveLength(4);

    await s.backend.delete(zero);
    await s.backend.put(one, encodeRecord(record));
    await refused(s.migrator.changes(st.read, 'main', 1), 'incomplete');
    expect((await s.migrator.changes(st.read, 'main', 2)).changed).toHaveLength(
      2
    );
  });
});

describe('sending files to a migration target', () => {
  // A source read for migration and a service that has accepted its consent.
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

  // Wraps `inner` the way a remote client would, counting what it uploads.
  // `page` lists at most that many missing files per answer, as a hub
  // does; `batches` fail like a dropped connection after that many uploads.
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

  test('transferTo resumes after an interruption and sends only what is still missing', async () => {
    const { owner, s, source, token, st, files } = await begun();
    expect(files).toBe(6);

    // Three files a page, so the first batch holds three, then the
    // connection drops.
    const first = remote(boundTarget(s.migrator, st.edit), {
      page: 3,
      batches: 1,
    });
    let caught: unknown;
    try {
      await transferTo(source, owner, first.target, token);
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('connection dropped');
    expect(first.sent).toHaveLength(3);
    expect(await s.migrator.missing(st.edit)).toHaveLength(files - 3);

    const second = remote(boundTarget(s.migrator, st.edit));
    expect(await transferTo(source, owner, second.target, token)).toEqual({
      stored: files - 3,
      present: 0,
      remaining: 0,
    });
    const firstSent = new Set(
      first.sent.map((f) => `${f.path}\0${f.contentId}`)
    );
    expect(
      second.sent.some((f) => firstSent.has(`${f.path}\0${f.contentId}`))
    ).toBe(false);
    expect(await s.migrator.missing(st.edit)).toEqual([]);
    await buildPatches(s.migrator, st);
    expect((await s.migrator.verify(st.read)).files).toBe(files);
  });

  test('transferTo asks again until nothing is missing, as a hub lists a page at a time', async () => {
    const { owner, s, source, token, st, files } = await begun();
    const paged = remote(boundTarget(s.migrator, st.edit), { page: 4 });
    const batches: number[] = [];

    expect(
      await transferTo(source, owner, paged.target, token, {
        onBatch: (sent) => batches.push(sent.stored + sent.present),
      })
    ).toEqual({ stored: files, present: 0, remaining: 0 });
    // Four, then the two left, then an empty list.
    expect(paged.asked()).toBe(3);
    expect(batches).toEqual([4, 2]);
    expect(await s.migrator.missing(st.edit)).toEqual([]);
  });

  test('transferTo with a limit counts what the last page left', async () => {
    const { owner, s, source, token, st, files } = await begun();
    expect(files).toBe(6);

    // A limit at the end of a page asks once more to count what is left.
    const first = remote(boundTarget(s.migrator, st.edit), { page: 4 });
    expect(
      await transferTo(source, owner, first.target, token, { limit: 4 })
    ).toEqual({ stored: 4, present: 0, remaining: 2 });
    expect(first.asked()).toBe(2);
    // A limit inside a page counts the rest of that page.
    const second = remote(boundTarget(s.migrator, st.edit), { page: 4 });
    expect(
      await transferTo(source, owner, second.target, token, { limit: 1 })
    ).toEqual({ stored: 1, present: 0, remaining: 1 });
    expect(second.asked()).toBe(1);
  });

  test('transferTo refuses a target that lists a file again after accepting it', async () => {
    const { owner, s, source, token, st } = await begun();
    const inner = boundTarget(s.migrator, st.edit);
    let uploads = 0;
    // Accepts every batch and records nothing.
    const forgetful: MigrationTarget = {
      service: inner.service,
      missing: (limit) => inner.missing(limit),
      putMany: (files) => {
        uploads += 1;
        return Promise.resolve({ stored: files.length, present: 0 });
      },
    };

    await refused(transferTo(source, owner, forgetful, token), 'incomplete');
    expect(uploads).toBe(1);
  });

  test('transferTo keeps the limit option of transfer', async () => {
    const { owner, s, source, token, st, files } = await begun();
    const target = boundTarget(s.migrator, st.edit);
    expect(
      await transferTo(source, owner, target, token, { limit: 2 })
    ).toEqual({ stored: 2, present: 0, remaining: files - 2 });
    expect(await transferTo(source, owner, target, token)).toEqual({
      stored: files - 2,
      present: 0,
      remaining: 0,
    });
  });

  test('transferTo refuses another service or another owner before asking the target anything', async () => {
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
    expect(await s.backend.list('trusted/acme/')).toHaveLength(1);
  });
});

describe('a snapshot of one version', () => {
  test('names the version it shows, its revision and the head it was read under', async () => {
    const { s, st, main } = await migrated();
    const latest = await s.migrator.snapshot(st.read, 'main', null);
    expect(latest).toEqual({
      version: 3,
      revision: main.history[3]?.revision ?? '',
      at: s.clock.now(),
      head: 3,
      entries: await s.migrator.tree(st.read, 'main'),
    });
    const second = await s.migrator.snapshot(st.read, 'main', 2);
    expect(second.version).toBe(2);
    expect(second.revision).toBe(main.history[2]?.revision ?? '');
    expect(second.head).toBe(3);
    expect(second.entries).toEqual(await s.migrator.treeAt(st.read, 'main', 2));
  });

  test('lists only what the credential may read, and refuses what treeAt refuses', async () => {
    const { owner, s, st } = await migrated();
    const narrow = await readOnly(s, owner, ['src/**']);
    expect(
      (await s.migrator.snapshot(narrow, 'main', 2)).entries.map((e) => e.path)
    ).toEqual(['src/lib.rs', 'src/main.rs']);
    for (const version of [-1, 4, 1.5]) {
      await refused(
        s.migrator.snapshot(st.read, 'main', version),
        'not_in_evidence'
      );
    }
    await refused(s.migrator.snapshot(st.edit, 'main', null), 'scope_denied');
    await s.migrator.rollback(st.integrate);
    await refused(s.migrator.snapshot(st.read, 'main', null), 'wrong_state');
  });
});

describe('a credential that leaves paths out', () => {
  test('sees every version without them: names, files, changes and patches', async () => {
    const { owner, s } = await migrated();
    const most = await readOnly(s, owner, ['**'], ['docs/**', 'src/lib.rs']);
    expect((await s.migrator.tree(most, 'main')).map((e) => e.path)).toEqual([
      'src/main.rs',
      'src/util.rs',
    ]);
    expect(
      (await s.migrator.treeAt(most, 'main', 2)).map((e) => e.path)
    ).toEqual(['README.md', 'src/main.rs']);

    const third = await s.migrator.changes(most, 'main', 3);
    expect(third.changed.map((c) => c.path)).toEqual([
      'README.md',
      'src/main.rs',
      'src/util.rs',
    ]);
    expect(third.hidden).toBe(1);

    expect(text(await s.migrator.read(most, 'main', 'src/main.rs'))).toBe(
      'fn main() { run(); }'
    );
    for (const path of ['docs/guide.md', 'src/lib.rs']) {
      await refused(s.migrator.read(most, 'main', path), 'not_in_evidence');
      await refused(
        s.migrator.readAt(most, 'main', 2, path),
        'not_in_evidence'
      );
      await refused(
        s.migrator.patchesAt(most, 'main', 2, [path]),
        'scope_denied'
      );
    }
    expect(
      await s.migrator.patchesAt(most, 'main', 3, ['src/main.rs'])
    ).toHaveLength(1);
  });

  test('facts and patch sizes leave them out too, at the head and at any version', async () => {
    const { owner, s } = await migrated();
    const most = await readOnly(s, owner, ['**'], ['docs/**', 'src/lib.rs']);
    // Facts at an earlier version, including a file the head no longer has.
    expect(await s.migrator.facts(most, 'main', 'README.md', 2)).toEqual(
      fileFacts(new TextEncoder().encode('hello readme'))
    );
    expect(await s.migrator.facts(most, 'main', 'src/main.rs', 2)).toEqual(
      fileFacts(new TextEncoder().encode('fn main() { run() }'))
    );
    await refused(
      s.migrator.facts(most, 'main', 'README.md'),
      'not_in_evidence'
    );
    for (const path of ['docs/guide.md', 'src/lib.rs']) {
      await refused(s.migrator.facts(most, 'main', path), 'not_in_evidence');
      for (const version of [1, 2, 3]) {
        await refused(
          s.migrator.facts(most, 'main', path, version),
          'not_in_evidence'
        );
      }
      await refused(
        s.migrator.patchSizes(most, 'main', 2, [path]),
        'scope_denied'
      );
    }
    // A version the view does not have is refused as treeAt refuses it.
    await refused(
      s.migrator.facts(most, 'main', 'src/main.rs', 4),
      'not_in_evidence'
    );
    const sizes = await s.migrator.patchSizes(most, 'main', 3, [
      'README.md',
      'src/main.rs',
      'src/util.rs',
    ]);
    expect(sizes.every((n) => typeof n === 'number' && n > 0)).toBe(true);
  });

  test('is not an authorization over the whole repository', async () => {
    const { owner, s, st } = await migrated();
    const most = await readOnly(s, owner, ['**'], ['docs/**']);
    await refused(s.migrator.export(most), 'scope_denied');
    expect(typeof (await s.migrator.export(st.read))).toBe('string');
  });
});
