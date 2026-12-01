import { afterAll, beforeAll, expect, test } from 'bun:test';

import { type Dev, startDev } from './support/dev';

let dev: Dev;

beforeAll(async () => {
  dev = await startDev({ env: { HUB_RATE_LIMIT: '1' } });
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

// Asks for a magic link as the given address and returns the status code.
async function postMagicLink(
  email: string,
  headers: Record<string, string>
): Promise<number> {
  const res = await fetch(`${dev.base}/api/auth/sign-in/magic-link`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: dev.base,
      ...headers,
    },
    body: JSON.stringify({ email, callbackURL: '/' }),
  });
  await res.text();
  return res.status;
}

const send = (ip: string) =>
  postMagicLink('nobody@hub.test', { 'cf-connecting-ip': ip });

test('counts sign-in requests from one address in one place', async () => {
  const codes = await Promise.all(
    Array.from({ length: 10 }, () => send('203.0.113.7'))
  );
  expect(codes.filter((c) => c === 200)).toHaveLength(5);
  expect(codes.filter((c) => c === 429)).toHaveLength(5);
  expect(await send('203.0.113.8')).toBe(200);
});

test('limits a plain sign-in path to 3 per 10 s', async () => {
  const post = async () => {
    const res = await fetch(`${dev.base}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: dev.base,
        'cf-connecting-ip': '203.0.113.30',
      },
      body: JSON.stringify({ provider: 'github-fake', callbackURL: '/' }),
    });
    await res.text();
    return res.status;
  };
  const codes = await Promise.all(Array.from({ length: 6 }, post));
  expect(codes.filter((c) => c === 429)).toHaveLength(3);
});

test('keeps the count when the limiter object is evicted', async () => {
  const ip = '203.0.113.20';
  for (let i = 0; i < 5; i++) expect(await send(ip)).toBe(200);
  // Throws the limiter object away; the next call rebuilds it from storage.
  const evicted = await fetch(
    `${dev.base}/__test/ratelimit/evict?k=${encodeURIComponent(`${ip}|/sign-in/magic-link`)}`,
    { method: 'POST' }
  );
  expect(evicted.status).toBe(200);
  expect(await send(ip)).toBe(429);
});
