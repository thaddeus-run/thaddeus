import {
  LocalRootKey,
  type PolicyBody,
  proveAction,
  proveChangePolicy,
  proveIssue,
  proveRevoke,
  type TenantPolicy,
} from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import {
  contentKey,
  EVIDENCE_PART_BYTES,
  EVIDENCE_PART_RECORDS,
  factsKey,
  MISSING_LIMIT,
  type StoredContent,
} from '@thaddeus.run/migrate';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import {
  closeSession,
  encodeProof,
  type GraphResult,
  journalKey,
  openSession,
  PROOF_HEADER,
  TOKEN_HEADER,
  WorkspaceClient,
  WorkspaceRefusal,
} from '@thaddeus.run/workspace';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import postgres from 'postgres';

import {
  base64url,
  HubClient,
  HubRefusal,
  type HubTarget,
  PREPARE_DOMAIN,
  requestDigest,
  RESOLVE_DOMAIN,
  signBody,
} from '../../../packages/cli/src/hub-client';
import {
  Author,
  keyless,
  type Keyless,
} from '../../../packages/migrate/test/helpers';
import { checkpointCheck } from '../runner/check';
import { serveChecks } from '../runner/dev';
import { claimCI, executeCI } from '../runner/post-land';
import { TENANT_ID } from '../src/server/orgs';
import type { WorkspaceRow } from '../src/server/workspace';
import {
  type ServiceReleaseRecord,
  signReleaseActorClaim,
  verifyServiceRelease,
} from '../src/trusted/releases';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, randomHex, startDev } from './support/dev';
import {
  createOrg,
  linkKeyByHook,
  nextTenantId,
  seedOrg,
  setMember,
  tenantIdOf,
  userIdOf,
  webDid,
} from './support/hub';
import {
  evidenceParts,
  migrateRepo,
  migrateSteps,
  type Stop,
} from './support/migrate';
import {
  evidenceRecords,
  readSource,
  sourceRepo,
  transferTo,
} from './support/source';
import {
  call,
  evict,
  type Outcome,
  codeOf as outcomeCode,
  probe as probeIn,
  value,
} from './support/trusted';
import {
  meter,
  rowsOf,
  setLimit,
  settled,
  type TransferReport,
  usageOf,
} from './support/usage';

setDefaultTimeout(120_000);

let dev: Dev;
const checkKey = randomHex(32);
let runner: Awaited<ReturnType<typeof serveChecks>>;
let alice: CookieJar;
let bob: CookieJar;
let aliceKey: Identity;
let bobKey: Identity;
let aliceWeb = '';
let source: Keyless;
let durableRelease:
  | { readonly id: string; readonly req: Record<string, unknown> }
  | undefined;
let durableDelivery:
  | {
      readonly revokedToken: string;
      readonly revokedKey: Identity;
      readonly replayedRaw: string;
      readonly replayedProof: string;
      readonly activeToken: string;
      readonly activeKey: Identity;
    }
  | undefined;

const ciTenant = 'org-' + randomHex(18);
let ciKey: Identity;
const ROOT_KEY = randomHex(32);
const org = `acme-${randomHex(6)}`;
let orgId = '';
let orgService = '';
const legacy = `old-${randomHex(6)}`;
const doTenant = `do-${randomHex(4)}`;
const doOther = `do-other-${randomHex(4)}`;
const NOT_FOUND = '{"error":"not_found"}';
const UPDATE_CLI =
  'this organization needs a newer thaddeus CLI; update the CLI and run the command again';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array | undefined): string =>
  new TextDecoder().decode(b ?? new Uint8Array());
const cid = (s: string): string => address(enc(s));
const at = (repo: string): HubTarget => ({ org, tenant: orgId, repo });
const readAll = [{ repo: 'web', scopes: ['read'], paths: ['**'] }];

const WS_FILES = {
  'README.md': 'hello\n',
  'src/main.rs': 'fn main() { run(); }\n',
  'src/lib.rs': 'pub fn run() {}\n',
};

async function hubRefusal(work: Promise<unknown>): Promise<HubRefusal> {
  try {
    await work;
  } catch (e) {
    if (e instanceof HubRefusal) return e;
    throw e;
  }
  throw new Error('expected HubRefusal');
}

async function refusedWith(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (e) {
    if (e instanceof HubRefusal) return `${e.status} ${e.code}`;
    throw e;
  }
}

async function wsRefusal(work: Promise<unknown>): Promise<WorkspaceRefusal> {
  const caught = await work.then(
    () => null,
    (e: unknown) => e
  );
  expect(caught).toBeInstanceOf(WorkspaceRefusal);
  return caught as WorkspaceRefusal;
}

// Change only the test tenant's clock and always restore it for later calls.
async function withTenantClock(
  offset: number,
  run: () => Promise<void>,
  tenant = orgId
) {
  const setOffset = async (ms: number) => {
    const res = await fetch(
      `${dev.base}/__test/tenant/${tenant}/clock?ms=${ms}`,
      {
        method: 'POST',
      }
    );
    expect(res.status).toBe(200);
  };
  try {
    await setOffset(offset);
    await run();
  } finally {
    await setOffset(0);
  }
}

