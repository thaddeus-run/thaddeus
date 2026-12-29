import { decodeCredential } from '@thaddeus.run/authority';
import { Client } from '@thaddeus.run/client';
import { type Identity, ready } from '@thaddeus.run/identity';
import { credentialKey, readCredential } from '@thaddeus.run/mcp';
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

await ready();

const KEYLESS = 'http://keyless.test';
const HUB = 'http://localhost:4455';
const NOT_LOGGED_IN = 'not logged in to a hub, run thaddeus hub login';
const UPDATE_CLI =
  'refused: this organization needs a newer thaddeus CLI; update the CLI and run the command again (update_cli)';
const encoder = new TextEncoder();

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-hub-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const keyless = createServer({ backend: new MemoryBackend() });
const keylessFetch = keyless.fetch.bind(keyless);
const trace: string[] = [];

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
            new Error('The socket connection was closed unexpectedly.'),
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

async function cli(
  home: string,
  hub: FakeHub,
  argv: string[],
  options: { stdin?: string; ask?: string; closed?: number } = {}
) {
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const asked: string[] = [];
  let stdinReads = 0;
  const env: CliEnv = {
    cwd: home,
    home,
    fetchImpl: route(hub, options.closed),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    stdin: () => {
      stdinReads += 1;
      return Promise.resolve(options.stdin ?? '');
    },
    ...(options.ask === undefined
      ? {}
      : {
          ask: (question: string) => {
            asked.push(question);
            return Promise.resolve(options.ask!);
          },
        }),
  };
  const code = await run(['hub', ...argv], env);
  return { code, out, err, sleeps, stdinReads, asked };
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

let ownerHome: string;
let owner: Identity;

beforeAll(async () => {
  ownerHome = await newHome('owner');
  owner = loadIdentity(ownerHome);
  const first: Record<string, string> = {};
  for (let i = 0; i < 8; i += 1)
    first[`src/f${i}.ts`] = `export const v = 1;\n`;
  const second: Record<string, string> = {
    'src/f0.ts': 'export const v = 2;\n',
    'src/f8.ts': 'export const v = 1;\n',
    'src/f9.ts': 'export const v = 1;\n',
  };
  await source(owner, 'me/big', [first, second]);
  await source(owner, 'me/small', [{ 'readme.md': '# small\n' }]);
});

async function login(home: string, hub: FakeHub): Promise<void> {
  const res = await cli(home, hub, ['login', HUB]);
  expect(res.err).toEqual([]);
  expect(res.code).toBe(0);
}

function savedConsent(hub: FakeHub, org: string, repo: string) {
  const path = consentPath(ownerHome, HUB, hub.tenantOf(org), repo);
  if (!existsSync(path)) return null;
  return decodeConsent(
    (JSON.parse(readFileSync(path, 'utf8')) as { token: string }).token
  );
}

describe('thaddeus hub login and logout', () => {
  test('device-code login polls, writes 0600 hub.json, and logout preserves identity.json', async () => {
    const home = await newHome('login');
    const did = loadIdentity(home).did;
    const identityBefore = readFileSync(identityPath(home), 'utf8');
    const hub = await FakeHub.open();

    const res = await cli(home, hub, ['login', HUB]);
    expect(res.code).toBe(0);
    expect(res.out.join('\n')).toContain(
      `Open ${HUB}/link?code=${hub.userCode} and enter ${hub.userCode}`
    );
    expect(res.sleeps).toEqual([2000, 2000]);
    expect(hub.machines).toEqual([hostname()]);
    expect(JSON.parse(readFileSync(hubFile(home), 'utf8'))).toEqual({
      url: HUB,
      email: EMAIL,
      did,
      service: hub.authority.did,
    });
    expect(statSync(hubFile(home)).mode & 0o777).toBe(0o600);

    const out = await cli(home, hub, ['logout']);
    expect(out.code).toBe(0);
    expect(existsSync(hubFile(home))).toBe(false);
    expect(readFileSync(identityPath(home), 'utf8')).toBe(identityBefore);
    expect((await cli(home, hub, ['logout'])).out.join('\n')).toContain(
      'not logged in'
    );
  });

  test('login refuses non-https remote URLs, missing identity, expired codes, and unauthenticated commands', async () => {
    const hub = await FakeHub.open();
    const noId = mkdtempSync(join(tmp, 'no-id-'));
    const needId = await cli(noId, hub, ['login', HUB]);
    expect(needId.code).toBe(1);
    expect([...needId.out, ...needId.err].join('\n')).toContain(
      'identity init'
    );

    const home = await newHome('refuse');
    const insecure = await cli(home, hub, ['login', 'http://hub.example.com']);
    expect(insecure.code).toBe(2);
    expect(insecure.err[0]).toContain('must use https');

    for (const argv of [
      ['migrate', KEYLESS, 'me/small', '--to', 'acme/web'],
      ['status', 'acme/web'],
      ['rollback', 'acme/web', '--yes'],
    ]) {
      const anon = await cli(home, hub, argv);
      expect(anon.code).toBe(1);
      expect(anon.err).toEqual([NOT_LOGGED_IN]);
    }
    expect(hub.requests).toBe(0);

    hub.pendingPolls = Number.POSITIVE_INFINITY;
    hub.expiresIn = 6;
    const expired = await cli(home, hub, ['login', HUB]);
    expect(expired.code).toBe(1);
    expect(expired.err[0]).toContain('expired');
    expect(existsSync(hubFile(home))).toBe(false);
  });
});

describe('thaddeus hub migrate', () => {
  test('migrates multi-page files, cuts over reading only /views, and splits evidence parts', async () => {
    const small = (i: number): EvidenceRecord => ({
      kind: 'cap',
      key: `cap-${i}`,
      record: { n: i },
    });
    const records = Array.from({ length: 4_001 }, (_, i) => small(i));
    expect(evidenceParts(records).map((p) => p.length)).toEqual([
      EVIDENCE_PART_RECORDS,
      1,
    ]);
    const big: EvidenceRecord = {
      kind: 'object',
      key: 'big',
      record: { id: 'big', ciphertext: new Uint8Array(9 * 1024 * 1024) },
    };
    expect(
      evidenceParts([small(0), big, small(1)]).map((p) => p.length)
    ).toEqual([1, 1, 1]);

    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.missingLimit = 6;
    trace.length = 0;

    const res = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/big',
      '--to',
      'acme/web',
    ]);
    expect(res.err).toEqual([]);
    expect(res.code).toBe(0);
    expect(res.out.at(-1)).toBe('migrated 11 files, cut over at version 2');
    expect(hub.steps.filter((s) => s === 'upload')).toHaveLength(2);
    expect(hub.uploaded).toBe(11);
    expect(await hub.read(owner, 'acme', 'web', 'src/f0.ts')).toBe(
      'export const v = 2;\n'
    );
    expect(await hub.read(owner, 'acme', 'web', 'src/f9.ts')).toBe(
      'export const v = 1;\n'
    );
    const verifyIdx = trace.findLastIndex((t) => t.endsWith('/migrate/verify'));
    const cutoverIdx = trace.findIndex((t) => t.endsWith('/migrate/cutover'));
    expect(trace.slice(verifyIdx + 1, cutoverIdx)).toEqual([
      'keyless.test GET /repos/me%2Fbig/views',
    ]);
  });

  test('resumes across hub death and restart under saved 0600 consent and handles lost cutover reply', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    hub.missingLimit = 6;
    hub.patchLimit = 5;
    hub.verifyLimit = 5;
    hub.dieAt = { step: 'upload', after: 1 };
    const argv = ['migrate', KEYLESS, 'me/big', '--to', 'acme/web'];

    const first = await cli(ownerHome, hub, argv);
    expect(first.code).toBe(1);
    expect(hub.uploaded).toBe(6);
    const path = consentPath(ownerHome, HUB, hub.tenantOf('acme'), 'web');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const consent = (await hub.status('acme', 'web'))?.consent;

    await hub.restart();
    hub.dieAt = { step: 'verify', after: 1 };
    hub.uploaded = 0;
    const before = hub.steps.length;
    const second = await cli(ownerHome, hub, argv);
    expect(second.code).toBe(1);
    expect(hub.steps.slice(before)).not.toContain('evidence');
    expect(hub.uploaded).toBe(5);
    expect((await hub.status('acme', 'web'))?.consent).toBe(consent);

    hub.dieAt = undefined;
    hub.loseAnswerTo = 'cutover';
    expect((await cli(ownerHome, hub, argv)).code).toBe(1);
    expect((await hub.status('acme', 'web'))?.state).toBe('cutover');

    hub.loseAnswerTo = undefined;
    const stepCount = hub.steps.length;
    const done = await cli(ownerHome, hub, argv);
    expect(done.code).toBe(0);
    expect(done.out[0]).toContain('was already cut over');
    expect(hub.steps.slice(stepCount)).toEqual(['status']);
    expect(savedConsent(hub, 'acme', 'web')).toBeNull();
  });

  test('replaces saved consent when source moved or less than an hour remains', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    await source(owner, 'me/moving', [{ 'a.txt': 'one\n' }]);
    hub.dieAt = { step: 'finish', after: 0 };
    const moveArgv = ['migrate', KEYLESS, 'me/moving', '--to', 'acme/moving'];
    expect((await cli(ownerHome, hub, moveArgv)).code).toBe(1);
    const oldId = savedConsent(hub, 'acme', 'moving')?.id;

    await source(owner, 'me/moving', [{ 'a.txt': 'two\n' }], false);
    hub.dieAt = undefined;
    const moved = await cli(ownerHome, hub, moveArgv);
    expect(moved.code).toBe(0);
    expect((await hub.status('acme', 'moving'))?.consent).not.toBe(oldId);

    hub.dieAt = { step: 'finish', after: 0 };
    const smallArgv = ['migrate', KEYLESS, 'me/small', '--to', 'acme/exp'];
    expect((await cli(ownerHome, hub, smallArgv)).code).toBe(1);
    const path = consentPath(ownerHome, HUB, hub.tenantOf('acme'), 'exp');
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
    hub.dieAt = undefined;
    const renewed = await cli(ownerHome, hub, smallArgv);
    expect(renewed.code).toBe(0);
    expect((await hub.status('acme', 'exp'))?.consent).not.toBe(
      decodeConsent(token).id
    );
  });

  test('retries closed keyless reads and stops after 30 attempts', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const ok = await cli(
      ownerHome,
      hub,
      ['migrate', KEYLESS, 'me/small', '--to', 'acme/retry'],
      { closed: 2 }
    );
    expect(ok.code).toBe(0);
    expect(ok.sleeps).toEqual([1000, 1000]);

    const fail = await cli(
      ownerHome,
      hub,
      ['migrate', KEYLESS, 'me/small', '--to', 'acme/retry-fail'],
      { closed: 100 }
    );
    expect(fail.code).toBe(1);
    expect(fail.sleeps).toHaveLength(29);
  });

  test('formats structured, non-string proxy, unlinked-key, and update_cli refusals', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);

    const stranger = await FakeHub.open();
    const notLinked = await cli(ownerHome, stranger, [
      'migrate',
      KEYLESS,
      'me/small',
      '--to',
      'acme/s',
    ]);
    expect(notLinked.code).toBe(1);
    expect(notLinked.err).toEqual([
      'refused: this key is not linked to a user (not_linked)',
    ]);

    hub.answerWith = {
      status: 502,
      body: JSON.stringify({
        error: { _tag: 'ProxyError', message: 'Worker down' },
      }),
    };
    expect((await cli(ownerHome, hub, ['status', 'acme/s'])).err).toEqual([
      'refused: Worker down (ProxyError)',
    ]);

    hub.answerWith = { status: 502, body: 'Bad Gateway' };
    expect((await cli(ownerHome, hub, ['status', 'acme/s'])).err).toEqual([
      'refused: Bad Gateway (refused)',
    ]);

    hub.answerWith = undefined;
    hub.updateCli = true;
    expect((await cli(ownerHome, hub, ['status', 'acme/s'])).err).toEqual([
      UPDATE_CLI,
    ]);
  });
});

