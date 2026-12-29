import { Identity, ready } from '@thaddeus.run/identity';
import {
  decodeHeadRecord,
  type HeadRecordWire,
  type ServedHead,
  verifyServedHeadLog,
} from '@thaddeus.run/log';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServer } from '../src/server';
import {
  commitLocal,
  createRepo,
  createViewBody,
  del,
  get,
  json,
  land,
  post,
  push,
} from './helpers';

beforeAll(ready);

test('THA-56: readers share one durable receipt per served version across pages and restart', async () => {
  const backend = new MemoryBackend();
  const owner = Identity.create();
  const servedHeadSigner = Identity.create();
  const srv = createServer({ backend, servedHeadSigner });
  const repo = 'acme/web';
  await createRepo(srv, repo, owner);
  const base = '/repos/acme%2Fweb';
  const [pull, list] = await Promise.all([
    json<{ servedHead: ServedHead }>(get(srv, base + '/pull')),
    json<{ servedHeads: Record<string, ServedHead> }>(
      get(srv, base + '/views')
    ),
  ]);
  expect(pull.servedHead).toMatchObject({ version: 0, sequence: 0 });
  expect(list.servedHeads.main).toEqual(pull.servedHead);
  const { bundle, heads } = await commitLocal(owner, 'file');
  await push(srv, repo, bundle, owner);
  expect(await json(land(srv, repo, heads, owner))).toMatchObject({
    landed: true,
  });
  await srv.close();

  const reopened = createServer({ backend, servedHeadSigner });
  const url = base + '/views/main';
  type Page = {
    chain: HeadRecordWire[];
    servedHeads: ServedHead[];
    nextCursor: string;
  };
  const first = await json<Page>(get(reopened, url + '?limit=1'));
  const second = await json<Page>(
    get(reopened, url + '?cursor=' + first.nextCursor)
  );
  const result = verifyServedHeadLog(
    [...first.servedHeads, ...second.servedHeads],
    {
      repo,
      view: 'main',
      owner: owner.did,
      signer: servedHeadSigner.did,
      chain: [...first.chain, ...second.chain].map(decodeHeadRecord),
      checkpoint: pull.servedHead,
    }
  );
  expect(result).toMatchObject({
    ok: true,
    checkpoint: { version: 1, sequence: 1 },
  });
  await reopened.close();
  const changed = createServer({
    backend,
    servedHeadSigner: Identity.create(),
  });
  expect((await get(changed, url)).status).toBe(503);
});

test('THA-56: cancellation and unavailable signing never return unsigned success or advance the log', async () => {
  const backend = new MemoryBackend();
  const host = Identity.create();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const srv = createServer({
    backend,
    paginationCursorCapacity: 1,
    servedHeadSigner: {
      did: host.did,
      async sign(bytes) {
        started.resolve();
        await finish.promise;
        return host.sign(bytes);
      },
    },
  });
  await createRepo(srv, 'r', Identity.create());
  const path = '/repos/r/pull';
  const tiny = createServer({
    backend,
    servedHeadSigner: host,
    maxPageResponseBytes: 1024,
    maxReputationArchiveBytes: 1024,
    maxFieldBytes: 1024,
  });
  expect((await get(tiny, path)).status).toBe(422);
  await tiny.close();
  const pending = srv.fetch(
    new Request('http://t' + path + '?limit=1', { signal: controller.signal })
  );
  await started.promise;
  controller.abort();
  try {
    expect((await get(srv, '/repos?limit=1')).status).toBe(200);
  } finally {
    finish.resolve();
  }
  expect((await pending).status).toBe(503);
  await srv.close();
  const unavailable = createServer({
    backend,
    servedHeadSigner: {
      did: host.did,
      sign() {
        throw new Error('private signer details');
      },
    },
  });
  const failed = await get(unavailable, path);
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain('private signer details');
  await unavailable.close();
  const recovered = createServer({ backend, servedHeadSigner: host });
  expect(await json(get(recovered, path))).toMatchObject({
    servedHead: { sequence: 0 },
  });
});

