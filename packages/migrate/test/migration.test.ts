import {
  AuthorityError,
  describeAttribution,
  proveAction,
  proveIssue,
} from '@thaddeus.run/authority';
import { Client } from '@thaddeus.run/client';
import { Identity } from '@thaddeus.run/identity';
import { type HeadRecord, type Op, signHead, signOp } from '@thaddeus.run/log';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { Platform } from '@thaddeus.run/platform';
import {
  encodeRecord,
  type EncryptedObject,
  unwrapKey,
} from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  checkGraph,
  checkRecord,
  CONSENT_DOMAIN,
  decodeConsent,
  type Evidence,
  type EvidenceKind,
  evidenceRecords,
  graphOf,
  MAX_CONSENT_MS,
  Migrator,
  restoreArchive,
  signConsent,
  type Source,
  TRANSFER,
  transfer,
  verifyArchive,
  verifyEvidence,
} from '../src';
import {
  Author,
  buildPatches,
  bytes,
  contains,
  keyless,
  migrateRepo,
  readSource,
  refused,
  service,
  steps,
  storedBytes,
  tempDir,
  tenant,
  text,
} from './helpers';

const HOUR = 60 * 60 * 1000;
const ID = (c: string) => c.repeat(64);

function resignConsent(owner: Identity, payload: unknown): string {
  const raw = JSON.stringify(payload);
  const sig = owner.sign(bytes(`${CONSENT_DOMAIN}\n${raw}`));
  return `thm1.${Buffer.from(raw).toString('base64url')}.${Buffer.from(sig).toString('base64url')}`;
}

async function createWorld() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const owner = Identity.fromSeed(seed);
  const delegate = Identity.create();
  const server = keyless();
  const web = await Author.create(server, owner, 'acme/web');
  await web.publish({
    'README.md': 'hello readme',
    'src/main.rs': 'fn main() {}',
  });
  await web.publish({ 'src/main.rs': 'fn main() { println!("hi"); }' });
  await web.grant(delegate);
  const guest = await Author.join(server, delegate, 'acme/web');
  const guestHeads = await guest.commit(
    { 'src/auth.rs': 'fn login() { secret_login_body() }' },
    { shareWith: owner }
  );
  await web.land(guestHeads);
  await web.client.pull('acme/web', web.repo, new MemoryBackend());
  await web.publish({ 'README.md': null });
  await web.client.createView('acme/web', web.repo, 'release', [
    ...web.repo.log.heads('main'),
  ]);
  const source = await readSource(server, owner, 'acme/web');
  return { seed, owner, delegate, server, web, source };
}

async function checkout(source: Source, owner: Identity, view: string) {
  const out: Record<string, string> = {};
  const tip = source.views.find((v) => v.view === view)?.history.at(-1);
  for (const entry of tip?.entries ?? []) {
    out[entry.path] = text(await source.plaintext(owner, entry));
  }
  return out;
}

async function acmeService(
  owner: Identity,
  delegate: Identity,
  backend?: MemoryBackend | FileBackend
) {
  const s = await service({ backend });
  await tenant(s, 'acme', [
    { who: owner, repos: ['web'] },
    { who: delegate, repos: ['web'] },
  ]);
  return s;
}

let shared: Awaited<ReturnType<typeof createWorld>>;
beforeAll(async () => {
  shared = await createWorld();
});

