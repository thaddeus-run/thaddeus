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

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
// What a promise rejected with, or undefined when it resolved.
const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error
  );
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const credentials = { accessKeyId: 'AKIDTEST', secretAccessKey: 'secret' };

// An S3 error response as S3 writes one.
function s3Error(status: number, code: string): Response {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>m</Message></Error>`,
    { status, headers: { 'content-type': 'application/xml' } }
  );
}

// An S3Backend whose requests go to `answer` instead of the network, with
// every request it sent.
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

describe('S3Backend key encoding', () => {
  test('keeps no slash or dot and round-trips any key', () => {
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
  });

  test('keeps prefixes, so listing by an encoded prefix is exact', () => {
    const keys = ['repo/a/x', 'repo/a/b/y', 'repo/ab/z', 'repo/a', 'repo/'];
    for (const prefix of ['repo/a/', 'repo/a', 'repo/', 're', '']) {
      const byKey = keys.filter((k) => k.startsWith(prefix));
      const byEncoding = keys.filter((k) =>
        encodeS3Key(k).startsWith(encodeS3Key(prefix))
      );
      expect(byEncoding).toEqual(byKey);
    }
  });

  test('refuses names it never produces', () => {
    expect(decodeS3Key('a.b')).toBeUndefined();
    expect(decodeS3Key('a/b')).toBeUndefined();
    expect(decodeS3Key('%zz')).toBeUndefined();
    // A valid percent-encoding, but not the one encodeS3Key writes.
    expect(decodeS3Key('%61')).toBeUndefined();
  });

  test('a key with a lone surrogate is a bad argument', async () => {
    const { backend, requests } = fake(() => new Response(''));
    expect(await rejection(backend.get('\ud800'))).toBeInstanceOf(TypeError);
    expect(requests).toHaveLength(0);
  });

  test('a key too long for S3 is a bad argument, before any request', async () => {
    const { backend, requests } = fake(() => new Response(''));
    expect(
      await rejection(
        backend.putIf('k'.repeat(1_100), enc('x'), { absent: true })
      )
    ).toBeInstanceOf(RangeError);
    expect(requests).toHaveLength(0);
  });
});

describe('S3Backend options', () => {
  test('refuses a bad bucket, prefix or endpoint', () => {
    const make = (over: Record<string, unknown>) => () =>
      new S3Backend({ bucket: 'good-bucket', credentials, ...over });
    expect(make({ bucket: 'Bad_Bucket' })).toThrow(TypeError);
    expect(make({ prefix: '/abs/' })).toThrow(TypeError);
    expect(make({ prefix: 'a//b/' })).toThrow(TypeError);
    expect(make({ prefix: 'a/../b/' })).toThrow(TypeError);
    expect(make({ endpoint: 'ftp://x' })).toThrow(TypeError);
    expect(make({ endpoint: 'http://x/path' })).toThrow(TypeError);
    expect(make({ requestTimeoutMs: 0 })).toThrow(RangeError);
  });

  test('a bucket name with a dot goes in the path on AWS', async () => {
    const urls: string[] = [];
    await new S3Backend({
      bucket: 'logs.example',
      region: 'us-east-1',
      credentials,
      fetch: async (request) => {
        urls.push(request.url);
        return s3Error(404, 'NoSuchKey');
      },
    }).get('k');
    expect(urls).toEqual([
      'https://s3.us-east-1.amazonaws.com/logs.example/kv/k',
    ]);
  });

  test('a prefix too long to hold a nonce key is refused', () => {
    const prefix = `${'p'.repeat(953)}/`;
    expect(
      () => new S3Backend({ bucket: 'good-bucket', prefix, credentials })
    ).not.toThrow();
    expect(
      () =>
        new S3Backend({
          bucket: 'good-bucket',
          prefix: `p${prefix}`,
          credentials,
        })
    ).toThrow(TypeError);
  });

  test('a prefix without a trailing slash gets one, so `a` never sees `ab/`', () => {
    const backend = new S3Backend({
      bucket: 'good-bucket',
      prefix: 'thaddeus/prod',
      credentials,
    });
    expect(backend.location).toBe('s3://good-bucket/thaddeus/prod/');
  });

  test('uses the AWS virtual-hosted URL by default and the path with an endpoint', async () => {
    const urls: string[] = [];
    const answer = async (request: Request) => {
      urls.push(request.url);
      return s3Error(404, 'NoSuchKey');
    };
    await new S3Backend({
      bucket: 'good-bucket',
      region: 'eu-central-1',
      credentials,
      fetch: answer,
    }).get('repo/a/obj/1');
    await new S3Backend({
      bucket: 'good-bucket',
      endpoint: 'http://127.0.0.1:9000',
      prefix: 'p',
      credentials,
      fetch: answer,
    }).get('repo/a/obj/1');
    expect(urls).toEqual([
      'https://good-bucket.s3.eu-central-1.amazonaws.com/kv/repo%252Fa%252Fobj%252F1',
      'http://127.0.0.1:9000/good-bucket/p/kv/repo%252Fa%252Fobj%252F1',
    ]);
  });
});

describe('S3Backend responses', () => {
  test('putIf sends the condition and a signed payload hash', async () => {
    const { backend, requests } = fake(
      () => new Response('', { headers: { etag: '"abc123"' } })
    );
    expect(await backend.putIf('k', enc('v'), { version: 'abc123' })).toEqual({
      status: 'written',
      version: 'abc123',
    });
    expect(await backend.putIf('k', enc('v'), { absent: true })).toEqual({
      status: 'written',
      version: 'abc123',
    });
    expect(requests[0].headers.get('if-match')).toBe('"abc123"');
    expect(requests[1].headers.get('if-none-match')).toBe('*');
    expect(requests[0].headers.get('x-amz-content-sha256')).toBe(
      // SHA-256 of "v".
      '4c94485e0c21ae6c41ce1dfe7b6bfaceea5ab68e40a2476f50208e526f506080'
    );
    expect(requests[0].headers.get('authorization')).toStartWith(
      'AWS4-HMAC-SHA256 Credential=AKIDTEST/'
    );
  });

  test('a version S3 could never have issued conflicts without a request', async () => {
    const { backend, requests } = fake(() => new Response(''));
    for (const version of ['', 'has space', 'has"quote', 'x'.repeat(300)]) {
      expect(await backend.putIf('k', enc('v'), { version })).toEqual({
        status: 'conflict',
      });
    }
    expect(requests).toHaveLength(0);
  });

  test('412 and 404 NoSuchKey are conflicts', async () => {
    for (const response of [
      () => s3Error(412, 'PreconditionFailed'),
      () => s3Error(404, 'NoSuchKey'),
    ]) {
      const { backend } = fake(response);
      expect(await backend.putIf('k', enc('v'), { version: 'abc' })).toEqual({
        status: 'conflict',
      });
    }
  });

  test('409 ConditionalRequestConflict is retried until S3 decides', async () => {
    const { backend, requests } = fake((_r, attempt) =>
      attempt < 3
        ? s3Error(409, 'ConditionalRequestConflict')
        : s3Error(412, 'PreconditionFailed')
    );
    expect(await backend.putIf('k', enc('v'), { version: 'abc' })).toEqual({
      status: 'conflict',
    });
    expect(requests).toHaveLength(3);
  });

  test('a write S3 refused or never received is unavailable', async () => {
    const answers: (() => Response | Promise<Response>)[] = [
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
    for (const answer of answers) {
      const { backend } = fake(answer);
      const error = await backend
        .putIf('k', enc('v'), { version: 'abc' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BackendError);
      expect((error as BackendError).code).toBe('unavailable');
    }
  });

  test('credentials that fail to load make a write unavailable', async () => {
    const { backend, requests } = fake(() => new Response(''), {
      credentials: async () => {
        throw new Error('no role');
      },
    });
    const error = await backend
      .putIf('k', enc('v'), { absent: true })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackendError);
    expect(requests).toHaveLength(0);
  });

  test('a failure that may have stored the value is an unknown outcome', async () => {
    const answers: (() => Response | Promise<Response>)[] = [
      () => s3Error(500, 'InternalError'),
      () => new Response('', { status: 504 }),
      () => {
        throw Object.assign(new Error('socket closed'), {
          code: 'ECONNRESET',
        });
      },
      // Stored, but without a version to give back.
      () => new Response(''),
    ];
    for (const answer of answers) {
      const { backend } = fake(answer);
      const error = await backend
        .putIf('k', enc('v'), { version: 'abc' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(BackendError);
    }
  });

  test('a list response cut off before its end is an error, not a last page', async () => {
    const { backend } = fake(
      () =>
        new Response(
          `<ListBucketResult><Contents><Key>p/kv/${encodeS3Key('a')}</Key></Contents>`
        )
    );
    expect(await rejection(backend.list(''))).toBeInstanceOf(Error);
  });

  test('temporary credentials are loaded again before they expire', async () => {
    let loads = 0;
    const { backend, requests } = fake(() => s3Error(404, 'NoSuchKey'), {
      credentials: async () => {
        loads += 1;
        return {
          accessKeyId: `AKID${loads}`,
          secretAccessKey: 'secret',
          sessionToken: `token${loads}`,
          // The first set is about to expire, the second is good for an hour.
          expiration: new Date(Date.now() + (loads === 1 ? 1_000 : 3_600_000)),
        };
      },
    });
    await backend.get('a');
    await backend.get('b');
    await backend.get('c');
    expect(loads).toBe(2);
    expect(requests.map((r) => r.headers.get('x-amz-security-token'))).toEqual([
      'token1',
      'token2',
      'token2',
    ]);
  });

  test('a list page follows the continuation token and decodes keys', async () => {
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
    const { backend, requests } = fake((_r, attempt) =>
      attempt === 1
        ? page([`p/kv/${encodeS3Key('repo/a')}`, 'p/kv/not.ours'], 'tok&amp;1')
        : page([`p/kv/${encodeS3Key('repo/b')}`])
    );
    expect(await backend.list('repo/')).toEqual(['repo/a', 'repo/b']);
    const second = new URL(requests[1].url);
    expect(second.searchParams.get('continuation-token')).toBe('tok&1');
    expect(second.searchParams.get('prefix')).toBe(
      `p/kv/${encodeS3Key('repo/')}`
    );
  });
});

const config = s3TestConfig();
let bucketReady: Promise<void> | undefined;
const ready = (c: S3TestConfig): Promise<void> =>
  (bucketReady ??= ensureBucket(c));

const CHILD = join(import.meta.dir, 'fixtures', 's3-put-if-child.ts');
// A 4 MiB upload to a local MinIO takes tens of milliseconds, so these reach
// kills before, during and after the store took the object.
const KILL_DELAYS = [0, 5, 10, 20, 30, 40, 60, 100];
let kills = 0;

// Starts S3Backend.putIf (or put, for 'put') in a child process and kills it
// with SIGKILL a few milliseconds after the upload begins.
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
    if (chunk.done) {
      throw new Error(`the child exited before it was ready: ${said}`);
    }
    said += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  await Bun.sleep(KILL_DELAYS[kills++ % KILL_DELAYS.length]);
  child.kill('SIGKILL');
  await Promise.race([child.exited, Bun.sleep(5_000)]);
  rmSync(valueFile, { force: true });
}

if (config === undefined) {
  describe.skip('S3Backend on a real store (THADDEUS_TEST_S3_ENDPOINT is unset)', () => {
    test('conditional write contract', () => {});
    test('backend contract', () => {});
  });
} else {
  // The plain Backend contract. breakWrites cuts every PUT body in half, as
  // in the conditional suite below, and the store refuses each one.
  backendConformance({
    name: 'S3Backend',
    hooks: ['restart', 'breakWrites', 'killDuringPut'],
    timeout: 30_000,
    open: async () => {
      await ready(config);
      const prefix = freshPrefix('plain');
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
      const open = () => s3Backend(config, prefix, { fetch: send });
      return {
        backend: open(),
        peer: open,
        restart: async () => open(),
        breakWrites: async () => {
          broken = true;
          return async () => {
            broken = false;
          };
        },
        killDuringPut: (key, bytes) =>
          killDuringPutIf(prefix, key, bytes, 'put'),
      };
    },
  });

  conditionalWriteConformance({
    name: 'S3Backend',
    domain: 'shared',
    hooks: ['restart', 'breakWrites', 'killDuringPutIf'],
    timeout: 30_000,
    open: async () => {
      await ready(config);
      const prefix = freshPrefix('conformance');
      // While broken, every PUT reaches the store with half its body, as an
      // upload cut off partway would. The signed payload hash no longer
      // matches, so the store must refuse it.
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
      const open = () => s3Backend(config, prefix, { fetch: send });
      return {
        backend: open(),
        // Another client of the bucket, as a second node would hold one.
        peer: open,
        restart: async () => open(),
        breakWrites: async () => {
          broken = true;
          return async () => {
            broken = false;
          };
        },
        killDuringPutIf: (key, bytes, expected) =>
          killDuringPutIf(prefix, key, bytes, expected),
      };
    },
  });

  describe('S3Backend on a real store', () => {
    test('a prefix holds its own keys and nothing of a neighbour', async () => {
      await ready(config);
      const base = freshPrefix('isolation');
      const a = s3Backend(config, `${base}a`);
      const ab = s3Backend(config, `${base}ab`);
      await a.put('k', enc('a'));
      await ab.put('k', enc('ab'));
      expect(await a.list('')).toEqual(['k']);
      expect(dec((await a.get('k'))!)).toBe('a');
      expect(dec((await ab.get('k'))!)).toBe('ab');
    });

    test('keys S3 or MinIO treat specially round-trip through list', async () => {
      await ready(config);
      const backend = s3Backend(config, freshPrefix('keys'));
      const keys = [
        'repo/../x',
        'repo/a//b/',
        'repo/.',
        "repo/sp ace!'()*",
        'repo/ünïcødé',
        'repo/漢字/🙂',
      ];
      for (const key of keys) await backend.put(key, enc(key));
      expect([...(await backend.list('repo/'))].sort()).toEqual(
        [...keys].sort()
      );
      for (const key of keys) expect(dec((await backend.get(key))!)).toBe(key);
      expect(await backend.list('repo/a//')).toEqual(['repo/a//b/']);
      expect(await backend.list('repo/b')).toEqual([]);
    });

    test('a scan reads a page per call and replay nonces stay hidden', async () => {
      await ready(config);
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

    test("a store nested under another store's nonce path does not break it", async () => {
      await ready(config);
      const parent = freshPrefix('nested');
      await s3Backend(config, `${parent}nonce/blue/`).put('k', enc('v'));
      const input = {
        key: 'e'.repeat(64),
        now: 1_000,
        expiresAt: 2_000,
        capacity: 10,
      };
      expect((await s3Backend(config, parent).consumeNonce(input)).status).toBe(
        'consumed'
      );
    });

    test('a nonce consumed by one process is a replay for the next', async () => {
      await ready(config);
      const prefix = freshPrefix('nonce');
      const first = s3Backend(config, prefix);
      const input = {
        key: 'c'.repeat(64),
        now: 1_000,
        expiresAt: 2_000,
        capacity: 10,
      };
      expect((await first.consumeNonce(input)).status).toBe('consumed');
      // A different endpoint spelling shares no in-process index, as another
      // process would not, so only the bucket can refuse the second use.
      const other = s3Backend(config, prefix, {
        endpoint: config.endpoint.includes('127.0.0.1')
          ? config.endpoint.replace('127.0.0.1', 'localhost')
          : config.endpoint.replace('localhost', '127.0.0.1'),
      });
      expect((await other.consumeNonce(input)).status).toBe('replayed');
      // Past its expiry the nonce is cleaned from the bucket.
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
