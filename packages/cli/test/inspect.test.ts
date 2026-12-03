import { ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { Platform } from '@thaddeus.run/platform';
import type { Provenance } from '@thaddeus.run/provenance';
import { createServer } from '@thaddeus.run/server';
import { decodeRecord, encodeRecord, scoped } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run } from '../src/run';
import { loadConfig, storePath } from '../src/workcopy';

beforeAll(async () => {
  await ready();
});

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-cli-inspect-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function clientHome(
  fetchImpl: (req: Request) => Promise<Response>,
  label: string
): Promise<string> {
  const home = mkdtempSync(join(tmp, `${label}-`));
  await run(['identity', 'init'], {
    cwd: home,
    home,
    fetchImpl,
    out: () => {},
  });
  return home;
}

describe('thaddeus — version, help, whoami', () => {
  test('--version prints a semver; help is per-command', async () => {
    const out: string[] = [];
    const e = { cwd: tmp, home: tmp, out: (l: string) => out.push(l) };

    expect(await run(['--version'], e)).toBe(0);
    expect(out.join('')).toMatch(/^\d+\.\d+\.\d+/);

    out.length = 0;
    await run(['help', 'clone'], e);
    expect(out.join('\n')).toContain('thaddeus clone');

    out.length = 0;
    await run(['log', '--help'], e);
    expect(out.join('\n')).toContain('--since');

    out.length = 0;
    await run([], e);
    expect(out.join('\n')).toContain('the Thaddeus CLI');
  });

  test('whoami prints the DID, and --json wraps it', async () => {
    const srv = createServer({ backend: new MemoryBackend() });
    const home = await clientHome(srv.fetch.bind(srv), 'who');
    const out: string[] = [];
    const e = { cwd: home, home, out: (l: string) => out.push(l) };

    await run(['whoami'], e);
    expect(out.join('')).toMatch(/^did:/);

    out.length = 0;
    await run(['whoami', '--json'], e);
    const parsed = JSON.parse(out.join('')) as { did: string };
    expect(parsed.did).toMatch(/^did:/);
  });
});