describe('consent tokens and evidence verification', () => {
  test('consent tokens round-trip, reject tampering and invalid schemas, and cap lifetime', async () => {
    const owner = Identity.create();
    const svc = Identity.create().did;
    const input = {
      service: svc,
      tenant: 'acme',
      repo: 'web',
      source: { server: 'https://keyless.example', repo: 'acme/web' },
      views: [
        { view: 'release', version: 0, head: ID('b'), revisions: [ID('1')] },
        {
          view: 'main',
          version: 1,
          head: ID('a'),
          revisions: [ID('2'), ID('3')],
        },
      ],
      now: Date.UTC(2026, 10, 6),
    };
    const token = signConsent(owner, input);
    const consent = decodeConsent(token);
    expect(consent.source.owner).toBe(owner.did);
    expect(consent.service).toBe(svc);
    expect(consent.transfer).toBe(TRANSFER);
    expect(consent.views.map((v) => v.view)).toEqual(['main', 'release']);
    expect(consent.expiresAt - consent.issuedAt).toBe(24 * HOUR);
    expect(Object.isFrozen(consent)).toBe(true);

    const [prefix, payload, sig] = token.split('.');
    const body = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const edited = Buffer.from(
      JSON.stringify({ ...body, repo: 'api' })
    ).toString('base64url');
    for (const bad of [
      `${prefix}.${edited}.${sig}`,
      resignConsent(Identity.create(), body),
      'thm2.a.b',
      `${prefix}.${payload}`,
      resignConsent(owner, { ...body, extra: 1 }),
      resignConsent(owner, { ...body, transfer: 'service-decrypts' }),
      resignConsent(owner, { ...body, views: [...body.views].reverse() }),
      resignConsent(owner, {
        ...body,
        views: body.views.map((v: { revisions: string[] }, i: number) =>
          i === 0 ? { ...v, revisions: v.revisions.slice(1) } : v
        ),
      }),
      resignConsent(owner, { ...body, views: [] }),
      resignConsent(owner, { ...body, tenant: 'Acme' }),
    ]) {
      await refused(() => decodeConsent(bad), 'invalid_consent');
    }
    await refused(
      () => decodeConsent(resignConsent(owner, { ...body, v: 2 })),
      'unsupported_format'
    );

    expect(() =>
      signConsent(owner, { ...input, lifetimeMs: MAX_CONSENT_MS + 1 })
    ).toThrow();
    const longest = decodeConsent(
      signConsent(owner, { ...input, lifetimeMs: MAX_CONSENT_MS })
    );
    expect(longest.expiresAt - longest.issuedAt).toBe(MAX_CONSENT_MS);
    await refused(
      () => signConsent(owner, { ...input, lifetimeMs: 0 }),
      'invalid_consent'
    );
  });

  test('checkRecord, checkGraph, and verifyEvidence reject forged, miskeyed, unreachable, and conflicting records', async () => {
    const { owner, source } = shared;
    const consent = decodeConsent(
      source.consent(owner, {
        service: Identity.create().did,
        tenant: 'acme',
        repo: 'web',
      })
    );
    const records = evidenceRecords(source.evidence);
    const ops = records.filter((r) => r.kind === 'op');
    const [opA, opB] = ops;
    const obj = records.find((r) => r.kind === 'object')!;
    for (const record of records) checkRecord(record);

    const forgedOp = await refused(
      () =>
        checkRecord({
          ...opA,
          record: { ...(opA.record as Op), sig: new Uint8Array(64) },
        }),
      'invalid_evidence'
    );
    expect(forgedOp.message).toBe(`operation ${opA.key} does not verify`);

    const badObj = await refused(
      () =>
        checkRecord({
          ...obj,
          record: {
            ...(obj.record as EncryptedObject),
            ciphertext: bytes('other ciphertext'),
          },
        }),
      'invalid_evidence'
    );
    expect(badObj.message).toBe(
      'an encrypted object is not addressed by its ciphertext'
    );
    await refused(
      () => checkRecord({ ...opA, key: opB.key }),
      'invalid_evidence'
    );
    await refused(
      () =>
        checkRecord({
          ...opA,
          kind: 'commit' as unknown as EvidenceKind,
        }),
      'invalid_evidence'
    );

    const graph = graphOf(source.evidence);
    expect(graph.objects.length).toBe(source.evidence.objects.length);
    for (const ref of graph.objects) {
      expect(Object.keys(ref).sort()).toEqual(['id', 'plaintext_id']);
    }
    const verified = verifyEvidence(source.evidence, consent);
    expect(checkGraph(graph, consent)).toEqual(verified);
    // checkGraph trusts op signatures checked earlier by checkRecord.
    expect(
      checkGraph(
        {
          ...graph,
          ops: graph.ops.map((o) => ({ ...o, sig: new Uint8Array(64) })),
        },
        consent
      )
    ).toEqual(verified);

    const stray = signOp(
      {
        path: 'stray.txt',
        parents: [],
        lamport: 0,
        at: '2026-12-01T00:00:00.000Z',
        payload: null,
      },
      owner
    );
    checkRecord({ kind: 'op', key: stray.id, record: stray });
    const unreachable = await refused(
      () => checkGraph({ ...graph, ops: [...graph.ops, stray] }, consent),
      'invalid_evidence'
    );
    expect(unreachable.message).toBe(
      `operation ${stray.id} is not reachable from a pinned head`
    );

    const badHead = await refused(
      () =>
        verifyEvidence(
          {
            ...source.evidence,
            heads: source.evidence.heads.map(
              (h, i): HeadRecord =>
                i === 0 ? { ...h, sig: new Uint8Array(64) } : h
            ),
          },
          consent
        ),
      'invalid_evidence'
    );
    expect(badHead.message).toBe(
      'main: bad_signature: head signature is invalid'
    );

    const [good, other, ...rest] = source.evidence.objects;
    const twin = { ...good, plaintext_id: other.plaintext_id };
    const twinErr = await refused(
      () =>
        verifyEvidence(
          { ...source.evidence, objects: [good, twin, ...rest] },
          consent
        ),
      'invalid_evidence'
    );
    expect(twinErr.message).toBe(
      `encrypted object ${good.id} names two plaintext ids`
    );
    await refused(
      () =>
        verifyEvidence(
          {
            ...source.evidence,
            objects: [
              { ...twin, ciphertext: bytes('forged ciphertext') },
              ...rest,
              good,
            ],
          },
          consent
        ),
      'invalid_evidence'
    );
  });
});

