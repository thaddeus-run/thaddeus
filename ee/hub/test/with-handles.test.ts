import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { withHandles } from '../src/server/orgs';

// withHandles rewrites refusal messages from a tenant object before a person
// reads them. These cases need no hub: the function only edits text.

const id = 'org-0123456789abcdef0123456789abcdef0123';
const foreign = 'org-fedcba9876543210fedcba9876543210fedc';
const did = 'did:key:z6MkAxBqkeyin';

// Organizations made before tenant IDs, renamed: each ID is the handle the
// organization had then, and here a short word that also occurs inside the
// DID and in the messages' own words.
const key = { id: 'key', handle: 'keyring' };
const inco = { id: 'in', handle: 'inco' };

test('a tenant ID becomes its handle, and an unknown one becomes "another organization"', () => {
  expect(
    withHandles(`the credential is for ${foreign}, not ${id}`, [
      { id, handle: 'acme' },
    ])
  ).toBe('the credential is for another organization, not acme');
});

describe('in a refusal the tenant object can return', () => {
  // Each message as the tenant object words it, naming the legacy tenant
  // `key` or `in`, and as a person must read it.
  const cases: [string, string, string][] = [
    [
      'this object serves (tenant-object.ts)',
      'this object serves key, not x',
      'this object serves keyring, not another organization',
    ],
    [
      'the credential is for (authority.ts authorize)',
      'the credential is for in, not key',
      'the credential is for inco, not keyring',
    ],
    [
      'holds nothing in (authority.ts issue and #assertKnown)',
      `${did} holds nothing in key`,
      `${did} holds nothing in keyring`,
    ],
    [
      'holds nothing in, with the tenant `in`',
      `${did} holds nothing in in`,
      `${did} holds nothing in inco`,
    ],
    [
      'does not administer (authority.ts changePolicy)',
      `${did} does not administer key`,
      `${did} does not administer keyring`,
    ],
    [
      'no tenant named (authority.ts policy)',
      'no tenant named in',
      'no tenant named inco',
    ],
    [
      'already exists (authority.ts createTenant)',
      'key already exists',
      'keyring already exists',
    ],
    [
      'the consent is for (migrator.ts)',
      'the consent is for in/web, not key/web',
      'the consent is for inco/web, not keyring/web',
    ],
    [
      'the record at (migrator.ts)',
      'the record at migrate/key/abc/state/1 does not decode',
      'the record at migrate/keyring/abc/state/1 does not decode',
    ],
  ];

  for (const [name, message, shown] of cases) {
    test(`the tenant slot shows the handle, and the DID and words stay: ${name}`, () => {
      expect(withHandles(message, [key, inco])).toBe(shown);
    });
  }

  test('a tenant that belongs to none of the organizations passed in becomes "another organization"', () => {
    expect(withHandles(`${did} holds nothing in key`, [inco])).toBe(
      `${did} holds nothing in another organization`
    );
    expect(withHandles('the credential is for in, not key', [key])).toBe(
      'the credential is for another organization, not keyring'
    );
    expect(withHandles('the consent is for in/web, not key/web', [key])).toBe(
      'the consent is for another organization/web, not keyring/web'
    );
  });

  test('a tenant the caller sent becomes "another organization", even when it is the handle', () => {
    for (const sent of [
      'keyring',
      'x, not key',
      'a\nkey',
      'key already exists',
    ]) {
      expect([
        sent,
        withHandles(`this object serves key, not ${sent}`, [key]),
      ]).toEqual([
        sent,
        'this object serves keyring, not another organization',
      ]);
    }
  });

  test("a new organization's tenant ID works the same", () => {
    expect(
      withHandles(`this object serves ${id}, not ${foreign}`, [
        { id, handle: 'acme' },
      ])
    ).toBe('this object serves acme, not another organization');
  });
});

test('a message that matches no template names only tenant IDs of the `org-` form', () => {
  // The fallback: an `org-` ID becomes its organization's handle or
  // "another organization". A legacy ID is never looked for as a word.
  expect(
    withHandles(`${did} met ${id} and ${foreign} in key`, [
      { id, handle: 'acme' },
      key,
      inco,
    ])
  ).toBe(`${did} met acme and another organization in key`);
  const plain = 'the content does not belong to web:src/a.ts in this tenant';
  expect(withHandles(plain, [key, inco])).toBe(plain);
});

// withHandles knows each refusal by its exact words. If the authority, the
// migrator, its record reader or the tenant object rewords one, its pattern
// stops matching and a legacy tenant ID passes through the fallback
// unchanged. This reads the sources for the words each pattern expects, so a
// reworded message fails here and whoever changes it updates withHandles
// too.
test('the sources still word each refusal as withHandles expects', () => {
  const repo = join(import.meta.dir, '../../..');
  const source = (path: string): string =>
    readFileSync(join(repo, path), 'utf8');
  const authority = source('packages/authority/src/authority.ts');
  const migrator = source('packages/migrate/src/migrator.ts');
  // The migrator reads every stored record through summary.ts's readRecord.
  const records = source('packages/migrate/src/summary.ts');
  const tenantObject = source('ee/hub/src/trusted/tenant-object.ts');
  for (const words of [
    '`no tenant named ${tenant}`',
    '`${tenant} already exists`',
    '`${change.admin} does not administer ${change.tenant}`',
    '`${request.principal} holds nothing in ${request.tenant}`',
    '`${did} holds nothing in ${policy.tenant}`',
    '`the credential is for ${claims.tenant}, not ${checked.tenant}`',
  ]) {
    expect(authority).toContain(words);
  }
  expect(migrator).toContain(
    '`the consent is for ${consent.tenant}/${consent.repo}, not ${tenant}/${repo}`'
  );
  expect(records).toContain('`the record at ${key} does not decode`');
  expect(tenantObject).toContain(
    '`this object serves ${this.#tenant}, not ${tenant}`'
  );
});
