import {
  type Action,
  type Grant,
  type IssueRequest,
  LocalRootKey,
  type PolicyBody,
  proveAction,
  proveChangePolicy,
  proveIssue,
  proveRevoke,
  type Scope,
} from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import postgres from 'postgres';

import {
  base64url,
  evidenceBody,
  HubClient,
  type HubTarget,
  requestDigest,
  uploadBody,
} from '../../../packages/cli/src/hub-client';
import { logUnexpected } from '../src/server/errors';
import { CookieJar, sessionOf, signInByMagicLink } from './support/browser';
import { type Dev, randomHex, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  policyOf,
  setMember,
  tenantIdOf,
  userIdOf,
} from './support/hub';
import { migrateRepo, migrateSteps } from './support/migrate';
import { readSource, sourceRepo } from './support/source';
import { call, codeOf, evict, type Outcome, value } from './support/trusted';
import { meter, settled } from './support/usage';

// THA-91: the trusted-host boundary, checked against a running ThadHub. The
// service may read code for a request it authorized. These tests check who
// else can: another organization, a worker outside its grant, a stolen
// token, a revoked holder, someone reading storage, logs or a cache. Each
// test names what it checks; docs/tha-91-verification.md records a run.

// The host these run on is small, and a restart takes most of a minute.
setDefaultTimeout(120_000);

const NOT_FOUND = '{"error":"not_found"}';
const HOUR = 60 * 60 * 1000;
const acme = `acme-${crypto.randomUUID().slice(0, 6)}`;
const globex = `globex-${crypto.randomUUID().slice(0, 6)}`;
// Their tenant IDs, which name their tenant objects.
let acmeId = '';
let globexId = '';
// The stage's secrets, chosen here so the tests can look for them.
const ROOT_KEY = randomHex(32);
const SERVICE_SEED = randomHex(32);
const AUTH_SECRET = randomHex(32);
// Text that exists only inside repository files.
const MARK = {
  src: `tha91-src-${randomHex(12)}`,
  secret: `tha91-secret-${randomHex(12)}`,
  big: `tha91-big-${randomHex(12)}`,
  globex: `tha91-globex-${randomHex(12)}`,
};
const READ_SRC: Grant = { repo: 'web', scopes: ['read'], paths: ['src/**'] };

let dev: Dev;
let service = '';
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let aliceKey: Identity;
let carolKey: Identity;

// Everything that must never show up in storage or a log, by label.
const secrets = new Map<string, Uint8Array>();
// Holders revoked during the run, to try again after the restart.
const revokedHolders: { label: string; holder: Identity; token: string }[] = [];
const utf8 = (text: string) => new TextEncoder().encode(text);
function keep(label: string, value: string | Uint8Array): void {
  secrets.set(label, typeof value === 'string' ? utf8(value) : value);
}

// A text file over 32 KiB, so its sealed copy is stored in R2.
function bigFile(mark: string): string {
  const lines: string[] = [];
  for (let i = 0; lines.join('').length < 48 * 1024; i++) {
    lines.push(`export const line${i} = ${i};\n`);
    if (i === 500) lines.push(`export const mark = '${mark}';\n`);
  }
  return lines.join('');
}

beforeAll(async () => {
  await ready();
  keep('HUB_ROOT_KEY', ROOT_KEY);
  keep('HUB_ROOT_KEY bytes', Buffer.from(ROOT_KEY, 'hex'));
  keep('HUB_SERVICE_SEED', SERVICE_SEED);
  keep('HUB_SERVICE_SEED bytes', Buffer.from(SERVICE_SEED, 'hex'));
  keep('HUB_AUTH_SECRET', AUTH_SECRET);
  for (const [name, mark] of Object.entries(MARK))
    keep(`file text ${name}`, mark);
  dev = await startDev({
    env: {
      HUB_ROOT_KEY: ROOT_KEY,
      HUB_SERVICE_SEED: SERVICE_SEED,
      HUB_AUTH_SECRET: AUTH_SECRET,
    },
  });
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, acme)).status).toBe(201);
  acmeId = await tenantIdOf(dev, acme);
  aliceKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  ({ service } = await migrateRepo(dev, aliceKey, acme, 'web', [
    {
      'src/app.ts': `export const mark = '${MARK.src}';\n`,
      'secrets/prod.env': `API_TOKEN=${MARK.secret}\n`,
      'README.md': '# web\n',
    },
    {
      'src/app.ts': `export const mark = '${MARK.src}-2';\n`,
      'src/big.ts': bigFile(MARK.big),
    },
  ]));
  expect(
    (await setMember(alice, acme, 'bob@hub.test', [READ_SRC])).status
  ).toBe(204);
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  // A second organization with its own repository and its own admin.
  carol = await signInByMagicLink(dev.base, 'carol@hub.test');
  expect((await createOrg(carol, globex)).status).toBe(201);
  globexId = await tenantIdOf(dev, globex);
  carolKey = Identity.create();
  await linkKeyByHook(dev, 'carol@hub.test', carolKey.did);
  await migrateRepo(dev, carolKey, globex, 'api', [
    { 'src/main.ts': `export const mark = '${MARK.globex}';\n` },
  ]);
  // A machine linked through the device flow, so its device code is one of
  // the secrets the logs must not hold.
  const machine = new HubClient(dev.base, Identity.create());
  const started = await machine.startLink('conformance laptop');
  keep('link device code', started.deviceCode);
  expect(
    (await alice.json('/api/hub/link/approve', { userCode: started.userCode }))
      .status
  ).toBe(200);
  expect((await machine.completeLink(started.deviceCode))?.did).toBe(
    machine.key.did
  );
  for (const [who, jar] of [
    ['alice', alice],
    ['bob', bob],
    ['carol', carol],
  ] as const) {
    const info = await sessionOf(jar);
    if (info === null) throw new Error(`${who} is not signed in`);
    keep(`${who} session token`, info.session.token);
  }
}, 900_000);

afterAll(async () => {
  await dev?.stop();
}, 60_000);

// --- helpers ---------------------------------------------------------------

// One backend operation inside the tenant object named `name`, through the
// test hook.
async function probe<T>(
  name: string,
  body: Record<string, unknown>
): Promise<T> {
  const res = await fetch(`${dev.base}/__test/backend/${name}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const out = await res.json<{ ok: boolean; result?: T; error?: string }>();
  if (!out.ok) throw new Error(`probe ${String(body.op)}: ${out.error}`);
  return out.result as T;
}

interface Found {
  readonly rows: number;
  readonly objects: number;
  readonly hits: { at: string; needle: number }[];
}

// Searches every stored row of a tenant object and every R2 object for the
// needles, inside the object, and returns where each was found.
async function find(name: string, needles: Uint8Array[]): Promise<Found> {
  return probe<Found>(name, {
    op: 'find',
    needles: needles.map((n) => {
      let binary = '';
      for (const byte of n) binary += String.fromCharCode(byte);
      return btoa(binary);
    }),
  });
}

// The ways bytes may sit inside stored or logged text: as they are, as hex,
// and as base64 or base64url at each of the three byte offsets a longer
// encoded value could put them at. The edges of each encoding are dropped,
// since they mix in bytes from around the value.
function forms(bytes: Uint8Array): Uint8Array[] {
  const out = [bytes, utf8(Buffer.from(bytes).toString('hex'))];
  for (let k = 0; k < 3; k++) {
    const b64 = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64');
    const inner = b64.slice(k === 0 ? 0 : 4, -4);
    out.push(
      utf8(inner),
      utf8(inner.replaceAll('+', '-').replaceAll('/', '_'))
    );
  }
  return out;
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  return (
    Buffer.from(haystack.buffer, haystack.byteOffset, haystack.length).indexOf(
      Buffer.from(needle.buffer, needle.byteOffset, needle.length)
    ) !== -1
  );
}

// The labels of every kept secret found in `haystack`, in any of its forms.
function leaked(haystack: Uint8Array, labels = [...secrets.keys()]): string[] {
  return labels.filter((label) =>
    forms(secrets.get(label) ?? new Uint8Array()).some((f) =>
      contains(haystack, f)
    )
  );
}

// Every row of every table in the product database, as text.
async function dumpPostgres(): Promise<string> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    const tables = await sql<{ name: string }[]>`
      select table_name as name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'`;
    const parts: string[] = [];
    for (const { name } of tables) {
      const rows = await sql.unsafe(`select t::text as row from "${name}" t`);
      parts.push(...rows.map((r) => `${name}: ${String(r.row)}`));
    }
    return parts.join('\n');
  } finally {
    await sql.end();
  }
}

