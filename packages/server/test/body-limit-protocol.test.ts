import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  SERVER_VERSION_HEADER,
} from '../src/protocol';
import { createServer, DEFAULT_MAX_REQUEST_BODY_BYTES } from '../src/server';
import { signRequest } from '../src/sign';
import { createRepoBody, enc, get, post } from './helpers';

beforeAll(ready);

const VERSION = '9.9.9-test';

function chunkedBody(
  chunks: readonly Uint8Array[],
  hooks: { cancelled?: () => void } = {}
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() {
      hooks.cancelled?.();
    },
  });
}

function unpulledStream(counts: { pulls: number; cancels: number }) {
  return new ReadableStream<Uint8Array>({
    pull() {
      counts.pulls += 1;
      throw new Error('stream must not be pulled');
    },
    cancel() {
      counts.cancels += 1;
    },
  });
}

const limitServer = (maxRequestBodyBytes: number) =>
  createServer({
    backend: new MemoryBackend(),
    maxRequestBodyBytes,
    maxReputationArchiveBytes: maxRequestBodyBytes,
    maxFieldBytes: maxRequestBodyBytes,
  });

describe('request body limits and wire protocol version', () => {
  test('body limit defaults to 16 MiB and rejects unsafe config', () => {
    expect(DEFAULT_MAX_REQUEST_BODY_BYTES).toBe(16 * 1024 * 1024);
    for (const v of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expect(() =>
        createServer({ backend: new MemoryBackend(), maxRequestBodyBytes: v })
      ).toThrow(RangeError);
    }
    expect(() =>
      createServer({
        backend: new MemoryBackend(),
        maxRequestBodyBytes: null as unknown as number,
      })
    ).toThrow(TypeError);
  });

  test('rejects declared oversize and malformed Content-Length without pulling and exposes clean metrics', async () => {
    const server = limitServer(4);
    const counts = { pulls: 0, cancels: 0 };
    const marker = 'private-request-marker';

    const over = await server.fetch(
      new Request('http://t/repos', {
        method: 'POST',
        headers: { 'content-length': '5', 'x-marker': marker },
        body: unpulledStream(counts),
      })
    );
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({
      error: 'request body too large',
      code: 'too_large',
      maxBytes: 4,
    });
    expect(counts).toEqual({ pulls: 0, cancels: 1 });
    expect(await (await get(server, '/repos')).json()).toEqual({
      repos: [],
      owners: {},
      nextCursor: null,
    });

    const invalid = [
      '-1',
      '1.5',
      '+1',
      '1, 2',
      'not-a-number',
      '9007199254740992',
    ];
    for (const cl of invalid) {
      const res = await server.fetch(
        new Request('http://t/repos', {
          method: 'POST',
          headers: { 'content-length': cl },
          body: unpulledStream(counts),
        })
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'invalid content-length header',
        code: 'malformed',
      });
    }
    expect(counts).toEqual({ pulls: 0, cancels: 1 + invalid.length });

    const metricsRes = await get(server, '/metrics');
    expect(metricsRes.headers.get('content-type')).toBe(
      'text/plain; version=0.0.4; charset=utf-8'
    );
    expect(metricsRes.headers.get('cache-control')).toBe('no-store');
    const metrics = await metricsRes.text();
    const lines = metrics.split('\n');
    expect(lines).toContain(
      'thaddeus_http_request_body_rejections_total{reason="declared_too_large"} 1'
    );
    expect(lines).toContain(
      `thaddeus_http_request_body_rejections_total{reason="invalid_content_length"} ${invalid.length}`
    );
    expect(metrics).toContain('thaddeus_http_request_body_limit_bytes 4');
    expect(metrics).toContain(
      'thaddeus_http_request_body_transport_limit_bytes 5'
    );
    expect(metrics).not.toContain(marker);
    expect(metrics).not.toContain('/repos');
  });

  test('streams through inclusive boundary, rejects overflow/understated CL, and coalesces tiny chunks', async () => {
    const small = limitServer(4);
    expect(
      (
        await small.fetch(
          new Request('http://t/repos', {
            method: 'POST',
            body: chunkedBody([new Uint8Array(2), new Uint8Array(2)]),
          })
        )
      ).status
    ).toBe(401);

    let cancelled = 0;
    expect(
      (
        await small.fetch(
          new Request('http://t/repos', {
            method: 'POST',
            body: chunkedBody([new Uint8Array(2), new Uint8Array(3)], {
              cancelled: () => {
                cancelled += 1;
              },
            }),
          })
        )
      ).status
    ).toBe(413);
    expect(cancelled).toBe(1);

    expect(
      (
        await small.fetch(
          new Request('http://t/repos', {
            method: 'POST',
            headers: { 'content-length': '4' },
            body: chunkedBody([new Uint8Array(4), new Uint8Array(1)]),
          })
        )
      ).status
    ).toBe(413);
    expect((await (await get(small, '/metrics')).text()).split('\n')).toContain(
      'thaddeus_http_request_body_rejections_total{reason="streamed_too_large"} 2'
    );

    const maxBytes = 160 * 1_024 + 17;
    const big = limitServer(maxBytes);
    const signer = Identity.create();
    const base = { ...createRepoBody('boundary', signer), padding: '' };
    const prefix = enc(JSON.stringify(base));
    const body = enc(
      JSON.stringify({
        ...base,
        padding: 'x'.repeat(maxBytes - prefix.length),
      })
    );
    const h = signRequest(
      'POST',
      '/repos',
      body,
      signer,
      new Date().toISOString()
    );
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === body.byteLength) {
          controller.close();
          return;
        }
        const next =
          offset < 4_096
            ? offset + 1
            : offset < 60 * 1_024
              ? 60 * 1_024
              : offset < 130 * 1_024
                ? 130 * 1_024
                : body.byteLength;
        controller.enqueue(body.subarray(offset, next));
        offset = next;
      },
    });
    const ok = await big.fetch(
      new Request('http://t/repos', {
        method: 'POST',
        headers: {
          'x-thaddeus-did': h.did,
          'x-thaddeus-timestamp': h.timestamp,
          'x-thaddeus-nonce': h.nonce,
          'x-thaddeus-signature': h.signature,
        },
        body: stream,
      })
    );
    expect(offset).toBe(maxBytes);
    expect(ok.status).toBe(201);
  });

  test('cancels unpulled bodies on route exits and turns stream errors into stable 400', async () => {
    const server = limitServer(8);
    const counts = { pulls: 0, cancels: 0 };

    expect(
      (
        await server.fetch(
          new Request('http://t/repos/example', {
            method: 'DELETE',
            body: unpulledStream(counts),
          })
        )
      ).status
    ).toBe(401);
    const malformed = await server.fetch(
      new Request('http://t/repos/%E0%A4%A/push', {
        method: 'POST',
        body: unpulledStream(counts),
      })
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: 'malformed path',
      code: 'malformed',
    });
    expect(counts).toEqual({ pulls: 0, cancels: 2 });

    const broken = await server.fetch(
      new Request('http://t/repos', {
        method: 'POST',
        body: new ReadableStream<Uint8Array>({
          pull() {
            throw new Error('adversarial stream failure');
          },
        }),
      })
    );
    expect(broken.status).toBe(400);
    expect(await broken.json()).toEqual({
      error: 'invalid request body',
      code: 'malformed',
    });
    expect(await (await get(server, '/repos')).json()).toEqual({
      repos: [],
      owners: {},
      nextCursor: null,
    });
  });

  test('GET /version and every response (including errors and quotas) carry protocol headers', async () => {
    const defaultSrv = createServer({ backend: new MemoryBackend() });
    expect(await (await get(defaultSrv, '/version')).json()).toEqual({
      version: 'unknown',
      protocol: PROTOCOL_VERSION,
    });
    await defaultSrv.close();

    const srv = createServer({
      backend: new MemoryBackend(),
      version: VERSION,
      quotas: { maxRepositories: 1 },
    });
    const vRes = await get(srv, '/version');
    expect(vRes.status).toBe(200);
    expect(await vRes.json()).toEqual({
      version: VERSION,
      protocol: PROTOCOL_VERSION,
    });

    for (const path of [
      '/repos',
      '/no/such/path',
      '/metrics',
      '/version',
      '/repos/%E0%A4%A',
    ]) {
      const res = await get(srv, path);
      expect(res.headers.get(PROTOCOL_HEADER)).toBe('1');
      expect(res.headers.get(SERVER_VERSION_HEADER)).toBe(VERSION);
    }

    const a = Identity.create();
    const ok = await post(srv, '/repos', createRepoBody('acme/web', a), a, {
      headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
    });
    expect(ok.status).toBe(201);
    const quota = await post(srv, '/repos', createRepoBody('acme/other', a), a);
    expect(quota.status).toBe(403);
    expect(quota.headers.get(PROTOCOL_HEADER)).toBe('1');
    expect(quota.headers.get(SERVER_VERSION_HEADER)).toBe(VERSION);
    await srv.close();
  });

  test('protocol mismatch returns 426 before auth, cancels unpulled body, and rejects non-exact values', async () => {
    const srv = createServer({
      backend: new MemoryBackend(),
      version: VERSION,
    });
    const a = Identity.create();

    const signedRes = await post(
      srv,
      '/repos',
      createRepoBody('acme/web', a),
      a,
      { headers: { [PROTOCOL_HEADER]: '2' } }
    );
    expect(signedRes.status).toBe(426);
    expect(signedRes.headers.get(PROTOCOL_HEADER)).toBe('1');
    expect(signedRes.headers.get(SERVER_VERSION_HEADER)).toBe(VERSION);
    const body = (await signedRes.json()) as {
      error: string;
      code: string;
      serverProtocol: number;
      clientProtocol: string;
    };
    expect(body).toEqual({
      error: `protocol mismatch: this server speaks protocol 1 (thaddeus ${VERSION}) and the client sent 2. Install a thaddeus CLI that speaks protocol 1.`,
      code: 'protocol_mismatch',
      serverProtocol: 1,
      clientProtocol: '2',
    });

    const unsignedRes = await srv.fetch(
      new Request('http://t/repos', {
        method: 'POST',
        body: JSON.stringify({ name: 'x' }),
        headers: { [PROTOCOL_HEADER]: '2' },
      })
    );
    expect(unsignedRes.status).toBe(426);
    expect(await unsignedRes.json()).toEqual(body);

    const counts = { pulls: 0, cancels: 0 };
    expect(
      (
        await srv.fetch(
          new Request('http://t/repos', {
            method: 'POST',
            headers: { [PROTOCOL_HEADER]: '2' },
            body: unpulledStream(counts),
          })
        )
      ).status
    ).toBe(426);
    expect(counts).toEqual({ pulls: 0, cancels: 1 });

    for (const value of ['', '0', '01', '1.0', '1, 1', 'one', '2']) {
      const res = await get(srv, '/version', { [PROTOCOL_HEADER]: value });
      expect(res.status).toBe(426);
      expect(await res.json()).toMatchObject({ clientProtocol: value });
    }
    expect(await (await get(srv, '/repos')).json()).toMatchObject({
      repos: [],
    });
    await srv.close();
  });
});
