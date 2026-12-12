import { Identity } from '@thaddeus.run/identity';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CredentialError,
  CredentialFile,
  credentialKey,
  parseCredential,
  readCredential,
  renewAgentCredential,
  writeCredential,
} from '../src';
import { startService, type TestService } from './support';

// The agent credential file: what it holds, who may read it, and who may
// renew it.

let service: TestService;

beforeAll(async () => {
  service = await startService();
});

afterAll(async () => {
  await service.stop();
});

test('a credential file is readable by its owner only and holds the key its DID names', async () => {
  const { file, credential, key } = await service.agent({ scopes: ['read'] });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readCredential(file)).toEqual(credential);
  expect(credentialKey(credential).did).toBe(key.did);
  expect(credential).toMatchObject({
    tenant: 'acme',
    repo: 'web',
    scopes: ['read'],
    paths: ['**'],
    principal: service.member.did,
  });
  expect(credential.expiresAt).toBeGreaterThan(service.clock.now());
});

test('a file that is not a credential, or whose seed is another key, is refused', async () => {
  const { credential } = await service.agent();
  expect(() => parseCredential('[]')).toThrow(CredentialError);
  expect(() =>
    parseCredential(JSON.stringify({ ...credential, scopes: ['admin'] }))
  ).toThrow('scopes');
  expect(() =>
    parseCredential(JSON.stringify({ ...credential, url: 'not a url' }))
  ).toThrow('url');
  const other = await service.agent();
  expect(() =>
    credentialKey({ ...credential, seed: other.credential.seed })
  ).toThrow('not the key its DID names');
  expect(() =>
    new CredentialFile(join(service.dir, 'none.json')).current()
  ).toThrow('no credential file');
});

test('a renewal keeps the key and the grants, and only the member that opened the session renews it', async () => {
  const { credential } = await service.agent({ scopes: ['read', 'edit'] });
  const renewed = await renewAgentCredential(credential, service.member, {
    ttlMs: 30 * 60_000,
  });
  expect(renewed.token).not.toBe(credential.token);
  expect({ ...renewed, token: '', expiresAt: 0 }).toEqual({
    ...credential,
    token: '',
    expiresAt: 0,
  });
  expect(() => renewAgentCredential(credential, Identity.create())).toThrow(
    'only that key renews it'
  );
});

test('the credential is read again when its file changes, and kept while it does not', async () => {
  const { file, credential } = await service.agent();
  const watched = new CredentialFile(file);
  expect(watched.current().token).toBe(credential.token);
  const renewed = await renewAgentCredential(credential, service.member);
  writeFileSync(file, JSON.stringify(renewed));
  expect(watched.current().token).toBe(renewed.token);
});

test('a write that may not replace leaves an existing file as it was', async () => {
  const { file, credential } = await service.agent();
  const other = await service.agent();
  let caught: unknown;
  try {
    writeCredential(file, other.credential, { replace: false });
  } catch (error) {
    caught = error;
  }
  expect((caught as { code?: string }).code).toBe('EEXIST');
  expect(readCredential(file)).toEqual(credential);
  // No temporary file is left beside it.
  expect(
    readdirSync(service.dir).filter((name) => name.endsWith('.tmp'))
  ).toEqual([]);
  const fresh = join(service.dir, 'fresh.json');
  writeCredential(fresh, other.credential, { replace: false });
  expect(readCredential(fresh)).toEqual(other.credential);
});
