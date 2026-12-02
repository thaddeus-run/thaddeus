import { Client } from '@thaddeus.run/client';
import { type Identity, ready } from '@thaddeus.run/identity';
import {
  decodeConsent,
  EVIDENCE_PART_RECORDS,
  type EvidenceRecord,
  signConsent,
} from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { consentPath } from '../src/hub';
import { evidenceParts } from '../src/hub-client';
import { identityPath, loadIdentity } from '../src/identity';
import { type CliEnv, run } from '../src/run';
import { EMAIL, FakeHub } from './fixtures/fake-hub';

// `thaddeus hub` against a fake hub (fixtures/fake-hub.ts): the real
// Authority, KeyCustody and Migrator behind the routes ThadHub serves. The
// source is a keyless server in this process. Both are reached through the
// CLI's injected fetch.

await ready();

const KEYLESS = 'http://keyless.test';
const HUB = 'http://localhost:4455';
const NOT_LOGGED_IN = 'not logged in to a hub, run thaddeus hub login';
const encoder = new TextEncoder();

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-hub-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// 64 MiB bodies, for the source whose files are 3 MiB each.
const keyless = createServer({
  backend: new MemoryBackend(),
  maxRequestBodyBytes: 64 * 1024 * 1024,
});
const keylessFetch = keyless.fetch.bind(keyless);

// Every request the CLI sent, as `<host> <method> <path>`, in order.
const trace: string[] = [];

// The CLI's single fetch, sent to the keyless server or the hub by host.
// `closed` keyless requests fail first as Bun's fetch fails when a server's
// idle timeout closes the connection before it answers.
function route(
  hub: FakeHub,
  closed = 0
): (request: Request) => Promise<Response> {
  let toClose = closed;
  return (request) => {
    const { host, pathname } = new URL(request.url);
    trace.push(`${host} ${request.method} ${pathname}`);
    if (host === 'keyless.test') {
      if (toClose > 0) {
        toClose -= 1;
        return Promise.reject(
          Object.assign(
            new Error(
              'The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()'
            ),
            { code: 'ECONNRESET' }
          )
        );
      }
      return keylessFetch(request);
    }
    if (host === 'localhost:4455') return hub.fetch(request);
    return Promise.reject(new TypeError(`no route to ${host}`));
  };
}

interface Captured {
  out: string[];
  err: string[];
  sleeps: number[];
  stdinReads: number;
  asked: string[];
}

async function cli(
  home: string,
  hub: FakeHub,
  argv: string[],
  options: { stdin?: string; ask?: string; closed?: number } = {}
): Promise<Captured & { code: number }> {
  const captured: Captured = {
    out: [],
    err: [],
    sleeps: [],
    stdinReads: 0,
    asked: [],
  };
  const { ask } = options;
  const env: CliEnv = {
    cwd: home,
    home,
    fetchImpl: route(hub, options.closed),
    out: (line) => captured.out.push(line),
    err: (line) => captured.err.push(line),
    sleep: (ms) => {
      captured.sleeps.push(ms);
      return Promise.resolve();
    },
    stdin: () => {
      captured.stdinReads += 1;
      return Promise.resolve(options.stdin ?? '');
    },
    // The binary's one-line terminal question, when a test stands in for it.
    ...(ask === undefined
      ? {}
      : {
          ask: (question: string) => {
            captured.asked.push(question);
            return Promise.resolve(ask);
          },
        }),
  };
  const code = await run(['hub', ...argv], env);
  return { ...captured, code };
}

async function newHome(prefix: string): Promise<string> {
  const home = mkdtempSync(join(tmp, `${prefix}-`));
  expect(
    await run(['identity', 'init'], { cwd: home, home, out: () => {} })
  ).toBe(0);
  return home;
}

const hubFile = (home: string): string =>
  join(home, '.config', 'thaddeus', 'hub.json');

// Publishes `versions` onto main of a new repository the owner signs, one
// landed version each, as the CLI's push and land would.
async function source(
  owner: Identity,
  name: string,
  versions: Record<string, string>[],
  create = true
): Promise<void> {
  const client = new Client(KEYLESS, owner, keylessFetch);
  if (create) await client.createRepo(name);
  const { repo } = await client.clone(name, new MemoryBackend());
  for (const [i, files] of versions.entries()) {
    const view = `work/${i}`;
    repo.log.fork(view, 'main');
    for (const [path, content] of Object.entries(files)) {
      await repo.log.write(view, path, encoder.encode(content), owner);
    }
    const heads = [...repo.log.heads(view)];
    await client.push(name, repo, heads);
    expect((await client.land(name, repo, heads, 'main')).landed).toBe(true);
    await client.pull(name, repo, new MemoryBackend(), 'main');
  }
}

