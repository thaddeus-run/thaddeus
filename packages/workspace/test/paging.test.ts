import { Identity } from '@thaddeus.run/identity';
import { beforeAll, describe, expect, test } from 'bun:test';

import type { PageCursor, QueryCursor } from '../src';
import {
  bytes,
  editor,
  type Holder,
  holder,
  migrated,
  refused,
  type Service,
  service,
} from './helpers';

// A repository whose paths sort as below, served by a process whose
// listing pages look at three paths each, so a page ends inside the run of
// paths a member may not read. The number is each path's place in the base.
const FILES: Readonly<Record<string, string>> = {
  'a/1.txt': 'hit a1\n', // 0
  'a/2.txt': 'hit a2\n', // 1
  'a/3.txt': 'hit a3\n', // 2
  'a/4.txt': 'hit a4\n', // 3
  'a/5.txt': 'hit a5\n', // 4
  'pub/1.txt': 'hit p1\n', // 5
  'pub/2.txt': 'hit p2\n', // 6
  'z/1.txt': 'hit z1\n', // 7
  'z/2.txt': 'hit z2\n', // 8
};

let s: Service;
let alice: Holder;
let bob: Holder;
let retries = 0;
const retry = (): string => `retry-${retries++}`;

beforeAll(async () => {
  s = await service({ pageInspect: 3 });
  const a = Identity.create();
  const b = Identity.create();
  await migrated(
    s,
    [
      { who: a, grants: editor() },
      { who: b, grants: editor() },
    ],
    [FILES]
  );
  alice = await holder(s, a);
  bob = await holder(s, b);
});

// A workspace of alice's that bob reads under `pub/` only.
async function shared(): Promise<string> {
  const ws = await s.workspaces.create(await alice.can('edit'), {
    retry: retry(),
  });
  await s.workspaces.share(await alice.can('edit'), ws.id, {
    expectedVersion: 0,
    members: [{ did: bob.who.did, scopes: ['read'], paths: ['pub/**'] }],
  });
  return ws.id;
}

// Alice writes `files`. The workspace is shared, so the write says which
// sequence it was made at.
const write = async (
  workspace: string,
  files: Record<string, string>
): Promise<void> => {
  const { seq } = await s.workspaces.get(await alice.can('read'), workspace);
  await s.workspaces.write(await alice.can('edit'), workspace, {
    retry: retry(),
    expect: { seq },
    edits: Object.entries(files).map(([path, text]) => ({
      kind: 'write' as const,
      path,
      bytes: bytes(text),
    })),
  });
};

// Every page of bob's file listing, with the cursor each page named.
async function listed(workspace: string) {
  const pages: { paths: string[]; next: PageCursor | null }[] = [];
  let after: PageCursor | undefined;
  for (;;) {
    const page = await s.workspaces.files(await bob.can('read'), workspace, {
      ...(after === undefined ? {} : { after }),
    });
    pages.push({ paths: page.entries.map((e) => e.path), next: page.next });
    if (page.next === null) return pages;
    after = page.next;
    if (pages.length > 20) throw new Error('the listing does not end');
  }
}

