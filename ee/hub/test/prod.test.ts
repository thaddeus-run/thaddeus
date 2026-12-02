import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { Dev } from './support/dev';
import { clientDir, startProd } from './support/prod';

let dev: Dev;

beforeAll(async () => {
  dev = await startProd();
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

test('the production build serves the health route', async () => {
  const res = await fetch(`${dev.base}/api/health`);
  expect(JSON.parse(await res.text())).toEqual({ ok: true });
});

test('the sign-in page loads hashed scripts from dist/client', async () => {
  const html = await (await fetch(`${dev.base}/sign-in`)).text();
  const scripts = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map(
    (m) => m[1] ?? ''
  );
  expect(scripts.length).toBeGreaterThan(0);
  for (const src of scripts) {
    expect(src).toMatch(/^\/assets\/[\w.-]+-[\w-]{8}\.js$/);
    expect(existsSync(join(clientDir, src))).toBe(true);
    const res = await fetch(`${dev.base}${src}`);
    expect(res.status).toBe(200);
  }
  // No Vite development client.
  expect(html).not.toContain('/@vite/client');
});

test('a tenant object keeps its storage across a restart', async () => {
  const put = await fetch(`${dev.base}/__test/tenant/acme/put?k=a&v=1`, {
    method: 'POST',
  });
  expect(put.status).toBe(200);
  await dev.restart();
  const res = await fetch(`${dev.base}/__test/tenant/acme/get?k=a`);
  expect(await res.text()).toBe('1');
}, 300_000);
