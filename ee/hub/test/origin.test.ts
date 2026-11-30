import { expect, test } from 'bun:test';

import { assertSameOrigin, needsSameOrigin } from '../src/server/origin';

const site = 'https://hub.test';
const req = (method: string, origin?: string) =>
  new Request(`${site}/api/logout`, {
    method,
    headers: origin === undefined ? {} : { origin },
  });

test('GET and HEAD pass without an Origin header', () => {
  expect(() => assertSameOrigin(req('GET'), site)).not.toThrow();
  expect(() => assertSameOrigin(req('HEAD'), site)).not.toThrow();
});

test('POST passes with the site origin', () => {
  expect(() => assertSameOrigin(req('POST', site), site)).not.toThrow();
});

test.each([
  undefined,
  'https://evil.test',
  'null',
  'https://hub.test.evil.test',
])('POST with origin %p is refused', (origin) => {
  expect(() => assertSameOrigin(req('POST', origin), site)).toThrow();
});

test('only signed routes skip the origin rule', () => {
  expect(needsSameOrigin('/api/logout')).toBe(true);
  expect(needsSameOrigin('/api/auth/sign-in/magic-link')).toBe(true);
  expect(needsSameOrigin('/api/trusted/acme/issue')).toBe(false);
  expect(needsSameOrigin('/api/hub/link/start')).toBe(false);
  expect(needsSameOrigin('/api/hub/link/approve')).toBe(true);
});