describe('a page that ends at a path the caller may not read', () => {
  test('a file listing names the path’s place in the base, never the path', async () => {
    const ws = await shared();
    const pages = await listed(ws);
    expect(pages).toEqual([
      // a/1, a/2 and a/3 were looked at; the next page starts after a/3.
      { paths: [], next: { position: 2 } },
      // a/4, a/5 and pub/1: the page ends at a path bob reads.
      { paths: ['pub/1.txt'], next: 'pub/1.txt' },
      // pub/2, z/1 and z/2, the last file.
      { paths: ['pub/2.txt'], next: null },
    ]);
    expect(JSON.stringify(pages)).not.toMatch(/a\/|z\//);
    // The owner reads every path, so her cursors are paths.
    const hers = await s.workspaces.files(await alice.can('read'), ws);
    expect(hers.entries.map((e) => e.path)).toEqual([
      'a/1.txt',
      'a/2.txt',
      'a/3.txt',
    ]);
    expect(hers.next).toBe('a/3.txt');
  });

  test('a page goes on past a hidden path only the workspace holds, which has no place in the base', async () => {
    const ws = await shared();
    // Each sorts right where a page of three would end: after a/2, after
    // a/5 and after the last base path.
    await write(ws, {
      'a/2x.txt': 'hit new\n',
      'o/new.txt': 'hit new\n',
      'zz/last.txt': 'hit new\n',
    });
    const pages = await listed(ws);
    expect(pages).toEqual([
      // a/1, a/2, a/2x: no place to name, so on to a/3.
      { paths: [], next: { position: 2 } },
      // a/4, a/5, o/new: on to pub/1, which bob reads.
      { paths: ['pub/1.txt'], next: 'pub/1.txt' },
      // pub/2, z/1, z/2: a base path, with zz/last still to come.
      { paths: ['pub/2.txt'], next: { position: 8 } },
      // zz/last is hidden and the last file.
      { paths: [], next: null },
    ]);
    expect(JSON.stringify(pages)).not.toMatch(/a\/|o\/|z\/|zz\//);
  });

  test('a search names the place too, and finds every line the caller may read', async () => {
    const ws = await shared();
    await write(ws, { 'a/2x.txt': 'hit new\n' });
    const found: string[] = [];
    const cursors: (QueryCursor | null)[] = [];
    let after: QueryCursor | undefined;
    for (;;) {
      const page = await s.workspaces.query(await bob.can('read'), ws, {
        text: 'hit',
        ...(after === undefined ? {} : { after }),
      });
      found.push(...page.matches.map((m) => `${m.path}: ${m.text}`));
      cursors.push(page.next);
      if (page.next === null) break;
      after = page.next;
      if (cursors.length > 20) throw new Error('the search does not end');
    }
    expect(found).toEqual(['pub/1.txt: hit p1', 'pub/2.txt: hit p2']);
    expect(cursors).toEqual([{ position: 2 }, { path: 'pub/1.txt' }, null]);
  });

  test('the changes of a workspace are looked at a page at a time too', async () => {
    const ws = await shared();
    await write(ws, {
      'a/1.txt': 'changed\n',
      'a/2.txt': 'changed\n',
      'a/2x.txt': 'new\n',
      'a/3.txt': 'changed\n',
      'a/4.txt': 'changed\n',
      'pub/1.txt': 'changed\n',
      'z/1.txt': 'changed\n',
    });
    const pages: unknown[] = [];
    let after: PageCursor | undefined;
    for (;;) {
      const page = await s.workspaces.changes(await bob.can('read'), ws, {
        ...(after === undefined ? {} : { after }),
      });
      pages.push({
        paths: page.changes.map((c) => c.path),
        hidden: page.hidden,
        next: page.next,
      });
      if (page.next === null) break;
      after = page.next;
      if (pages.length > 20) throw new Error('the listing does not end');
    }
    expect(pages).toEqual([
      // a/1, a/2, a/2x: no place to name, so on to a/3.
      { paths: [], hidden: 4, next: { position: 2 } },
      // a/4, pub/1 and z/1, the last changed path.
      { paths: ['pub/1.txt'], hidden: 2, next: null },
    ]);
    expect(JSON.stringify(pages)).not.toMatch(/a\/|z\//);
  });

  test('a place the base does not have is refused', async () => {
    const ws = await shared();
    for (const after of [{ position: 9 }, { position: 1e9 }]) {
      await refused(
        s.workspaces.files(await bob.can('read'), ws, { after }),
        'malformed'
      );
      await refused(
        s.workspaces.changes(await bob.can('read'), ws, { after }),
        'malformed'
      );
      await refused(
        s.workspaces.query(await bob.can('read'), ws, { text: 'hit', after }),
        'malformed'
      );
    }
    for (const after of [{ position: -1 }, { position: 1.5 }, {}, 7]) {
      await refused(
        s.workspaces.files(await bob.can('read'), ws, {
          after: after as never,
        }),
        'malformed'
      );
    }
  });
});
