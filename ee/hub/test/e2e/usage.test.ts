import { ready } from '@thaddeus.run/identity';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { formatBytes } from '../../src/lib/bytes';
import { type CookieJar, signInByMagicLink } from '../support/browser';
import { type Dev, randomHex, startDev } from '../support/dev';
import { createOrg, setMember, tenantIdOf, userIdOf } from '../support/hub';
import { freePort } from '../support/ports';
import {
  check,
  eventually,
  hook,
  meter,
  settled,
  type TransferReport,
  type Usage,
  usage,
} from '../support/usage';

// The acceptance run of THA-165 (spec section 12), in one run against one
// `alchemy dev` stage. Like the verification matrix it drives the compiled
// `thaddeus` CLI, a keyless server started from that binary, one HOME per
// identity, and the operator scripts `hub:limits` and `hub:usage-check`.
//
// Alice is an admin of `acme` and Dave of `beta`. Bob is a member of
// `acme` who only reads, through a browser. Every request Bob makes goes
// through `bobGet`, which sums the bytes Bob received, so Bob's meters can be
// compared with bytes the test counted itself. docs/tha-165-verification.md
// records a run; `show` prints what it quotes.
setDefaultTimeout(120_000);

const hubDir = resolve(import.meta.dir, '../..');
const root = mkdtempSync(join(tmpdir(), 'thadhub-usage-'));
const binary = join(root, 'thaddeus');
const aliceHome = join(root, 'alice');
const daveHome = join(root, 'dave');
const acme = `acme-${randomHex(3)}`;
const beta = `beta-${randomHex(3)}`;
const MIB = 1024 * 1024;
const RESUME = 'Run the same command again to pick up where it stopped.';
// The second half of a transfer refusal, with the wait rounded to hours.
const EASES =
  /; wait (\d+d \d+h|\d+d|\d+h) for the oldest days to leave the window, or ask for a higher limit \((user_)?transfer_limit\)\n/;
// Files in the large repository: enough that its tenant object ends with
// more rows than one slice of the storage check reads (5,000), and a few
// over 32 KiB, so some records are in R2.
const LARGE_FILES = 1_200;
const LARGE_BIG = 3;
let dev: Dev;
let keyless: ChildProcess;
let server = '';
let alice: CookieJar;
let bob: CookieJar;
let dave: CookieJar;
let acmeId = '';
let betaId = '';
let aliceId = '';
let bobId = '';
let daveId = '';
// What Bob's requests under acme sent and received, as the test saw them.
const bobSeen = { requests: 0, received: 0, sent: 0 };

function show(label: string, text: string): void {
  console.log(`[${label}] ${text.trim().split('\n').join(' | ')}`);
}

interface Run {
  code: number;
  out: string;
  err: string;
}

// Runs the compiled CLI as the identity in `home` and waits for it.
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

// Starts a CLI command and hands back its process and a live view of its
// output, for a run the test changes a limit under.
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
  const drained = Promise.all([
    drain(proc.stdout, (t) => (out += t)),
    drain(proc.stderr, (t) => (err += t)),
  ]);
  return {
    async until(pattern: RegExp, ms = 240_000): Promise<void> {
      const deadline = Date.now() + ms;
      while (!pattern.test(out)) {
        if (proc.exitCode !== null || Date.now() > deadline) {
          throw new Error(`no ${pattern} in output: ${out}\n${err}`);
        }
        await Bun.sleep(50);
      }
    },
    async done(): Promise<Run> {
      const code = await proc.exited;
      await drained;
      return { code, out, err };
    },
  };
}

// `thaddeus hub login` on `home`, approved in the browser of `approver`.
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

// `n` bytes of random hex text, so no two files share content.
const text = (n: number) => randomHex(Math.ceil(n / 2)).slice(0, n);

