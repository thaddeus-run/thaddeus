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
import {
  call,
  codeOf,
  evict,
  type Outcome,
  probe as probeIn,
  value,
} from './support/trusted';
import { meter, settled } from './support/usage';

// THA-91: the trusted-host boundary, checked against a running ThadHub.
setDefaultTimeout(120_000);

const NOT_FOUND = '{"error":"not_found"}';
const HOUR = 60 * 60 * 1000;
const acme = `acme-${crypto.randomUUID().slice(0, 6)}`;
const globex = `globex-${crypto.randomUUID().slice(0, 6)}`;
let acmeId = '';
let globexId = '';
const ROOT_KEY = randomHex(32);
const SERVICE_SEED = randomHex(32);
const AUTH_SECRET = randomHex(32);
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

const secrets = new Map<string, Uint8Array>();
const revokedHolders: { label: string; holder: Identity; token: string }[] = [];
const utf8 = (text: string) => new TextEncoder().encode(text);
const keep = (label: string, val: string | Uint8Array): void => {
  secrets.set(label, typeof val === 'string' ? utf8(val) : val);
};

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

  carol = await signInByMagicLink(dev.base, 'carol@hub.test');
  expect((await createOrg(carol, globex)).status).toBe(201);
  globexId = await tenantIdOf(dev, globex);
  carolKey = Identity.create();
  await linkKeyByHook(dev, 'carol@hub.test', carolKey.did);
  await migrateRepo(dev, carolKey, globex, 'api', [
    { 'src/main.ts': `export const mark = '${MARK.globex}';\n` },
  ]);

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

interface Found {
  readonly rows: number;
  readonly objects: number;
  readonly hits: { at: string; needle: number }[];
}

const probe = <T>(name: string, body: Record<string, unknown>): Promise<T> =>
  probeIn(dev, name, body) as Promise<T>;

function find(name: string, needles: Uint8Array[]): Promise<Found> {
  return probe<Found>(name, {
    op: 'find',
    needles: needles.map((n) => {
      let binary = '';
      for (const byte of n) binary += String.fromCharCode(byte);
      return btoa(binary);
    }),
  });
}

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

const contains = (haystack: Uint8Array, needle: Uint8Array): boolean =>
  Buffer.from(haystack.buffer, haystack.byteOffset, haystack.length).indexOf(
    Buffer.from(needle.buffer, needle.byteOffset, needle.length)
  ) !== -1;

const leaked = (haystack: Uint8Array, labels = [...secrets.keys()]): string[] =>
  labels.filter((l) =>
    forms(secrets.get(l) ?? new Uint8Array()).some((f) => contains(haystack, f))
  );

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

const signed = (holder: Identity, token: string, action: Action) => ({
  token,
  action,
  proof: proveAction(holder, token, action),
});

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

const textOf = (outcome: Outcome<{ $u8: string }>): string =>
  new TextDecoder().decode(
    Uint8Array.from(atob(value(outcome).$u8), (c) => c.charCodeAt(0))
  );