describe('thaddeus hub status, rollback, and tenant IDs', () => {
  test('status and rollback confirm via stdin/ask/--yes, handle read-only consent dir, and work after relogin', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    await hub.grant('acme', 'other', owner.did);
    expect((await cli(ownerHome, hub, ['status', 'acme/other'])).out).toEqual([
      'acme/other: no migration',
    ]);

    expect(
      (
        await cli(ownerHome, hub, [
          'migrate',
          KEYLESS,
          'me/small',
          '--to',
          'acme/small',
        ])
      ).code
    ).toBe(0);
    expect(
      (await cli(ownerHome, hub, ['status', 'acme/small'])).out.join('\n')
    ).toMatch(/^acme\/small: cut over at /);

    const declined = await cli(ownerHome, hub, ['rollback', 'acme/small'], {
      stdin: 'n\n',
    });
    expect(declined.code).toBe(1);
    expect(declined.err).toEqual(['rollback cancelled']);

    expect((await cli(ownerHome, hub, ['logout'])).code).toBe(0);
    await login(ownerHome, hub);
    const asked = await cli(ownerHome, hub, ['rollback', 'acme/small'], {
      ask: 'yes',
    });
    expect(asked.code).toBe(0);
    expect(asked.asked[0]).toContain('Withdraw acme/small');
    expect((await hub.status('acme', 'small'))?.state).toBe('rolled_back');

    hub.dieAt = { step: 'verify', after: 0 };
    expect(
      (
        await cli(ownerHome, hub, [
          'migrate',
          KEYLESS,
          'me/small',
          '--to',
          'acme/ro',
        ])
      ).code
    ).toBe(1);
    hub.dieAt = undefined;
    const cPath = consentPath(ownerHome, HUB, hub.tenantOf('acme'), 'ro');
    const dir = join(cPath, '..');
    chmodSync(dir, 0o500);
    let roRes;
    try {
      roRes = await cli(ownerHome, hub, ['rollback', 'acme/ro', '--yes']);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(roRes.code).toBe(0);
    expect(roRes.err[0]).toContain('could not remove the saved consent');
    rmSync(cPath, { force: true });
  });

  test('resolves handles to tenant IDs and follows org renames across migrate, status, resume, and rollback', async () => {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const tenant = hub.tenantOf('acme');
    expect(tenant).not.toBe('acme');

    hub.dieAt = { step: 'verify', after: 0 };
    const argv = ['migrate', KEYLESS, 'me/small', '--to', 'acme/small'];
    expect((await cli(ownerHome, hub, argv)).code).toBe(1);
    const consent = (await hub.status('acme', 'small'))?.consent;

    hub.rename('acme', 'acme-two');
    hub.dieAt = undefined;
    const resumed = await cli(ownerHome, hub, argv);
    expect(resumed.code).toBe(0);
    expect(resumed.out[0]).toBe('acme is now acme-two');
    expect((await hub.status('acme-two', 'small'))?.consent).toBe(consent);

    const status = await cli(ownerHome, hub, ['status', 'acme/small']);
    expect(status.code).toBe(0);
    expect(status.out[0]).toBe('acme is now acme-two');
    expect(status.out[1]).toMatch(/^acme-two\/small: cut over at /);

    const rb = await cli(ownerHome, hub, ['rollback', 'acme/small', '--yes']);
    expect(rb.code).toBe(0);
    expect(rb.out[0]).toBe('acme is now acme-two');
    expect((await hub.status('acme-two', 'small'))?.state).toBe('rolled_back');
    expect(new Set(hub.named.map((n) => n.tenant))).toEqual(new Set([tenant]));
  });
});

