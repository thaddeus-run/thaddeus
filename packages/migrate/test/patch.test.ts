import type { KeyCustody } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';
import { applyPatch } from 'diff';

import {
  changedPaths,
  type FileChange,
  type FilePatch,
  Migrator,
  PATCH_EDIT_BUDGET,
  PATCH_FILES,
  PATCH_TEXT_BYTES,
  patchFor,
  type Source,
  type StoredFilePatch,
  transfer,
  wholeFilePatch,
} from '../src';
import { digest, pad, utf8 } from '../src/codec';
import {
  fileFacts,
  patchFromFacts,
  patchLines,
  patchWork,
  storedPatchFor,
} from '../src/patch';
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
  type Service,
  service,
  type Steps,
  steps,
  storedBytes,
  tenant,
} from './helpers';

const lines = (n: number): string =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');
const MARKER = '\n\\ No newline at end of file\n'.length;

function countedLines(t: string | null) {
  const all = (t ?? '').split('\n');
  const first = all.findIndex((l) => l.startsWith('@@'));
  const hunks = first === -1 ? [] : all.slice(first);
  const starting = (sign: string) =>
    hunks.filter((l) => l.startsWith(sign)).length;
  const additions = starting('+');
  const deletions = starting('-');
  return { additions, deletions, lines: additions + deletions + starting(' ') };
}

function applied(before: string, patch: FilePatch): string | false {
  if (patch.text === null) throw new Error(`${patch.path} has no text`);
  return applyPatch(before, patch.text);
}