async function tokensInPostgres(): Promise<string[]> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    const rows = await sql<
      { token: string }[]
    >`select token from session_credential`;
    return rows.map((r) => r.token);
  } finally {
    await sql.end();
  }
}

// Adds members to a tenant policy, signed by one of its admin keys. ThadHub
// derives policies from its own members, which are all people, so this is
// how a worker gets into one; the next change in ThadHub drops it again.
async function addMembers(
  handle: string,
  admin: Identity,
  extra: PolicyBody['members']
): Promise<void> {
  const current = await policyOf(dev, handle);
  const orgId = await tenantIdOf(dev, handle);
  const change = {
    service,
    tenant: orgId,
    admin: admin.did,
    expectedVersion: current.version,
    policy: {
      admins: current.admins,
      members: [...(current.members as PolicyBody['members']), ...extra],
    },
  };
  value(
    await call(
      dev,
      orgId,
      'changePolicy',
      change,
      proveChangePolicy(admin, change)
    )
  );
}

// Asks the issue route for a credential, signed by `principal`, as a worker
// or machine does over HTTP.
async function issueOver(
  handle: string,
  principal: Identity,
  fields: Partial<IssueRequest> & Pick<IssueRequest, 'kind' | 'grants'>
): Promise<{ status: number; code: string; token: string }> {
  const request: IssueRequest = {
    service,
    tenant: await tenantIdOf(dev, handle),
    principal: principal.did,
    subject: principal.did,
    ...fields,
  };
  const res = await fetch(`${dev.base}/api/trusted/${handle}/issue`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: new Uint8Array(
      encodeRecord({ request, proof: proveIssue(principal, request) })
    ),
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (res.ok) {
    const { token } = decodeRecord(bytes) as { token: string };
    return { status: res.status, code: 'ok', token };
  }
  const { error } = JSON.parse(new TextDecoder().decode(bytes)) as {
    error: string;
  };
  return { status: res.status, code: error, token: '' };
}

function signed(holder: Identity, token: string, action: Action) {
  return { token, action, proof: proveAction(holder, token, action) };
}

// Reads one file of acme/web at the head through the tenant object `at`,
// as the service would for a worker holding `token`.
async function readAs(
  holder: Identity,
  token: string,
  path: string,
  { at = acmeId, tenant = acmeId }: { at?: string; tenant?: string } = {}
): Promise<Outcome<{ $u8: string }>> {
  const action: Action = { scope: 'read', tenant, repo: 'web', paths: [path] };
  return call<Outcome<{ $u8: string }>>(
    dev,
    at,
    'read',
    signed(holder, token, action),
    'main',
    path
  );
}

function textOf(outcome: Outcome<{ $u8: string }>): string {
  const bytes = Uint8Array.from(atob(value(outcome).$u8), (c) =>
    c.charCodeAt(0)
  );
  return new TextDecoder().decode(bytes);
}

// The migration steps the hub serves, each with the scope it needs, and the
// retired steps of thaddeus 0.1.12-alpha, as STEPS and RETIRED_STEPS in
// src/server/machine.ts declare them. Read from the source, so a step added
// there is checked here without being listed by hand.
function migrationSteps(): { live: Record<string, Scope>; retired: string[] } {
  const source = readFileSync(
    join(import.meta.dir, '../src/server/machine.ts'),
    'utf8'
  );
  const live = /const STEPS: Record<string, Scope> = \{([^}]*)\}/.exec(
    source
  )?.[1];
  const retired = /const RETIRED_STEPS = new Set\(\[([^\]]*)\]\)/.exec(
    source
  )?.[1];
  if (live === undefined || retired === undefined) {
    throw new Error(
      'src/server/machine.ts no longer declares STEPS and RETIRED_STEPS as this suite reads them'
    );
  }
  return {
    live: Object.fromEntries(
      [...live.matchAll(/(\w+): '(\w+)'/g)].map((m) => [m[1], m[2] as Scope])
    ),
    retired: [...retired.matchAll(/'(\w+)'/g)].map((m) => m[1] ?? ''),
  };
}
const STEPS = migrationSteps();

// A body framed as upload and evidence bodies are: a 4-byte big-endian
// header length, the header as a store record, then `tail`.
function framed(header: unknown, tail = new Uint8Array()): Uint8Array {
  const head = encodeRecord(header);
  const out = new Uint8Array(4 + head.byteLength + tail.byteLength);
  new DataView(out.buffer).setUint32(0, head.byteLength);
  out.set(head, 4);
  out.set(tail, 4 + head.byteLength);
  return out;
}

interface StepRequest {
  readonly body?: Uint8Array;
  readonly query?: Record<string, string>;
}

// A repository of acme or globex as HubClient names it: the handle goes in
// the URL, the tenant ID in everything signed.
function targetOf(org: string, repo: string): HubTarget {
  const tenant = org === acme ? acmeId : org === globex ? globexId : '';
  if (tenant === '') throw new Error(`no tenant ID for ${org}`);
  return { org, tenant, repo };
}

// A body and query each step of acme/web takes as well formed, so a refusal
// is about who sent it, not what it holds. Patches carries, in its body, a
// read proof for the same request.
async function wellFormed(
  hub: HubClient,
  token: string,
  step: string
): Promise<StepRequest> {
  switch (step) {
    case 'open':
      return { body: encodeRecord({ consent: 'never read' }) };
    case 'evidence':
      return { body: evidenceBody([]) };
    case 'upload':
      return { body: uploadBody([]) };
    case 'patches': {
      const query = { limit: '1' };
      const read = await hub.prove(
        targetOf(acme, 'web'),
        token,
        'patches',
        'read',
        new Uint8Array(),
        query
      );
      return { body: encodeRecord({ read }), query };
    }
    case 'missing':
    case 'verify':
      return { query: { limit: '1' } };
    case 'cutover':
      return { body: encodeRecord({ latest: [] }) };
    default:
      return {};
  }
}

// Sends one signed migration step and answers "<status> <code>" for a
// refusal, or "ok".
async function stepAnswer(
  hub: HubClient,
  [org, repo]: readonly [string, string],
  token: string,
  step: string,
  scope: Scope,
  { body, query }: StepRequest = {}
): Promise<string> {
  return hub.step(targetOf(org, repo), token, step, scope, body, query).then(
    () => 'ok',
    (error: unknown) => {
      const refusal = error as { status: number; code: string };
      return `${refusal.status} ${refusal.code}`;
    }
  );
}

// --- the checks ------------------------------------------------------------

