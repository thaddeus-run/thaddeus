import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import type {
  Backend,
  ConsumeNonceInput,
  ConsumeNonceResult,
  ReplayNonceBackend,
} from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServer } from '../src/server';
import {
  DEFAULT_REPLAY_CACHE_CAPACITY,
  DEFAULT_REPLAY_NONCE_CAPACITY,
  MAX_REPLAY_NONCE_CAPACITY,
  ReplayNonceCache,
  replayNonceKey,
  REQUEST_SKEW_MS,
  type SignedHeaders,
  signRequest,
  verifyRequest,
} from '../src/sign';
import { createRepoBody, enc, get } from './helpers';

beforeAll(ready);
const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-replay-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const NOW = '2026-06-25T12:00:00.000Z';
const nowMs = Date.parse(NOW);
const sampleBody = enc('{"name":"acme/web"}');

function envelope(
  body: Uint8Array,
  signer: Identity,
  timestamp: string,
  nonce: string = crypto.randomUUID()
): SignedHeaders {
  return signRequest('POST', '/repos', body, signer, timestamp, nonce);
}

function repoReq(body: Uint8Array, signed: SignedHeaders): Request {
  return new Request('http://t/repos', {
    method: 'POST',
    body,
    headers: {
      'x-thaddeus-did': signed.did,
      'x-thaddeus-timestamp': signed.timestamp,
      'x-thaddeus-nonce': signed.nonce,
      'x-thaddeus-signature': signed.signature,
    },
  });
}

class FailingNonceBackend implements Backend, ReplayNonceBackend {
  readonly inner = new MemoryBackend();
  fail = true;
  put(key: string, bytes: Uint8Array) {
    return this.inner.put(key, bytes);
  }
  putIfAbsent(key: string, bytes: Uint8Array) {
    return this.inner.putIfAbsent(key, bytes);
  }
  get(key: string) {
    return this.inner.get(key);
  }
  openScan(prefix: string) {
    return this.inner.openScan(prefix);
  }
  list(prefix: string) {
    return this.inner.list(prefix);
  }
  delete(key: string) {
    return this.inner.delete(key);
  }
  consumeNonce(input: ConsumeNonceInput): Promise<ConsumeNonceResult> {
    return this.fail
      ? Promise.reject(new Error('adversarial-nonce-store-filename-marker'))
      : this.inner.consumeNonce(input);
  }
}