describe('patchFor, wholeFilePatch, patchFromFacts, and patchLines', () => {
  test('formats context hunks, add/delete/empty/spaced names, missing newlines, binary/UTF-8 edge cases, and counts lines', () => {
    const ten = lines(10);
    expect(
      patchFor('a.ts', utf8(ten), utf8(ten.replace('line 5\n', 'five\n'))).text
    ).toBe(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -2,7 +2,7 @@\n line 2\n line 3\n line 4\n-line 5\n+five\n line 6\n line 7\n line 8\n'
    );
    expect(patchFor('src/new.ts', null, utf8('a\nb\n'))).toEqual({
      path: 'src/new.ts',
      kind: 'added',
      binary: false,
      text: 'diff --git a/src/new.ts b/src/new.ts\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n',
    });
    expect(patchFor('gone.ts', utf8('only\n'), null).text).toBe(
      'diff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-only\n'
    );
    expect(patchFor('empty', null, new Uint8Array()).text).toBe(
      'diff --git a/empty b/empty\n'
    );
    expect(patchFor('my notes.md', null, utf8('x\n')).text).toBe(
      'diff --git a/my notes.md b/my notes.md\n--- /dev/null\n+++ b/my notes.md\t\n@@ -0,0 +1 @@\n+x\n'
    );

    const noNl = patchFor('a.rs', utf8('a\nb'), utf8('a\nc'));
    expect(noNl.text).toBe(
      'diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n'
    );
    expect(applied('a\nb', noNl)).toBe('a\nc');
    expect(patchFor('a.rs', utf8('a\nb'), utf8('a\nb\n')).text).toContain(
      '-b\n\\ No newline at end of file\n+b\n'
    );

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
    expect(patchFor('logo.png', png, utf8('now text\n'))).toMatchObject({
      kind: 'modified',
      binary: true,
      text: null,
    });
    const late = new Uint8Array(8 * 1024 + 1).fill(0x61);
    late[8 * 1024] = 0;
    expect(patchFor('late.txt', null, late).binary).toBe(false);
    // Two different invalid UTF-8 bytes both decode to U+FFFD, so mark binary.
    expect(
      storedPatchFor(
        'odd.txt',
        new Uint8Array([0x61, 0x80, 0x0a]),
        new Uint8Array([0x61, 0x81, 0x0a])
      )
    ).toEqual({
      path: 'odd.txt',
      kind: 'modified',
      binary: true,
      whole: false,
      text: null,
    });

    // wholeFilePatch agreement, edge encodings, and invalid-kind guard.
    const one = utf8('a\nb\n');
    const two = utf8('c\nd');
    expect(wholeFilePatch('x', 'added', null, one)).toBe(
      patchFor('x', null, one).text!
    );
    expect(wholeFilePatch('x', 'deleted', two, null)).toBe(
      patchFor('x', two, null).text!
    );
    expect(wholeFilePatch('x', 'modified', one, two)).toContain(
      '+d\n\\ No newline at end of file\n'
    );
    expect(
      wholeFilePatch(
        'u.txt',
        'modified',
        new Uint8Array([0x61, 0xe2, 0x82, 0x0a]),
        utf8('crlf\r\nü 😀\n末尾')
      )
    ).toContain('+末尾\n\\ No newline at end of file\n');
    for (const [kind, a, b] of [
      ['added', one, two],
      ['deleted', null, two],
      ['modified', one, null],
    ] as const) {
      expect(() => wholeFilePatch('x', kind, a, b)).toThrow();
    }

    // patchFromFacts settles binary, add/delete, and over-bound changes.
    const tf = (size: number, count: number) => ({
      size,
      binary: false,
      lines: count,
    });
    const half = PATCH_TEXT_BYTES / 2;
    expect(
      patchFromFacts('a', { size: 9, binary: true, lines: 1 }, tf(9, 1))
    ).toMatchObject({
      binary: true,
      whole: false,
    });
    expect(patchFromFacts('a', null, tf(9, 1))).toMatchObject({
      kind: 'added',
      whole: true,
    });
    expect(patchFromFacts('a', tf(half, 10), tf(half + 1, 10))).toMatchObject({
      whole: true,
    });
    expect(patchFromFacts('a', tf(10, 100_000), tf(10, 100_001))).toMatchObject(
      { whole: true }
    );
    expect(patchFromFacts('a', tf(half, 10), tf(half, 10))).toBeNull();
    expect(patchFromFacts('a', tf(10, 100_000), tf(10, 100_000))).toBeNull();

    // patchLines agrees with countedLines without miscounting headers or sign-like text.
    const count = (path: string, old: string | null, now: string | null) => {
      const a = old === null ? null : bytes(old);
      const b = now === null ? null : bytes(now);
      return patchLines(
        storedPatchFor(path, a, b),
        a === null ? null : fileFacts(a),
        b === null ? null : fileFacts(b)
      );
    };
    for (const [path, a, b, exp] of [
      [
        'a.txt',
        ten,
        ten.replace('line 5\n', 'five\n'),
        { additions: 1, deletions: 1, lines: 8 },
      ],
      [
        'signs.txt',
        'keep\n-- gone\n@@ -1 +1 @@\nlast\n',
        'keep\n++ here\n@@ -1 +1 @@\nlast\n',
        { additions: 1, deletions: 1, lines: 5 },
      ],
      ['end.txt', 'a\nb', 'a\nc', { additions: 1, deletions: 1, lines: 3 }],
      [
        'new.txt',
        null,
        'one\ntwo\nthree',
        { additions: 3, deletions: 0, lines: 3 },
      ],
      ['old.txt', 'one\ntwo\n', null, { additions: 0, deletions: 2, lines: 2 }],
      ['empty.txt', null, '', { additions: 0, deletions: 0, lines: 0 }],
    ] as const) {
      expect(count(path, a, b)).toEqual(exp);
      expect(
        countedLines(
          patchFor(
            path,
            a === null ? null : bytes(a),
            b === null ? null : bytes(b)
          ).text
        )
      ).toEqual(exp);
    }
    expect(count('logo.png', 'PNG\u0000one\n', 'PNG\u0000two\n')).toEqual({
      additions: 0,
      deletions: 0,
      lines: 0,
    });
  });

  test('enforces edit cap, shrinking large-file edit cap, PATCH_TEXT_BYTES, and PATCH_TEXT_LINES bounds', () => {
    // Reversed 2,100 lines exceed edit cap and collapse to one whole-file hunk.
    const revBefore = lines(2_100);
    const revAfter = revBefore
      .split(/(?<=\n)/)
      .reverse()
      .join('');
    const revPatch = patchFor('order.txt', utf8(revBefore), utf8(revAfter));
    expect(revPatch.text).toContain('@@ -1,2100 +1,2100 @@\n-line 1\n');
    expect(applied(revBefore, revPatch)).toBe(revAfter);

    // 100,000-line file exercises shrinking edit cap AND PATCH_TEXT_LINES bound.
    const big = lines(100_000);
    const bigBytes = utf8(big);
    const replaced = (every: number) =>
      big.replaceAll(/^line (\d+)$/gm, (l, n: string) =>
        Number(n) % every === 0 ? `edit ${n}` : l
      );
    const within = storedPatchFor('f.txt', bigBytes, utf8(replaced(250)));
    expect(within.whole).toBe(false);
    expect(within.text?.match(/^@@ /gm)).toHaveLength(400);
    const pastCap = storedPatchFor('f.txt', bigBytes, utf8(replaced(160)));
    expect(pastCap).toMatchObject({
      kind: 'modified',
      binary: false,
      whole: true,
      text: null,
    });
    expect(
      storedPatchFor(
        'f.txt',
        bigBytes,
        utf8(`${big.replace('line 7\n', 'seven\n')}extra\n`)
      ).whole
    ).toBe(true);

    // PATCH_TEXT_BYTES exact boundary: 2 MiB + 2 MiB diffs, +1 byte goes whole.
    const side = PATCH_TEXT_BYTES / 2;
    const old = new Uint8Array(side).fill(0x61);
    const now = old.slice();
    now[side - 1] = 0x62;
    expect(storedPatchFor('min.js', old, now).whole).toBe(false);
    const longer = new Uint8Array(side + 1).fill(0x61);
    expect(storedPatchFor('min.js', old, longer).whole).toBe(true);
  });
});

