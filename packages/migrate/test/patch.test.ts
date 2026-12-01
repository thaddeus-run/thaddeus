import { Identity } from '@thaddeus.run/identity';
import { describe, expect, test } from 'bun:test';
import { applyPatch } from 'diff';

import {
  changedPaths,
  type FilePatch,
  Migrator,
  PATCH_BYTES,
  PATCH_FILES,
  PATCH_MAX_EDIT_LENGTH,
  patchFor,
  transfer,
} from '../src';
import { utf8 } from '../src/codec';
import {
  audited,
  Author,
  buildPatches,
  bytes,
  contains,
  keyless,
  readOnly,
  readSource,
  refused,
  service,
  steps,
  storedBytes,
  tenant,
  text,
} from './helpers';

// `n` lines, "line 1" to "line n", each ending in a newline.
const lines = (n: number): string =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');

// The text a patch turns `before` into, as jsdiff applies it.
function applied(before: string, patch: FilePatch): string | false {
  if (patch.text === null) throw new Error(`${patch.path} has no text`);
  return applyPatch(before, patch.text);
}

describe('patchFor', () => {
  test('patchFor writes one hunk with three lines of context', () => {
    const before = lines(10),
      after = lines(10).replace('line 5\n', 'five\n');
    expect(patchFor('a.ts', utf8(before), utf8(after)).text).toBe(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -2,7 +2,7 @@\n line 2\n line 3\n line 4\n-line 5\n+five\n line 6\n line 7\n line 8\n'
    );
  });

  test('a full rewrite of 100,000 lines becomes one deletion and one addition within 1 s', () => {
    const before = lines(100_000);
    const after = before.replaceAll('line', 'other');
    const started = performance.now();
    const patch = patchFor('big.txt', utf8(before), utf8(after));
    const elapsed = performance.now() - started;

    const minus = before.replaceAll(/^/gm, '-').slice(0, -1);
    const plus = after.replaceAll(/^/gm, '+').slice(0, -1);
    expect(patch).toEqual({
      path: 'big.txt',
      kind: 'modified',
      binary: false,
      text: `diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -1,100000 +1,100000 @@\n${minus}${plus}`,
    });
    expect(elapsed).toBeLessThan(1_000);
    expect(applied(before, patch)).toBe(after);
  });

  test('a change past the edit cap that shares every line is one deletion and one addition too', () => {
    // Reversed, 2,100 distinct lines need 4,198 edits: past the cap, though
    // both sides hold the same lines.
    const before = lines(2_100);
    const after = before
      .split(/(?<=\n)/)
      .reverse()
      .join('');
    const patch = patchFor('order.txt', utf8(before), utf8(after));
    expect(patch.text?.split('\n').slice(0, 5)).toEqual([
      'diff --git a/order.txt b/order.txt',
      '--- a/order.txt',
      '+++ b/order.txt',
      '@@ -1,2100 +1,2100 @@',
      '-line 1',
    ]);
    expect(patch.text?.split('\n')[2_103]).toBe('-line 2100');
    expect(patch.text?.split('\n')[2_104]).toBe('+line 2100');
    expect(applied(before, patch)).toBe(after);
  });

  test('an added file diffs against /dev/null', () => {
    expect(patchFor('src/new.ts', null, utf8('a\nb\n'))).toEqual({
      path: 'src/new.ts',
      kind: 'added',
      binary: false,
      text: 'diff --git a/src/new.ts b/src/new.ts\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n',
    });
    expect(patchFor('gone.ts', utf8('only\n'), null)).toEqual({
      path: 'gone.ts',
      kind: 'deleted',
      binary: false,
      text: 'diff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-only\n',
    });
    // An empty file has no hunks, so git writes no file headers either.
    expect(patchFor('empty', null, new Uint8Array()).text).toBe(
      'diff --git a/empty b/empty\n'
    );
    // A name with a space ends with a tab, as git writes it.
    expect(patchFor('my notes.md', null, utf8('x\n')).text).toBe(
      'diff --git a/my notes.md b/my notes.md\n--- /dev/null\n+++ b/my notes.md\t\n@@ -0,0 +1 @@\n+x\n'
    );
  });

  test('a file without a final newline is marked as git marks it', () => {
    const patch = patchFor('a.rs', utf8('a\nb'), utf8('a\nc'));
    expect(patch.text).toBe(
      'diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n'
    );
    expect(applied('a\nb', patch)).toBe('a\nc');
    // Only adding the final newline is a change of the last line.
    expect(patchFor('a.rs', utf8('a\nb'), utf8('a\nb\n')).text).toBe(
      'diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n'
    );
    expect(patchFor('one', null, utf8('x')).text).toBe(
      'diff --git a/one b/one\n--- /dev/null\n+++ b/one\n@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n'
    );
    // Past the edit cap, the whole-file hunk keeps the marker.
    const before = lines(5_000).slice(0, -1);
    const after = before.replaceAll('line', 'row');
    const whole = patchFor('w.txt', utf8(before), utf8(after));
    expect(
      whole.text?.endsWith('+row 5000\n\\ No newline at end of file\n')
    ).toBe(true);
    expect(whole.text).toContain(
      '-line 5000\n\\ No newline at end of file\n+row 1\n'
    );
    expect(applied(before, whole)).toBe(after);
  });

  test('a binary file has no text', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
    expect(patchFor('logo.png', png, utf8('now text\n'))).toEqual({
      path: 'logo.png',
      kind: 'modified',
      binary: true,
      text: null,
    });
    expect(patchFor('logo.png', null, png)).toEqual({
      path: 'logo.png',
      kind: 'added',
      binary: true,
      text: null,
    });
    // A NUL byte after the first 8 KiB leaves a file text.
    const late = new Uint8Array(8 * 1024 + 1).fill(0x61);
    late[8 * 1024] = 0;
    expect(patchFor('late.txt', null, late).binary).toBe(false);
  });

  test('the patch limits are the numbers the hub bounds requests with', () => {
    expect(PATCH_MAX_EDIT_LENGTH).toBe(4_000);
    expect(PATCH_FILES).toBe(200);
    expect(PATCH_BYTES).toBe(64 * 1024 * 1024);
  });
});

