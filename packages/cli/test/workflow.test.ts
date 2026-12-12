import { Client } from '@thaddeus.run/client';
import { ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { Platform } from '@thaddeus.run/platform';
import { createServer } from '@thaddeus.run/server';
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

import { loadIdentity } from '../src/identity';
import { run } from '../src/run';

beforeAll(async () => {
  await ready();
});

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-workflow-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function makeServer() {
  const srv = createServer({ backend: new MemoryBackend() });
  const fetchImpl = srv.fetch.bind(srv);
  const env = (home: string, cwd: string, out: string[] = []) => ({
    cwd,
    home,
    fetchImpl,
    out: (l: string) => out.push(l),
  });
  const newHome = async (label: string) => {
    const home = mkdtempSync(join(tmp, `${label}-`));
    expect(await run(['identity', 'init'], env(home, home))).toBe(0);
    return home;
  };
  return { fetchImpl, env, newHome };
}

describe('clone, push, land, why, and repos', () => {
  test('clone verifies --owner, status tracks edits, and push publishes to fresh clones', async () => {
    const { env, newHome } = makeServer();
    const owner = await newHome('owner');
    const other = await newHome('other');
    await run(['create', 'http://t', 'proj'], env(owner, owner));

    const a = mkdtempSync(join(tmp, 'a-'));
    expect(
      await run(
        ['clone', 'http://t', 'proj', a, '--owner', loadIdentity(owner).did],
        env(owner, a)
      )
    ).toBe(0);
    const out: string[] = [];
    expect(await run(['push'], env(owner, a, out))).toBe(0);
    expect(out.join('\n').toLowerCase()).toContain('nothing to publish');

    writeFileSync(join(a, 'readme.md'), '# hello');
    out.length = 0;
    await run(['status'], env(owner, a, out));
    expect(out.join('\n')).toContain('readme.md');

    out.length = 0;
    expect(await run(['push'], env(owner, a, out))).toBe(0);
    expect(out.join('\n').toLowerCase()).toContain('published');
    out.length = 0;
    await run(['status'], env(owner, a, out));
    expect(out.join('\n')).toContain('clean');

    const badOwner: string[] = [];
    expect(
      await run(
        [
          'clone',
          'http://t',
          'proj',
          mkdtempSync(join(tmp, 'bad-owner-')),
          '--owner',
          loadIdentity(other).did,
        ],
        env(other, tmp, badOwner)
      )
    ).toBe(1);
    expect(badOwner.join('\n')).toContain('wrong_owner');

    const b = mkdtempSync(join(tmp, 'b-'));
    expect(await run(['clone', 'http://t', 'proj', b], env(other, b))).toBe(0);
    writeFileSync(join(b, 'x.txt'), 'unauth');
    const unauth: string[] = [];
    expect(await run(['push'], env(other, b, unauth))).toBe(1);
    expect(unauth.join('\n').toLowerCase()).toContain('not authorized');
  });

  test('push --no-land, ahead push -m, land, and verified why in fresh clone', async () => {
    const { env, newHome } = makeServer();
    const home = await newHome('why');
    await run(['create', 'http://t', 'proj'], env(home, home));
    const a = mkdtempSync(join(tmp, 'why-a-'));
    await run(['clone', 'http://t', 'proj', a], env(home, a));
    writeFileSync(join(a, 'auth.rs'), 'fn refresh() {}');

    const out: string[] = [];
    expect(await run(['push', '--no-land'], env(home, a, out))).toBe(0);
    expect(out.join('\n').toLowerCase()).toContain('not landed');
    out.length = 0;
    await run(['status'], env(home, a, out));
    expect(out.join('\n')).toContain('not published');

    out.length = 0;
    expect(await run(['push', '-m', 'fix race'], env(home, a, out))).toBe(0);
    expect(out.join('\n')).toContain('1 why');
    out.length = 0;
    await run(['status'], env(home, a, out));
    expect(out.join('\n')).toContain('clean');

    const b = mkdtempSync(join(tmp, 'why-b-'));
    await run(['clone', 'http://t', 'proj', b], env(home, b));
    out.length = 0;
    expect(await run(['log'], env(home, b, out))).toBe(0);
    const logText = out.join('\n');
    expect(logText).toContain('fix race');
    const opId = logText
      .split('\n')
      .find((l) => /^[0-9a-f]{10}/.test(l))
      ?.slice(0, 10);
    expect(opId).toBeDefined();
    out.length = 0;
    expect(await run(['why', opId!], env(home, b, out))).toBe(0);
    expect(out.join('\n')).toContain('[verified]');
  });

  test('repos lists all or --mine, and delete is --yes and owner-gated', async () => {
    const { env, newHome } = makeServer();
    const a = await newHome('ra');
    const b = await newHome('rb');
    for (const h of [a, b]) await run(['use', 'http://t'], env(h, h));
    await run(['create', 'alice/one'], env(a, a));
    await run(['create', 'alice/two'], env(a, a));
    await run(['create', 'bob/one'], env(b, b));

    const names = (s: string) =>
      (JSON.parse(s) as { name: string }[]).map((r) => r.name).sort();
    let out: string[] = [];
    await run(['repos', '--json'], env(a, a, out));
    expect(names(out[0])).toEqual(['alice/one', 'alice/two', 'bob/one']);
    out = [];
    await run(['repos', '--mine', '--json'], env(a, a, out));
    expect(names(out[0])).toEqual(['alice/one', 'alice/two']);

    out = [];
    expect(await run(['delete', 'alice/one'], env(a, a, out))).toBe(2);
    expect(out.join('\n')).toContain('--yes');
    out = [];
    expect(await run(['delete', 'bob/one', '--yes'], env(a, a, out))).toBe(1);
    expect(out.join('\n')).toContain('owner');
    out = [];
    expect(await run(['delete', 'alice/one', '--yes'], env(a, a, out))).toBe(0);
    out = [];
    await run(['repos', '--json'], env(a, a, out));
    expect(names(out[0])).toEqual(['alice/two', 'bob/one']);
  });
});

describe('branches, workspaces, and collaboration', () => {
  test('copy-on-write workspaces share one store, leave dirty origin untouched, and land into main', async () => {
    const { env, newHome } = makeServer();
    const home = await newHome('br');
    const dir = join(tmp, 'br-work');
    await run(['create', 'proj', '--server', 'http://t'], env(home, tmp));
    await run(['clone', 'proj', dir, '--server', 'http://t'], env(home, tmp));
    writeFileSync(join(dir, 'a.txt'), 'base');
    expect(await run(['push', '-m', 'a'], env(home, dir))).toBe(0);

    expect(await run(['branch', 'feature'], env(home, dir))).toBe(0);
    const listed: string[] = [];
    await run(['branch', '--json'], env(home, dir, listed));
    const info = JSON.parse(listed[0]) as {
      current: string;
      branches: string[];
    };
    expect(info.current).toBe('main');
    expect(info.branches.sort()).toEqual(['feature', 'main']);

    const wsDir = join(tmp, 'br-work-feature');
    const opened: string[] = [];
    expect(await run(['workspace', 'feature'], env(home, dir, opened))).toBe(0);
    expect(opened.join('\n')).toContain('copy-on-write');
    expect(existsSync(join(wsDir, '.thaddeus', 'store'))).toBe(false);
    expect(
      (
        JSON.parse(
          readFileSync(join(wsDir, '.thaddeus', 'config.json'), 'utf8')
        ) as {
          store?: string;
        }
      ).store
    ).toBe(join(dir, '.thaddeus', 'store'));

    writeFileSync(join(dir, 'wip.txt'), 'dirty');
    writeFileSync(join(wsDir, 'b.txt'), 'work');
    expect(await run(['push', '-m', 'b'], env(home, wsDir))).toBe(0);
    expect(existsSync(join(dir, 'b.txt'))).toBe(false);

    const ws2 = join(tmp, 'br-work-feature-2');
    expect(await run(['workspace', 'feature', ws2], env(home, dir))).toBe(0);
    expect(readFileSync(join(ws2, 'b.txt'), 'utf8')).toBe('work');

    rmSync(join(dir, 'wip.txt'));
    const landed: string[] = [];
    expect(await run(['land', 'feature'], env(home, dir, landed))).toBe(0);
    expect(landed.join('\n')).toContain('landed feature into main');
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('work');
  });

  test('branch/workspace guards reject duplicates, land/ prefix, self-land, nested dirs, and git verbs', async () => {
    const { env, newHome } = makeServer();
    const home = await newHome('guard');
    const dir = join(tmp, 'guard-work');
    await run(['create', 'g', '--server', 'http://t'], env(home, tmp));
    await run(['clone', 'g', dir, '--server', 'http://t'], env(home, tmp));
    writeFileSync(join(dir, 'x.txt'), 'x');
    await run(['push', '-m', 'x'], env(home, dir));
    expect(await run(['branch', 'dup'], env(home, dir))).toBe(0);

    const cases: [string[], number, string][] = [
      [['branch', 'dup'], 1, 'already exists'],
      [['branch', 'land/sneaky'], 1, 'reserved'],
      [['land', 'main'], 2, 'itself'],
      [['workspace', 'dup', join(dir, 'inner')], 2, 'sibling'],
      [['workspace', 'ghost', join(tmp, 'ghost')], 1, 'thaddeus branch ghost'],
      [['checkout', 'dup'], 2, 'workspace'],
      [['merge', 'dup'], 2, 'land'],
    ];
    for (const [args, code, needle] of cases) {
      const out: string[] = [];
      expect(await run(args, env(home, dir, out))).toBe(code);
      expect(out.join('\n')).toContain(needle);
    }
  });

  test('owner/delegate grant enables decrypting clone, head handoff, owner land, and pull gates', async () => {
    const { fetchImpl, env, newHome } = makeServer();
    const ownerHome = await newHome('co-owner');
    const delHome = await newHome('co-del');
    const dirA = join(tmp, 'co-a');
    const dirB = join(tmp, 'co-b');

    await run(['create', 'proj', '--server', 'http://t'], env(ownerHome, tmp));
    await run(
      ['clone', 'proj', dirA, '--server', 'http://t'],
      env(ownerHome, tmp)
    );
    writeFileSync(join(dirA, 'a.txt'), 'hello');
    expect(await run(['push', '-m', 'add a'], env(ownerHome, dirA))).toBe(0);

    await run(
      ['clone', 'proj', dirB, '--server', 'http://t'],
      env(delHome, tmp)
    );
    expect(() => readFileSync(join(dirB, 'a.txt'))).toThrow();
    rmSync(dirB, { recursive: true, force: true });

    expect(
      await run(['grant', loadIdentity(delHome).did], env(ownerHome, dirA))
    ).toBe(0);
    expect(
      await run(
        ['clone', 'proj', dirB, '--server', 'http://t'],
        env(delHome, tmp)
      )
    ).toBe(0);
    expect(readFileSync(join(dirB, 'a.txt'), 'utf8')).toBe('hello');

    writeFileSync(join(dirB, 'b.txt'), 'world');
    const delOut: string[] = [];
    expect(await run(['push', '-m', 'add b'], env(delHome, dirB, delOut))).toBe(
      1
    );
    expect(delOut.join('\n')).toContain('owner signature required');
    const heads = delOut
      .join('\n')
      .match(/uploaded head IDs: ([0-9a-f, ]+)/)?.[1]
      ?.split(', ')
      .filter((h) => h.length > 0);
    expect(heads).toBeDefined();

    const ownerRepo = await new Platform().openDurable(
      'proj',
      new FileBackend(join(dirA, '.thaddeus', 'store'))
    );
    const ownerClient = new Client(
      'http://t',
      loadIdentity(ownerHome),
      fetchImpl
    );
    expect(
      await ownerClient.land('proj', ownerRepo, heads ?? [])
    ).toMatchObject({
      landed: true,
    });

    // Pull refuses dirty tree and ahead commits, then succeeds when clean.
    writeFileSync(join(dirA, 'a.txt'), 'dirty');
    const dirty: string[] = [];
    expect(await run(['pull'], env(ownerHome, dirA, dirty))).toBe(2);
    expect(dirty.join('\n')).toContain('uncommitted changes');
    writeFileSync(join(dirA, 'a.txt'), 'hello');
    expect(await run(['pull'], env(ownerHome, dirA))).toBe(0);
    expect(readFileSync(join(dirA, 'b.txt'), 'utf8')).toBe('world');

    writeFileSync(join(dirA, 'y.txt'), 'ahead');
    expect(await run(['push', '--no-land'], env(ownerHome, dirA))).toBe(0);
    const ahead: string[] = [];
    expect(await run(['pull'], env(ownerHome, dirA, ahead))).toBe(2);
    expect(ahead.join('\n')).toContain('unpublished commits');
  });
});