describe('the application processes code for whoever it authorized', () => {
  test('a member reads plaintext inside the grant, by API and by page', async () => {
    const raw = await alice.fetch(`/api/raw/${acme}/web/src/app.ts`);
    expect(raw.status).toBe(200);
    expect(await raw.text()).toContain(MARK.src);
    const page = await alice.fetch(`/${acme}/web/tree/src/app.ts`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(MARK.src);
    const bobs = await bob.fetch(`/api/raw/${acme}/web/src/app.ts`);
    expect(await bobs.text()).toContain(MARK.src);
    const outside = await bob.fetch(`/api/raw/${acme}/web/secrets/prod.env`);
    expect([outside.status, await outside.text()]).toEqual([404, NOT_FOUND]);
  });
});

describe('another tenant', () => {
  test('a member of another organization gets the shared 404 for every read and no page shows the code', async () => {
    const api = [
      `/api/tree/${acme}/web`,
      `/api/versions/${acme}/web`,
      `/api/changes/${acme}/web/1`,
      `/api/changes/${acme}/web/2`,
      `/api/raw/${acme}/web/src/app.ts`,
      `/api/raw/${acme}/web/src/big.ts`,
      `/api/raw/${acme}/web/secrets/prod.env`,
    ];
    const wrong: string[] = [];
    for (const url of api) {
      const res = await carol.fetch(url);
      const body = await res.text();
      if (res.status !== 404 || body !== NOT_FOUND)
        wrong.push(`${url} ${res.status} ${body.slice(0, 80)}`);
    }
    const pages = [
      `/${acme}/web`,
      `/${acme}/web/tree/src/app.ts`,
      `/${acme}/web/changes`,
      `/${acme}/web/changes/2`,
      `/${acme}/web/settings`,
      `/${acme}/settings/members`,
      `/${acme}/settings/general`,
    ];
    for (const url of pages) {
      const res = await carol.follow(url);
      const html = await res.text();
      const shown = Object.values(MARK).filter((m) => html.includes(m));
      if (res.status !== 404 || shown.length > 0)
        wrong.push(`${url} ${res.status} shows ${shown.join(',')}`);
    }
    expect(wrong).toEqual([]);
  });

  test('a member of another organization changes nothing in this one', async () => {
    const before = await policyOf(dev, acme);
    const aliceId = await userIdOf(dev, 'alice@hub.test');
    const aliceSession = (await sessionOf(alice))?.session.id ?? '';
    // As the pages send them: the removals and the revocation carry no body.
    const attempts: [string, string, unknown][] = [
      ['GET', `/api/orgs/${acme}/members`, undefined],
      [
        'POST',
        `/api/orgs/${acme}/members`,
        {
          email: 'carol@hub.test',
          admin: true,
          grants: [{ repo: 'web', scopes: ['read'], paths: ['**'] }],
        },
      ],
      ['POST', `/api/orgs/${acme}/members/${aliceId}/remove`, undefined],
      ['POST', `/api/sessions/${aliceSession}/revoke`, undefined],
      [
        'POST',
        `/api/keys/${encodeURIComponent(aliceKey.did)}/remove`,
        undefined,
      ],
    ];
    const answers: string[] = [];
    for (const [method, url, body] of attempts) {
      const res =
        body === undefined
          ? await carol.fetch(url, { method })
          : await carol.json(url, body);
      answers.push(`${method} ${url.replace(acme, 'ACME')} ${res.status}`);
      console.log(`[cross-tenant write] ${answers.at(-1)}`);
    }
    for (const answer of answers) expect(answer).toMatch(/ 40[34]$/);
    expect((await policyOf(dev, acme)).version).toBe(before.version);
    expect((await alice.fetch(`/api/raw/${acme}/web/src/app.ts`)).status).toBe(
      200
    );
  });

  test("one tenant's credential does nothing at another", async () => {
    const carolHub = new HubClient(dev.base, carolKey);
    const globexApi: HubTarget = {
      org: globex,
      tenant: await tenantIdOf(dev, globex),
      repo: 'api',
    };
    const acmeWeb: HubTarget = {
      org: acme,
      tenant: await tenantIdOf(dev, acme),
      repo: 'web',
    };
    const token = await carolHub.issue(globexApi, service);
    keep('machine credential (globex)', token);
    // Naming acme, at acme's object: the token belongs to globex.
    const foreign: Action = {
      scope: 'read',
      tenant: acmeId,
      repo: 'web',
      paths: ['src/app.ts'],
    };
    expect(
      codeOf(
        await call(
          dev,
          acmeId,
          'read',
          signed(carolKey, token, foreign),
          'main',
          'src/app.ts'
        )
      )
    ).toBe('wrong_tenant');
    // Naming globex, sent to acme's object.
    const own: Action = {
      scope: 'read',
      tenant: globexId,
      repo: 'api',
      paths: ['**'],
    };
    expect(
      codeOf(
        await call(dev, acmeId, 'tree', signed(carolKey, token, own), 'main')
      )
    ).toBe('wrong_tenant');
    // Over HTTP, a signed step on acme's repository.
    const refusal = await carolHub
      .step(acmeWeb, token, 'status', 'read')
      .then(() => null)
      .catch((error: unknown) => error as { status: number; code: string });
    expect([refusal?.status, refusal?.code]).toEqual([403, 'wrong_tenant']);
  });
});

describe('every route checks access', () => {
  // Every file under src/routes/api, with what it answers a caller who has
  // neither a session cookie nor a signature. Adding a route without listing
  // it here fails the first test.
  const ROUTES: Record<
    string,
    { method: string; path: () => string; status: number }[]
  > = {
    'auth/$.ts': [
      { method: 'GET', path: () => '/api/auth/get-session', status: 200 },
    ],
    'changes/$org/$repo/$version.ts': [
      { method: 'GET', path: () => `/api/changes/${acme}/web/2`, status: 401 },
    ],
    'health.ts': [{ method: 'GET', path: () => '/api/health', status: 200 }],
    'hub/link/approve.ts': [
      { method: 'POST', path: () => '/api/hub/link/approve', status: 401 },
    ],
    'hub/link/complete.ts': [
      { method: 'POST', path: () => '/api/hub/link/complete', status: 400 },
    ],
    'hub/link/start.ts': [
      { method: 'POST', path: () => '/api/hub/link/start', status: 400 },
    ],
    'keys/$did.remove.ts': [
      {
        method: 'POST',
        path: () => `/api/keys/${encodeURIComponent(aliceKey.did)}/remove`,
        status: 401,
      },
    ],
    'keys/index.ts': [{ method: 'GET', path: () => '/api/keys', status: 401 }],
    'logout.ts': [{ method: 'POST', path: () => '/api/logout', status: 401 }],
    'me.ts': [{ method: 'GET', path: () => '/api/me', status: 401 }],
    'orgs/$org/members.$userId.remove.ts': [
      {
        method: 'POST',
        path: () => `/api/orgs/${acme}/members/someone/remove`,
        status: 401,
      },
    ],
    'orgs/$org/members.ts': [
      { method: 'GET', path: () => `/api/orgs/${acme}/members`, status: 401 },
      { method: 'POST', path: () => `/api/orgs/${acme}/members`, status: 401 },
    ],
    'orgs/$org/repos.$repo.visibility.ts': [
      {
        method: 'POST',
        path: () => `/api/orgs/${acme}/repos/web/visibility`,
        status: 401,
      },
    ],
    'orgs/$org/rename.ts': [
      { method: 'POST', path: () => `/api/orgs/${acme}/rename`, status: 401 },
    ],
    'orgs/index.ts': [
      { method: 'GET', path: () => '/api/orgs', status: 401 },
      { method: 'POST', path: () => '/api/orgs', status: 401 },
    ],
    'raw/$org/$repo/$.ts': [
      {
        method: 'GET',
        path: () => `/api/raw/${acme}/web/src/app.ts`,
        status: 401,
      },
    ],
    'sessions/$id.revoke.ts': [
      { method: 'POST', path: () => '/api/sessions/any/revoke', status: 401 },
    ],
    'sessions/index.ts': [
      { method: 'GET', path: () => '/api/sessions', status: 401 },
    ],
    'tree/$org/$repo.ts': [
      { method: 'GET', path: () => `/api/tree/${acme}/web`, status: 401 },
    ],
    // Every step the hub serves. The retired steps answer 410 to everyone,
    // which the next tests check.
    'trusted/$org/$repo/migrate/$step.ts': [
      ...Object.keys(STEPS.live).map((step) => ({
        method: 'POST',
        path: () => `/api/trusted/${acme}/web/migrate/${step}`,
        status: 401,
      })),
      {
        method: 'POST',
        path: () => `/api/trusted/${acme}/web/migrate/prepare`,
        status: 400,
      },
    ],
    // The workspace calls: one that names no workspace and one that does.
    'trusted/$org/$repo/workspaces/$.ts': [
      {
        method: 'POST',
        path: () => `/api/trusted/${acme}/web/workspaces/list`,
        status: 401,
      },
      {
        method: 'POST',
        path: () =>
          `/api/trusted/${acme}/web/workspaces/${'0'.repeat(32)}/read`,
        status: 401,
      },
    ],
    'trusted/$org/issue.ts': [
      { method: 'POST', path: () => `/api/trusted/${acme}/issue`, status: 400 },
    ],
    'trusted/$org/revoke.ts': [
      {
        method: 'POST',
        path: () => `/api/trusted/${acme}/revoke`,
        status: 400,
      },
    ],
    'trusted/$org/resolve.ts': [
      {
        method: 'POST',
        path: () => `/api/trusted/${acme}/resolve`,
        status: 400,
      },
    ],
    'trusted/$org/usage-check.ts': [
      {
        method: 'POST',
        path: () => `/api/trusted/${acme}/usage-check`,
        status: 400,
      },
    ],
    'versions/$org/$repo.ts': [
      { method: 'GET', path: () => `/api/versions/${acme}/web`, status: 401 },
    ],
    'why/$org/$repo/$version.ts': [
      { method: 'GET', path: () => `/api/why/${acme}/web/2`, status: 401 },
    ],
    'workspaces/$org/$repo.ts': [
      { method: 'GET', path: () => `/api/workspaces/${acme}/web`, status: 401 },
    ],
  };

  function routeFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? routeFiles(path) : [path];
    });
  }

  test('every API route is listed, and none answers without a session or a signature', async () => {
    const apiDir = join(import.meta.dir, '../src/routes/api');
    const files = routeFiles(apiDir)
      .map((f) => relative(apiDir, f))
      .sort();
    expect(files).toEqual(Object.keys(ROUTES).sort());
    // The step list was read from machine.ts; an empty or odd one means it
    // was read wrongly, not that there are no steps.
    expect(Object.keys(STEPS.live)).toContain('status');
    for (const scope of Object.values(STEPS.live))
      expect(['edit', 'execute', 'integrate', 'read', 'review']).toContain(
        scope
      );
    const anonymous = new CookieJar(dev.base);
    const wrong: string[] = [];
    for (const [file, calls] of Object.entries(ROUTES)) {
      for (const c of calls) {
        // A fresh connection each time: under alchemy dev, a body the route
        // never reads leaves the connection unusable for the next request.
        const res = await anonymous.fetch(c.path(), {
          keepalive: false,
          method: c.method,
          ...(c.method === 'POST'
            ? { headers: { 'content-type': 'application/json' }, body: '{}' }
            : {}),
        });
        const body = await res.text();
        const shown = Object.values(MARK).filter((m) => body.includes(m));
        if (res.status !== c.status || shown.length > 0)
          wrong.push(`${file} ${c.method} ${res.status} ${body.slice(0, 100)}`);
        if (c.path().includes('get-session')) expect(body).toBe('null');
      }
    }
    expect(wrong).toEqual([]);
  });

  test('a body in the right format with nothing usable in it is refused with 400, not a crash', async () => {
    const record = (value: unknown) => JSON.stringify({ v: 'tplv1', d: value });
    const cases: [string, string][] = [
      [`/api/trusted/${acme}/issue`, record(null)],
      [`/api/trusted/${acme}/issue`, record({ request: null, proof: {} })],
      [`/api/trusted/${acme}/revoke`, record(null)],
      [`/api/trusted/${acme}/revoke`, record({ request: null, proof: {} })],
      // Everything a revocation needs but what to revoke, from a key that
      // signed nothing.
      [
        `/api/trusted/${acme}/revoke`,
        record({
          request: { service, tenant: acmeId, actor: aliceKey.did },
          proof: { timestamp: 0, nonce: 'none', signature: '' },
        }),
      ],
      [`/api/trusted/${acme}/web/migrate/prepare`, 'null'],
      ['/api/hub/link/start', 'null'],
      ['/api/hub/link/complete', 'null'],
    ];
    const answers: string[] = [];
    for (const [path, body] of cases) {
      const res = await fetch(`${dev.base}${path}`, {
        method: 'POST',
        keepalive: false,
        headers: { 'content-type': 'application/json' },
        body,
      });
      answers.push(
        `${path.replace(acme, 'ACME')} ${res.status} ${await res.text()}`
      );
    }
    console.log(`[empty bodies] ${answers.join(' | ')}`);
    for (const answer of answers) expect(answer).toMatch(/ 400 \{"error"/);
  });

  test('the retired steps begin and put answer 410 cli_too_old to everyone', async () => {
    expect(STEPS.retired).toEqual(['begin', 'put']);
    const hub = new HubClient(dev.base, aliceKey);
    const token = await hub.issue(targetOf(acme, 'web'), service);
    keep('machine credential (acme, retired steps)', token);
    const answers: string[] = [];
    for (const step of STEPS.retired) {
      const unsigned = await fetch(
        `${dev.base}/api/trusted/${acme}/web/migrate/${step}`,
        {
          method: 'POST',
          keepalive: false,
          body: new Uint8Array(encodeRecord({ step })),
        }
      );
      const { code } = await unsigned.json<{ code: string }>();
      answers.push(
        `${step} unsigned ${unsigned.status} ${code} ${unsigned.headers.get('cache-control')}`,
        `${step} signed ${await stepAnswer(hub, [acme, 'web'], token, step, 'edit')}`
      );
    }
    console.log(`[retired steps] ${answers.join(' | ')}`);
    expect(answers).toEqual([
      'begin unsigned 410 cli_too_old private, no-store',
      'begin signed 410 cli_too_old',
      'put unsigned 410 cli_too_old private, no-store',
      'put signed 410 cli_too_old',
    ]);
  });

  test('a migration step body that is no valid frame or record is refused with 400, not a crash', async () => {
    // Signed by an admin's machine with every scope, so each body gets past
    // the signature to where it is read: open, patches and cutover read it
    // in the route, evidence and upload inside the tenant object.
    const hub = new HubClient(dev.base, aliceKey);
    const token = await hub.issue(targetOf(acme, 'web'), service);
    keep('machine credential (acme, malformed bodies)', token);
    const trailing = utf8('bytes after the end');
    const limit = { limit: '1' };
    const cases: [string, Uint8Array, Record<string, string>?][] = [
      ['open', new Uint8Array()],
      ['open', utf8('not a store record')],
      ['open', encodeRecord(null)],
      ['open', encodeRecord({ consent: 5 })],
      ['evidence', new Uint8Array()],
      ['evidence', new Uint8Array([0, 0, 0, 0])],
      ['evidence', new Uint8Array([0, 0, 1, 0, 1, 2])],
      ['evidence', framed({ records: [] })],
      ['evidence', framed([{ kind: 'object', record: null }])],
      ['evidence', framed([{ kind: 'object', record: { ciphertext: 64 } }])],
      ['evidence', framed([], trailing)],
      ['upload', new Uint8Array()],
      ['upload', framed(null)],
      ['upload', framed([null])],
      ['upload', framed([{ path: 'a', contentId: 'b', length: 'ten' }])],
      ['upload', framed([{ path: 'a', contentId: 'b', length: 64 }])],
      ['upload', framed([], trailing)],
      ['patches', new Uint8Array(), limit],
      ['patches', encodeRecord(null), limit],
      ['patches', encodeRecord({ read: null }), limit],
      ['patches', encodeRecord({ read: { action: null, proof: {} } }), limit],
      ['cutover', new Uint8Array()],
      ['cutover', encodeRecord(null)],
      ['cutover', encodeRecord({ latest: 'main' })],
    ];
    const answers: string[] = [];
    for (const [step, body, query] of cases) {
      const scope = STEPS.live[step];
      if (scope === undefined) throw new Error(`no step ${step}`);
      const answer = await stepAnswer(hub, [acme, 'web'], token, step, scope, {
        body,
        query,
      });
      answers.push(`${step} ${answer}`);
    }
    console.log(`[malformed step bodies] ${answers.join(' | ')}`);
    expect(answers.filter((a) => !a.endsWith(' 400 malformed'))).toEqual([]);
    // The repository is still served.
    expect((await alice.fetch(`/api/raw/${acme}/web/src/app.ts`)).status).toBe(
      200
    );
  });

  test('a migration receiving evidence refuses records it cannot use with 400 and stores none', async () => {
    // A repository of globex left after open, so evidence records reach the
    // checks that run only while a migration is receiving.
    const name = 'src/half';
    const source = await sourceRepo(carolKey, name, [{ 'notes.txt': 'n\n' }]);
    const hub = new HubClient(dev.base, carolKey);
    const half = await hub.prepare(targetOf(globex, 'half'), {
      server: source.url,
      repo: name,
    });
    const token = await hub.issue(targetOf(globex, 'half'), half);
    keep('machine credential (globex/half)', token);
    const migration = hub.migration(targetOf(globex, 'half'), token, half);
    const read = await readSource(source, carolKey, name);
    const consent = read.consent(carolKey, {
      service: half,
      tenant: globexId,
      repo: 'half',
    });
    await migrateSteps(migration, read, carolKey, consent, { stop: 'open' });
    const parts: unknown[][] = [
      [null],
      [5],
      [{ kind: 'op', key: 'k' }],
      [{ kind: 'op', key: 'k', record: null }],
      [{ kind: 'nonsense', key: 'k', record: {} }],
      [{ kind: 'object', key: 'k', record: { ciphertext: 0 } }],
    ];
    const answers: string[] = [];
    for (const part of parts) {
      const answer = await stepAnswer(
        hub,
        [globex, 'half'],
        token,
        'evidence',
        'edit',
        { body: framed(part) }
      );
      answers.push(`${JSON.stringify(part)} ${answer}`);
    }
    console.log(`[evidence records] ${answers.join(' | ')}`);
    for (const answer of answers) expect(answer).toMatch(/ 400 [a-z_]+$/);
    // Opening again with the same consent reports what was received.
    expect((await migration.open(consent)).received).toBe(0);
    expect((await migration.rollback()).state).toBe('rolled_back');
  });
});