// A keyless repository with text and binary files, read for migration, and
// a service that has accepted its consent. Its (version, path) pairs:
//   main 0     the empty tree createRepo signs: none
//   main 1     adds README.md, docs/guide.md, img/logo.png, src/main.rs
//   main 2     changes docs/guide.md and img/logo.png, adds src/lib.rs
//   main 3     deletes README.md, changes src/main.rs
//   release 0  main 3's four files, added
// 13 pairs, three of them img/logo.png, which is binary. Building them all
// opens 16 sides and seals 10 patches.
const PAIRS = 13;
const OPENS = 16;
const SEALS = 10;

async function begun() {
  const owner = Identity.create();
  const delegate = Identity.create();
  const server = keyless();
  const web = await Author.create(server, owner, 'acme/web');
  await web.publish({
    'README.md': 'hello readme\n',
    'docs/guide.md': lines(10),
    'img/logo.png': 'PNG\u0000one',
    'src/main.rs': 'fn main() {}\n',
  });
  await web.publish({
    'docs/guide.md': lines(10).replace('line 5\n', 'five\n'),
    'img/logo.png': 'PNG\u0000two',
    'src/lib.rs': 'pub fn run() {}',
  });
  await web.publish({
    'README.md': null,
    'src/main.rs': 'fn main() { run(); }\n',
  });
  await web.client.createView('acme/web', web.repo, 'release', [
    ...web.repo.log.heads('main'),
  ]);
  const s = await service();
  await tenant(s, 'acme', [
    { who: owner, repos: ['web', 'api'] },
    { who: delegate, repos: ['web'] },
  ]);
  const source = await readSource(server, owner, 'acme/web');
  const token = source.consent(owner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, owner, 'acme', 'web');
  const { files } = await s.migrator.begin(st.edit, token, source.evidence);
  return { owner, delegate, s, source, token, st, files };
}

// `begun`, with every file uploaded, every patch built, verified and cut
// over.
async function migrated() {
  const world = await begun();
  const { owner, s, source, token, st } = world;
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  await s.migrator.verify(st.read);
  await s.migrator.cutover(st.integrate, await source.latest());
  return world;
}

