import { afterAll, beforeAll, expect, test } from 'bun:test';
import sodium from 'libsodium-wrappers-sumo';
import { join } from 'node:path';

import { Identity, ready } from '../../src/index';

// Starts the fixture Worker under `wrangler dev`, which runs it in workerd,
// the runtime Cloudflare uses in production.
const dir = import.meta.dir;
const wrangler = join(dir, '../../node_modules/.bin/wrangler');
let proc: ReturnType<typeof Bun.spawn> | undefined;
let base = '';

function freePort(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = server.port ?? 0;
  void server.stop(true);
  return port;
}

beforeAll(async () => {
  const port = freePort();
  base = `http://127.0.0.1:${port}`;
  proc = Bun.spawn(
    [
      wrangler,
      'dev',
      '--config',
      join(dir, 'wrangler.jsonc'),
      '--ip',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    {
      cwd: dir,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
      stdout: 'ignore',
      stderr: 'ignore',
    }
  );
  // Any HTTP response means workerd is serving. The tests then assert on it.
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      await (await fetch(`${base}/bench?n=0`)).text();
      return;
    } catch {
      // wrangler is still starting
    }
    if (Date.now() > deadline || proc.exitCode !== null) {
      proc.kill();
      throw new Error(`wrangler dev did not start on ${base}`);
    }
    await Bun.sleep(250);
  }
}, 120_000);

afterAll(() => {
  proc?.kill();
});

test('identity signs and verifies in workerd on the wasm build', async () => {
  const res = await fetch(`${base}/check`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    verifies: true,
    tamperedVerifies: false,
    backend: 'wasm',
  });
});

// Median of five timed requests, minus the median of five empty ones.
async function timeRequest(query: string): Promise<number> {
  const once = async (q: string) => {
    const start = performance.now();
    const res = await fetch(`${base}/bench?${q}`);
    expect(res.status).toBe(200);
    await res.text();
    return performance.now() - start;
  };
  const median = async (q: string) => {
    const runs: number[] = [];
    for (let i = 0; i < 5; i++) runs.push(await once(q));
    return runs.sort((a, b) => a - b)[2] ?? 0;
  };
  return (await median(query)) - (await median('n=0'));
}

function timeLocal(run: () => void): number {
  const runs: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    run();
    runs.push(performance.now() - start);
  }
  return runs.sort((a, b) => a - b)[2] ?? 0;
}

test('records sign-and-verify and seal cost in workerd and under Bun', async () => {
  const workerdSign = await timeRequest('op=sign&n=200');
  const workerdSeal = await timeRequest('op=seal&n=1');

  await ready();
  const id = Identity.create();
  const message = new TextEncoder().encode('thaddeus.bench.v1');
  const bunSign = timeLocal(() => {
    for (let i = 0; i < 200; i++)
      id.toPublic().verify(message, id.sign(message));
  });
  const key = sodium.crypto_aead_xchacha20poly1305_ietf_keygen();
  const nonce = new Uint8Array(24);
  const plain = new Uint8Array(5 * 1024 * 1024).map((_, i) => i & 0xff);
  const bunSeal = timeLocal(() => {
    const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      plain,
      null,
      null,
      nonce,
      key
    );
    sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      sealed,
      null,
      nonce,
      key
    );
  });

  console.log(
    `crypto cost (median of 5): 200 sign+verify workerd ${workerdSign.toFixed(1)} ms, bun ${bunSign.toFixed(1)} ms; ` +
      `5 MiB XChaCha20-Poly1305 seal+open workerd ${workerdSeal.toFixed(1)} ms, bun ${bunSeal.toFixed(1)} ms`
  );
  expect(workerdSign).toBeGreaterThanOrEqual(0);
}, 60_000);