describe('thaddeus hub agent', () => {
  // A hub with `me/small` moved into acme/small by the owner, whose linked
  // machine then opens sessions for agents in it.
  async function migrated(): Promise<FakeHub> {
    const hub = await FakeHub.open();
    await login(ownerHome, hub);
    const moved = await cli(ownerHome, hub, [
      'migrate',
      KEYLESS,
      'me/small',
      '--to',
      'acme/small',
    ]);
    expect(moved.code).toBe(0);
    return hub;
  }

  test('writes one credential file, readable by its owner only, for a new agent key', async () => {
    const hub = await migrated();
    const out = join(ownerHome, 'agent-one.json');
    const before = Date.now();
    const result = await cli(ownerHome, hub, [
      'agent',
      'acme/small',
      '--out',
      'agent-one.json',
      '--scope',
      'read,edit,integrate',
      '--paths',
      'src/**,docs/**',
      '--ttl',
      '10m',
      '--json',
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(1);
    const printed = JSON.parse(result.out[0] ?? '') as Record<string, unknown>;
    const credential = readCredential(out);
    expect(printed).toEqual({
      file: out,
      did: credential.did,
      org: 'acme',
      repo: 'small',
      // The grant as the service signed it: sorted, each once.
      scopes: ['edit', 'integrate', 'read'],
      paths: ['docs/**', 'src/**'],
      except: [],
      principal: owner.did,
      expiresAt: new Date(credential.expiresAt).toISOString(),
    });
    expect(statSync(out).mode & 0o777).toBe(0o600);
    // The URL names the organization's handle, the signed tenant its ID.
    expect(credential).toMatchObject({
      url: `${HUB}/api/trusted/acme`,
      folderProtocol: 'workspace-v1',
      tenant: hub.tenantOf('acme'),
      repo: 'small',
      principal: owner.did,
    });
    expect(credential.did).not.toBe(owner.did);
    expect(credentialKey(credential).did).toBe(credential.did);
    expect(credential.expiresAt).toBeGreaterThan(before + 9 * 60_000);
    expect(credential.expiresAt).toBeLessThan(before + 11 * 60_000);
    // The session is the agent's, cut from the owner's grants.
    const claims = decodeCredential(credential.token, credential.service);
    expect(claims).toMatchObject({
      subject: credential.did,
      principal: owner.did,
      kind: 'agent',
      tenant: hub.tenantOf('acme'),
      grants: [
        {
          repo: 'small',
          scopes: ['edit', 'integrate', 'read'],
          paths: ['docs/**', 'src/**'],
        },
      ],
    });
  });

  test('an existing file is kept unless --force, and --renew opens a new session for the same key', async () => {
    const hub = await migrated();
    const out = join(ownerHome, 'agent-two.json');
    expect(
      (await cli(ownerHome, hub, ['agent', 'acme/small', '--out', out])).code
    ).toBe(0);
    const first = readCredential(out);
    const again = await cli(ownerHome, hub, [
      'agent',
      'acme/small',
      '--out',
      out,
      '--json',
    ]);
    expect(again.code).toBe(2);
    expect(JSON.parse(again.out[0] ?? '')).toMatchObject({
      error: { code: 'exists' },
    });
    expect(readCredential(out)).toEqual(first);

    // The file is the agent's to edit. A renewal asks for what the service
    // signed, checked against the service this machine linked to, so the
    // widened scopes and the agent's own DID as the service are ignored.
    writeFileSync(
      out,
      JSON.stringify({
        ...first,
        scopes: ['read', 'edit', 'integrate'],
        service: first.did,
      })
    );
    const renewed = await cli(ownerHome, hub, ['agent', '--renew', out]);
    expect(renewed.code).toBe(0);
    expect(renewed.out[0]).toBe(`wrote ${out}`);
    const after = readCredential(out);
    expect(after.token).not.toBe(first.token);
    expect({ ...after, token: '', expiresAt: 0 }).toEqual({
      ...first,
      token: '',
      expiresAt: 0,
    });

    const analyzer = { family: 'typescript', version: 'v1' };
    const id = 'a'.repeat(64);
    writeFileSync(
      join(ownerHome, 'targets.json'),
      JSON.stringify({
        state: 'ready',
        analyzer,
        file: { symbols: [{ id, ambiguous: false, unverified: false }] },
      })
    );
    const restrict = [
      'agent',
      'acme/small',
      '--out',
      out,
      '--force',
      '--at',
      'targets.json',
      '--symbols',
    ];
    expect(
      (await cli(ownerHome, hub, [...restrict, 'b'.repeat(64)])).code
    ).toBe(2);
    expect(readCredential(out)).toEqual(after);
    const forced = await cli(ownerHome, hub, [...restrict, id]);
    expect(forced.code).toBe(0);
    const scoped = readCredential(out);
    expect(
      decodeCredential(scoped.token, scoped.service).grants[0].symbols
    ).toEqual({ ...analyzer, ids: [id] });
    expect(scoped.did).not.toBe(first.did);
  });

  test('a renewal after the organization was renamed asks under its new handle and writes it into the file', async () => {
    const hub = await migrated();
    const out = join(ownerHome, 'agent-renamed.json');
    expect(
      (await cli(ownerHome, hub, ['agent', 'acme/small', '--out', out])).code
    ).toBe(0);
    const first = readCredential(out);
    hub.rename('acme', 'acme-two');
    const from = hub.paths.length;
    const renewed = await cli(ownerHome, hub, ['agent', '--renew', out]);
    expect(renewed.code).toBe(0);
    expect(renewed.out[0]).toBe('acme is now acme-two');
    const after = readCredential(out);
    expect(after.url).toBe(`${HUB}/api/trusted/acme-two`);
    expect(after.tenant).toBe(first.tenant);
    expect(after.token).not.toBe(first.token);
    expect(
      hub.paths.slice(from).filter((p) => p.startsWith('/api/trusted/'))
    ).toEqual(['/api/trusted/acme/resolve', '/api/trusted/acme-two/issue']);
  });

  test('a scope, a ttl or a target it cannot take is a usage error, and no login stops it', async () => {
    const hub = await migrated();
    for (const argv of [
      ['agent', 'acme/small', '--out', 'x.json', '--scope', 'admin'],
      ['agent', 'acme/small', '--out', 'x.json', '--ttl', 'soon'],
      ['agent', 'acme/small'],
      ['agent', '--renew', 'x.json', '--scope', 'read'],
    ]) {
      const result = await cli(ownerHome, hub, [...argv, '--json']);
      expect([argv.join(' '), result.code]).toEqual([argv.join(' '), 2]);
      expect(JSON.parse(result.out[0] ?? '')).toMatchObject({
        error: { code: 'usage' },
      });
    }
    const stranger = await newHome('stranger');
    const result = await cli(stranger, hub, [
      'agent',
      'acme/small',
      '--out',
      'x.json',
      '--json',
    ]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out[0] ?? '')).toMatchObject({
      error: { code: 'not_logged_in' },
    });
    expect(existsSync(join(stranger, 'x.json'))).toBe(false);
  });
});