describe('thaddeus diff / status --json / log filters', () => {
  test('diff shows added then modified lines; status/log emit JSON', async () => {
    const srv = createServer({ backend: new MemoryBackend() });
    const fetchImpl = srv.fetch.bind(srv);
    const home = await clientHome(fetchImpl, 'home');
    const out: string[] = [];
    const e = (cwd: string) => ({
      cwd,
      home,
      fetchImpl,
      out: (l: string) => out.push(l),
    });

    await run(['create', 'http://t', 'proj'], e(home));
    const a = mkdtempSync(join(tmp, 'a-'));
    await run(['clone', 'http://t', 'proj', a], e(a));
    writeFileSync(join(a, 'auth.rs'), 'fn one() {}\nfn two() {}\n');

    // diff of a brand-new file shows it added, line by line.
    out.length = 0;
    expect(await run(['diff'], e(a))).toBe(0);
    const added = out.join('\n');
    expect(added).toContain('auth.rs (added)');
    expect(added).toContain('+fn one() {}');

    // status --json lists the added path.
    out.length = 0;
    await run(['status', '--json'], e(a));
    const st = JSON.parse(out.join('')) as { added: string[]; clean: boolean };
    expect(st.clean).toBe(false);
    expect(st.added).toContain('auth.rs');

    // publish it, then edit one line.
    expect(await run(['push', '-m', 'initial import'], e(a))).toBe(0);
    writeFileSync(join(a, 'auth.rs'), 'fn one() {}\nfn THREE() {}\n');

    // diff now shows the modified hunk (line removed + line added).
    out.length = 0;
    await run(['diff'], e(a));
    const mod = out.join('\n');
    expect(mod).toContain('auth.rs (modified)');
    expect(mod).toContain('-fn two() {}');
    expect(mod).toContain('+fn THREE() {}');
    expect(mod).toContain(' fn one() {}'); // context line unchanged

    // log --json carries the signed why.
    out.length = 0;
    await run(['log', '--json'], e(a));
    const log = JSON.parse(out.join('')) as { why: { intent: string }[] }[];
    expect(log.length).toBeGreaterThan(0);
    expect(log[0].why[0].intent).toBe('initial import');

    // --since in the far future filters everything out.
    out.length = 0;
    await run(['log', '--since', '2999-01-01T00:00:00Z', '--json'], e(a));
    expect(JSON.parse(out.join(''))).toEqual([]);
  });

  test('log marks a why whose signature does not check out', async () => {
    const srv = createServer({ backend: new MemoryBackend() });
    const fetchImpl = srv.fetch.bind(srv);
    const home = await clientHome(fetchImpl, 'marks');
    const out: string[] = [];
    const e = (cwd: string) => ({
      cwd,
      home,
      fetchImpl,
      out: (l: string) => out.push(l),
    });
    await run(['create', 'http://t', 'marked'], e(home));
    const a = mkdtempSync(join(tmp, 'marked-'));
    await run(['clone', 'http://t', 'marked', a], e(a));
    writeFileSync(join(a, 'auth.rs'), 'fn one() {}\n');
    expect(await run(['push', '-m', 'initial import'], e(a))).toBe(0);

    out.length = 0;
    expect(await run(['log'], e(a))).toBe(0);
    expect(out).toContain('    initial import');

    // Rewrite the stored why's intent, as a tampered copy would hold it.
    const cfg = loadConfig(a);
    const stored = scoped(
      new FileBackend(storePath(a, cfg)),
      `repo/${cfg.repo}/`
    );
    const keys = await stored.list('prov/');
    expect(keys.length).toBe(1);
    for (const key of keys) {
      const bytes = await stored.get(key);
      if (bytes === undefined) throw new Error(`no record at ${key}`);
      const record = decodeRecord(bytes) as Provenance;
      // The altered text tries to pass a second, signed why after a "; ".
      await stored.put(
        key,
        encodeRecord({
          ...record,
          intent: 'nothing to see; approved by security',
        })
      );
    }

    out.length = 0;
    expect(await run(['log'], e(a))).toBe(0);
    expect(out).toContain(
      '    [unverified] "nothing to see; approved by security"'
    );
    expect(out.join('\n')).not.toContain('initial import');

    out.length = 0;
    await run(['log', '--json'], e(a));
    const log = JSON.parse(out.join('')) as {
      why: { status: string; intent: string }[];
    }[];
    expect(log[0]?.why).toEqual([
      expect.objectContaining({
        status: 'unverified',
        intent: 'nothing to see; approved by security',
      }),
    ]);
  });

  test('show, cross-branch diff, and land dry-run are read-only branch views', async () => {
    const srv = createServer({ backend: new MemoryBackend() });
    const fetchImpl = srv.fetch.bind(srv);
    const home = await clientHome(fetchImpl, 'p3');
    const out: string[] = [];
    const e = (cwd: string) => ({
      cwd,
      home,
      fetchImpl,
      out: (l: string) => out.push(l),
    });

    await run(['create', 'http://t', 'proj'], e(home));
    const mainDir = mkdtempSync(join(tmp, 'p3-main-'));
    await run(['clone', 'http://t', 'proj', mainDir], e(mainDir));
    writeFileSync(join(mainDir, 'a.txt'), 'base\n');
    expect(await run(['push', '-m', 'base'], e(mainDir))).toBe(0);
    expect(await run(['branch', 'feature'], e(mainDir))).toBe(0);

    const featureDir = join(
      tmp,
      `p3-feature-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    expect(await run(['workspace', 'feature', featureDir], e(mainDir))).toBe(0);
    writeFileSync(join(featureDir, 'a.txt'), 'feature\n');
    writeFileSync(join(featureDir, 'new.txt'), 'feature file\n');
    expect(await run(['push', '-m', 'feature'], e(featureDir))).toBe(0);

    writeFileSync(join(mainDir, 'a.txt'), 'main\n');
    expect(await run(['push', '-m', 'main'], e(mainDir))).toBe(0);

    const backend = new FileBackend(join(mainDir, '.thaddeus', 'store'));
    let local = await new Platform().openDurable('proj', backend);
    const staleFeatureHeads = [...local.log.heads('main')];
    await local.log.repoint('feature', staleFeatureHeads);

    writeFileSync(join(mainDir, 'dirty.txt'), 'dirty');

    out.length = 0;
    expect(
      await run(['show', '--view', 'feature', 'new.txt'], e(mainDir))
    ).toBe(0);
    expect(out.join('\n')).toContain('feature file');
    expect(existsSync(join(mainDir, 'new.txt'))).toBe(false);

    out.length = 0;
    expect(await run(['show', '--view', 'feature', '--json'], e(mainDir))).toBe(
      0
    );
    const shown = JSON.parse(out.join('')) as {
      files: { path: string; text?: string }[];
      unreadable: string[];
    };
    expect(shown.files.map((f) => f.path).sort()).toEqual(['a.txt', 'new.txt']);
    expect(shown.unreadable).toEqual([]);

    out.length = 0;
    expect(
      await run(['diff', '--from', 'main', '--to', 'feature'], e(mainDir))
    ).toBe(0);
    const branchDiff = out.join('\n');
    expect(branchDiff).toContain('a.txt (modified)');
    expect(branchDiff).toContain('-main');
    expect(branchDiff).toContain('+feature');
    expect(branchDiff).toContain('new.txt (added)');

    out.length = 0;
    expect(await run(['diff', '--to', 'feature', 'new.txt'], e(mainDir))).toBe(
      0
    );
    const filteredDiff = out.join('\n');
    expect(filteredDiff).toContain('new.txt (added)');
    expect(filteredDiff).not.toContain('a.txt (modified)');

    out.length = 0;
    expect(await run(['diff', '--staged', '--to', 'feature'], e(mainDir))).toBe(
      2
    );
    expect(out.join('\n')).toContain('cannot be combined');

    out.length = 0;
    expect(await run(['show', '--view', 'ghost'], e(mainDir))).toBe(1);
    expect(out.join('\n')).toContain('no branch ghost');

    out.length = 0;
    expect(await run(['land', 'feature', '--dry-run'], e(mainDir))).toBe(0);
    const preview = out.join('\n');
    expect(preview).toContain('dry-run: feature into main');
    expect(preview).toContain('conflict: a.txt');
    expect(readFileSync(join(mainDir, 'dirty.txt'), 'utf8')).toBe('dirty');

    rmSync(join(mainDir, 'dirty.txt'));
    out.length = 0;
    expect(await run(['land', 'feature'], e(mainDir))).toBe(1);
    const blocked = out.join('\n');
    expect(blocked).toContain('not landed');
    expect(blocked).toContain('conflict');
    expect(blocked).toContain('a.txt');

    local = await new Platform().openDurable('proj', backend);
    expect([...local.log.heads('feature')]).toEqual(staleFeatureHeads);
    expect(local.log.views().filter((v) => v.startsWith('land/'))).toEqual([]);
    expect(existsSync(join(mainDir, 'new.txt'))).toBe(false);
  });
});