const file = (n: number): string => `src/file-${String(n).padStart(3, '0')}.ts`;

let ownerHome: string;
let owner: Identity;

beforeAll(async () => {
  ownerHome = await newHome('owner');
  owner = loadIdentity(ownerHome);
  // 150 files over two versions: 120, then 10 changed and 20 added.
  const first: Record<string, string> = {};
  for (let i = 0; i < 120; i += 1) first[file(i)] = `export const v${i} = 1;\n`;
  const second: Record<string, string> = {};
  for (let i = 0; i < 10; i += 1) second[file(i)] = `export const v${i} = 2;\n`;
  for (let i = 120; i < 140; i += 1)
    second[file(i)] = `export const v${i} = 1;\n`;
  await source(owner, 'me/big', [first, second]);
  await source(owner, 'me/small', [{ 'readme.md': '# small\n' }]);
  // 1,400 small files: about 4,200 evidence records, a few kilobytes each,
  // so the record cap, not the byte cap, splits them.
  const wide: Record<string, string> = {};
  for (let i = 0; i < 1_400; i += 1) wide[`w/${i}.txt`] = `${i}\n`;
  await source(owner, 'me/wide', [wide]);
  // Three files of 3 MiB, so their evidence takes two 8 MiB parts.
  await source(
    owner,
    'me/heavy',
    ['a', 'b', 'c'].map((name) => ({
      [`${name}.bin`]: name.repeat(3 * 1024 * 1024),
    }))
  );
}, 120_000);

async function login(home: string, hub: FakeHub): Promise<void> {
  const result = await cli(home, hub, ['login', HUB]);
  expect(result.err).toEqual([]);
  expect(result.code).toBe(0);
}

const uploads = (lines: string[]): string[] =>
  lines.filter((l) => l.startsWith('uploaded '));
const patches = (lines: string[]): string[] =>
  lines.filter((l) => l.startsWith('built '));
const verified = (lines: string[]): string[] =>
  lines.filter((l) => l.startsWith('verified '));

// The consent the owner's machine saved for a migration into `org/repo` on
// the test hub, or null when none is saved. It is filed under the
// organization's tenant ID, not its handle.
function savedConsent(hub: FakeHub, org: string, repo: string) {
  const path = consentPath(ownerHome, HUB, hub.tenantOf(org), repo);
  if (!existsSync(path)) return null;
  return decodeConsent(
    (JSON.parse(readFileSync(path, 'utf8')) as { token: string }).token
  );
}

// When the hub's consent with this id was signed, as the CLI prints it.
function issuedAt(hub: FakeHub, id: string | undefined): string {
  const saved = savedConsent(hub, 'acme', 'web');
  expect(saved?.id).toBe(id);
  return new Date(saved?.issuedAt ?? 0).toISOString();
}

// The trusted-route paths the hub was sent since it had seen `from` paths.
const trustedPaths = (hub: FakeHub, from: number): string[] =>
  hub.paths.slice(from).filter((p) => p.startsWith('/api/trusted/'));

const UPDATE_CLI =
  'refused: this organization needs a newer thaddeus CLI; update the CLI and run the command again (update_cli)';

describe('thaddeus hub login', () => {
  test('prints the code and URL, polls every interval, and writes hub.json', async () => {
    const home = await newHome('login');
    const did = loadIdentity(home).did;
    const hub = await FakeHub.open();

    const result = await cli(home, hub, ['login', HUB]);

    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const text = result.out.join('\n');
    expect(text).toContain(
      `Open ${HUB}/link?code=${hub.userCode} and enter ${hub.userCode}`
    );
    expect(text).toContain(did);
    // One pending answer, then approval: two waits of `interval` seconds.
    expect(result.sleeps).toEqual([2000, 2000]);
    expect(hub.polls).toBe(2);
    expect(hub.machines).toEqual([hostname()]);
    expect(result.out.at(-1)).toBe(`linked ${did} to ${EMAIL} on ${HUB}`);
    // The hub named its service DID, so status and rollback work without a
    // migrate from this machine first.
    expect(JSON.parse(readFileSync(hubFile(home), 'utf8'))).toEqual({
      url: HUB,
      email: EMAIL,
      did,
      service: hub.authority.did,
    });
    expect(statSync(hubFile(home)).mode & 0o777).toBe(0o600);
  });

  test('refuses a hub URL that is not https unless it is local', async () => {
    const home = await newHome('insecure');
    const hub = await FakeHub.open();

    const result = await cli(home, hub, ['login', 'http://hub.example.com']);

    expect(result.code).toBe(2);
    expect(result.err).toEqual([
      'refusing http://hub.example.com: a hub URL must use https, except on localhost or 127.0.0.1',
    ]);
    expect(hub.requests).toBe(0);
    expect(existsSync(hubFile(home))).toBe(false);
  });

  test('stops when the code expires', async () => {
    const home = await newHome('expired');
    const hub = await FakeHub.open();
    hub.pendingPolls = Number.POSITIVE_INFINITY;
    hub.expiresIn = 6;

    const result = await cli(home, hub, ['login', HUB]);

    expect(result.code).toBe(1);
    expect(result.err).toEqual([
      'the code expired; run thaddeus hub login again',
    ]);
    expect(result.sleeps).toEqual([2000, 2000, 2000]);
    expect(existsSync(hubFile(home))).toBe(false);
  });

  test('needs an identity first', async () => {
    const home = mkdtempSync(join(tmp, 'no-identity-'));
    const hub = await FakeHub.open();

    const result = await cli(home, hub, ['login', HUB]);

    expect(result.code).toBe(1);
    expect([...result.out, ...result.err].join('\n')).toContain(
      'thaddeus identity init'
    );
    expect(hub.requests).toBe(0);
  });
});

