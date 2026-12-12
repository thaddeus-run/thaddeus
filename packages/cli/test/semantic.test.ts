import { ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { Platform } from '@thaddeus.run/platform';
import type { Provenance } from '@thaddeus.run/provenance';
import { createServer } from '@thaddeus.run/server';
import { decodeRecord, encodeRecord, scoped } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadIdentity } from '../src/identity';
import { run } from '../src/run';
import { loadConfig, storePath } from '../src/workcopy';

beforeAll(async () => {
  await ready();
});

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-semantic-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function setupRepo(label: string) {
  const srv = createServer({ backend: new MemoryBackend() });
  const fetchImpl = srv.fetch.bind(srv);
  const home = mkdtempSync(join(tmp, `${label}-home-`));
  const wc = mkdtempSync(join(tmp, `${label}-wc-`));
  const out: string[] = [];
  const env = (cwd: string) => ({
    cwd,
    home,
    fetchImpl,
    out: (l: string) => out.push(l),
  });
  const invoke = async (cwd: string, args: string[]) => {
    out.length = 0;
    return run(args, env(cwd));
  };
  expect(await invoke(home, ['identity', 'init'])).toBe(0);
  expect(await invoke(home, ['create', 'http://t', 'proj'])).toBe(0);
  expect(await invoke(wc, ['clone', 'http://t', 'proj', wc])).toBe(0);
  return { home, wc, out, env, invoke };
}

