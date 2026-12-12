import { ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { HOSTED_SERVER, loadCliConfig } from '../src/config';
import { loadIgnore, prepareIgnore } from '../src/ignore';
import { run } from '../src/run';
import { findRoot, listWorkingFiles, safeTarget } from '../src/workcopy';

beforeAll(async () => {
  await ready();
});

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-ws-cfg-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function harness() {
  const home = mkdtempSync(join(tmp, 'home-'));
  const out: string[] = [];
  const srv = createServer({ backend: new MemoryBackend() });
  const env = {
    cwd: home,
    home,
    fetchImpl: srv.fetch.bind(srv),
    out: (l: string) => out.push(l),
  };
  return { home, out, env };
}

describe('path-guard and findRoot', () => {
  test('safeTarget blocks path traversal, absolute paths, and .thaddeus writes', () => {
    expect(safeTarget('/root', 'src/main.rs')).toBe('/root/src/main.rs');
    expect(safeTarget('/root', 'README.md')).toBe('/root/README.md');
    expect(safeTarget('/root', 'src/../lib/mod.rs')).toBe('/root/lib/mod.rs');
    for (const bad of [
      '../../etc/passwd',
      '/etc/passwd',
      '.thaddeus/config.json',
      '.thaddeus',
      'src/../../root/.thaddeus/config.json',
    ]) {
      expect(safeTarget('/root', bad)).toBeNull();
    }
  });

  test('findRoot ignores ~/.thaddeus/bin, locates nested working copies, and scopes reputation to server', async () => {
    const { home, out, env } = harness();
    mkdirSync(join(home, '.thaddeus', 'bin'), { recursive: true });
    writeFileSync(join(home, '.thaddeus', 'bin', 'thaddeus'), '#!/bin/sh\n');
    const nested = join(home, 'projects', 'notarepo');
    mkdirSync(nested, { recursive: true });
    expect(findRoot(home)).toBeUndefined();
    expect(findRoot(nested)).toBeUndefined();

    const copy = mkdtempSync(join(tmp, 'copy-'));
    mkdirSync(join(copy, '.thaddeus'), { recursive: true });
    writeFileSync(
      join(copy, '.thaddeus', 'config.json'),
      JSON.stringify({ server: 'http://t', repo: 'r', base: [] })
    );
    const deep = join(copy, 'src', 'nested');
    mkdirSync(deep, { recursive: true });
    expect(findRoot(deep)).toBe(copy);

    await run(['identity', 'init'], { ...env, out: () => {} });
    expect(await run(['status'], env)).toBe(2);
    expect(out.join('\n')).toContain('not a thaddeus working copy');

    const did = 'did:key:z6MkjydYfM38y8PSRpkvxtyNvfyQj4GqEXrF79nvhUqRG7fC';
    out.length = 0;
    expect(await run(['reputation', did], env)).toBe(2);
    expect(out.join('\n')).toContain('thaddeus use');
    out.length = 0;
    expect(await run(['reputation', did, '--server', 'bad'], env)).toBe(2);
    out.length = 0;
    expect(await run(['reputation', did, '--server', 'http://t'], env)).toBe(0);
    expect(out.join('\n')).toContain('attested: 0');
    await run(['use', 'http://t'], { ...env, out: () => {} });
    out.length = 0;
    expect(await run(['reputation', did], env)).toBe(0);
    expect(out.join('\n')).toContain('attested: 0');
  });
});

describe('ignore rules and working file walking', () => {
  test('prepareIgnore seeds without writing, honors existing rules, and rejects non-regular inputs', () => {
    const root = mkdtempSync(join(tmp, 'prep-'));
    writeFileSync(join(root, '.gitignore'), '.env\ndist/\n');
    writeFileSync(join(root, '.git'), 'gitdir: ../git');
    writeFileSync(join(root, 'source.ts'), 'source');
    const prep = prepareIgnore(root);
    expect(prep.source).toBe('gitignore');
    expect(prep.ignore.ignored('.env', false)).toBe(true);
    expect(listWorkingFiles(root, prep.ignore)).toEqual([
      '.gitignore',
      'source.ts',
    ]);
    expect(existsSync(join(root, '.thaddeusignore'))).toBe(false);

    const strict = mkdtempSync(join(tmp, 'strict-'));
    writeFileSync(join(strict, '.thaddeusignore'), 'priv\n');
    mkdirSync(join(strict, '.gitignore'));
    expect(prepareIgnore(strict).source).toBe('thaddeusignore');
    rmSync(join(strict, '.thaddeusignore'));
    expect(() => prepareIgnore(strict)).toThrow('regular file');
    rmSync(join(strict, '.gitignore'), { recursive: true });
    symlinkSync('missing', join(strict, '.thaddeusignore'));
    expect(() => prepareIgnore(strict)).toThrow('regular file');
  });

  test('loadIgnore prunes core dirs, seeds from .gitignore, preserves **/ boundaries, and walks cleanly', () => {
    const bare = mkdtempSync(join(tmp, 'bare-'));
    const bareIg = loadIgnore(bare);
    expect(bareIg.ignored('.git', true)).toBe(true);
    expect(bareIg.ignored('.thaddeus', true)).toBe(true);
    expect(bareIg.ignored('node_modules', true)).toBe(true);
    expect(existsSync(join(bare, '.thaddeusignore'))).toBe(false);

    const seeded = mkdtempSync(join(tmp, 'seeded-'));
    writeFileSync(
      join(seeded, '.gitignore'),
      'dist/\n*.log\n/build\n.env\nkeep/*.tmp\n!keep/important.tmp\n**/logs\na/**/tmp\n'
    );
    const ig = loadIgnore(seeded);
    expect(existsSync(join(seeded, '.thaddeusignore'))).toBe(true);
    expect(ig.ignored('sub/dist', true)).toBe(true);
    expect(ig.ignored('a/b.log', false)).toBe(true);
    expect(ig.ignored('build', true)).toBe(true);
    expect(ig.ignored('sub/build', true)).toBe(false);
    expect(ig.ignored('keep/x.tmp', false)).toBe(true);
    expect(ig.ignored('keep/important.tmp', false)).toBe(false);
    expect(ig.ignored('x/logs', true)).toBe(true);
    expect(ig.ignored('mylogs', true)).toBe(false);
    expect(ig.ignored('a/x/y/tmp', true)).toBe(true);
    expect(ig.ignored('a/tmpx', true)).toBe(false);

    const own = mkdtempSync(join(tmp, 'own-'));
    writeFileSync(join(own, '.gitignore'), 'fromgit\n');
    writeFileSync(join(own, '.thaddeusignore'), 'fromthad\n');
    const ownIg = loadIgnore(own);
    expect(ownIg.ignored('fromthad', false)).toBe(true);
    expect(ownIg.ignored('fromgit', false)).toBe(false);

    writeFileSync(join(seeded, 'a.ts'), 'x');
    writeFileSync(join(seeded, 'debug.log'), 'x');
    mkdirSync(join(seeded, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(seeded, 'node_modules', 'pkg', 'index.js'), 'x');
    const files = listWorkingFiles(seeded);
    expect(files).toContain('a.ts');
    expect(files).not.toContain('debug.log');
    expect(files.some((f) => f.startsWith('node_modules'))).toBe(false);
  });
});

describe('CLI config and server resolution', () => {
  test('loadCliConfig handles non-object JSON and thaddeus use manages 0600 default server config', async () => {
    const { home, out, env } = harness();
    const cfgPath = join(home, '.config', 'thaddeus', 'config.json');
    mkdirSync(dirname(cfgPath), { recursive: true });
    for (const text of ['null', '[]', '"x"']) {
      writeFileSync(cfgPath, text);
      expect(loadCliConfig(home)).toEqual({});
    }
    rmSync(cfgPath);

    expect(await run(['use'], env)).toBe(0);
    expect(out.join('\n')).toContain('--hosted');

    expect(await run(['use', 'not-a-url'], env)).toBe(2);
    expect(await run(['use', 'https://'], env)).toBe(2);
    expect(await run(['use', '--hosted', 'https://x'], env)).toBe(2);

    expect(await run(['use', 'https://my-host:4000'], env)).toBe(0);
    expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    out.length = 0;
    expect(await run(['use', '--json'], env)).toBe(0);
    expect(JSON.parse(out[0])).toEqual({
      defaultServer: 'https://my-host:4000',
    });
    expect(await run(['use', '--hosted'], env)).toBe(0);
    expect(loadCliConfig(home).defaultServer).toBe(HOSTED_SERVER);
    expect(await run(['use', '--clear'], env)).toBe(0);
    expect(loadCliConfig(home).defaultServer).toBeUndefined();
  });

  test('create and clone resolve saved default, --server override, positional URL, and reject invalid URLs', async () => {
    const { out, env } = harness();
    expect(await run(['create', 'r'], env)).toBe(2);
    expect(out.join('\n')).toContain('use --hosted');
    out.length = 0;
    expect(await run(['create', 'r', '--server', 'nope'], env)).toBe(2);
    expect(out.join('\n')).toContain('invalid --server url');

    await run(['identity', 'init'], { ...env, out: () => {} });
    expect(await run(['create', 'a', '--server', 'http://t'], env)).toBe(0);
    expect(await run(['create', 'http://t', 'b'], env)).toBe(0);

    await run(['use', 'http://t'], { ...env, out: () => {} });
    expect(await run(['create', 'repo1'], env)).toBe(0);
    const dir = mkdtempSync(join(tmp, 'work-'));
    expect(await run(['clone', 'repo1'], { ...env, cwd: dir })).toBe(0);
    expect(
      readFileSync(join(dir, 'repo1', '.thaddeus', 'config.json'), 'utf8')
    ).toContain('"server": "http://t"');
  });
});
