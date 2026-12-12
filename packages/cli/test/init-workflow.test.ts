import { Client } from '@thaddeus.run/client';
import { ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { loadIdentity } from '../src/identity';
import { prepareIgnore } from '../src/ignore';
import { beginInitState, initJournalPath } from '../src/init-state';
import { inspectInit } from '../src/repo-init';
import { run } from '../src/run';
import { saveConfig } from '../src/workcopy';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-init-workflow-'));
beforeAll(ready);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function fixture(identity = true) {
  const home = mkdtempSync(join(tmp, 'home-'));
  const cwd = mkdtempSync(join(tmp, 'work-'));
  const server = createServer({ backend: new MemoryBackend() });
  const lines: string[] = [];
  const requests: Request[] = [];
  const env = {
    home,
    cwd,
    out: (line: string) => lines.push(line),
    fetchImpl: (request: Request) => {
      requests.push(request);
      return server.fetch(request);
    },
  };
  if (identity) expect(await run(['identity', 'init'], env)).toBe(0);
  return { home, cwd, server, lines, requests, env };
}

function stateInput() {
  return {
    root: mkdtempSync(join(tmp, 'st-root-')),
    home: mkdtempSync(join(tmp, 'st-home-')),
    repo: 'r',
    server: 'http://t',
    owner: 'owner',
  };
}

describe('identity init and usage guards', () => {
  test('creates 0600 seed, is idempotent and local, rotates on --force, and rejects corrupt files', async () => {
    const home = mkdtempSync(join(tmp, 'id-'));
    const lines: string[] = [];
    const local = {
      cwd: home,
      home,
      out: (l: string) => lines.push(l),
      fetchImpl: () => {
        throw new Error('unexpected network');
      },
    };
    expect(await run(['identity', 'init'], local)).toBe(0);
    const idPath = join(home, '.config', 'thaddeus', 'identity.json');
    expect(statSync(idPath).mode & 0o777).toBe(0o600);
    const first = readFileSync(idPath, 'utf8');
    expect(await run(['identity', 'init'], local)).toBe(0);
    expect(readFileSync(idPath, 'utf8')).toBe(first);
    expect(await run(['identity', 'init', '--force'], local)).toBe(0);
    expect(readFileSync(idPath, 'utf8')).not.toBe(first);

    for (const content of [
      '{',
      '{}',
      JSON.stringify({ seed: Buffer.alloc(32).toString('base64'), did: 'bad' }),
    ]) {
      writeFileSync(idPath, content);
      expect(await run(['identity', 'init'], local)).toBe(1);
      expect(await run(['whoami'], local)).toBe(1);
      expect(readFileSync(idPath, 'utf8')).toBe(content);
    }
  });

  test('bare init, missing identity, and invalid flags leave zero disk or network side effects', async () => {
    const f = await fixture(false);
    for (const args of [
      ['identity'],
      ['identity', 'init', 'extra'],
      ['init'],
      ['init', '--force'],
      ['init', 'r', '--force'],
      ['init', 'r', '--unknown'],
      ['init', 'r', '--server', 'bad'],
      ['init', 'r', '--server', 'http://t'],
    ]) {
      expect(await run(args, f.env)).toBe(2);
    }
    expect(f.lines.join(' ')).toContain('identity init');
    expect(existsSync(join(f.home, '.config'))).toBe(false);
    expect(readdirSync(f.cwd)).toEqual([]);
    expect(f.requests).toHaveLength(0);
  });
});

describe('thaddeus init repository adoption', () => {
  test('adopts existing files with ignores, uploads nothing until push, and supports empty/repeat/symlink init', async () => {
    const f = await fixture();
    writeFileSync(join(f.cwd, '.gitignore'), '.env\ndist/\n');
    writeFileSync(join(f.cwd, '.env'), 'secret');
    writeFileSync(join(f.cwd, 'a.txt'), 'original', { mode: 0o755 });
    symlinkSync('a.txt', join(f.cwd, 'link'));
    const mode = statSync(join(f.cwd, 'a.txt')).mode;
    mkdirSync(join(f.cwd, '.thaddeus', 'bin'), { recursive: true });
    writeFileSync(join(f.cwd, '.thaddeus', 'bin', 'thaddeus'), 'bin');

    const alias = join(tmp, 'alias-' + crypto.randomUUID());
    symlinkSync(f.cwd, alias);
    expect(
      await run(['init', 'acme/web', '--server', 'http://t'], {
        ...f.env,
        cwd: alias,
      })
    ).toBe(0);
    expect(statSync(join(f.cwd, 'a.txt')).mode).toBe(mode);
    expect(
      readFileSync(join(f.cwd, '.thaddeus', 'bin', 'thaddeus'), 'utf8')
    ).toBe('bin');
    expect(f.lines.join('\n')).toContain('No file contents were uploaded');

    const reqCount = f.requests.length;
    expect(
      await run(['init', 'acme/web', '--server', 'http://t/'], f.env)
    ).toBe(0);
    expect(f.requests).toHaveLength(reqCount);
    expect(await run(['init', 'other', '--server', 'http://t'], f.env)).toBe(2);

    const client = new Client(
      'http://t',
      loadIdentity(f.home),
      f.env.fetchImpl
    );
    expect((await client.clone('acme/web', new MemoryBackend())).heads).toEqual(
      []
    );
    expect(await run(['push', '-m', 'import'], f.env)).toBe(0);
    const clone = join(tmp, 'clone-' + crypto.randomUUID());
    expect(
      await run(['clone', 'acme/web', clone, '--server', 'http://t'], f.env)
    ).toBe(0);
    expect(readFileSync(join(clone, 'a.txt'), 'utf8')).toBe('original');
    expect(existsSync(join(clone, '.env'))).toBe(false);

    expect(await run(['use', 'http://t'], f.env)).toBe(0);
    const empty = mkdtempSync(join(tmp, 'empty-'));
    expect(await run(['init', 'empty'], { ...f.env, cwd: empty })).toBe(0);
    f.lines.length = 0;
    expect(await run(['status', '--json'], { ...f.env, cwd: empty })).toBe(0);
    expect(JSON.parse(f.lines[0]).clean).toBe(true);
  });

  test('preflight rejects nested copies, metadata symlinks, identity home, unknown stores, and rotated identity', async () => {
    const f = await fixture();
    const parent = join(f.cwd, 'parent');
    const child = join(parent, 'child');
    mkdirSync(child, { recursive: true });
    saveConfig(parent, { server: 'http://t', repo: 'r', base: [] });
    expect(() => inspectInit(child, f.home)).toThrow('inside');
    writeFileSync(join(f.cwd, '.thaddeusignore'), 'parent/\n');
    expect(() => inspectInit(f.cwd, f.home)).toThrow('nested');
    rmSync(parent, { recursive: true });
    symlinkSync(parent, join(f.cwd, '.thaddeus'));
    expect(() => inspectInit(f.cwd, f.home)).toThrow('directory');
    expect(() => inspectInit(f.home, f.home)).toThrow('identity');

    const u = await fixture();
    mkdirSync(join(u.cwd, '.thaddeus', 'store'), { recursive: true });
    writeFileSync(join(u.cwd, '.thaddeus', 'store', 'keep'), 'unknown');
    expect(await run(['init', 'r', '--server', 'http://t'], u.env)).toBe(2);
    expect(u.requests).toHaveLength(0);
    rmSync(join(u.cwd, '.thaddeus', 'store'), { recursive: true });
    expect(await run(['init', 'r', '--server', 'http://t'], u.env)).toBe(0);
    expect(await run(['identity', 'init', '--force'], u.env)).toBe(0);
    expect(await run(['init', 'r', '--server', 'http://t'], u.env)).toBe(2);
  });

  test('handles remote collisions, refused connections, changed ignores, and lost-create recovery guards', async () => {
    const f = await fixture();
    expect(await run(['create', 'taken', '--server', 'http://t'], f.env)).toBe(
      0
    );
    expect(await run(['init', 'taken', '--server', 'http://t'], f.env)).toBe(1);
    const otherHome = mkdtempSync(join(tmp, 'other-'));
    await run(['identity', 'init'], { ...f.env, home: otherHome });
    expect(
      await run(['init', 'taken', '--server', 'http://t'], {
        ...f.env,
        home: otherHome,
      })
    ).toBe(1);
    expect(f.requests.some((r) => r.method === 'DELETE')).toBe(false);

    // Refused connection retries cleanly.
    const r = await fixture();
    expect(
      await run(['init', 'absent', '--server', 'http://t'], {
        ...r.env,
        fetchImpl: () => {
          throw new Error('connection refused');
        },
      })
    ).toBe(1);
    expect(await run(['init', 'absent', '--server', 'http://t'], r.env)).toBe(
      0
    );

    // Lost create response rolls back and recovers without a duplicate POST.
    const l = await fixture();
    writeFileSync(join(l.cwd, '.gitignore'), '.env\n');
    writeFileSync(join(l.cwd, 'a.txt'), 'keep');
    let lose = true;
    const lostEnv = {
      ...l.env,
      fetchImpl: async (req: Request) => {
        const res = await l.env.fetchImpl(req);
        if (lose && res.ok && req.method === 'POST') {
          lose = false;
          writeFileSync(join(l.cwd, '.gitignore'), '.env\nextra\n');
          throw new Error('lost create response');
        }
        return res;
      },
    };
    expect(
      await run(['init', 'recover', '--server', 'http://t'], lostEnv)
    ).toBe(1);
    expect(existsSync(join(l.cwd, '.thaddeus', 'config.json'))).toBe(false);
    expect(
      await run(['init', 'recover', '--server', 'http://t'], lostEnv)
    ).toBe(0);
    expect(
      l.requests.filter(
        (req) => req.method === 'POST' && new URL(req.url).pathname === '/repos'
      )
    ).toHaveLength(1);
    expect(readFileSync(join(l.cwd, '.thaddeusignore'), 'utf8')).toContain(
      'extra'
    );

    // Recovery refuses a remote populated or replaced by another owner.
    const p = await fixture();
    let drop = true;
    const dropEnv = {
      ...p.env,
      fetchImpl: async (req: Request) => {
        const res = await p.env.fetchImpl(req);
        if (drop && res.ok && req.method === 'POST') {
          drop = false;
          throw new Error('lost');
        }
        return res;
      },
    };
    expect(await run(['init', 'pop', '--server', 'http://t'], dropEnv)).toBe(1);
    const copy = join(tmp, 'pop-' + crypto.randomUUID());
    await run(['clone', 'pop', copy, '--server', 'http://t'], p.env);
    writeFileSync(join(copy, 'f.txt'), 'remote');
    await run(['push'], { ...p.env, cwd: copy });
    expect(await run(['init', 'pop', '--server', 'http://t'], p.env)).toBe(1);
    expect(p.lines.join(' ')).toContain('repository changed');
  });
});

describe('init-state transactional recovery', () => {
  test('lock, rollback, publish ordering, and post-commit leftover journals stay safe', () => {
    const a = stateInput();
    mkdirSync(join(a.root, '.thaddeus', 'bin'), { recursive: true });
    writeFileSync(join(a.root, '.thaddeus', 'bin', 'keep'), 'bin');
    writeFileSync(join(a.root, '.gitignore'), '.env\n');
    const prepared = prepareIgnore(a.root);
    const s = beginInitState(a);
    expect(() => beginInitState(a)).toThrow('init lock');
    mkdirSync(join(s.stage, 'store'));
    writeFileSync(join(s.stage, 'store', 'rec'), 'data');
    writeFileSync(join(a.root, '.thaddeusignore'), 'user\n');
    expect(() =>
      s.publish({ server: a.server, repo: 'r', base: [] }, prepared)
    ).toThrow();
    s.rollback();
    s.finish();
    expect(existsSync(join(a.root, '.thaddeus', 'config.json'))).toBe(false);
    expect(readFileSync(join(a.root, '.thaddeusignore'), 'utf8')).toBe(
      'user\n'
    );
    expect(readdirSync(join(a.root, '.thaddeus'))).toEqual(['bin']);

    const b = stateInput();
    const first = beginInitState(b);
    first.mark('create-attempted');
    first.rollback();
    first.release();
    expect(() => beginInitState({ ...b, owner: 'other' })).toThrow('recovery');
    const resumed = beginInitState(b);
    expect(resumed.resumed).toBe(true);
    mkdirSync(join(resumed.stage, 'store'));
    writeFileSync(join(resumed.stage, 'store', 'rec'), 'v1');
    resumed.publish(
      { server: b.server, repo: 'r', base: [] },
      prepareIgnore(b.root)
    );
    resumed.release();
    writeFileSync(
      join(b.root, '.thaddeus', 'config.json'),
      JSON.stringify({ server: b.server, repo: 'r', base: ['new-head'] })
    );
    beginInitState(b).finish();
    expect(
      readFileSync(join(b.root, '.thaddeus', 'config.json'), 'utf8')
    ).toContain('new-head');
  });

  test('refuses rollback on tampered store or stage and rejects traversal recovery records', () => {
    const a = stateInput();
    const st = beginInitState(a);
    mkdirSync(join(st.stage, 'store'));
    writeFileSync(join(st.stage, 'store', 'rec'), 'data');
    mkdirSync(join(a.root, '.thaddeus', 'config.json'));
    expect(() =>
      st.publish(
        { server: a.server, repo: 'r', base: [] },
        prepareIgnore(a.root)
      )
    ).toThrow();
    writeFileSync(join(a.root, '.thaddeus', 'store', 'rec'), 'changed');
    expect(() => st.rollback()).toThrow('changed');
    st.release();

    const b = stateInput();
    const s2 = beginInitState(b);
    renameSync(s2.stage, s2.stage + '-moved');
    mkdirSync(s2.stage);
    writeFileSync(join(s2.stage, 'keep'), 'user');
    expect(() => s2.rollback()).toThrow('changed init stage');
    s2.release();

    const c = stateInput();
    const journal = initJournalPath(c.root, c.home);
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(
      journal,
      JSON.stringify({ version: 1, attempt: '../../outside' })
    );
    expect(() => beginInitState(c)).toThrow('recovery record');
    expect(readdirSync(c.root)).toEqual([]);
  });

  test('recovers a pre-config interrupted init with seeded ignore file cleanly on retry', async () => {
    const f = await fixture();
    writeFileSync(join(f.cwd, '.gitignore'), '.env\n');
    writeFileSync(join(f.cwd, '.env'), 'secret');
    writeFileSync(join(f.cwd, 'keep.txt'), 'source');
    const owner = loadIdentity(f.home);
    const prepared = prepareIgnore(f.cwd);
    const state = beginInitState({
      root: f.cwd,
      home: f.home,
      repo: 'seeded-recovery',
      server: 'http://t',
      owner: owner.did,
    });
    const client = new Client('http://t', owner, f.env.fetchImpl);
    await client.createRepo('seeded-recovery');
    state.mark('remote-created');
    await client.clone(
      'seeded-recovery',
      new FileBackend(join(state.stage, 'store')),
      'main',
      { expectedOwner: owner.did }
    );
    const config = join(f.cwd, '.thaddeus', 'config.json');
    mkdirSync(config);
    expect(() =>
      state.publish(
        { server: 'http://t', repo: 'seeded-recovery', base: [] },
        prepared
      )
    ).toThrow();
    rmSync(config, { recursive: true });
    state.release();

    expect(
      await run(['init', 'seeded-recovery', '--server', 'http://t'], f.env)
    ).toBe(0);
    expect(readFileSync(join(f.cwd, 'keep.txt'), 'utf8')).toBe('source');
    f.lines.length = 0;
    expect(await run(['status', '--json'], f.env)).toBe(0);
    expect(JSON.parse(f.lines[0]).added).not.toContain('.env');
  });
});