describe('inspect, diff, show, and dry-run', () => {
  test('--version, help, whoami, diff hunks, log --since, and tampered provenance detection', async () => {
    const { home, wc, out, invoke } = await setupRepo('inspect');
    expect(await invoke(home, ['--version'])).toBe(0);
    expect(out.join('')).toMatch(/^\d+\.\d+\.\d+/);
    expect(await invoke(home, ['help', 'clone'])).toBe(0);
    expect(out.join('\n')).toContain('thaddeus clone');
    expect(await invoke(home, ['log', '--help'])).toBe(0);
    expect(out.join('\n')).toContain('--since');
    expect(await invoke(home, [])).toBe(0);
    expect(out.join('\n')).toContain('the Thaddeus CLI');
    expect(await invoke(home, ['whoami', '--json'])).toBe(0);
    expect((JSON.parse(out.join('')) as { did: string }).did).toMatch(/^did:/);

    writeFileSync(join(wc, 'auth.rs'), 'fn one() {}\nfn two() {}\n');
    expect(await invoke(wc, ['diff'])).toBe(0);
    expect(out.join('\n')).toContain('auth.rs (added)');
    expect(await invoke(wc, ['status', '--json'])).toBe(0);
    expect(JSON.parse(out.join(''))).toMatchObject({
      clean: false,
      added: ['auth.rs'],
    });

    expect(await invoke(wc, ['push', '-m', 'initial import'])).toBe(0);
    writeFileSync(join(wc, 'auth.rs'), 'fn one() {}\nfn THREE() {}\n');
    expect(await invoke(wc, ['diff'])).toBe(0);
    expect(out.join('\n')).toContain('-fn two() {}');
    expect(out.join('\n')).toContain('+fn THREE() {}');

    expect(
      await invoke(wc, ['log', '--since', '2999-01-01T00:00:00Z', '--json'])
    ).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual([]);

    // Tampering a stored provenance intent marks it [unverified].
    const cfg = loadConfig(wc);
    const stored = scoped(
      new FileBackend(storePath(wc, cfg)),
      `repo/${cfg.repo}/`
    );
    for (const key of await stored.list('prov/')) {
      const record = decodeRecord((await stored.get(key))!) as Provenance;
      await stored.put(
        key,
        encodeRecord({ ...record, intent: 'tampered; approved' })
      );
    }
    expect(await invoke(wc, ['log'])).toBe(0);
    expect(out).toContain('    [unverified] "tampered; approved"');
    expect(await invoke(wc, ['log', '--json'])).toBe(0);
    expect(
      (JSON.parse(out.join('')) as { why: { status: string }[] }[])[0]?.why[0]
        ?.status
    ).toBe('unverified');
  });

  test('show, cross-branch diff, and conflicted land --dry-run stay read-only without leaking land/ views', async () => {
    const { wc, out, invoke } = await setupRepo('views');
    writeFileSync(join(wc, 'a.txt'), 'base\n');
    expect(await invoke(wc, ['push', '-m', 'base'])).toBe(0);
    expect(await invoke(wc, ['branch', 'feature'])).toBe(0);

    const featureDir = join(tmp, `feat-${randomUUID()}`);
    expect(await invoke(wc, ['workspace', 'feature', featureDir])).toBe(0);
    writeFileSync(join(featureDir, 'a.txt'), 'feature\n');
    writeFileSync(join(featureDir, 'new.txt'), 'feature file\n');
    expect(await invoke(featureDir, ['push', '-m', 'feature'])).toBe(0);

    writeFileSync(join(wc, 'a.txt'), 'main\n');
    expect(await invoke(wc, ['push', '-m', 'main'])).toBe(0);

    const backend = new FileBackend(join(wc, '.thaddeus', 'store'));
    let local = await new Platform().openDurable('proj', backend);
    const staleHeads = [...local.log.heads('main')];
    await local.log.repoint('feature', staleHeads);
    writeFileSync(join(wc, 'dirty.txt'), 'dirty');

    expect(await invoke(wc, ['show', '--view', 'feature', 'new.txt'])).toBe(0);
    expect(out.join('\n')).toContain('feature file');
    expect(existsSync(join(wc, 'new.txt'))).toBe(false);
    expect(await invoke(wc, ['show', '--view', 'feature', '--json'])).toBe(0);
    expect(
      (JSON.parse(out.join('')) as { files: { path: string }[] }).files
        .map((f) => f.path)
        .sort()
    ).toEqual(['a.txt', 'new.txt']);
    expect(await invoke(wc, ['show', '--view', 'ghost'])).toBe(1);

    expect(
      await invoke(wc, ['diff', '--from', 'main', '--to', 'feature'])
    ).toBe(0);
    expect(out.join('\n')).toContain('-main');
    expect(out.join('\n')).toContain('+feature');
    expect(await invoke(wc, ['diff', '--staged', '--to', 'feature'])).toBe(2);

    expect(await invoke(wc, ['land', 'feature', '--dry-run'])).toBe(0);
    expect(out.join('\n')).toContain('conflict: a.txt');
    expect(readFileSync(join(wc, 'dirty.txt'), 'utf8')).toBe('dirty');

    rmSync(join(wc, 'dirty.txt'));
    expect(await invoke(wc, ['land', 'feature'])).toBe(1);
    expect(out.join('\n')).toContain('conflict');
    local = await new Platform().openDurable('proj', backend);
    expect([...local.log.heads('feature')]).toEqual(staleHeads);
    expect(local.log.views().filter((v) => v.startsWith('land/'))).toEqual([]);
  });
});

