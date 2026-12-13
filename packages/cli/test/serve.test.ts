import { Identity, ready } from '@thaddeus.run/identity';
import { encodeHeadRecord, signHead } from '@thaddeus.run/log';
import { FileBackend, S3Backend } from '@thaddeus.run/persist';
import {
  type Bundle,
  decodeBundle,
  DEFAULT_ATTESTATION_RATE_LIMIT,
  DEFAULT_MAX_REQUEST_BODY_BYTES,
  MAX_ATTESTATION_RATE_LIMIT,
  MAX_REPLAY_NONCE_CAPACITY,
  NODE_KEY_PREFIX,
  REQUEST_SKEW_MS,
  signRequest,
} from '@thaddeus.run/server';
import { PROTOCOL_VERSION } from '@thaddeus.run/server/protocol';
import { publicDid } from '@thaddeus.run/store';
import { AwsClient } from 'aws4fetch';
import type { Subprocess } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { run } from '../src/run';
import { startServer } from '../src/serve';
import { VERSION } from '../src/version';

beforeAll(async () => {
  await ready();
});

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-serve-'));
const bin = resolve(import.meta.dir, '..', 'src', 'bin.ts');
const processes = new Set<Subprocess>();
const encoder = new TextEncoder();

afterAll(() => {
  for (const child of processes) {
    child.kill('SIGCONT');
    child.kill('SIGKILL');
  }
  rmSync(tmp, { recursive: true, force: true });
});

function signedHeaders(path: string, body: Uint8Array, signer: Identity) {
  const signed = signRequest(
    'POST',
    path,
    body,
    signer,
    new Date().toISOString()
  );
  return {
    'x-thaddeus-did': signed.did,
    'x-thaddeus-timestamp': signed.timestamp,
    'x-thaddeus-nonce': signed.nonce,
    'x-thaddeus-signature': signed.signature,
  };
}

function exactRepoBody(
  limit: number,
  fill: string,
  signer: Identity,
  name: string
): Uint8Array {
  const head = encodeHeadRecord(
    signHead(
      { repo: name, view: 'main', version: 0, previous: null, heads: [] },
      signer
    )
  );
  const base = { name, head, padding: '' };
  const emptyLength = encoder.encode(JSON.stringify(base)).byteLength;
  return encoder.encode(
    JSON.stringify({ ...base, padding: fill.repeat(limit - emptyLength) })
  );
}

function spawnServe(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', bin, 'serve', '--port', '0', ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  processes.add(proc);
  void proc.exited.then(() => processes.delete(proc));
  let stdout = '';
  let stderr = '';
  const drain = async (
    stream: ReadableStream<Uint8Array>,
    add: (text: string) => void
  ) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream)
      add(decoder.decode(chunk, { stream: true }));
  };
  void drain(proc.stdout, (t) => (stdout += t));
  void drain(proc.stderr, (t) => (stderr += t));
  const output = () => `${stdout}${stderr}`;
  return {
    proc,
    output,
    url: async () => {
      const deadline = performance.now() + 30_000;
      for (;;) {
        const match = /thaddeus serving on (http:\/\/localhost:\d+)/.exec(
          stdout
        );
        if (match?.[1] !== undefined) return match[1];
        if (proc.exitCode !== null || performance.now() > deadline) {
          throw new Error(`serve did not start: ${output()}`);
        }
        await Bun.sleep(20);
      }
    },
  };
}

