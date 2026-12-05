import { proveAction } from '@thaddeus.run/authority';
import { Identity, ready } from '@thaddeus.run/identity';
import {
  EVIDENCE_PART_BYTES,
  EVIDENCE_PART_RECORDS,
  type EvidenceRecord,
  MISSING_LIMIT,
} from '@thaddeus.run/migrate';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import {
  createOrg,
  seedOrg,
  setMember,
  tenantIdOf,
  userIdOf,
} from './support/hub';
import { evidenceParts, migrateSteps } from './support/migrate';
import {
  evidenceRecords,
  type Keyless,
  readSource,
  type Source,
  sourceRepo,
  transferTo,
} from './support/source';
import { call } from './support/trusted';

let dev: Dev;
let alice: CookieJar;
let aliceKey: Identity;
let source: Keyless;
// A source holding one 16 MiB file, and its owner's read of it.
const SIXTEEN = 16 * 1024 * 1024;
let sixteen: Keyless;
let sixteenRead: Source;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
let orgId: string;

// A repository of `org`, as HubClient names it.
const at = (repo: string): HubTarget => ({ org, tenant: orgId, repo });

const NOT_FOUND = '{"error":"not_found"}';
const UPDATE_CLI =
  'this organization needs a newer thaddeus CLI; update the CLI and run the command again';