describe('a worker, and a worker that was compromised', () => {
  // Three workers: one reads src/** of acme/web, one may only execute there,
  // and one reads globex. A worker's key is what an attacker would steal.
  const reader = Identity.create();
  const runner = Identity.create();
  const outsider = Identity.create();
  const agent = Identity.create();
  const thief = Identity.create();
  let readerToken = '';
  let runnerToken = '';
  let outsiderToken = '';
  let agentToken = '';

  beforeAll(async () => {
    await addMembers(acme, aliceKey, [
      { subject: reader.did, kind: 'worker', grants: [READ_SRC] },
      {
        subject: runner.did,
        kind: 'worker',
        grants: [{ repo: 'web', scopes: ['execute'], paths: ['**'] }],
      },
    ]);
    await addMembers(globex, carolKey, [
      {
        subject: outsider.did,
        kind: 'worker',
        grants: [{ repo: 'api', scopes: ['read'], paths: ['**'] }],
      },
    ]);
    readerToken = (
      await issueOver(acme, reader, { kind: 'worker', grants: [READ_SRC] })
    ).token;
    runnerToken = (
      await issueOver(acme, runner, {
        kind: 'worker',
        grants: [{ repo: 'web', scopes: ['execute'], paths: ['**'] }],
      })
    ).token;
    outsiderToken = (
      await issueOver(globex, outsider, {
        kind: 'worker',
        grants: [{ repo: 'api', scopes: ['read'], paths: ['**'] }],
      })
    ).token;
    for (const [label, token] of [
      ['worker credential (reader)', readerToken],
      ['worker credential (runner)', runnerToken],
      ['worker credential (outsider)', outsiderToken],
    ] as const) {
      expect(token.startsWith('thc1.')).toBe(true);
      keep(label, token);
    }
  }, 120_000);

  test('a read worker processes code inside its grant', async () => {
    const tree = value(
      await call<Outcome<{ path: string }[]>>(
        dev,
        acmeId,
        'tree',
        signed(reader, readerToken, {
          scope: 'read',
          tenant: acmeId,
          repo: 'web',
          paths: ['src/**'],
        }),
        'main'
      )
    );
    expect(tree.map((e) => e.path).sort()).toEqual([
      'src/app.ts',
      'src/big.ts',
    ]);
    expect(textOf(await readAs(reader, readerToken, 'src/app.ts'))).toContain(
      MARK.src
    );
    expect(textOf(await readAs(reader, readerToken, 'src/big.ts'))).toContain(
      MARK.big
    );
  });

  test('outside its paths or scopes a read worker gets nothing', async () => {
    expect(codeOf(await readAs(reader, readerToken, 'secrets/prod.env'))).toBe(
      'scope_denied'
    );
    expect(
      codeOf(
        await call(
          dev,
          acmeId,
          'tree',
          signed(reader, readerToken, {
            scope: 'read',
            tenant: acmeId,
            repo: 'web',
            paths: ['**'],
          }),
          'main'
        )
      )
    ).toBe('scope_denied');
    // Every migration step, each with a body it takes as well formed: open
    // and evidence write, upload seals files, patches opens and seals them,
    // verify opens every file, cutover and rollback move the repository.
    const hub = new HubClient(dev.base, reader);
    const answers: string[] = [];
    for (const [step, scope] of Object.entries(STEPS.live)) {
      const request = await wellFormed(hub, readerToken, step);
      answers.push(
        `${step} ${await stepAnswer(hub, [acme, 'web'], readerToken, step, scope, request)}`
      );
    }
    console.log(`[read worker on machine routes] ${answers.join(' | ')}`);
    for (const answer of answers) expect(answer).toMatch(/ 403 scope_denied$/);
    // The retired steps answer 410 whoever asks.
    for (const step of STEPS.retired) {
      expect(
        await stepAnswer(hub, [acme, 'web'], readerToken, step, 'edit')
      ).toBe('410 cli_too_old');
    }
    // A cutover body that is no store record is refused before any tenant
    // object sees it, with 400 rather than a crash.
    for (const body of [new Uint8Array(), encodeRecord({ latest: null })]) {
      const malformed = await hub
        .step(targetOf(acme, 'web'), readerToken, 'cutover', 'integrate', body)
        .then(() => null)
        .catch((error: unknown) => error as { status: number; code: string });
      expect([malformed?.status, malformed?.code]).toEqual([400, 'malformed']);
    }
    // The repository is still served.
    expect((await alice.fetch(`/api/raw/${acme}/web/src/app.ts`)).status).toBe(
      200
    );
  });

  test('a worker without read gets no plaintext', async () => {
    expect(codeOf(await readAs(runner, runnerToken, 'src/app.ts'))).toBe(
      'scope_denied'
    );
  });

  test("another tenant's worker gets nothing here", async () => {
    expect(codeOf(await readAs(outsider, outsiderToken, 'src/app.ts'))).toBe(
      'wrong_tenant'
    );
    expect(
      codeOf(
        await readAs(outsider, outsiderToken, 'src/app.ts', {
          tenant: globexId,
        })
      )
    ).toBe('wrong_tenant');
    expect(
      (await issueOver(acme, outsider, { kind: 'worker', grants: [READ_SRC] }))
        .code
    ).toBe('not_a_member');
  });

  test('a stolen worker token is useless without the worker key, and a captured request works once', async () => {
    expect(codeOf(await readAs(thief, readerToken, 'src/app.ts'))).toBe(
      'bad_proof'
    );
    const action: Action = {
      scope: 'read',
      tenant: acmeId,
      repo: 'web',
      paths: ['src/app.ts'],
    };
    const captured = signed(reader, readerToken, action);
    expect(
      codeOf(await call(dev, acmeId, 'read', captured, 'main', 'src/app.ts'))
    ).toBe('ok');
    expect(
      codeOf(await call(dev, acmeId, 'read', captured, 'main', 'src/app.ts'))
    ).toBe('replayed');
  });

  test('a worker cannot widen what it holds', async () => {
    const answers: Record<string, string> = {};
    answers.morePaths = (
      await issueOver(acme, reader, {
        kind: 'worker',
        grants: [{ repo: 'web', scopes: ['read'], paths: ['**'] }],
      })
    ).code;
    answers.moreScopes = (
      await issueOver(acme, reader, {
        kind: 'worker',
        grants: [{ repo: 'web', scopes: ['read', 'edit'], paths: ['src/**'] }],
      })
    ).code;
    answers.otherRepo = (
      await issueOver(acme, reader, {
        kind: 'worker',
        grants: [{ repo: 'other', scopes: ['read'], paths: ['**'] }],
      })
    ).code;
    answers.longer = (
      await issueOver(acme, reader, {
        kind: 'worker',
        grants: [READ_SRC],
        ttlMs: 2 * HOUR,
      })
    ).code;
    answers.asHuman = (
      await issueOver(acme, reader, { kind: 'human', grants: [READ_SRC] })
    ).code;
    const current = await policyOf(dev, acme);
    const change = {
      service,
      tenant: acmeId,
      admin: reader.did,
      expectedVersion: current.version,
      policy: {
        admins: [...current.admins, reader.did],
        members: current.members as PolicyBody['members'],
      },
    };
    answers.policy = codeOf(
      await call(
        dev,
        acmeId,
        'changePolicy',
        change,
        proveChangePolicy(reader, change)
      )
    );
    const revoke = {
      service,
      tenant: acmeId,
      actor: reader.did,
      target: { did: aliceKey.did },
    };
    answers.revokeOther = codeOf(
      await call(dev, acmeId, 'revoke', revoke, proveRevoke(reader, revoke))
    );
    console.log(`[worker widening] ${JSON.stringify(answers)}`);
    for (const code of Object.values(answers)) expect(code).not.toBe('ok');
    expect((await policyOf(dev, acme)).version).toBe(current.version);
  });

  test('an agent session a worker issues stays inside its grant, and revoking the worker ends both', async () => {
    const wide = await issueOver(acme, reader, {
      subject: agent.did,
      kind: 'agent',
      grants: [{ repo: 'web', scopes: ['read'], paths: ['**'] }],
    });
    expect(wide.code).not.toBe('ok');
    const session = await issueOver(acme, reader, {
      subject: agent.did,
      kind: 'agent',
      grants: [READ_SRC],
    });
    expect(session.code).toBe('ok');
    agentToken = session.token;
    keep('agent credential', agentToken);
    expect(textOf(await readAs(agent, agentToken, 'src/app.ts'))).toContain(
      MARK.src
    );
    expect(codeOf(await readAs(agent, agentToken, 'secrets/prod.env'))).toBe(
      'scope_denied'
    );
    // An admin revokes the compromised worker's key.
    const revoke = {
      service,
      tenant: acmeId,
      actor: aliceKey.did,
      target: { did: reader.did },
    };
    value(
      await call(dev, acmeId, 'revoke', revoke, proveRevoke(aliceKey, revoke))
    );
    expect(codeOf(await readAs(reader, readerToken, 'src/app.ts'))).toBe(
      'revoked'
    );
    expect(codeOf(await readAs(agent, agentToken, 'src/app.ts'))).toBe(
      'revoked'
    );
    revokedHolders.push(
      { label: 'worker', holder: reader, token: readerToken },
      { label: 'agent session', holder: agent, token: agentToken }
    );
  });
});

