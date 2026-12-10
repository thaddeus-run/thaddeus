import { Identity, ready } from '@thaddeus.run/identity';
import { encodeHeadRecord, signHead } from '@thaddeus.run/log';
import { FileBackend, S3Backend } from '@thaddeus.run/persist';
import { NODE_KEY_PREFIX, signRequest } from '@thaddeus.run/server';
import type { Backend } from '@thaddeus.run/store';
import { AwsClient } from 'aws4fetch';
import type { Subprocess } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// `thaddeus serve` refuses to start beside another server on its store, and a
// server that another one took the store over from stops serving. These run
// the real CLI as separate processes over one data directory, and over one
// bucket prefix when THADDEUS_TEST_S3_ENDPOINT names an S3 store.

const bin = resolve(import.meta.dir, '..', 'src', 'bin.ts');
const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-serve-node-'));
const processes = new Set<Subprocess>();

beforeAll(async () => {
  await ready();
});
afterAll(() => {
  for (const child of processes) {
    child.kill('SIGCONT');
    child.kill('SIGKILL');
  }
  rmSync(tmp, { recursive: true, force: true });
});

interface Serve {
  proc: Subprocess<'ignore', 'pipe', 'pipe'>;
  /** Everything printed so far, stdout then stderr. */
  output(): string;
  /** The URL once it prints `thaddeus serving on`. */
  url(): Promise<string>;
}