function hex(length: number): string {
  return [...crypto.getRandomValues(new Uint8Array(length / 2))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// An organization whose tenant ID is not its handle, as every organization
// made from now on is. Seeded straight into Postgres, so the test picks the
// ID.
const beta = `beta-${crypto.randomUUID().slice(0, 6)}`;
const betaId = `org-${hex(36)}`;
// An organization made before tenant IDs: its ID is its handle.
const legacy = `old-${crypto.randomUUID().slice(0, 6)}`;

async function link(email: string, key: Identity): Promise<void> {
  const res = await fetch(`${dev.base}/__test/link-key`, {
    method: 'POST',
    body: JSON.stringify({ userId: await userIdOf(dev, email), did: key.did }),
  });
  expect(res.status).toBe(200);
}

async function refusedWith(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    if (error instanceof HubRefusal) return `${error.status} ${error.code}`;
    throw error;
  }
}

// Posts `body` as JSON signed by `signer` under `domain`, as a CLI signs a
// resolve or prepare request, and answers the status and the body text.
async function signedPost(
  path: string,
  domain: string,
  body: unknown,
  signer: Identity
): Promise<{ status: number; text: string }> {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const res = await fetch(`${dev.base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-thaddeus-signature': signBody(signer, domain, bytes),
    },
    body: bytes,
  });
  return { status: res.status, text: await res.text() };
}

// A refusal as `<status> <code>`, or `200` for an answer.
function codeOf(res: { status: number; text: string }): string {
  if (res.status === 200) return '200';
  return `${res.status} ${(JSON.parse(res.text) as { error: string }).error}`;
}

async function repositoryRows(id: string, name: string): Promise<number> {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    const rows = await sql`
      select 1 from repository where org = ${id} and name = ${name}`;
    return rows.length;
  } finally {
    await sql.end();
  }
}

beforeAll(async () => {
  await ready();
  aliceKey = Identity.create();
  // Built and read before the hub starts: doing that in this process takes
  // close to 1 GB at its peak, which beside the hub's dev server on a small
  // host gets the server killed.
  sixteen = await sourceRepo(
    aliceKey,
    'acme/sixteen',
    [{ 'small.txt': 's\n', 'big.txt': 'S'.repeat(SIXTEEN) }],
    { maxRequestBodyBytes: 64 * 1024 * 1024 }
  );
  sixteenRead = await readSource(sixteen, aliceKey, 'acme/sixteen');
  Bun.gc(true);
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  orgId = await tenantIdOf(dev, org);
  await link('alice@hub.test', aliceKey);
  await seedOrg(dev, {
    id: betaId,
    handle: beta,
    adminEmail: 'alice@hub.test',
  });
  await seedOrg(dev, {
    id: legacy,
    handle: legacy,
    adminEmail: 'alice@hub.test',
  });
  source = await sourceRepo(aliceKey, 'acme/web', [
    { 'src/a.ts': 'export const a = 1;\n', 'README.md': '# web\n' },
    { 'src/a.ts': 'export const a = 2;\n', 'secret/key.txt': 'hunter2\n' },
  ]);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

describe('signed migration routes', () => {
  test('a migration through open, evidence parts, finish, upload, patches, verify and cutover reaches cutover', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(at('web'), {
      server: source.url,
      repo: 'acme/web',
    });
    expect(service.startsWith('did:key:z')).toBe(true);
    const token = await hub.issue(at('web'), service);
    const migration = hub.migration(at('web'), token, service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, {
      service,
      tenant: orgId,
      repo: 'web',
    });
    const opened = await migration.open(consent);
    expect(opened.received).toBe(0);
    // Parts of about 1 KiB, so the evidence goes up in several requests.
    const records = evidenceRecords(read.evidence);
    const parts = evidenceParts(records, 1024);
    expect(parts.length).toBeGreaterThan(2);
    let received = 0;
    for (const part of parts) {
      const progress = await migration.evidence(part);
      expect(progress.consent).toBe(opened.consent);
      expect(progress.received).toBeGreaterThan(received);
      received = progress.received;
    }
    expect(received).toBe(records.length);
    const finished = await migration.finish();
    expect(finished.files).toBe(4);
    expect(finished.missing).toBe(4);
    expect(await migration.missing(1)).toHaveLength(1);
    const sent = await transferTo(read, aliceKey, migration, consent);
    expect(sent).toEqual({ stored: 4, present: 0, remaining: 0 });
    expect(await migration.missing()).toEqual([]);
    // Two versions, each changing two paths: four patches, one a request.
    const built: number[] = [];
    for (;;) {
      const progress = await migration.patches(1);
      built.push(progress.built);
      expect(progress.total).toBe(4);
      if (progress.done) break;
    }
    expect(built).toEqual([1, 2, 3, 4]);
    // Four files, one a request; the request that checks the last answers
    // with the report.
    const checked: number[] = [];
    let progress = await migration.verifyNext(1);
    while (!progress.done) {
      checked.push(progress.checked);
      progress = await migration.verifyNext(1);
    }
    expect(checked).toEqual([1, 2, 3]);
    expect(progress.report.target).toEqual({
      service,
      tenant: orgId,
      repo: 'web',
    });
    await migration.cutover(await read.latest());
    expect((await migration.status())?.state).toBe('cutover');
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      const [row] = await sql<
        { source_server: string; cutover_at: Date | null }[]
      >`
        select source_server, cutover_at from repository where org = ${orgId} and name = 'web'`;
      expect(row?.source_server).toBe(source.url);
      expect(row?.cutover_at).not.toBeNull();
    } finally {
      await sql.end();
    }
    const listed = JSON.parse(
      await (await alice.fetch('/api/orgs')).text()
    ) as {
      org: string;
      repositories: { name: string }[];
    }[];
    expect(
      listed.find((o) => o.org === org)?.repositories.map((r) => r.name)
    ).toEqual(['web']);
  });

  test('the old begin step answers 410 cli_too_old', async () => {
    // What thaddeus 0.1.12-alpha sends: the whole evidence in one begin,
    // then one file per put.
    const message =
      'This hub needs a newer thaddeus to migrate: the latest nightly, or 0.1.13-alpha or newer. Update thaddeus and run the command again.';
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(at('old'), {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(at('old'), service);
    const migration = hub.migration(at('old'), token, service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, {
      service,
      tenant: orgId,
      repo: 'old',
    });
    // The CLI no longer has a begin step, so sign one as 0.1.12-alpha did.
    const begun = await hub
      .step(
        at('old'),
        token,
        'begin',
        'edit',
        encodeRecord({ consent, evidence: read.evidence })
      )
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(begun).toBeInstanceOf(HubRefusal);
    expect((begun as HubRefusal).status).toBe(410);
    expect((begun as HubRefusal).code).toBe('cli_too_old');
    expect((begun as HubRefusal).message).toBe(message);
    for (const step of ['begin', 'put?path=a&content=b']) {
      const res = await fetch(
        `${dev.base}/api/trusted/${org}/old/migrate/${step}`,
        {
          method: 'POST',
          body: new Uint8Array([1, 2, 3]),
        }
      );
      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ code: 'cli_too_old', message });
    }
    // Nothing reached the tenant: the repository has no migration yet.
    expect(await migration.status()).toBeNull();
  });

  test('an evidence part over 8 MiB is refused with 413 unless it holds one record', async () => {
    // The hub answers before reading the whole body and the connection
    // closes, so this client keeps its own connections out of the pool the
    // later tests reuse.
    const hub = new HubClient(dev.base, aliceKey, (request) =>
      fetch(request, { keepalive: false })
    );
    const service = await hub.prepare(at('huge'), {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(at('huge'), service);
    const migration = hub.migration(at('huge'), token, service);
    const read = await readSource(source, aliceKey, 'acme/web');
    await migration.open(
      read.consent(aliceKey, { service, tenant: orgId, repo: 'huge' })
    );
    const padded = (...sizes: number[]): EvidenceRecord[] =>
      sizes.map((size, i) => ({
        kind: 'op',
        key: `padding-${i}`,
        record: 'x'.repeat(size),
      }));
    // An object whose ciphertext does not hash to its id.
    const object = (size: number): EvidenceRecord[] => [
      {
        kind: 'object',
        key: 'forged',
        record: { id: 'forged', ciphertext: new Uint8Array(size) },
      },
    ];
    // Under the bound, or over it with one record, a part reaches the
    // migrator, which refuses the record itself.
    expect(
      await refusedWith(migration.evidence(padded(EVIDENCE_PART_BYTES - 4096)))
    ).toBe('400 invalid_evidence');
    expect(
      await refusedWith(migration.evidence(object(EVIDENCE_PART_BYTES + 1)))
    ).toBe('400 invalid_evidence');
    // Over it with two records, or over 17 MiB with one, it is refused.
    const half = EVIDENCE_PART_BYTES / 2;
    expect(await refusedWith(migration.evidence(padded(half, half)))).toBe(
      '413 too_large'
    );
    expect(
      await refusedWith(migration.evidence(object(17 * 1024 * 1024 + 1)))
    ).toBe('413 too_large');
  });

  test('an evidence part of more than 4,000 records is refused with 413', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(at('counted'), {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(at('counted'), service);
    const migration = hub.migration(at('counted'), token, service);
    const read = await readSource(source, aliceKey, 'acme/web');
    await migration.open(
      read.consent(aliceKey, { service, tenant: orgId, repo: 'counted' })
    );
    const records = (count: number): EvidenceRecord[] =>
      Array.from({ length: count }, (_, i) => ({
        kind: 'op',
        key: `small-${i}`,
        record: 'x',
      }));
    // At the cap a part reaches the migrator, which refuses the records
    // themselves; one more and the hub refuses the part before it.
    expect(
      await refusedWith(migration.evidence(records(EVIDENCE_PART_RECORDS)))
    ).toBe('400 invalid_evidence');
    expect(
      await refusedWith(migration.evidence(records(EVIDENCE_PART_RECORDS + 1)))
    ).toBe('413 too_large');
  });

  test('an upload of several files, and of one large file alone, stores them', async () => {
    // A 5 MiB file, uploaded in a batch of its own below. Its bytes, and
    // its encrypted object in the evidence, travel raw after a small header.
    const large = 'L'.repeat(5 * 1024 * 1024);
    const bulk = await sourceRepo(
      aliceKey,
      'acme/bulk',
      [
        {
          'a.txt': 'a\n',
          'b.bin': 'b\0\x01\n',
          'c.txt': 'c\n',
          'large.txt': large,
        },
      ],
      { maxRequestBodyBytes: 64 * 1024 * 1024 }
    );
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(at('bulk'), {
      server: bulk.url,
      repo: 'acme/bulk',
    });
    const token = await hub.issue(at('bulk'), service);
    const migration = hub.migration(at('bulk'), token, service);
    const read = await readSource(bulk, aliceKey, 'acme/bulk');
    const consent = read.consent(aliceKey, {
      service,
      tenant: orgId,
      repo: 'bulk',
    });
    await migrateSteps(migration, read, aliceKey, consent, { stop: 'finish' });
    // A limit lowers the page and says more remain; one over MISSING_LIMIT
    // is cut to it, not refused.
    const first = await migration.missingPage(2);
    expect(first.files).toHaveLength(2);
    expect(first.more).toBe(true);
    const all = await migration.missingPage(MISSING_LIMIT + 1);
    expect(all.files.map((f) => f.path)).toEqual([
      'a.txt',
      'b.bin',
      'c.txt',
      'large.txt',
    ]);
    expect(all.more).toBe(false);
    const upload = async (files: typeof all.files) =>
      Promise.all(
        files.map(async (f) => ({
          ...f,
          bytes: await read.plaintext(aliceKey, f),
        }))
      );
    // The migrator hashes every file's bytes, so a file cut at the wrong
    // offset would be refused as content_mismatch.
    const small = await upload(all.files.slice(0, 3));
    expect(await migration.putMany(small)).toEqual({ stored: 3, present: 0 });
    expect(await migration.putMany(small)).toEqual({ stored: 0, present: 3 });
    const alone = await upload(all.files.slice(3));
    expect(alone.map((f) => f.bytes.byteLength)).toEqual([large.length]);
    expect(await migration.putMany(alone)).toEqual({ stored: 1, present: 0 });
    expect(await migration.missingPage()).toEqual({ files: [], more: false });
    // A file of exactly 16 MiB passes the body bound and the framing and
    // reaches the migrator, which hashes it: these bytes are not a.txt's.
    const [a] = all.files;
    expect(
      await refusedWith(
        migration.putMany([
          {
            path: 'a.txt',
            contentId: a?.contentId ?? '',
            bytes: new Uint8Array(16 * 1024 * 1024),
          },
        ])
      )
    ).toBe('403 content_mismatch');
  }, 120_000);

  test('patches without a read proof is refused', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(at('proofs'), {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(at('proofs'), service);
    const migration = hub.migration(at('proofs'), token, service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, {
      service,
      tenant: orgId,
      repo: 'proofs',
    });
    await migration.open(consent);
    await migration.evidence(evidenceRecords(read.evidence));
    await migration.finish();
    await transferTo(read, aliceKey, migration, consent);
    const query = { limit: '1' };
    const patches = (body: Uint8Array) =>
      refusedWith(
        hub.step(at('proofs'), token, 'patches', 'edit', body, query)
      );
    const readProof = (
      client: HubClient,
      step = 'patches',
      scope: 'read' | 'edit' = 'read'
    ) =>
      client.prove(at('proofs'), token, step, scope, new Uint8Array(), query);
    // No read proof at all, or a body that is no record.
    expect(await patches(new Uint8Array())).toBe('400 malformed');
    expect(await patches(encodeRecord({}))).toBe('400 malformed');
    // A read proof from a key the credential was not issued to.
    const stranger = new HubClient(dev.base, Identity.create());
    expect(
      await patches(encodeRecord({ read: await readProof(stranger) }))
    ).toBe('403 bad_proof');
    // An edit proof where the read proof belongs, and a read proof made for
    // another request.
    expect(
      await patches(
        encodeRecord({ read: await readProof(hub, 'patches', 'edit') })
      )
    ).toBe('403 scope_denied');
    expect(
      await patches(encodeRecord({ read: await readProof(hub, 'verify') }))
    ).toBe('403 scope_denied');
    // The step builds one patch with a fresh read proof, and refuses the
    // same proof a second time.
    const once = await readProof(hub);
    expect(await patches(encodeRecord({ read: once }))).toBe('ok');
    expect(await patches(encodeRecord({ read: once }))).toBe('403 replayed');
    expect((await migration.patches(1)).built).toBe(2);
  });

  test('a key that is not linked gets nothing', async () => {
    const hub = new HubClient(dev.base, Identity.create());
    expect(
      await refusedWith(
        hub.prepare(at('other'), { server: source.url, repo: 'acme/web' })
      )
    ).toBe('403 not_linked');
    const service = await new HubClient(dev.base, aliceKey).prepare(
      at('web2'),
      {
        server: source.url,
        repo: 'acme/web',
      }
    );
    expect(await refusedWith(hub.issue(at('web2'), service))).toBe(
      '403 not_a_member'
    );
  });

  test('a proof made for another request, or used twice, is refused', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub
      .prepare(at('web'), { server: source.url, repo: 'acme/web' })
      .catch(() => '');
    // web is cut over, so prepare refuses; take the service DID from web2.
    const did =
      service !== ''
        ? service
        : await hub.prepare(at('web2'), {
            server: source.url,
            repo: 'acme/web',
          });
    const token = await hub.issue(at('web'), did);
    const path = `/api/trusted/${org}/web/migrate/status`;
    const send = async (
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
        base64url(
          new TextEncoder().encode(
            JSON.stringify(proveAction(aliceKey, token, action))
          )
        );
      const res = await fetch(`${dev.base}${path}`, {
        method: 'POST',
        headers: { 'x-thaddeus-token': token, 'x-thaddeus-proof': signed },
        body: new Uint8Array(),
      });
      return { status: res.status, body: await res.text(), proof: signed };
    };
    expect(
      (await send(`/api/trusted/${org}/web/migrate/verify`, new Uint8Array()))
        .status
    ).toBe(403);
    expect((await send(path, new Uint8Array([1, 2, 3]))).status).toBe(403);
    const ok = await send(path, new Uint8Array());
    expect(ok.status).toBe(200);
    const again = await send(path, new Uint8Array(), ok.proof);
    expect(again.status).toBe(403);
    expect(again.body).toContain('replayed');
  });

  test('a member who is not an admin cannot start a migration', async () => {
    expect(
      (
        await setMember(alice, org, 'bob@hub.test', [
          { repo: 'web', scopes: ['read'], paths: ['**'] },
        ])
      ).status
    ).toBe(204);
    const bobKey = Identity.create();
    await link('bob@hub.test', bobKey);
    expect(
      await refusedWith(
        new HubClient(dev.base, bobKey).prepare(at('mine'), {
          server: source.url,
          repo: 'acme/web',
        })
      )
    ).toBe('403 not_an_admin');
  });

  test("another admin's key cannot open a consent the owner signed", async () => {
    expect(
      (await setMember(alice, org, 'carol@hub.test', [], true)).status
    ).toBe(204);
    const carolKey = Identity.create();
    await link('carol@hub.test', carolKey);
    const carol = new HubClient(dev.base, carolKey);
    const service = await carol.prepare(at('web3'), {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await carol.issue(at('web3'), service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, {
      service,
      tenant: orgId,
      repo: 'web3',
    });
    expect(
      await refusedWith(
        carol.migration(at('web3'), token, service).open(consent)
      )
    ).toBe('403 not_owner');
  });

  test('an upload of a file over 16 MiB is refused with 413', async () => {
    // One file may be up to 16 MiB. This body is under the 17 MiB bound on
    // an upload, so the tenant object reads the header and refuses it.
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(at('web2'), {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(at('web2'), service);
    const migration = hub.migration(at('web2'), token, service);
    expect(
      await refusedWith(
        migration.putMany([
          {
            path: 'big.bin',
            contentId: 'x',
            bytes: new Uint8Array(16 * 1024 * 1024 + 1),
          },
        ])
      )
    ).toBe('413 too_large');
  });

  test('rollback withdraws the repository from the dashboard', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const service = await hub.prepare(at('web2'), {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(at('web'), service);
    await hub.migration(at('web'), token, service).rollback();
    const listed = JSON.parse(
      await (await alice.fetch('/api/orgs')).text()
    ) as {
      org: string;
      repositories: { name: string }[];
    }[];
    expect(listed.find((o) => o.org === org)?.repositories).toEqual([]);
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      const [row] = await sql<{ withdrawn_at: Date | null }[]>`
        select withdrawn_at from repository where org = ${orgId} and name = 'web'`;
      expect(row?.withdrawn_at).not.toBeNull();
    } finally {
      await sql.end();
    }
  });

  test('a rollback the hub failed to record can be run again', async () => {
    // As if the tenant rolled back but the hub's own write failed after.
    const sql = postgres(dev.postgres.url, { max: 1 });
    try {
      await sql`update repository set withdrawn_at = null where org = ${orgId} and name = 'web'`;
      const hub = new HubClient(dev.base, aliceKey);
      const service = await hub.prepare(at('web2'), {
        server: source.url,
        repo: 'acme/web',
      });
      const token = await hub.issue(at('web'), service);
      expect(
        await refusedWith(hub.migration(at('web'), token, service).rollback())
      ).toBe('ok');
      const [row] = await sql<{ withdrawn_at: Date | null }[]>`
        select withdrawn_at from repository where org = ${orgId} and name = 'web'`;
      expect(row?.withdrawn_at).not.toBeNull();
    } finally {
      await sql.end();
    }
  });

  test('a withdrawn name takes back only the source it came from', async () => {
    // The tenant keeps web's signed history after the rollback above, and
    // another source's history would never extend it.
    const hub = new HubClient(dev.base, aliceKey);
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
  });
});

describe('resolve', () => {
  test('a linked admin learns the tenant ID behind a handle', async () => {
    expect(await new HubClient(dev.base, aliceKey).resolve(beta)).toEqual({
      tenant: betaId,
      handle: beta,
    });
  });

  test('a key outside the organization gets what a handle that never existed gets', async () => {
    await signInByMagicLink(dev.base, 'erin@hub.test');
    const erinKey = Identity.create();
    await link('erin@hub.test', erinKey);
    const ask = (handle: string, key: Identity) =>
      signedPost(
        `/api/trusted/${handle}/resolve`,
        RESOLVE_DOMAIN,
        { did: key.did, org: handle, at: Date.now() },
        key
      );
    expect(await ask(beta, erinKey)).toEqual({ status: 404, text: NOT_FOUND });
    expect(await ask('no-such-org', aliceKey)).toEqual({
      status: 404,
      text: NOT_FOUND,
    });
  });

  test('the key, the signature, the clock and the body are checked', async () => {
    const path = `/api/trusted/${beta}/resolve`;
    const body = (changes: Record<string, unknown> = {}) => ({
      did: aliceKey.did,
      org: beta,
      at: Date.now(),
      ...changes,
    });
    expect(
      await refusedWith(
        new HubClient(dev.base, Identity.create()).resolve(beta)
      )
    ).toBe('403 not_linked');
    // Signed by another key than the one it names, and by the right key
    // under the prepare domain.
    expect(
      codeOf(await signedPost(path, RESOLVE_DOMAIN, body(), Identity.create()))
    ).toBe('403 bad_proof');
    expect(
      codeOf(await signedPost(path, PREPARE_DOMAIN, body(), aliceKey))
    ).toBe('403 bad_proof');
    expect(
      codeOf(
        await signedPost(
          path,
          RESOLVE_DOMAIN,
          body({ at: Date.now() - 10 * 60 * 1000 }),
          aliceKey
        )
      )
    ).toBe('403 stale_proof');
    expect(
      codeOf(await signedPost(path, RESOLVE_DOMAIN, body({ org }), aliceKey))
    ).toBe('400 malformed');
    // The same request, made right, is answered.
    expect(
      codeOf(await signedPost(path, RESOLVE_DOMAIN, body(), aliceKey))
    ).toBe('200');
  });
});

describe('an organization whose tenant ID is not its handle', () => {
  test('a CLI that signs the handle as the tenant is told to update', async () => {
    // The prepare body of a CLI from before tenant IDs: no tenant.
    const prepared = await signedPost(
      `/api/trusted/${beta}/old/migrate/prepare`,
      PREPARE_DOMAIN,
      {
        did: aliceKey.did,
        org: beta,
        repo: 'old',
        source: { server: source.url, repo: 'acme/web' },
        at: Date.now(),
      },
      aliceKey
    );
    expect(prepared.status).toBe(426);
    expect(JSON.parse(prepared.text)).toEqual({
      error: 'update_cli',
      message: UPDATE_CLI,
    });
    expect(await repositoryRows(betaId, 'old')).toBe(0);
    // Its issue request names the handle as the tenant.
    const service = await call<string>(dev, betaId, 'did');
    expect(
      await refusedWith(
        new HubClient(dev.base, aliceKey).issue(
          { org: beta, tenant: beta, repo: 'old' },
          service
        )
      )
    ).toBe('426 update_cli');
  });

  test('a CLI that signs the tenant ID moves a repository in, and it reads back', async () => {
    const hub = new HubClient(dev.base, aliceKey);
    const { tenant, handle } = await hub.resolve(beta);
    const target: HubTarget = { org: handle, tenant, repo: 'web' };
    const service = await hub.prepare(target, {
      server: source.url,
      repo: 'acme/web',
    });
    const token = await hub.issue(target, service);
    const migration = hub.migration(target, token, service);
    const read = await readSource(source, aliceKey, 'acme/web');
    const consent = read.consent(aliceKey, { service, tenant, repo: 'web' });
    await migration.open(consent);
    await migration.evidence(evidenceRecords(read.evidence));
    await migration.finish();
    expect(
      (await transferTo(read, aliceKey, migration, consent)).remaining
    ).toBe(0);
    // The patches step's read proof names the tenant ID too.
    while (!(await migration.patches(1)).done);
    expect((await migration.verify()).target).toEqual({
      service,
      tenant: betaId,
      repo: 'web',
    });
    await migration.cutover(await read.latest());
    expect((await migration.status())?.state).toBe('cutover');

    const raw = await alice.fetch(`/api/raw/${beta}/web/src/a.ts`);
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe('export const a = 2;\n');
    const tree = await alice.fetch(`/api/tree/${beta}/web`);
    expect(tree.status).toBe(200);
    const { entries } = JSON.parse(await tree.text()) as {
      entries: { path: string }[];
    };
    expect(entries.map((e) => e.path).sort()).toEqual([
      'README.md',
      'secret/key.txt',
      'src/a.ts',
    ]);
  });

  test('prepare naming another tenant ID is malformed', async () => {
    expect(
      await refusedWith(
        new HubClient(dev.base, aliceKey).prepare(
          { org: beta, tenant: `org-${hex(36)}`, repo: 'wrong' },
          { server: source.url, repo: 'acme/web' }
        )
      )
    ).toBe('400 malformed');
    expect(await repositoryRows(betaId, 'wrong')).toBe(0);
  });
});

describe('an organization whose tenant ID is its handle', () => {
  test('a CLI that signs the handle as the tenant still runs prepare, issue and status', async () => {
    const prepared = await signedPost(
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
    expect(prepared.status).toBe(200);
    const { service } = decodeRecord(
      new TextEncoder().encode(prepared.text)
    ) as { service: string };
    // That CLI names the handle wherever it names a tenant.
    const old: HubTarget = { org: legacy, tenant: legacy, repo: 'web' };
    const hub = new HubClient(dev.base, aliceKey);
    const token = await hub.issue(old, service);
    expect(await hub.migration(old, token, service).status()).toBeNull();
  });
});

test('a name that is no organization is a 404 before any tenant object', async () => {
  const hub = new HubClient(dev.base, aliceKey);
  expect(
    await refusedWith(
      hub.issue(
        { org: 'no-such-org', tenant: 'no-such-org', repo: 'web' },
        'did:key:zX'
      )
    )
  ).toBe('404 not_found');
  expect(
    await refusedWith(
      hub
        .migration(
          { org: 'no-such-org', tenant: 'no-such-org', repo: 'web' },
          'thc1.x',
          'did:key:zX'
        )
        .status()
    )
  ).toBe('404 not_found');
});

test('an import in progress keeps its source until it is rolled back', async () => {
  const hub = new HubClient(dev.base, aliceKey);
  await hub.prepare(at('pend'), { server: source.url, repo: 'acme/web' });
  expect(
    await refusedWith(
      hub.prepare(at('pend'), { server: 'http://other.test', repo: 'x/y' })
    )
  ).toBe('409 pending');
  expect(
    await refusedWith(
      hub.prepare(at('pend'), { server: source.url, repo: 'acme/web' })
    )
  ).toBe('ok');
});

test('of two machines naming different sources at once, one gets the repository', async () => {
  const other = Identity.create();
  await link('alice@hub.test', other);
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    for (const name of ['race1', 'race2', 'race3']) {
      const [mine, theirs] = await Promise.all([
        refusedWith(
          new HubClient(dev.base, aliceKey).prepare(at(name), {
            server: source.url,
            repo: 'acme/web',
          })
        ),
        refusedWith(
          new HubClient(dev.base, other).prepare(at(name), {
            server: 'http://other.test',
            repo: 'x/y',
          })
        ),
      ]);
      expect([mine, theirs].sort()).toEqual(['409 pending', 'ok']);
      const [row] = await sql<{ source_server: string }[]>`
        select source_server from repository where org = ${orgId} and name = ${name}`;
      expect(row?.source_server).toBe(
        mine === 'ok' ? source.url : 'http://other.test'
      );
    }
  } finally {
    await sql.end();
  }
});

test('one admin preparing two repositories at once keeps both grants', async () => {
  const sql = postgres(dev.postgres.url, { max: 1 });
  try {
    for (const round of [1, 2, 3]) {
      const names = [`pair${round}a`, `pair${round}b`];
      await Promise.all(
        names.map((name) =>
          new HubClient(dev.base, aliceKey).prepare(at(name), {
            server: source.url,
            repo: 'acme/web',
          })
        )
      );
      const [row] = await sql<{ grants: { repo: string }[] }[]>`
        select m.grants from member m join "user" u on u.id = m.user_id
        where m.org = ${orgId} and u.email = 'alice@hub.test'`;
      expect(row?.grants.map((g) => g.repo)).toEqual(
        expect.arrayContaining(names)
      );
    }
  } finally {
    await sql.end();
  }
});

test('a body over the limit is cut off while it streams in', async () => {
  // Up to 200 MiB with no Content-Length. The hub must stop reading at the
  // 32 MiB limit and answer, not read everything first. Each MiB waits 5 ms
  // first, at most 200 MiB/s: unpaced, a fast runner (Blacksmith) handed
  // all 200 MiB to the dev proxy in under 100 ms, before the Worker could
  // answer, so the count said nothing about the cutoff. Paced, the limit
  // falls at about 160 ms and chunk 100 at about 500 ms, while a hub that
  // read everything would still take all 200.
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent >= 200) {
        controller.close();
        return;
      }
      await Bun.sleep(5);
      sent += 1;
      controller.enqueue(chunk);
    },
  });
  const res = await fetch(`${dev.base}/api/trusted/${org}/web/migrate/upload`, {
    method: 'POST',
    body,
    keepalive: false,
  });
  // The hub answers 413 and closes the upload. Alchemy's dev proxy is still
  // writing the body then, and sometimes answers 502 itself ("Worker request
  // failed: write EPIPE"), so either status passes here; what matters is
  // that reading stopped. test/signed-request.test.ts pins the 413.
  expect([413, 502]).toContain(res.status);
  expect(sent).toBeLessThan(100);
});

// Last in the file: it holds the most memory in this process and in the hub's
// dev server, and on a small host the server may not outlive it.
test('a 16 MiB file migrates end to end, its evidence and its upload each alone', async () => {
  const size = SIXTEEN;
  const hub = new HubClient(dev.base, aliceKey);
  const service = await hub.prepare(at('sixteen'), {
    server: sixteen.url,
    repo: 'acme/sixteen',
  });
  const token = await hub.issue(at('sixteen'), service);
  const migration = hub.migration(at('sixteen'), token, service);
  // Record what each evidence part and upload batch held.
  const parts: EvidenceRecord[][] = [];
  const sendPart = migration.evidence.bind(migration);
  migration.evidence = (records) => {
    parts.push([...records]);
    return sendPart(records);
  };
  const batches: number[][] = [];
  const sendBatch = migration.putMany.bind(migration);
  migration.putMany = (files) => {
    batches.push(files.map((f) => f.bytes.byteLength));
    return sendBatch(files);
  };
  const read = sixteenRead;
  const consent = read.consent(aliceKey, {
    service,
    tenant: orgId,
    repo: 'sixteen',
  });
  const run = await migrateSteps(migration, read, aliceKey, consent);
  expect(run.finished).toMatchObject({ files: 2, missing: 2 });
  expect(run.cutover?.views.find((v) => v.view === 'main')?.head.version).toBe(
    1
  );
  // The big file's encrypted object went up in a part of its own, and
  // the file in a batch of its own.
  const objects = parts.flat().filter((r) => r.kind === 'object');
  expect(objects).toHaveLength(2);
  expect(
    parts.filter(
      (part) =>
        part.length === 1 &&
        part[0]?.kind === 'object' &&
        ((part[0].record as { ciphertext: Uint8Array }).ciphertext.byteLength ??
          0) > size
    )
  ).toHaveLength(1);
  expect(batches).toContainEqual([size]);
  const raw = await alice.fetch(`/api/raw/${org}/sixteen/big.txt`);
  expect(raw.status).toBe(200);
  const bytes = new Uint8Array(await raw.arrayBuffer());
  expect(bytes.byteLength).toBe(size);
  expect(bytes.every((b) => b === 0x53)).toBe(true);
}, 240_000);