const PAIRS = 13;
const OPENS = 4;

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

async function migrated() {
  const world = await begun();
  const { owner, s, source, token, st } = world;
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  await s.migrator.verify(st.read);
  await s.migrator.cutover(st.integrate, await source.latest());
  return world;
}

class Counting extends MemoryBackend {
  readonly gets: string[] = [];
  override async get(key: string): Promise<Uint8Array | undefined> {
    this.gets.push(key);
    return super.get(key);
  }
}

async function expectStoredPatches(
  s: Service,
  st: Steps,
  source: Source,
  owner: Identity
): Promise<{ text: number; whole: number; binary: number }> {
  const forms = { text: 0, whole: 0, binary: 0 };
  for (const view of source.views) {
    let before: (typeof view.history)[number]['entries'] = [];
    for (const version of view.history) {
      const paths = changedPaths(before, version.entries);
      const side = async (entries: typeof before, path: string) => {
        const entry = entries.find((e) => e.path === path);
        return entry === undefined ? null : source.plaintext(owner, entry);
      };
      const stored = await s.migrator.patchesAt(
        st.read,
        view.view,
        version.version,
        paths
      );
      const sizes = await s.migrator.patchSizes(
        st.read,
        view.view,
        version.version,
        paths
      );
      const stats = await s.migrator.patchStats(
        st.read,
        view.view,
        version.version,
        paths
      );
      for (const [i, path] of paths.entries()) {
        const old = await side(before, path);
        const now = await side(version.entries, path);
        const patch = stored[i] as StoredFilePatch;
        expect(patch).toEqual(storedPatchFor(path, old, now));
        const served = patch.whole
          ? wholeFilePatch(path, patch.kind, old, now)
          : patch.text;
        expect(served).toBe(patchFor(path, old, now).text);
        const sz = Buffer.byteLength(served ?? '', 'utf8');
        const size = sizes[i] as number;
        if (patch.whole) {
          expect(size).toBeGreaterThanOrEqual(sz);
          expect(size).toBeLessThanOrEqual(sz + 2 * MARKER);
        } else {
          expect(size).toBe(sz);
        }
        expect(stats[i]).toEqual({ bytes: size, lines: countedLines(served) });
        forms[patch.binary ? 'binary' : patch.whole ? 'whole' : 'text'] += 1;
      }
      before = version.entries;
    }
  }
  return forms;
}

