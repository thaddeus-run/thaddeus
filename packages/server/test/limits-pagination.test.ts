import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import type { Backend, ReplayNonceBackend } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { encodeBundle } from '../src/dto';
import {
  DEFAULT_MAX_FIELD_BYTES,
  DEFAULT_MAX_PAGE_RESPONSE_BYTES,
  DEFAULT_MAX_PAGE_SIZE,
  DEFAULT_MAX_REPUTATION_ARCHIVE_BYTES,
  DEFAULT_MAX_REPUTATION_CONTRIBUTIONS,
  DEFAULT_MAX_REQUEST_BODY_BYTES,
  DEFAULT_PAGE_SIZE,
  DEFAULT_PAGINATION_CURSOR_CAPACITY,
  DEFAULT_PAGINATION_CURSOR_TTL_MS,
  DEFAULT_REPO_CACHE_BYTES,
  resolveLimits,
} from '../src/limits';
import {
  asyncIteratorPageSource,
  CursorRegistry,
  type PageSource,
} from '../src/pagination';
import { createServer, type Server } from '../src/server';
import {
  commitLocal,
  createRepo,
  enc,
  expectRejects,
  get,
  landBody,
  post,
} from './helpers';

beforeAll(ready);

describe('THA-9 limits and pagination', () => {
  test('resolveLimits exports balanced defaults and validates types, ranges, and relationships', () => {
    expect(resolveLimits({})).toEqual({
      maxRequestBodyBytes: DEFAULT_MAX_REQUEST_BODY_BYTES,
      maxReputationArchiveBytes: DEFAULT_MAX_REPUTATION_ARCHIVE_BYTES,
      maxReputationContributions: DEFAULT_MAX_REPUTATION_CONTRIBUTIONS,
      maxFieldBytes: DEFAULT_MAX_FIELD_BYTES,
      defaultPageSize: DEFAULT_PAGE_SIZE,
      maxPageSize: DEFAULT_MAX_PAGE_SIZE,
      maxPageResponseBytes: DEFAULT_MAX_PAGE_RESPONSE_BYTES,
      paginationCursorCapacity: DEFAULT_PAGINATION_CURSOR_CAPACITY,
      paginationCursorTtlMs: DEFAULT_PAGINATION_CURSOR_TTL_MS,
      repoCacheBytes: DEFAULT_REPO_CACHE_BYTES,
    });
    for (const prop of Object.keys(resolveLimits({}))) {
      for (const bad of ['1', null]) {
        expect(() => resolveLimits({ [prop]: bad } as never)).toThrow(
          TypeError
        );
      }
      for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => resolveLimits({ [prop]: bad } as never)).toThrow(
          RangeError
        );
      }
    }
    expect(() => resolveLimits({ defaultPageSize: 2, maxPageSize: 1 })).toThrow(
      RangeError
    );
    expect(() =>
      resolveLimits({
        maxRequestBodyBytes: 10,
        maxReputationArchiveBytes: 11,
        maxFieldBytes: 1,
        maxPageResponseBytes: 11,
      })
    ).toThrow(RangeError);
    expect(() =>
      resolveLimits({ maxReputationArchiveBytes: 10, maxFieldBytes: 11 })
    ).toThrow(RangeError);
    expect(() =>
      resolveLimits({
        maxReputationArchiveBytes: 11,
        maxFieldBytes: 1,
        maxPageResponseBytes: 10,
      })
    ).toThrow(RangeError);
  });

  test('one-use cursors rotate with no-store, ignore maxFieldBytes, and survive rejected writes', async () => {
    const backend = new MemoryBackend();
    const owner = Identity.create();
    const attacker = Identity.create();
    const seed = createServer({ backend });
    await createRepo(seed, 'z', owner);
    await createRepo(seed, 'a', owner);
    await seed.close();
    const srv = createServer({
      backend,
      defaultPageSize: 1,
      maxPageSize: 2,
      maxFieldBytes: 42,
    });

    const first = await get(srv, '/repos?limit=1');
    const firstBody = (await first.json()) as {
      repos: string[];
      nextCursor: string;
    };
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(firstBody.repos.length).toBeLessThanOrEqual(1);
    expect(firstBody.nextCursor.length).toBeGreaterThan(42);

    expect(
      (await get(srv, `/repos?cursor=${firstBody.nextCursor}`)).status
    ).toBe(200);
    const replay = await get(srv, `/repos?cursor=${firstBody.nextCursor}`);
    expect(replay.status).toBe(410);
    expect(await replay.json()).toMatchObject({
      code: 'pagination_cursor_invalid',
    });

    const viewPage = (await (await get(srv, '/repos/a/views')).json()) as {
      nextCursor: string;
    };
    expect(
      (await post(srv, '/repos/a/push', encodeBundle([], [], []), attacker))
        .status
    ).toBe(403);
    expect(
      (await get(srv, `/repos/a/views?cursor=${viewPage.nextCursor}`)).status
    ).toBe(200);
    await srv.close();
  });

  test('enforces cursor capacity 429, concurrency single-winner, TTL cleanup, shutdown race, and resource release', async () => {
    const owner = Identity.create();
    const srv = createServer({
      backend: new MemoryBackend(),
      defaultPageSize: 1,
      maxPageSize: 1,
      paginationCursorCapacity: 1,
      paginationCursorTtlMs: 5,
    });
    await createRepo(srv, 'one', owner);
    await createRepo(srv, 'two', owner);

    const first = (await (await get(srv, '/repos')).json()) as {
      nextCursor: string;
    };
    const full = await get(srv, '/repos');
    expect(full.status).toBe(429);
    expect(full.headers.get('retry-after')).not.toBeNull();

    const concurrent = await Promise.all([
      get(srv, `/repos?cursor=${first.nextCursor}`),
      get(srv, `/repos?cursor=${first.nextCursor}`),
    ]);
    expect(concurrent.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      200, 410,
    ]);

    const exp = (await (await get(srv, '/repos')).json()) as {
      nextCursor: string;
    };
    await Bun.sleep(15);
    expect((await get(srv, `/repos?cursor=${exp.nextCursor}`)).status).toBe(
      410
    );
    expect(await (await get(srv, '/metrics')).text()).toContain(
      'thaddeus_pagination_active_cursors 0'
    );
    await srv.close();

    const registry = new CursorRegistry({
      defaultPageSize: 1,
      maxPageSize: 1,
      maxPageResponseBytes: 1_024,
      cursorCapacity: 1,
      cursorTtlMs: 1_000,
    });
    let releaseRead: (() => void) | undefined;
    let closeCalls = 0;
    const source: PageSource<string> = {
      read: () =>
        new Promise((resolve) => {
          releaseRead = () => resolve({ items: ['item'], done: false });
        }),
      close: () => {
        closeCalls += 1;
        return Promise.resolve();
      },
    };
    const pending = registry.page({
      request: { limit: 1 },
      binding: 'shutdown-race',
      revisionNow: () => 0,
      createSource: () => Promise.resolve(source),
      render: (items, nextCursor) => ({ items, nextCursor }),
    });
    while (releaseRead === undefined) await Promise.resolve();
    await registry.close();
    releaseRead();
    expect(await expectRejects(pending)).toMatchObject({
      code: 'pagination_cursor_invalid',
    });
    expect(registry.activeCount).toBe(0);
    expect(closeCalls).toBe(1);

    // Releasing a resource closes its cursors' sources at once, not at
    // expiry, and their next page fails instead of reading a closed source.
    const owned = new CursorRegistry({
      defaultPageSize: 1,
      maxPageSize: 1,
      maxPageResponseBytes: 1_024,
      cursorCapacity: 2,
      cursorTtlMs: 60_000,
    });
    const closed: string[] = [];
    const ownedPage = (resource: string, cursor?: string) =>
      owned.page({
        request: { limit: 1, ...(cursor === undefined ? {} : { cursor }) },
        binding: resource,
        resource,
        revisionNow: () => 0,
        createSource: () =>
          Promise.resolve<PageSource<string>>({
            read: () => Promise.resolve({ items: ['item'], done: false }),
            close: () => {
              closed.push(resource);
              return Promise.resolve();
            },
          }),
        render: (items, nextCursor) => ({ items, nextCursor }),
      });
    await ownedPage('kept');
    const freed = await ownedPage('freed');
    expect([...owned.heldResources()].sort()).toEqual(['freed', 'kept']);
    await owned.release('freed');
    expect(closed).toEqual(['freed']);
    expect([...owned.heldResources()]).toEqual(['kept']);
    expect(
      await expectRejects(ownedPage('freed', freed.nextCursor!))
    ).toMatchObject({ code: 'pagination_snapshot_changed' });

    // A revision that changes while a cursor is being stored (here, while the
    // registry closes another cursor that expired during the read) refuses
    // the cursor, so a release in that gap cannot leave it alive.
    let revision = 0;
    let liveCloses = 0;
    const until = Date.now() + 60;
    const racing = new CursorRegistry({
      defaultPageSize: 1,
      maxPageSize: 1,
      maxPageResponseBytes: 1_024,
      cursorCapacity: 2,
      cursorTtlMs: 50,
    });
    await racing.page({
      request: { limit: 1 },
      binding: 'expiring',
      revisionNow: () => 0,
      createSource: () =>
        Promise.resolve<PageSource<string>>({
          read: () => Promise.resolve({ items: ['item'], done: false }),
          close: () => {
            revision += 2;
            return Promise.resolve();
          },
        }),
      render: (items, nextCursor) => ({ items, nextCursor }),
    });
    expect(
      await expectRejects(
        racing.page({
          request: { limit: 1 },
          binding: 'live',
          resource: 'live',
          revisionNow: () => revision,
          createSource: () =>
            Promise.resolve<PageSource<string>>({
              // Block the event loop past the other cursor's expiry, so the
              // registry finds it expired only while storing this cursor.
              read: () => {
                while (Date.now() < until);
                return Promise.resolve({ items: ['item'], done: false });
              },
              close: () => {
                liveCloses += 1;
                return Promise.resolve();
              },
            }),
          render: (items, nextCursor) => ({ items, nextCursor }),
        })
      )
    ).toMatchObject({ code: 'pagination_snapshot_changed' });
    expect(liveCloses).toBe(1);
    expect(racing.heldResources().size).toBe(0);

    // A page being built counts as held: a first page before it has a
    // cursor, and a continuation after its cursor was taken.
    let finishRead: (() => void) | undefined;
    const gatedPage = (cursor?: string) => {
      finishRead = undefined;
      return owned.page({
        request: { limit: 1, ...(cursor === undefined ? {} : { cursor }) },
        binding: 'gated',
        resource: 'gated',
        revisionNow: () => 0,
        createSource: () =>
          Promise.resolve<PageSource<string>>({
            read: () =>
              new Promise((resolve) => {
                finishRead = () => resolve({ items: ['item'], done: false });
              }),
            close: () => Promise.resolve(),
          }),
        render: (items, nextCursor) => ({ items, nextCursor }),
      });
    };
    const building = gatedPage();
    while (finishRead === undefined) await Bun.sleep(1);
    expect(owned.heldResources().has('gated')).toBe(true);
    finishRead();
    const gated = await building;
    const continuing = gatedPage(gated.nextCursor!);
    while (finishRead === undefined) await Bun.sleep(1);
    expect(owned.heldResources().has('gated')).toBe(true);
    finishRead();
    await continuing;
    await Promise.all([owned.close(), racing.close()]);
  });

  test('THA-173: a byte-limited page can finish before later records are available', async () => {
    const registry = new CursorRegistry({
      ...resolveLimits({}),
      cursorCapacity: 1,
      cursorTtlMs: 60_000,
    });
    let available = 1;
    async function* records() {
      yield 'a'.repeat(64);
      if (available < 2) throw new Error('read past an oversized record');
      yield 'b'.repeat(64);
      if (available < 3) throw new Error('read past the next record');
      yield 'c'.repeat(110);
    }
    const input = {
      binding: 'pull',
      revisionNow: () => 0,
      createSource: () => Promise.resolve(asyncIteratorPageSource(records())),
      itemBytes: (value: string) => value.length + 3,
      render: (items: readonly string[], nextCursor: string | null) => ({
        items,
        nextCursor,
      }),
    };
    const page = (cursor?: string, maxBytes = 150) =>
      registry.page({ ...input, maxBytes, request: { limit: 100, cursor } });
    expect(await expectRejects(page(undefined, 80))).toMatchObject({
      code: 'page_item_too_large',
    });
    available = 2;
    const first = await page();
    expect(first.body).toMatchObject({ items: ['a'.repeat(64)] });
    available = 3;
    const second = await page(first.nextCursor!);
    expect(second.body).toMatchObject({ items: ['b'.repeat(64)] });
    expect((await page(second.nextCursor!)).body).toEqual({
      items: ['c'.repeat(110)],
      nextCursor: null,
    });
    await registry.close();
  });

  test('response byte cap is inclusive and an irreducible item returns 422', async () => {
    const backend = new MemoryBackend();
    const owner = Identity.create();
    const nextItem = async (srv: Server): Promise<Response> => {
      let path = '/repos';
      for (let i = 0; i < 100; i++) {
        const res = await get(srv, path);
        if (res.status !== 200) return res;
        const body = (await res.clone().json()) as {
          repos: string[];
          nextCursor: string | null;
        };
        if (body.repos.length > 0 || body.nextCursor === null) return res;
        path = `/repos?cursor=${body.nextCursor}`;
      }
      throw new Error('repository scan did not finish');
    };

    const roomy = createServer({ backend, defaultPageSize: 1, maxPageSize: 1 });
    await createRepo(roomy, 'x'.repeat(64), owner);
    const exactBytes = enc(await (await nextItem(roomy)).text()).length;
    await roomy.close();

    const exact = createServer({
      backend,
      defaultPageSize: 1,
      maxPageSize: 1,
      maxReputationArchiveBytes: 43,
      maxFieldBytes: 43,
      maxPageResponseBytes: exactBytes,
    });
    const exactRes = await nextItem(exact);
    expect(exactRes.status).toBe(200);
    expect(enc(await exactRes.text())).toHaveLength(exactBytes);
    await exact.close();

    const tooSmall = createServer({
      backend,
      defaultPageSize: 1,
      maxPageSize: 1,
      maxReputationArchiveBytes: 43,
      maxFieldBytes: 43,
      maxPageResponseBytes: exactBytes - 1,
    });
    const rejected = await nextItem(tooSmall);
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).toMatchObject({
      code: 'page_item_too_large',
    });
    await tooSmall.close();
  });

  test('rejects malformed queries, wrong-route cursors, changed snapshots, and restart-invalidated cursors', async () => {
    const root = mkdtempSync(join(tmpdir(), 'thaddeus-pagination-'));
    try {
      const owner = Identity.create();
      const srv = createServer({
        backend: new FileBackend(root),
        defaultPageSize: 1,
        maxPageSize: 2,
      });
      await createRepo(srv, 'one', owner);
      await createRepo(srv, 'two', owner);

      for (const q of [
        'limit=0',
        'limit=+1',
        'limit=01',
        'limit=3',
        'limit=1&limit=1',
        'cursor=',
      ]) {
        const res = await get(srv, `/repos?${q}`);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'invalid_pagination' });
      }

      const c1 = (await (await get(srv, '/repos?limit=1')).json()) as {
        nextCursor: string;
      };
      expect(
        (await get(srv, `/repos/one/views?cursor=${c1.nextCursor}`)).status
      ).toBe(410);

      const c2 = (await (await get(srv, '/repos?limit=1')).json()) as {
        nextCursor: string;
      };
      await createRepo(srv, 'three', owner);
      const changed = await get(srv, `/repos?cursor=${c2.nextCursor}`);
      expect(changed.status).toBe(409);
      expect(await changed.json()).toMatchObject({
        code: 'pagination_snapshot_changed',
      });

      const beforeRestart = (await (
        await get(srv, '/repos?limit=1')
      ).json()) as {
        nextCursor: string;
      };
      await srv.close();

      const restarted = createServer({
        backend: new FileBackend(root),
        defaultPageSize: 1,
        maxPageSize: 1,
      });
      expect(
        (await get(restarted, `/repos?cursor=${beforeRestart.nextCursor}`))
          .status
      ).toBe(410);
      const names: string[] = [];
      let cursor: string | null = null;
      do {
        const body = (await (
          await get(
            restarted,
            `/repos${cursor === null ? '' : `?cursor=${cursor}`}`
          )
        ).json()) as { repos: string[]; nextCursor: string | null };
        names.push(...body.repos);
        cursor = body.nextCursor;
      } while (cursor !== null);
      expect(names.sort()).toEqual(['one', 'three', 'two']);
      await restarted.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the repository cache evicts the least recently used repository past its byte budget, and an evicted repository reopens intact', async () => {
    const backend = new MemoryBackend();
    const owner = Identity.create();
    const seed = createServer({ backend });
    for (const name of ['a', 'b', 'c']) {
      const local = await commitLocal(owner, 'f.txt', { content: name });
      await createRepo(seed, name, owner);
      await post(seed, `/repos/${name}/push`, local.bundle, owner);
      await post(
        seed,
        `/repos/${name}/land`,
        await landBody(seed.fetch, name, local.heads, owner),
        owner
      );
    }
    const pull = async (srv: Server, name: string): Promise<string> =>
      (await get(srv, `/repos/${name}/pull?view=main`)).text();

    // The three repositories are the same size; budget for two of them.
    let oneRepo = 0;
    const measure = createServer({
      backend,
      onRepoCache: (event) => (oneRepo = event.estimatedBytes),
    });
    const pulledB = await pull(measure, 'b');
    expect(oneRepo).toBeGreaterThan(0);

    const events: string[] = [];
    const srv = createServer({
      backend,
      repoCacheBytes: 2 * oneRepo + Math.floor(oneRepo / 2),
      onRepoCache: (event) => {
        events.push(`${event.action} ${event.repo}`);
        expect(event.cachedBytes).toBeLessThanOrEqual(3 * oneRepo);
      },
    });
    for (const name of ['a', 'b', 'a', 'c']) await pull(srv, name);
    // Reading 'a' again made 'b' the least recently used.
    expect(events).toEqual(['open a', 'open b', 'open c', 'evict b']);
    expect(await pull(srv, 'b')).toBe(pulledB);
    expect(events.slice(4)).toEqual(['open b', 'evict a']);

    // Repositories that live cursors read are evicted last.
    const firstPage = async (server: Server, name: string): Promise<string> => {
      const body = (await (
        await get(server, `/repos/${name}/pull?view=main&limit=1`)
      ).json()) as { nextCursor: string | null };
      expect(body.nextCursor).not.toBeNull();
      return body.nextCursor!;
    };
    const nextPage = (server: Server, name: string, cursor: string) =>
      get(server, `/repos/${name}/pull?view=main&limit=1&cursor=${cursor}`);
    const evicted: string[] = [];
    const held = createServer({
      backend,
      repoCacheBytes: 2 * oneRepo + Math.floor(oneRepo / 2),
      onRepoCache: (event) => {
        if (event.action === 'evict') evicted.push(event.repo);
      },
    });
    const cursorA = await firstPage(held, 'a');
    await pull(held, 'b');
    await pull(held, 'c');
    // 'a' is the least recently used, but a live cursor reads it.
    expect(evicted).toEqual(['b']);
    expect((await nextPage(held, 'a', cursorA)).status).toBe(200);

    // The byte budget never evicts a repository a live cursor reads, so a
    // multi-page pull of a repository larger than the budget can finish. The
    // count bound still evicts it (see the quotas test on bounded caches).
    const strict = createServer({ backend, repoCacheBytes: 1 });
    const cursor = await firstPage(strict, 'a');
    await pull(strict, 'b');
    expect((await nextPage(strict, 'a', cursor)).status).toBe(200);
  });

  test('reputation storage failures are not mislabeled as invalid DIDs', async () => {
    const memory = new MemoryBackend();
    const backend: Backend & ReplayNonceBackend = {
      put: (k, b) => memory.put(k, b),
      get: (k) => memory.get(k),
      openScan: (p) => memory.openScan(p),
      list: (p) =>
        p === 'rep/'
          ? Promise.reject(new Error('reputation storage unavailable'))
          : memory.list(p),
      delete: (k) => memory.delete(k),
      consumeNonce: (i) => memory.consumeNonce(i),
    };
    const srv = createServer({ backend });
    const err = await expectRejects(
      get(srv, `/reputation/${Identity.create().did}/export`)
    );
    expect(err.message).toContain('reputation storage unavailable');
    await srv.close();
  });
});
