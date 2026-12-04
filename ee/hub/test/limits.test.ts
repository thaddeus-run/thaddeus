import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { formatBytes, parseBytes } from '../src/lib/bytes';
import { signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import { createOrg } from './support/hub';

// `moonx hub:limits` against the Postgres behind a running stage, with an
// organization made through the hub as a user would make one.
let dev: Dev;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;

beforeAll(async () => {
  dev = await startDev();
  const alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

const run = (...args: string[]) =>
  spawnSync('bun', ['scripts/limits.ts', ...args], {
    cwd: join(import.meta.dir, '..'),
    encoding: 'utf8',
    env: {
      ...process.env,
      HUB_DB_HOST: '127.0.0.1',
      HUB_DB_PORT: String(dev.postgres.port),
      HUB_DB_NAME: dev.postgres.database,
      HUB_DB_USER: dev.postgres.user,
      HUB_DB_PASSWORD: dev.postgres.password,
    },
  });

describe('byte values', () => {
  test('parseBytes reads bytes, MiB, GiB and default, and nothing else', () => {
    expect(parseBytes('1048576')).toBe(1_048_576);
    expect(parseBytes('20MiB')).toBe(20 * 1024 ** 2);
    expect(parseBytes('20GiB')).toBe(20 * 1024 ** 3);
    expect(parseBytes('default')).toBeNull();
    for (const bad of ['0', '-1', '1.5GiB', '20GB', '', ' 1', '1e3', 'MiB']) {
      expect(parseBytes(bad)).toBeUndefined();
    }
    expect(parseBytes('99999999999GiB')).toBeUndefined();
  });

  test('formatBytes prints whole GiB or MiB, else bytes', () => {
    expect(formatBytes(5 * 1024 ** 3)).toBe('5 GiB');
    expect(formatBytes(1024 ** 2)).toBe('1 MiB');
    expect(formatBytes(1536 * 1024 ** 2)).toBe('1536 MiB');
    expect(formatBytes(1000)).toBe('1000 bytes');
    expect(formatBytes(1)).toBe('1 byte');
    expect(formatBytes(0)).toBe('0 bytes');
  });
});

describe('hub:limits', () => {
  test('prints the defaults for an organization with no row', () => {
    const out = run(org);
    expect(out.stderr).toBe('');
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('storage   5 GiB (default)');
    expect(out.stdout).toContain('transfer  50 GiB (default)');
  });

  test('sets one limit, prints before and after, and leaves the other', () => {
    const out = run(org, '--storage', '20GiB');
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('storage   5 GiB (default) -> 20 GiB');
    const again = run(org).stdout;
    expect(again).toContain('storage   20 GiB');
    expect(again).toContain('transfer  50 GiB (default)');
  });

  test('sets a user limit by email and clears it with default', () => {
    expect(
      run('--user', 'alice@hub.test', '--transfer', '1MiB').stdout
    ).toContain('transfer  25 GiB (default) -> 1 MiB');
    expect(
      run('--user', 'alice@hub.test', '--transfer', 'default').stdout
    ).toContain('transfer  1 MiB -> 25 GiB (default)');
  });

  test('refuses zero, a fraction and an unknown handle without writing', () => {
    expect(run(org, '--storage', '0').status).toBe(2);
    expect(run(org, '--storage', '1.5GiB').status).toBe(2);
    expect(run('no-such-org', '--storage', '1GiB').status).toBe(1);
    expect(run('--user', 'nobody@hub.test', '--transfer', '1GiB').status).toBe(
      1
    );
    expect(run(org).stdout).toContain('storage   20 GiB');
  });

  // The second --user would win, and the limit would land on someone the
  // operator did not mean.
  test('refuses a second --user without writing', () => {
    const out = run(
      '--user',
      'alice@hub.test',
      '--transfer',
      '1MiB',
      '--user',
      'bob@hub.test'
    );
    expect(out.status).toBe(2);
    expect(run('--user', 'alice@hub.test').stdout).toContain(
      'transfer  25 GiB (default)'
    );
  });
});