describe('startServer and CLI serve options', () => {
  test('serves /repos, /version, and a full CLI create/clone/push flow over HTTP', async () => {
    expect(DEFAULT_MAX_REQUEST_BODY_BYTES).toBe(16 * 1024 * 1024);
    const s = startServer({ dataDir: mkdtempSync(join(tmp, 'srv-')), port: 0 });
    try {
      const reposRes = await fetch(`${s.url}/repos`);
      expect(reposRes.status).toBe(200);
      expect(await reposRes.json()).toEqual({
        repos: [],
        owners: {},
        nextCursor: null,
      });

      const verRes = await fetch(`${s.url}/version`);
      expect(verRes.status).toBe(200);
      expect(verRes.headers.get('x-thaddeus-version')).toBe(VERSION);
      expect(await verRes.json()).toEqual({
        version: VERSION,
        protocol: PROTOCOL_VERSION,
      });

      const home = mkdtempSync(join(tmp, 'home-'));
      const e = (cwd: string) => ({ cwd, home, out: () => {} });
      expect(await run(['identity', 'init'], e(home))).toBe(0);
      expect(await run(['create', s.url, 'proj'], e(home))).toBe(0);
      const a = mkdtempSync(join(tmp, 'a-'));
      expect(await run(['clone', s.url, 'proj', a], e(a))).toBe(0);
      writeFileSync(join(a, 'readme.md'), '# hi');
      expect(await run(['push'], e(a))).toBe(0);
      const b = mkdtempSync(join(tmp, 'b-'));
      expect(await run(['clone', s.url, 'proj', b], e(b))).toBe(0);
      expect(readFileSync(join(b, 'readme.md'), 'utf8')).toBe('# hi');
    } finally {
      await s.stop();
    }
  });

  test('rejects invalid programmatic limits and replay controls before binding', () => {
    const dir = () => mkdtempSync(join(tmp, 'bad-'));
    for (const v of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
      expect(() =>
        startServer({ dataDir: dir(), port: 0, maxRequestBodyBytes: v })
      ).toThrow(RangeError);
    }
    expect(() =>
      startServer({
        dataDir: dir(),
        port: 0,
        maxRequestBodyBytes: null as unknown as number,
      })
    ).toThrow(TypeError);
    expect(() =>
      startServer({
        dataDir: dir(),
        port: 0,
        maxRequestBodyBytes: 1_024,
        maxReputationArchiveBytes: 1_025,
      })
    ).toThrow(RangeError);
    expect(() =>
      startServer({
        dataDir: dir(),
        port: 0,
        defaultPageSize: 2,
        maxPageSize: 1,
      })
    ).toThrow(RangeError);
    expect(() =>
      startServer({
        dataDir: dir(),
        port: 0,
        replayNonceCapacity: MAX_REPLAY_NONCE_CAPACITY + 1,
      })
    ).toThrow(RangeError);
    expect(() =>
      startServer({
        dataDir: dir(),
        port: 0,
        requestSkewMs: REQUEST_SKEW_MS + 1,
      })
    ).toThrow(RangeError);
  });

  test('validates CLI limit, replay, and attestation flags, warns on --host, and hides KMS IDs on error', async () => {
    const cli = async (args: string[], home = tmp) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await run(['serve', ...args], {
        cwd: tmp,
        home,
        out: (l) => out.push(l),
        err: (l) => err.push(l),
      });
      return { code, out, err };
    };

    for (const [flag, bad] of [
      ['--max-request-body-bytes', '0'],
      ['--max-request-body-bytes', '1e3'],
      ['--replay-nonce-capacity', String(MAX_REPLAY_NONCE_CAPACITY + 1)],
      ['--request-skew-ms', String(REQUEST_SKEW_MS + 1)],
      ['--attestation-rate-limit', String(MAX_ATTESTATION_RATE_LIMIT + 1)],
      ['--repo-cache-bytes', '0'],
    ]) {
      const res = await cli([flag, bad]);
      expect(res.code).toBe(2);
      expect(res.out).toEqual([`invalid ${flag}: ${bad}`]);
    }
    expect(
      (
        await cli([
          '--max-reputation-archive-bytes',
          '10',
          '--max-field-bytes',
          '11',
        ])
      ).code
    ).toBe(2);
    expect(
      (
        await cli([
          '--host',
          '--attestation-aws-kms-key-arn',
          'arn:aws:kms:eu-west-1:123456789012:key/12345678-1234-1234-1234-123456789012',
        ])
      ).code
    ).toBe(2);
    expect(
      (
        await cli([
          '--attestation-rate-limit',
          String(DEFAULT_ATTESTATION_RATE_LIMIT),
        ])
      ).code
    ).toBe(2);

    const sensitive = 'alias/private-infrastructure-name';
    const kmsFail = await cli(['--attestation-aws-kms-key-arn', sensitive]);
    expect(kmsFail.code).toBe(1);
    expect(kmsFail.out).toEqual([
      'error: AWS KMS attester startup validation failed',
    ]);
    expect(kmsFail.out.join('\n')).not.toContain(sensitive);

    const hostHome = mkdtempSync(join(tmp, 'host-home-'));
    expect(
      await run(['identity', 'init'], {
        cwd: tmp,
        home: hostHome,
        out: () => {},
      })
    ).toBe(0);
    const occupied = Bun.serve({ port: 0, fetch: () => new Response('busy') });
    try {
      const res = await cli(
        ['--host', '--port', String(occupied.port)],
        hostHome
      );
      expect(res.code).toBe(1);
      expect(res.err).toContain(
        'warning: serve --host loads a local private signing seed; use AWS KMS in production'
      );
    } finally {
      await occupied.stop(true);
    }
  });

  test('enforces declared, streamed, native, and concurrent body limits with Prometheus metrics', async () => {
    const limit = 1_024;
    const server = startServer({
      dataDir: mkdtempSync(join(tmp, 'body-limit-')),
      port: 0,
      maxRequestBodyBytes: limit,
      maxReputationArchiveBytes: limit,
      maxFieldBytes: limit,
    });
    const signer = Identity.create();
    try {
      const exact = exactRepoBody(limit, 'a', signer, 'boundary-a');
      expect(exact.byteLength).toBe(limit);
      expect(
        (
          await fetch(`${server.url}/repos`, {
            method: 'POST',
            headers: signedHeaders('/repos', exact, signer),
            body: exact,
          })
        ).status
      ).toBe(201);

      const streamed = exactRepoBody(limit, 'b', signer, 'boundary-b');
      expect(
        (
          await fetch(`${server.url}/repos`, {
            method: 'POST',
            headers: {
              ...signedHeaders('/repos', streamed, signer),
              connection: 'close',
            },
            body: new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(streamed.subarray(0, 31));
                c.enqueue(streamed.subarray(31));
                c.close();
              },
            }),
          })
        ).status
      ).toBe(201);

      const overs = await Promise.all(
        Array.from({ length: 4 }, () =>
          fetch(`${server.url}/repos`, {
            method: 'POST',
            headers: { connection: 'close' },
            body: new Uint8Array(limit + 1),
          })
        )
      );
      expect(overs.map((r) => r.status)).toEqual([413, 413, 413, 413]);
      expect(await overs[0].json()).toEqual({
        error: 'request body too large',
        code: 'too_large',
        maxBytes: limit,
      });

      const streamedOver = await fetch(`${server.url}/repos`, {
        method: 'POST',
        headers: { connection: 'close' },
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(512));
            c.enqueue(new Uint8Array(513));
            c.close();
          },
        }),
      });
      expect(streamedOver.status).toBe(413);

      const nativeOver = await fetch(`http://127.0.0.1:${server.port}/repos`, {
        method: 'POST',
        body: new Uint8Array(limit + 2),
      });
      expect(nativeOver.status).toBe(413);
      expect(await nativeOver.text()).toBe('');

      const metricsRes = await fetch(`${server.url}/metrics`);
      const metrics = await metricsRes.text();
      expect(metricsRes.headers.get('content-type')).toBe(
        'text/plain; version=0.0.4; charset=utf-8'
      );
      expect(metrics).toContain('thaddeus_http_request_body_limit_bytes 1024');
      expect(metrics.split('\n')).toContain(
        'thaddeus_http_request_body_rejections_total{reason="declared_too_large"} 4'
      );
      expect(metrics.split('\n')).toContain(
        'thaddeus_http_request_body_rejections_total{reason="streamed_too_large"} 1'
      );
      expect((await fetch(`${server.url}/repos`)).status).toBe(200);
    } finally {
      await server.stop();
    }
  });

  test('restarts on the same port with durable state, replay rejection, and limit enforcement', async () => {
    const root = mkdtempSync(join(tmp, 'restart-'));
    const signer = Identity.create();
    const body = exactRepoBody(1_024, 'p', signer, 'persisted');
    const headers = signedHeaders('/repos', body, signer);
    const opts = {
      dataDir: root,
      maxRequestBodyBytes: 1_024,
      maxReputationArchiveBytes: 1_024,
      maxFieldBytes: 1_024,
    };
    let server = startServer({ ...opts, port: 0 });
    const port = server.port;
    try {
      expect(
        (await fetch(`${server.url}/repos`, { method: 'POST', headers, body }))
          .status
      ).toBe(201);
    } finally {
      await server.stop();
    }

    server = startServer({ ...opts, port });
    try {
      const replayed = await fetch(`${server.url}/repos`, {
        method: 'POST',
        headers,
        body,
      });
      expect(replayed.status).toBe(401);
      expect(await replayed.json()).toEqual({
        error: 'unsigned or invalid request',
        code: 'unsigned',
      });
      expect(
        (
          await fetch(`${server.url}/repos`, {
            method: 'POST',
            body: new Uint8Array(1_025),
          })
        ).status
      ).toBe(413);
      const repos = (await (await fetch(`${server.url}/repos`)).json()) as {
        repos: string[];
      };
      expect(repos.repos).toContain('persisted');
    } finally {
      await server.stop();
    }
  });

  test('promotes scheduled reveals automatically so an outsider can clone decrypted content', async () => {
    const s = startServer({
      dataDir: mkdtempSync(join(tmp, 'reveal-')),
      port: 0,
      revealIntervalMs: 10,
    });
    try {
      const home = mkdtempSync(join(tmp, 'rev-home-'));
      const work = mkdtempSync(join(tmp, 'rev-work-'));
      const e = (cwd: string) => ({ cwd, home, out: () => {} });
      await run(['identity', 'init'], e(home));
      await run(['create', s.url, 'reveal'], e(home));
      await run(['clone', s.url, 'reveal', work], e(work));
      writeFileSync(join(work, 'news.md'), 'public now');
      expect(await run(['push'], e(work))).toBe(0);
      const at = new Date(Date.now() + 40).toISOString();
      expect(
        await run(['schedule-reveal', 'news.md', '--at', at], e(work))
      ).toBe(0);

      let promoted = false;
      const deadline = Date.now() + 2_000;
      while (!promoted && Date.now() < deadline) {
        const res = await fetch(`${s.url}/repos/reveal/pull?view=main`);
        const bundle = decodeBundle((await res.json()) as Bundle);
        promoted = bundle.caps.some((c) => c.grantee === publicDid());
        if (!promoted) await Bun.sleep(10);
      }
      expect(promoted).toBe(true);

      const outsiderHome = mkdtempSync(join(tmp, 'out-home-'));
      const outsider = mkdtempSync(join(tmp, 'out-work-'));
      const oe = (cwd: string) => ({ cwd, home: outsiderHome, out: () => {} });
      await run(['identity', 'init'], oe(outsiderHome));
      expect(
        await run(['clone', s.url, 'reveal', outsider], oe(outsider))
      ).toBe(0);
      expect(readFileSync(join(outsider, 'news.md'), 'utf8')).toBe(
        'public now'
      );
    } finally {
      await s.stop();
    }
  });
});