describe('thaddeus hub migrate', () => {
  test('without a login, migrate, status and rollback stop', async () => {
    const home = await newHome('anonymous');
    const hub = await FakeHub.open();

    for (const argv of [
      ['migrate', KEYLESS, 'me/big', '--to', 'acme/web'],
      ['status', 'acme/web'],
      ['rollback', 'acme/web', '--yes'],
    ]) {
      const result = await cli(home, hub, argv);
      expect(result.code).toBe(1);
      expect(result.err).toEqual([NOT_LOGGED_IN]);
    }
    expect(hub.requests).toBe(0);
  });

  test('hub migrate runs every step and prints progress for each', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    // A page of missing files smaller than the 150 to send, so the upload
    // step asks again until nothing is missing.
    hub.missingLimit = 100;

    const result = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/big',
      '--to',
      'acme/web',
    ]);

    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    // A patches slice ends on its pair count, bytes and diff work, never
    // on the clock, so 150 small pairs are one slice on any machine.
    expect(result.out).toEqual([
      `reading me/big from ${KEYLESS}`,
      'opened the migration into acme/web',
      'sent evidence part 1 of 1',
      'checked the evidence of 150 files',
      'uploaded 100 of 150 files',
      'uploaded 150 of 150 files',
      'built 150 of 150 patches',
      'verified 150 of 150 files',
      'migrated 150 files, cut over at version 2',
    ]);
    expect([...new Set(hub.steps)]).toEqual([
      'open',
      'evidence',
      'finish',
      'missing',
      'upload',
      'patches',
      'verify',
      'cutover',
    ]);
    // Two pages of missing files, then an empty one.
    expect(hub.steps.filter((s) => s === 'missing')).toHaveLength(3);
    expect(hub.steps.filter((s) => s === 'upload')).toHaveLength(2);
    expect(hub.uploaded).toBe(150);
    const head = await hub.authority.head(hub.tenantOf('acme'), 'web', 'main');
    expect(head?.version).toBe(2);
    expect((await hub.status('acme', 'web'))?.state).toBe('cutover');
    expect(hub.prepared).toEqual([
      {
        org: 'acme',
        repo: 'web',
        source: { server: KEYLESS, repo: 'me/big' },
      },
    ]);
    // The hub holds the newest content of a changed and an added file.
    expect(await hub.read(owner, 'acme', 'web', file(3))).toBe(
      'export const v3 = 2;\n'
    );
    expect(await hub.read(owner, 'acme', 'web', file(130))).toBe(
      'export const v130 = 1;\n'
    );
    expect(JSON.parse(readFileSync(hubFile(ownerHome), 'utf8')).service).toBe(
      hub.authority.did
    );
  });

  test('a rerun after the hub dies uploads only the files it lacks', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.missingLimit = 100;
    hub.dieAt = { step: 'upload', after: 1 };
    const argv = ['migrate', KEYLESS, 'me/big', '--to', 'acme/web'];

    const first = await cli(ownerHome, hub, argv);

    expect(first.code).toBe(1);
    expect(hub.uploaded).toBe(100);
    expect(uploads(first.out)).toEqual(['uploaded 100 of 150 files']);
    expect(first.err).toEqual([
      'error: the hub went away',
      'Run the same command again to pick up where it stopped.',
    ]);
    expect((await hub.status('acme', 'web'))?.state).toBe('importing');

    const consent = (await hub.status('acme', 'web'))?.consent;
    const signed = issuedAt(hub, consent);
    await hub.restart();
    hub.dieAt = undefined;
    hub.uploaded = 0;
    const before = hub.steps.length;
    const second = await cli(ownerHome, hub, argv);

    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    // The same consent, so the hub has every evidence record already.
    expect(second.out).toContain(
      `continuing under the consent signed at ${signed}`
    );
    expect(hub.steps.slice(before)).not.toContain('evidence');
    expect((await hub.status('acme', 'web'))?.consent).toBe(consent);
    expect(hub.uploaded).toBe(50);
    expect(second.out).toContain(
      'resuming: 100 of 150 files are already on the hub'
    );
    expect(uploads(second.out)).toEqual(['uploaded 50 of 50 files']);
    expect(second.out.at(-1)).toBe('migrated 150 files, cut over at version 2');
    expect((await hub.status('acme', 'web'))?.state).toBe('cutover');
  });

  test('evidence parts hold at most 4,000 records, and one oversized record alone', () => {
    const small = (i: number): EvidenceRecord => ({
      kind: 'cap',
      key: `cap-${String(i).padStart(5, '0')}`,
      record: { n: i },
    });
    const records = Array.from({ length: 9_001 }, (_, i) => small(i));
    expect(evidenceParts(records).map((p) => p.length)).toEqual([
      EVIDENCE_PART_RECORDS,
      EVIDENCE_PART_RECORDS,
      1_001,
    ]);
    const big: EvidenceRecord = {
      kind: 'object',
      key: 'big',
      record: { id: 'big', ciphertext: new Uint8Array(9 * 1024 * 1024) },
    };
    const mixed = [...records.slice(0, 10), big, ...records.slice(10, 20)];
    expect(evidenceParts(mixed).map((p) => p.length)).toEqual([10, 1, 10]);
  });

  test('a migration with more than 4,000 evidence records sends parts of at most 4,000', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);

    const result = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/wide',
      '--to',
      'acme/wide',
    ]);

    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(hub.evidenceRecords.length).toBeGreaterThan(1);
    expect(Math.max(...hub.evidenceRecords)).toBeLessThanOrEqual(
      EVIDENCE_PART_RECORDS
    );
    expect(result.out.at(-1)).toBe(
      'migrated 1400 files, cut over at version 1'
    );
  }, 60_000);

  test('a run stopped between evidence parts sends only the records the hub lacks', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.dieAt = { step: 'evidence', after: 1 };
    const argv = ['migrate', KEYLESS, 'me/heavy', '--to', 'acme/heavy'];

    const first = await cli(ownerHome, hub, argv);

    expect(first.code).toBe(1);
    expect(first.out).toContain('sent evidence part 1 of 2');
    expect(hub.evidenceRecords).toHaveLength(1);
    const [sent = 0] = hub.evidenceRecords;
    const consent = (await hub.status('acme', 'heavy'))?.consent;

    hub.dieAt = undefined;
    const second = await cli(ownerHome, hub, argv);

    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(hub.evidenceRecords).toHaveLength(2);
    const [, rest = 0] = hub.evidenceRecords;
    expect(second.out).toContain(
      `the hub already has ${sent} of ${sent + rest} evidence records`
    );
    expect(second.out).toContain('sent evidence part 1 of 1');
    expect((await hub.status('acme', 'heavy'))?.consent).toBe(consent);
    expect(second.out.at(-1)).toBe('migrated 3 files, cut over at version 3');
  });

  test('a run stopped after the evidence sends none of it again', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.dieAt = { step: 'finish', after: 0 };
    const argv = ['migrate', KEYLESS, 'me/big', '--to', 'acme/web'];

    expect((await cli(ownerHome, hub, argv)).code).toBe(1);
    const [records = 0] = hub.evidenceRecords;

    hub.dieAt = undefined;
    const second = await cli(ownerHome, hub, argv);

    expect(second.code).toBe(0);
    expect(hub.evidenceRecords).toEqual([records]);
    expect(second.out).toContain(
      `the hub already has ${records} of ${records} evidence records`
    );
    expect(second.out.at(-1)).toBe('migrated 150 files, cut over at version 2');
  });

  test('a run stopped between patch slices builds only the rest', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.patchLimit = 50;
    hub.dieAt = { step: 'patches', after: 1 };
    const argv = ['migrate', KEYLESS, 'me/big', '--to', 'acme/web'];

    const first = await cli(ownerHome, hub, argv);

    expect(first.code).toBe(1);
    expect(patches(first.out)).toEqual(['built 50 of 150 patches']);

    hub.dieAt = undefined;
    const before = hub.steps.length;
    const second = await cli(ownerHome, hub, argv);

    expect(second.code).toBe(0);
    // Under a new consent this would start again at 50.
    expect(patches(second.out)).toEqual([
      'built 100 of 150 patches',
      'built 150 of 150 patches',
    ]);
    expect(hub.steps.slice(before)).not.toContain('evidence');
    expect(hub.steps.slice(before)).not.toContain('upload');
    expect(second.out.at(-1)).toBe('migrated 150 files, cut over at version 2');
  });

  test('a run stopped between verify slices checks only the rest', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.verifyLimit = 50;
    hub.dieAt = { step: 'verify', after: 1 };
    const argv = ['migrate', KEYLESS, 'me/big', '--to', 'acme/web'];

    const first = await cli(ownerHome, hub, argv);

    expect(first.code).toBe(1);
    expect(verified(first.out)).toEqual(['verified 50 of 150 files']);

    hub.dieAt = undefined;
    const second = await cli(ownerHome, hub, argv);

    expect(second.code).toBe(0);
    // The patches are all built, so one call says so.
    expect(patches(second.out)).toEqual(['built 150 of 150 patches']);
    expect(verified(second.out)).toEqual([
      'verified 100 of 150 files',
      'verified 150 of 150 files',
    ]);
    expect(second.out.at(-1)).toBe('migrated 150 files, cut over at version 2');
  });

  test('a saved consent whose source moved since is replaced', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    await source(owner, 'me/moving', [{ 'a.txt': 'one\n' }]);
    hub.dieAt = { step: 'finish', after: 0 };
    const argv = ['migrate', KEYLESS, 'me/moving', '--to', 'acme/moving'];

    expect((await cli(ownerHome, hub, argv)).code).toBe(1);
    const saved = savedConsent(hub, 'acme', 'moving');
    expect(saved).not.toBeNull();
    expect((await hub.status('acme', 'moving'))?.consent).toBe(saved?.id);

    await source(owner, 'me/moving', [{ 'a.txt': 'two\n' }], false);
    hub.dieAt = undefined;
    const second = await cli(ownerHome, hub, argv);

    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out.join('\n')).not.toContain('continuing under');
    const state = await hub.status('acme', 'moving');
    expect(state?.state).toBe('cutover');
    expect(state?.consent).not.toBe(saved?.id);
    expect(second.out.at(-1)).toBe('migrated 2 files, cut over at version 2');
    // Done, so nothing is kept for a rerun.
    expect(savedConsent(hub, 'acme', 'moving')).toBeNull();
  });

  test('a saved consent with less than an hour left is replaced', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.dieAt = { step: 'finish', after: 0 };
    const argv = ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'];
    expect((await cli(ownerHome, hub, argv)).code).toBe(1);
    // The same consent, signed 23.5 hours ago for 24 hours.
    const path = consentPath(ownerHome, HUB, hub.tenantOf('acme'), 'small');
    const file = JSON.parse(readFileSync(path, 'utf8')) as { token: string };
    const old = decodeConsent(file.token);
    const HOUR = 60 * 60 * 1000;
    const token = signConsent(owner, {
      service: old.service,
      tenant: old.tenant,
      repo: old.repo,
      source: { server: old.source.server, repo: old.source.repo },
      views: old.views,
      now: Date.now() - 23.5 * HOUR,
      lifetimeMs: 24 * HOUR,
    });
    writeFileSync(path, JSON.stringify({ ...file, token }));
    const replaced = decodeConsent(token).id;

    hub.dieAt = undefined;
    const second = await cli(ownerHome, hub, argv);

    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out.join('\n')).not.toContain('continuing under');
    expect((await hub.status('acme', 'small'))?.consent).not.toBe(replaced);
    expect(second.out.at(-1)).toBe('migrated 1 files, cut over at version 1');
  });

  test('the saved consent is kept only while a migration is unfinished', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.dieAt = { step: 'verify', after: 0 };
    const argv = ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'];

    expect((await cli(ownerHome, hub, argv)).code).toBe(1);
    const path = consentPath(ownerHome, HUB, hub.tenantOf('acme'), 'small');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
    expect(savedConsent(hub, 'acme', 'small')?.id).toBe(
      (await hub.status('acme', 'small'))?.consent
    );

    // A rollback withdraws the migration, so its consent goes too.
    expect(
      (await cli(ownerHome, hub, ['rollback', 'acme/small', '--yes'])).code
    ).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  test.each(['open', 'evidence', 'finish', 'patches', 'verify', 'cutover'])(
    'a run stopped in %s finishes on the next run',
    async (step) => {
      const hub = await FakeHub.open();
      await login(ownerHome, hub);
      hub.dieAt = { step, after: 0 };
      const argv = ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'];

      const first = await cli(ownerHome, hub, argv);

      expect(first.code).toBe(1);
      expect(first.err[0]).toBe('error: the hub went away');
      await hub.restart();
      hub.dieAt = undefined;
      const second = await cli(ownerHome, hub, argv);

      expect(second.err).toEqual([]);
      expect(second.code).toBe(0);
      // Once the hub opened the migration, the rerun goes on under the same
      // consent, whether the hub was receiving, importing or verified.
      expect(
        second.out.some((l) => l.startsWith('continuing under the consent'))
      ).toBe(step !== 'open');
      expect(second.out.at(-1)).toBe('migrated 1 files, cut over at version 1');
      expect((await hub.status('acme', 'small'))?.state).toBe('cutover');
    }
  );

  test('a rerun after a cutover whose answer was lost reports the migration done', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.loseAnswerTo = 'cutover';
    const argv = ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'];

    const first = await cli(ownerHome, hub, argv);

    expect(first.code).toBe(1);
    expect(first.err[0]).toBe('error: the hub went away');
    const state = await hub.status('acme', 'small');
    expect(state?.state).toBe('cutover');
    expect(savedConsent(hub, 'acme', 'small')?.id).toBe(state?.consent);

    hub.loseAnswerTo = undefined;
    const steps = hub.steps.length;
    const prepared = hub.prepared.length;
    const second = await cli(ownerHome, hub, argv);

    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out).toEqual([
      `acme/small was already cut over at ${new Date(state?.at ?? 0).toISOString()}, under the consent this machine signed for it`,
    ]);
    // It asked where the migration stands and nothing else: no prepare, no
    // new consent, no step that would refuse a repository already in.
    expect(hub.steps.slice(steps)).toEqual(['status']);
    expect(hub.prepared).toHaveLength(prepared);
    expect(savedConsent(hub, 'acme', 'small')).toBeNull();
    expect((await hub.status('acme', 'small'))?.consent).toBe(state?.consent);
  });

  test('a read the keyless server closes before answering is sent again', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);

    // `thaddeus serve` closes a request after 10 s without traffic, and its
    // first request loads the whole repository, so the first answers of a
    // large source can be lost while the server goes on loading.
    const result = await cli(
      ownerHome,
      hub,
      ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'],
      { closed: 2 }
    );

    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(
      result.out.filter((l) => l.startsWith('the keyless server closed'))
    ).toEqual([
      'the keyless server closed a read before answering; sending it again (attempt 2 of 30)',
      'the keyless server closed a read before answering; sending it again (attempt 3 of 30)',
    ]);
    expect(result.sleeps).toEqual([1000, 1000]);
    expect(result.out.at(-1)).toBe('migrated 1 files, cut over at version 1');
  });

  test('a read the keyless server keeps closing stops after 30 attempts', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);

    const result = await cli(
      ownerHome,
      hub,
      ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'],
      { closed: 100 }
    );

    expect(result.code).toBe(1);
    expect(result.err).toEqual([
      'error: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
    ]);
    expect(result.sleeps).toHaveLength(29);
    // Nothing reached the hub before the source was read.
    expect(hub.prepared).toEqual([]);
  });

  test('cutover reads only the view heads of the source, not the repository again', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    trace.length = 0;

    const result = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/big',
      '--to',
      'acme/web',
    ]);

    expect(result.code).toBe(0);
    const verify = trace.findLastIndex((t) => t.endsWith('/migrate/verify'));
    const cutover = trace.findIndex((t) => t.endsWith('/migrate/cutover'));
    expect(verify).toBeGreaterThan(0);
    expect(trace.slice(verify + 1, cutover)).toEqual([
      'keyless.test GET /repos/me%2Fbig/views',
    ]);
    // Reading the source at the start pulled every page of main.
    expect(
      trace.slice(0, verify).filter((t) => t.includes('/pull')).length
    ).toBeGreaterThan(1);
  });

  test('a refusal whose error is not a string still prints a code and message', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);

    // What the hub's dev proxy answers when the worker is down.
    hub.answerWith = {
      status: 502,
      body: JSON.stringify({
        error: {
          _tag: 'ProxyError',
          message: 'Failed to reach the worker',
          status: 502,
        },
      }),
    };
    const proxy = await cli(ownerHome, hub, ['status', 'acme/web']);
    expect(proxy.code).toBe(1);
    expect(proxy.err).toEqual([
      'refused: Failed to reach the worker (ProxyError)',
    ]);

    hub.answerWith = { status: 502, body: 'Bad Gateway' };
    const text = await cli(ownerHome, hub, ['status', 'acme/web']);
    expect(text.err).toEqual(['refused: Bad Gateway (refused)']);

    hub.answerWith = { status: 503, body: JSON.stringify({ error: 42 }) };
    const odd = await cli(ownerHome, hub, ['status', 'acme/web']);
    expect(odd.err).toEqual(['refused: {"error":42} (refused)']);
  });

  test('a refusal from the hub prints its message and code', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    // A second hub that never linked this key, behind the same URL.
    const stranger = await FakeHub.open();

    const result = await cli(ownerHome, stranger, [
      'migrate',
      KEYLESS,
      'me/small',
      '--to',
      'acme/small',
    ]);

    expect(result.code).toBe(1);
    expect(result.err).toEqual([
      'refused: this key is not linked to a user (not_linked)',
    ]);
  });
});