test('THA-56: nested repositories cannot hide or retain receipts after parent deletion', async () => {
  const options = {
    backend: new MemoryBackend(),
    servedHeadSigner: Identity.create(),
  };
  const owner = Identity.create();
  const child = Identity.create();
  const srv = createServer(options);
  await createRepo(srv, 'r', owner);
  const parent = '/repos/r/pull';
  const nested = '/repos/r%2Fserved-head%2Fmain/pull';
  expect((await get(srv, parent)).status).toBe(200);
  await createRepo(srv, 'r/served-head', child);
  await createRepo(srv, 'r/served-head/main', child);
  const saved = await json<{ servedHead: ServedHead }>(get(srv, nested));
  expect(saved.servedHead.owner).toBe(child.did);
  await srv.close();
  const reopened = createServer(options);
  expect((await get(reopened, parent)).status).toBe(200);
  expect((await del(reopened, '/repos/r', owner)).status).toBe(200);
  await createRepo(reopened, 'r', child);
  expect(await json(get(reopened, parent))).toMatchObject({
    servedHead: { owner: child.did },
  });
  await reopened.close();
  const final = createServer(options);
  expect(await json<typeof saved>(get(final, nested))).toEqual(saved);
});

test('THA-56: a cached view page is readable while the next view cannot be signed', async () => {
  const owner = Identity.create();
  const host = Identity.create();
  const backend = new MemoryBackend();
  const srv = createServer({ backend, servedHeadSigner: host });
  await createRepo(srv, 'r', owner);
  await get(srv, '/repos/r/pull');
  const path = '/repos/r/views';
  await post(srv, path, createViewBody('r', 'other', [], owner), owner);
  await srv.close();
  const offline = (limit: number) =>
    createServer({
      backend,
      maxPageResponseBytes: limit,
      maxReputationArchiveBytes: limit,
      maxFieldBytes: limit,
      servedHeadSigner: {
        did: host.did,
        sign() {
          throw new Error('offline');
        },
      },
    });
  const cold = offline(1400);
  const page = await json<{
    servedHeads: Record<string, ServedHead>;
    nextCursor: string;
  }>(get(cold, path));
  expect(page.servedHeads).toMatchObject({ main: { version: 0 } });
  expect((await get(cold, path + '?cursor=' + page.nextCursor)).status).toBe(
    503
  );
  await cold.close();
  const tiny = offline(500);
  await createRepo(tiny, 'small', owner);
  expect((await get(tiny, '/repos/small/views')).status).toBe(422);
});

test('THA-56: enabling receipts requires atomic creation on the underlying store', () => {
  const backend = new MemoryBackend();
  const limited = {
    get: backend.get.bind(backend),
    put: backend.put.bind(backend),
    delete: backend.delete.bind(backend),
    list: backend.list.bind(backend),
    openScan: backend.openScan.bind(backend),
    consumeNonce: backend.consumeNonce.bind(backend),
  };
  expect(() =>
    createServer({ backend: limited, servedHeadSigner: Identity.create() })
  ).toThrow(TypeError);
});

test('THA-56: Unicode repository names fit the file backend with signing enabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'served-head-'));
  const srv = createServer({
    backend: new FileBackend(dir),
    servedHeadSigner: Identity.create(),
  });
  try {
    const repo = '本'.repeat(15);
    expect((await createRepo(srv, repo, Identity.create())).status).toBe(201);
    expect(
      await json(get(srv, '/repos/' + encodeURIComponent(repo) + '/pull'))
    ).toMatchObject({ servedHead: { repo } });
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('THA-56: signing the first page does not consume the cursor lifetime', async () => {
  const host = Identity.create();
  const owner = Identity.create();
  const srv = createServer({
    backend: new MemoryBackend(),
    paginationCursorTtlMs: 200,
    servedHeadSigner: {
      did: host.did,
      async sign(bytes) {
        await Bun.sleep(250);
        return host.sign(bytes);
      },
    },
  });
  await createRepo(srv, 'r', owner);
  const path = '/repos/r/views';
  await post(srv, path, createViewBody('r', 'other', [], owner), owner);
  const { nextCursor } = await json<{ nextCursor: string }>(
    get(srv, path + '?limit=1')
  );
  expect(await json(get(srv, path + '?cursor=' + nextCursor))).toMatchObject({
    servedHeads: { other: { version: 0 } },
  });
  await srv.close();
});

test('THA-56: shutdown stops a final page from publishing a late signature', async () => {
  const backend = new MemoryBackend();
  const host = Identity.create();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const srv = createServer({
    backend,
    servedHeadSigner: {
      did: host.did,
      async sign(bytes) {
        started.resolve();
        await finish.promise;
        return host.sign(bytes);
      },
    },
  });
  await createRepo(srv, 'r', Identity.create());
  const pending = get(srv, '/repos/r/views/main');
  await started.promise;
  await srv.close();
  finish.resolve();
  expect((await pending).status).toBe(503);
  const reopened = createServer({
    backend,
    servedHeadSigner: Identity.create(),
  });
  expect((await get(reopened, '/repos/r/pull')).status).toBe(200);
  await reopened.close();
});
