import { expect, test } from 'bun:test';

import { rateLimited } from '../src/server/link';

test('an address quiet for a minute leaves the link-start limiter', () => {
  const seen = new Map<string, number[]>();
  expect(rateLimited(seen, '203.0.113.1', 10, 0)).toBe(false);
  expect(rateLimited(seen, '203.0.113.2', 10, 30_000)).toBe(false);
  expect(rateLimited(seen, '203.0.113.3', 10, 61_000)).toBe(false);
  expect([...seen.keys()]).toEqual(['203.0.113.2', '203.0.113.3']);
});

test('an address over ten starts a minute is limited', () => {
  const seen = new Map<string, number[]>();
  for (let i = 0; i < 10; i++) {
    expect(rateLimited(seen, '203.0.113.9', 10, i)).toBe(false);
  }
  expect(rateLimited(seen, '203.0.113.9', 10, 10)).toBe(true);
});

test('an address calling past the limit is not recorded further', () => {
  const seen = new Map<string, number[]>();
  for (let i = 0; i < 1000; i++) rateLimited(seen, '203.0.113.5', 10, i);
  expect(seen.get('203.0.113.5')?.length).toBe(10);
  expect(rateLimited(seen, '203.0.113.5', 10, 1000)).toBe(true);
});
