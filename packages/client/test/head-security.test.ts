import { Identity, ready } from '@thaddeus.run/identity';
import {
  encodeHeadRecord,
  type HeadFields,
  type HeadRecord,
  signHead,
  signOp,
} from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { Platform } from '@thaddeus.run/platform';
import { encodeBundle } from '@thaddeus.run/server';
import { beforeAll, describe, expect, test } from 'bun:test';

import { Client } from '../src/client';

beforeAll(ready);

const mkHead = (owner: Identity, over: Partial<HeadFields> = {}) =>
  signHead(
    { repo: 'r', view: 'main', version: 0, previous: null, heads: [], ...over },
    owner
  );

const mkOp = (
  author: Identity,
  path: string,
  parents: string[] = [],
  lamport = 0
) =>
  signOp(
    { path, parents, lamport, at: '2026-07-13T00:00:00.000Z', payload: null },
    author
  );

function pullBody(
  chain: readonly HeadRecord[],
  ops: Parameters<typeof encodeBundle>[0] = []
): Record<string, unknown> {
  return {
    view: 'main',
    head: encodeHeadRecord(chain.at(-1)!),
    chain: chain.map(encodeHeadRecord),
    ...encodeBundle(ops, [], []),
  };
}

const jsonFetch = (body: () => unknown) => () =>
  Promise.resolve(Response.json(body()));

async function failMsg(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error('expected rejection');
}