// Runs `bun scripts/limits.ts` as `moonx hub:limits` runs it, against the
// stage's Postgres, and answers its exit code and output.
function limits(...args: string[]): Run {
  const run = spawnSync('bun', ['scripts/limits.ts', ...args], {
    cwd: hubDir,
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
  show(`hub:limits ${args.join(' ')}`, `${run.stdout}${run.stderr}`);
  return { code: run.status ?? -1, out: run.stdout, err: run.stderr };
}

// Runs `bun scripts/usage-check.ts` as `moonx hub:usage-check` runs it,
// signed with the key in `home`.
function usageCheck(home: string, handle: string): Run {
  const run = spawnSync(
    'bun',
    ['scripts/usage-check.ts', dev.base, handle, '--home', home],
    { cwd: hubDir, encoding: 'utf8' }
  );
  show(`hub:usage-check ${handle}`, `${run.stdout}${run.stderr}`);
  return { code: run.status ?? -1, out: run.stdout, err: run.stderr };
}

// A GET by Bob under acme, with the bytes of its body added to what the
// test saw Bob receive from the hub.
async function bobGet(path: string): Promise<{ status: number; body: string }> {
  const res = await bob.fetch(path);
  const bytes = new Uint8Array(await res.arrayBuffer());
  bobSeen.requests += 1;
  bobSeen.sent += bytes.byteLength;
  return { status: res.status, body: new TextDecoder().decode(bytes) };
}

// A storage count without the SQLite file size, which moves by a page when
// anything is written, counted or not (a nonce, an alarm's marker).
const counted = ({ databaseSize: _, ...rest }: Usage) => rest;

// What a meter reports, settled, without the seconds to midnight.
async function report(name: string): Promise<TransferReport> {
  const { secondsToMidnight: _, ...rest } = await settled(() =>
    meter(dev, name, 'report')
  );
  return { ...rest, secondsToMidnight: 0 };
}

// Every count the run compares across a restart: both tenant objects and
// the meters of both organizations and of the three users.
async function everyCount() {
  return {
    acme: counted(await usage(dev, acmeId)),
    beta: counted(await usage(dev, betaId)),
    meters: {
      acme: await report(`org|${acmeId}`),
      beta: await report(`org|${betaId}`),
      alice: await report(`user|${aliceId}`),
      bob: await report(`user|${bobId}`),
      dave: await report(`user|${daveId}`),
    },
  };
}

// The rows of `who` in a report, summed over keys and groups.
function totalOf(r: TransferReport, who: string) {
  const total = { requests: 0, received: 0, sent: 0 };
  for (const row of r.rows.filter((x) => x.who === who)) {
    total.requests += row.requests;
    total.received += row.received;
    total.sent += row.sent;
  }
  return total;
}

// What the run checks at the end of every scenario: each tenant object's
// count agrees with its rows and its R2 objects, and Bob's transfer, as
// Bob's row in acme's meter and Bob's own meter count it, equals the bytes
// the test received for Bob.
async function agrees(): Promise<void> {
  for (const id of [acmeId, betaId]) {
    const seen = await check(dev, id);
    expect(seen.counted.sized).toBe(true);
    expect(seen.rows).toEqual({
      bytes: seen.counted.bytes,
      records: seen.counted.records,
    });
    expect(seen.inlineBytes).toBe(seen.inlineCounted);
    expect(seen.bucket.objects).toBe(seen.objectRows);
    expect(seen.bucket.orphans).toBe(0);
  }
  expect(totalOf(await report(`org|${acmeId}`), `user:${bobId}`)).toEqual(
    bobSeen
  );
  expect(totalOf(await report(`user|${bobId}`), `org:${acmeId}`)).toEqual(
    bobSeen
  );
}

const migrateArgs = (source: string, target: string) => [
  'hub',
  'migrate',
  server,
  source,
  '--to',
  target,
];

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
  for (const home of [aliceHome, daveHome]) {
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
  for (const home of [aliceHome, daveHome]) {
    expect((await cli(home, ['use', server])).code).toBe(0);
  }
  await pushRepo(aliceHome, 'alice/one', {
    'src/main.ts': 'export const one = 1;\n',
    'docs/guide.md': '# Guide\n',
    'assets/big.txt': text(40_000),
  });
  const large: Record<string, string> = {};
  for (let i = 0; i < LARGE_FILES; i++) large[`files/f${i}.txt`] = text(300);
  for (let i = 0; i < LARGE_BIG; i++) large[`big/b${i}.txt`] = text(40_000);
  await pushRepo(aliceHome, 'alice/large', large);
  await pushRepo(daveHome, 'dave/two', {
    'notes.md': '# Notes\n',
    'big.txt': text(40_000),
  });
  await pushRepo(daveHome, 'dave/three', { 'three.md': '# Three\n' });

  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  dave = await signInByMagicLink(dev.base, 'dave@hub.test');
  expect((await createOrg(alice, acme)).status).toBe(201);
  expect((await createOrg(dave, beta)).status).toBe(201);
  acmeId = await tenantIdOf(dev, acme);
  betaId = await tenantIdOf(dev, beta);
  aliceId = await userIdOf(dev, 'alice@hub.test');
  bobId = await userIdOf(dev, 'bob@hub.test');
  daveId = await userIdOf(dev, 'dave@hub.test');
  await login(aliceHome, alice);
  await login(daveHome, dave);
}, 900_000);

afterAll(async () => {
  keyless?.kill('SIGINT');
  await dev?.stop();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe('THA-165 acceptance run', () => {
  test('two organizations each move a repository in', async () => {
    const one = await cli(aliceHome, migrateArgs('alice/one', `${acme}/one`));
    expect(one.code, one.err).toBe(0);
    show('alice migrate one', one.out);
    const two = await cli(daveHome, migrateArgs('dave/two', `${beta}/two`));
    expect(two.code, two.err).toBe(0);
    show('dave migrate two', two.out);
    expect(
      (
        await setMember(alice, acme, 'bob@hub.test', [
          { repo: 'one', scopes: ['read'], paths: ['**'] },
        ])
      ).status
    ).toBe(204);
    expect((await bobGet(`/api/raw/${acme}/one/src/main.ts`)).status).toBe(200);
    const acmeNow = await usage(dev, acmeId);
    const betaNow = await usage(dev, betaId);
    show(
      'storage after the first migrations',
      `acme ${acmeNow.bytes} bytes ${acmeNow.records} records, beta ${betaNow.bytes} bytes ${betaNow.records} records`
    );
    expect(acmeNow.sized && betaNow.sized).toBe(true);
    await agrees();
  }, 300_000);

  let crossedAt = 0;
  test('a migration that crosses the storage limit partway is refused at the step that starts over it', async () => {
    const betaBefore = counted(await usage(dev, betaId));
    const betaMeter = await report(`org|${betaId}`);
    const daveMeter = await report(`user|${daveId}`);
    const before = (await usage(dev, acmeId)).bytes;
    crossedAt = before + 64 * 1024;
    expect(limits(acme, '--storage', String(crossedAt)).code).toBe(0);
    const refused = await cli(
      aliceHome,
      migrateArgs('alice/large', `${acme}/large`)
    );
    show('crossing migrate stdout', refused.out);
    show('crossing migrate stderr', refused.err);
    expect(refused.code).toBe(1);
    // It got past prepare and open, and the step after the one that
    // crossed the limit was refused.
    expect(refused.out).toContain(`opened the migration into ${acme}/large`);
    expect(refused.err).toBe(
      `refused: this organization has reached its storage limit of ${formatBytes(crossedAt)}; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence (storage_limit)\n${RESUME}\n`
    );
    const after = (await usage(dev, acmeId)).bytes;
    show(
      'crossing storage',
      `before ${before}, limit ${crossedAt}, after ${after}, over the limit by ${after - crossedAt}`
    );
    expect(after).toBeGreaterThan(crossedAt);
    expect(after - crossedAt).toBeLessThan(17 * MIB);
    // Nothing of acme's moved beta's counts.
    expect(counted(await usage(dev, betaId))).toEqual(betaBefore);
    expect(await report(`org|${betaId}`)).toEqual(betaMeter);
    expect(await report(`user|${daveId}`)).toEqual(daveMeter);
    await agrees();
  }, 300_000);

  test('a restart, and an eviction of both tenant objects and of the meters, keep every count', async () => {
    const before = await everyCount();
    await dev.restart();
    expect(await everyCount()).toEqual(before);
    for (const id of [acmeId, betaId]) await hook(dev, `tenant/${id}/evict`);
    for (const name of [
      `org|${acmeId}`,
      `org|${betaId}`,
      `user|${aliceId}`,
      `user|${bobId}`,
      `user|${daveId}`,
    ]) {
      await meter(dev, name, 'testEvict');
    }
    expect(await everyCount()).toEqual(before);
    show(
      'after restart and eviction',
      `acme ${before.acme.bytes} bytes ${before.acme.records} records, acme meter used ${before.meters.acme.used}, alice ${before.meters.alice.used}, bob ${before.meters.bob.used}`
    );
    await agrees();
  }, 300_000);

  test('at the limit, reads, status and rollback still work', async () => {
    expect((await usage(dev, acmeId)).bytes).toBeGreaterThan(crossedAt);
    const tree = await alice.fetch(`/api/tree/${acme}/one`);
    expect(tree.status).toBe(200);
    await tree.arrayBuffer();
    const big = await alice.fetch(`/api/raw/${acme}/one/assets/big.txt`);
    expect(big.status).toBe(200);
    expect((await big.text()).length).toBe(40_000);
    expect((await bobGet(`/api/raw/${acme}/one/docs/guide.md`)).body).toBe(
      '# Guide\n'
    );
    const status = await cli(aliceHome, ['hub', 'status', `${acme}/large`]);
    expect(status.code, status.err).toBe(0);
    show('status at the limit', status.out);
    const rollback = await cli(aliceHome, [
      'hub',
      'rollback',
      `${acme}/large`,
      '--yes',
    ]);
    expect(rollback.code, rollback.err).toBe(0);
    show('rollback at the limit', rollback.out);
    // The partial migration's sealed files are gone, and no R2 object is
    // left that no row points at.
    const seen = await check(dev, acmeId);
    show('check after rollback', JSON.stringify(seen));
    expect(seen.rows).toEqual({
      bytes: seen.counted.bytes,
      records: seen.counted.records,
    });
    expect(seen.bucket.orphans).toBe(0);
    expect(seen.bucket.objects).toBe(seen.objectRows);
    await agrees();
  }, 300_000);

  test('the same command at the limit is refused before it stores anything', async () => {
    const before = counted(await usage(dev, acmeId));
    const refused = await cli(
      aliceHome,
      migrateArgs('alice/large', `${acme}/large`)
    );
    show('migrate at the limit stdout', refused.out);
    show('migrate at the limit stderr', refused.err);
    expect(refused.code).toBe(1);
    expect(refused.err).toBe(
      `refused: this organization has reached its storage limit of ${formatBytes(crossedAt)}; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence (storage_limit)\n`
    );
    expect(refused.out).not.toContain('opened the migration');
    expect(counted(await usage(dev, acmeId))).toEqual(before);
    await agrees();
  }, 300_000);

  test('hub:limits raises the limit without a deploy, and the same command finishes', async () => {
    expect(limits(acme, '--storage', '1GiB').code).toBe(0);
    // The organization's transfer limit is lowered while this run is under
    // way, so its next step is refused, and raised again: the same command
    // then picks up where it stopped.
    const run = cliLive(aliceHome, migrateArgs('alice/large', `${acme}/large`));
    await run.until(/opened the migration into/);
    expect(limits(acme, '--transfer', '1MiB').code).toBe(0);
    const cut = await run.done();
    show('migrate cut by the transfer limit stdout', cut.out);
    show('migrate cut by the transfer limit stderr', cut.err);
    expect(cut.code).toBe(1);
    expect(cut.err).toStartWith(
      'refused: this organization has reached its transfer limit of 1 MiB for the last 30 days; wait '
    );
    expect(cut.err).toMatch(EASES);
    expect(cut.err).toEndWith(`(transfer_limit)\n${RESUME}\n`);
    expect(limits(acme, '--transfer', 'default').code).toBe(0);
    const finished = await cli(
      aliceHome,
      migrateArgs('alice/large', `${acme}/large`)
    );
    show('same command after the limits were raised', finished.out);
    expect(finished.code, finished.err).toBe(0);
    expect(finished.out).toContain('continuing under the consent signed at');
    expect(finished.out).toContain(`migrated ${LARGE_FILES + LARGE_BIG} files`);
    const raw = await alice.fetch(`/api/raw/${acme}/large/files/f0.txt`);
    expect(raw.status).toBe(200);
    expect((await raw.text()).length).toBe(300);
    await agrees();
  }, 900_000);

  test("a second member's transfer is on their own row and their own page", async () => {
    expect(
      (
        await setMember(alice, acme, 'bob@hub.test', [
          { repo: 'one', scopes: ['read'], paths: ['**'] },
          { repo: 'large', scopes: ['read'], paths: ['**'] },
        ])
      ).status
    ).toBe(204);
    const orgBefore = await report(`org|${acmeId}`);
    const bobBefore = await report(`user|${bobId}`);
    const betaBefore = await report(`org|${betaId}`);
    const seen = { ...bobSeen };
    for (const path of [
      `/api/tree/${acme}/large`,
      `/api/raw/${acme}/large/big/b0.txt`,
      `/api/raw/${acme}/large/big/b1.txt`,
      `/api/raw/${acme}/large/files/f7.txt`,
    ]) {
      expect((await bobGet(path)).status).toBe(200);
    }
    const sent = bobSeen.sent - seen.sent;
    const orgAfter = await report(`org|${acmeId}`);
    const bobAfter = await report(`user|${bobId}`);
    show(
      "bob's reads",
      `${bobSeen.requests - seen.requests} requests, ${sent} bytes received by the test`
    );
    expect(totalOf(orgAfter, `user:${bobId}`).sent).toBe(
      totalOf(orgBefore, `user:${bobId}`).sent + sent
    );
    expect(totalOf(bobAfter, `org:${acmeId}`).sent).toBe(
      totalOf(bobBefore, `org:${acmeId}`).sent + sent
    );
    // Alice's row did not move, and beta's meter has no row of Bob's.
    expect(totalOf(orgAfter, `user:${aliceId}`)).toEqual(
      totalOf(orgBefore, `user:${aliceId}`)
    );
    expect(await report(`org|${betaId}`)).toEqual(betaBefore);
    expect(bobAfter.rows.every((r) => r.who === `org:${acmeId}`)).toBe(true);
    // Bob's own page shows that meter, and names acme.
    const page = await bob.fetch('/settings/usage');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`data-used="${bobAfter.used}"`);
    expect(html).toContain(acme);
    expect(html).not.toContain('alice@hub.test');
    await agrees();
  }, 300_000);

  test("the second member's own limit refuses them while the first member reads on", async () => {
    const used = (await report(`user|${bobId}`)).used;
    expect(
      limits('--user', 'bob@hub.test', '--transfer', String(used)).code
    ).toBe(0);
    // A request a transfer limit refuses is counted under nobody, so it does
    // not push Bob's limit further out. The test adds neither to his bytes.
    const refusedBefore = totalOf(await report(`org|${acmeId}`), 'none');
    const res = await bob.fetch(`/api/raw/${acme}/large/files/f8.txt`);
    const body = new Uint8Array(await res.arrayBuffer());
    show(
      'bob over his limit',
      `${res.status} retry-after ${res.headers.get('retry-after')} ${new TextDecoder().decode(body)}`
    );
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(new TextDecoder().decode(body)).toContain('user_transfer_limit');
    const page = await bob.fetch(`/${acme}/large/tree/files/f8.txt`);
    await page.arrayBuffer();
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toContain('/limit?');
    expect(page.headers.get('location')).toContain('which=user');
    const aliceRead = await alice.fetch(`/api/raw/${acme}/large/files/f8.txt`);
    expect(aliceRead.status).toBe(200);
    await aliceRead.arrayBuffer();
    await eventually(async () =>
      expect(totalOf(await report(`org|${acmeId}`), 'none').requests).toBe(
        refusedBefore.requests + 2
      )
    );
    expect(limits('--user', 'bob@hub.test', '--transfer', 'default').code).toBe(
      0
    );
    await agrees();
  }, 300_000);

  test("the other organization's writes and reads move nothing of acme's", async () => {
    const before = {
      acme: counted(await usage(dev, acmeId)),
      acmeMeter: await report(`org|${acmeId}`),
      alice: await report(`user|${aliceId}`),
      bob: await report(`user|${bobId}`),
    };
    const three = await cli(
      daveHome,
      migrateArgs('dave/three', `${beta}/three`)
    );
    expect(three.code, three.err).toBe(0);
    const read = await dave.fetch(`/api/raw/${beta}/two/big.txt`);
    expect(read.status).toBe(200);
    await read.arrayBuffer();
    await settled(() => meter(dev, `org|${betaId}`, 'report'));
    expect({
      acme: counted(await usage(dev, acmeId)),
      acmeMeter: await report(`org|${acmeId}`),
      alice: await report(`user|${aliceId}`),
      bob: await report(`user|${bobId}`),
    }).toEqual(before);
    await agrees();
  }, 300_000);

  // The refusals as `thaddeus hub migrate` prints them, each at prepare,
  // before the run stores anything. The run that crossed the storage limit
  // and the one the transfer limit cut off are printed above.
  test('the refusals as the CLI prints them', async () => {
    const attempt = async (code: string, starts: string) => {
      const run = await cli(
        aliceHome,
        migrateArgs('alice/one', `${acme}/again`)
      );
      show(`refused ${code}`, run.err);
      expect(run.code).toBe(1);
      expect(run.err).toStartWith(`refused: ${starts}`);
      expect(run.err).toEndWith(`(${code})\n`);
      expect(run.out).not.toContain('opened the migration');
      return run;
    };
    expect(limits('--user', 'alice@hub.test', '--transfer', '1MiB').code).toBe(
      0
    );
    const mine = await attempt(
      'user_transfer_limit',
      'you have reached your transfer limit of 1 MiB for the last 30 days; wait '
    );
    expect(mine.err).toMatch(EASES);
    // Status is never limited.
    const status = await cli(aliceHome, ['hub', 'status', `${acme}/one`]);
    expect(status.code, status.err).toBe(0);
    expect(
      limits('--user', 'alice@hub.test', '--transfer', 'default').code
    ).toBe(0);
    expect(limits(acme, '--transfer', '1MiB').code).toBe(0);
    const theirs = await attempt(
      'transfer_limit',
      'this organization has reached its transfer limit of 1 MiB for the last 30 days; wait '
    );
    expect(theirs.err).toMatch(EASES);
    expect(limits(acme, '--transfer', 'default').code).toBe(0);
    await hook(dev, `tenant/${acmeId}/ceiling?bytes=1`);
    await attempt(
      'storage_full',
      "this organization holds as much as ThadHub can store for one organization. A rollback frees only a repository's sealed files and patches, not its evidence"
    );
    await hook(dev, `tenant/${acmeId}/ceiling`);
    expect(limits(acme, '--storage', '1MiB').code).toBe(0);
    await attempt(
      'storage_limit',
      "this organization has reached its storage limit of 1 MiB; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence"
    );
    expect(limits(acme, '--storage', 'default').code).toBe(0);
    await agrees();
  }, 300_000);

  test('rows written before the counts existed are sized again, and the total equals the check', async () => {
    const before = counted(await usage(dev, acmeId));
    await hook(dev, `tenant/${acmeId}/unsize?manual=1`);
    const waiting = await usage(dev, acmeId);
    expect([waiting.sized, waiting.bytes]).toEqual([false, 0]);
    const run = await cli(aliceHome, migrateArgs('alice/one', `${acme}/again`));
    show('refused usage_sizing', run.err);
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      'refused: ThadHub is still counting what this organization stores; try again in a few seconds (usage_sizing)\n'
    );
    // The alarm sizes the rows on its own, a slice at a time.
    await hook(dev, `tenant/${acmeId}/unsize`);
    await eventually(async () => {
      expect((await usage(dev, acmeId)).sized).toBe(true);
    }, 120_000);
    const after = counted(await usage(dev, acmeId));
    show(
      'sized again',
      `before ${before.bytes} bytes ${before.records} records, after ${after.bytes} bytes ${after.records} records`
    );
    expect(after).toEqual(before);
    const seen = await check(dev, acmeId);
    expect(seen.rows).toEqual({ bytes: after.bytes, records: after.records });
    expect((await alice.fetch(`/api/tree/${acme}/one`)).status).toBe(200);
    await agrees();
  }, 300_000);

  test('every count agrees with what the stores hold', async () => {
    for (const [handle, id, home] of [
      [acme, acmeId, aliceHome],
      [beta, betaId, daveHome],
    ] as const) {
      const now = await usage(dev, id);
      const seen = await check(dev, id);
      show(`check ${handle.split('-')[0]}`, JSON.stringify(seen));
      expect(seen.counted).toEqual({
        sized: true,
        bytes: now.bytes,
        records: now.records,
      });
      expect(seen.rows).toEqual({ bytes: now.bytes, records: now.records });
      expect(seen.inlineBytes).toBe(seen.inlineCounted);
      expect(seen.bucket.objects).toBe(seen.objectRows);
      expect(seen.bucket.bytes).toBe(seen.rows.bytes - seen.inlineCounted);
      expect(seen.bucket.orphans).toBe(0);
      expect(now.scopes.reduce((n, s) => n + s.bytes, 0)).toBe(now.bytes);
      const script = usageCheck(home, handle);
      expect(script.code).toBe(0);
      expect(script.out).toContain(
        `counted  ${now.bytes} bytes  ${now.records} records`
      );
    }
    // acme holds more rows than one slice of the check reads.
    const slices = (await check(dev, acmeId)).slices;
    show('check slices of acme', JSON.stringify(slices));
    expect(slices.rows).toBeGreaterThan(1);
    // Bob's transfer, as both of Bob's meters count it, against the bytes the
    // test received for him.
    const org = totalOf(await report(`org|${acmeId}`), `user:${bobId}`);
    const own = totalOf(await report(`user|${bobId}`), `org:${acmeId}`);
    show(
      'bob transfer',
      `test saw ${JSON.stringify(bobSeen)}, acme meter ${JSON.stringify(org)}, bob meter ${JSON.stringify(own)}`
    );
    expect(org).toEqual(bobSeen);
    expect(own).toEqual(bobSeen);
    await agrees();
  }, 300_000);
});