describe('what the service stores', () => {
  test('no stored row or object of either tenant holds file text, and the scan does find stored paths', async () => {
    const marks = Object.values(MARK).flatMap((m) => forms(utf8(m)));
    for (const [org, orgId, path] of [
      [acme, acmeId, 'src/app.ts'],
      [globex, globexId, 'src/main.ts'],
    ] as const) {
      const found = await find(orgId, marks);
      console.log(
        `[storage ${org.split('-')[0]}] ${found.rows} rows and ${found.objects} R2 objects searched, ${found.hits.length} hits`
      );
      expect(found.rows).toBeGreaterThan(10);
      expect(found.objects).toBeGreaterThan(0);
      expect(found.hits).toEqual([]);
      // Paths are stored in the clear, so a scan that works finds this one.
      expect((await find(orgId, [utf8(path)])).hits.length).toBeGreaterThan(0);
    }
  });

  test('the scan covers every record a bounded migration stores, and a patch holds its text only sealed', async () => {
    const keys = [
      ...(await probe<string[]>(acmeId, {
        op: 'list',
        prefix: `trusted/${acmeId}/`,
      })),
      ...(await probe<string[]>(acmeId, {
        op: 'list',
        prefix: `migrate/${acmeId}/`,
      })),
    ];
    // Sealed files and their facts, sealed patches and their sizes, the
    // owner's evidence with what each consent received, and the summary
    // later steps read.
    // The scan above reads every row and object, so it read all of these.
    const kinds = [
      '/content/',
      '/content-facts/',
      '/patch/',
      '/patch-size/',
      '/evidence/',
      '/received/',
      '/summary/',
    ];
    expect(kinds.filter((kind) => !keys.some((k) => k.includes(kind)))).toEqual(
      []
    );
    const stored = async (key: string): Promise<Record<string, unknown>> => {
      const { value } = await probe<{ value?: string }>(acmeId, {
        op: 'get',
        key,
      });
      if (value === undefined) throw new Error(`${key} is over 4 KiB`);
      return decodeRecord(Buffer.from(value, 'base64')) as Record<
        string,
        unknown
      >;
    };
    // A patch record carries the sizes of both sides and of its text in the
    // clear; the text, its view, version, revision and kind are sealed under
    // the file's path. src/app.ts changed between the versions, so its patch
    // holds text, which the scan above did not find.
    const sizes: number[] = [];
    for (const key of keys.filter((k) => k.includes('/patch/'))) {
      const record = await stored(key);
      expect(Object.keys(record).sort()).toEqual([
        'after',
        'before',
        'sealed',
        'size',
        'v',
      ]);
      sizes.push(record.size as number);
    }
    console.log(`[patches] text bytes of each: ${sizes.join(', ')}`);
    expect(sizes.some((size) => size > 0)).toBe(true);
    // Beside each patch, the bytes of text it serves, how many lines it
    // adds, deletes and holds, and the revisions it was built for, in the
    // clear, so a page can be cut into parts and say how much a version
    // changed without opening it. Line counts are in the clear in the
    // content facts below already.
    const served = keys.filter((k) => k.includes('/patch-size/'));
    expect(served).toHaveLength(sizes.length);
    for (const key of served) {
      expect(Object.keys(await stored(key)).sort()).toEqual([
        'additions',
        'bytes',
        'deletions',
        'lines',
        'previous',
        'revision',
        'v',
      ]);
    }
    // Content facts carry a file's path, content id, size, line count and
    // whether it is binary, in the clear.
    const facts = keys.filter((k) => k.includes('/content-facts/'));
    expect(facts.length).toBeGreaterThan(0);
    for (const key of facts) {
      expect(Object.keys(await stored(key)).sort()).toEqual([
        'binary',
        'contentId',
        'lines',
        'path',
        'size',
        'v',
      ]);
    }
  });

  test('the data key is stored only wrapped, and the wrap opens only for its own tenant and repository', async () => {
    const [key] = await probe<string[]>(acmeId, {
      op: 'list',
      prefix: `authority/key/${acmeId}/`,
    });
    if (key === undefined) throw new Error('no data key record');
    const stored = await probe<{ value: string }>(acmeId, { op: 'get', key });
    const { wrapped } = decodeRecord(Buffer.from(stored.value, 'base64')) as {
      wrapped: Uint8Array;
    };
    const root = LocalRootKey.fromBytes(Buffer.from(ROOT_KEY, 'hex'));
    const context = (tenant: string, repo: string) =>
      utf8(JSON.stringify(['thaddeus.authority.data-key.v1', tenant, repo, 1]));
    const dataKey = await root.unwrap(wrapped, context(acmeId, 'web'));
    expect(dataKey.length).toBe(32);
    keep('acme/web data key', dataKey);
    for (const orgId of [acmeId, globexId]) {
      expect((await find(orgId, forms(dataKey))).hits).toEqual([]);
    }
    const opens = (ctx: Uint8Array) =>
      root.unwrap(wrapped, ctx).then(
        () => 'opened',
        () => 'refused'
      );
    expect(await opens(context(globexId, 'web'))).toBe('refused');
    expect(await opens(context(acmeId, 'api'))).toBe('refused');
  });

  test('Postgres holds no file text and no unwrapped key', async () => {
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      const rows = await sql<
        { user_id: string; did: string; wrapped: Uint8Array }[]
      >`
        select user_id, did, wrapped from web_key`;
      expect(rows.length).toBeGreaterThanOrEqual(3);
      const root = LocalRootKey.fromBytes(Buffer.from(ROOT_KEY, 'hex'));
      for (const row of rows) {
        const seed = await root.unwrap(
          new Uint8Array(row.wrapped),
          utf8(`thaddeus.hub.web-key.v1\0${row.user_id}`)
        );
        expect(Identity.fromSeed(seed).did).toBe(row.did);
        keep(`web key seed of ${row.user_id}`, seed);
      }
    } finally {
      await sql.end();
    }
    for (const token of await tokensInPostgres())
      keep(`session credential ${token.slice(-8)}`, token);
    const dump = utf8(await dumpPostgres());
    const labels = [...secrets.keys()].filter(
      (l) =>
        l.startsWith('file text') ||
        l.startsWith('web key seed') ||
        l.endsWith('data key') ||
        l.startsWith('HUB_')
    );
    expect(leaked(dump, labels)).toEqual([]);
  });

  test('a usage meter holds counts per user, key and route group, and no path, file name or file text', async () => {
    const bobId = await userIdOf(dev, 'bob@hub.test');
    const before = await meter(dev, `user|${bobId}`, 'report');
    // Bob reads two files inside the grant, by API and by page, and the
    // tree that lists every file Bob may see.
    for (const path of [
      `/api/raw/${acme}/web/src/app.ts`,
      `/api/raw/${acme}/web/src/big.ts`,
      `/api/tree/${acme}/web`,
      `/${acme}/web/tree/src/app.ts`,
    ]) {
      const res = await bob.fetch(path);
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }
    await settled(async () => {
      const now = await meter(dev, `user|${bobId}`, 'report');
      const requests = (r: typeof now) =>
        r.rows.reduce((n, row) => n + row.requests, 0);
      return requests(now) >= requests(before) + 4 ? now : undefined;
    });
    const files = ['src/app.ts', 'src/big.ts', 'secrets/prod.env', 'README.md'];
    const needles = [
      ...files,
      ...files.map((f) => f.split('/').at(-1) ?? f),
      ...Object.values(MARK),
    ].flatMap((n) => forms(utf8(n)).map((form) => ({ n, form })));
    for (const [name, holds] of [
      [`org|${acmeId}`, `user:${bobId}`],
      [`user|${bobId}`, `org:${acmeId}`],
    ] as const) {
      const lines = await meter<string[]>(dev, name, 'testDump');
      const stored = utf8(lines.join('\n'));
      console.log(
        `[meter ${name.split('|')[0]}] ${lines.length} stored rows searched for ${needles.length} needles`
      );
      // The dump reads what the meter holds: the payer of Bob's reads.
      expect(lines.some((l) => l.startsWith('transfer '))).toBe(true);
      expect(contains(stored, utf8(holds))).toBe(true);
      expect(
        needles.filter(({ form }) => contains(stored, form)).map((x) => x.n)
      ).toEqual([]);
    }
  });
});