describe('Client signed-head security', () => {
  test('validates malformed entries, expectedOwner, repo scope, and durable TOFU pinning', async () => {
    const owner = Identity.create();
    const other = Identity.create();
    const badList = new Client(
      'http://t',
      owner,
      jsonFetch(() => ({ views: { main: {} }, nextCursor: null }))
    );
    expect(await failMsg(badList.listViewsPage('r'))).toContain(
      'malformed_record'
    );

    const gOwner = mkHead(owner);
    const gOther = mkHead(other);
    const gRepo = mkHead(owner, { repo: 'other' });
    let body = pullBody([gOwner]);
    const c = new Client(
      'http://t',
      owner,
      jsonFetch(() => body)
    );
    const pinBackend = new MemoryBackend();
    expect(
      await c.clone('r', pinBackend, 'main', { expectedOwner: owner.did })
    ).toMatchObject({ head: { id: gOwner.id } });

    const badBodies: [Record<string, unknown>, string][] = [
      [pullBody([gOther]), 'wrong_owner'],
      [pullBody([gRepo]), 'wrong_repo'],
      [
        {
          ...pullBody([gOwner]),
          head: { ...(pullBody([gOwner]).head as object), id: '0'.repeat(64) },
        },
        'malformed_record',
      ],
    ];
    for (const [b, code] of badBodies) {
      body = b;
      expect(
        await failMsg(
          c.clone('r', new MemoryBackend(), 'main', {
            expectedOwner: owner.did,
          })
        )
      ).toContain(code);
    }

    // Independent trust-on-first-use (TOFU) pin: a distinct reader clones
    // without expectedOwner, pins the first owner durably, and refuses a
    // later substitute owner without moving persisted state.
    const reader = Identity.create();
    const tofuClient = new Client(
      'http://t',
      reader,
      jsonFetch(() => body)
    );
    const tofuBackend = new MemoryBackend();
    body = pullBody([gOwner]);
    expect(await tofuClient.clone('r', tofuBackend)).toMatchObject({
      head: { id: gOwner.id },
    });
    body = pullBody([gOther]);
    expect(await failMsg(tofuClient.clone('r', tofuBackend))).toContain(
      'wrong_owner'
    );
    const tofuReopened = await new Platform().openDurable('r', tofuBackend);
    expect(tofuReopened.headRecords.owner).toBe(owner.did);
    expect(tofuReopened.headRecords.current('main')?.id).toBe(gOwner.id);

    // Explicit expectedOwner pin also rejects a later substitute owner.
    expect(await failMsg(c.clone('r', pinBackend))).toContain('wrong_owner');
    const reopened = await new Platform().openDurable('r', pinBackend);
    expect(reopened.headRecords.owner).toBe(owner.did);
    expect(reopened.headRecords.current('main')?.id).toBe(gOwner.id);
  });

  test('listViews rejects rollback, fork, snapshot drift, and retries when list/detail cross snapshots', async () => {
    const owner = Identity.create();
    const g = mkHead(owner);
    const n1 = mkHead(owner, { version: 1, previous: g.id });
    const n2 = mkHead(owner, { version: 2, previous: n1.id });
    const fork = mkHead(owner, {
      version: 1,
      previous: g.id,
      heads: ['f'.repeat(64)],
    });

    const repo = await new Platform().openDurable('r', new MemoryBackend());
    await repo.headRecords.import([g, n1], owner.did);
    let listed = g;
    let chain: readonly HeadRecord[] = [g, n1];
    const c = new Client('http://t', Identity.create(), (req) => {
      const isList = new URL(req.url).pathname.endsWith('/views');
      return Promise.resolve(
        Response.json(
          isList
            ? { views: { main: encodeHeadRecord(listed) } }
            : {
                view: 'main',
                head: encodeHeadRecord(chain.at(-1)!),
                chain: chain.map(encodeHeadRecord),
              }
        )
      );
    });

    expect(await failMsg(c.listViews('r', repo))).toContain('rollback');
    listed = fork;
    expect(await failMsg(c.listViews('r', repo))).toContain('fork');
    listed = n2;
    expect(await failMsg(c.listViews('r', repo))).toContain(
      'pagination_snapshot_changed'
    );
    chain = [g, n1, n2];
    expect(await c.listViews('r', repo)).toEqual({ main: [] });
    expect(repo.headRecords.current('main')?.id).toBe(n1.id);

    // Retry complete view read when list and detail cross snapshots.
    const r2 = await new Platform().openDurable('r', new MemoryBackend());
    await r2.headRecords.bootstrap(g);
    let listCalls = 0;
    const retryClient = new Client('http://t', Identity.create(), (req) => {
      const isList = new URL(req.url).pathname.endsWith('/views');
      if (isList) listCalls += 1;
      return Promise.resolve(
        Response.json(
          isList
            ? {
                views: { main: encodeHeadRecord(listCalls === 1 ? n1 : n2) },
                nextCursor: null,
              }
            : {
                view: 'main',
                head: encodeHeadRecord(n2),
                chain: [g, n1, n2].map(encodeHeadRecord),
                nextCursor: null,
              }
        )
      );
    });
    expect(await retryClient.listViews('r', r2)).toEqual({ main: [] });
    expect(listCalls).toBe(2);
  });

  test('pull rejects chain and snapshot attacks without moving local view, and dedups duplicate wire ops', async () => {
    const owner = Identity.create();
    const author = Identity.create();
    const root = mkOp(author, 'root');
    const child = mkOp(author, 'child', [root.id], 1);
    const extra = mkOp(author, 'extra');
    const g = mkHead(owner);
    const n1 = mkHead(owner, { version: 1, previous: g.id, heads: [root.id] });
    const nextFromG = mkHead(owner, {
      version: 1,
      previous: g.id,
      heads: [child.id],
    });

    // Chain integrity attacks from a repo already at n1.
    let body = pullBody([g, n1], [root]);
    const backend = new MemoryBackend();
    const c = new Client(
      'http://t',
      owner,
      jsonFetch(() => body)
    );
    const { repo } = await c.clone('r', backend);
    const chainAttacks: [readonly HeadRecord[], (typeof root)[], string][] = [
      [[g], [], 'rollback'],
      [[g, mkHead(owner, { version: 1, previous: g.id })], [], 'fork'],
      [
        [g, mkHead(owner, { version: 2, previous: n1.id, heads: [root.id] })],
        [root],
        'gap',
      ],
      [
        [
          g,
          mkHead(owner, {
            version: 1,
            previous: 'f'.repeat(64),
            heads: [root.id],
          }),
        ],
        [root],
        'broken_previous',
      ],
    ];
    for (const [chain, ops, code] of chainAttacks) {
      body = pullBody(chain, ops);
      expect(await failMsg(c.pull('r', repo, backend))).toContain(code);
      expect(repo.headRecords.current('main')?.id).toBe(n1.id);
      expect(repo.log.heads('main')).toEqual([root.id]);
    }

    // Operation completeness and integrity attacks from genesis.
    body = pullBody([g], []);
    const b2 = new MemoryBackend();
    const { repo: r2 } = await c.clone('r', b2);
    const opAttacks: [(typeof root)[], string][] = [
      [[], 'missing_operation'],
      [[child], 'missing_operation'],
      [[root, child, extra], 'extra_operation'],
      [[root, { ...child, path: 'forged' }], 'invalid_operation'],
    ];
    for (const [ops, code] of opAttacks) {
      body = pullBody([g, nextFromG], ops);
      expect(await failMsg(c.pull('r', r2, b2))).toContain(code);
      expect(r2.headRecords.current('main')?.id).toBe(g.id);
      expect(r2.log.heads('main')).toEqual([]);
    }

    body = pullBody([g, nextFromG], [root, child, child]);
    expect((await c.pull('r', r2, b2)).head.id).toBe(nextFromG.id);
    expect(r2.log.heads('main')).toEqual([child.id]);
    expect(
      (await new Platform().openDurable('r', b2)).headRecords.current('main')
        ?.id
    ).toBe(nextFromG.id);
  });
});
