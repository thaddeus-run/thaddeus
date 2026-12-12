import { BackendError, type ExpectedValue } from '@thaddeus.run/store';
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  decodeS3Key,
  encodeS3Key,
  S3Backend,
  type S3CredentialSource,
} from '../src/s3';
import { backendConformance, conditionalWriteConformance } from './conformance';
import {
  ensureBucket,
  freshPrefix,
  s3Backend,
  type S3TestConfig,
  s3TestConfig,
} from './s3-env';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-s3-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const rejection = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e
  );
const credentials = { accessKeyId: 'AKIDTEST', secretAccessKey: 'secret' };

function s3Error(status: number, code: string): Response {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>m</Message></Error>`,
    { status, headers: { 'content-type': 'application/xml' } }
  );
}

function fake(
  answer: (request: Request, attempt: number) => Response | Promise<Response>,
  options: { credentials?: S3CredentialSource } = {}
): { backend: S3Backend; requests: Request[] } {
  const requests: Request[] = [];
  const backend = new S3Backend({
    bucket: 'unit-bucket',
    endpoint: 'http://s3.test',
    prefix: 'p/',
    credentials: options.credentials ?? credentials,
    fetch: async (request) => {
      requests.push(request);
      return answer(request, requests.length);
    },
  });
  return { backend, requests };
}

describe('S3Backend encoding, options, and HTTP protocol', () => {
  test('encodes keys prefix-preservingly, rejects invalid keys/names, and validates options and URL styles', async () => {
    for (const key of [
      'repo/a/obj/1',
      'repo/../x',
      '..',
      '.',
      '',
      'a//b/',
      "sp ace!'()*~%",
      'ünïcødé/漢字/🙂',
    ]) {
      const encoded = encodeS3Key(key);
      expect(encoded).toMatch(/^[A-Za-z0-9_~%-]*$/);
      expect(decodeS3Key(encoded)).toBe(key);
    }
    const keys = ['repo/a/x', 'repo/a/b/y', 'repo/ab/z', 'repo/a', 'repo/'];
    for (const prefix of ['repo/a/', 'repo/a', 'repo/', 're', '']) {
      expect(
        keys.filter((k) => encodeS3Key(k).startsWith(encodeS3Key(prefix)))
      ).toEqual(keys.filter((k) => k.startsWith(prefix)));
    }
    for (const bad of ['a.b', 'a/b', '%zz', '%61']) {
      expect(decodeS3Key(bad)).toBeUndefined();
    }

    const { backend: noNet, requests } = fake(() => new Response(''));
    expect(await rejection(noNet.get('\ud800'))).toBeInstanceOf(TypeError);
    expect(
      await rejection(
        noNet.putIf('k'.repeat(1_100), enc('x'), { absent: true })
      )
    ).toBeInstanceOf(RangeError);
    expect(requests).toHaveLength(0);

    const make = (over: Record<string, unknown>) => () =>
      new S3Backend({ bucket: 'good-bucket', credentials, ...over });
    for (const bad of [
      { bucket: 'Bad_Bucket' },
      { prefix: '/abs/' },
      { prefix: 'a//b/' },
      { prefix: 'a/../b/' },
      { endpoint: 'ftp://x' },
      { endpoint: 'http://x/path' },
      { prefix: `${'p'.repeat(954)}/` },
    ]) {
      expect(make(bad)).toThrow(TypeError);
    }
    expect(make({ requestTimeoutMs: 0 })).toThrow(RangeError);
    expect(
      new S3Backend({
        bucket: 'good-bucket',
        prefix: 'thaddeus/prod',
        credentials,
      }).location
    ).toBe('s3://good-bucket/thaddeus/prod/');

    const urls: string[] = [];
    const answer = async (r: Request) => {
      urls.push(r.url);
      return s3Error(404, 'NoSuchKey');
    };
    await new S3Backend({
      bucket: 'good-bucket',
      region: 'eu-central-1',
      credentials,
      fetch: answer,
    }).get('repo/a/obj/1');
    await new S3Backend({
      bucket: 'logs.example',
      region: 'us-east-1',
      credentials,
      fetch: answer,
    }).get('k');
    await new S3Backend({
      bucket: 'good-bucket',
      endpoint: 'http://127.0.0.1:9000',
      prefix: 'p',
      credentials,
      fetch: answer,
    }).get('repo/a/obj/1');
    expect(urls).toEqual([
      'https://good-bucket.s3.eu-central-1.amazonaws.com/kv/repo%252Fa%252Fobj%252F1',
      'https://s3.us-east-1.amazonaws.com/logs.example/kv/k',
      'http://127.0.0.1:9000/good-bucket/p/kv/repo%252Fa%252Fobj%252F1',
    ]);
  });

  test('putIf signs payloads, retries 409, maps conflicts/unavailable/ambiguous errors, and handles bad credentials', async () => {
    const ok = fake(() => new Response('', { headers: { etag: '"abc123"' } }));
    expect(
      await ok.backend.putIf('k', enc('v'), { version: 'abc123' })
    ).toEqual({ status: 'written', version: 'abc123' });
    expect(await ok.backend.putIf('k', enc('v'), { absent: true })).toEqual({
      status: 'written',
      version: 'abc123',
    });
    expect(ok.requests[0].headers.get('if-match')).toBe('"abc123"');
    expect(ok.requests[1].headers.get('if-none-match')).toBe('*');
    expect(ok.requests[0].headers.get('x-amz-content-sha256')).toBe(
      '4c94485e0c21ae6c41ce1dfe7b6bfaceea5ab68e40a2476f50208e526f506080'
    );
    expect(ok.requests[0].headers.get('authorization')).toStartWith(
      'AWS4-HMAC-SHA256 Credential=AKIDTEST/'
    );

    const invalidVer = fake(() => new Response(''));
    for (const version of ['', 'has space', 'has"quote', 'x'.repeat(300)]) {
      expect(
        await invalidVer.backend.putIf('k', enc('v'), { version })
      ).toEqual({
        status: 'conflict',
      });
    }
    expect(invalidVer.requests).toHaveLength(0);

    for (const response of [
      () => s3Error(412, 'PreconditionFailed'),
      () => s3Error(404, 'NoSuchKey'),
    ]) {
      expect(
        await fake(response).backend.putIf('k', enc('v'), { version: 'abc' })
      ).toEqual({ status: 'conflict' });
    }

    const retried = fake((_r, attempt) =>
      attempt < 3
        ? s3Error(409, 'ConditionalRequestConflict')
        : s3Error(412, 'PreconditionFailed')
    );
    expect(
      await retried.backend.putIf('k', enc('v'), { version: 'abc' })
    ).toEqual({ status: 'conflict' });
    expect(retried.requests).toHaveLength(3);

    const unavailableAnswers: (() => Response | Promise<Response>)[] = [
      () => s3Error(503, 'SlowDown'),
      () => s3Error(403, 'AccessDenied'),
      () => s3Error(400, 'XAmzContentSHA256Mismatch'),
      () => s3Error(404, 'NoSuchBucket'),
      () => s3Error(409, 'ConditionalRequestConflict'),
      () => {
        throw Object.assign(new Error('Unable to connect'), {
          code: 'ConnectionRefused',
        });
      },
    ];
    for (const ans of unavailableAnswers) {
      const err = await rejection(
        fake(ans).backend.putIf('k', enc('v'), { version: 'abc' })
      );
      expect(err).toBeInstanceOf(BackendError);
      expect((err as BackendError).code).toBe('unavailable');
    }

    const badCreds = fake(() => new Response(''), {
      credentials: async () => {
        throw new Error('no role');
      },
    });
    expect(
      await rejection(badCreds.backend.putIf('k', enc('v'), { absent: true }))
    ).toBeInstanceOf(BackendError);
    expect(badCreds.requests).toHaveLength(0);

    const ambiguousAnswers: (() => Response | Promise<Response>)[] = [
      () => s3Error(500, 'InternalError'),
      () => new Response('', { status: 504 }),
      () => {
        throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
      },
      () => new Response(''),
    ];
    for (const ans of ambiguousAnswers) {
      const err = await rejection(
        fake(ans).backend.putIf('k', enc('v'), { version: 'abc' })
      );
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(BackendError);
    }
  });

  test('refreshes expiring credentials, follows list pagination, and rejects truncated XML', async () => {
    let loads = 0;
    const creds = fake(() => s3Error(404, 'NoSuchKey'), {
      credentials: async () => {
        loads += 1;
        return {
          accessKeyId: `AKID${loads}`,
          secretAccessKey: 'secret',
          sessionToken: `token${loads}`,
          expiration: new Date(Date.now() + (loads === 1 ? 1_000 : 3_600_000)),
        };
      },
    });
    await creds.backend.get('a');
    await creds.backend.get('b');
    await creds.backend.get('c');
    expect(loads).toBe(2);
    expect(
      creds.requests.map((r) => r.headers.get('x-amz-security-token'))
    ).toEqual(['token1', 'token2', 'token2']);

    const page = (keys: string[], next?: string) =>
      new Response(
        `<ListBucketResult>${keys
          .map((k) => `<Contents><Key>${k}</Key></Contents>`)
          .join('')}<IsTruncated>${next !== undefined}</IsTruncated>${
          next === undefined
            ? ''
            : `<NextContinuationToken>${next}</NextContinuationToken>`
        }</ListBucketResult>`
      );
    const paged = fake((_r, attempt) =>
      attempt === 1
        ? page([`p/kv/${encodeS3Key('repo/a')}`, 'p/kv/not.ours'], 'tok&amp;1')
        : page([`p/kv/${encodeS3Key('repo/b')}`])
    );
    expect(await paged.backend.list('repo/')).toEqual(['repo/a', 'repo/b']);
    const second = new URL(paged.requests[1].url);
    expect(second.searchParams.get('continuation-token')).toBe('tok&1');
    expect(second.searchParams.get('prefix')).toBe(
      `p/kv/${encodeS3Key('repo/')}`
    );

    const truncated = fake(
      () =>
        new Response(
          `<ListBucketResult><Contents><Key>p/kv/${encodeS3Key('a')}</Key></Contents>`
        )
    );
    expect(await rejection(truncated.backend.list(''))).toBeInstanceOf(Error);
  });
});

const config = s3TestConfig();
let bucketReady: Promise<void> | undefined;
const ready = (c: S3TestConfig): Promise<void> =>
  (bucketReady ??= ensureBucket(c));

const CHILD = join(import.meta.dir, 'fixtures', 's3-put-if-child.ts');
const KILL_DELAYS = [0, 5, 10, 20, 30, 40, 60, 100];
let kills = 0;

async function killDuringPutIf(
  prefix: string,
  key: string,
  bytes: Uint8Array,
  expected: ExpectedValue | 'put'
): Promise<void> {
  const valueFile = join(tmp, `value-${kills}`);
  writeFileSync(valueFile, bytes);
  const child = Bun.spawn(
    [process.execPath, CHILD, prefix, key, valueFile, JSON.stringify(expected)],
    { stdout: 'pipe', stderr: 'inherit' }
  );
  const reader = child.stdout.getReader();
  let said = '';
  while (!said.includes('ready\n')) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`child exited before ready: ${said}`);
    said += dec(chunk.value);
  }
  reader.releaseLock();
  await Bun.sleep(KILL_DELAYS[kills++ % KILL_DELAYS.length]);
  child.kill('SIGKILL');
  await Promise.race([child.exited, Bun.sleep(5_000)]);
  rmSync(valueFile, { force: true });
}

function truncatedPutHarness(c: S3TestConfig, label: string) {
  return async () => {
    await ready(c);
    const prefix = freshPrefix(label);
    let broken = false;
    const send = async (request: Request): Promise<Response> => {
      if (!broken || request.method !== 'PUT') return fetch(request);
      const body = new Uint8Array(await request.arrayBuffer());
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      return fetch(
        new Request(request.url, {
          method: 'PUT',
          headers,
          body: body.subarray(0, body.byteLength >> 1),
        })
      );
    };
    const open = () => s3Backend(c, prefix, { fetch: send });
    return {
      prefix,
      backend: open(),
      peer: open,
      restart: async () => open(),
      breakWrites: async () => {
        broken = true;
        return async () => {
          broken = false;
        };
      },
    };
  };
}

if (config === undefined) {
  describe.skip('S3Backend on a real store (THADDEUS_TEST_S3_ENDPOINT is unset)', () => {
    test('conditional write contract', () => {});
    test('backend contract', () => {});
  });
} else {
  backendConformance({
    name: 'S3Backend',
    hooks: ['restart', 'breakWrites', 'killDuringPut'],
    timeout: 30_000,
    open: async () => {
      const h = await truncatedPutHarness(config, 'plain')();
      return {
        ...h,
        killDuringPut: (key, bytes) =>
          killDuringPutIf(h.prefix, key, bytes, 'put'),
      };
    },
  });

  conditionalWriteConformance({
    name: 'S3Backend',
    domain: 'shared',
    hooks: ['restart', 'breakWrites', 'killDuringPutIf'],
    timeout: 30_000,
    open: async () => {
      const h = await truncatedPutHarness(config, 'conformance')();
      return {
        ...h,
        killDuringPutIf: (key, bytes, expected) =>
          killDuringPutIf(h.prefix, key, bytes, expected),
      };
    },
  });

  describe('S3Backend on a real store', () => {
    test('isolates sibling prefixes, round-trips awkward keys, paginates scans, and hides nonces', async () => {
      await ready(config);
      const base = freshPrefix('iso');
      const a = s3Backend(config, `${base}a`);
      const ab = s3Backend(config, `${base}ab`);
      await a.put('k', enc('a'));
      await ab.put('k', enc('ab'));
      expect(await a.list('')).toEqual(['k']);
      expect(dec((await a.get('k'))!)).toBe('a');
      expect(dec((await ab.get('k'))!)).toBe('ab');

      const backend = s3Backend(config, freshPrefix('scan'));
      for (let i = 0; i < 7; i++) await backend.put(`obj/${i}`, enc(`${i}`));
      await backend.put('other', enc('x'));
      await backend.consumeNonce({
        key: 'b'.repeat(64),
        now: 1,
        expiresAt: 10,
        capacity: 5,
      });
      const scan = await backend.openScan('obj/');
      const pages: number[] = [];
      const seen: string[] = [];
      for (;;) {
        const page = await scan.read(3);
        pages.push(page.keys.length);
        seen.push(...page.keys);
        if (page.done) break;
      }
      await scan.close();
      expect(pages.every((n) => n <= 3)).toBe(true);
      expect(seen.sort()).toEqual(
        Array.from({ length: 7 }, (_, i) => `obj/${i}`)
      );
      expect(await backend.list('')).toHaveLength(8);
    });

    test('enforces cross-process durable nonces, expiry cleanup, and nested nonce-prefix isolation', async () => {
      await ready(config);
      const parent = freshPrefix('nested');
      await s3Backend(config, `${parent}nonce/blue/`).put('k', enc('v'));
      expect(
        (
          await s3Backend(config, parent).consumeNonce({
            key: 'e'.repeat(64),
            now: 1_000,
            expiresAt: 2_000,
            capacity: 10,
          })
        ).status
      ).toBe('consumed');

      const prefix = freshPrefix('nonce');
      const first = s3Backend(config, prefix);
      const input = {
        key: 'c'.repeat(64),
        now: 1_000,
        expiresAt: 2_000,
        capacity: 10,
      };
      expect((await first.consumeNonce(input)).status).toBe('consumed');
      const other = s3Backend(config, prefix, {
        endpoint: config.endpoint.includes('127.0.0.1')
          ? config.endpoint.replace('127.0.0.1', 'localhost')
          : config.endpoint.replace('localhost', '127.0.0.1'),
      });
      expect((await other.consumeNonce(input)).status).toBe('replayed');
      expect(
        await other.consumeNonce({
          ...input,
          key: 'd'.repeat(64),
          now: 2_001,
          expiresAt: 3_000,
        })
      ).toEqual({ status: 'consumed', activeCount: 1, cleanedCount: 1 });
    });
  });
}