describe('what a leaked database gives away', () => {
  // Better Auth's cookie is the session token, a dot and the base64
  // HMAC-SHA256 of the token under HUB_AUTH_SECRET.
  async function cookieFor(token: string, secret: string): Promise<string> {
    const key = await crypto.subtle.importKey(
      'raw',
      utf8(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const mac = await crypto.subtle.sign('HMAC', key, utf8(token));
    return encodeURIComponent(
      `${token}.${Buffer.from(mac).toString('base64')}`
    );
  }

  test('a session token read from Postgres is no cookie without HUB_AUTH_SECRET', async () => {
    const token = (await sessionOf(alice))?.session.token ?? '';
    expect(token).not.toBe('');
    const me = async (value: string) =>
      (
        await fetch(`${dev.base}/api/me`, {
          headers: { cookie: `__Host-thadhub.session=${value}` },
        })
      ).status;
    const answers = {
      bare: await me(token),
      wrongSecret: await me(await cookieFor(token, randomHex(32))),
      // The operator's position: the database and the secret together.
      realSecret: await me(await cookieFor(token, AUTH_SECRET)),
    };
    console.log(`[cookie from a database token] ${JSON.stringify(answers)}`);
    expect(answers).toEqual({ bare: 401, wrongSecret: 401, realSecret: 200 });
  });
});

describe('HTTP caches', () => {
  test('every response with private data forbids caching it', async () => {
    const urls = [
      `/api/raw/${acme}/web/src/app.ts`,
      `/api/tree/${acme}/web`,
      `/api/versions/${acme}/web`,
      `/api/changes/${acme}/web/2`,
      '/api/me',
      '/api/sessions',
      '/api/keys',
      '/api/orgs',
      `/api/orgs/${acme}/members`,
      '/api/auth/get-session',
      '/',
      `/${acme}/web`,
      `/${acme}/web/tree/src/app.ts`,
      `/${acme}/web/changes`,
      `/${acme}/web/changes/2`,
      `/${acme}/web/settings`,
      `/${acme}/settings/members`,
      `/${acme}/settings/general`,
      '/settings/sessions',
      '/settings/keys',
    ];
    const wrong: string[] = [];
    for (const url of urls) {
      const res = await alice.fetch(url);
      await res.arrayBuffer();
      const cache = res.headers.get('cache-control') ?? '(none)';
      if (res.status >= 400 || !/\bno-store\b/.test(cache))
        wrong.push(`${url} ${res.status} cache-control: ${cache}`);
    }
    expect(wrong).toEqual([]);
    // The refusal of a write from another site gets the same policy.
    const refused = await alice.fetch('/api/logout', {
      method: 'POST',
      origin: 'https://evil.test',
    });
    expect([refused.status, refused.headers.get('cache-control')]).toEqual([
      403,
      'private, no-store',
    ]);
  });

  test('R2 object names and metadata carry no path, file name or type', async () => {
    const objects = await probe<
      {
        key: string;
        customMetadata: Record<string, string>;
        httpMetadata: Record<string, unknown>;
      }[]
    >(acmeId, { op: 'objects' });
    const mine = objects.filter((o) => o.key.startsWith(`${acmeId}/`));
    expect(mine.length).toBeGreaterThan(0);
    for (const o of mine) {
      expect(o.key).toMatch(new RegExp(`^${acmeId}/[0-9a-f-]{36}$`));
      expect(o.customMetadata).toEqual({});
      expect(o.httpMetadata).toEqual({});
    }
  });
});

describe('errors', () => {
  test('a refusal names a code and never repeats the credential it refused', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const token = await hub.issue(
      { org: acme, tenant: await tenantIdOf(dev, acme), repo: 'web' },
      service
    );
    keep('machine credential (acme)', token);
    const send = async (holder: Identity, useToken: string) => {
      const path = `/api/trusted/${acme}/web/migrate/status`;
      const body = new Uint8Array();
      const action: Action = {
        scope: 'read',
        tenant: acmeId,
        repo: 'web',
        paths: ['**'],
        digest: await requestDigest('POST', path, body),
      };
      const proof = proveAction(holder, useToken, action);
      const res = await fetch(`${dev.base}${path}`, {
        method: 'POST',
        headers: {
          'x-thaddeus-token': useToken,
          'x-thaddeus-proof': base64url(utf8(JSON.stringify(proof))),
        },
        body,
      });
      return { status: res.status, body: await res.text() };
    };
    const forged = `thc1.${token.split('.')[1]}.${'A'.repeat(86)}`;
    const answers = [
      await send(Identity.create(), token),
      await send(aliceKey, forged),
      await send(aliceKey, 'thc1.not-a-token'),
    ];
    console.log(
      `[refusals] ${answers.map((a) => `${a.status} ${a.body}`).join(' | ')}`
    );
    for (const a of answers) {
      expect(a.status).toBeGreaterThanOrEqual(400);
      expect(a.body).not.toContain(token.split('.')[1] ?? token);
      expect(a.body).not.toContain(token.split('.')[2] ?? token);
      expect(JSON.parse(a.body)).toHaveProperty('error');
    }
  });

  test('an unexpected database error is logged by its SQL, without the values bound to it', () => {
    const secret = `session-token-${randomHex(8)}`;
    const failed = Object.assign(
      new Error(
        `Failed query: select * from session where token = $1\nparams: ${secret}`
      ),
      { query: 'select * from session where token = $1', params: [secret] }
    );
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) =>
      lines.push(args.map(String).join(' '));
    try {
      logUnexpected('a test', new Error('outer', { cause: failed }));
    } finally {
      console.error = original;
    }
    expect(lines.join('\n')).toContain(
      'failed query: select * from session where token = $1'
    );
    expect(lines.join('\n')).not.toContain(secret);
  });
});