const patchKey = (view: string, version: number, path: string): string =>
  `trusted/acme/${digest('thaddeus.migrate.name', 'web')}/patch/${digest('thaddeus.migrate.view', view)}/${pad(version)}/${digest('thaddeus.migrate.path', path)}`;

async function migrateInto(
  s: Service,
  owner: Identity,
  name: string,
  history: Record<string, string | null>[]
) {
  const server = keyless(`http://${name.replace('/', '-')}.test`);
  const author = await Author.create(server, owner, name);
  for (const files of history) await author.publish(files);
  const source = await readSource(server, owner, name);
  const token = source.consent(owner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, owner, 'acme', 'web');
  await s.migrator.begin(st.edit, token, source.evidence);
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  return { source, st };
}

describe('patches built during migration', () => {
  test('enforces ownership/scope/completeness, resumes across reopen, byte budget, interrupted seal, and rollback without leaking plaintext', async () => {
    const { owner, delegate, s, source, token, st, files } = await begun();
    await transfer(source, owner, s.migrator, st.edit, token, { limit: 3 });
    await refused(s.migrator.patches(st.read, st.edit, 200), 'incomplete');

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
    await refused(s.migrator.verifyNext(st.read, 7), 'incomplete');

    // Interrupted seal keeps finished pairs, cursor resumes across reopen and 1-byte budget.
    let seals = 0;
    const stopped = new Migrator({
      authority: s.authority,
      custody: {
        seal: (...args: Parameters<KeyCustody['seal']>) => {
          if (++seals > 3) throw new Error('stopped');
          return s.custody.seal(...args);
        },
        open: (...args: Parameters<KeyCustody['open']>) =>
          s.custody.open(...args),
      } as unknown as KeyCustody,
      backend: s.backend,
      now: s.clock.now,
    });
    expect(
      await stopped.patches(st.read, st.edit, 200).then(
        () => {
          throw new Error('expected rejection');
        },
        (err: unknown) => String(err)
      )
    ).toContain('stopped');

    const after = await s.reopen();
    const st2 = await steps(after, owner, 'acme', 'web');
    const tinyBudget = new Migrator({
      authority: after.authority,
      custody: after.custody,
      backend: after.backend,
      now: after.clock.now,
      patchBytes: 1,
    });
    const step1 = await tinyBudget.patches(st2.read, st2.edit, 200);
    const step2 = await tinyBudget.patches(st2.read, st2.edit, 200);
    expect(step1.done).toBe(false);
    expect(step2.built).toBe(step1.built + 1);
    expect(step2.total).toBe(PAIRS);
    expect(await after.migrator.patches(st2.read, st2.edit, 200)).toEqual({
      done: true,
      built: PAIRS,
      total: PAIRS,
    });
    expect(await audited(after, 'plaintext.read')).toBe(OPENS);
    expect(await audited(after, 'plaintext.write')).toBe(files + PAIRS);
    expect(
      contains(await storedBytes(s.backend), bytes('-line 5\n+five\n'))
    ).toBe(false);

    // Rollback withdraws patches; verify refuses until rebuilt.
    await after.migrator.rollback(st2.integrate);
    await after.migrator.begin(st2.edit, token, source.evidence);
    await transfer(source, owner, after.migrator, st2.edit, token);
    expect((await after.migrator.patches(st2.read, st2.edit, 4)).done).toBe(
      false
    );
    expect(
      (await refused(after.migrator.verify(st2.read), 'incomplete')).message
    ).toBe('patches are not built yet');
    await buildPatches(after.migrator, st2);
    await after.migrator.verify(st2.read);
    await after.migrator.cutover(st2.integrate, await source.latest());
    expect(await expectStoredPatches(after, st2, source, owner)).toEqual({
      text: 2,
      whole: 8,
      binary: 3,
    });
  });

  test('slices by work budget regardless of clock and handles text-bound and missing-facts files', async () => {
    expect(patchWork(40_000, 40_000)).toBe(PATCH_EDIT_BUDGET);
    const owner = Identity.create();
    const server = keyless();
    const heavy = await Author.create(server, owner, 'acme/heavy');
    const f40k = lines(40_000);
    await heavy.publish({ 'a.log': f40k, 'b.log': f40k });
    await heavy.publish({
      'a.log': f40k.replace('line 20000\n', 'changed\n'),
      'b.log': f40k.replace('line 20000\n', 'changed\n'),
    });
    const sh = await service();
    await tenant(sh, 'acme', [{ who: owner, repos: ['heavy'] }]);
    const srcH = await readSource(server, owner, 'acme/heavy');
    const tokH = srcH.consent(owner, {
      service: sh.authority.did,
      tenant: 'acme',
      repo: 'heavy',
    });
    const stH = await steps(sh, owner, 'acme', 'heavy');
    await sh.migrator.begin(stH.edit, tokH, srcH.evidence);
    await transfer(srcH, owner, sh.migrator, stH.edit, tokH);
    let at = sh.clock.now();
    const clocked = new Migrator({
      authority: sh.authority,
      custody: sh.custody,
      backend: sh.backend,
      now: () => (at += 60 * 60 * 1000),
    });
    const built: number[] = [];
    for (;;) {
      const p = await clocked.patches(stH.read, stH.edit, PATCH_FILES);
      built.push(p.built);
      if (p.done) break;
    }
    expect(built).toEqual([3, 4]);
    expect(await audited(sh, 'plaintext.read')).toBe(4);

    // Over-bound text files settle whole from facts without opening content; missing facts open once.
    const backend = new Counting();
    const wide = Array.from(
      { length: 5_000 },
      (_, i) => `${String(i).padStart(10, '0')}${'w'.repeat(489)}\n`
    ).join('');
    const many = 'x\n'.repeat(110_000);
    const web = await Author.create(server, owner, 'acme/web');
    await web.publish({
      'big.log': wide,
      'many.log': many,
      'small.txt': lines(10),
    });
    await web.publish({
      'big.log': wide.replace('0000000007', 'seven00007'),
      'many.log': `y\n${many.slice(2)}`,
      'small.txt': lines(10).replace('line 5\n', 'five\n'),
    });
    const sb = await service({ backend });
    await tenant(sb, 'acme', [{ who: owner, repos: ['web'] }]);
    const srcB = await readSource(server, owner, 'acme/web');
    const tokB = srcB.consent(owner, {
      service: sb.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const stB = await steps(sb, owner, 'acme', 'web');
    await sb.migrator.begin(stB.edit, tokB, srcB.evidence);
    await transfer(srcB, owner, sb.migrator, stB.edit, tokB);
    backend.gets.length = 0;
    await buildPatches(sb.migrator, stB);
    expect(await audited(sb, 'plaintext.read')).toBe(2);
    expect(backend.gets.filter((k) => k.includes('/content/'))).toHaveLength(2);
    await sb.migrator.verify(stB.read);
    await sb.migrator.cutover(stB.integrate, await srcB.latest());
    expect(await expectStoredPatches(sb, stB, srcB, owner)).toEqual({
      text: 1,
      whole: 5,
      binary: 0,
    });

    // Legacy files without content-facts fall back to opening each side once.
    await sb.migrator.rollback(stB.integrate);
    await sb.migrator.begin(stB.edit, tokB, srcB.evidence);
    await transfer(srcB, owner, sb.migrator, stB.edit, tokB);
    for (const k of await sb.backend.list('trusted/acme/')) {
      if (k.includes('/content-facts/')) await sb.backend.delete(k);
    }
    const beforeFallback = await audited(sb, 'plaintext.read');
    await buildPatches(sb.migrator, stB);
    expect((await audited(sb, 'plaintext.read')) - beforeFallback).toBe(11);
  }, 30_000);
});

describe('reading, seeding, counting, and verifying stored patches', () => {
  test('enforces grants on patchesAt/patchSizes/patchStats, seedPatches rules, and countPatchLines slicing and legacy fallbacks', async () => {
    const { owner, s, st } = await migrated();
    const narrow = await readOnly(s, owner, ['src/**']);
    const readsBefore = await audited(s, 'plaintext.read');

    const [mainPatch] = await s.migrator.patchesAt(narrow, 'main', 3, [
      'src/main.rs',
    ]);
    expect(mainPatch?.text).toContain('+fn main() { run(); }\n');
    expect(await audited(s, 'plaintext.read')).toBe(readsBefore + 1);
    for (const p of [['src/main.rs', 'README.md'], ['README.md']]) {
      await refused(s.migrator.patchesAt(narrow, 'main', 3, p), 'scope_denied');
      await refused(
        s.migrator.patchSizes(narrow, 'main', 3, p),
        'scope_denied'
      );
      await refused(
        s.migrator.patchStats(narrow, 'main', 3, p),
        'scope_denied'
      );
    }
    await refused(
      s.migrator.patchesAt(narrow, 'main', 9, []),
      'not_in_evidence'
    );
    expect(await audited(s, 'plaintext.read')).toBe(readsBefore + 1);

    // Capture unseeded patchStats before seedPatches alters docs/guide.md.
    const paths = ['docs/guide.md', 'img/logo.png', 'src/lib.rs'];
    const origStats = await s.migrator.patchStats(st.read, 'main', 2, paths);

    // seedPatches requires testHooks, edit scope, and non-whole input.
    const rewrite = (n: number) => (change: FileChange) => ({
      before: change.before === null ? null : utf8(lines(n)),
      after: change.after === null ? null : utf8(lines(n).replaceAll('l', 'L')),
    });
    await refused(
      s.migrator.seedPatches(
        st.edit,
        'main',
        2,
        { offset: 0, limit: 1 },
        rewrite(3)
      ),
      'scope_denied'
    );
    const seeding = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      testHooks: true,
    });
    await refused(
      seeding.seedPatches(
        st.read,
        'main',
        2,
        { offset: 0, limit: 1 },
        rewrite(3)
      ),
      'scope_denied'
    );
    await refused(
      seeding.seedPatches(
        st.edit,
        'main',
        2,
        { offset: 1, limit: 2 },
        rewrite(3)
      ),
      'malformed'
    );
    await refused(
      seeding.seedPatches(
        st.edit,
        'main',
        2,
        { offset: 0, limit: 1 },
        rewrite(2_100)
      ),
      'malformed'
    );
    expect(
      await seeding.seedPatches(
        st.edit,
        'main',
        2,
        { offset: 0, limit: 1 },
        rewrite(3)
      )
    ).toEqual({ seeded: 1, total: 3 });

    // countPatchLines backfills missing lines, missing size records, missing patches, and missing facts.
    const sizeKey = (path: string) =>
      patchKey('main', 2, path).replace('/patch/', '/patch-size/');
    const builtStats = await s.migrator.patchStats(st.read, 'main', 2, paths);
    const forgetLines = async () => {
      for (const path of paths) {
        const raw = decodeRecord(
          (await s.backend.get(sizeKey(path)))!
        ) as Record<string, unknown>;
        const { additions: _a, deletions: _d, lines: _l, ...sized } = raw;
        await s.backend.put(sizeKey(path), encodeRecord(sized));
      }
    };
    const count = (limit: { patches: number; bytes: number }) =>
      s.migrator.countPatchLines(st.read, 'main', 2, paths, limit);

    await forgetLines();
    expect(
      (await s.migrator.patchStats(st.read, 'main', 2, paths)).map(
        (p) => p?.lines
      )
    ).toEqual([null, null, null]);
    expect(await count({ patches: 1, bytes: 1024 * 1024 })).toEqual({
      counted: 1,
      left: 2,
    });
    expect(await count({ patches: 10, bytes: 1024 * 1024 })).toEqual({
      counted: 2,
      left: 0,
    });
    expect(await s.migrator.patchStats(st.read, 'main', 2, paths)).toEqual(
      builtStats
    );
    expect(await count({ patches: 10, bytes: 1024 * 1024 })).toEqual({
      counted: 0,
      left: 0,
    });

    // Legacy without size, patch, or content-facts records recomputes from original content.
    const origLinesOnly = origStats.map((p) => ({
      bytes: null,
      lines: p?.lines ?? null,
    }));
    for (const path of paths) {
      await s.backend.delete(sizeKey(path));
      await s.backend.delete(patchKey('main', 2, path));
    }
    for (const k of await s.backend.list('trusted/acme/')) {
      if (k.includes('/content-facts/')) await s.backend.delete(k);
    }
    expect(await count({ patches: 10, bytes: 1 })).toEqual({
      counted: 1,
      left: 2,
    });
    expect(await count({ patches: 10, bytes: 1024 * 1024 })).toEqual({
      counted: 2,
      left: 0,
    });
    expect(await s.migrator.patchStats(st.read, 'main', 2, paths)).toEqual(
      origLinesOnly
    );
    expect(await s.migrator.patchesAt(st.read, 'main', 2, paths)).toEqual([
      null,
      null,
      null,
    ]);
    await refused(
      s.migrator.countPatchLines(narrow, 'main', 2, ['docs/guide.md'], {
        patches: 1,
        bytes: 1024,
      }),
      'scope_denied'
    );
    await refused(count({ patches: 0, bytes: 1024 }), 'malformed');
  });

  test('refuses patches moved across version/view or size-tampered, and hides stale patches from other revisions or prior trees', async () => {
    const { s, st } = await migrated();
    const guide = (await s.backend.get(patchKey('main', 2, 'docs/guide.md')))!;
    const relMain = (await s.backend.get(
      patchKey('release', 0, 'src/main.rs')
    ))!;
    const lib = (await s.backend.get(patchKey('main', 2, 'src/lib.rs')))!;
    await s.backend.put(patchKey('main', 3, 'docs/guide.md'), guide);
    await s.backend.put(patchKey('main', 3, 'src/main.rs'), relMain);
    for (const p of ['docs/guide.md', 'src/main.rs']) {
      await refused(
        s.migrator.patchesAt(st.read, 'main', 3, [p]),
        'invalid_evidence'
      );
    }
    await s.backend.put(
      patchKey('main', 2, 'src/lib.rs'),
      encodeRecord({
        ...(decodeRecord(lib) as Record<string, unknown>),
        after: 1,
      })
    );
    await refused(
      s.migrator.patchesAt(st.read, 'main', 2, ['src/lib.rs']),
      'invalid_evidence'
    );

    const sizeKey = patchKey('main', 2, 'docs/guide.md').replace(
      '/patch/',
      '/patch-size/'
    );
    const szRec = decodeRecord((await s.backend.get(sizeKey))!) as Record<
      string,
      unknown
    >;
    await s.backend.put(
      sizeKey,
      encodeRecord({ ...szRec, previous: 'another' })
    );
    expect(
      await s.migrator.patchSizes(st.read, 'main', 2, ['docs/guide.md'])
    ).toEqual([null]);

    // Stale patch from another revision OR same revision with different previous tree returns null.
    const owner = Identity.create();
    const s2 = await service();
    await tenant(s2, 'acme', [{ who: owner, repos: ['web'] }]);
    const changed = lines(10).replace('line 5\n', 'five\n');
    const first = await migrateInto(s2, owner, 'acme/one', [
      { 'docs/guide.md': lines(10) },
      { 'docs/guide.md': changed },
    ]);
    const stale = (await s2.backend.get(patchKey('main', 2, 'docs/guide.md')))!;
    await s2.migrator.rollback(first.st.integrate);

    const second = await migrateInto(s2, owner, 'acme/two', [
      { 'docs/guide.md': changed, 'old.txt': 'old\n' },
      { 'old.txt': null },
    ]);
    await s2.migrator.verify(second.st.read);
    await s2.migrator.cutover(
      second.st.integrate,
      await second.source.latest()
    );
    await s2.backend.put(patchKey('main', 2, 'docs/guide.md'), stale);
    expect(
      await s2.migrator.patchesAt(second.st.read, 'main', 2, ['docs/guide.md'])
    ).toEqual([null]);
  });
});