describe('thaddeus hub status and rollback', () => {
  test('rollback asks first unless --yes is passed', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const migrated = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/small',
      '--to',
      'acme/small',
    ]);
    expect(migrated.code).toBe(0);
    expect(migrated.out.at(-1)).toBe('migrated 1 files, cut over at version 1');

    const before = await cli(ownerHome, hub, ['status', 'acme/small']);
    expect(before.code).toBe(0);
    expect(before.out.join('\n')).toMatch(
      /^acme\/small: cut over at \d{4}-\d\d-\d\dT/
    );

    const declined = await cli(ownerHome, hub, ['rollback', 'acme/small'], {
      stdin: 'n\n',
    });
    expect(declined.code).toBe(1);
    expect(declined.stdinReads).toBe(1);
    expect(declined.out.join('\n')).toContain('acme/small');
    expect(declined.err).toEqual(['rollback cancelled']);
    expect((await hub.status('acme', 'small'))?.state).toBe('cutover');

    const confirmed = await cli(ownerHome, hub, [
      'rollback',
      'acme/small',
      '--yes',
    ]);
    expect(confirmed.err).toEqual([]);
    expect(confirmed.code).toBe(0);
    expect(confirmed.stdinReads).toBe(0);
    expect(confirmed.out.join('\n')).toContain('withdrew acme/small');
    expect(confirmed.out.join('\n')).toContain('only copy');
    expect((await hub.status('acme', 'small'))?.state).toBe('rolled_back');

    const after = await cli(ownerHome, hub, ['status', 'acme/small']);
    expect(after.out.join('\n')).toMatch(/^acme\/small: rolled back at /);
  });

  test('a rollback that cannot remove its saved consent still reports success', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.dieAt = { step: 'verify', after: 0 };
    const argv = ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'];
    expect((await cli(ownerHome, hub, argv)).code).toBe(1);
    hub.dieAt = undefined;
    const path = consentPath(ownerHome, HUB, hub.tenantOf('acme'), 'small');
    expect(existsSync(path)).toBe(true);

    // The directory stays readable but no longer takes changes.
    const dir = join(path, '..');
    chmodSync(dir, 0o500);
    let result: Awaited<ReturnType<typeof cli>>;
    try {
      result = await cli(ownerHome, hub, ['rollback', 'acme/small', '--yes']);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(result.code).toBe(0);
    expect(result.out.join('\n')).toContain('withdrew acme/small');
    expect(result.err).toHaveLength(1);
    expect(result.err[0]).toStartWith(
      `warning: could not remove the saved consent ${path}: `
    );
    expect((await hub.status('acme', 'small'))?.state).toBe('rolled_back');
    rmSync(path, { force: true });
  });

  test('rollback takes a typed line when the binary can ask one', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const migrated = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/small',
      '--to',
      'acme/small',
    ]);
    expect(migrated.code).toBe(0);

    const result = await cli(ownerHome, hub, ['rollback', 'acme/small'], {
      ask: 'yes',
    });

    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(0);
    expect(result.asked).toHaveLength(1);
    expect(result.asked[0]).toContain('Withdraw acme/small');
    expect((await hub.status('acme', 'small'))?.state).toBe('rolled_back');
  });

  test('status says when a repository has no migration', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const migrated = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/small',
      '--to',
      'acme/small',
    ]);
    expect(migrated.code).toBe(0);
    // A repository the key may read, with nothing moved into it.
    await hub.grant('acme', 'other', owner.did);

    const result = await cli(ownerHome, hub, ['status', 'acme/other']);

    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(['acme/other: no migration']);
  });

  test('after logging out and in again, rollback still works', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const migrated = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/small',
      '--to',
      'acme/small',
    ]);
    expect(migrated.code).toBe(0);
    expect((await cli(ownerHome, hub, ['logout'])).code).toBe(0);
    await login(ownerHome, hub);

    // The service DID comes with the link, not only from a migrate.
    const result = await cli(ownerHome, hub, [
      'rollback',
      'acme/small',
      '--yes',
    ]);

    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect((await hub.status('acme', 'small'))?.state).toBe('rolled_back');
  });
});