async function signedPost(
  path: string,
  domain: string,
  body: unknown,
  signer: Identity
): Promise<{ status: number; text: string }> {
  const bytes = enc(JSON.stringify(body));
  const res = await fetch(`${dev.base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-thaddeus-signature': signBody(signer, domain, bytes),
    },
    body: Buffer.from(bytes),
  });
  return { status: res.status, text: await res.text() };
}

function httpCode(res: { status: number; text: string }): string {
  if (res.status === 200) return '200';
  return `${res.status} ${(JSON.parse(res.text) as { error: string }).error}`;
}

async function withSql<T>(fn: (db: postgres.Sql) => Promise<T>): Promise<T> {
  const db = postgres(dev.postgres.url, { max: 1 });
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

// The inspection at `url` once its symbol graph is built: the inspector
// answers `building` while a tenant object builds it, and a reader
// refreshes, as the page does.
async function graphOf(
  jar: CookieJar,
  url: string
): Promise<{ graph: GraphResult }> {
  for (let i = 0; i < 120; i += 1) {
    const body = await (
      await jar.fetch(url)
    ).json<{
      graph: GraphResult | { state: 'building' };
    }>();
    if (body.graph.state !== 'building') {
      return body as { graph: GraphResult };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('the symbol graph was still building after a minute');
}

async function agent(
  machine: Identity,
  scopes: ('read' | 'edit' | 'integrate' | 'execute')[] = ['read', 'edit']
) {
  const key = Identity.create();
  const url = `${dev.base}/api/trusted/${org}`;
  const session = await openSession({
    url,
    tenant: orgId,
    service: orgService,
    principal: machine,
    subject: key.did,
    grants: [{ repo: 'app', scopes, paths: ['**'] }],
  });
  const client = new WorkspaceClient({
    url,
    tenant: orgId,
    repo: 'app',
    key,
    token: session.token,
  });
  return { key, client, session, url };
}

beforeAll(async () => {
  await ready();
  ciKey = Identity.create();
  aliceKey = Identity.create();
  runner = await serveChecks(0, checkKey);
  dev = await startDev({
    env: {
      HUB_ROOT_KEY: ROOT_KEY,
      HUB_POST_LAND: JSON.stringify([
        {
          tenant: ciTenant,
          concurrency: 1,
          revertsPerHour: 1,
          repositories: [
            {
              repo: 'web',
              view: 'main',
              worker: ciKey.did,
              reviewer: aliceKey.did,
              beforeLand: ['secure/**'],
              autoRevert: true,
              leaseMs: 30000,
              bisectSteps: 8,
              checks: [
                {
                  name: 'value',
                  args: [
                    '-e',
                    "if(await Bun.file('value').text()!=='ok') process.exit(1)",
                  ],
                  files: ['value'],
                  query: 'paths',
                },
              ],
            },
          ],
        },
      ]),
      HUB_CHECK_PORT: runner.url.port,
      HUB_CHECK_KEY: checkKey,
    },
  });
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  bob = await signInByMagicLink(dev.base, 'bob@hub.test');
  aliceWeb = await webDid(dev, await userIdOf(dev, 'alice@hub.test'));
  bobKey = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', aliceKey.did);
  await linkKeyByHook(dev, 'bob@hub.test', bobKey.did);
  expect((await createOrg(alice, org)).status).toBe(201);
  orgId = await tenantIdOf(dev, org);
  orgService = await call<string>(dev, orgId, 'did');
  await seedOrg(dev, {
    id: legacy,
    handle: legacy,
    adminEmail: 'alice@hub.test',
  });
  source = await sourceRepo(aliceKey, 'acme/web', [
    { 'src/a.ts': 'export const a = 1;\n', 'README.md': '# web\n' },
    { 'src/a.ts': 'export const a = 2;\n', 'secret/key.txt': 'hunter2\n' },
  ]);
  await migrateRepo(dev, aliceKey, org, 'app', [WS_FILES]);
  expect(
    (
      await setMember(alice, org, 'bob@hub.test', [
        { repo: 'app', scopes: ['read', 'edit'], paths: ['**'] },
      ])
    ).status
  ).toBe(204);
}, 300_000);

afterAll(async () => {
  await runner?.stop();
  await dev?.stop();
}, 30_000);

// Shared state verified across the single dev.restart() at the end.
let doAdmin: Identity;
let doMember: Identity;
let doService = '';
let doRevokedToken = '';
let durableWsAgent: Awaited<ReturnType<typeof agent>>;
let durableWsId = '';
let durableWsEntry = '';
// THA-36: a workspace's symbol graph as the inspector served it before the
// restart, by symbol display name.
let graphUrl = '';
let graphIds: Record<string, string | null> = {};

describe('tenant object, tenant ID secrecy, and legacy handle orgs', () => {
  test('TenantObject isolates tenants and enforces create, issue, admin policy change, and revocation', async () => {
    doAdmin = Identity.create();
    doMember = Identity.create();
    const stranger = Identity.create();
    doService = await call<string>(dev, doTenant, 'did');
    const grant = { repo: 'app', scopes: ['read' as const], paths: ['src/**'] };
    const mkBody = (...members: Identity[]): PolicyBody => ({
      admins: [doAdmin.did],
      members: [
        {
          subject: doAdmin.did,
          kind: 'human',
          grants: [{ repo: 'app', scopes: ['read', 'edit'], paths: ['**'] }],
        },
        ...members.map((m) => ({
          subject: m.did,
          kind: 'human' as const,
          grants: [grant],
        })),
      ],
    });
    const issueFor = (who: Identity, tenant = doTenant) => {
      const req = {
        service: doService,
        tenant,
        principal: who.did,
        subject: who.did,
        kind: 'human' as const,
        grants: [grant],
      };
      return call<Outcome<{ token: string }>>(
        dev,
        tenant,
        'issue',
        req,
        proveIssue(who, req)
      );
    };
    const use = (who: Identity, token: string) => {
      const action = {
        scope: 'read' as const,
        tenant: doTenant,
        repo: 'app',
        paths: ['src/a.ts'],
      };
      return call<Outcome>(dev, doTenant, 'whoCan', {
        token,
        action,
        proof: proveAction(who, token, action),
      });
    };

    expect(
      value(
        await call<Outcome<{ version: number }>>(
          dev,
          doTenant,
          'createTenant',
          mkBody(doMember)
        )
      ).version
    ).toBe(0);
    expect(
      outcomeCode(await call(dev, doTenant, 'createTenant', mkBody(doMember)))
    ).toBe('tenant_exists');

    doRevokedToken = value(await issueFor(doMember)).token;
    expect(doRevokedToken.startsWith('thc1.')).toBe(true);
    expect(outcomeCode(await issueFor(stranger))).toBe('not_a_member');
    expect(outcomeCode(await use(doMember, doRevokedToken))).toBe('ok');

    const ch = (who: Identity) => ({
      service: doService,
      tenant: doTenant,
      admin: who.did,
      expectedVersion: 0,
      policy: mkBody(doMember, stranger),
    });
    expect(
      outcomeCode(
        await call(
          dev,
          doTenant,
          'changePolicy',
          ch(doMember),
          proveChangePolicy(doMember, ch(doMember))
        )
      )
    ).toBe('not_an_admin');
    expect(
      value(
        await call<Outcome<{ version: number }>>(
          dev,
          doTenant,
          'changePolicy',
          ch(doAdmin),
          proveChangePolicy(doAdmin, ch(doAdmin))
        )
      ).version
    ).toBe(1);

    const revReq = {
      service: doService,
      tenant: doTenant,
      actor: doAdmin.did,
      target: { credential: doRevokedToken },
    };
    expect(
      outcomeCode(
        await call(
          dev,
          doTenant,
          'revoke',
          revReq,
          proveRevoke(doAdmin, revReq)
        )
      )
    ).toBe('ok');
    expect(outcomeCode(await use(doMember, doRevokedToken))).toBe('revoked');

    const wrongReq = {
      service: doService,
      tenant: doOther,
      principal: doMember.did,
      subject: doMember.did,
      kind: 'human' as const,
      grants: [grant],
    };
    expect(
      outcomeCode(
        await call(
          dev,
          doTenant,
          'issue',
          wrongReq,
          proveIssue(doMember, wrongReq)
        )
      )
    ).toBe('wrong_tenant');
    expect(value(await call<Outcome<null>>(dev, doOther, 'policy'))).toBeNull();
    expect(outcomeCode(await issueFor(doMember, doOther))).toBe(
      'unknown_tenant'
    );
  });

  test('random tenant ID stays out of browser/refusals, binds wrapped data key AAD, and legacy orgs keep handle IDs', async () => {
    expect(orgId).toMatch(TENANT_ID);
    const bigBlob = randomHex(48 * 1024);
    await migrateRepo(dev, aliceKey, org, 'idcheck', [
      { 'src/a.ts': "export const a = 'one';\n", 'blob.txt': bigBlob },
      { 'src/a.ts': "export const a = 'two';\n", 'blob.txt': bigBlob },
    ]);

    const found = (await probeIn(dev, orgId, {
      op: 'find',
      needles: [btoa(org), btoa(orgId)],
    })) as { rows: number; objects: number; hits: { needle: number }[] };
    expect(found.rows).toBeGreaterThan(10);
    expect(found.objects).toBeGreaterThan(0);
    expect(found.hits.filter((h) => h.needle === 0)).toEqual([]);
    expect(found.hits.filter((h) => h.needle === 1).length).toBeGreaterThan(0);

    const objects = (await probeIn(dev, orgId, { op: 'objects' })) as {
      key: string;
    }[];
    expect(objects.some((o) => o.key.startsWith(`${orgId}/`))).toBe(true);
    expect(objects.some((o) => o.key.startsWith(`${org}/`))).toBe(false);
    expect(value(await call<Outcome>(dev, org, 'policy'))).toBeNull();

    // Wrapped data key opens under tenant ID AAD, never under handle.
    const [dataKey] = (await probeIn(dev, orgId, {
      op: 'list',
      prefix: `authority/key/${orgId}/`,
    })) as string[];
    const stored = (await probeIn(dev, orgId, { op: 'get', key: dataKey })) as {
      value: string;
    };
    const { wrapped } = decodeRecord(Buffer.from(stored.value, 'base64')) as {
      wrapped: Uint8Array;
    };
    const root = LocalRootKey.fromBytes(Buffer.from(ROOT_KEY, 'hex'));
    const ctx = (t: string) =>
      enc(JSON.stringify(['thaddeus.authority.data-key.v1', t, 'app', 1]));
    const ctxId = (t: string) =>
      enc(JSON.stringify(['thaddeus.authority.data-key.v1', t, 'idcheck', 1]));
    const opens = async (t: string) =>
      (await root.unwrap(wrapped, ctx(t)).then(
        () => true,
        () => false
      )) ||
      (await root.unwrap(wrapped, ctxId(t)).then(
        () => true,
        () => false
      ));
    expect(await opens(orgId)).toBe(true);
    expect(await opens(org)).toBe(false);

    // Browser JSON never names tenant ID; outsider gets shared 404.
    for (const p of [
      '/api/orgs',
      `/api/orgs/${org}/members`,
      `/api/tree/${org}/idcheck`,
    ]) {
      const r = await alice.fetch(p);
      expect(r.status).toBe(200);
      expect(await r.text()).not.toContain(orgId);
    }
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    expect((await createOrg(carol, `other-${randomHex(4)}`)).status).toBe(201);
    expect(
      await (await carol.fetch(`/api/raw/${org}/idcheck/src/a.ts`)).text()
    ).toBe(NOT_FOUND);

    // Machine and browser refusals name the handle, never the tenant ID.
    const foreign = `org-${randomHex(18)}`;
    const wrongT = await hubRefusal(
      new HubClient(dev.base, aliceKey).issue(
        { org, tenant: foreign, repo: 'idcheck' },
        orgService
      )
    );
    expect([wrongT.status, wrongT.code]).toEqual([403, 'wrong_tenant']);
    expect(wrongT.message).toContain(org);
    expect(wrongT.message).not.toContain(orgId);
    expect(wrongT.message).not.toContain(foreign);

    expect((await setMember(alice, org, 'dave@hub.test', readAll)).status).toBe(
      204
    );
    const dave = await signInByMagicLink(dev.base, 'dave@hub.test');
    const daveId = await userIdOf(dev, 'dave@hub.test');
    await withSql(
      (db) =>
        db`update member set admin = true where org = ${orgId} and user_id = ${daveId}`
    );
    try {
      const res = await setMember(dave, org, 'erin@hub.test', readAll);
      const body = await res.json<{ error: string; message: string }>();
      expect([res.status, body.error]).toEqual([500, 'not_an_admin']);
      expect(body.message).toContain(org);
      expect(body.message).not.toContain(orgId);
    } finally {
      await withSql(
        (db) =>
          db`update member set admin = false where org = ${orgId} and user_id = ${daveId}`
      );
    }

    // Legacy handle-as-ID org works with handle-signing CLIs and legacy R2 keys.
    const legacyPrep = await signedPost(
      `/api/trusted/${legacy}/web/migrate/prepare`,
      PREPARE_DOMAIN,
      {
        did: aliceKey.did,
        org: legacy,
        repo: 'web',
        source: { server: source.url, repo: 'acme/web' },
        at: Date.now(),
      },
      aliceKey
    );
    expect(legacyPrep.status).toBe(200);
    const { service: legacySvc } = decodeRecord(enc(legacyPrep.text)) as {
      service: string;
    };
    const legacyTarget: HubTarget = {
      org: legacy,
      tenant: legacy,
      repo: 'web',
    };
    const legacyTok = await new HubClient(dev.base, aliceKey).issue(
      legacyTarget,
      legacySvc
    );
    expect(
      await new HubClient(dev.base, aliceKey)
        .migration(legacyTarget, legacyTok, legacySvc)
        .status()
    ).toBeNull();
    await migrateRepo(dev, aliceKey, legacy, 'hist', [
      { 'src/a.ts': "export const a = 'old';\n", 'blob.txt': bigBlob },
    ]);
    expect(
      await (await alice.fetch(`/api/raw/${legacy}/hist/src/a.ts`)).text()
    ).toBe("export const a = 'old';\n");
    expect(
      (
        (await probeIn(dev, legacy, { op: 'objects' })) as { key: string }[]
      ).some((o) => o.key.startsWith(`${legacy}/`))
    ).toBe(true);
    expect(aliceWeb.startsWith('did:key:')).toBe(true);
  });
});

describe('resolve, signed migration routes, limits, and recovery', () => {
  test('resolve checks membership/proofs/domain/clock and enforces 426 update_cli and 404 for unknown orgs', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    expect(await hub.resolve(org)).toEqual({ tenant: orgId, handle: org });

    await signInByMagicLink(dev.base, 'erin@hub.test');
    const erinKey = Identity.create();
    await linkKeyByHook(dev, 'erin@hub.test', erinKey.did);
    const ask = (handle: string, key: Identity) =>
      signedPost(
        `/api/trusted/${handle}/resolve`,
        RESOLVE_DOMAIN,
        { did: key.did, org: handle, at: Date.now() },
        key
      );
    expect(await ask(org, erinKey)).toEqual({ status: 404, text: NOT_FOUND });
    expect(await ask('no-such-org', aliceKey)).toEqual({
      status: 404,
      text: NOT_FOUND,
    });

    const rPath = `/api/trusted/${org}/resolve`;
    const rBody = (over: Record<string, unknown> = {}) => ({
      did: aliceKey.did,
      org,
      at: Date.now(),
      ...over,
    });
    expect(
      await refusedWith(new HubClient(dev.base, Identity.create()).resolve(org))
    ).toBe('403 not_linked');
    expect(
      httpCode(
        await signedPost(rPath, RESOLVE_DOMAIN, rBody(), Identity.create())
      )
    ).toBe('403 bad_proof');
    expect(
      httpCode(await signedPost(rPath, PREPARE_DOMAIN, rBody(), aliceKey))
    ).toBe('403 bad_proof');
    expect(
      httpCode(
        await signedPost(
          rPath,
          RESOLVE_DOMAIN,
          rBody({ at: Date.now() - 10 * 60_000 }),
          aliceKey
        )
      )
    ).toBe('403 stale_proof');
    expect(
      httpCode(
        await signedPost(
          rPath,
          RESOLVE_DOMAIN,
          rBody({ org: legacy }),
          aliceKey
        )
      )
    ).toBe('400 malformed');

    // Old CLI omitting tenant ID against random-ID org gets 426 update_cli.
    const oldPrep = await signedPost(
      `/api/trusted/${org}/oldcli/migrate/prepare`,
      PREPARE_DOMAIN,
      {
        did: aliceKey.did,
        org,
        repo: 'oldcli',
        source: { server: source.url, repo: 'acme/web' },
        at: Date.now(),
      },
      aliceKey
    );
    expect(oldPrep.status).toBe(426);
    expect(JSON.parse(oldPrep.text)).toEqual({
      error: 'update_cli',
      message: UPDATE_CLI,
    });
    expect(
      await refusedWith(
        hub.issue({ org, tenant: org, repo: 'oldcli' }, orgService)
      )
    ).toBe('426 update_cli');
    expect(
      await refusedWith(
        hub.prepare(
          { org, tenant: `org-${randomHex(18)}`, repo: 'bad' },
          { server: source.url, repo: 'acme/web' }
        )
      )
    ).toBe('400 malformed');
    expect(
      await refusedWith(
        hub.issue(
          { org: 'no-such-org', tenant: 'no-such-org', repo: 'web' },
          'did:key:zX'
        )
      )
    ).toBe('404 not_found');
  });

  test('step-by-step migration, patch read-proof checks, retired 410 steps, part/upload size bounds, and streaming cutoff', async () => {
    const hub = new HubClient(dev.base, aliceKey, (r) =>
      fetch(r, { keepalive: false })
    );
    const service = await hub.prepare(at('web'), {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(at('web'), service);
    const mig = hub.migration(at('web'), token, service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, {
      service,
      tenant: orgId,
      repo: 'web',
    });

    // Retired steps answer 410 cli_too_old without creating state.
    for (const step of ['begin', 'put?path=a&content=b']) {
      const r = await fetch(
        `${dev.base}/api/trusted/${org}/web/migrate/${step}`,
        {
          method: 'POST',
          body: new Uint8Array([1, 2, 3]),
        }
      );
      expect(r.status).toBe(410);
      expect(await r.json()).toMatchObject({
        code: 'cli_too_old',
      });
    }
    expect(await mig.status()).toBeNull();

    // Open, test part size/record caps, then upload valid evidence parts.
    const opened = await mig.open(consent);
    expect(opened.received).toBe(0);
    const half = EVIDENCE_PART_BYTES / 2;
    expect(
      await refusedWith(
        mig.evidence([
          { kind: 'op', key: 'p0', record: 'x'.repeat(half) },
          { kind: 'op', key: 'p1', record: 'x'.repeat(half) },
        ])
      )
    ).toBe('413 too_large');
    expect(
      await refusedWith(
        mig.evidence([
          {
            kind: 'object',
            key: 'big',
            record: {
              id: 'big',
              ciphertext: new Uint8Array(17 * 1024 * 1024 + 1),
            },
          },
        ])
      )
    ).toBe('413 too_large');
    expect(
      await refusedWith(
        mig.evidence(
          Array.from({ length: EVIDENCE_PART_RECORDS + 1 }, (_, i) => ({
            kind: 'op' as const,
            key: `k-${i}`,
            record: 'x',
          }))
        )
      )
    ).toBe('413 too_large');

    const records = evidenceRecords(read.evidence);
    for (const part of evidenceParts(records, 1024)) {
      await mig.evidence(part);
    }
    expect(await mig.finish()).toMatchObject({ files: 4, missing: 4 });
    expect((await mig.missingPage(2)).more).toBe(true);
    const allMissing = await mig.missingPage(MISSING_LIMIT + 1);
    expect(allMissing.files).toHaveLength(4);
    expect(allMissing.more).toBe(false);

    // Oversized file > 16 MiB gets 413; 16 MiB wrong bytes gets 403 content_mismatch.
    expect(
      await refusedWith(
        mig.putMany([
          {
            path: 'big.bin',
            contentId: 'x',
            bytes: new Uint8Array(16 * 1024 * 1024 + 1),
          },
        ])
      )
    ).toBe('413 too_large');
    expect(
      await refusedWith(
        mig.putMany([
          {
            path: allMissing.files[0].path,
            contentId: allMissing.files[0].contentId,
            bytes: new Uint8Array(16 * 1024 * 1024),
          },
        ])
      )
    ).toBe('403 content_mismatch');

    const sent = await transferTo(read, aliceKey, mig, consent);
    expect(sent).toEqual({ stored: 4, present: 0, remaining: 0 });
    expect(await mig.missing()).toEqual([]);

    // patches requires a fresh read proof matching step/scope/holder.
    const q = { limit: '1' };
    const patchStep = (b: Uint8Array) =>
      refusedWith(hub.step(at('web'), token, 'patches', 'edit', b, q));
    const readProof = (
      c: HubClient,
      step = 'patches',
      scope: 'read' | 'edit' = 'read'
    ) => c.prove(at('web'), token, step, scope, new Uint8Array(), q);
    expect(await patchStep(encodeRecord({}))).toBe('400 malformed');
    expect(
      await patchStep(
        encodeRecord({
          read: await readProof(new HubClient(dev.base, Identity.create())),
        })
      )
    ).toBe('403 bad_proof');
    expect(
      await patchStep(
        encodeRecord({ read: await readProof(hub, 'patches', 'edit') })
      )
    ).toBe('403 scope_denied');
    expect(
      await patchStep(encodeRecord({ read: await readProof(hub, 'verify') }))
    ).toBe('403 scope_denied');
    const once = await readProof(hub);
    expect(await patchStep(encodeRecord({ read: once }))).toBe('ok');
    expect(await patchStep(encodeRecord({ read: once }))).toBe('403 replayed');
    while (!(await mig.patches(2)).done);

    let vp = await mig.verifyNext(2);
    while (!vp.done) vp = await mig.verifyNext(2);
    expect(vp.report.target).toEqual({ service, tenant: orgId, repo: 'web' });
    await mig.cutover(await read.latest());
    expect((await mig.status())?.state).toBe('cutover');

    // Proof bound to path & body and single-use replay protection.
    const statusPath = `/api/trusted/${org}/web/migrate/status`;
    const sendStatus = async (
      digestPath: string,
      body: Uint8Array,
      proof?: string
    ) => {
      const action = {
        scope: 'read' as const,
        tenant: orgId,
        repo: 'web',
        paths: ['**'],
        digest: await requestDigest('POST', digestPath, body),
      };
      const signed =
        proof ??
        base64url(enc(JSON.stringify(proveAction(aliceKey, token, action))));
      const r = await fetch(`${dev.base}${statusPath}`, {
        method: 'POST',
        headers: { 'x-thaddeus-token': token, 'x-thaddeus-proof': signed },
        body: new Uint8Array(),
      });
      return { status: r.status, body: await r.text(), proof: signed };
    };
    expect(
      (
        await sendStatus(
          `/api/trusted/${org}/web/migrate/verify`,
          new Uint8Array()
        )
      ).status
    ).toBe(403);
    expect((await sendStatus(statusPath, new Uint8Array([1, 2]))).status).toBe(
      403
    );
    const okStatus = await sendStatus(statusPath, new Uint8Array());
    expect(okStatus.status).toBe(200);
    const replay = await sendStatus(
      statusPath,
      new Uint8Array(),
      okStatus.proof
    );
    expect([replay.status, replay.body.includes('replayed')]).toEqual([
      403,
      true,
    ]);

    // Streaming body over 32 MiB is cut off before reading all 200 MiB.
    const chunk = new Uint8Array(1024 * 1024);
    let chunksSent = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        if (chunksSent >= 200) return ctrl.close();
        await Bun.sleep(5);
        chunksSent += 1;
        ctrl.enqueue(chunk);
      },
    });
    const cut = await fetch(
      `${dev.base}/api/trusted/${org}/web/migrate/upload`,
      {
        method: 'POST',
        body: stream,
        keepalive: false,
      }
    );
    expect([413, 502]).toContain(cut.status);
    expect(chunksSent).toBeLessThan(100);
  });

  test('auth boundaries, prepare concurrency, rollback/cutover repair, and killed-step recovery across eviction', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    expect(
      await refusedWith(
        new HubClient(dev.base, Identity.create()).prepare(at('nope'), {
          server: source.url,
          repo: 'acme/web',
        })
      )
    ).toBe('403 not_linked');
    expect(
      await refusedWith(
        new HubClient(dev.base, bobKey).prepare(at('bobrepo'), {
          server: source.url,
          repo: 'acme/web',
        })
      )
    ).toBe('403 not_an_admin');

    // Another admin cannot open a consent signed by aliceKey.
    expect(
      (await setMember(alice, org, 'carol@hub.test', [], true)).status
    ).toBe(204);
    const admin2Key = Identity.create();
    await linkKeyByHook(dev, 'carol@hub.test', admin2Key.did);
    const admin2 = new HubClient(dev.base, admin2Key);
    const svc2 = await admin2.prepare(at('a2repo'), {
      server: source.url,
      repo: 'acme/web',
    });
    const tok2 = await admin2.issue(at('a2repo'), svc2);
    const read = await readSource(source, aliceKey, 'acme/web');
    expect(
      await refusedWith(
        admin2.migration(at('a2repo'), tok2, svc2).open(
          read.consent(aliceKey, {
            service: svc2,
            tenant: orgId,
            repo: 'a2repo',
          })
        )
      )
    ).toBe('403 not_owner');

    // Concurrent prepare: different sources race cleanly, and parallel repos keep both grants.
    const otherAlice = Identity.create();
    await linkKeyByHook(dev, 'alice@hub.test', otherAlice.did);
    const [m1, m2] = await Promise.all([
      refusedWith(
        hub.prepare(at('race'), { server: source.url, repo: 'acme/web' })
      ),
      refusedWith(
        new HubClient(dev.base, otherAlice).prepare(at('race'), {
          server: 'http://other.test',
          repo: 'x/y',
        })
      ),
    ]);
    expect([m1, m2].sort()).toEqual(['409 pending', 'ok']);
    await Promise.all(
      ['parA', 'parB'].map((n) =>
        hub.prepare(at(n), { server: source.url, repo: 'acme/web' })
      )
    );
    const [grantRow] = await withSql(
      (db) => db<{ grants: { repo: string }[] }[]>`
        select m.grants from member m join "user" u on u.id = m.user_id
        where m.org = ${orgId} and u.email = 'alice@hub.test'`
    );
    expect(grantRow?.grants.map((g) => g.repo)).toEqual(
      expect.arrayContaining(['parA', 'parB'])
    );

    // Unused reservation rollback frees the name for a different source.
    const spareTok = await hub.issue(at('parA'), orgService);
    expect(
      await refusedWith(
        hub.migration(at('parA'), spareTok, orgService).rollback()
      )
    ).toBe('ok');
    expect(
      await refusedWith(
        hub.prepare(at('parA'), { server: 'http://new.test', repo: 'new/repo' })
      )
    ).toBe('ok');

    // Lost Postgres cutover_at is repaired on next prepare; rollback withdraws, retries if unrecorded, and pins withdrawn source.
    await withSql(
      (db) =>
        db`update repository set cutover_at = null where org = ${orgId} and name = 'web'`
    );
    expect(
      await refusedWith(
        hub.prepare(at('web'), { server: source.url, repo: 'acme/web' })
      )
    ).toBe('409 exists');
    const [repaired] = await withSql(
      (db) =>
        db<
          { cutover_at: Date | null }[]
        >`select cutover_at from repository where org = ${orgId} and name = 'web'`
    );
    expect(repaired?.cutover_at).not.toBeNull();

    const webTok = await hub.issue(at('web'), orgService);
    await hub.migration(at('web'), webTok, orgService).rollback();
    await withSql(
      (db) =>
        db`update repository set withdrawn_at = null where org = ${orgId} and name = 'web'`
    );
    expect(
      await refusedWith(hub.migration(at('web'), webTok, orgService).rollback())
    ).toBe('ok');
    expect(
      await refusedWith(
        hub.prepare(at('web'), { server: 'http://other.test', repo: 'x/y' })
      )
    ).toBe('409 withdrawn');
    expect(
      await refusedWith(
        hub.prepare(at('web'), { server: source.url, repo: 'acme/web' })
      )
    ).toBe('ok');

    // Recovery after kill + DO eviction at evidence, upload, and verify stops.
    for (const [stop, left] of [
      ['evidence', 5],
      ['upload', 2],
      ['verify', 0],
    ] as [Stop, number][]) {
      const repo = `kill-${stop}`;
      const kSrc = keyless(`http://keyless-${randomHex(4)}.test`);
      const author = await Author.create(kSrc, aliceKey, `acme/${repo}`);
      await author.publish({
        'a.txt': 'one\n',
        'b.txt': 'bee\n',
        'c.txt': 'c\n',
      });
      await author.publish({ 'a.txt': 'two\n', 'd.txt': 'dee\n' });
      const runOnce = async (stopAt?: Stop) => {
        const svc = await hub.prepare(at(repo), {
          server: kSrc.url,
          repo: `acme/${repo}`,
        });
        const tok = await hub.issue(at(repo), svc);
        const r = await readSource(kSrc, aliceKey, `acme/${repo}`);
        const c = r.consent(aliceKey, { service: svc, tenant: orgId, repo });
        return migrateSteps(hub.migration(at(repo), tok, svc), r, aliceKey, c, {
          ...(stopAt === undefined ? {} : { stop: stopAt }),
          partBytes: 1024,
        });
      };
      expect((await runOnce(stop)).cutover).toBeNull();
      await evict(dev, orgId);
      const done = await runOnce();
      expect(
        done.cutover?.views.find((v) => v.view === 'main')?.head.version
      ).toBe(2);
      expect(done.finished).toMatchObject({ files: 5, missing: left });
      expect(
        await (await alice.fetch(`/api/raw/${org}/${repo}/a.txt`)).text()
      ).toBe('two\n');
    }
  }, 240_000);
});