describe('after a runtime restart and an eviction', () => {
  test('revocations stay in force and the application still serves', async () => {
    // Bob signs out; the credential his session held is revoked with it.
    const sql = postgres(dev.postgres.url, { max: 1 });
    const bobId = await userIdOf(dev, 'bob@hub.test');
    let bobToken = '';
    try {
      const rows = await sql<{ token: string }[]>`
        select c.token from session_credential c join session s on s.id = c.session_id
        where s.user_id = ${bobId} and c.org = ${acmeId}`;
      bobToken = rows[0]?.token ?? '';
    } finally {
      await sql.end();
    }
    expect(bobToken.startsWith('thc1.')).toBe(true);
    keep('bob session credential', bobToken);
    expect((await bob.fetch('/api/logout', { method: 'POST' })).status).toBe(
      204
    );
    const replay = async () =>
      (
        await fetch(`${dev.base}/__test/replay/${acmeId}`, {
          method: 'POST',
          body: JSON.stringify({
            userId: bobId,
            token: bobToken,
            action: { scope: 'read', repo: 'web', paths: ['src/app.ts'] },
          }),
        })
      ).json<Outcome>();
    expect(codeOf(await replay())).toBe('revoked');

    await dev.restart();
    await evict(dev, acmeId);

    expect(codeOf(await replay())).toBe('revoked');
    // The revoked worker and the agent session it issued, with fresh proofs.
    expect(revokedHolders.length).toBe(2);
    for (const { label, holder, token } of revokedHolders) {
      expect([
        label,
        codeOf(await readAs(holder, token, 'src/app.ts')),
      ]).toEqual([label, 'revoked']);
    }
    // The revoked worker is still a member, so revocation, not removal, is
    // what refuses it.
    const worker = revokedHolders.find((h) => h.label === 'worker');
    const members = (await policyOf(dev, acme)).members;
    expect(
      members.some(
        (m) => m.kind === 'worker' && m.subject === worker?.holder.did
      )
    ).toBe(true);
    const page = await alice.fetch(`/api/raw/${acme}/web/src/app.ts`);
    expect(await page.text()).toContain(MARK.src);
    expect((await bob.fetch(`/api/raw/${acme}/web/src/app.ts`)).status).toBe(
      401
    );
  }, 600_000);
});

describe('at the end, every secret the run handled', () => {
  test('is in no row or object of either tenant', async () => {
    for (const token of await tokensInPostgres())
      keep(`session credential ${token.slice(-8)}`, token);
    const labels = [...secrets.keys()];
    const needles = labels.flatMap((label) =>
      forms(secrets.get(label) ?? new Uint8Array()).map((form) => ({
        label,
        form,
      }))
    );
    for (const [org, orgId] of [
      [acme, acmeId],
      [globex, globexId],
    ] as const) {
      const found = await find(
        orgId,
        needles.map((n) => n.form)
      );
      const hits = [
        ...new Set(
          found.hits.map((h) => `${needles[h.needle]?.label} at ${h.at}`)
        ),
      ];
      console.log(
        `[storage ${org.split('-')[0]}, at the end] ${found.rows} rows and ${found.objects} R2 objects searched for ${labels.length} secrets, ${hits.length} hits`
      );
      expect(hits).toEqual([]);
    }
  });

  test('is not in the server log', () => {
    const log = readFileSync(dev.log);
    console.log(
      `[logs] ${log.length} bytes searched for ${secrets.size} secrets in ${secrets.size * 8} forms`
    );
    expect(leaked(log)).toEqual([]);
  });
});