describe("an organization's tenant ID", () => {
  test('migrate, status and rollback resolve the handle first and sign the tenant ID', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const tenant = hub.tenantOf('acme');
    expect(tenant).not.toBe('acme');

    for (const argv of [
      ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'],
      ['status', 'acme/small'],
      ['rollback', 'acme/small', '--yes'],
    ]) {
      const from = hub.paths.length;
      const result = await cli(ownerHome, hub, argv);
      expect(result.err).toEqual([]);
      expect(result.code).toBe(0);
      const paths = trustedPaths(hub, from);
      expect(paths[0]).toBe('/api/trusted/acme/resolve');
      expect(paths.length).toBeGreaterThan(1);
      for (const path of paths) expect(path).toStartWith('/api/trusted/acme/');
    }

    // The prepare body, the issue requests, the consent and every step name
    // the tenant resolve answered, never the handle.
    expect(hub.named.map((n) => n.where)).toEqual(
      expect.arrayContaining([
        'prepare',
        'issue',
        'consent',
        'open',
        'evidence',
        'finish',
        'missing',
        'upload',
        'patches',
        'verify',
        'cutover',
        'status',
        'rollback',
      ])
    );
    expect(new Set(hub.named.map((n) => n.tenant))).toEqual(new Set([tenant]));
  });

  test('a handle that moved prints the new one, and every request uses it', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const tenant = hub.tenantOf('acme');
    hub.rename('acme', 'acme-two');

    const migrated = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/small',
      '--to',
      'acme/small',
    ]);
    expect(migrated.err).toEqual([]);
    expect(migrated.code).toBe(0);
    expect(migrated.out[0]).toBe('acme is now acme-two');
    expect(migrated.out.at(-1)).toBe('migrated 1 files, cut over at version 1');
    expect(hub.prepared.map((p) => p.org)).toEqual(['acme-two']);

    const from = hub.paths.length;
    const status = await cli(ownerHome, hub, ['status', 'acme/small']);
    expect(status.err).toEqual([]);
    expect(status.code).toBe(0);
    expect(status.out).toHaveLength(2);
    expect(status.out[0]).toBe('acme is now acme-two');
    expect(status.out[1]).toMatch(/^acme-two\/small: cut over at /);
    const paths = trustedPaths(hub, from);
    expect(paths[0]).toBe('/api/trusted/acme/resolve');
    expect(paths.length).toBeGreaterThan(1);
    for (const path of paths.slice(1)) {
      expect(path).toStartWith('/api/trusted/acme-two/');
    }

    const rolledBack = await cli(ownerHome, hub, ['rollback', 'acme/small'], {
      ask: 'y',
    });
    expect(rolledBack.err).toEqual([]);
    expect(rolledBack.code).toBe(0);
    expect(rolledBack.out[0]).toBe('acme is now acme-two');
    expect(rolledBack.asked[0]).toContain('Withdraw acme-two/small');
    expect(rolledBack.out.at(-1)).toContain('withdrew acme-two/small');
    expect((await hub.status('acme-two', 'small'))?.state).toBe('rolled_back');
    expect(new Set(hub.named.map((n) => n.tenant))).toEqual(new Set([tenant]));
  });

  test('a migration stopped before a handle change goes on under its saved consent after it', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.dieAt = { step: 'verify', after: 0 };
    const argv = ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'];

    expect((await cli(ownerHome, hub, argv)).code).toBe(1);
    const consent = (await hub.status('acme', 'small'))?.consent;
    const saved = savedConsent(hub, 'acme', 'small');
    expect(saved?.id).toBe(consent);

    hub.rename('acme', 'acme-two');
    hub.dieAt = undefined;
    const before = hub.steps.length;
    const second = await cli(ownerHome, hub, argv);

    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out[0]).toBe('acme is now acme-two');
    // The consent is filed under the tenant ID, which the rename kept.
    expect(second.out).toContain(
      `continuing under the consent signed at ${new Date(saved?.issuedAt ?? 0).toISOString()}`
    );
    expect(hub.steps.slice(before)).not.toContain('evidence');
    expect((await hub.status('acme-two', 'small'))?.consent).toBe(consent);
    expect(second.out.at(-1)).toBe('migrated 1 files, cut over at version 1');
    expect(savedConsent(hub, 'acme-two', 'small')).toBeNull();
  });

  test('a hub that needs a newer CLI says so', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.updateCli = true;

    for (const argv of [
      ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'],
      ['status', 'acme/small'],
    ]) {
      const result = await cli(ownerHome, hub, argv);
      expect(result.code).toBe(1);
      expect(result.err).toEqual([UPDATE_CLI]);
    }
  });
});

describe('thaddeus hub logout', () => {
  test('deletes hub.json and leaves identity.json untouched', async () => {
    const home = await newHome('logout');
    const hub = await FakeHub.open();
    await login(home, hub);
    const identityBefore = readFileSync(identityPath(home), 'utf8');

    const result = await cli(home, hub, ['logout']);

    expect(result.code).toBe(0);
    expect(existsSync(hubFile(home))).toBe(false);
    expect(readFileSync(identityPath(home), 'utf8')).toBe(identityBefore);
    expect(result.out.join('\n')).toContain(HUB);

    const again = await cli(home, hub, ['logout']);
    expect(again.code).toBe(0);
    expect(again.out.join('\n')).toContain('not logged in');
  });
});