describe('remote workspaces through signed hub routes', () => {
  test('THA-55: a session decides only readable proposals with independent review and veto grants', async () => {
    const email = 'erin@hub.test';
    const erin = await signInByMagicLink(dev.base, email);
    const reviewer = await webDid(dev, await userIdOf(dev, email));
    const path = 'src/auth.ts';
    const setRules = async (landing: PolicyBody['landing']) => {
      const { admins, members, version } = value(
        await call<Outcome<TenantPolicy>>(dev, orgId, 'policy')
      );
      const change = {
        tenant: orgId,
        service: orgService,
        admin: aliceKey.did,
        expectedVersion: version,
        policy: { admins, members, landing },
      };
      value(
        await call<Outcome>(
          dev,
          orgId,
          'changePolicy',
          change,
          proveChangePolicy(aliceKey, change)
        )
      );
    };
    await setRules([
      {
        repo: 'app',
        view: 'main',
        checks: [],
        approvals: 0,
        semanticReview: { paths: [path], symbols: [], reviewers: [reviewer] },
      },
    ]);
    try {
      const grant = {
        repo: 'app',
        paths: ['src/**'],
        scopes: ['read', 'review', 'veto'],
      };
      expect((await setMember(alice, org, email, [grant])).status).toBe(204);
      const { client } = await agent(aliceKey);
      const { id } = await client.create();
      await client.write(id, [
        { kind: 'write', path, bytes: enc('export const limit = 2;') },
      ]);
      const checkpoint = await client.checkpoint(id, 'review');
      const { proposal } = await client.propose(id, checkpoint.seq);
      const url = `/api/workspaces/${org}/app?workspace=${id}&queueAfter=0`;
      const share = (did: string, paths: string[]) => ({
        did,
        paths,
        scopes: ['read' as const],
      });
      const reader = share(
        await webDid(dev, await userIdOf(dev, 'bob@hub.test')),
        ['**']
      );
      await client.share(id, [share(reviewer, ['src/other.rs']), reader], 0);
      expect(await (await erin.fetch(url)).json()).toMatchObject({ queue: [] });
      await client.share(id, [share(reviewer, ['src/**']), reader], 1);
      const { queue } = await (
        await erin.fetch(url)
      ).json<{ queue: { state: { policyVersion: number } }[] }>();
      expect(queue).toMatchObject([
        {
          proposal,
          checkpoint: { id: checkpoint.id },
          state: {
            review: {
              reason: 'sensitive_path',
              requirement: 'human',
              reviewers: [reviewer],
            },
          },
        },
      ]);
      const target = {
        proposal: proposal.id,
        position: proposal.position,
        policyVersion: queue[0].state.policyVersion,
      };
      const approve = { ...target, action: 'approve' };
      const veto = {
        ...target,
        action: 'veto',
        reason: 'Missing test',
        attempt: crypto.randomUUID(),
      };
      for (const body of [approve, veto]) {
        expect(await (await bob.json(url, body)).text()).toBe(NOT_FOUND);
      }
      expect(
        (
          await erin.json(url, {
            ...approve,
            policyVersion: target.policyVersion + 1,
          })
        ).status
      ).toBe(409);
      expect(
        (await erin.json(url, { ...approve, proposal: 'a'.repeat(32) })).status
      ).toBe(409);
      const accepted = await (
        await erin.json(url, approve)
      ).json<{ id: string }>();
      expect((await client.queue(id)).items?.[0]?.state).toMatchObject({
        approvals: 1,
      });
      expect(
        await (await erin.json(url, approve)).json<{ id: string }>()
      ).toEqual(accepted);
      const blocked = await (await erin.json(url, veto)).json<{ id: string }>();
      expect(await (await erin.json(url, veto)).json<{ id: string }>()).toEqual(
        blocked
      );
      expect(
        (await erin.json(url, { ...veto, reason: 'Different decision' })).status
      ).toBe(409);
      expect((await client.queue(id)).items?.[0]?.state).toMatchObject({
        escalation: 'veto',
      });
      await evict(dev, orgId);
      expect(await (await erin.fetch(url)).json()).toMatchObject({
        queue: [{ vetoes: [{ id: blocked.id, reason: veto.reason }] }],
      });
      const withdraw = { ...target, action: 'withdraw', veto: blocked.id };
      expect(await (await bob.json(url, withdraw)).text()).toBe(NOT_FOUND);
      expect((await erin.json(url, withdraw)).status).toBe(200);
      expect((await client.queue(id)).items?.[0]?.state).toMatchObject({
        kind: 'ready',
      });
      await client.share(id, [], 2);
      expect(await (await erin.json(url, approve)).text()).toBe(NOT_FOUND);
    } finally {
      await setMember(alice, org, 'dave@hub.test', []);
      await setRules([]);
    }
  });

  test('isolates agents, enforces shared CAS/scoping, and restricts admin workspace listing', async () => {
    const one = await agent(aliceKey);
    const two = await agent(bobKey);
    const first = await one.client.create({ name: 'agent one' });
    const second = await two.client.create({ name: 'agent two' });
    expect(first.base).toMatchObject({ view: 'main', version: 1 });
    expect(
      (await one.client.files(first.id)).entries.map((e) => e.path)
    ).toEqual(Object.keys(WS_FILES).sort());

    const wrote = await one.client.write(first.id, [
      { kind: 'write', path: 'src/one.rs', bytes: enc('fn one() {}\n') },
      {
        kind: 'write',
        path: 'src/lib.rs',
        bytes: enc('pub fn run() { one() }\n'),
        expect: cid(WS_FILES['src/lib.rs']),
      },
    ]);
    expect(wrote.seq).toBe(1);
    await two.client.patch(second.id, [
      { path: 'src/lib.rs', edits: [{ find: 'run', replace: 'run_two' }] },
    ]);
    expect(
      dec((await one.client.readFile(first.id, 'src/lib.rs'))?.bytes)
    ).toBe('pub fn run() { one() }\n');
    expect(
      dec((await two.client.readFile(second.id, 'src/lib.rs'))?.bytes)
    ).toBe('pub fn run_two() {}\n');
    expect(
      (await two.client.query(second.id, { text: 'run_two' })).matches
    ).toHaveLength(1);
    expect((await one.client.changes(first.id)).changes).toHaveLength(2);
    expect((await wsRefusal(two.client.get(first.id))).code).toBe('not_found');

    // Shared workspace CAS, expectation_required, path scope, and removal.
    const shared = await one.client.create({ name: 'shared' });
    await one.client.share(
      shared.id,
      [{ did: two.key.did, scopes: ['read', 'edit'], paths: ['src/**'] }],
      0
    );
    const baseId = cid(WS_FILES['src/main.rs']);
    await one.client.write(shared.id, [
      {
        kind: 'write',
        path: 'src/main.rs',
        bytes: enc('fn main() { one(); }\n'),
        expect: baseId,
      },
    ]);
    const stale = await wsRefusal(
      two.client.write(shared.id, [
        {
          kind: 'write',
          path: 'src/main.rs',
          bytes: enc('fn main() { two(); }\n'),
          expect: baseId,
        },
      ])
    );
    expect([stale.status, stale.code]).toEqual([409, 'stale_write']);
    expect(
      (
        await wsRefusal(
          two.client.write(shared.id, [
            { kind: 'write', path: 'src/main.rs', bytes: enc('blind\n') },
          ])
        )
      ).status
    ).toBe(428);
    expect(
      (await wsRefusal(two.client.read(shared.id, ['README.md']))).code
    ).toBe('scope_denied');
    await two.client.patch(shared.id, [
      {
        path: 'src/main.rs',
        expect: cid('fn main() { one(); }\n'),
        edits: [{ find: 'one();', replace: 'one(); two();' }],
      },
    ]);
    expect(
      dec((await one.client.readFile(shared.id, 'src/main.rs'))?.bytes)
    ).toBe('fn main() { one(); two(); }\n');
    await one.client.share(shared.id, [], 1);
    expect((await wsRefusal(two.client.get(shared.id))).code).toBe('not_found');

    // Admin sees workspace summaries without file paths; non-admin gets 404, anon 401.
    const adminRes = await alice.fetch(`/api/workspaces/${org}/app`);
    expect(adminRes.status).toBe(200);
    const { workspaces } = await adminRes.json<{
      workspaces: WorkspaceRow[];
    }>();
    expect(workspaces.find((w) => w.id === first.id)).toMatchObject({
      name: 'agent one',
      seq: 1,
      changed: 2,
    });
    expect(JSON.stringify(workspaces)).not.toContain('src/one.rs');
    expect((await bob.fetch(`/api/workspaces/${org}/app`)).status).toBe(404);
    expect((await fetch(`${dev.base}/api/workspaces/${org}/app`)).status).toBe(
      401
    );
  });

  test('THA-154: a shared web key can inspect only its paths, and sees a storage failure recover', async () => {
    const api = `/api/workspaces/${org}/app`;
    const { client } = await agent(aliceKey);
    const ws = await client.create({ name: 'inspection' });
    const read = `${api}?workspace=${ws.id}`;
    const file = `${read}&path=src/lib.rs`;
    const first = await client.write(
      ws.id,
      [
        {
          kind: 'write',
          path: 'src/lib.rs',
          bytes: enc('pub fn ready() {}\n'),
        },
        { kind: 'write', path: 'private.txt', bytes: enc('hidden text') },
      ],
      { retry: 'save', batch: { client: 'editor', seq: 1 }, expect: { seq: 0 } }
    );
    const check = await client.checkpoint(ws.id, 'first');
    const proposed = await client.propose(ws.id, check.seq);
    expect(await (await alice.fetch(file)).text()).toBe(NOT_FOUND);
    const shared = await alice.fetch(`${api}?directory=1`);
    expect(await shared.json()).toMatchObject({ webKey: aliceWeb });
    await client.share(
      ws.id,
      [{ did: aliceWeb, scopes: ['read'], paths: ['src/**'] }],
      0
    );
    expect(
      await (await alice.fetch(`${api}?directory=1`)).json()
    ).toMatchObject({
      workspaces: expect.arrayContaining([
        expect.objectContaining({ id: ws.id }),
      ]),
    });
    const result = await alice.fetch(file);
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toContain('no-store');
    const body = await result.text();
    expect(body).not.toContain('private.txt');
    expect(body).not.toContain('hidden text');
    expect(body).not.toContain(orgId);
    expect(JSON.parse(body)).toMatchObject({
      workspace: { id: ws.id, head: first.entry, seq: 1, base: ws.base },
      pending: false,
      lastSave: { kind: 'write', batch: 1 },
      changes: {
        hidden: 1,
        changes: [
          {
            path: 'src/lib.rs',
            before: cid(WS_FILES['src/lib.rs']),
            after: cid('pub fn ready() {}\n'),
          },
        ],
      },
      checkpoints: {
        checkpoints: [
          {
            id: check.id,
            journal: check.journal,
            revision: check.revision,
            proposal: { id: proposed.proposal.id },
          },
        ],
      },
      file: {
        status: 'text',
        patch: expect.stringContaining('-pub fn run() {}\n+pub fn ready() {}'),
        symbols: {
          after: [
            { name: 'ready', id: expect.stringMatching(/^[0-9a-f]{64}$/) },
          ],
        },
      },
    });
    expect(await (await alice.fetch(`${read}&path=private.txt`)).text()).toBe(
      NOT_FOUND
    );
    const same = `${file}&fileHead=${first.entry}`;
    expect(await (await alice.fetch(same)).json()).toMatchObject({
      file: null,
      workspace: { head: first.entry },
    });
    expect(await (await bob.fetch(file)).text()).toBe(NOT_FOUND);
    expect((await fetch(dev.base + file)).status).toBe(401);

    const key = journalKey(orgId, 'app', ws.id, 1);
    const original = (await probeIn(dev, orgId, { op: 'get', key })) as {
      value: string;
    };
    const entry = decodeRecord(Buffer.from(original.value, 'base64')) as {
      id: string;
    };
    const broken = Buffer.from(
      encodeRecord({ ...entry, id: 'damaged' })
    ).toString('base64');
    try {
      // The tenant has already folded this entry. Its reread for Last save
      // must also treat undecodable bytes as a storage fault.
      await probeIn(dev, orgId, {
        op: 'put',
        key,
        value: Buffer.from('{').toString('base64'),
      });
      expect((await alice.fetch(file)).status).toBe(503);
      expect(await (await bob.fetch(file)).text()).toBe(NOT_FOUND);
      await probeIn(dev, orgId, { op: 'put', key, value: broken });
      await evict(dev, orgId);
      expect(await (await alice.fetch(api)).text()).toBe(NOT_FOUND);
      for (const url of [`${api}?directory=1`, file]) {
        const failed = await alice.fetch(url);
        expect(failed.status).toBe(503);
        expect(await failed.text()).not.toContain(orgId);
      }
      expect(await (await bob.fetch(file)).text()).toBe(NOT_FOUND);
    } finally {
      await probeIn(dev, orgId, { op: 'put', key, value: original.value });
      await evict(dev, orgId);
    }
    await client.patch(
      ws.id,
      [{ path: 'src/lib.rs', edits: [{ find: 'ready', replace: 'next' }] }],
      { expect: { seq: 1 } }
    );
    expect(await (await alice.fetch(same)).json()).toMatchObject({
      workspace: { seq: 2 },
      lastSave: { kind: 'patch' },
      file: { patch: expect.stringContaining('+pub fn next() {}') },
      checkpoints: { checkpoints: [{ journal: { seq: 1 } }] },
    });
    const member = await (
      await bob.fetch(`${api}?directory=1`)
    ).json<{ webKey: string }>();
    await client.share(
      ws.id,
      [
        {
          did: member.webKey,
          scopes: ['read'],
          paths: ['**'],
          except: ['src/lib.rs'],
        },
      ],
      1
    );
    expect(await (await alice.fetch(file)).text()).toBe(NOT_FOUND);
    expect(await (await alice.fetch(same)).text()).toBe(NOT_FOUND);
    expect(await (await bob.fetch(`${api}?directory=1`)).json()).toMatchObject({
      admin: false,
      workspaces: [{ id: ws.id }],
    });
    expect(await (await bob.fetch(`${file}&from=previous`)).text()).toBe(
      NOT_FOUND
    );
    expect(await (await bob.fetch(read)).text()).not.toContain('src/lib.rs');
  });

  test('THA-36: the inspector shows the symbol graph bound to the save it describes, holds ids through a half-typed save, and refuses a partial share', async () => {
    const api = `/api/workspaces/${org}/app`;
    const { client } = await agent(aliceKey);
    const ws = await client.create({ name: 'graph' });
    const auth = 'export function refresh() { return 1; }\n';
    const use =
      "import { refresh } from './auth';\nexport function login() { refresh(); }\n";
    const saved = await client.write(ws.id, [
      { kind: 'write', path: 'src/auth.ts', bytes: enc(auth) },
      { kind: 'write', path: 'src/use.ts', bytes: enc(use) },
    ]);
    await client.share(
      ws.id,
      [{ did: aliceWeb, scopes: ['read'], paths: ['**'] }],
      0
    );
    graphUrl = `${api}?workspace=${ws.id}&path=src/use.ts&graph=1`;
    const ready = await graphOf(alice, graphUrl);
    expect(ready.graph).toMatchObject({
      state: 'ready',
      head: { seq: 1, entry: saved.entry },
      at: { seq: 1, entry: saved.entry },
      analyzer: { family: 'typescript' },
      coverage: { supported: 2, analyzed: 2, unsupported: 3 },
      update: { rebuilt: true, entries: 1 },
      file: {
        path: 'src/use.ts',
        status: 'analyzed',
        imports: [{ specifier: './auth', resolved: 'src/auth.ts' }],
      },
    });
    const login = ready.graph.file?.symbols[0];
    expect(login).toMatchObject({
      display: 'src/use.ts#login',
      id: expect.stringMatching(/^[0-9a-f]{64}$/),
      born: { seq: 1, entry: saved.entry },
    });

    // A half-typed save: the file is unanalyzed, its symbol keeps its id.
    await client.write(
      ws.id,
      [
        {
          kind: 'write',
          path: 'src/use.ts',
          bytes: enc(
            "import { refresh } from './auth';\nexport function login() { ref\n"
          ),
        },
      ],
      { expect: { seq: 1 } }
    );
    const half = await graphOf(alice, graphUrl);
    expect(half.graph).toMatchObject({
      state: 'ready',
      at: { seq: 2 },
      update: { rebuilt: false, entries: 1, parsed: 1 },
      coverage: { unanalyzed: [{ path: 'src/use.ts', reason: 'syntax' }] },
      file: {
        status: 'unanalyzed',
        symbols: [{ id: login?.id, unverified: true }],
      },
    });
    graphIds = Object.fromEntries(
      (half.graph.file?.symbols ?? []).map((x) => [x.display, x.id])
    );

    // A web key shared everything but one file sees no graph, only the
    // count of files its share leaves out.
    const member = await (
      await bob.fetch(`${api}?directory=1`)
    ).json<{ webKey: string }>();
    await client.share(
      ws.id,
      [
        { did: aliceWeb, scopes: ['read'], paths: ['**'] },
        {
          did: member.webKey,
          scopes: ['read'],
          paths: ['**'],
          except: ['README.md'],
        },
      ],
      1
    );
    const narrow = await (
      await bob.fetch(`${api}?workspace=${ws.id}&graph=1`)
    ).json<{ graph: unknown }>();
    expect(narrow.graph).toEqual({ state: 'partial', hidden: 1 });
  });

  test('enforces session close/renewal, member removal, machine usage metering, and storage limits', async () => {
    const aliceId = await userIdOf(dev, 'alice@hub.test');
    const report = () => meter(dev, `org|${orgId}`, 'report');
    const machineCount = (r: TransferReport) =>
      rowsOf(r, `user:${aliceId}`, 'machine').requests;
    const before = await settled(() => report());

    durableWsAgent = await agent(aliceKey);
    const ws = await durableWsAgent.client.create({
      name: 'survives',
      retry: 'before-limit',
    });
    durableWsId = ws.id;
    const keptEdit = [
      { kind: 'write' as const, path: 'notes/a.md', bytes: enc('before\n') },
    ];
    const wrote = await durableWsAgent.client.write(ws.id, keptEdit, {
      retry: 'kept',
    });
    durableWsEntry = wrote.entry;
    await durableWsAgent.client.read(ws.id, ['notes/a.md']);

    const after = await settled(async () => {
      const now = await report();
      return machineCount(now) >= machineCount(before) + 4 ? now : undefined;
    });
    expect(machineCount(after)).toBeGreaterThanOrEqual(
      machineCount(before) + 4
    );

    // Stolen token, unsigned request, session close, and renewal.
    const thief = new WorkspaceClient({
      url: durableWsAgent.url,
      tenant: orgId,
      repo: 'app',
      key: Identity.create(),
      token: durableWsAgent.session.token,
    });
    expect((await wsRefusal(thief.get(ws.id))).code).toBe('bad_proof');
    expect(
      (
        await fetch(`${durableWsAgent.url}/app/workspaces/${ws.id}/get`, {
          method: 'POST',
        })
      ).status
    ).toBe(401);
    await closeSession({
      url: durableWsAgent.url,
      tenant: orgId,
      service: orgService,
      actor: durableWsAgent.key,
      target: { credential: durableWsAgent.session.token },
    });
    expect((await wsRefusal(durableWsAgent.client.get(ws.id))).code).toBe(
      'revoked'
    );
    const renewed = await openSession({
      url: durableWsAgent.url,
      tenant: orgId,
      service: orgService,
      principal: aliceKey,
      subject: durableWsAgent.key.did,
      grants: [{ repo: 'app', scopes: ['read', 'edit'], paths: ['**'] }],
    });
    durableWsAgent.client.renew(renewed.token);
    expect((await durableWsAgent.client.get(ws.id)).id).toBe(ws.id);

    // Removing a member's repository grant cuts off their agents.
    const bobAgent = await agent(bobKey);
    const bobWs = await bobAgent.client.create();
    expect((await setMember(alice, org, 'bob@hub.test', [])).status).toBe(204);
    const denied = await wsRefusal(bobAgent.client.get(bobWs.id));
    expect(['policy_denied', 'revoked']).toContain(denied.code);

    // Storage limit blocks new writes/creates, allows reads and idempotent retries, and does not leak to strangers.
    const used = (await usageOf(dev, org)).bytes;
    await setLimit(dev, org, { storage: used });
    try {
      expect(
        (
          await wsRefusal(
            durableWsAgent.client.write(ws.id, [
              { kind: 'write', path: 'more.txt', bytes: enc('x\n') },
            ])
          )
        ).code
      ).toBe('storage_limit');
      expect((await wsRefusal(durableWsAgent.client.create())).code).toBe(
        'storage_limit'
      );
      expect(
        dec((await durableWsAgent.client.readFile(ws.id, 'notes/a.md'))?.bytes)
      ).toBe('before\n');
      expect(
        await durableWsAgent.client.write(ws.id, keptEdit, { retry: 'kept' })
      ).toMatchObject({
        seq: 1,
        retried: true,
        entry: durableWsEntry,
      });
      expect(
        (
          await durableWsAgent.client.create({
            name: 'survives',
            retry: 'before-limit',
          })
        ).id
      ).toBe(ws.id);
      expect(
        (
          await wsRefusal(
            thief.write(ws.id, [
              { kind: 'write', path: 'x.txt', bytes: enc('x') },
            ])
          )
        ).code
      ).toBe('bad_proof');
    } finally {
      await setLimit(dev, org, { storage: null });
    }
  });

  test('THA-57: only a current admin can grant and revoke worker access, including its queued agent checks', async () => {
    const path = `/api/orgs/${org}/agents`;
    const list = async () =>
      (await alice.fetch(path)).json<{
        version: number;
        sessions: { subject: string }[];
        revocations: { actor: string; subject: string }[];
      }>();
    const worker = Identity.create();
    const grants = [
      { repo: 'app', scopes: ['read', 'edit', 'execute'], paths: ['**'] },
    ] as const;
    const grant = {
      action: 'grant',
      kind: 'worker',
      subject: worker.did,
      grants,
    };
    const version = (await list()).version;
    expect((await alice.json(path, { ...grant, version })).status).toBe(204);
    const session = () =>
      openSession({
        url: dev.base + '/api/trusted/' + org,
        tenant: orgId,
        service: orgService,
        principal: worker,
        kind: 'worker',
        grants,
      });
    const direct = await session();
    const {
      client,
      key,
      url,
      session: issued,
    } = await agent(worker, ['read', 'edit', 'execute']);
    const { id } = await client.create({ name: 'agent access' });
    await client.share(
      id,
      [{ did: aliceWeb, scopes: ['read'], paths: ['**'] }],
      0
    );
    const checkpoint = await client.checkpoint(id, 'queued');
    const target = { kind: 'build', checkpoint } as const;
    const opts = { url, tenant: orgId, repo: 'app', key, token: issued.token };
    expect(
      (
        await checkpointCheck(opts, id, {
          ...target,
          action: 'queue',
          paths: ['src/main.rs'],
          args: [],
          artifacts: [],
        })
      ).status
    ).toBe('queued');

    const before = await list();
    expect(before.sessions).toContainEqual(
      expect.objectContaining({
        kind: 'agent',
        subject: key.did,
        principal: worker.did,
        grants: [
          { repo: 'app', scopes: ['edit', 'execute', 'read'], paths: ['**'] },
        ],
        expiresAt: issued.expiresAt,
      })
    );
    expect(JSON.stringify(before)).not.toContain(direct.token);
    expect(JSON.stringify(before)).not.toContain(orgId);
    expect(
      (await alice.json(path, { ...grant, version: before.version })).status
    ).toBe(409);
    const revoke = {
      action: 'revoke',
      subject: worker.did,
      version: before.version,
    };
    const other = await signInByMagicLink(dev.base, 'dave@hub.test');
    expect((await createOrg(other, 'other-' + randomHex(4))).status).toBe(201);
    for (const res of [
      await other.fetch(path),
      await other.json(path, revoke),
    ]) {
      expect([res.status, await res.text()]).toEqual([404, NOT_FOUND]);
    }
    expect((await alice.json(path, { ...revoke, version })).status).toBe(409);
    expect(
      (await alice.json(path, { ...revoke, subject: aliceWeb })).status
    ).toBe(404);
    await client.get(id);
    expect((await alice.json(path, { ...revoke, actor: key.did })).status).toBe(
      204
    );
    expect((await wsRefusal(session())).code).toBe('not_a_member');
    expect(
      checkpointCheck(opts, id, { ...target, action: 'dispatch' })
    ).rejects.toThrow('revoked');
    await evict(dev, orgId);
    const after = await list();
    expect(after.revocations).toContainEqual(
      expect.objectContaining({ actor: aliceWeb, subject: worker.did })
    );
    expect(after.sessions.some((s) => s.subject === key.did)).toBe(false);
    expect(
      await (
        await alice.fetch(
          `/api/workspaces/${org}/app?workspace=${id}&check=build-${checkpoint.id}`
        )
      ).json()
    ).toMatchObject({ run: { status: 'cancelled', attempt: 0 } });
    expect(
      (await alice.json(path, { ...grant, version: after.version })).status
    ).toBe(204);
    await session();
    expect((await wsRefusal(client.get(id))).code).toBe('revoked');

    // A delegated key has no policy entry to retry from if the runner fails.
    const delegated = await agent(worker);
    const retry = {
      action: 'revoke',
      subject: delegated.key.did,
      version: (await list()).version,
    };
    await fetch(`${dev.base}/__test/tenant/${orgId}/fail?method=cancelForKey`, {
      method: 'POST',
    });
    expect((await alice.json(path, retry)).status).toBe(500);
    await evict(dev, orgId);
    expect((await wsRefusal(delegated.client.session())).code).toBe('revoked');
    expect(
      (await list()).sessions.some((s) => s.subject === retry.subject)
    ).toBe(true);
    expect((await alice.json(path, retry)).status).toBe(204);
    expect(
      (await list()).sessions.some((s) => s.subject === retry.subject)
    ).toBe(false);
  });

  test('THA-66: an agent runs a failing test and the inspector follows its retry', async () => {
    if (
      process.platform !== 'linux' ||
      process.arch !== 'x64' ||
      process.getuid?.() === 0
    )
      return;
    const { client, key, session, url } = await agent(aliceKey, [
      'read',
      'edit',
      'execute',
    ]);
    const { id } = await client.create({ name: 'check' });
    await client.write(id, [
      {
        kind: 'write',
        path: 'sum.test.ts',
        bytes: enc(
          "import { test, expect } from 'bun:test'; test('sum', () => expect(2 + 2).toBe(5))"
        ),
      },
    ]);
    const checkpoint = await client.checkpoint(id, 'broken');
    const target = { checkpoint, kind: 'test' } as const;
    const options = {
      url,
      tenant: orgId,
      repo: 'app',
      key,
      token: session.token,
    };
    const check = (request: Parameters<typeof checkpointCheck>[2]) =>
      checkpointCheck(options, id, request);
    const queued = await check({
      ...target,
      action: 'queue',
      paths: ['sum.test.ts'],
      args: [],
      artifacts: [],
    });
    expect(queued.status).toBe('queued');
    await client.share(
      id,
      [{ did: aliceWeb, scopes: ['read'], paths: ['**'] }],
      0
    );
    const inspect = async () =>
      (
        await alice.fetch(
          `/api/workspaces/${org}/app?workspace=${id}&check=test-${checkpoint.id}`
        )
      ).json<{ run: typeof queued }>();
    const dispatch = () => check({ ...target, action: 'dispatch' });
    const first = await dispatch();
    expect(first).toMatchObject({
      status: 'failed',
      exitCode: 1,
      evidence: { status: 'fail', attempt: 1, service: orgService },
    });
    expect(await inspect()).toMatchObject({ run: first });
    await check({ ...target, action: 'retry', attempt: 1 });
    expect(check({ ...target, action: 'cancel', attempt: 1 })).rejects.toThrow(
      '409'
    );
    expect((await inspect()).run).toEqual({ ...queued, attempt: 2 });
    expect(await dispatch()).toMatchObject({
      status: 'failed',
      exitCode: 1,
      evidence: { attempt: 2 },
    });
  });

  test('THA-168: a protected checkpoint needs preflight, and only the passing landed head releases after recovery', async () => {
    if (
      process.platform !== 'linux' ||
      process.arch !== 'x64' ||
      process.getuid?.() === 0
    )
      return;
    const handle = 'ci-' + randomHex(4);
    await nextTenantId(dev, ciTenant);
    expect((await createOrg(alice, handle)).status).toBe(201);
    const repo = 'web';
    const { service } = await migrateRepo(dev, aliceKey, handle, repo, [
      { value: 'ok', private: 'excluded' },
    ]);
    const target = {
      url: dev.base + '/api/trusted/' + handle,
      tenant: ciTenant,
      repo,
      service,
    };
    const grants = [
      { repo, scopes: ['read', 'edit', 'execute', 'integrate'], paths: ['**'] },
    ] as const;
    const session = async (key: Identity) => ({
      ...target,
      key,
      ...(await openSession({
        ...target,
        principal: aliceKey,
        subject: key.did,
        grants,
      })),
    });
    let worker = { ...(await session(ciKey)), check: 'value' };
    const writer = await session(Identity.create());
    const client = new WorkspaceClient(writer);
    expect((await wsRefusal(claimCI({ ...writer, check: 'value' }))).code).toBe(
      'not_found'
    );
    const propose = async (path: string, text: string) => {
      const { id } = await client.create();
      await client.write(id, [{ kind: 'write', path, bytes: enc(text) }]);
      const cp = await client.checkpoint(id, 'ready');
      await client.propose(id, cp.seq);
      return { workspace: id, seq: cp.seq };
    };
    const run = async (agent: Parameters<typeof claimCI>[0] = worker) => {
      const job = await claimCI(agent);
      if (job.kind !== 'run') throw new Error(JSON.stringify(job));
      expect(job.files.map((f) => f.path)).toEqual(['ci-input.json', 'value']);
      return executeCI(agent, job);
    };
    const preflight = await propose('secure/config', 'checked');
    expect(
      (await wsRefusal(client.land(preflight.workspace, 'ready'))).code
    ).toBe('requirements_unmet');
    await client.share(
      preflight.workspace,
      [{ did: ciKey.did, paths: ['**'], scopes: ['read'] }],
      0
    );
    await withTenantClock(
      750,
      async () => {
        expect((await run({ ...worker, preflight })).kind).toBe('passed');
      },
      ciTenant
    );
    const good = await client.land(preflight.workspace, preflight.seq);
    const release = async () =>
      alice.json('/api/releases/' + handle + '/web', {
        ...good,
        tag: 'v1',
        policyVersion: value(
          await call<Outcome<TenantPolicy>>(dev, ciTenant, 'policy')
        ).version,
        attempt: 'release',
      });
    expect((await release()).status).toBe(403);
    const pending = await claimCI(worker);
    if (pending.kind !== 'run') throw new Error('Expected a batch');
    expect(pending.target.revision).toBe(good.revision);
    expect(JSON.parse(dec(pending.files[0].bytes))).toEqual(['secure/config']);
    await evict(dev, ciTenant);
    expect((await claimCI(worker)).kind).toBe('busy');
    expect((await executeCI(worker, pending)).kind).toBe('passed');
    expect((await release()).status).toBe(201);
    const broken = await propose('value', 'broken');
    const bad = await client.land(broken.workspace, broken.seq);
    const later = await propose('later', 'preserved');
    await client.land(later.workspace, later.seq);
    expect((await run()).kind).toBe('retry');
    expect((await run()).kind).toBe('failed');
    await evict(dev, ciTenant);
    expect((await run()).kind).toBe('retry');
    expect((await run()).kind).toBe('failed');
    expect(await claimCI(worker)).toMatchObject({
      kind: 'reverted',
      version: bad.version,
      revert: bad.version + 2,
    });
    const { id } = await client.create();
    expect(dec((await client.readFile(id, 'value'))?.bytes)).toBe('ok');
    expect(dec((await client.readFile(id, 'later'))?.bytes)).toBe('preserved');
    expect((await run()).kind).toBe('passed');
    await closeSession({
      ...target,
      actor: ciKey,
      target: { credential: worker.token },
    });
    worker = { ...(await session(ciKey)), check: 'value' };
    const renewal = await claimCI(worker);
    if (renewal.kind !== 'run') throw new Error('Expected evidence renewal');
    expect(JSON.parse(dec(renewal.files[0].bytes))).toEqual(['later']);
    await withTenantClock(
      -750,
      async () => {
        expect((await executeCI(worker, renewal)).kind).toBe('passed');
      },
      ciTenant
    );
    const regression = await propose('value', 'again');
    await client.land(regression.workspace, regression.seq);
    expect((await run()).kind).toBe('retry');
    const fix = await propose('value', 'ok');
    await client.land(fix.workspace, fix.seq);
    expect((await run()).kind).toBe('failed');
    expect((await run()).kind).toBe('passed');
    expect((await claimCI(worker)).kind).toBe('idle');

    // Older migrations can lack size records. Refuse before opening the blob.
    const next = await propose('later', 'next');
    await client.land(next.workspace, next.seq);
    const file = { path: 'value', contentId: cid('ok') };
    await probeIn(dev, ciTenant, {
      op: 'delete',
      key: factsKey(ciTenant, repo, file),
    });
    await probeIn(dev, ciTenant, { op: 'watchReads' });
    expect(await claimCI(worker)).toMatchObject({
      kind: 'escalated',
      reason: 'inputs_unavailable',
    });
    expect(await probeIn(dev, ciTenant, { op: 'reads' })).not.toContain(
      contentKey(ciTenant, repo, file)
    );
  });

  test('THA-142: the check bound covers every workspace and survives tenant eviction', async () => {
    const { client, key, session, url } = await agent(aliceKey, [
      'read',
      'edit',
      'execute',
    ]);
    const options = {
      url,
      tenant: orgId,
      repo: 'app',
      key,
      token: session.token,
    };
    const checks = await Promise.all(
      Array.from({ length: 9 }, async (_, i) => {
        const { id } = await client.create({ name: 'burst-' + i });
        const checkpoint = await client.checkpoint(id, 'build');
        const target = { kind: 'build', checkpoint } as const;
        return {
          queue: () =>
            checkpointCheck(options, id, {
              ...target,
              action: 'queue',
              paths: ['src/main.rs'],
              args: [],
              artifacts: [],
            }),
          cancel: () =>
            checkpointCheck(options, id, {
              ...target,
              action: 'cancel',
              attempt: 0,
            }),
        };
      })
    );
    const admitted = checks.slice(0, 8);
    await Promise.all(admitted.map((check) => check.queue()));
    await evict(dev, orgId);
    expect(await wsRefusal(checks[8].queue())).toMatchObject({
      status: 429,
      code: 'queue_full',
    });
    await Promise.all(admitted.map((check) => check.cancel()));
    expect((await checks[8].queue()).status).toBe('queued');
    await checks[8].cancel();
  });

  // THA-169: a whole change through the hub's routes, from a workspace to a
  // version on main, and what refuses one.
  test('lands a change with no checkout, shows it on the versions and change pages, and refuses a full store, a stale base and a credential without integrate', async () => {
    const lander = await agent(aliceKey, ['read', 'edit', 'integrate']);
    const editor = await agent(aliceKey);
    const stale = await editor.client.create({ name: 'stale' });
    const ws = await lander.client.create({ name: 'lands' });
    await lander.client.write(ws.id, [
      { kind: 'write', path: 'docs/landed.md', bytes: enc('landed\n') },
    ]);
    const checkpoint = await lander.client.checkpoint(ws.id, 'ready');
    const { proposal } = await lander.client.propose(ws.id, 'ready');
    await lander.client.share(
      ws.id,
      [{ did: aliceWeb, scopes: ['read'], paths: ['**'] }],
      0
    );
    const full = async <T>(work: () => Promise<T>): Promise<T> => {
      await setLimit(dev, org, { storage: (await usageOf(dev, org)).bytes });
      try {
        return await work();
      } finally {
        await setLimit(dev, org, { storage: null });
      }
    };
    expect(
      (await full(() => wsRefusal(lander.client.land(ws.id, 'ready')))).code
    ).toBe('storage_limit');
    const landed = await lander.client.land(ws.id, 'ready');
    expect(landed).toMatchObject({
      version: ws.base.version + 1,
      revision: checkpoint.revision,
    });
    // Sent again, even at the limit, it answers the version it wrote.
    expect(await full(() => lander.client.land(ws.id, 'ready'))).toEqual(
      landed
    );

    const inspection = await alice.fetch(
      `/api/workspaces/${org}/app?workspace=${ws.id}`
    );
    expect(await inspection.json()).toMatchObject({
      baseMoved: true,
      landing: { proposal: proposal.id, version: landed.version },
    });
    const versions = await alice.fetch(`/api/versions/${org}/app`);
    const listed: { version: number }[] = await versions.json();
    expect(listed[0]?.version).toBe(landed.version);
    const part = await alice.fetch(
      `/api/changes/${org}/app/${landed.version}?part=0`
    );
    const lines = (await part.text())
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { path: string; patch: string });
    expect(lines.map((l) => l.path)).toEqual(['docs/landed.md']);
    expect(lines[0]?.patch).toContain('+landed');

    await editor.client.write(stale.id, [
      { kind: 'write', path: 'late.md', bytes: enc('late\n') },
    ]);
    await editor.client.checkpoint(stale.id, 'late');
    const refused = await wsRefusal(editor.client.propose(stale.id, 'late'));
    expect([refused.status, refused.code]).toEqual([409, 'stale_base']);
    expect(refused.details).toMatchObject({
      head: { version: landed.version, id: landed.head },
    });
    expect((await wsRefusal(editor.client.land(stale.id, 'late'))).code).toBe(
      'scope_denied'
    );
  });

  test('THA-53: policy-authorized release creation binds tested revisions, preserves attribution and optional signatures, and rejects denied, stale and duplicate requests', async () => {
    const dave = await signInByMagicLink(dev.base, 'dave@hub.test');
    const carol = await signInByMagicLink(dev.base, 'carol@hub.test');
    const carolId = await userIdOf(dev, 'carol@hub.test');
    await alice.fetch(`/api/orgs/${org}/members/${carolId}/remove`, {
      method: 'POST',
    });
    const secondOrg = `rel-other-${randomHex(4)}`;
    await createOrg(carol, secondOrg);
    const errOf = async (res: Response) =>
      [res.status, (await res.json<{ error?: string }>()).error] as const;
    expect(
      (
        await setMember(alice, org, 'dave@hub.test', [
          { repo: 'app', scopes: ['read'], paths: ['**'] },
        ])
      ).status
    ).toBe(204);

    const setRules = async (landing: PolicyBody['landing']) => {
      const { admins, members, version } = value(
        await call<Outcome<TenantPolicy>>(dev, orgId, 'policy')
      );
      const change = {
        tenant: orgId,
        service: orgService,
        admin: aliceKey.did,
        expectedVersion: version,
        policy: { admins, members, landing },
      };
      return value(
        await call<Outcome<TenantPolicy>>(
          dev,
          orgId,
          'changePolicy',
          change,
          proveChangePolicy(aliceKey, change)
        )
      );
    };
    const postTrustedRelease = async (
      targetOrg: string,
      targetTenant: string,
      token: string,
      signer: Identity,
      body: unknown,
      options?: { readonly keepalive?: boolean }
    ) => {
      const path = `/api/trusted/${targetOrg}/app/releases`;
      const bytes = encodeRecord(body);
      const action = {
        scope: 'integrate' as const,
        tenant: targetTenant,
        repo: 'app',
        paths: ['**'],
        digest: await requestDigest('POST', path, bytes),
      };
      const proof = proveAction(signer, token, action);
      const res = await fetch(`${dev.base}${path}`, {
        method: 'POST',
        ...(options?.keepalive === undefined
          ? {}
          : { keepalive: options.keepalive }),
        headers: {
          'content-type': 'application/json',
          'x-thaddeus-token': token,
          'x-thaddeus-proof': base64url(enc(JSON.stringify(proof))),
        },
        body: Buffer.from(bytes),
      });
      const raw = new Uint8Array(await res.arrayBuffer());
      return {
        status: res.status,
        body: (res.ok ? decodeRecord(raw) : JSON.parse(dec(raw))) as Record<
          string,
          unknown
        >,
      };
    };

    try {
      // Untested revision (last landing on app had no test check evidence).
      const before = await (
        await alice.fetch(`/api/releases/${org}/app`)
      ).json<{
        page: {
          kind: 'list';
          candidate: {
            version: number;
            head: string;
            revision: string;
            policyVersion: number;
            eligible: boolean;
          };
        };
      }>();
      expect(before.page.candidate.eligible).toBe(false);
      const untested = await alice.json(`/api/releases/${org}/app`, {
        tag: 'v0.0.1-untested',
        head: before.page.candidate.head,
        revision: before.page.candidate.revision,
        policyVersion: before.page.candidate.policyVersion,
        notes: null,
        artifacts: [],
        attempt: 'att-untested',
      });
      expect(await errOf(untested)).toEqual([403, 'requirements_unmet']);

      // Configure policy requiring check 'test', land a tested revision.
      const policy = await setRules([
        { repo: 'app', view: 'main', checks: ['test'], approvals: 0 },
      ]);
      const lander = await agent(aliceKey, [
        'read',
        'edit',
        'execute',
        'integrate',
      ]);
      const ws = await lander.client.create({ name: 'release-tested' });
      await lander.client.write(ws.id, [
        {
          kind: 'write',
          path: 'src/release.ts',
          bytes: enc('export const v = 1;\n'),
        },
      ]);
      const cp1 = await lander.client.checkpoint(ws.id, 'tested-v1');
      const prop1 = await lander.client.propose(ws.id, cp1.seq);
      const check1 = await lander.client.recordCheck(ws.id, {
        checkpoint: cp1.seq,
        name: 'test',
        outcome: 'pass',
        proposal: prop1.proposal.id,
        policyVersion: policy.version,
        run: 1,
      });
      const landed1 = await lander.client.land(ws.id, cp1.seq, {
        evidence: [check1.id],
      });

      const artifact = {
        name: 'app-linux.tar.gz',
        uri: 'https://downloads.example/app-linux.tar.gz',
        sha256: 'b'.repeat(64),
        size: 1024,
        mediaType: 'application/gzip',
      };
      const req1 = {
        tag: 'v1.0.0',
        view: 'main',
        version: landed1.version,
        head: landed1.head,
        revision: landed1.revision,
        policyVersion: policy.version,
        evidence: [check1.id],
        notes: 'Tested release notes',
        artifacts: [artifact],
        attempt: 'rel-attempt-1',
      };

      // Denied requests: read-only member (including malformed probe), narrow grant, outsider (second tenant), cross-origin.
      expect((await dave.json(`/api/releases/${org}/app`, req1)).status).toBe(
        404
      );
      expect((await dave.json(`/api/releases/${org}/app`, {})).status).toBe(
        404
      );
      expect(
        (
          await setMember(alice, org, 'dave@hub.test', [
            { repo: 'app', scopes: ['read', 'integrate'], paths: ['src/**'] },
          ])
        ).status
      ).toBe(204);
      expect((await dave.json(`/api/releases/${org}/app`, req1)).status).toBe(
        404
      );
      expect(
        (
          await setMember(alice, org, 'dave@hub.test', [
            { repo: 'app', scopes: ['read'], paths: ['**'] },
          ])
        ).status
      ).toBe(204);
      // Policy version bumped by member updates; refresh expected version.
      const currentPolicy = value(
        await call<Outcome<TenantPolicy>>(dev, orgId, 'policy')
      ).version;
      req1.policyVersion = currentPolicy;
      expect((await carol.json(`/api/releases/${org}/app`, req1)).status).toBe(
        404
      );
      expect(
        (
          await alice.json(`/api/releases/${org}/app`, req1, {
            origin: 'https://evil.example',
          })
        ).status
      ).toBe(403);
      const wrongTenant = await postTrustedRelease(
        secondOrg,
        await tenantIdOf(dev, secondOrg),
        lander.session.token,
        lander.key,
        req1
      );
      expect([wrongTenant.status, wrongTenant.body.error]).toEqual([
        403,
        'wrong_tenant',
      ]);

      // Stale policyVersion rejected.
      const stalePol = await alice.json(`/api/releases/${org}/app`, {
        ...req1,
        policyVersion: currentPolicy - 1,
        attempt: 'rel-stale-pol',
      });
      expect(await errOf(stalePol)).toEqual([409, 'stale_result']);

      // Failure recovery: inject failure, retry same attempt cleanly.
      await fetch(
        `${dev.base}/__test/tenant/${orgId}/fail?method=createRelease`,
        {
          method: 'POST',
        }
      );
      expect((await alice.json(`/api/releases/${org}/app`, req1)).status).toBe(
        500
      );

      // Authorized web create without browser key custody.
      const createdRes = await alice.json(`/api/releases/${org}/app`, req1);
      expect(createdRes.status).toBe(201);
      const createdText = await createdRes.text();
      expect(createdText).not.toContain(orgId);
      const created = JSON.parse(createdText) as {
        created: boolean;
        release: {
          id: string;
          tag: string;
          version: number;
          head: string;
          revision: string;
          policyVersion: number;
          requestedBy: { did: string };
          signedBy: unknown[];
        };
      };
      expect(created.created).toBe(true);
      expect(created.release).toMatchObject({
        tag: 'v1.0.0',
        version: landed1.version,
        head: landed1.head,
        revision: landed1.revision,
        policyVersion: currentPolicy,
        requestedBy: { did: aliceWeb },
        signedBy: [],
      });
      durableRelease = { id: created.release.id, req: { ...req1 } };

      // Repeated attempt returns 200 with same ID even after eviction and at storage limit.
      await evict(dev, orgId);
      await setLimit(dev, org, { storage: (await usageOf(dev, org)).bytes });
      try {
        const repeatRes = await alice.json(`/api/releases/${org}/app`, req1);
        expect(repeatRes.status).toBe(200);
        expect(await repeatRes.json()).toMatchObject({
          created: false,
          release: { id: created.release.id },
        });
      } finally {
        await setLimit(dev, org, { storage: null });
      }

      // Attempt reuse with altered content -> 409 attempt_reused; existing tag -> 409 exists.
      const reused = await alice.json(`/api/releases/${org}/app`, {
        ...req1,
        notes: 'Altered notes',
      });
      expect(await errOf(reused)).toEqual([409, 'attempt_reused']);
      const dupTag = await alice.json(`/api/releases/${org}/app`, {
        ...req1,
        attempt: 'rel-attempt-other',
      });
      expect(await errOf(dupTag)).toEqual([409, 'exists']);

      // Machine/agent signed create with optional actor signature + bad claim check.
      const content = {
        tenant: orgId,
        repo: 'app',
        tag: 'v1.0.1',
        view: 'main',
        version: landed1.version,
        head: landed1.head,
        revision: landed1.revision,
        policyVersion: currentPolicy,
        evidence: [check1.id],
        notes: 'Signed by actor too',
        artifacts: [artifact],
      };
      const goodClaim = signReleaseActorClaim(aliceKey, content);
      const badClaim = signReleaseActorClaim(aliceKey, {
        ...content,
        tag: 'v-wrong',
      });
      const badClaimRes = await postTrustedRelease(
        org,
        orgId,
        lander.session.token,
        lander.key,
        {
          ...req1,
          tag: 'v1.0.1',
          notes: content.notes,
          attempt: 'rel-bad-claim',
          actorClaims: [badClaim],
        },
        { keepalive: false }
      );
      expect([badClaimRes.status, badClaimRes.body.error]).toEqual([
        400,
        'invalid_claim',
      ]);
      const signedRes = await postTrustedRelease(
        org,
        orgId,
        lander.session.token,
        lander.key,
        {
          ...req1,
          tag: 'v1.0.1',
          notes: content.notes,
          attempt: 'rel-signed-1',
          actorClaims: [goodClaim],
        }
      );
      expect(signedRes.status).toBe(201);
      const record = signedRes.body.release as ServiceReleaseRecord;
      expect(
        verifyServiceRelease(record, orgService, {
          tenant: orgId,
          repo: 'app',
          tag: 'v1.0.1',
        })
      ).toBe(true);

      // Both releases render on the THA-52 Releases page without leaking tenant ID.
      const listHtml = await (await dave.fetch(`/${org}/app/releases`)).text();
      expect(listHtml).toContain('v1.0.0');
      expect(listHtml).toContain('v1.0.1');
      expect(listHtml).not.toContain('Create release');
      expect(listHtml).not.toContain(orgId);
      const detailHtml = await (
        await dave.fetch(`/${org}/app/releases?tag=v1.0.1`)
      ).text();
      for (const expected of [
        '[verified]',
        '[attributed]',
        record.id,
        aliceKey.did,
        check1.id,
        'Signed by actor too',
        'app-linux.tar.gz',
      ]) {
        expect(detailHtml).toContain(expected);
      }

      // Stale head rejected after a newer revision lands.
      const ws2 = await lander.client.create({ name: 'release-tested-2' });
      await lander.client.write(ws2.id, [
        {
          kind: 'write',
          path: 'src/release.ts',
          bytes: enc('export const v = 2;\n'),
        },
      ]);
      const cp2 = await lander.client.checkpoint(ws2.id, 'tested-v2');
      const prop2 = await lander.client.propose(ws2.id, cp2.seq);
      const check2 = await lander.client.recordCheck(ws2.id, {
        checkpoint: cp2.seq,
        name: 'test',
        outcome: 'pass',
        proposal: prop2.proposal.id,
        policyVersion: currentPolicy,
        run: 1,
      });
      await lander.client.land(ws2.id, cp2.seq, { evidence: [check2.id] });
      const staleHead = await alice.json(`/api/releases/${org}/app`, {
        ...req1,
        tag: 'v1.0.2-stale',
        attempt: 'rel-stale-head',
      });
      expect(await errOf(staleHead)).toEqual([409, 'stale_head']);

      // Tampered stored release renders [unverified] and hides tampered notes.
      const latestCand = (
        await (
          await alice.fetch(`/api/releases/${org}/app`)
        ).json<{
          page: { candidate: { head: string; revision: string } };
        }>()
      ).page.candidate;
      const tampered = await alice.json(`/api/releases/${org}/app`, {
        tag: 'v-tampered',
        head: latestCand.head,
        revision: latestCand.revision,
        policyVersion: currentPolicy,
        notes: 'Original notes',
        artifacts: [],
        attempt: 'rel-tampered',
      });
      expect(tampered.status).toBe(201);
      const keys = (await probeIn(dev, orgId, {
        op: 'list',
        prefix: `trusted/${orgId}/`,
      })) as string[];
      const tagStoredKey = keys.find((k) =>
        k.endsWith('/release/tag/v-tampered')
      );
      expect(tagStoredKey).toBeDefined();
      await probeIn(dev, orgId, {
        op: 'put',
        key: tagStoredKey,
        value: Buffer.from(
          encodeRecord({ ...record, tag: 'v-tampered', notes: 'Forged notes' })
        ).toString('base64'),
      });
      const damagedHtml = await (
        await alice.fetch(`/${org}/app/releases?tag=v-tampered`)
      ).text();
      expect(damagedHtml).toContain('[unverified]');
      expect(damagedHtml).not.toContain('Forged notes');
    } finally {
      await setMember(alice, org, 'dave@hub.test', []);
      await setRules([]);
    }
  }, 120_000);

  test('THA-121: issues short-lived scoped delivery auth, enforces expiry/revocation/replay, isolates tenants/caches and recovers from cache/origin faults', async () => {
    const owner = await agent(aliceKey, ['read', 'edit', 'integrate']);
    const bigPayload = `export const big = '${'x'.repeat(40 * 1024)}';\n`;
    const ws1 = await owner.client.create({ name: 'delivery-primary' });
    const ws2 = await owner.client.create({ name: 'delivery-private' });
    await owner.client.write(ws1.id, [
      { kind: 'write', path: 'src/big.ts', bytes: enc(bigPayload) },
      { kind: 'write', path: 'src/secret.ts', bytes: enc('SECRET_TOKEN=1\n') },
    ]);
    const cp1 = await owner.client.checkpoint(ws1.id, 'v-big');
    await owner.client.write(ws2.id, [
      {
        kind: 'write',
        path: 'src/main.rs',
        bytes: enc('fn private_ws() {}\n'),
      },
    ]);

    const selection = {
      paths: ['src/**'],
      except: ['src/secret.ts'],
    };
    await setMember(alice, org, 'bob@hub.test', [
      { repo: 'app', scopes: ['read'], ...selection },
    ]);
    const guestKey = Identity.create();
    const ownerDeliveryKey = Identity.create();
    await owner.client.share(
      ws1.id,
      [
        { did: guestKey.did, scopes: ['read'], ...selection },
        { did: ownerDeliveryKey.did, scopes: ['read'], paths: ['**'] },
      ],
      0
    );

    const deliveryPost = async (
      path: string,
      holder: Identity,
      token: string,
      body: {
        tenant: string;
        repo: string;
        at: unknown;
        paths: string[];
        id?: string;
        want?: number[][];
      },
      nonce?: string
    ) => {
      const raw = JSON.stringify(body);
      const digest = await requestDigest('POST', path, enc(raw));
      const proof = encodeProof(
        proveAction(
          holder,
          token,
          {
            scope: 'read',
            tenant: body.tenant,
            repo: body.repo,
            paths: body.paths,
            digest,
          },
          { nonce }
        )
      );
      const res = await fetch(`${dev.base}${path}`, {
        method: 'POST',
        keepalive: false,
        headers: {
          'content-type': 'application/json',
          [TOKEN_HEADER]: token,
          [PROOF_HEADER]: proof,
        },
        body: raw,
      });
      return {
        res,
        raw,
        proof,
        json: await res.json<Record<string, unknown>>(),
      };
    };

    try {
      // Grant Bob's web key the same read only through a team in the
      // tenant policy. Issuance must see both the role and its exclusion.
      const subject = await webDid(dev, await userIdOf(dev, 'bob@hub.test'));
      const { admins, members, version } = value(
        await call<Outcome<TenantPolicy>>(dev, orgId, 'policy')
      );
      const change = {
        tenant: orgId,
        service: orgService,
        admin: aliceKey.did,
        expectedVersion: version,
        policy: {
          admins,
          members: members.map((m) =>
            m.subject === subject ? { ...m, grants: [] } : m
          ),
          teams: [
            {
              name: 'readers',
              members: [subject],
              roles: [{ role: 'read' as const, repo: 'app', ...selection }],
            },
          ],
        },
      };
      value(
        await call<Outcome>(
          dev,
          orgId,
          'changePolicy',
          change,
          proveChangePolicy(aliceKey, change)
        )
      );

      // 1. Web-session delivery authorization (no browser key wrapping): refuses bad TTL, over-scoped paths and unshared ws2.
      expect(
        (
          await alice.json(
            `/api/delivery/${org}/app/authorize`,
            {
              subject: ownerDeliveryKey.did,
              paths: ['src/**'],
              ttlMs: 10 * 60 * 1000,
            },
            { keepalive: false }
          )
        ).status
      ).toBe(400);
      // An excluded path must not disclose whether the holder has a share.
      const denials = [];
      for (const workspace of [undefined, ws1.id, ws2.id]) {
        const denied = await bob.json(`/api/delivery/${org}/app/authorize`, {
          subject: guestKey.did,
          paths: ['src/secret.ts'],
          workspace,
        });
        denials.push([
          denied.status,
          (await denied.json<{ error: string }>()).error,
        ]);
      }
      expect(denials).toEqual(Array(3).fill([403, 'policy_denied']));
      expect(
        (
          await bob.json(
            `/api/delivery/${org}/app/authorize`,
            {
              subject: guestKey.did,
              paths: ['src/**'],
              except: ['**'],
            },
            { keepalive: false }
          )
        ).status
      ).toBe(400);
      const unsharedWeb = await bob.json(`/api/delivery/${org}/app/authorize`, {
        subject: guestKey.did,
        paths: ['src/main.rs'],
        workspace: ws2.id,
      });
      expect([unsharedWeb.status, await unsharedWeb.text()]).toEqual([
        404,
        NOT_FOUND,
      ]);

      const webAuthRes = await bob.json(`/api/delivery/${org}/app/authorize`, {
        subject: guestKey.did,
        ...selection,
        workspace: ws1.id,
        ttlMs: 240_000,
      });
      expect(webAuthRes.status).toBe(200);
      expect(webAuthRes.headers.get('cache-control')).toBe('private, no-store');
      expect(webAuthRes.headers.get('cdn-cache-control')).toBe('no-store');
      const guestAuth = await webAuthRes.json<{
        token: string;
        expiresAt: number;
        service: string;
        tenant: string;
        repo: string;
      }>();
      expect(guestAuth).toMatchObject({
        service: orgService,
        tenant: orgId,
        repo: 'app',
      });

      // 2. Signed machine delivery authorization: refuses non-read scopes, TTL > 5m, and replayed issue proof.
      const issueUrl = `${dev.base}/api/trusted/${org}/app/delivery/authorize`;
      const makeIssue = (
        overrides: Record<string, unknown> = {},
        workspace?: string
      ) => {
        const req = {
          service: orgService,
          tenant: orgId,
          principal: aliceKey.did,
          subject: ownerDeliveryKey.did,
          kind: 'agent' as const,
          grants: [{ repo: 'app', scopes: ['read' as const], paths: ['**'] }],
          ttlMs: 240_000,
          ...overrides,
        };
        return JSON.stringify({
          request: req,
          proof: proveIssue(aliceKey, req),
          ...(workspace === undefined ? {} : { workspace }),
        });
      };
      const postAuth = (raw: string) =>
        fetch(issueUrl, {
          method: 'POST',
          keepalive: false,
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
      expect(
        (
          await postAuth(
            makeIssue({
              grants: [
                { repo: 'app', scopes: ['read', 'edit'], paths: ['**'] },
              ],
            })
          )
        ).status
      ).toBe(403);
      expect(
        (await postAuth(makeIssue({ ttlMs: 10 * 60 * 1000 }))).status
      ).toBe(400);
      const ownerRaw = makeIssue({}, ws1.id);
      const ownerAuthRes = await postAuth(ownerRaw);
      expect(ownerAuthRes.status).toBe(200);
      expect(ownerAuthRes.headers.get('cache-control')).toBe(
        'private, no-store'
      );
      const ownerAuth = await ownerAuthRes.json<{
        token: string;
        expiresAt: number;
      }>();
      const replayedIssue = await postAuth(ownerRaw);
      expect([
        replayedIssue.status,
        (await replayedIssue.json<{ error: string }>()).error,
      ]).toEqual([403, 'replayed']);

      // 3. End-to-end delivery-v1 via WorkspaceClient (projection, live workspace, checkpoint, retained view, second identity).
      const guestClient = new WorkspaceClient({
        url: `${dev.base}/api/trusted/${org}`,
        tenant: orgId,
        repo: 'app',
        key: guestKey,
        token: guestAuth.token,
        covered: selection,
      });
      const proj = await guestClient.files(ws1.id, {
        projection: 'delivery-v1',
        at: 'current',
      });
      expect(proj.entries.map(([p]) => p)).not.toContain('src/secret.ts');
      expect(proj.entries.map(([p]) => p)).toContain('src/big.ts');
      const cacheControl = async (mode: string) =>
        (
          await fetch(
            `${dev.base}/__test/tenant/${orgId}/delivery-cache?mode=${mode}`,
            { method: 'POST' }
          )
        ).json<{
          hits: number;
          misses: number;
          corruptHits: number;
          cacheErrors: number;
          originErrors: number;
          evictions: number;
        }>();
      const livePin = [
        'workspace',
        ws1.id,
        proj.at.seq,
        proj.at.entry,
        proj.at.membersVersion,
      ] as const;
      // The first large object is absent from both caches. Fail its R2 read,
      // then retry the same selection with a fresh proof.
      await cacheControl('fail-origin');
      const failedRead = await deliveryPost(
        '/api/trusted/delivery/v1/manifest',
        guestKey,
        guestAuth.token,
        { tenant: orgId, repo: 'app', at: livePin, paths: ['src/big.ts'] }
      );
      expect([
        failedRead.res.status,
        failedRead.res.headers.get('cache-control'),
        failedRead.json,
      ]).toEqual([
        503,
        'private, no-store',
        { error: 'unavailable', message: 'unavailable' },
      ]);
      expect((await cacheControl('stats')).originErrors).toBe(1);
      // Keep the row but remove its referenced object. Repair it before retry.
      const bigKey = contentKey(orgId, 'app', {
        path: 'src/big.ts',
        contentId: cid(bigPayload),
      });
      const original = (await probeIn(dev, orgId, {
        op: 'getVersioned',
        key: bigKey,
      })) as { value: string };
      await probeIn(dev, orgId, { op: 'dropObject', key: bigKey });
      try {
        const missing = await deliveryPost(
          '/api/trusted/delivery/v1/manifest',
          guestKey,
          guestAuth.token,
          { tenant: orgId, repo: 'app', at: livePin, paths: ['src/big.ts'] }
        );
        expect([missing.res.status, missing.json]).toEqual([
          500,
          { error: 'invalid_record', message: 'invalid record' },
        ]);
      } finally {
        await probeIn(dev, orgId, {
          op: 'put',
          key: bigKey,
          value: original.value,
        });
      }
      const live = await guestClient.deliver({
        service: orgService,
        at: livePin,
        paths: ['src/big.ts', 'src/main.rs'],
      });
      expect(dec(live.read('src/big.ts') ?? undefined)).toBe(bigPayload);
      expect(dec(live.read('src/main.rs') ?? undefined)).toBe(
        WS_FILES['src/main.rs']
      );
      const fromCp = await guestClient.deliver({
        service: orgService,
        at: ['checkpoint', ws1.id, cp1.seq],
        paths: ['src/main.rs'],
      });
      expect(dec(fromCp.read('src/main.rs') ?? undefined)).toBe(
        WS_FILES['src/main.rs']
      );
      // Out-of-scope path and unshared second workspace are refused.
      expect(
        (
          await wsRefusal(
            guestClient.deliver({
              service: orgService,
              at: ['checkpoint', ws1.id, cp1.seq],
              paths: ['src/secret.ts'],
            })
          )
        ).code
      ).toBe('scope_denied');
      expect(
        (
          await wsRefusal(
            guestClient.files(ws2.id, {
              projection: 'delivery-v1',
              at: 'current',
            })
          )
        ).code
      ).toBe('not_found');

      // 4. Framing, version 426, cross-tenant 404, replay, expiry and revocation.
      const v2 = await fetch(`${dev.base}/api/trusted/delivery/v2/manifest`, {
        method: 'POST',
      });
      expect([
        v2.status,
        v2.headers.get('cache-control'),
        (await v2.json<{ error: string }>()).error,
      ]).toEqual([426, 'private, no-store', 'unsupported_version']);

      const badQuery = await deliveryPost(
        '/api/trusted/delivery/v1/manifest?x=1',
        guestKey,
        guestAuth.token,
        {
          tenant: orgId,
          repo: 'app',
          at: ['view', 'main', 1],
          paths: ['src/main.rs'],
        }
      );
      expect([badQuery.res.status, badQuery.json.error]).toEqual([
        400,
        'malformed',
      ]);

      const foreign = await deliveryPost(
        '/api/trusted/delivery/v1/manifest',
        guestKey,
        guestAuth.token,
        {
          tenant: 'other-tenant',
          repo: 'app',
          at: ['view', 'main', 1],
          paths: ['src/main.rs'],
        }
      );
      expect([
        foreign.res.status,
        foreign.res.headers.get('cache-control'),
        foreign.json,
      ]).toEqual([
        404,
        'private, no-store',
        { error: 'not_found', message: 'not found' },
      ]);

      const firstManifest = await deliveryPost(
        '/api/trusted/delivery/v1/manifest',
        guestKey,
        guestAuth.token,
        {
          tenant: orgId,
          repo: 'app',
          at: ['view', 'main', 1],
          paths: ['src/main.rs'],
        },
        'tha121-replay-nonce-1'
      );
      expect(firstManifest.res.status).toBe(200);
      expect(firstManifest.res.headers.get('cdn-cache-control')).toBe(
        'no-store'
      );
      const replayed = await fetch(
        `${dev.base}/api/trusted/delivery/v1/manifest`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [TOKEN_HEADER]: guestAuth.token,
            [PROOF_HEADER]: firstManifest.proof,
          },
          body: firstManifest.raw,
        }
      );
      expect([
        replayed.status,
        (await replayed.json<{ error: string }>()).error,
      ]).toEqual([403, 'bad_proof']);

      // Move the tenant clock past expiry without waiting for the TTL.
      const shiftMs = Math.max(1, guestAuth.expiresAt - Date.now() + 1000);
      await withTenantClock(shiftMs, async () => {
        const expired = await deliveryPost(
          '/api/trusted/delivery/v1/manifest',
          guestKey,
          guestAuth.token,
          {
            tenant: orgId,
            repo: 'app',
            at: ['view', 'main', 1],
            paths: ['src/main.rs'],
          }
        );
        expect([expired.res.status, expired.json.error]).toEqual([
          403,
          'expired',
        ]);
      });

      // Revoke guest delivery token; immediate refusal even on warm client.
      await closeSession({
        url: `${dev.base}/api/trusted/${org}`,
        tenant: orgId,
        service: orgService,
        actor: guestKey,
        target: { credential: guestAuth.token },
      });
      expect(
        (
          await wsRefusal(
            guestClient.deliver({
              service: orgService,
              at: ['view', 'main', 1],
              paths: ['src/main.rs'],
            })
          )
        ).code
      ).toBe('revoked');

      // 5. Sealed-object edge cache & origin/cache error paths on the >32 KiB R2-backed file.
      const deliverBig = () =>
        new WorkspaceClient({
          url: `${dev.base}/api/trusted/${org}`,
          tenant: orgId,
          repo: 'app',
          key: ownerDeliveryKey,
          token: ownerAuth.token,
        }).deliver({
          service: orgService,
          at: ['checkpoint', ws1.id, cp1.seq],
          paths: ['src/big.ts'],
        });

      await evict(dev, orgId);
      await cacheControl('reset');
      // Cold read fills the sealed cache (or hits existing workerd cache after prior read);
      // test corrupt-frame, corrupt-seal, cache errors, origin error and origin corruption.
      expect(dec((await deliverBig()).read('src/big.ts') ?? undefined)).toBe(
        bigPayload
      );
      await evict(dev, orgId);
      expect(dec((await deliverBig()).read('src/big.ts') ?? undefined)).toBe(
        bigPayload
      );
      expect((await cacheControl('stats')).hits).toBeGreaterThanOrEqual(1);

      await evict(dev, orgId);
      await cacheControl('corrupt-frame');
      expect(dec((await deliverBig()).read('src/big.ts') ?? undefined)).toBe(
        bigPayload
      );
      expect((await cacheControl('stats')).corruptHits).toBeGreaterThanOrEqual(
        1
      );

      await evict(dev, orgId);
      await cacheControl('corrupt-seal');
      expect(dec((await deliverBig()).read('src/big.ts') ?? undefined)).toBe(
        bigPayload
      );
      expect((await cacheControl('stats')).evictions).toBeGreaterThanOrEqual(1);

      await evict(dev, orgId);
      await cacheControl('fail-match');
      expect(dec((await deliverBig()).read('src/big.ts') ?? undefined)).toBe(
        bigPayload
      );
      expect((await cacheControl('stats')).cacheErrors).toBeGreaterThanOrEqual(
        1
      );

      // A failure reaching the tenant must also give a sanitized refusal.
      await fetch(`${dev.base}/__test/tenant/${orgId}/fail?method=delivery`, {
        method: 'POST',
      });
      const originDown = await deliveryPost(
        '/api/trusted/delivery/v1/manifest',
        ownerDeliveryKey,
        ownerAuth.token,
        {
          tenant: orgId,
          repo: 'app',
          at: ['view', 'main', 1],
          paths: ['src/main.rs'],
        }
      );
      expect([
        originDown.res.status,
        originDown.res.headers.get('cache-control'),
        originDown.json,
      ]).toEqual([
        503,
        'private, no-store',
        { error: 'unavailable', message: 'unavailable' },
      ]);

      // Corrupt authoritative seal in backend returns sanitized 500 invalid_record; repair recovers without restart.
      const smallKey = contentKey(orgId, 'app', {
        path: 'src/main.rs',
        contentId: cid(WS_FILES['src/main.rs']),
      });
      const origRecord = (await probeIn(dev, orgId, {
        op: 'get',
        key: smallKey,
      })) as { value: string };
      const origBytes = Uint8Array.from(atob(origRecord.value), (c) =>
        c.charCodeAt(0)
      );
      const parsed = decodeRecord(origBytes) as StoredContent;
      const badCipher = parsed.sealed.ciphertext.slice();
      badCipher[0] ^= 1;
      await probeIn(dev, orgId, {
        op: 'put',
        key: smallKey,
        value: Buffer.from(
          encodeRecord({
            ...parsed,
            sealed: { ...parsed.sealed, ciphertext: badCipher },
          })
        ).toString('base64'),
      });
      try {
        const corruptOrigin = await wsRefusal(
          new WorkspaceClient({
            url: `${dev.base}/api/trusted/${org}`,
            tenant: orgId,
            repo: 'app',
            key: ownerDeliveryKey,
            token: ownerAuth.token,
          }).deliver({
            service: orgService,
            at: ['view', 'main', 1],
            paths: ['src/main.rs'],
          })
        );
        expect(corruptOrigin.status).toBe(500);
        expect(corruptOrigin.code).toBe('invalid_record');
        expect(corruptOrigin.message).not.toContain('src/main.rs');
      } finally {
        await probeIn(dev, orgId, {
          op: 'put',
          key: smallKey,
          value: origRecord.value,
        });
      }
      expect(
        dec(
          (
            await new WorkspaceClient({
              url: `${dev.base}/api/trusted/${org}`,
              tenant: orgId,
              repo: 'app',
              key: ownerDeliveryKey,
              token: ownerAuth.token,
            }).deliver({
              service: orgService,
              at: ['view', 'main', 1],
              paths: ['src/main.rs'],
            })
          ).read('src/main.rs') ?? undefined
        )
      ).toBe(WS_FILES['src/main.rs']);

      // Retain handles for the restart durability check at the end of this file.
      const replayForRestart = await deliveryPost(
        '/api/trusted/delivery/v1/manifest',
        ownerDeliveryKey,
        ownerAuth.token,
        {
          tenant: orgId,
          repo: 'app',
          at: ['view', 'main', 1],
          paths: ['src/main.rs'],
        },
        'tha121-restart-replay-nonce'
      );
      expect(replayForRestart.res.status).toBe(200);
      durableDelivery = {
        revokedToken: guestAuth.token,
        revokedKey: guestKey,
        replayedRaw: replayForRestart.raw,
        replayedProof: replayForRestart.proof,
        activeToken: ownerAuth.token,
        activeKey: ownerDeliveryKey,
      };
    } finally {
      await setMember(alice, org, 'bob@hub.test', []);
    }
  }, 120_000);
});

