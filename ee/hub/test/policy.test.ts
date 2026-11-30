import type { Grant } from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { beforeAll, expect, test } from 'bun:test';

import { derivePolicy, samePolicy } from '../src/server/policy';

const all = (repo: string): Grant => ({
  repo,
  scopes: ['edit', 'execute', 'integrate', 'read', 'review'],
  paths: ['**'],
});
const read = (repo: string, path: string): Grant => ({
  repo,
  scopes: ['read'],
  paths: [path],
});

let a = '';
let a2 = '';
let b = '';
beforeAll(async () => {
  await ready();
  [a = '', a2 = '', b = ''] = [
    Identity.create().did,
    Identity.create().did,
    Identity.create().did,
  ];
});

test("every key of a member carries that member's grants", () => {
  const body = derivePolicy([
    { admin: true, grants: [all('app')], dids: [a, a2] },
    { admin: false, grants: [read('app', 'src/**')], dids: [b] },
  ]);
  expect(body.admins).toEqual([a, a2].sort());
  expect(body.members.map((m) => m.subject)).toEqual([a, a2, b].sort());
  expect(body.members.every((m) => m.kind === 'human')).toBe(true);
  expect(body.members.find((m) => m.subject === b)?.grants).toEqual([
    read('app', 'src/**'),
  ]);
  expect(body.members.find((m) => m.subject === a2)?.grants).toEqual([
    all('app'),
  ]);
});

test('a member with no keys contributes nothing', () => {
  const body = derivePolicy([
    { admin: true, grants: [], dids: [a] },
    { admin: false, grants: [read('app', 'src/**')], dids: [] },
  ]);
  expect(body.members.map((m) => m.subject)).toEqual([a]);
});

test('the same members in another order give the same policy', () => {
  const one = derivePolicy([
    { admin: false, grants: [read('app', 'src/**')], dids: [b] },
    { admin: true, grants: [], dids: [a] },
  ]);
  const two = derivePolicy([
    { admin: true, grants: [], dids: [a] },
    { admin: false, grants: [read('app', 'src/**')], dids: [b] },
  ]);
  expect(samePolicy(one, two)).toBe(true);
  expect(
    samePolicy(one, derivePolicy([{ admin: true, grants: [], dids: [a] }]))
  ).toBe(false);
});
