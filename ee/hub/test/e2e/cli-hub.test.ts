import { ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { type CookieJar, signInByMagicLink } from '../support/browser';
import { type Dev, randomHex, startDev } from '../support/dev';
import { createOrg, setMember } from '../support/hub';
import { freePort } from '../support/ports';
import { setLimit, usageOf } from '../support/usage';

const root = mkdtempSync(join(tmpdir(), 'thadhub-cli-e2e-'));
const binary = join(root, 'thaddeus');
const aliceHome = join(root, 'alice');
const alice2Home = join(root, 'alice2');
const bobHome = join(root, 'bob');
const orgA = `acme-${randomHex(3)}`;
const renamedA = `renamed-${randomHex(3)}`;
const orgB = `globex-${randomHex(3)}`;

let dev: Dev;
let keyless: ChildProcess;
let server = '';
let alice: CookieJar;
let bob: CookieJar;

interface Run {
  code: number;
  out: string;
  err: string;
}

async function cli(
  home: string,
  args: string[],
  options: { cwd?: string } = {}
): Promise<Run> {
  const proc = Bun.spawn([binary, ...args], {
    cwd: options.cwd ?? root,
    env: { ...process.env, HOME: home },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

async function login(home: string, approver: CookieJar): Promise<void> {
  const proc = Bun.spawn([binary, 'hub', 'login', dev.base], {
    cwd: root,
    env: { ...process.env, HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const reader = proc.stdout.getReader();
  let out = '';
  let userCode: string | undefined;
  while (userCode === undefined) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`hub login printed no code: ${out}`);
    out += new TextDecoder().decode(value);
    userCode = out.match(
      /and enter ([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})/
    )?.[1];
  }
  expect(
    (await approver.json('/api/hub/link/approve', { userCode })).status
  ).toBe(200);
  const stderrPromise = new Response(proc.stderr).text();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  const [code, err] = await Promise.all([proc.exited, stderrPromise]);
  expect(code, `stdout=${out}\nstderr=${err}`).toBe(0);
  expect(out).toContain('linked did:key:z');
}

async function pushRepo(
  home: string,
  name: string,
  versions: Record<string, string>[]
): Promise<void> {
  const work = join(root, 'work', name.replace('/', '-'));
  mkdirSync(work, { recursive: true });
  for (const [idx, files] of versions.entries()) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(work, path, '..'), { recursive: true });
      writeFileSync(join(work, path), text);
    }
    if (idx === 0) {
      const init = await cli(home, ['init', name], { cwd: work });
      expect(init.code, init.err).toBe(0);
    }
    const push = await cli(home, ['push', '-m', `v${idx + 1}`], { cwd: work });
    expect(push.code, push.err).toBe(0);
  }
}

async function repoNames(jar: CookieJar, org: string): Promise<string[]> {
  const orgs = JSON.parse(await (await jar.fetch('/api/orgs')).text()) as {
    org: string;
    repositories: { name: string }[];
  }[];
  return orgs.find((o) => o.org === org)?.repositories.map((r) => r.name) ?? [];
}

beforeAll(async () => {
  await ready();
  const build = Bun.spawnSync({
    cmd: ['bun', 'build', '--compile', '--outfile', binary, 'src/bin.ts'],
    cwd: resolve(import.meta.dir, '../../../../packages/cli'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(build.exitCode, new TextDecoder().decode(build.stderr)).toBe(0);

  for (const home of [aliceHome, alice2Home, bobHome]) {
    mkdirSync(home, { recursive: true });
    expect((await cli(home, ['identity', 'init'])).code).toBe(0);
  }
  const port = await freePort();
  server = `http://localhost:${port}`;
  keyless = spawn(
    binary,
    ['serve', '--data', join(root, 'data'), '--port', String(port)],
    { env: { ...process.env, HOME: aliceHome }, stdio: 'ignore' }
  );
  for (let i = 0; i < 100; i++) {
    if ((await fetch(`${server}/version`).catch(() => null))?.ok === true)
      break;
    await Bun.sleep(100);
  }
  for (const home of [aliceHome, bobHome]) {
    expect((await cli(home, ['use', server])).code).toBe(0);
  }

  await pushRepo(aliceHome, 'acme/web', [
    { 'src/main.ts': 'export const v = 1;\n', 'docs/guide.md': '# Guide\n' },
    {
      'src/main.ts': 'export const v = 2;\n',
      'docs/guide.md': '# Guide\n\nUpdated.\n',
    },
  ]);
  await pushRepo(aliceHome, 'acme/second', [
    { 'src/second.ts': 'export const second = 1;\n' },
  ]);
  await pushRepo(bobHome, 'globex/notes', [{ 'notes.md': '# Notes\n' }]);

  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  expect((await createOrg(alice, orgA)).status).toBe(201);
  expect((await createOrg(bob, orgB)).status).toBe(201);
  await login(aliceHome, alice);
  await login(bobHome, bob);
}, 600_000);

afterAll(async () => {
  keyless?.kill('SIGINT');
  await dev?.stop();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe('compiled CLI end-to-end against ThadHub', () => {
  test('links machine key, migrates from keyless server, reads back, and isolates key removal', async () => {
    const migrated = await cli(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/web',
      '--to',
      `${orgA}/web`,
    ]);
    expect(migrated.code, migrated.err).toBe(0);
    expect(migrated.out).toContain('migrated 4 files, cut over at version 2');
    expect(await repoNames(alice, orgA)).toEqual(['web']);
    expect(
      await (await alice.fetch(`/api/raw/${orgA}/web/src/main.ts`)).text()
    ).toBe('export const v = 2;\n');
    expect((await alice.fetch(`/${orgA}/web/changes/2`)).status).toBe(200);

    // Second machine works after first key is removed; removed key fails with not_linked.
    await login(alice2Home, alice);
    const firstDid = JSON.parse(
      readFileSync(
        join(aliceHome, '.config', 'thaddeus', 'identity.json'),
        'utf8'
      )
    ).did as string;
    expect(
      (
        await alice.fetch(`/api/keys/${encodeURIComponent(firstDid)}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    const removed = await cli(aliceHome, ['hub', 'status', `${orgA}/web`]);
    expect(removed.code).toBe(1);
    expect(removed.err).toContain('not_linked');
    expect((await cli(alice2Home, ['hub', 'status', `${orgA}/web`])).code).toBe(
      0
    );
    await login(aliceHome, alice);
  }, 300_000);

  test("another member cannot migrate Alice's signed keyless repo", async () => {
    expect(
      (await setMember(alice, orgA, 'bob@hub.test', [], true)).status
    ).toBe(204);
    const attempt = await cli(bobHome, [
      'hub',
      'migrate',
      server,
      'acme/web',
      '--to',
      `${orgA}/stolen`,
    ]);
    expect(attempt.code).toBe(1);
    expect(await repoNames(alice, orgA)).not.toContain('stolen');
    // Remove Bob from orgA so he is an outsider for rename checks below.
    expect(
      (await setMember(alice, orgA, 'bob@hub.test', [], false)).status
    ).toBe(204);
  }, 180_000);

  test('CLI follows org rename while outsiders get identical not_found without leaking new handle', async () => {
    const bobId = (
      JSON.parse(
        await (await alice.fetch(`/api/orgs/${orgA}/members`)).text()
      ) as {
        members: { email: string; userId: string }[];
      }
    ).members.find((m) => m.email === 'bob@hub.test')?.userId;
    if (bobId !== undefined) {
      expect(
        (
          await alice.fetch(`/api/orgs/${orgA}/members/${bobId}/remove`, {
            method: 'POST',
          })
        ).status
      ).toBe(204);
    }

    const res = await alice.json(`/api/orgs/${orgA}/rename`, {
      handle: renamedA,
    });
    expect(res.status).toBe(200);

    const statusNew = await cli(aliceHome, [
      'hub',
      'status',
      `${renamedA}/web`,
    ]);
    expect(statusNew.code, statusNew.err).toBe(0);
    expect(statusNew.out).toContain(`${renamedA}/web: cut over at `);

    const statusOld = await cli(aliceHome, ['hub', 'status', `${orgA}/web`]);
    expect(statusOld.code, statusOld.err).toBe(0);
    expect(statusOld.out).toContain(`${orgA} is now ${renamedA}`);

    const bobNew = await cli(bobHome, ['hub', 'status', `${renamedA}/web`]);
    const bobOld = await cli(bobHome, ['hub', 'status', `${orgA}/web`]);
    expect(bobNew.code).not.toBe(0);
    expect(bobOld.code).toBe(bobNew.code);
    expect(bobOld.err).toBe(bobNew.err);
    expect(bobOld.err).not.toContain(renamedA);
  }, 180_000);

  test('storage limit stops CLI migrate and raising via hub:limits lets the same command finish', async () => {
    const used = (await usageOf(dev, renamedA)).bytes;
    await setLimit(dev, renamedA, { storage: Math.max(1, used - 1) });
    const refused = await cli(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/second',
      '--to',
      `${renamedA}/second`,
    ]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('storage limit');

    const raised = spawnSync(
      'bun',
      ['scripts/limits.ts', renamedA, '--storage', '1GiB'],
      {
        cwd: resolve(import.meta.dir, '../..'),
        encoding: 'utf8',
        env: {
          ...process.env,
          HUB_DB_HOST: '127.0.0.1',
          HUB_DB_PORT: String(dev.postgres.port),
          HUB_DB_NAME: dev.postgres.database,
          HUB_DB_USER: dev.postgres.user,
          HUB_DB_PASSWORD: dev.postgres.password,
        },
      }
    );
    expect(raised.status, raised.stderr).toBe(0);

    const finished = await cli(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/second',
      '--to',
      `${renamedA}/second`,
    ]);
    expect(finished.code, finished.err).toBe(0);
    expect(
      await (
        await alice.fetch(`/api/raw/${renamedA}/second/src/second.ts`)
      ).text()
    ).toBe('export const second = 1;\n');
  }, 240_000);

  test('survives runtime restart and rollback leaves keyless source cloneable', async () => {
    await dev.restart();
    const afterRestart = await cli(aliceHome, [
      'hub',
      'status',
      `${renamedA}/web`,
    ]);
    expect(afterRestart.code, afterRestart.err).toBe(0);
    expect(
      await (await alice.fetch(`/api/raw/${renamedA}/web/src/main.ts`)).text()
    ).toBe('export const v = 2;\n');

    const withdrawn = await cli(aliceHome, [
      'hub',
      'rollback',
      `${renamedA}/web`,
      '--yes',
    ]);
    expect(withdrawn.code, withdrawn.err).toBe(0);
    expect(await repoNames(alice, renamedA)).not.toContain('web');

    const target = join(root, 'clone');
    mkdirSync(target, { recursive: true });
    const cloned = await cli(aliceHome, ['clone', 'acme/web', 'web'], {
      cwd: target,
    });
    expect(cloned.code, cloned.err).toBe(0);
    expect(readFileSync(join(target, 'web', 'src', 'main.ts'), 'utf8')).toBe(
      'export const v = 2;\n'
    );
    expect(existsSync(join(target, 'web', 'docs', 'guide.md'))).toBe(true);
  }, 300_000);
});
