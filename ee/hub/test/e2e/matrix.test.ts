import { proveAction } from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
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
import postgres from 'postgres';

import {
  base64url,
  HubClient,
  HubRefusal,
  requestDigest,
} from '../../../../packages/cli/src/hub-client';
import {
  CookieJar,
  sessionOf,
  signInByFakeGithub,
  signInByMagicLink,
} from '../support/browser';
import { type Dev, startDev } from '../support/dev';
import { createOrg, setMember, tenantIdOf, userIdOf } from '../support/hub';
import { freePort } from '../support/ports';
import { ageSession, HOUR, MINUTE } from '../support/time';

// The verification matrix from section 8 of the THA-54 spec, one test per
// case, numbered the same way. It drives only HTTP and the compiled
// `thaddeus` CLI: a real keyless server started from the binary, one HOME per
// identity, and ThadHub under alchemy dev.

const root = mkdtempSync(join(tmpdir(), 'thadhub-matrix-'));
const binary = join(root, 'thaddeus');
const NOT_FOUND = '{"error":"not_found"}';
const aliceHome = join(root, 'alice');
const alice2Home = join(root, 'alice-second-machine');
const bobHome = join(root, 'bob');
let dev: Dev;
let keyless: ChildProcess;
let server = '';
const orgA = `acme-${crypto.randomUUID().slice(0, 6)}`;
const orgB = `beta-${crypto.randomUUID().slice(0, 6)}`;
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
  options: { cwd?: string; input?: string } = {}
): Promise<Run> {
  const proc = Bun.spawn([binary, ...args], {
    cwd: options.cwd ?? root,
    env: { ...process.env, HOME: home },
    stdin:
      options.input === undefined
        ? 'ignore'
        : new TextEncoder().encode(options.input),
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

// Starts a CLI command and hands back its process and a live view of its
// output, for commands that wait (login) or get killed (migrate).
function cliLive(home: string, args: string[]) {
  const proc = Bun.spawn([binary, ...args], {
    cwd: root,
    env: { ...process.env, HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let out = '';
  let err = '';
  const drain = async (
    stream: ReadableStream<Uint8Array>,
    add: (text: string) => void
  ) => {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      add(new TextDecoder().decode(value));
    }
  };
  void drain(proc.stdout, (t) => (out += t));
  void drain(proc.stderr, (t) => (err += t));
  return {
    proc,
    out: () => out,
    err: () => err,
    async until(pattern: RegExp, ms = 120_000): Promise<RegExpMatchArray> {
      const deadline = Date.now() + ms;
      for (;;) {
        const match = out.match(pattern);
        if (match !== null) return match;
        if (proc.exitCode !== null || Date.now() > deadline) {
          throw new Error(`no ${pattern} in output: ${out}\n${err}`);
        }
        await Bun.sleep(100);
      }
    },
  };
}

// `thaddeus hub login` on `home`, approved in the browser of `approver`.
async function login(home: string, approver: CookieJar): Promise<void> {
  const run = cliLive(home, ['hub', 'login', dev.base]);
  const [, userCode] = await run.until(
    /and enter ([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})/
  );
  expect(
    (await approver.json('/api/hub/link/approve', { userCode })).status
  ).toBe(200);
  expect(await run.proc.exited).toBe(0);
  expect(run.out()).toContain('linked did:key:z');
  show('hub login', run.out());
}

async function raw(jar: CookieJar, org: string, path: string) {
  const res = await jar.fetch(`/api/raw/${org}/web/${path}`);
  return { status: res.status, body: await res.text() };
}

async function repoNames(jar: CookieJar, org: string): Promise<string[]> {
  const orgs = JSON.parse(await (await jar.fetch('/api/orgs')).text()) as {
    org: string;
    repositories: { name: string }[];
  }[];
  return orgs.find((o) => o.org === org)?.repositories.map((r) => r.name) ?? [];
}

const allScopes = (repo: string) => [
  {
    repo,
    scopes: ['read', 'edit', 'execute', 'review', 'integrate'],
    paths: ['**'],
  },
];

beforeAll(async () => {
  await ready();
  // A throwaway binary from this checkout, like the migrate real-path test.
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
  // The keyless server, with Alice's repository of three versions.
  const port = await freePort();
  server = `http://localhost:${port}`;
  keyless = spawn(
    binary,
    ['serve', '--data', join(root, 'data'), '--port', String(port)],
    {
      env: { ...process.env, HOME: aliceHome },
      stdio: 'ignore',
    }
  );
  for (let i = 0; i < 100; i++) {
    if ((await fetch(`${server}/version`).catch(() => null))?.ok === true)
      break;
    await Bun.sleep(100);
  }
  expect((await cli(aliceHome, ['use', server])).code).toBe(0);
  const work = join(root, 'work', 'web');
  mkdirSync(join(work, 'src'), { recursive: true });
  mkdirSync(join(work, 'docs'), { recursive: true });
  writeFileSync(join(work, 'src', 'main.ts'), 'export const version = 1;\n');
  writeFileSync(join(work, 'docs', 'guide.md'), '# Guide\n');
  expect((await cli(aliceHome, ['init', 'acme/web'], { cwd: work })).code).toBe(
    0
  );
  expect(
    (await cli(aliceHome, ['push', '-m', 'first'], { cwd: work })).code
  ).toBe(0);
  writeFileSync(join(work, 'src', 'main.ts'), 'export const version = 2;\n');
  writeFileSync(join(work, 'src', 'util.ts'), 'export const util = true;\n');
  expect(
    (await cli(aliceHome, ['push', '-m', 'second'], { cwd: work })).code
  ).toBe(0);
  writeFileSync(join(work, 'docs', 'guide.md'), '# Guide\n\nUpdated.\n');
  expect(
    (await cli(aliceHome, ['push', '-m', 'third'], { cwd: work })).code
  ).toBe(0);
  // A bigger repository for the interrupted migrations.
  const big = join(root, 'work', 'big');
  mkdirSync(join(big, 'files'), { recursive: true });
  for (let i = 0; i < 400; i++)
    writeFileSync(join(big, 'files', `f${i}.txt`), `file ${i}\n`);
  expect((await cli(aliceHome, ['init', 'acme/big'], { cwd: big })).code).toBe(
    0
  );
  expect(
    (await cli(aliceHome, ['push', '-m', 'many files'], { cwd: big })).code
  ).toBe(0);

  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, orgA)).status).toBe(201);
}, 600_000);

afterAll(async () => {
  keyless?.kill('SIGINT');
  await dev?.stop();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe('THA-54 verification matrix', () => {
  test('9: link a key, migrate from the keyless server, open the repository, view a change', async () => {
    await login(aliceHome, alice);
    expect(
      JSON.parse(
        readFileSync(join(aliceHome, '.config', 'thaddeus', 'hub.json'), 'utf8')
      )
    ).toMatchObject({
      url: dev.base,
      email: 'alice@hub.test',
    });
    const migrated = await cli(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/web',
      '--to',
      `${orgA}/web`,
    ]);
    expect(migrated.code, migrated.err).toBe(0);
    show('case 9 hub migrate', migrated.out);
    // One line of progress per step: five files over three versions, so
    // five patches, and one request each for evidence, upload and verify.
    expect(migrated.out.trim().split('\n')).toEqual([
      `reading acme/web from ${server}`,
      `opened the migration into ${orgA}/web`,
      'sent evidence part 1 of 1',
      'checked the evidence of 5 files',
      'uploaded 5 of 5 files',
      'built 5 of 5 patches',
      'verified 5 of 5 files',
      'migrated 5 files, cut over at version 3',
    ]);
    expect(await repoNames(alice, orgA)).toEqual(['web']);
    expect((await raw(alice, orgA, 'src/main.ts')).body).toBe(
      'export const version = 2;\n'
    );
    const page = await alice.fetch(`/${orgA}/web/tree/src/main.ts`);
    expect(page.status).toBe(200);
    const change = JSON.parse(
      await (await alice.fetch(`/api/changes/${orgA}/web/3`)).text()
    ) as {
      files: { path: string; kind: string }[];
      parts: { start: number; count: number }[];
    };
    expect(change).toMatchObject({
      files: [{ path: 'docs/guide.md', kind: 'modified' }],
      parts: [{ start: 0, count: 1 }],
    });
    // The part holds the patch the migration built and stored.
    const part = await (
      await alice.fetch(`/api/changes/${orgA}/web/3?part=0`)
    ).text();
    expect(part).toBe(
      `${JSON.stringify({
        path: 'docs/guide.md',
        kind: 'modified',
        binary: false,
        patch:
          'diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1 +1,3 @@\n # Guide\n+\n+Updated.\n',
      })}\n`
    );
    expect((await alice.fetch(`/${orgA}/web/changes/3`)).status).toBe(200);
  }, 300_000);

  test('1: two members with different path grants each read inside and are refused outside', async () => {
    expect(
      (
        await setMember(
          alice,
          orgA,
          'alice@hub.test',
          [{ repo: 'web', scopes: ['read'], paths: ['docs/**'] }],
          true
        )
      ).status
    ).toBe(204);
    expect(
      (
        await setMember(alice, orgA, 'bob@hub.test', [
          { repo: 'web', scopes: ['read'], paths: ['src/**'] },
        ])
      ).status
    ).toBe(204);
    bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    expect((await raw(alice, orgA, 'docs/guide.md')).status).toBe(200);
    expect(await raw(alice, orgA, 'src/main.ts')).toEqual({
      status: 404,
      body: NOT_FOUND,
    });
    expect((await raw(bob, orgA, 'src/main.ts')).status).toBe(200);
    expect(await raw(bob, orgA, 'docs/guide.md')).toEqual({
      status: 404,
      body: NOT_FOUND,
    });
    // Alice gets every scope back for the later cases.
    expect(
      (await setMember(alice, orgA, 'alice@hub.test', allScopes('web'), true))
        .status
    ).toBe(204);
  });

  test('2: a member of one organization gets the standard 404 for a file of another', async () => {
    expect((await createOrg(alice, orgB)).status).toBe(201);
    const migrated = await cli(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/web',
      '--to',
      `${orgB}/web`,
    ]);
    expect(migrated.code, migrated.err).toBe(0);
    expect((await raw(alice, orgB, 'src/main.ts')).status).toBe(200);
    expect(await raw(bob, orgB, 'src/main.ts')).toEqual({
      status: 404,
      body: NOT_FOUND,
    });
  }, 300_000);

  test('3: a web session past 8 hours and one idle past 1 hour are refused', async () => {
    const old = await signInByMagicLink(dev.base, 'bob@hub.test');
    await ageSession(dev, (await sessionOf(old))?.session.id ?? '', {
      elapsed: 8 * HOUR + MINUTE,
      idle: MINUTE,
    });
    expect((await old.fetch('/api/me')).status).toBe(401);
    expect((await raw(old, orgA, 'src/main.ts')).status).toBe(401);
    const idle = await signInByMagicLink(dev.base, 'bob@hub.test');
    await ageSession(dev, (await sessionOf(idle))?.session.id ?? '', {
      elapsed: 2 * HOUR,
      idle: 61 * MINUTE,
    });
    expect((await idle.fetch('/api/me')).status).toBe(401);
  });

  let revoked: CookieJar;
  test('4: one browser signs another out and its next request is refused', async () => {
    revoked = await signInByMagicLink(dev.base, 'alice@hub.test');
    const id = (await sessionOf(revoked))?.session.id ?? '';
    expect((await raw(revoked, orgA, 'src/main.ts')).status).toBe(200);
    expect(
      (await alice.fetch(`/api/sessions/${id}/revoke`, { method: 'POST' }))
        .status
    ).toBe(204);
    expect((await revoked.fetch('/api/me')).status).toBe(401);
    expect((await raw(revoked, orgA, 'src/main.ts')).status).toBe(401);
  });

  test('5: an admin removes a member and their next request fails', async () => {
    expect((await raw(bob, orgA, 'src/main.ts')).status).toBe(200);
    const bobId = await userIdOf(dev, 'bob@hub.test');
    expect(
      (
        await alice.fetch(`/api/orgs/${orgA}/members/${bobId}/remove`, {
          method: 'POST',
        })
      ).status
    ).toBe(204);
    expect(await raw(bob, orgA, 'src/main.ts')).toEqual({
      status: 404,
      body: NOT_FOUND,
    });
  });

  test('6: a cross-origin logout is refused, and a planted cookie is not the session after sign-in', async () => {
    expect(
      (
        await alice.fetch('/api/logout', {
          method: 'POST',
          origin: 'https://evil.test',
        })
      ).status
    ).toBe(403);
    expect((await alice.fetch('/api/me')).status).toBe(200);
    const planted = new CookieJar(dev.base);
    planted.cookies.set('__Host-thadhub.session', 'chosen-by-attacker');
    await signInByMagicLink(dev.base, 'carol@hub.test', planted);
    expect(planted.cookies.get('__Host-thadhub.session')).not.toBe(
      'chosen-by-attacker'
    );
    expect((await sessionOf(planted))?.user.email).toBe('carol@hub.test');
  });

  test('7: after a runtime restart and an eviction, live sessions work and spent things stay spent', async () => {
    // A used link code, and a signed machine request already accepted once.
    const key = Identity.create();
    const hub = new HubClient(dev.base, key);
    const started = await hub.startLink('spare');
    expect(
      (
        await alice.json('/api/hub/link/approve', {
          userCode: started.userCode,
        })
      ).status
    ).toBe(200);
    await hub.completeLink(started.deviceCode);
    const service = JSON.parse(
      readFileSync(join(aliceHome, '.config', 'thaddeus', 'hub.json'), 'utf8')
    ).service as string;
    const orgAId = await tenantIdOf(dev, orgA);
    const token = await hub.issue(
      { org: orgA, tenant: orgAId, repo: 'web' },
      service
    );
    const path = `/api/trusted/${orgA}/web/migrate/status`;
    const action = {
      scope: 'read' as const,
      tenant: orgAId,
      repo: 'web',
      paths: ['**'],
      digest: await requestDigest('POST', path, new Uint8Array()),
    };
    const headers = {
      'x-thaddeus-token': token,
      'x-thaddeus-proof': base64url(
        new TextEncoder().encode(
          JSON.stringify(proveAction(key, token, action))
        )
      ),
    };
    expect(
      (await fetch(`${dev.base}${path}`, { method: 'POST', headers })).status
    ).toBe(200);

    await dev.restart();
    await fetch(`${dev.base}/__test/tenant/${orgAId}/evict`, {
      method: 'POST',
    });

    expect((await alice.fetch('/api/me')).status).toBe(200);
    expect((await raw(alice, orgA, 'src/main.ts')).status).toBe(200);
    expect((await revoked.fetch('/api/me')).status).toBe(401);
    const again = await hub
      .completeLink(started.deviceCode)
      .catch((e: unknown) => e);
    expect(again).toBeInstanceOf(HubRefusal);
    const replay = await fetch(`${dev.base}${path}`, {
      method: 'POST',
      headers,
    });
    expect(replay.status).toBe(403);
    expect(await replay.text()).toContain('replayed');
  }, 300_000);

  test('8: GitHub and a magic link with the same email reach one user', async () => {
    const byLink = await sessionOf(
      await signInByMagicLink(dev.base, 'dave@hub.test')
    );
    const byGithub = await sessionOf(
      await signInByFakeGithub(dev.base, 'dave@hub.test')
    );
    expect(byGithub?.user.id ?? 'none').toBe(byLink?.user.id ?? 'other');
  });

  test('10: a second machine key works, and removing the first leaves it working', async () => {
    await login(alice2Home, alice);
    expect(
      (await cli(alice2Home, ['hub', 'status', `${orgA}/web`])).out
    ).toContain(`${orgA}/web: `);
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
    const first = await cli(aliceHome, ['hub', 'status', `${orgA}/web`]);
    expect(first.code).toBe(1);
    // The CLI resolves the handle first, and resolve refuses a key that is
    // no longer linked before it looks at any organization.
    expect(first.err).toContain('not_linked');
    const second = await cli(alice2Home, ['hub', 'status', `${orgA}/web`]);
    expect(second.code, second.err).toBe(0);
    show('case 10 first machine', first.err);
    show('case 10 second machine', second.out);
    // Link the first machine again for the cases that follow.
    await login(aliceHome, alice);
  }, 300_000);

  test("11: another member cannot migrate a repository Alice's key signed", async () => {
    expect(
      (await setMember(alice, orgA, 'bob@hub.test', [], true)).status
    ).toBe(204);
    bob = await signInByMagicLink(dev.base, 'bob@hub.test');
    await login(bobHome, bob);
    expect((await cli(bobHome, ['use', server])).code).toBe(0);
    const attempt = await cli(bobHome, [
      'hub',
      'migrate',
      server,
      'acme/web',
      '--to',
      `${orgA}/stolen`,
    ]);
    expect(attempt.code).toBe(1);
    show('case 11 bob migrate', attempt.err);
    expect(await repoNames(alice, orgA)).not.toContain('stolen');
  }, 300_000);

  test('12: a link code fails after 10 minutes and on second use', async () => {
    const hub = new HubClient(dev.base, Identity.create());
    const stale = await hub.startLink('old');
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      await sql`update link_request set expires_at = expires_at - interval '601 seconds' where user_code = ${stale.userCode}`;
    } finally {
      await sql.end();
    }
    expect(
      (await alice.json('/api/hub/link/approve', { userCode: stale.userCode }))
        .status
    ).toBe(400);
    const fresh = await hub.startLink('new');
    expect(
      (await alice.json('/api/hub/link/approve', { userCode: fresh.userCode }))
        .status
    ).toBe(200);
    expect(await hub.completeLink(fresh.deviceCode)).not.toBeNull();
    let second: unknown;
    try {
      await hub.completeLink(fresh.deviceCode);
    } catch (error) {
      second = error;
    }
    expect(second).toBeInstanceOf(HubRefusal);
  });

  test('13: a migration killed halfway, and one cut off by a runtime restart, both finish on the next run', async () => {
    const killed = cliLive(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/big',
      '--to',
      `${orgA}/big`,
    ]);
    await killed.until(/uploaded 200 of 400 files/, 240_000);
    killed.proc.kill('SIGKILL');
    await killed.proc.exited;
    show('case 13 killed run', killed.out());
    const resumed = cliLive(aliceHome, [
      'hub',
      'migrate',
      server,
      'acme/big',
      '--to',
      `${orgA}/big`,
    ]);
    await resumed.until(
      /resuming: \d+ of 400 files are already on the hub/,
      240_000
    );
    // The killed run's consent is used again, so the hub has its evidence.
    expect(resumed.out()).toContain('continuing under the consent signed at');
    expect(resumed.out()).toContain('the hub already has');
    expect(resumed.out()).not.toContain('sent evidence part');
    // Cut this run off with a restart of the whole runtime, once it is past
    // the evidence. The kill above may have come after the second upload,
    // so this run may upload nothing and go on to the patches.
    await resumed.until(
      /uploaded \d+ of \d+ files|built \d+ of \d+ patches/,
      240_000
    );
    await dev.restart();
    const interrupted = (await resumed.proc.exited) !== 0;
    // The restart normally cuts the run off. If the run had already sent its
    // last request, it finished, which also satisfies the case.
    console.log(
      `case 13: the restart ${interrupted ? 'interrupted' : 'did not interrupt'} the second run`
    );
    if (interrupted) {
      const finished = await cli(aliceHome, [
        'hub',
        'migrate',
        server,
        'acme/big',
        '--to',
        `${orgA}/big`,
      ]);
      show('case 13 restarted run', `${resumed.out()} ${resumed.err()}`);
      show('case 13 final run', finished.out);
      expect(finished.code, finished.err).toBe(0);
      expect(finished.out).toContain('continuing under the consent signed at');
      expect(finished.out).not.toContain('sent evidence part');
      expect(finished.out).toContain('migrated 400 files');
    } else {
      expect(resumed.out()).toContain('migrated 400 files');
    }
    expect(await repoNames(alice, orgA)).toContain('big');
    expect(
      (await alice.fetch(`/api/raw/${orgA}/big/files/f399.txt`)).status
    ).toBe(200);
  }, 900_000);

  test('14: after rollback the repository leaves the dashboard and the keyless source still clones', async () => {
    const withdrawn = await cli(aliceHome, [
      'hub',
      'rollback',
      `${orgA}/web`,
      '--yes',
    ]);
    expect(withdrawn.code, withdrawn.err).toBe(0);
    show('case 14 rollback', withdrawn.out);
    expect(await repoNames(alice, orgA)).not.toContain('web');
    expect(await raw(alice, orgA, 'src/main.ts')).toEqual({
      status: 404,
      body: NOT_FOUND,
    });
    const target = join(root, 'clone');
    mkdirSync(target, { recursive: true });
    const cloned = await cli(aliceHome, ['clone', 'acme/web', 'web'], {
      cwd: target,
    });
    expect(cloned.code, cloned.err).toBe(0);
    show('case 14 clone', cloned.out);
    expect(readFileSync(join(target, 'web', 'src', 'main.ts'), 'utf8')).toBe(
      'export const version = 2;\n'
    );
    expect(existsSync(join(target, 'web', 'docs', 'guide.md'))).toBe(true);
  }, 300_000);
});