describe('request signing and durable replay protection', () => {
  test('verifyRequest enforces signature, body/nonce integrity, timestamp skew, and header shape', () => {
    const a = Identity.create();
    const h = signRequest('POST', '/repos', sampleBody, a, NOW, 'signed-nonce');
    expect(verifyRequest('POST', '/repos', sampleBody, h, nowMs)).toBe(a.did);
    expect(
      verifyRequest('POST', '/repos', enc('{"name":"evil"}'), h, nowMs)
    ).toBeNull();
    expect(
      verifyRequest(
        'POST',
        '/repos',
        sampleBody,
        { ...h, nonce: 'substituted-nonce' },
        nowMs
      )
    ).toBeNull();
    expect(
      verifyRequest('POST', '/repos', sampleBody, h, nowMs + 6 * 60 * 1000)
    ).toBeNull();
    expect(verifyRequest('POST', '/repos', sampleBody, null, nowMs)).toBeNull();
    expect(
      verifyRequest(
        'POST',
        '/repos',
        sampleBody,
        { ...h, signature: Buffer.from(new Uint8Array(10)).toString('base64') },
        nowMs
      )
    ).toBeNull();
    expect(
      verifyRequest(
        'POST',
        '/repos',
        sampleBody,
        signRequest('POST', '/repos', sampleBody, a, NOW, ''),
        nowMs
      )
    ).toBeNull();
    expect(
      verifyRequest(
        'POST',
        '/repos',
        sampleBody,
        signRequest('POST', '/repos', sampleBody, a, NOW, 'x'.repeat(129)),
        nowMs
      )
    ).toBeNull();

    expect(
      verifyRequest('POST', '/repos', sampleBody, h, nowMs + 1_000, 1_000)
    ).toBe(a.did);
    expect(
      verifyRequest('POST', '/repos', sampleBody, h, nowMs + 1_001, 1_000)
    ).toBeNull();
    expect(
      verifyRequest('POST', '/repos', sampleBody, h, nowMs, REQUEST_SKEW_MS + 1)
    ).toBeNull();
  });

  test('ReplayNonceCache enforces single-use, time-ordered pruning, boundary fail-closed, and opaque keys', () => {
    const a = Identity.create();
    const b = Identity.create();
    const cache = new ReplayNonceCache(1);
    const h1 = signRequest('POST', '/repos', sampleBody, a, NOW, 'nonce-once');
    const bad = {
      ...h1,
      signature: Buffer.from(new Uint8Array(64)).toString('base64'),
    };

    expect(
      verifyRequest('POST', '/repos', sampleBody, bad, nowMs, cache)
    ).toBeNull();
    expect(cache.size).toBe(0);
    expect(verifyRequest('POST', '/repos', sampleBody, h1, nowMs, cache)).toBe(
      a.did
    );
    expect(
      verifyRequest('POST', '/repos', sampleBody, h1, nowMs, cache)
    ).toBeNull();

    const atBoundary = new Date(nowMs + REQUEST_SKEW_MS).toISOString();
    const h2 = signRequest(
      'POST',
      '/repos',
      sampleBody,
      a,
      atBoundary,
      'second'
    );
    expect(
      verifyRequest('POST', '/repos', sampleBody, h2, nowMs, cache)
    ).toBeNull();
    const afterExpiry = nowMs + REQUEST_SKEW_MS + 1;
    const h3 = signRequest(
      'POST',
      '/repos',
      sampleBody,
      a,
      new Date(afterExpiry).toISOString(),
      'third'
    );
    expect(
      verifyRequest('POST', '/repos', sampleBody, h3, afterExpiry, cache)
    ).toBe(a.did);

    const multi = new ReplayNonceCache(2);
    expect(
      verifyRequest(
        'POST',
        '/repos',
        sampleBody,
        signRequest('POST', '/repos', sampleBody, a, NOW, 'shared'),
        nowMs,
        multi
      )
    ).toBe(a.did);
    expect(
      verifyRequest(
        'POST',
        '/repos',
        sampleBody,
        signRequest('POST', '/repos', sampleBody, b, NOW, 'shared'),
        nowMs,
        multi
      )
    ).toBe(b.did);

    const ordered = new ReplayNonceCache(2);
    expect(ordered.consume('did:key:z1', 'later', 200, 0)).toBe(true);
    expect(ordered.consume('did:key:z2', 'earlier', 100, 0)).toBe(true);
    expect(ordered.consume('did:key:z3', 'new', 300, 101)).toBe(true);
    expect(ordered.consume('did:key:z1', 'later', 200, 101)).toBe(false);

    expect(() => new ReplayNonceCache(0)).toThrow(RangeError);
    expect(() => new ReplayNonceCache(MAX_REPLAY_NONCE_CAPACITY + 1)).toThrow(
      RangeError
    );
    expect(DEFAULT_REPLAY_NONCE_CAPACITY).toBe(100_000);
    expect(DEFAULT_REPLAY_CACHE_CAPACITY).toBe(DEFAULT_REPLAY_NONCE_CAPACITY);
    const key = replayNonceKey(a.did, 'marker-nonce');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain(a.did);
    expect(replayNonceKey(b.did, 'marker-nonce')).not.toBe(key);
  });

  test('FileBackend persists consumed nonces across restart before route logic runs', async () => {
    const root = mkdtempSync(join(tmp, 'restart-'));
    const signer = Identity.create();
    const ts = new Date().toISOString();
    const body = enc(JSON.stringify(createRepoBody('restart', signer)));
    const signed = envelope(body, signer, ts, 'captured-restart-nonce');

    const first = createServer({ backend: new FileBackend(root) });
    expect((await first.fetch(repoReq(body, signed))).status).toBe(201);

    const restarted = createServer({ backend: new FileBackend(root) });
    const replay = await restarted.fetch(repoReq(body, signed));
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({
      error: 'unsigned or invalid request',
      code: 'unsigned',
    });

    const fresh = envelope(body, signer, ts, 'fresh-duplicate-nonce');
    expect((await restarted.fetch(repoReq(body, fresh))).status).toBe(409);
  });

  test('concurrent identical signed requests yield one mutation and replay rejections', async () => {
    const signer = Identity.create();
    const body = enc(JSON.stringify(createRepoBody('race', signer)));
    const signed = envelope(
      body,
      signer,
      new Date().toISOString(),
      'concurrent'
    );
    const server = createServer({ backend: new MemoryBackend() });

    const responses = await Promise.all(
      Array.from({ length: 12 }, () => server.fetch(repoReq(body, signed)))
    );
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 401)).toHaveLength(11);
  });

  test('capacity saturation returns 429 + Retry-After, cleans at expiry+1ms, and resists invalid poisoning', async () => {
    const a = Identity.create();
    const b = Identity.create();
    const start = Date.parse('2026-07-14T00:00:00.000Z');
    let clock = start;
    const body = enc('{"marker":"capacity"}');
    const server = createServer({
      backend: new MemoryBackend(),
      now: () => new Date(clock).toISOString(),
      replayNonceCapacity: 1,
    });

    const badSig = envelope(body, a, new Date(clock).toISOString(), 'bad-sig');
    badSig.signature = Buffer.from(new Uint8Array(64)).toString('base64');
    expect((await server.fetch(repoReq(body, badSig))).status).toBe(401);
    expect(
      (
        await server.fetch(
          repoReq(
            body,
            envelope(body, a, new Date(clock).toISOString(), 'x'.repeat(129))
          )
        )
      ).status
    ).toBe(401);

    expect(
      (
        await server.fetch(
          repoReq(
            body,
            envelope(body, a, new Date(clock).toISOString(), 'same')
          )
        )
      ).status
    ).toBe(400);

    const full = await server.fetch(
      repoReq(body, envelope(body, a, new Date(clock).toISOString(), 'two'))
    );
    expect(full.status).toBe(429);
    expect(full.headers.get('retry-after')).toBe('301');
    expect(await full.json()).toEqual({
      error: 'replay protection capacity exceeded',
      code: 'replay_capacity_exceeded',
    });

    clock = start + REQUEST_SKEW_MS;
    const atExpiry = envelope(body, b, new Date(clock).toISOString(), 'same');
    expect((await server.fetch(repoReq(body, atExpiry))).status).toBe(429);

    clock += 1;
    expect((await server.fetch(repoReq(body, atExpiry))).status).toBe(400);
    expect(await (await get(server, '/metrics')).text()).toContain(
      'thaddeus_replay_nonce_records_cleaned_total 1'
    );
  });

  test('narrow skew enforces its boundary and widening skew cannot reopen a consumed nonce', async () => {
    const backend = new MemoryBackend();
    const signer = Identity.create();
    const start = Date.parse('2026-07-14T00:00:10.000Z');
    const body = enc('{"marker":"skew"}');
    const narrow = createServer({
      backend,
      now: () => new Date(start).toISOString(),
      requestSkewMs: 1_000,
    });

    const boundary = envelope(
      body,
      signer,
      new Date(start - 1_000).toISOString(),
      'skew-boundary'
    );
    expect((await narrow.fetch(repoReq(body, boundary))).status).toBe(400);
    expect(
      (
        await narrow.fetch(
          repoReq(
            body,
            envelope(
              body,
              signer,
              new Date(start - 1_001).toISOString(),
              'skew-outside'
            )
          )
        )
      ).status
    ).toBe(401);

    const widened = createServer({
      backend,
      now: () => new Date(start + 2_000).toISOString(),
    });
    expect((await widened.fetch(repoReq(body, boundary))).status).toBe(401);
  });

  test('nonce storage failure returns 503 without mutating state', async () => {
    const backend = new FailingNonceBackend();
    const contexts: string[] = [];
    const signer = Identity.create();
    const body = enc(JSON.stringify(createRepoBody('must-not-exist', signer)));
    const server = createServer({
      backend,
      onError: (_error, context) => contexts.push(context.operation),
    });

    const res = await server.fetch(
      repoReq(body, envelope(body, signer, new Date().toISOString(), 'fail'))
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'replay protection unavailable',
      code: 'replay_store_unavailable',
    });
    expect(contexts).toEqual(['nonce-consumption']);
    expect(await (await get(server, '/repos')).json()).toEqual({
      repos: [],
      owners: {},
      nextCursor: null,
    });
  });

  test('metrics track fixed replay outcomes without leaking markers and config validates eagerly', async () => {
    const backend = new FailingNonceBackend();
    backend.fail = false;
    const signer = Identity.create();
    let clock = Date.parse('2026-07-14T00:00:00.000Z');
    const marker = 'private-path-did-nonce-signature-body-filename-marker';
    const body = enc(JSON.stringify({ marker }));
    const server = createServer({
      backend,
      now: () => new Date(clock).toISOString(),
      replayNonceCapacity: 1,
      requestSkewMs: REQUEST_SKEW_MS,
    });

    const accepted = envelope(
      body,
      signer,
      new Date(clock).toISOString(),
      marker
    );
    expect((await server.fetch(repoReq(body, accepted))).status).toBe(400);
    expect((await server.fetch(repoReq(body, accepted))).status).toBe(401);
    expect(
      (
        await server.fetch(
          repoReq(
            body,
            envelope(
              body,
              signer,
              new Date(clock).toISOString(),
              `${marker}-full`
            )
          )
        )
      ).status
    ).toBe(429);

    const invalid = envelope(
      body,
      signer,
      new Date(clock).toISOString(),
      'inv'
    );
    invalid.signature = 'invalid';
    expect((await server.fetch(repoReq(body, invalid))).status).toBe(401);

    clock += REQUEST_SKEW_MS + 1;
    expect(
      (
        await server.fetch(
          repoReq(
            body,
            envelope(
              body,
              signer,
              new Date(clock).toISOString(),
              `${marker}-ok`
            )
          )
        )
      ).status
    ).toBe(400);
    backend.fail = true;
    expect(
      (
        await server.fetch(
          repoReq(
            body,
            envelope(
              body,
              signer,
              new Date(clock).toISOString(),
              `${marker}-err`
            )
          )
        )
      ).status
    ).toBe(503);

    const metrics = await (await get(server, '/metrics')).text();
    expect(metrics).toContain('thaddeus_replay_nonce_capacity 1');
    expect(metrics).toContain(`thaddeus_request_skew_ms ${REQUEST_SKEW_MS}`);
    expect(metrics).toContain(
      'thaddeus_signed_request_outcomes_total{outcome="accepted"} 2'
    );
    expect(metrics).toContain(
      'thaddeus_signed_request_outcomes_total{outcome="invalid"} 1'
    );
    expect(metrics).toContain(
      'thaddeus_signed_request_outcomes_total{outcome="replayed"} 1'
    );
    expect(metrics).toContain(
      'thaddeus_signed_request_outcomes_total{outcome="capacity"} 1'
    );
    expect(metrics).toContain(
      'thaddeus_signed_request_outcomes_total{outcome="store_error"} 1'
    );
    expect(metrics).not.toContain(marker);
    expect(metrics).not.toContain(signer.did);

    expect(() =>
      createServer({
        backend: new MemoryBackend(),
        replayNonceCapacity: 1,
        replayCacheCapacity: 1,
      })
    ).toThrow('cannot both be set');
    for (const requestSkewMs of [0, 1.5, REQUEST_SKEW_MS + 1]) {
      expect(() =>
        createServer({ backend: new MemoryBackend(), requestSkewMs })
      ).toThrow(RangeError);
    }
  });
});
