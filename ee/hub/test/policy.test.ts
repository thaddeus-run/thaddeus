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

test('an exclusion on a grant reaches the policy', () => {
  const most: Grant = {
    repo: 'app',
    scopes: ['read'],
    paths: ['**'],
    except: ['.env', 'src/auth/**'],
  };
  const body = derivePolicy([
    { admin: true, grants: [], dids: [a] },
    { admin: false, grants: [most], dids: [b] },
  ]);
  expect(body.members.find((m) => m.subject === b)?.grants).toEqual([most]);
});

test('public repositories put one reader in the policy, with read on each and nothing else', () => {
  const people = [
    { admin: true, grants: [all('app'), all('site')], dids: [a] },
    { admin: false, grants: [read('app', 'src/**')], dids: [b] },
  ];
  const reader = Identity.create().did;
  const body = derivePolicy(people, { did: reader, repos: ['site', 'app'] });
  expect(body.admins).toEqual([a]);
  expect(body.members.find((m) => m.subject === reader)).toEqual({
    subject: reader,
    kind: 'worker',
    grants: [
      { repo: 'app', scopes: ['read'], paths: ['**'] },
      { repo: 'site', scopes: ['read'], paths: ['**'] },
    ],
  });
  // The people keep exactly what they had.
  expect(body.members.filter((m) => m.subject !== reader)).toEqual([
    ...derivePolicy(people).members,
  ]);
});

test('with no public repository the reader is not in the policy', () => {
  const people = [{ admin: true, grants: [all('app')], dids: [a] }];
  const reader = Identity.create().did;
  expect(
    samePolicy(
      derivePolicy(people, { did: reader, repos: [] }),
      derivePolicy(people)
    )
  ).toBe(true);
  expect(
    samePolicy(
      derivePolicy(people, { did: reader, repos: ['app'] }),
      derivePolicy(people)
    )
  ).toBe(false);
});