function migrationSteps(): { live: Record<string, Scope>; retired: string[] } {
  const src = readFileSync(
    join(import.meta.dir, '../src/server/machine.ts'),
    'utf8'
  );
  const live = /const STEPS: Record<string, Scope> = \{([^}]*)\}/.exec(
    src
  )?.[1];
  const retired = /const RETIRED_STEPS = new Set\(\[([^\]]*)\]\)/.exec(
    src
  )?.[1];
  if (live === undefined || retired === undefined) {
    throw new Error(
      'src/server/machine.ts no longer declares STEPS and RETIRED_STEPS'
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

function framed(header: unknown, tail = new Uint8Array()): Uint8Array {
  const head = encodeRecord(header);
  const out = new Uint8Array(4 + head.byteLength + tail.byteLength);
  new DataView(out.buffer).setUint32(0, head.byteLength);
  out.set(head, 4);
  out.set(tail, 4 + head.byteLength);
  return out;
}

const targetOf = (org: string, repo: string): HubTarget => ({
  org,
  tenant: org === acme ? acmeId : globexId,
  repo,
});

async function wellFormed(hub: HubClient, token: string, step: string) {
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

const stepAnswer = (
  hub: HubClient,
  [org, repo]: readonly [string, string],
  token: string,
  step: string,
  scope: Scope,
  req: { body?: Uint8Array; query?: Record<string, string> } = {}
): Promise<string> =>
  hub.step(targetOf(org, repo), token, step, scope, req.body, req.query).then(
    () => 'ok',
    (e: unknown) =>
      `${(e as { status: number; code: string }).status} ${(e as { code: string }).code}`
  );

describe('THA-91 trusted-host boundary', () => {
  test('authorized reads work within grant while another tenant gets 404, changes nothing, and foreign credentials fail', async () => {
    expect(
      await (await alice.fetch(`/api/raw/${acme}/web/src/app.ts`)).text()
    ).toContain(MARK.src);
    expect(
      await (await alice.fetch(`/${acme}/web/tree/src/app.ts`)).text()
    ).toContain(MARK.src);
    expect(
      await (await bob.fetch(`/api/raw/${acme}/web/src/app.ts`)).text()
    ).toContain(MARK.src);
    const bobDenied = await bob.fetch(`/api/raw/${acme}/web/secrets/prod.env`);
    expect([bobDenied.status, await bobDenied.text()]).toEqual([
      404,
      NOT_FOUND,
    ]);

    // Cross-tenant reads return shared 404 and leak no file text.
    const wrong: string[] = [];
    for (const url of [
      `/api/tree/${acme}/web`,
      `/api/versions/${acme}/web`,
      `/api/changes/${acme}/web/1`,
      `/api/changes/${acme}/web/2`,
      `/api/raw/${acme}/web/src/app.ts`,
      `/api/raw/${acme}/web/src/big.ts`,
      `/api/raw/${acme}/web/secrets/prod.env`,
    ]) {
      const res = await carol.fetch(url);
      const body = await res.text();
      if (res.status !== 404 || body !== NOT_FOUND)
        wrong.push(`${url} ${res.status}`);
    }
    for (const url of [
      `/${acme}/web`,
      `/${acme}/web/tree/src/app.ts`,
      `/${acme}/web/changes`,
      `/${acme}/web/changes/2`,
      `/${acme}/web/settings`,
      `/${acme}/settings/members`,
      `/${acme}/settings/general`,
    ]) {
      const res = await carol.follow(url);
      const html = await res.text();
      const shown = Object.values(MARK).filter((m) => html.includes(m));
      if (res.status !== 404 || shown.length > 0)
        wrong.push(`${url} ${res.status} ${shown.join(',')}`);
    }
    expect(wrong).toEqual([]);

    // Cross-tenant mutations change nothing.
    const before = await policyOf(dev, acme);
    const aliceId = await userIdOf(dev, 'alice@hub.test');
    const aliceSession = (await sessionOf(alice))?.session.id ?? '';
    for (const [method, url, body] of [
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
    ] as const) {
      const res =
        body === undefined
          ? await carol.fetch(url, { method })
          : await carol.json(url, body);
      expect([403, 404]).toContain(res.status);
    }
    expect((await policyOf(dev, acme)).version).toBe(before.version);

    // Foreign tenant credential is rejected at acme's DO and HTTP route.
    const carolHub = new HubClient(dev.base, carolKey);
    const token = await carolHub.issue(targetOf(globex, 'api'), service);
    keep('machine credential (globex)', token);
    expect(
      codeOf(
        await call(
          dev,
          acmeId,
          'read',
          signed(carolKey, token, {
            scope: 'read',
            tenant: acmeId,
            repo: 'web',
            paths: ['src/app.ts'],
          }),
          'main',
          'src/app.ts'
        )
      )
    ).toBe('wrong_tenant');
    expect(
      codeOf(
        await call(
          dev,
          acmeId,
          'tree',
          signed(carolKey, token, {
            scope: 'read',
            tenant: globexId,
            repo: 'api',
            paths: ['**'],
          }),
          'main'
        )
      )
    ).toBe('wrong_tenant');
    expect(
      await stepAnswer(carolHub, [acme, 'web'], token, 'status', 'read')
    ).toBe('403 wrong_tenant');
  });

  test('every API route requires auth, retired steps return 410, and malformed bodies/evidence return 400 cleanly', async () => {
    const ROUTES: Record<
      string,
      { method: string; path: () => string; status: number }[]
    > = {
      'auth/$.ts': [
        { method: 'GET', path: () => '/api/auth/get-session', status: 200 },
      ],
      'changes/$org/$repo/$version.ts': [
        {
          method: 'GET',
          path: () => `/api/changes/${acme}/web/2`,
          status: 401,
        },
      ],
      'delivery/$org/$repo/authorize.ts': [
        {
          method: 'POST',
          path: () => `/api/delivery/${acme}/web/authorize`,
          status: 401,
        },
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
      'keys/index.ts': [
        { method: 'GET', path: () => '/api/keys', status: 401 },
      ],
      'logout.ts': [{ method: 'POST', path: () => '/api/logout', status: 401 }],
      'me.ts': [{ method: 'GET', path: () => '/api/me', status: 401 }],
      'orgs/$org/members.$userId.remove.ts': [
        {
          method: 'POST',
          path: () => `/api/orgs/${acme}/members/someone/remove`,
          status: 401,
        },
      ],
      'orgs/$org/agents.ts': [
        { method: 'GET', path: () => `/api/orgs/${acme}/agents`, status: 401 },
        { method: 'POST', path: () => `/api/orgs/${acme}/agents`, status: 401 },
      ],
      'orgs/$org/members.ts': [
        { method: 'GET', path: () => `/api/orgs/${acme}/members`, status: 401 },
        {
          method: 'POST',
          path: () => `/api/orgs/${acme}/members`,
          status: 401,
        },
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
      'releases/$org/$repo.ts': [
        { method: 'GET', path: () => `/api/releases/${acme}/web`, status: 401 },
        {
          method: 'POST',
          path: () => `/api/releases/${acme}/web`,
          status: 401,
        },
      ],
      'search/$org/$repo.ts': [
        { method: 'POST', path: () => `/api/search/${acme}/web`, status: 401 },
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
      'trusted/$org/$repo/delivery/authorize.ts': [
        {
          method: 'POST',
          path: () => `/api/trusted/${acme}/web/delivery/authorize`,
          status: 400,
        },
      ],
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
      'trusted/$org/$repo/releases.ts': [
        {
          method: 'POST',
          path: () => `/api/trusted/${acme}/web/releases`,
          status: 401,
        },
      ],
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
        {
          method: 'POST',
          path: () => `/api/trusted/${acme}/issue`,
          status: 400,
        },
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
      'trusted/delivery/$version/manifest.ts': [
        {
          method: 'POST',
          path: () => '/api/trusted/delivery/v1/manifest',
          status: 401,
        },
      ],
      'trusted/delivery/$version/objects.ts': [
        {
          method: 'POST',
          path: () => '/api/trusted/delivery/v1/objects',
          status: 401,
        },
      ],
      'versions/$org/$repo.ts': [
        { method: 'GET', path: () => `/api/versions/${acme}/web`, status: 401 },
      ],
      'why/$org/$repo/$version.ts': [
        { method: 'GET', path: () => `/api/why/${acme}/web/2`, status: 401 },
      ],
      'workspaces/$org/$repo.ts': [
        {
          method: 'POST',
          path: () => `/api/workspaces/${acme}/web`,
          status: 401,
        },
        {
          method: 'GET',
          path: () => `/api/workspaces/${acme}/web`,
          status: 401,
        },
      ],
    };
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const apiDir = join(import.meta.dir, '../src/routes/api');
    expect(
      walk(apiDir)
        .map((f) => relative(apiDir, f))
        .sort()
    ).toEqual(Object.keys(ROUTES).sort());
    expect(Object.keys(STEPS.live)).toContain('status');
    expect(STEPS.retired).toEqual(['begin', 'put']);

    const anon = new CookieJar(dev.base);
    const wrong: string[] = [];
    for (const [file, calls] of Object.entries(ROUTES)) {
      for (const c of calls) {
        const res = await anon.fetch(c.path(), {
          keepalive: false,
          method: c.method,
          ...(c.method === 'POST'
            ? { headers: { 'content-type': 'application/json' }, body: '{}' }
            : {}),
        });
        const body = await res.text();
        if (
          res.status !== c.status ||
          Object.values(MARK).some((m) => body.includes(m))
        ) {
          wrong.push(`${file} ${c.method} ${res.status}`);
        }
        if (c.path().includes('get-session')) expect(body).toBe('null');
      }
    }
    expect(wrong).toEqual([]);

    // Empty/null JSON & store records refuse with 400.
    const rec = (v: unknown) => JSON.stringify({ v: 'tplv1', d: v });
    for (const [path, body] of [
      [`/api/trusted/${acme}/issue`, rec(null)],
      [`/api/trusted/${acme}/issue`, rec({ request: null, proof: {} })],
      [`/api/trusted/${acme}/revoke`, rec(null)],
      [
        `/api/trusted/${acme}/revoke`,
        rec({
          request: { service, tenant: acmeId, actor: aliceKey.did },
          proof: { timestamp: 0, nonce: 'n', signature: '' },
        }),
      ],
      [`/api/trusted/${acme}/web/migrate/prepare`, 'null'],
      ['/api/hub/link/start', 'null'],
      ['/api/hub/link/complete', 'null'],
    ] as const) {
      const res = await fetch(`${dev.base}${path}`, {
        method: 'POST',
        keepalive: false,
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/^\{"error"/);
    }

    // Retired steps 410 + malformed step bodies 400.
    const hub = new HubClient(dev.base, aliceKey);
    const token = await hub.issue(targetOf(acme, 'web'), service);
    keep('machine credential (acme, bodies)', token);
    for (const step of STEPS.retired) {
      const unsigned = await fetch(
        `${dev.base}/api/trusted/${acme}/web/migrate/${step}`,
        {
          method: 'POST',
          keepalive: false,
          body: new Uint8Array(encodeRecord({ step })),
        }
      );
      expect([unsigned.status, unsigned.headers.get('cache-control')]).toEqual([
        410,
        'private, no-store',
      ]);
      expect(await stepAnswer(hub, [acme, 'web'], token, step, 'edit')).toBe(
        '410 cli_too_old'
      );
    }

    const trailing = utf8('bytes after the end');
    const lim = { limit: '1' };
    for (const [step, body, query] of [
      ['open', new Uint8Array()],
      ['open', encodeRecord({ consent: 5 })],
      ['evidence', new Uint8Array([0, 0, 1, 0, 1, 2])],
      ['evidence', framed([{ kind: 'object', record: { ciphertext: 64 } }])],
      ['evidence', framed([], trailing)],
      ['upload', framed([{ path: 'a', contentId: 'b', length: 64 }])],
      ['upload', framed([], trailing)],
      ['patches', encodeRecord({ read: { action: null, proof: {} } }), lim],
      ['cutover', encodeRecord({ latest: 'main' })],
    ] as [string, Uint8Array, Record<string, string>?][]) {
      expect(
        await stepAnswer(hub, [acme, 'web'], token, step, STEPS.live[step], {
          body,
          query,
        })
      ).toBe('400 malformed');
    }

    // Open migration refuses malformed evidence records with 400 and stores none.
    const halfSrc = await sourceRepo(carolKey, 'src/half', [
      { 'notes.txt': 'n\n' },
    ]);
    const carolHub = new HubClient(dev.base, carolKey);
    const halfSvc = await carolHub.prepare(targetOf(globex, 'half'), {
      server: halfSrc.url,
      repo: 'src/half',
    });
    const halfTok = await carolHub.issue(targetOf(globex, 'half'), halfSvc);
    keep('machine credential (globex/half)', halfTok);
    const mig = carolHub.migration(targetOf(globex, 'half'), halfTok, halfSvc);
    const read = await readSource(halfSrc, carolKey, 'src/half');
    const consent = read.consent(carolKey, {
      service: halfSvc,
      tenant: globexId,
      repo: 'half',
    });
    await migrateSteps(mig, read, carolKey, consent, { stop: 'open' });
    for (const bad of [
      [null],
      [{ kind: 'op', key: 'k' }],
      [{ kind: 'nonsense', key: 'k', record: {} }],
      [{ kind: 'object', key: 'k', record: { ciphertext: 0 } }],
    ]) {
      expect(
        await stepAnswer(
          carolHub,
          [globex, 'half'],
          halfTok,
          'evidence',
          'edit',
          { body: framed(bad) }
        )
      ).toMatch(/^400 [a-z_]+$/);
    }
    expect((await mig.open(consent)).received).toBe(0);
    expect((await mig.rollback()).state).toBe('rolled_back');
  });

  test('compromised worker stays inside grant, cannot widen or replay, and revocation cascades to agent sessions', async () => {
    const reader = Identity.create();
    const runner = Identity.create();
    const outsider = Identity.create();
    const agent = Identity.create();
    const thief = Identity.create();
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
    const readerTok = (
      await issueOver(acme, reader, { kind: 'worker', grants: [READ_SRC] })
    ).token;
    const runnerTok = (
      await issueOver(acme, runner, {
        kind: 'worker',
        grants: [{ repo: 'web', scopes: ['execute'], paths: ['**'] }],
      })
    ).token;
    const outsiderTok = (
      await issueOver(globex, outsider, {
        kind: 'worker',
        grants: [{ repo: 'api', scopes: ['read'], paths: ['**'] }],
      })
    ).token;
    keep('worker credential (reader)', readerTok);
    keep('worker credential (runner)', runnerTok);
    keep('worker credential (outsider)', outsiderTok);

    // Allowed reads succeed; outside path, non-read worker, outsider worker, stolen token, and replay fail.
    expect(textOf(await readAs(reader, readerTok, 'src/app.ts'))).toContain(
      MARK.src
    );
    expect(textOf(await readAs(reader, readerTok, 'src/big.ts'))).toContain(
      MARK.big
    );
    expect(codeOf(await readAs(reader, readerTok, 'secrets/prod.env'))).toBe(
      'scope_denied'
    );
    expect(codeOf(await readAs(runner, runnerTok, 'src/app.ts'))).toBe(
      'scope_denied'
    );
    expect(codeOf(await readAs(outsider, outsiderTok, 'src/app.ts'))).toBe(
      'wrong_tenant'
    );
    expect(
      (await issueOver(acme, outsider, { kind: 'worker', grants: [READ_SRC] }))
        .code
    ).toBe('not_a_member');
    expect(codeOf(await readAs(thief, readerTok, 'src/app.ts'))).toBe(
      'bad_proof'
    );

    const captured = signed(reader, readerTok, {
      scope: 'read',
      tenant: acmeId,
      repo: 'web',
      paths: ['src/app.ts'],
    });
    expect(
      codeOf(await call(dev, acmeId, 'read', captured, 'main', 'src/app.ts'))
    ).toBe('ok');
    expect(
      codeOf(await call(dev, acmeId, 'read', captured, 'main', 'src/app.ts'))
    ).toBe('replayed');

    // Every live migration step refuses a read-only worker.
    const readerHub = new HubClient(dev.base, reader);
    for (const [step, scope] of Object.entries(STEPS.live)) {
      const req = await wellFormed(readerHub, readerTok, step);
      expect(
        await stepAnswer(readerHub, [acme, 'web'], readerTok, step, scope, req)
      ).toBe('403 scope_denied');
    }

    // Worker cannot widen paths, scopes, repo, ttl, kind, policy, or revoke others.
    const widenings = [
      (
        await issueOver(acme, reader, {
          kind: 'worker',
          grants: [{ repo: 'web', scopes: ['read'], paths: ['**'] }],
        })
      ).code,
      (
        await issueOver(acme, reader, {
          kind: 'worker',
          grants: [
            { repo: 'web', scopes: ['read', 'edit'], paths: ['src/**'] },
          ],
        })
      ).code,
      (
        await issueOver(acme, reader, {
          kind: 'worker',
          grants: [{ repo: 'other', scopes: ['read'], paths: ['**'] }],
        })
      ).code,
      (
        await issueOver(acme, reader, {
          kind: 'worker',
          grants: [READ_SRC],
          ttlMs: 2 * HOUR,
        })
      ).code,
      (await issueOver(acme, reader, { kind: 'human', grants: [READ_SRC] }))
        .code,
    ];
    for (const c of widenings) expect(c).not.toBe('ok');
    const curPol = await policyOf(dev, acme);
    const badCh = {
      service,
      tenant: acmeId,
      admin: reader.did,
      expectedVersion: curPol.version,
      policy: {
        admins: [...curPol.admins, reader.did],
        members: curPol.members as PolicyBody['members'],
      },
    };
    expect(
      codeOf(
        await call(
          dev,
          acmeId,
          'changePolicy',
          badCh,
          proveChangePolicy(reader, badCh)
        )
      )
    ).not.toBe('ok');
    const badRev = {
      service,
      tenant: acmeId,
      actor: reader.did,
      target: { did: aliceKey.did },
    };
    expect(
      codeOf(
        await call(dev, acmeId, 'revoke', badRev, proveRevoke(reader, badRev))
      )
    ).not.toBe('ok');

    // Agent session stays inside worker grant; revoking worker cascades to agent.
    expect(
      (
        await issueOver(acme, reader, {
          subject: agent.did,
          kind: 'agent',
          grants: [{ repo: 'web', scopes: ['read'], paths: ['**'] }],
        })
      ).code
    ).not.toBe('ok');
    const agentSess = await issueOver(acme, reader, {
      subject: agent.did,
      kind: 'agent',
      grants: [READ_SRC],
    });
    expect(agentSess.code).toBe('ok');
    keep('agent credential', agentSess.token);
    expect(
      textOf(await readAs(agent, agentSess.token, 'src/app.ts'))
    ).toContain(MARK.src);
    expect(
      codeOf(await readAs(agent, agentSess.token, 'secrets/prod.env'))
    ).toBe('scope_denied');

    const revWorker = {
      service,
      tenant: acmeId,
      actor: aliceKey.did,
      target: { did: reader.did },
    };
    value(
      await call(
        dev,
        acmeId,
        'revoke',
        revWorker,
        proveRevoke(aliceKey, revWorker)
      )
    );
    expect(codeOf(await readAs(reader, readerTok, 'src/app.ts'))).toBe(
      'revoked'
    );
    expect(codeOf(await readAs(agent, agentSess.token, 'src/app.ts'))).toBe(
      'revoked'
    );
    revokedHolders.push(
      { label: 'worker', holder: reader, token: readerTok },
      { label: 'agent session', holder: agent, token: agentSess.token }
    );
  });

  test('storage, wrapped data keys, Postgres, and usage meters keep plaintext, seeds, and paths/secrets sealed', async () => {
    const marks = Object.values(MARK).flatMap((m) => forms(utf8(m)));
    for (const [orgId, path] of [
      [acmeId, 'src/app.ts'],
      [globexId, 'src/main.ts'],
    ] as const) {
      const found = await find(orgId, marks);
      expect(found.rows).toBeGreaterThan(10);
      expect(found.objects).toBeGreaterThan(0);
      expect(found.hits).toEqual([]);
      expect((await find(orgId, [utf8(path)])).hits.length).toBeGreaterThan(0);
    }

    // Bounded migration record shapes: patches only carry sealed text.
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
    for (const kind of [
      '/content/',
      '/content-facts/',
      '/patch/',
      '/patch-size/',
      '/evidence/',
      '/received/',
      '/summary/',
    ]) {
      expect(keys.some((k) => k.includes(kind))).toBe(true);
    }
    const stored = async (key: string) =>
      decodeRecord(
        Buffer.from(
          (await probe<{ value: string }>(acmeId, { op: 'get', key })).value,
          'base64'
        )
      ) as Record<string, unknown>;
    const patchKeys = keys.filter((k) => k.includes('/patch/'));
    for (const k of patchKeys) {
      expect(Object.keys(await stored(k)).sort()).toEqual([
        'after',
        'before',
        'sealed',
        'size',
        'v',
      ]);
    }
    for (const k of keys.filter((k) => k.includes('/patch-size/'))) {
      expect(Object.keys(await stored(k)).sort()).toEqual([
        'additions',
        'bytes',
        'deletions',
        'lines',
        'previous',
        'revision',
        'v',
      ]);
    }
    for (const k of keys.filter((k) => k.includes('/content-facts/'))) {
      expect(Object.keys(await stored(k)).sort()).toEqual([
        'binary',
        'contentId',
        'lines',
        'path',
        'size',
        'v',
      ]);
    }

    // Data key AAD binds to tenant + repo, and data key bytes never sit in storage.
    const [keyPath] = await probe<string[]>(acmeId, {
      op: 'list',
      prefix: `authority/key/${acmeId}/`,
    });
    const { wrapped } = await stored(keyPath);
    const root = LocalRootKey.fromBytes(Buffer.from(ROOT_KEY, 'hex'));
    const ctx = (t: string, r: string) =>
      utf8(JSON.stringify(['thaddeus.authority.data-key.v1', t, r, 1]));
    const dataKey = await root.unwrap(
      wrapped as Uint8Array,
      ctx(acmeId, 'web')
    );
    expect(dataKey.length).toBe(32);
    keep('acme/web data key', dataKey);
    for (const id of [acmeId, globexId])
      expect((await find(id, forms(dataKey))).hits).toEqual([]);
    for (const wrongCtx of [ctx(globexId, 'web'), ctx(acmeId, 'api')]) {
      const outcome = await root.unwrap(wrapped as Uint8Array, wrongCtx).then(
        () => 'ok',
        () => 'threw'
      );
      expect(outcome).toBe('threw');
    }

    // Postgres holds wrapped web keys and zero plaintext/seeds/keys.
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      const rows = await sql<
        { user_id: string; did: string; wrapped: Uint8Array }[]
      >`select user_id, did, wrapped from web_key`;
      expect(rows.length).toBeGreaterThanOrEqual(3);
      for (const r of rows) {
        const seed = await root.unwrap(
          new Uint8Array(r.wrapped),
          utf8(`thaddeus.hub.web-key.v1\0${r.user_id}`)
        );
        expect(Identity.fromSeed(seed).did).toBe(r.did);
        keep(`web key seed of ${r.user_id}`, seed);
      }
    } finally {
      await sql.end();
    }
    for (const tok of await tokensInPostgres())
      keep(`session credential ${tok.slice(-8)}`, tok);
    const pgDump = utf8(await dumpPostgres());
    const pgLabels = [...secrets.keys()].filter(
      (l) =>
        l.startsWith('file text') ||
        l.startsWith('web key seed') ||
        l.endsWith('data key') ||
        l.startsWith('HUB_')
    );
    expect(leaked(pgDump, pgLabels)).toEqual([]);

    // Usage meter holds counts without file paths or text.
    const bobId = await userIdOf(dev, 'bob@hub.test');
    const beforeMeter = await meter(dev, `user|${bobId}`, 'report');
    for (const p of [
      `/api/raw/${acme}/web/src/app.ts`,
      `/api/raw/${acme}/web/src/big.ts`,
      `/api/tree/${acme}/web`,
      `/${acme}/web/tree/src/app.ts`,
    ]) {
      const r = await bob.fetch(p);
      expect(r.status).toBe(200);
      await r.arrayBuffer();
    }
    await settled(async () => {
      const now = await meter(dev, `user|${bobId}`, 'report');
      const total = (r: typeof now) =>
        r.rows.reduce((n, row) => n + row.requests, 0);
      return total(now) >= total(beforeMeter) + 4 ? now : undefined;
    });
    const meterNeedles = [
      'src/app.ts',
      'src/big.ts',
      'secrets/prod.env',
      'README.md',
      'app.ts',
      'prod.env',
      ...Object.values(MARK),
    ].flatMap((n) => forms(utf8(n)).map((form) => ({ n, form })));
    for (const [name, holds] of [
      [`org|${acmeId}`, `user:${bobId}`],
      [`user|${bobId}`, `org:${acmeId}`],
    ] as const) {
      const lines = await meter<string[]>(dev, name, 'testDump');
      const buf = utf8(lines.join('\n'));
      expect(contains(buf, utf8(holds))).toBe(true);
      expect(
        meterNeedles.filter(({ form }) => contains(buf, form)).map((x) => x.n)
      ).toEqual([]);
    }
  });

  test('enforces cookie HMAC, Cache-Control no-store, opaque R2 keys, and redaction of credentials and SQL params', async () => {
    const token = (await sessionOf(alice))?.session.token ?? '';
    const cookieFor = async (t: string, secret: string) => {
      const key = await crypto.subtle.importKey(
        'raw',
        utf8(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const mac = await crypto.subtle.sign('HMAC', key, utf8(t));
      return encodeURIComponent(`${t}.${Buffer.from(mac).toString('base64')}`);
    };
    const me = async (val: string) =>
      (
        await fetch(`${dev.base}/api/me`, {
          headers: { cookie: `__Host-thadhub.session=${val}` },
        })
      ).status;
    expect({
      bare: await me(token),
      wrong: await me(await cookieFor(token, randomHex(32))),
      real: await me(await cookieFor(token, AUTH_SECRET)),
    }).toEqual({ bare: 401, wrong: 401, real: 200 });

    for (const url of [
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
      `/${acme}/web/changes/2`,
      '/settings/sessions',
    ]) {
      const res = await alice.fetch(url);
      await res.arrayBuffer();
      expect(res.status).toBeLessThan(400);
      expect(res.headers.get('cache-control') ?? '').toMatch(/\bno-store\b/);
    }
    const csrf = await alice.fetch('/api/logout', {
      method: 'POST',
      origin: 'https://evil.test',
    });
    expect([csrf.status, csrf.headers.get('cache-control')]).toEqual([
      403,
      'private, no-store',
    ]);
    const deliveryUnauth = await fetch(
      `${dev.base}/api/trusted/delivery/v1/manifest`,
      { method: 'POST' }
    );
    expect([
      deliveryUnauth.status,
      deliveryUnauth.headers.get('cache-control'),
      deliveryUnauth.headers.get('cdn-cache-control'),
    ]).toEqual([401, 'private, no-store', 'no-store']);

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

    // Refusals never echo credentials; unexpected SQL errors omit bound params.
    const machTok = await new HubClient(dev.base, aliceKey).issue(
      targetOf(acme, 'web'),
      service
    );
    keep('machine credential (acme)', machTok);
    const sendTok = async (holder: Identity, useTok: string) => {
      const path = `/api/trusted/${acme}/web/migrate/status`;
      const body = new Uint8Array();
      const action: Action = {
        scope: 'read',
        tenant: acmeId,
        repo: 'web',
        paths: ['**'],
        digest: await requestDigest('POST', path, body),
      };
      const r = await fetch(`${dev.base}${path}`, {
        method: 'POST',
        headers: {
          'x-thaddeus-token': useTok,
          'x-thaddeus-proof': base64url(
            utf8(JSON.stringify(proveAction(holder, useTok, action)))
          ),
        },
        body,
      });
      return { status: r.status, body: await r.text() };
    };
    for (const ans of [
      await sendTok(Identity.create(), machTok),
      await sendTok(
        aliceKey,
        `thc1.${machTok.split('.')[1]}.${'A'.repeat(86)}`
      ),
      await sendTok(aliceKey, 'thc1.not-a-token'),
    ]) {
      expect(ans.status).toBeGreaterThanOrEqual(400);
      expect(ans.body).not.toContain(machTok.split('.')[1]);
      expect(ans.body).not.toContain(machTok.split('.')[2]);
      expect(JSON.parse(ans.body)).toHaveProperty('error');
    }

    const secretParam = `session-token-${randomHex(8)}`;
    const failed = Object.assign(
      new Error(
        `Failed query: select * from session where token = $1\nparams: ${secretParam}`
      ),
      {
        query: 'select * from session where token = $1',
        params: [secretParam],
      }
    );
    const logged: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) =>
      logged.push(args.map(String).join(' '));
    try {
      logUnexpected('a test', new Error('outer', { cause: failed }));
    } finally {
      console.error = origErr;
    }
    expect(logged.join('\n')).toContain(
      'failed query: select * from session where token = $1'
    );
    expect(logged.join('\n')).not.toContain(secretParam);
  });

  test('revocations survive restart and eviction, and zero handled secrets appear in storage or server logs', async () => {
    const bobId = await userIdOf(dev, 'bob@hub.test');
    const sql = postgres(dev.postgres.url, { max: 1 });
    let bobTok = '';
    try {
      const rows = await sql<{ token: string }[]>`
        select c.token from session_credential c join session s on s.id = c.session_id
        where s.user_id = ${bobId} and c.org = ${acmeId}`;
      bobTok = rows[0]?.token ?? '';
    } finally {
      await sql.end();
    }
    expect(bobTok.startsWith('thc1.')).toBe(true);
    keep('bob session credential', bobTok);
    expect((await bob.fetch('/api/logout', { method: 'POST' })).status).toBe(
      204
    );
    const replayBob = async () =>
      (
        await fetch(`${dev.base}/__test/replay/${acmeId}`, {
          method: 'POST',
          body: JSON.stringify({
            userId: bobId,
            token: bobTok,
            action: { scope: 'read', repo: 'web', paths: ['src/app.ts'] },
          }),
        })
      ).json<Outcome>();
    expect(codeOf(await replayBob())).toBe('revoked');

    await dev.restart();
    await evict(dev, acmeId);

    expect(codeOf(await replayBob())).toBe('revoked');
    expect(revokedHolders).toHaveLength(2);
    for (const { holder, token } of revokedHolders) {
      expect(codeOf(await readAs(holder, token, 'src/app.ts'))).toBe('revoked');
    }
    expect(
      await (await alice.fetch(`/api/raw/${acme}/web/src/app.ts`)).text()
    ).toContain(MARK.src);
    expect((await bob.fetch(`/api/raw/${acme}/web/src/app.ts`)).status).toBe(
      401
    );

    // End-of-run scan of all secrets across both tenants' storage and the server log.
    for (const tok of await tokensInPostgres())
      keep(`session credential ${tok.slice(-8)}`, tok);
    const labels = [...secrets.keys()];
    const needles = labels.flatMap((label) =>
      forms(secrets.get(label) ?? new Uint8Array()).map((form) => ({
        label,
        form,
      }))
    );
    for (const orgId of [acmeId, globexId]) {
      const found = await find(
        orgId,
        needles.map((n) => n.form)
      );
      const hits = [
        ...new Set(
          found.hits.map((h) => `${needles[h.needle]?.label} at ${h.at}`)
        ),
      ];
      expect(hits).toEqual([]);
    }
    expect(leaked(readFileSync(dev.log))).toEqual([]);
  }, 600_000);
});