describe('migration lifecycle, authorization, and recovery', () => {
  test('full migration verifies history, cuts over with attribution, exports deterministically, restores rollback, and leaks no secrets', async () => {
    const { seed, owner, delegate, source } = shared;
    const s = await acmeService(owner, delegate);
    const main = source.views[0];
    expect(source.views.map((v) => v.view)).toEqual(['main', 'release']);
    expect(main.chain.map((h) => h.version)).toEqual([0, 1, 2, 3, 4]);

    const token = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    expect(decodeConsent(token).transfer).toBe('owner-decrypts');
    const st = await steps(s, owner, 'acme', 'web');
    const progress = await s.migrator.begin(st.edit, token, source.evidence);
    expect(progress.files).toBe(source.files().length);
    expect(progress.missing).toBe(progress.files);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');

    expect(await transfer(source, owner, s.migrator, st.edit, token)).toEqual({
      stored: progress.files,
      present: 0,
      remaining: 0,
    });
    expect(await s.migrator.missing(st.edit)).toEqual([]);

    await buildPatches(s.migrator, st);
    const report = await s.migrator.verify(st.read);
    expect(report.views.map((v) => v.view)).toEqual(['main', 'release']);
    expect(report.views[0]?.versions.map((v) => v.head)).toEqual(
      main.chain.map((h) => h.id)
    );
    expect(report.views[0]?.versions.map((v) => v.revision)).toEqual(
      main.history.map((h) => h.revision)
    );
    expect(report.views[0]?.versions.map((v) => v.files)).toEqual([
      0, 2, 2, 3, 2,
    ]);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('verified');

    const cut = await s.migrator.cutover(st.integrate, await source.latest());
    expect(cut.views.map((v) => [v.view, v.head.version])).toEqual([
      ['main', 4],
      ['release', 0],
    ]);
    const head = (await s.authority.head('acme', 'web', 'main'))!;
    expect(head.revision).toBe(main.history.at(-1)?.revision ?? '');
    expect(describeAttribution(head)).toMatchObject({
      recordedBy: s.authority.did,
      requestedBy: { principal: owner.did },
      signedBy: [],
    });
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('cutover');

    const served: Record<string, string> = {};
    for (const entry of await s.migrator.tree(st.read, 'main')) {
      served[entry.path] = text(
        await s.migrator.read(st.read, 'main', entry.path)
      );
    }
    const expected = await checkout(source, owner, 'main');
    expect(served).toEqual(expected);
    expect(served).toEqual({
      'src/auth.rs': 'fn login() { secret_login_body() }',
      'src/main.rs': 'fn main() { println!("hi"); }',
    });

    const archive = await s.migrator.export(st.read);
    expect(await s.migrator.export(st.read)).toBe(archive);
    const checked = verifyArchive(archive, { service: s.authority.did });
    expect(checked.report).toEqual(report);

    const parsed = JSON.parse(archive);
    const [firstFile, ...otherFiles] = parsed.files;
    await refused(
      () =>
        verifyArchive(
          JSON.stringify({ ...parsed, report: { ...parsed.report, bytes: 0 } })
        ),
      'mismatch'
    );
    await refused(
      () =>
        verifyArchive(
          JSON.stringify({
            ...parsed,
            files: [
              {
                ...firstFile,
                data: Buffer.from('edited').toString('base64url'),
              },
              ...otherFiles,
            ],
          })
        ),
      'content_mismatch'
    );
    await refused(
      () => verifyArchive(JSON.stringify({ ...parsed, files: otherFiles })),
      'incomplete'
    );
    await refused(
      () => verifyArchive(archive, { service: Identity.create().did }),
      'wrong_service'
    );

    const sigs = (e: Evidence) =>
      [
        ...e.heads.map((h) => `${h.id}:${Buffer.from(h.sig).toString('hex')}`),
        ...e.ops.map((o) => `${o.id}:${Buffer.from(o.sig).toString('hex')}`),
        ...e.caps.map((c) => Buffer.from(c.sig).toString('hex')),
        ...e.objects.map((o) => o.id),
      ].sort();
    expect(sigs(checked.evidence)).toEqual(sigs(source.evidence));

    const restoredBackend = new MemoryBackend();
    await restoreArchive(archive, restoredBackend);
    const restored = await new Platform().openDurable(
      'acme/web',
      restoredBackend
    );
    expect(restored.headRecords.history('main').map((h) => h.id)).toEqual(
      main.chain.map((h) => h.id)
    );
    const restoredFiles: Record<string, string> = {};
    for (const [path, { ref }] of restored.log.materialize('main', owner)) {
      if (ref !== null) {
        restoredFiles[path] = text(await restored.store.get(ref, owner));
      }
    }
    expect(restoredFiles).toEqual(expected);

    const stored = await storedBytes(s.backend as MemoryBackend);
    expect(stored.length).toBeGreaterThan(0);
    expect(contains(stored, seed)).toBe(false);
    for (const cap of source.evidence.caps) {
      if (cap.grantee === owner.did) {
        expect(contains(stored, unwrapKey(cap, owner))).toBe(false);
      }
    }
    for (const plain of [
      'secret_login_body',
      'println!("hi")',
      'hello readme',
    ]) {
      expect(contains(stored, bytes(plain))).toBe(false);
    }
  });

  test('ownership, consent binding, expiry, and per-step scope enforcement', async () => {
    const { owner, delegate, server, source } = shared;
    const s = await acmeService(owner, delegate);
    const target = { service: s.authority.did, tenant: 'acme', repo: 'web' };
    const mine = await steps(s, owner, 'acme', 'web');
    const theirs = await steps(s, delegate, 'acme', 'web');

    expect(() => source.consent(delegate, target)).toThrow(/owned by/);
    const forged = signConsent(delegate, {
      ...target,
      source: { server: server.url, repo: 'acme/web' },
      views: source.pinned(),
    });
    await refused(
      s.migrator.begin(theirs.edit, forged, source.evidence),
      'not_owner'
    );

    const token = source.consent(owner, target, {
      now: s.clock.now(),
      lifetimeMs: HOUR,
    });
    await refused(
      s.migrator.begin(theirs.edit, token, source.evidence),
      'not_owner'
    );
    await refused(
      s.migrator.begin(
        mine.edit,
        source.consent(owner, { ...target, service: Identity.create().did }),
        source.evidence
      ),
      'wrong_service'
    );
    await refused(
      s.migrator.begin(
        mine.edit,
        source.consent(owner, { ...target, repo: 'api' }),
        source.evidence
      ),
      'wrong_target'
    );
    await refused(
      s.migrator.begin(mine.read, token, source.evidence),
      'scope_denied'
    );
    await refused(s.migrator.verify(mine.edit), 'scope_denied');
    await refused(s.migrator.cutover(mine.read, []), 'scope_denied');

    const narrowReq = {
      service: s.authority.did,
      tenant: 'acme',
      principal: owner.did,
      subject: owner.did,
      kind: 'human' as const,
      grants: [{ repo: 'web', scopes: ['edit' as const], paths: ['src/**'] }],
    };
    const issued = await s.authority.issue(
      narrowReq,
      proveIssue(owner, narrowReq, { now: s.clock.now() })
    );
    const narrowAct = {
      scope: 'edit' as const,
      tenant: 'acme',
      repo: 'web',
      paths: ['src/**'],
    };
    const narrowEdit = await s.authority.authorize(
      issued.token,
      narrowAct,
      proveAction(owner, issued.token, narrowAct, { now: s.clock.now() })
    );
    await refused(
      s.migrator.begin(narrowEdit, token, source.evidence),
      'scope_denied'
    );

    const reader = Identity.create();
    const roSvc = await service();
    await tenant(roSvc, 'acme', [
      { who: reader, repos: ['web'], scopes: ['read'] },
    ]);
    let policyErr: unknown;
    try {
      await steps(roSvc, reader, 'acme', 'web', ['read', 'edit']);
    } catch (e) {
      policyErr = e;
    }
    expect(policyErr).toBeInstanceOf(AuthorityError);
    expect((policyErr as AuthorityError).code).toBe('policy_denied');

    // Client refuses to upload plaintext to a service the consent does not name.
    const otherSvc = await service();
    await tenant(otherSvc, 'acme', [{ who: owner, repos: ['web'] }]);
    const there = await steps(otherSvc, owner, 'acme', 'web');
    await refused(
      transfer(source, owner, otherSvc.migrator, there.edit, token),
      'wrong_service'
    );
    expect(await otherSvc.backend.list('trusted/')).toEqual([]);

    await s.migrator.begin(mine.edit, token, source.evidence);
    await refused(s.migrator.missing(theirs.edit), 'not_owner');
    await refused(
      transfer(source, owner, s.migrator, theirs.edit, token),
      'not_owner'
    );
    await refused(s.migrator.rollback(theirs.integrate), 'not_owner');

    const otherServer = keyless('http://tools.test');
    const tools = await Author.create(otherServer, delegate, 'guest/tools');
    await tools.publish({ 'tool.sh': 'echo tool' });
    const theirSource = await readSource(otherServer, delegate, 'guest/tools');
    await refused(
      s.migrator.begin(
        theirs.edit,
        theirSource.consent(delegate, target),
        theirSource.evidence
      ),
      'wrong_state'
    );
    expect((await s.migrator.status('acme', 'web'))?.consent).toBe(
      decodeConsent(token).id
    );

    s.clock.advance(HOUR);
    const [first] = await s.migrator.missing(mine.edit);
    await refused(
      s.migrator.put(mine.edit, {
        ...first,
        bytes: await source.plaintext(owner, first),
      }),
      'expired'
    );
  });

  test('begin, upload, and verify reject corrupted, mismatched, or incomplete evidence and files', async () => {
    const { owner, delegate, server, source } = shared;
    const s = await acmeService(owner, delegate);
    const token = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const st = await steps(s, owner, 'acme', 'web');
    const e = source.evidence;

    const stray = await Author.create(keyless(), owner, 'acme/stray');
    const strayIds = await stray.commit({ 'x.txt': null });
    const extra = stray.repo.log.ops().filter((o) => strayIds.includes(o.id));
    const [firstOp, ...restOps] = e.ops;
    const resigned = e.heads.map((h) =>
      signHead(
        {
          repo: h.repo,
          view: h.view,
          version: h.version,
          previous: h.previous,
          heads: h.heads,
        },
        delegate
      )
    );
    for (const bad of [
      { ...e, ops: restOps },
      { ...e, ops: [...e.ops, ...extra] },
      { ...e, ops: [{ ...firstOp, sig: new Uint8Array(64) }, ...restOps] },
      { ...e, caps: [...e.caps, { ...e.caps[0], sig: new Uint8Array(64) }] },
      { ...e, heads: resigned },
    ]) {
      await refused(s.migrator.begin(st.edit, token, bad), 'invalid_evidence');
    }
    const wrongConsent = signConsent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
      source: { server: server.url, repo: 'acme/web' },
      views: source.pinned().map((v) => ({
        ...v,
        revisions: v.revisions.map((r, i) => (i === 1 ? '0'.repeat(64) : r)),
      })),
    });
    await refused(s.migrator.begin(st.edit, wrongConsent, e), 'mismatch');
    expect(await s.migrator.status('acme', 'web')).toBeNull();

    await s.migrator.begin(st.edit, token, e);
    const [file] = await s.migrator.missing(st.edit);
    const right = await source.plaintext(owner, file);
    await refused(
      s.migrator.put(st.edit, { ...file, bytes: bytes('wrong') }),
      'content_mismatch'
    );
    await refused(
      s.migrator.put(st.edit, {
        ...file,
        path: 'elsewhere.txt',
        bytes: right,
      }),
      'not_in_evidence'
    );
    expect(await s.migrator.put(st.edit, { ...file, bytes: right })).toBe(
      'stored'
    );
    expect(await s.migrator.put(st.edit, { ...file, bytes: right })).toBe(
      'present'
    );
    await refused(s.migrator.verify(st.read), 'incomplete');
    await refused(
      s.migrator.cutover(st.integrate, await source.latest()),
      'wrong_state'
    );
    await refused(s.migrator.export(st.read), 'wrong_state');

    await transfer(source, owner, s.migrator, st.edit, token);
    const opKey = (await s.backend.list('migrate/acme/')).find((k) =>
      k.includes('/evidence/op/')
    )!;
    await s.backend.delete(opKey);
    const fresh = await s.reopen();
    const again = await steps(fresh, owner, 'acme', 'web');
    await buildPatches(fresh.migrator, again);
    await refused(fresh.migrator.verify(again.read), 'invalid_evidence');
  });

  test('moving source blocks cutover while keyless clients keep working, then new consent transfers only new files', async () => {
    const { owner, delegate, server, web, source } = await createWorld();
    const api = await Author.create(server, owner, 'acme/api');
    await api.publish({ 'index.ts': 'export {}' });
    const s = await acmeService(owner, delegate);
    const token = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const st = await steps(s, owner, 'acme', 'web');
    await s.migrator.begin(st.edit, token, source.evidence);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    await s.migrator.verify(st.read);

    await web.publish({ 'src/late.rs': 'fn late() {}' });
    await refused(
      s.migrator.cutover(st.integrate, await source.latest()),
      'source_moved'
    );

    const oldClient = new Client(server.url, owner, server.fetch);
    const { repo } = await oldClient.clone('acme/web', new MemoryBackend());
    expect(repo.log.materialize('main', owner).has('src/late.rs')).toBe(true);
    const { repo: apiRepo } = await oldClient.clone(
      'acme/api',
      new MemoryBackend()
    );
    expect(apiRepo.headRecords.history('main')).toHaveLength(2);

    const newer = await readSource(server, owner, 'acme/web');
    const token2 = newer.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    expect(
      (await s.migrator.begin(st.edit, token2, newer.evidence)).missing
    ).toBe(1);
    expect(await transfer(newer, owner, s.migrator, st.edit, token2)).toEqual({
      stored: 1,
      present: 0,
      remaining: 0,
    });
    await buildPatches(s.migrator, st);
    await s.migrator.verify(st.read);
    const cut = await s.migrator.cutover(st.integrate, await newer.latest());
    expect(cut.views.find((v) => v.view === 'main')?.head.version).toBe(5);
    expect(await s.migrator.read(st.read, 'main', 'src/late.rs')).toEqual(
      bytes('fn late() {}')
    );
  });

  test('interrupted import and interrupted cutover resume across restarts on disk', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const { owner, delegate, source } = shared;
      const s = await acmeService(owner, delegate, new FileBackend(dir));
      const token = source.consent(owner, {
        service: s.authority.did,
        tenant: 'acme',
        repo: 'web',
      });
      const st = await steps(s, owner, 'acme', 'web');
      const total = (await s.migrator.begin(st.edit, token, source.evidence))
        .files;
      expect(
        await transfer(source, owner, s.migrator, st.edit, token, { limit: 2 })
      ).toEqual({ stored: 2, present: 0, remaining: total - 2 });

      const after = await s.reopen();
      const st2 = await steps(after, owner, 'acme', 'web');
      expect(
        (await after.migrator.begin(st2.edit, token, source.evidence)).missing
      ).toBe(total - 2);
      expect((await after.migrator.status('acme', 'web'))?.seq).toBe(0);
      expect(
        await transfer(source, owner, after.migrator, st2.edit, token)
      ).toEqual({ stored: total - 2, present: 0, remaining: 0 });
      await buildPatches(after.migrator, st2);
      await after.migrator.verify(st2.read);

      const main = source.views.find((v) => v.view === 'main')!;
      for (const version of main.history.slice(0, 2)) {
        await after.authority.advance(st2.integrate, {
          view: 'main',
          expectedVersion: version.version === 0 ? null : version.version - 1,
          revision: version.revision,
          changedPaths: version.entries.map((e) => e.path),
        });
      }
      const third = await after.reopen();
      const st3 = await steps(third, owner, 'acme', 'web');
      const cut = await third.migrator.cutover(
        st3.integrate,
        await source.latest()
      );
      expect(cut.views.find((v) => v.view === 'main')?.head.version).toBe(4);
      expect(
        (await third.migrator.cutover(st3.integrate, [])).views.map(
          (v) => v.head.id
        )
      ).toEqual(cut.views.map((v) => v.head.id));
    } finally {
      cleanup();
    }
  });

  test('rollback withdraws trusted state before and after cutover until trusted history diverges', async () => {
    const owner = Identity.create();
    const server = keyless('http://rollback.test');
    const web = await Author.create(server, owner, 'acme/web');
    await web.publish({ 'src/main.rs': 'fn main() {}' });
    const source = await readSource(server, owner, 'acme/web');
    const s = await service();
    await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
    const token = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const st = await steps(s, owner, 'acme', 'web');
    await s.migrator.begin(st.edit, token, source.evidence);
    await transfer(source, owner, s.migrator, st.edit, token);
    expect((await s.backend.list('trusted/acme/')).length).toBeGreaterThan(0);
    expect((await s.migrator.rollback(st.integrate)).state).toBe('rolled_back');
    expect(await s.backend.list('trusted/acme/')).toEqual([]);
    expect((await s.backend.list('migrate/acme/')).length).toBeGreaterThan(0);
    await refused(s.migrator.tree(st.read, 'main'), 'wrong_state');
    expect(
      await checkout(await readSource(server, owner, 'acme/web'), owner, 'main')
    ).toEqual(await checkout(source, owner, 'main'));

    // Cut over, roll back, re-migrate with a new version, then diverge.
    const first = await migrateRepo(s, source, owner);
    await s.migrator.rollback(first.st.integrate);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('rolled_back');

    await web.publish({ 'src/next.rs': 'fn next() {}' });
    const newer = await readSource(server, owner, 'acme/web');
    const second = await migrateRepo(s, newer, owner);
    expect(second.cut.views.find((v) => v.view === 'main')?.head.version).toBe(
      2
    );

    await s.authority.advance(second.st.integrate, {
      view: 'main',
      expectedVersion: 2,
      revision: 'f'.repeat(64),
      changedPaths: ['src/next.rs'],
    });
    await refused(s.migrator.rollback(second.st.integrate), 'diverged');
  });

  test('independent tenants with the same repository name migrate and roll back without interference', async () => {
    const { owner, delegate, source: a } = shared;
    const s = await acmeService(owner, delegate);
    const other = Identity.create();
    const betaServer = keyless('http://beta.test');
    const lib = await Author.create(betaServer, other, 'beta/web');
    await lib.publish({ 'lib.rs': 'pub fn beta() {}' });
    await tenant(s, 'beta', [{ who: other, repos: ['web'] }]);
    const b = await readSource(betaServer, other, 'beta/web');

    const ta = a.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const tb = b.consent(other, {
      service: s.authority.did,
      tenant: 'beta',
      repo: 'web',
    });
    const sa = await steps(s, owner, 'acme', 'web');
    const sb = await steps(s, other, 'beta', 'web');
    await refused(s.migrator.begin(sb.edit, ta, a.evidence), 'wrong_target');
    await refused(
      s.migrator.begin(sb.edit, tb, a.evidence),
      'invalid_evidence'
    );

    await s.migrator.begin(sa.edit, ta, a.evidence);
    await s.migrator.begin(sb.edit, tb, b.evidence);
    await transfer(b, other, s.migrator, sb.edit, tb);
    await transfer(a, owner, s.migrator, sa.edit, ta, { limit: 1 });
    await buildPatches(s.migrator, sb);
    await s.migrator.verify(sb.read);
    await refused(s.migrator.patches(sa.read, sa.edit, 200), 'incomplete');
    await refused(s.migrator.verify(sa.read), 'incomplete');
    await s.migrator.cutover(sb.integrate, await b.latest());
    await transfer(a, owner, s.migrator, sa.edit, ta);
    await buildPatches(s.migrator, sa);
    await s.migrator.verify(sa.read);
    await s.migrator.cutover(sa.integrate, await a.latest());

    expect((await s.migrator.tree(sb.read, 'main')).map((e) => e.path)).toEqual(
      ['lib.rs']
    );
    expect((await s.migrator.tree(sa.read, 'main')).map((e) => e.path)).toEqual(
      ['src/auth.rs', 'src/main.rs']
    );
    await s.migrator.rollback(sa.integrate);
    expect(text(await s.migrator.read(sb.read, 'main', 'lib.rs'))).toBe(
      'pub fn beta() {}'
    );
    await refused(s.migrator.tree(sa.read, 'main'), 'wrong_state');
  });

  test('unsupported format versions are refused and a fresh Migrator reads existing backend state', async () => {
    const { owner, delegate, source } = shared;
    const s = await acmeService(owner, delegate);
    const { st } = await migrateRepo(s, source, owner);

    const second = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
    });
    expect((await second.tree(st.read, 'main')).length).toBe(2);
    expect(verifyArchive(await second.export(st.read)).report.files).toBe(
      source.files().length
    );

    const stateKey = (await s.backend.list('migrate/acme/'))
      .filter((k) => k.includes('/state/'))
      .sort()
      .at(-1)!;
    const state = await s.migrator.status('acme', 'web');
    await s.backend.put(stateKey, encodeRecord({ ...state, v: 2 }));
    await refused(s.migrator.status('acme', 'web'), 'unsupported_format');
    await s.backend.put(stateKey, encodeRecord(state));

    const formatKey = (await s.backend.list('trusted/acme/')).find((k) =>
      k.endsWith('/format')
    )!;
    await s.migrator.rollback(st.integrate);
    await s.backend.put(
      formatKey,
      encodeRecord({ format: 'thaddeus.trusted-repo.v2' })
    );
    const token2 = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    await refused(
      s.migrator.begin(st.edit, token2, source.evidence),
      'unsupported_format'
    );
    await refused(
      () =>
        verifyArchive(
          JSON.stringify({ format: 'thaddeus.migration-archive.v2' })
        ),
      'unsupported_format'
    );
  });
});