describe('rename, history, and CodeDB query', () => {
  test('rename rewrites definitions and calls and verified SymbolOp history travels to fresh clones', async () => {
    const { wc, out, invoke } = await setupRepo('rename');
    writeFileSync(
      join(wc, 'auth.rs'),
      'fn refresh() {}\nfn login() {\n  refresh();\n}\n'
    );
    expect(await invoke(wc, ['push', '-m', 'initial'])).toBe(0);
    expect(
      await invoke(wc, ['rename', 'refresh', 'refreshToken', '-m', 'clearer'])
    ).toBe(0);
    const sym = out.join('\n').match(/symbol ([0-9a-f]{10})/)?.[1];
    expect(sym).toBeDefined();
    expect(readFileSync(join(wc, 'auth.rs'), 'utf8')).toContain(
      'fn refreshToken()'
    );
    expect(readFileSync(join(wc, 'auth.rs'), 'utf8')).toContain(
      '  refreshToken();'
    );

    expect(await invoke(wc, ['history', sym!])).toBe(0);
    expect(out.join('\n')).toContain('[verified]');
    expect(await invoke(wc, ['history', 'refreshToken'])).toBe(0);
    expect(out.join('\n')).toContain('refresh → refreshToken');

    const clone = mkdtempSync(join(tmp, 'rename-clone-'));
    expect(await invoke(clone, ['clone', 'http://t', 'proj', clone])).toBe(0);
    expect(await invoke(clone, ['history', 'refreshToken'])).toBe(0);
    expect(out.join('\n')).toContain('refresh → refreshToken');
  });

  test('query exposes why, touched-since, by, callers, and references over the committed branch only', async () => {
    const { home, wc, out, invoke } = await setupRepo('query');
    const did = loadIdentity(home).did;
    writeFileSync(
      join(wc, 'auth.rs'),
      'fn refresh() {}\nfn login() {\n  refresh();\n}\n'
    );
    expect(await invoke(wc, ['push', '-m', 'initial auth'])).toBe(0);
    expect(await invoke(wc, ['log', '--json'])).toBe(0);
    const initialId = (JSON.parse(out.join('\n')) as { id: string }[])[0].id;

    writeFileSync(join(wc, 'README.md'), 'docs\n');
    expect(await invoke(wc, ['push', '-m', 'docs'])).toBe(0);

    expect(
      await invoke(wc, ['query', 'why', initialId.slice(0, 10), '--json'])
    ).toBe(0);
    const nestedWhy = JSON.parse(out.join('\n'));
    expect(nestedWhy).toMatchObject({ verified: true });
    expect(await invoke(wc, ['why', initialId.slice(0, 10), '--json'])).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(nestedWhy);

    expect(
      await invoke(wc, [
        'query',
        'touched-since',
        '2000-01-01T00:00:00Z',
        '--json',
      ])
    ).toBe(0);
    expect(
      (JSON.parse(out.join('\n')) as { path: string }[]).map((o) => o.path)
    ).toEqual(['README.md', 'auth.rs']);
    expect(await invoke(wc, ['query', 'touched-since', 'bad'])).toBe(2);

    expect(await invoke(wc, ['query', 'by', did, '--json'])).toBe(0);
    expect(JSON.parse(out.join('\n'))).toHaveLength(2);
    expect(
      await invoke(wc, [
        'query',
        'by',
        did,
        '--since',
        '2999-01-01T00:00:00Z',
        '--json',
      ])
    ).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual([]);

    expect(await invoke(wc, ['query', 'callers', 'refresh', '--json'])).toBe(0);
    expect(
      (JSON.parse(out.join('\n')) as { definition: { name: string } }[])[0]
        .definition.name
    ).toBe('login');
    expect(await invoke(wc, ['query', 'references', 'refresh', '--json'])).toBe(
      0
    );
    const refs = JSON.parse(out.join('\n')) as {
      symbol: string;
      line: number;
    }[];
    expect(refs[0].line).toBe(3);
    expect(
      await invoke(wc, [
        'query',
        'callers',
        refs[0].symbol.slice(0, 10),
        '--json',
      ])
    ).toBe(0);
    expect(await invoke(wc, ['query', 'callers', 'missing'])).toBe(1);

    // Dirty edits and another branch's ops stay excluded from main queries.
    writeFileSync(
      join(wc, 'auth.rs'),
      'fn refresh() {}\nfn login() { refresh(); }\nfn dirty() { refresh(); }\n'
    );
    expect(await invoke(wc, ['query', 'callers', 'dirty'])).toBe(1);

    const feat = join(tmp, `qfeat-${randomUUID()}`);
    expect(await invoke(wc, ['branch', 'feature'])).toBe(0);
    expect(await invoke(wc, ['workspace', 'feature', feat])).toBe(0);
    writeFileSync(join(feat, 'feature.rs'), 'fn f() {}\n');
    expect(await invoke(feat, ['push', '--no-land'])).toBe(0);
    expect(
      await invoke(wc, [
        'query',
        'touched-since',
        '2000-01-01T00:00:00Z',
        '--json',
      ])
    ).toBe(0);
    expect(
      (JSON.parse(out.join('\n')) as { path: string }[]).map((o) => o.path)
    ).not.toContain('feature.rs');
    expect(
      await invoke(feat, [
        'query',
        'touched-since',
        '2000-01-01T00:00:00Z',
        '--json',
      ])
    ).toBe(0);
    expect(
      (JSON.parse(out.join('\n')) as { path: string }[]).map((o) => o.path)
    ).toContain('feature.rs');
  });
});