describe('durability across eviction and dev restart', () => {
  test('TenantObject policy/revocation and workspace state/retries survive eviction and restart', async () => {
    await evict(dev, doTenant);
    await evict(dev, orgId);
    expect(
      value(await call<Outcome<{ version: number }>>(dev, doTenant, 'policy'))
        .version
    ).toBe(1);
    expect(
      dec(
        (await durableWsAgent.client.readFile(durableWsId, 'notes/a.md'))?.bytes
      )
    ).toBe('before\n');

    const beforeRestart = Date.now();
    await dev.restart();

    expect(
      value(await call<Outcome<{ version: number }>>(dev, doTenant, 'policy'))
        .version
    ).toBe(1);
    expect(await call<string>(dev, doTenant, 'did')).toBe(doService);
    const use = (token: string) => {
      const action = {
        scope: 'read' as const,
        tenant: doTenant,
        repo: 'app',
        paths: ['src/a.ts'],
      };
      return call<Outcome>(dev, doTenant, 'whoCan', {
        token,
        action,
        proof: proveAction(doMember, token, action),
      });
    };
    expect(outcomeCode(await use(doRevokedToken))).toBe('revoked');
    const req = {
      service: doService,
      tenant: doTenant,
      principal: doMember.did,
      subject: doMember.did,
      kind: 'human' as const,
      grants: [{ repo: 'app', scopes: ['read' as const], paths: ['src/**'] }],
    };
    const fresh = value(
      await call<Outcome<{ token: string }>>(
        dev,
        doTenant,
        'issue',
        req,
        proveIssue(doMember, req)
      )
    ).token;
    expect(outcomeCode(await use(fresh))).toBe('ok');

    expect(await durableWsAgent.client.get(durableWsId)).toMatchObject({
      name: 'survives',
      seq: 1,
      changed: 1,
      head: durableWsEntry,
    });
    expect(
      await durableWsAgent.client.write(
        durableWsId,
        [{ kind: 'write', path: 'notes/a.md', bytes: enc('before\n') }],
        { retry: 'kept' }
      )
    ).toMatchObject({ seq: 1, retried: true, entry: durableWsEntry });
    await durableWsAgent.client.patch(durableWsId, [
      { path: 'notes/a.md', edits: [{ find: 'before', replace: 'after' }] },
    ]);
    expect(
      dec(
        (await durableWsAgent.client.readFile(durableWsId, 'notes/a.md'))?.bytes
      )
    ).toBe('after\n');

    // THA-36: the restarted tenant object rebuilds the graph from the
    // journal and gives every symbol of the selected file the id it had.
    const rebuilt = await graphOf(alice, graphUrl);
    expect(rebuilt.graph).toMatchObject({
      state: 'ready',
      at: { seq: 2 },
      update: { rebuilt: true, entries: 2 },
    });
    expect(
      Object.fromEntries(
        (rebuilt.graph.file?.symbols ?? []).map((x) => [x.display, x.id])
      )
    ).toEqual(graphIds);

    // THA-53: created release, attribution, evidence and idempotency survive restart.
    if (durableRelease !== undefined) {
      const afterRestartHtml = await (
        await alice.fetch(
          `/${org}/app/releases?tag=${encodeURIComponent(String(durableRelease.req.tag))}`
        )
      ).text();
      expect(afterRestartHtml).toContain('[verified]');
      expect(afterRestartHtml).toContain(durableRelease.id);
      expect(afterRestartHtml).toContain(String(durableRelease.req.notes));
      const retryAfterRestart = await alice.json(
        `/api/releases/${org}/app`,
        durableRelease.req
      );
      expect(retryAfterRestart.status).toBe(200);
      expect(await retryAfterRestart.json()).toMatchObject({
        created: false,
        release: { id: durableRelease.id },
      });
    }

    // Exclude the restart delay so expiry cannot mask a lost revocation or nonce.
    const delivery = durableDelivery;
    if (delivery !== undefined) {
      await withTenantClock(beforeRestart - Date.now(), async () => {
        const readMain = (key: Identity, token: string) =>
          new WorkspaceClient({
            url: `${dev.base}/api/trusted/${org}`,
            tenant: orgId,
            repo: 'app',
            key,
            token,
          }).deliver({
            service: orgService,
            at: ['view', 'main', 1],
            paths: ['src/main.rs'],
          });
        const revokedAfter = await wsRefusal(
          readMain(delivery.revokedKey, delivery.revokedToken)
        );
        expect(revokedAfter.code).toBe('revoked');

        const replayAfter = await fetch(
          `${dev.base}/api/trusted/delivery/v1/manifest`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              [TOKEN_HEADER]: delivery.activeToken,
              [PROOF_HEADER]: delivery.replayedProof,
            },
            body: delivery.replayedRaw,
          }
        );
        expect([
          replayAfter.status,
          (await replayAfter.json<{ error: string }>()).error,
        ]).toEqual([403, 'bad_proof']);

        const freshAfter = await readMain(
          delivery.activeKey,
          delivery.activeToken
        );
        expect(dec(freshAfter.read('src/main.rs') ?? undefined)).toBe(
          WS_FILES['src/main.rs']
        );
      });
    }
  }, 300_000);
});