describe('patches built during migration', () => {
  test('patches builds one sealed patch per changed file per version', async () => {
    const { owner, s, source, token, st, files } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    expect(await audited(s, 'plaintext.write')).toBe(files);
    expect(await audited(s, 'plaintext.read')).toBe(0);

    expect(await s.migrator.patches(st.read, st.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    // Custody recorded every side it opened and every patch it sealed.
    expect(await audited(s, 'plaintext.read')).toBe(OPENS);
    expect(await audited(s, 'plaintext.write')).toBe(files + SEALS);
    const keys = (await s.backend.list('trusted/acme/')).filter((k) =>
      k.includes('/patch/')
    );
    expect(keys).toHaveLength(PAIRS);
    // No stored byte holds a patch's text.
    expect(
      contains(await storedBytes(s.backend), bytes('-line 5\n+five\n'))
    ).toBe(false);

    await s.migrator.verify(st.read);
    await s.migrator.cutover(st.integrate, await source.latest());
    expect(
      await s.migrator.patchesAt(st.read, 'main', 2, [
        'docs/guide.md',
        'img/logo.png',
        'src/lib.rs',
        'src/main.rs',
      ])
    ).toEqual([
      {
        path: 'docs/guide.md',
        kind: 'modified',
        binary: false,
        text: 'diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -2,7 +2,7 @@\n line 2\n line 3\n line 4\n-line 5\n+five\n line 6\n line 7\n line 8\n',
      },
      { path: 'img/logo.png', kind: 'modified', binary: true, text: null },
      {
        path: 'src/lib.rs',
        kind: 'added',
        binary: false,
        text: 'diff --git a/src/lib.rs b/src/lib.rs\n--- /dev/null\n+++ b/src/lib.rs\n@@ -0,0 +1 @@\n+pub fn run() {}\n\\ No newline at end of file\n',
      },
      // src/main.rs did not change in version 2.
      null,
    ]);

    // Every stored patch is the one patchFor makes from the owner's files.
    for (const view of source.views) {
      let before: (typeof view.history)[number]['entries'] = [];
      for (const version of view.history) {
        const paths = changedPaths(before, version.entries);
        const side = async (
          entries: typeof before,
          path: string
        ): Promise<Uint8Array | null> => {
          const entry = entries.find((e) => e.path === path);
          return entry === undefined ? null : source.plaintext(owner, entry);
        };
        const expected: FilePatch[] = [];
        for (const path of paths) {
          expected.push(
            patchFor(
              path,
              await side(before, path),
              await side(version.entries, path)
            )
          );
        }
        expect(
          await s.migrator.patchesAt(st.read, view.view, version.version, paths)
        ).toEqual(expected);
        before = version.entries;
      }
    }
  });

  test('patches resumes from its cursor', async () => {
    const { owner, s, source, token, st, files } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    expect(await s.migrator.patches(st.read, st.edit, 2)).toEqual({
      done: false,
      built: 2,
      total: PAIRS,
    });
    expect(await s.migrator.patches(st.read, st.edit, 3)).toEqual({
      done: false,
      built: 5,
      total: PAIRS,
    });

    // A new process carries on after the five already built.
    const after = await s.reopen();
    const st2 = await steps(after, owner, 'acme', 'web');
    expect(await after.migrator.patches(st2.read, st2.edit, 4)).toEqual({
      done: false,
      built: 9,
      total: PAIRS,
    });
    expect(await after.migrator.patches(st2.read, st2.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    // Each pair was built once.
    expect(await audited(after, 'plaintext.read')).toBe(OPENS);
    expect(await audited(after, 'plaintext.write')).toBe(files + SEALS);

    // Once done, a call builds nothing more.
    expect(await after.migrator.patches(st2.read, st2.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    expect(await audited(after, 'plaintext.read')).toBe(OPENS);
  });

  test('a patches slice stops after its byte budget and builds at least one pair', async () => {
    const { owner, s, source, token, st } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    const tiny = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      patchBytes: 1,
    });
    for (let built = 1; built < PAIRS; built++) {
      expect(await tiny.patches(st.read, st.edit, 200)).toEqual({
        done: false,
        built,
        total: PAIRS,
      });
    }
    expect(await tiny.patches(st.read, st.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    expect(await audited(s, 'plaintext.read')).toBe(OPENS);
  });

  test("patches needs the owner's read and edit authorizations for one repository", async () => {
    const { owner, delegate, s, source, token, st } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token);
    const theirs = await steps(s, delegate, 'acme', 'web');
    const api = await steps(s, owner, 'acme', 'api');
    const narrow = await readOnly(s, owner, ['src/**']);

    await refused(s.migrator.patches(st.edit, st.edit, 5), 'scope_denied');
    await refused(s.migrator.patches(st.read, st.read, 5), 'scope_denied');
    await refused(s.migrator.patches(narrow, st.edit, 5), 'scope_denied');
    await refused(s.migrator.patches(theirs.read, st.edit, 5), 'not_owner');
    await refused(s.migrator.patches(st.read, theirs.edit, 5), 'not_owner');
    await refused(s.migrator.patches(api.read, st.edit, 5), 'wrong_target');
    await refused(s.migrator.patches(st.read, st.edit, 0), 'malformed');
    await refused(s.migrator.patches(st.read, st.edit, 1.5), 'malformed');
    // Nothing was opened or sealed.
    expect(await audited(s, 'plaintext.read')).toBe(0);
    expect(
      (await s.backend.list('trusted/acme/')).filter((k) =>
        k.includes('/patch/')
      )
    ).toEqual([]);
  });

  test('verify refuses until patches are done', async () => {
    const { owner, s, source, token, st, files } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token, { limit: 3 });
    // Patches open both sides, so they wait for every upload. The pairs
    // built before the first missing file are kept.
    await refused(s.migrator.patches(st.read, st.edit, 200), 'incomplete');

    await transfer(source, owner, s.migrator, st.edit, token);
    let error = await refused(s.migrator.verifyNext(st.read, 7), 'incomplete');
    expect(error.message).toBe('patches are not built yet');
    expect(await s.migrator.patches(st.read, st.edit, 200)).toMatchObject({
      done: true,
    });
    expect(await audited(s, 'plaintext.write')).toBe(files + SEALS);

    // A rollback withdraws the patches, so the same consent builds them again.
    await s.migrator.rollback(st.integrate);
    await s.migrator.begin(st.edit, token, source.evidence);
    await transfer(source, owner, s.migrator, st.edit, token);
    expect(await s.migrator.patches(st.read, st.edit, 4)).toEqual({
      done: false,
      built: 4,
      total: PAIRS,
    });
    error = await refused(s.migrator.verify(st.read), 'incomplete');
    expect(error.message).toBe('patches are not built yet');
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');

    await buildPatches(s.migrator, st);
    expect((await s.migrator.verify(st.read)).files).toBe(files);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('verified');
  });
});

describe('reading stored patches', () => {
  test('patchesAt refuses a path outside the read grant', async () => {
    const { owner, s } = await migrated();
    const narrow = await readOnly(s, owner, ['src/**']);
    const reads = await audited(s, 'plaintext.read');

    const [main] = await s.migrator.patchesAt(narrow, 'main', 3, [
      'src/main.rs',
    ]);
    expect(main?.text).toBe(
      'diff --git a/src/main.rs b/src/main.rs\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-fn main() {}\n+fn main() { run(); }\n'
    );
    expect(await audited(s, 'plaintext.read')).toBe(reads + 1);

    // README.md changed in version 3 too, but this grant cannot read it: the
    // call is refused before anything is opened, not answered without it.
    for (const paths of [
      ['src/main.rs', 'README.md'],
      ['README.md'],
      ['docs/never-there.md'],
    ]) {
      await refused(
        s.migrator.patchesAt(narrow, 'main', 3, paths),
        'scope_denied'
      );
    }
    expect(await audited(s, 'plaintext.read')).toBe(reads + 1);
    await refused(
      s.migrator.patchesAt(narrow, 'main', 9, []),
      'not_in_evidence'
    );
  });

  test('patchesAt answers null for a version migrated without patches', async () => {
    const { s, st } = await migrated();
    // A repository migrated before patches were built has none stored.
    for (const key of await s.backend.list('trusted/acme/')) {
      if (key.includes('/patch/')) await s.backend.delete(key);
    }
    expect(
      await s.migrator.patchesAt(st.read, 'main', 3, [
        'README.md',
        'src/main.rs',
      ])
    ).toEqual([null, null]);
    expect(
      text(await s.migrator.readAt(st.read, 'main', 3, 'src/main.rs'))
    ).toBe('fn main() { run(); }\n');
  });
});
