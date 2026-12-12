import { afterAll, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { checkReleaseVersions } from '../scripts/check-release-version';
import { VERSION } from '../src/version';
import { releaseFixture } from './release-fixture';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-versions-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const fixture = (): string => releaseFixture(tmp);

test('current checkout and release tag agree on the embedded CLI version', () => {
  const root = resolve(import.meta.dir, '../../..');
  expect(checkReleaseVersions(root)).toBe(VERSION);
  expect(checkReleaseVersions(root, `v${VERSION}`)).toBe(VERSION);
});

test('fixtures accept JSONC trailing commas, ignore app versions, and catch new private packages', () => {
  expect(checkReleaseVersions(fixture(), 'v1.2.3-alpha')).toBe('1.2.3-alpha');
  const root = fixture();
  mkdirSync(join(root, 'packages/new-package'));
  writeFileSync(
    join(root, 'packages/new-package/package.json'),
    '{"private":true,"version":"9.0.0"}'
  );
  expect(() => checkReleaseVersions(root)).toThrow(
    'packages/new-package/package.json'
  );
  expect(() => checkReleaseVersions(root)).toThrow('bun.lock');
});

test('rejects version drift across all tracked release files without caching a pass', () => {
  for (const path of [
    'packages/store/package.json',
    'npm/thaddeus/package.json',
    'npm/lazythad/package.json',
    'bun.lock',
    'lazythad/Cargo.toml',
    'lazythad/Cargo.lock',
    'README',
  ]) {
    const root = fixture();
    expect(checkReleaseVersions(root)).toBe('1.2.3-alpha');
    const full = join(root, path);
    writeFileSync(
      full,
      readFileSync(full, 'utf8').replaceAll('1.2.3-alpha', '9.8.7')
    );
    expect(() => checkReleaseVersions(root)).toThrow(path);
    expect(() => checkReleaseVersions(root)).toThrow('expected 1.2.3-alpha');
  }
});

test('rejects missing lock entries, ambiguous Cargo.lock records, and absent or malformed files', () => {
  const missingLock = fixture();
  writeFileSync(join(missingLock, 'bun.lock'), '{"workspaces":{}}');
  expect(() => checkReleaseVersions(missingLock)).toThrow('bun.lock');

  const dupRust = fixture();
  const lock = join(dupRust, 'lazythad/Cargo.lock');
  writeFileSync(lock, readFileSync(lock, 'utf8').repeat(2));
  expect(() => checkReleaseVersions(dupRust)).toThrow(
    'expected one local lazythad'
  );

  for (const path of [
    'packages/store/package.json',
    'npm/lazythad/package.json',
    'bun.lock',
    'lazythad/Cargo.toml',
  ]) {
    const root = fixture();
    writeFileSync(join(root, path), 'malformed');
    expect(() => checkReleaseVersions(root)).toThrow(path);
    rmSync(join(root, path));
    expect(() => checkReleaseVersions(root)).toThrow(path);
  }
});

test('accepts only the exact supplied release tag', () => {
  const root = fixture();
  for (const tag of [
    '',
    'main',
    'v9.0.0',
    'v1.2.3-alpha\n',
    'v1.2.3-alpha\nv9.0.0',
  ]) {
    expect(() => checkReleaseVersions(root, tag)).toThrow('release tag');
  }
});
