import { afterAll, beforeAll, expect, test } from 'bun:test';

import { type Dev, startDev } from './support/dev';

let dev: Dev;

beforeAll(async () => {
  dev = await startDev();
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

test('the dev runtime serves the health route', async () => {
  const res = await fetch(`${dev.base}/api/health`);
  expect(JSON.parse(await res.text())).toEqual({ ok: true });
});

test('a tenant object keeps its storage across a dev restart', async () => {
  const put = await fetch(`${dev.base}/__test/tenant/acme/put?k=a&v=1`, {
    method: 'POST',
  });
  expect(put.status).toBe(200);
  await dev.restart();
  const res = await fetch(`${dev.base}/__test/tenant/acme/get?k=a`);
  expect(await res.text()).toBe('1');
}, 300_000);

test('test hooks are absent without HUB_TEST_HOOKS', async () => {
  const plain = await startDev({ hooks: false });
  try {
    const res = await fetch(`${plain.base}/__test/tenant/acme/get?k=a`);
    expect(res.status).toBe(404);
    // Seeding patches is a test hook too, refused before it reads anything.
    const seed = await fetch(
      `${plain.base}/__test/seed-patches/acme?repo=app&version=1&lines=10`,
      { method: 'POST' }
    );
    expect(seed.status).toBe(404);
    const meter = await fetch(`${plain.base}/__test/meter/org%7Cacme/report`, {
      method: 'POST',
    });
    expect(meter.status).toBe(404);
  } finally {
    await plain.stop();
  }
}, 300_000);