describe('serve node guard', () => {
  test('refuses a live duplicate serve and takes over a SIGSTOP-paused serve concurrently', async () => {
    // Run both 10s heartbeat-observation flows in parallel over isolated data dirs.
    const refuseFlow = async () => {
      const data = mkdtempSync(join(tmp, 'node-refuse-'));
      const first = spawnServe(['--data', data]);
      const url = await first.url();
      const second = spawnServe(['--data', data]);
      expect(await second.proc.exited).toBe(1);
      expect(second.output()).toContain('waiting 10.0 s');
      expect(second.output()).toContain(
        'error: another thaddeus server is running on this store'
      );
      expect((await fetch(`${url}/repos`)).status).toBe(200);
      expect(await new FileBackend(data).list(NODE_KEY_PREFIX)).toHaveLength(1);

      first.proc.kill('SIGTERM');
      expect(await first.proc.exited).toBe(0);
      expect(await new FileBackend(data).list(NODE_KEY_PREFIX)).toEqual([]);
      const third = spawnServe(['--data', data]);
      await third.url();
      expect(third.output()).not.toContain('waiting');
      third.proc.kill('SIGINT');
      expect(await third.proc.exited).toBe(0);
    };

    const pausedFlow = async () => {
      const data = mkdtempSync(join(tmp, 'node-paused-'));
      const first = spawnServe(['--data', data]);
      const firstUrl = await first.url();
      first.proc.kill('SIGSTOP');
      await Bun.sleep(50);

      const owner = Identity.create();
      const body = exactRepoBody(512, 'h', owner, 'held');
      const held = fetch(`${firstUrl}/repos`, {
        method: 'POST',
        headers: signedHeaders('/repos', body, owner),
        body,
      }).then(
        (r) => r.status,
        (err: unknown) => (err instanceof Error ? err.message : 'failed')
      );

      const second = spawnServe(['--data', data]);
      const secondUrl = await second.url();
      expect(second.output()).toContain('waiting 10.0 s');

      first.proc.kill('SIGCONT');
      expect(await first.proc.exited).toBe(1);
      expect(first.output()).toContain('This server has stopped serving.');
      expect(await held).not.toBe(201);
      expect(
        await new FileBackend(data).get('repo/held/meta/repo')
      ).toBeUndefined();
      expect(
        (
          (await (await fetch(`${secondUrl}/repos`)).json()) as {
            repos: string[];
          }
        ).repos
      ).toEqual([]);
      second.proc.kill('SIGTERM');
      expect(await second.proc.exited).toBe(0);
    };

    await Promise.all([refuseFlow(), pausedFlow()]);
  }, 60_000);

  test('handles SIGTERM while waiting and immediate Linux SIGKILL replacement', async () => {
    const data = mkdtempSync(join(tmp, 'node-fast-'));
    const first = spawnServe(['--data', data]);
    await first.url();
    const waiter = spawnServe(['--data', data]);
    const deadline = performance.now() + 15_000;
    while (!waiter.output().includes('waiting 10.0 s')) {
      if (performance.now() > deadline) throw new Error(waiter.output());
      await Bun.sleep(20);
    }
    waiter.proc.kill('SIGTERM');
    expect(await waiter.proc.exited).toBe(0);
    expect(waiter.output()).toContain('stopped before serving');
    expect(await new FileBackend(data).list(NODE_KEY_PREFIX)).toHaveLength(1);

    if (
      existsSync('/proc/sys/kernel/random/boot_id') &&
      existsSync('/proc/self/ns/pid')
    ) {
      first.proc.kill('SIGKILL');
      await first.proc.exited;
      const started = performance.now();
      const replacement = spawnServe(['--data', data]);
      await replacement.url();
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(replacement.output()).not.toContain('waiting');
      replacement.proc.kill('SIGTERM');
      expect(await replacement.proc.exited).toBe(0);
    } else {
      first.proc.kill('SIGTERM');
      expect(await first.proc.exited).toBe(0);
    }
  }, 45_000);

  const s3Endpoint = process.env.THADDEUS_TEST_S3_ENDPOINT;
  test.skipIf(s3Endpoint === undefined || s3Endpoint === '')(
    'a second serve on the same S3 prefix exits 1',
    async () => {
      const bucket = process.env.THADDEUS_TEST_S3_BUCKET ?? 'thaddeus-test';
      const region = process.env.THADDEUS_TEST_S3_REGION ?? 'us-east-1';
      const credentials = {
        accessKeyId: process.env.THADDEUS_TEST_S3_ACCESS_KEY_ID!,
        secretAccessKey: process.env.THADDEUS_TEST_S3_SECRET_ACCESS_KEY!,
      };
      const created = await new AwsClient({
        ...credentials,
        service: 's3',
        region,
        retries: 0,
      }).fetch(new URL(`/${bucket}/`, s3Endpoint).toString(), {
        method: 'PUT',
      });
      const answer = await created.text();
      expect(
        created.status === 200 ||
          /BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(answer)
      ).toBe(true);
      const prefix = `test/serve-node-${process.pid}-${Date.now()}/`;
      const store = new S3Backend({
        bucket,
        endpoint: s3Endpoint!,
        region,
        credentials,
        prefix,
      });
      const args = [
        '--s3',
        `s3://${bucket}/${prefix}`,
        '--s3-endpoint',
        s3Endpoint!,
        '--s3-region',
        region,
        '--s3-path-style',
      ];
      const env = {
        AWS_ACCESS_KEY_ID: credentials.accessKeyId,
        AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      };
      const first = spawnServe(args, env);
      await first.url();
      const second = spawnServe(args, env);
      expect(await second.proc.exited).toBe(1);
      expect(second.output()).toContain(
        'error: another thaddeus server is running on this store'
      );
      expect(await store.list(NODE_KEY_PREFIX)).toHaveLength(1);
      first.proc.kill('SIGTERM');
      expect(await first.proc.exited).toBe(0);
      expect(await store.list(NODE_KEY_PREFIX)).toEqual([]);
    },
    90_000
  );
});
