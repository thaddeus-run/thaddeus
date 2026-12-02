import { ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { type CookieJar, signInByMagicLink } from '../support/browser';
import { type Dev, randomHex, startDev } from '../support/dev';
import { createOrg } from '../support/hub';
import { freePort } from '../support/ports';

// An admin renames an organization that already holds a repository, and the
// machines that use it carry on. Like the verification matrix, it drives
// only HTTP and the compiled `thaddeus` CLI: a real keyless server started
// from the binary, one HOME per identity, and ThadHub under alchemy dev.

const root = mkdtempSync(join(tmpdir(), 'thadhub-rename-'));
const binary = join(root, 'thaddeus');
const aliceHome = join(root, 'alice');
const bobHome = join(root, 'bob');
// Alice's organization: the handle she creates it with, and the one she
// renames it to. Bob has an organization of his own and is no member of hers.
const old = `acme-${randomHex(3)}`;
const renamed = `renamed-${randomHex(3)}`;
const bobOrg = `globex-${randomHex(3)}`;
let dev: Dev;
let keyless: ChildProcess;
let server = '';
let alice: CookieJar;
let bob: CookieJar;

// Prints what the verification record quotes from a run.
function show(label: string, text: string): void {
  console.log(`[${label}] ${text.trim().split('\n').join(' | ')}`);
}

interface Run {
  code: number;
  out: string;
  err: string;
}

// Runs the compiled CLI as one identity and waits for it.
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

// `thaddeus hub login` on `home`, approved in the browser of `approver`. The
// command waits for the approval, so its output is read while it runs.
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
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  expect(await proc.exited).toBe(0);
  expect(out).toContain('linked did:key:z');
}

// Makes a repository on the keyless server as the identity in `home`, with
// one version holding `files`.
async function pushRepo(
  home: string,
  name: string,
  files: Record<string, string>
): Promise<void> {
  const work = join(root, 'work', name.replace('/', '-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(work, path, '..'), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  const init = await cli(home, ['init', name], { cwd: work });
  expect(init.code, init.err).toBe(0);
  const push = await cli(home, ['push', '-m', 'first'], { cwd: work });
  expect(push.code, push.err).toBe(0);
}

async function raw(jar: CookieJar, path: string) {
  const res = await jar.fetch(`/api/raw/${path}`);
  return { status: res.status, body: await res.text() };
}

// What `thaddeus hub status` prints for a repository that was cut over.
const cutOver = (target: string) =>
  new RegExp(`^${target}: cut over at \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z$`);

beforeAll(async () => {
  await ready();
  // A throwaway binary from this checkout, like the matrix.
  const build = Bun.spawnSync({
    cmd: ['bun', 'build', '--compile', '--outfile', binary, 'src/bin.ts'],
    cwd: resolve(import.meta.dir, '../../../../packages/cli'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(build.exitCode, new TextDecoder().decode(build.stderr)).toBe(0);
  for (const home of [aliceHome, bobHome]) {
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
  await pushRepo(aliceHome, 'acme/web', {
    'src/main.ts': 'export const web = 1;\n',
    'docs/guide.md': '# Guide\n',
  });
  await pushRepo(aliceHome, 'acme/second', {
    'src/second.ts': 'export const second = 1;\n',
  });
  await pushRepo(bobHome, 'globex/notes', { 'notes.md': '# Notes\n' });

  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  expect((await createOrg(alice, old)).status).toBe(201);
  expect((await createOrg(bob, bobOrg)).status).toBe(201);
  await login(aliceHome, alice);
  await login(bobHome, bob);
}, 600_000);

afterAll(async () => {
  keyless?.kill('SIGINT');
  await dev?.stop();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe('the CLI across a rename', () => {
  test('before the rename, each machine moves a repository into its own organization', async () => {
    const migrated = await cli(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/web',
      '--to',
      `${old}/web`,
    ]);
    expect(migrated.code, migrated.err).toBe(0);
    expect(migrated.out).toMatch(/migrated 2 files, cut over at version 1/);
    show('alice migrate before', migrated.out);
    // Bob's machine works with the hub, so a refusal later is about Alice's
    // organization and not about his machine.
    const bobs = await cli(bobHome, [
      'hub',
      'migrate',
      server,
      'globex/notes',
      '--to',
      `${bobOrg}/notes`,
    ]);
    expect(bobs.code, bobs.err).toBe(0);
    show('bob migrate', bobs.out);
  }, 300_000);

  test('the admin renames the organization', async () => {
    const res = await alice.json(`/api/orgs/${old}/rename`, {
      handle: renamed,
    });
    expect([res.status, JSON.parse(await res.text())]).toEqual([
      200,
      { handle: renamed },
    ]);
  });

  test('status under the new handle reports the cutover', async () => {
    const run = await cli(aliceHome, ['hub', 'status', `${renamed}/web`]);
    expect(run.code, run.err).toBe(0);
    expect(run.out.trim()).toMatch(cutOver(`${renamed}/web`));
    show('alice status new', run.out);
  }, 120_000);

  test('a second repository moves in under the new handle and reads back', async () => {
    const run = await cli(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/second',
      '--to',
      `${renamed}/second`,
    ]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/migrated 1 files, cut over at version 1/);
    show('alice migrate after', run.out);
    expect(await raw(alice, `${renamed}/second/src/second.ts`)).toEqual({
      status: 200,
      body: 'export const second = 1;\n',
    });
  }, 300_000);

  test('status under the old handle names the new one, then reports', async () => {
    const run = await cli(aliceHome, ['hub', 'status', `${old}/web`]);
    expect(run.code, run.err).toBe(0);
    const [named, state, ...rest] = run.out.trim().split('\n');
    expect(named).toBe(`${old} is now ${renamed}`);
    expect(state).toMatch(cutOver(`${renamed}/web`));
    expect(rest).toEqual([]);
    show('alice status old', run.out);
  }, 120_000);

  test("Bob's machine is refused under both handles, in the same words", async () => {
    const underNew = await cli(bobHome, ['hub', 'status', `${renamed}/web`]);
    const underOld = await cli(bobHome, ['hub', 'status', `${old}/web`]);
    show('bob status new', underNew.err);
    show('bob status old', underOld.err);
    expect(underNew.code).not.toBe(0);
    expect(underOld.code).toBe(underNew.code);
    expect(underNew.err).toContain('not_found');
    expect(underOld.err).toBe(underNew.err);
    // Neither answer names the organization's new handle.
    expect(underOld.out).toBe('');
    expect(underNew.out).toBe('');
    expect(underOld.err).not.toContain(renamed);
  }, 120_000);

  test('after a restart, status and a raw read still work', async () => {
    await dev.restart();
    const run = await cli(aliceHome, ['hub', 'status', `${renamed}/web`]);
    expect(run.code, run.err).toBe(0);
    expect(run.out.trim()).toMatch(cutOver(`${renamed}/web`));
    show('alice status after restart', run.out);
    expect(await raw(alice, `${renamed}/web/src/main.ts`)).toEqual({
      status: 200,
      body: 'export const web = 1;\n',
    });
  }, 300_000);
});