// Starts `thaddeus serve --port 0` with `args` and the environment `env`.
function serve(args: string[], env: Record<string, string> = {}): Serve {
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
  void drain(proc.stdout, (text) => (stdout += text));
  void drain(proc.stderr, (text) => (stderr += text));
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

async function nodeKeys(backend: Backend): Promise<readonly string[]> {
  return backend.list(NODE_KEY_PREFIX);
}

describe('serve on a data directory', () => {
  test('a second serve on the same --data exits 1 and the first keeps serving', async () => {
    const data = mkdtempSync(join(tmp, 'second-'));
    const first = serve(['--data', data]);
    const url = await first.url();
    const second = serve(['--data', data]);
    expect(await second.proc.exited).toBe(1);
    const lines = second.output().trim().split('\n');
    // It watched the first server's record for five heartbeats first.
    expect(
      lines.some((line) =>
        line.startsWith(
          "waiting 10.0 s to see whether this store's other server is still running (node "
        )
      )
    ).toBe(true);
    expect(lines.find((line) => line.startsWith('error: '))).toMatch(
      /^error: another thaddeus server is running on this store \(node [0-9a-f]{8} on .+, pid \d+, thaddeus .+, serving since .+\), and this server orders each repository's writes in its own process, so two servers on one store would overwrite each other's view updates\. Stop it first, or give each server its own store$/
    );
    expect((await fetch(`${url}/repos`)).status).toBe(200);
    expect(await nodeKeys(new FileBackend(data))).toHaveLength(1);

    // SIGTERM stops it cleanly and deletes its record, so the next server
    // starts without waiting.
    first.proc.kill('SIGTERM');
    expect(await first.proc.exited).toBe(0);
    expect(await nodeKeys(new FileBackend(data))).toEqual([]);
    const third = serve(['--data', data]);
    await third.url();
    expect(third.output()).not.toContain('waiting');
    third.proc.kill('SIGINT');
    expect(await third.proc.exited).toBe(0);
  }, 60_000);

  test('a second serve stopped while it waits exits 0 and deletes its record', async () => {
    const data = mkdtempSync(join(tmp, 'aborted-'));
    const first = serve(['--data', data]);
    await first.url();
    const second = serve(['--data', data]);
    const deadline = performance.now() + 30_000;
    while (!second.output().includes('waiting 10.0 s')) {
      if (performance.now() > deadline) throw new Error(second.output());
      await Bun.sleep(20);
    }
    const stopped = performance.now();
    second.proc.kill('SIGTERM');
    expect(await second.proc.exited).toBe(0);
    expect(performance.now() - stopped).toBeLessThan(5_000);
    expect(second.output()).toContain('stopped before serving');
    expect(await nodeKeys(new FileBackend(data))).toHaveLength(1);
    first.proc.kill('SIGTERM');
    expect(await first.proc.exited).toBe(0);
    expect(await nodeKeys(new FileBackend(data))).toEqual([]);
  }, 60_000);

  // Only Linux exposes the boot id and pid namespace that prove the killed
  // process gone; elsewhere the restart watches its record for 10 s first.
  test.skipIf(
    !existsSync('/proc/sys/kernel/random/boot_id') ||
      !existsSync('/proc/self/ns/pid')
  )(
    'a serve killed by SIGKILL is replaced at once on the same machine',
    async () => {
      const data = mkdtempSync(join(tmp, 'killed-'));
      const first = serve(['--data', data]);
      await first.url();
      first.proc.kill('SIGKILL');
      await first.proc.exited;
      const started = performance.now();
      const second = serve(['--data', data]);
      await second.url();
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(second.output()).not.toContain('waiting');
      second.proc.kill('SIGTERM');
      expect(await second.proc.exited).toBe(0);
    },
    60_000
  );

  test('a paused serve is taken over, refuses the request it held, and exits 1', async () => {
    const data = mkdtempSync(join(tmp, 'paused-'));
    const first = serve(['--data', data]);
    const firstUrl = await first.url();
    first.proc.kill('SIGSTOP');
    await Bun.sleep(100);

    // The paused server holds a repository creation it has not read yet.
    const owner = Identity.create();
    const body = new TextEncoder().encode(
      JSON.stringify({
        name: 'held',
        head: encodeHeadRecord(
          signHead(
            {
              repo: 'held',
              view: 'main',
              version: 0,
              previous: null,
              heads: [],
            },
            owner
          )
        ),
      })
    );
    const signed = signRequest(
      'POST',
      '/repos',
      body,
      owner,
      new Date().toISOString()
    );
    const held = fetch(`${firstUrl}/repos`, {
      method: 'POST',
      headers: {
        'x-thaddeus-did': signed.did,
        'x-thaddeus-timestamp': signed.timestamp,
        'x-thaddeus-nonce': signed.nonce,
        'x-thaddeus-signature': signed.signature,
      },
      body,
    }).then(
      (response) => response.status,
      (error: unknown) => (error instanceof Error ? error.message : 'failed')
    );

    const second = serve(['--data', data]);
    const secondUrl = await second.url();
    expect(second.output()).toContain(
      "waiting 10.0 s to see whether this store's other server is still running"
    );

    first.proc.kill('SIGCONT');
    expect(await first.proc.exited).toBe(1);
    // The rarer second wording is a heartbeat the pause caught mid-write.
    expect(first.output()).toMatch(
      /error: (another thaddeus server \(node [0-9a-f]{8} on .+, pid \d+\) found this server's node record unchanged, judged it stopped and took over the store|this server's heartbeat took [\d.]+ s, long enough for another server to judge it stopped, and the store now holds node [0-9a-f]{8} .+)\. This server has stopped serving\./
    );
    expect(await held).not.toBe(201);
    expect(
      await new FileBackend(data).get('repo/held/meta/repo')
    ).toBeUndefined();
    const repos = (await (await fetch(`${secondUrl}/repos`)).json()) as {
      repos: string[];
    };
    expect(repos.repos).toEqual([]);
    second.proc.kill('SIGTERM');
    expect(await second.proc.exited).toBe(0);
  }, 90_000);
});

// The same refusal on an S3 bucket prefix, against the store the persist
// S3 tests use (packages/persist/test/s3-env.ts).
const s3Endpoint = process.env.THADDEUS_TEST_S3_ENDPOINT;
describe.skipIf(s3Endpoint === undefined || s3Endpoint === '')(
  'serve on an S3 prefix',
  () => {
    test('a second serve on the same prefix exits 1', async () => {
      const bucket = process.env.THADDEUS_TEST_S3_BUCKET ?? 'thaddeus-test';
      const region = process.env.THADDEUS_TEST_S3_REGION ?? 'us-east-1';
      const credentials = {
        accessKeyId: process.env.THADDEUS_TEST_S3_ACCESS_KEY_ID!,
        secretAccessKey: process.env.THADDEUS_TEST_S3_SECRET_ACCESS_KEY!,
      };
      // Create the bucket, as packages/persist/test/s3-env.ts does: this
      // test may run before the persist tests.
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
      const first = serve(args, env);
      await first.url();
      const second = serve(args, env);
      expect(await second.proc.exited).toBe(1);
      expect(second.output()).toContain(
        'error: another thaddeus server is running on this store'
      );
      expect(await nodeKeys(store)).toHaveLength(1);
      first.proc.kill('SIGTERM');
      expect(await first.proc.exited).toBe(0);
      expect(await nodeKeys(store)).toEqual([]);
    }, 90_000);
  }
);
