import type { Authorization } from '@thaddeus.run/authority';
import { Client } from '@thaddeus.run/client';
import { Identity } from '@thaddeus.run/identity';
import type { Op } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import {
  decodeRecord,
  encodeRecord,
  type EncryptedObject,
} from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  BATCH_BYTES,
  BATCH_FILES,
  boundTarget,
  decodeConsent,
  type EvidenceRecord,
  evidenceRecords,
  type FileRef,
  type FileUpload,
  type MigrationTarget,
  Migrator,
  signConsent,
  Source,
  transfer,
  transferTo,
  VERIFY_BYTES,
  VERIFY_FILES,
  verifyArchive,
} from '../src';
import { digest } from '../src/codec';
import { Inventory } from '../src/report';
import { chunkOf, holds, readMeta, writeSummary } from '../src/summary';
import {
  audited,
  Author,
  buildPatches,
  bytes,
  keyless,
  readSource,
  refused,
  service,
  steps,
  tenant,
} from './helpers';

const OLDER_HUB =
  'This migration began on an older hub. Roll it back and start again.';

// A MemoryBackend that remembers every key read and written and every
// prefix scanned (`list` scans too), so a test can say which stored records
// a step touched and in what order it wrote them.
class Counting extends MemoryBackend {
  readonly gets: string[] = [];
  readonly scans: string[] = [];
  readonly writes: string[] = [];

  override async get(key: string): Promise<Uint8Array | undefined> {
    this.gets.push(key);
    return super.get(key);
  }

  override async put(key: string, value: Uint8Array): Promise<void> {
    this.writes.push(key);
    return super.put(key, value);
  }

  override async putIfAbsent(key: string, value: Uint8Array): Promise<boolean> {
    this.writes.push(key);
    return super.putIfAbsent(key, value);
  }

  override async openScan(prefix: string) {
    this.scans.push(prefix);
    return super.openScan(prefix);
  }

  forget(): void {
    this.gets.length = 0;
    this.scans.length = 0;
  }
}

// The reads a step made of the migrator's own records, and the reads the
// authority made of its tenant's policy and revocation logs before deciding.
function ownReads(backend: Counting): string[] {
  return backend.gets.filter((key) => !key.startsWith('authority/'));
}
function tenantReads(backend: Counting): string[] {
  return backend.gets.filter((key) => key.startsWith('authority/'));
}

function parts<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

// Sends the evidence as the hub's client does: open, parts, finish.
async function inParts(
  migrator: Migrator,
  edit: Authorization,
  token: string,
  records: readonly EvidenceRecord[],
  size = 50
) {
  await migrator.openEvidence(edit, token);
  for (const part of parts(records, size)) {
    await migrator.addEvidence(edit, part);
  }
  return migrator.finishEvidence(edit);
}

// A keyless repository with enough records for several parts of 50: forty
// files on main, then a version that changes, deletes and adds some. The
// service identity is returned so a second service can accept the same
// consent.
async function sizable(options: { backend?: MemoryBackend } = {}) {
  const owner = Identity.create();
  const server = keyless();
  const web = await Author.create(server, owner, 'acme/web');
  const first: Record<string, string> = {};
  for (let i = 0; i < 40; i++) {
    first[`src/file-${String(i).padStart(2, '0')}.ts`] =
      `export const v${i} = ${i};`;
  }
  await web.publish(first);
  await web.publish({
    'src/file-00.ts': 'export const v0 = "changed";',
    'src/file-01.ts': null,
    'docs/readme.md': 'the docs',
  });
  const identity = Identity.create();
  const s = await service({ identity, backend: options.backend });
  await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
  const source = await readSource(server, owner, 'acme/web');
  const token = source.consent(owner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, owner, 'acme', 'web');
  const records = evidenceRecords(source.evidence);
  const consent = decodeConsent(token).id;
  return { owner, identity, s, source, token, st, records, consent };
}

function firstOf(
  records: readonly EvidenceRecord[],
  kind: EvidenceRecord['kind']
): EvidenceRecord {
  const found = records.find((r) => r.kind === kind);
  if (found === undefined) throw new Error(`no ${kind} record`);
  return found;
}

describe('evidence in parts', () => {
  test('evidence sent in parts of 50 migrates to the same report digest as begin', async () => {
    const { owner, identity, s, source, token, st, records, consent } =
      await sizable();
    expect(records.length).toBeGreaterThan(100);

    const begun = await s.migrator.begin(st.edit, token, source.evidence);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    const viaBegin = await s.migrator.verify(st.read);

    // A second service with the same identity accepts the same consent.
    const other = await service({ identity });
    await tenant(other, 'acme', [{ who: owner, repos: ['web'] }]);
    const ot = await steps(other, owner, 'acme', 'web');
    expect(await other.migrator.openEvidence(ot.edit, token)).toEqual({
      consent,
      received: 0,
    });
    let received = 0;
    for (const part of parts(records, 50)) {
      received += part.length;
      expect(await other.migrator.addEvidence(ot.edit, part)).toEqual({
        consent,
        received,
      });
    }
    expect((await other.migrator.status('acme', 'web'))?.state).toBe(
      'receiving'
    );
    expect(await other.migrator.finishEvidence(ot.edit)).toEqual(begun);
    expect((await other.migrator.status('acme', 'web'))?.state).toBe(
      'importing'
    );
    await transfer(source, owner, other.migrator, ot.edit, token);
    await buildPatches(other.migrator, ot);
    expect(await other.migrator.verify(ot.read)).toEqual(viaBegin);
    const digest = (await s.migrator.status('acme', 'web'))?.report;
    expect(digest).toBeString();
    expect((await other.migrator.status('acme', 'web'))?.report).toBe(digest);
  });

  test('after finishEvidence, missing and put read no evidence record', async () => {
    const backend = new Counting();
    const { owner, s, source, token, st, records } = await sizable({
      backend,
    });
    const progress = await inParts(s.migrator, st.edit, token, records);

    backend.forget();
    const missing = await s.migrator.missing(st.edit);
    expect(missing).toHaveLength(progress.files);
    expect(await s.migrator.missing(st.edit, 3)).toEqual(missing.slice(0, 3));
    const [first, second] = missing;
    if (first === undefined || second === undefined) {
      throw new Error('need two missing files');
    }
    expect(
      await s.migrator.put(st.edit, {
        ...first,
        bytes: await source.plaintext(owner, first),
      })
    ).toBe('stored');
    const read = backend.gets.filter((k) => k.startsWith('migrate/'));
    expect(read.filter((k) => k.includes('/evidence/'))).toEqual([]);
    expect(read.filter((k) => k.includes('/index/'))).toEqual([]);

    // One put reads one file chunk to learn the file belongs.
    const bytes = await source.plaintext(owner, second);
    backend.forget();
    await s.migrator.put(st.edit, { ...second, bytes });
    expect(
      backend.gets.filter(
        (k) => k.includes('/summary/') && k.includes('/files/')
      )
    ).toHaveLength(1);
    expect(backend.gets.filter((k) => k.includes('/evidence/'))).toEqual([]);
  });

  test('a part with a forged op is refused and nothing from it is stored', async () => {
    const { s, token, st, records, consent } = await sizable();
    await s.migrator.openEvidence(st.edit, token);
    const before = [...(await s.backend.list('migrate/'))].sort();

    const ops = records.filter((r) => r.kind === 'op');
    const [op, other] = ops;
    if (op === undefined || other === undefined) throw new Error('need ops');
    const good = records.filter((r) => r.kind !== 'op').slice(0, 30);
    const forged = {
      ...op,
      record: { ...(op.record as Op), sig: new Uint8Array(64) },
    };
    await refused(
      s.migrator.addEvidence(st.edit, [...good, forged, other]),
      'invalid_evidence'
    );
    // A record the client files under a key that is not its own.
    await refused(
      s.migrator.addEvidence(st.edit, [...good, { ...op, key: other.key }]),
      'invalid_evidence'
    );
    expect([...(await s.backend.list('migrate/'))].sort()).toEqual(before);

    // The same part without the bad records goes in.
    expect(await s.migrator.addEvidence(st.edit, [...good, op])).toEqual({
      consent,
      received: good.length + 1,
    });
  });

  test('a record sent with a v field of its own is stored as version 1', async () => {
    const { s, token, st, records } = await sizable();
    const op = firstOf(records, 'op');
    // Extra fields pass the per-record check, so a client could send one
    // named like the storage version.
    const tagged = records.map((r) =>
      r === op ? ({ ...r, v: 2 } as EvidenceRecord) : r
    );
    const progress = await inParts(s.migrator, st.edit, token, tagged);
    expect(progress.files).toBeGreaterThan(0);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');
  });

  test('an object sent again naming other plaintext is refused', async () => {
    const { s, token, st, records } = await sizable();
    await s.migrator.openEvidence(st.edit, token);
    const objects = records.filter((r) => r.kind === 'object');
    const [object, other] = objects;
    if (object === undefined || other === undefined) {
      throw new Error('need two objects');
    }
    // An object whose plaintext id is not a string is malformed.
    await refused(
      s.migrator.addEvidence(st.edit, [
        { ...other, record: { ...(other.record as object), plaintext_id: 42 } },
      ]),
      'invalid_evidence'
    );
    await s.migrator.addEvidence(st.edit, [object]);
    // Same ciphertext, so the same address, but another file's plaintext id:
    // it passes the per-record check and must not replace the stored claim.
    const relabelled = {
      ...object,
      record: {
        ...(object.record as EncryptedObject),
        plaintext_id: (other.record as EncryptedObject).plaintext_id,
      },
    };
    await refused(
      s.migrator.addEvidence(st.edit, [relabelled]),
      'invalid_evidence'
    );
    await refused(
      s.migrator.addEvidence(st.edit, [other, relabelled, other]),
      'invalid_evidence'
    );
    // The stored claim stands, and the rest of the evidence finishes.
    const rest = records.filter((r) => r !== object);
    for (const part of parts(rest, 50)) {
      await s.migrator.addEvidence(st.edit, part);
    }
    expect((await s.migrator.finishEvidence(st.edit)).files).toBeGreaterThan(0);
  });

  test('a mislabelled object under one consent does not block the right one under the next', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    const objects = records.filter((r) => r.kind === 'object');
    const [x, g] = objects;
    if (x === undefined || g === undefined) throw new Error('need two objects');
    // X's real ciphertext, labelled with G's plaintext id and another nonce.
    // Each record passes on its own; only the graph refuses it.
    const mislabelled = {
      ...x,
      record: {
        ...(x.record as EncryptedObject),
        plaintext_id: (g.record as EncryptedObject).plaintext_id,
        nonce: new Uint8Array(24),
      },
    };
    await s.migrator.openEvidence(st.edit, token);
    await s.migrator.addEvidence(st.edit, [mislabelled]);
    for (const part of parts(
      records.filter((r) => r !== x),
      50
    )) {
      await s.migrator.addEvidence(st.edit, part);
    }
    await refused(s.migrator.finishEvidence(st.edit), 'invalid_evidence');
    await s.migrator.rollback(st.integrate);

    // The owner starts again with a new consent and the right object X.
    const second = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    expect(decodeConsent(second).id).not.toBe(decodeConsent(token).id);
    await inParts(s.migrator, st.edit, second, records);
    await transfer(source, owner, s.migrator, st.edit, second);
    await buildPatches(s.migrator, st);
    await s.migrator.verify(st.read);
    // The export carries X as the second consent received it.
    const archive = verifyArchive(await s.migrator.export(st.read));
    expect(archive.evidence.objects.find((o) => o.id === x.key)).toEqual(
      x.record as EncryptedObject
    );
  });

  test('a part reads a bounded number of records however many arrived before', async () => {
    const backend = new Counting();
    const { s, token, st, records, consent } = await sizable({ backend });
    await s.migrator.openEvidence(st.edit, token);
    let received = 0;
    for (const part of parts(records, 10)) {
      backend.forget();
      received += part.length;
      expect(await s.migrator.addEvidence(st.edit, part)).toEqual({
        consent,
        received,
      });
      // The state, the consent, the count, and at most one read per record.
      // The authority's check reads its tenant's two logs forward (THA-68);
      // those reads do not grow with the evidence either.
      expect(ownReads(backend).length).toBeLessThanOrEqual(part.length + 3);
      expect(tenantReads(backend).length).toBeLessThanOrEqual(2);
      expect(backend.scans.filter((p) => p.includes('/received/'))).toEqual([]);
    }
    backend.forget();
    expect(await s.migrator.openEvidence(st.edit, token)).toEqual({
      consent,
      received: records.length,
    });
    expect(ownReads(backend).length).toBeLessThanOrEqual(3);
    expect(tenantReads(backend).length).toBeLessThanOrEqual(2);
    expect(backend.scans.filter((p) => p.includes('/received/'))).toEqual([]);
  });

  test('finishEvidence refuses when an op the graph needs never arrived', async () => {
    const { s, token, st, records } = await sizable();
    const op = firstOf(records, 'op');
    await s.migrator.openEvidence(st.edit, token);
    for (const part of parts(
      records.filter((r) => r !== op),
      50
    )) {
      await s.migrator.addEvidence(st.edit, part);
    }
    const error = await refused(
      s.migrator.finishEvidence(st.edit),
      'invalid_evidence'
    );
    expect(error.message).toBe(`operation ${op.key} is missing`);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('receiving');
    await refused(s.migrator.missing(st.edit), 'wrong_state');

    // Once it arrives, the same consent finishes.
    await s.migrator.addEvidence(st.edit, [op]);
    const progress = await s.migrator.finishEvidence(st.edit);
    expect(progress.missing).toBe(progress.files);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');
  });

  test('records an earlier consent left in storage do not join a later one', async () => {
    const owner = Identity.create();
    const server = keyless();
    const web = await Author.create(server, owner, 'acme/web');
    await web.publish({ 'README.md': 'hello', 'src/a.ts': 'a' });
    await web.client.createView('acme/web', web.repo, 'release', [
      ...web.repo.log.heads('main'),
    ]);
    const s = await service();
    await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
    const st = await steps(s, owner, 'acme', 'web');
    const target = { service: s.authority.did, tenant: 'acme', repo: 'web' };

    // The first consent pins both views, so the release chain is stored.
    const both = await readSource(server, owner, 'acme/web');
    expect(both.views.map((v) => v.view).sort()).toEqual(['main', 'release']);
    const first = both.consent(owner, target);
    await inParts(s.migrator, st.edit, first, evidenceRecords(both.evidence));
    await s.migrator.rollback(st.integrate);

    // The second pins main alone. The release head records are still in
    // storage, but they were not received under this consent.
    const main = await Source.read(
      new Client(server.url, owner, server.fetch),
      'acme/web',
      { server: server.url, views: ['main'] }
    );
    const second = main.consent(owner, target);
    const progress = await inParts(
      s.migrator,
      st.edit,
      second,
      evidenceRecords(main.evidence)
    );
    expect(progress.consent).toBe(decodeConsent(second).id);
    expect(progress.files).toBe(main.files().length);
  });

  test('evidence parts resume after the migrator is reopened', async () => {
    const { owner, s, source, token, st, records, consent } = await sizable();
    const [first, ...rest] = parts(records, 50);
    if (first === undefined) throw new Error('need a part');
    await s.migrator.openEvidence(st.edit, token);
    await s.migrator.addEvidence(st.edit, first);

    const after = await s.reopen();
    const st2 = await steps(after, owner, 'acme', 'web');
    expect(await after.migrator.openEvidence(st2.edit, token)).toEqual({
      consent,
      received: first.length,
    });
    // A part sent twice is counted once.
    expect(await after.migrator.addEvidence(st2.edit, first)).toEqual({
      consent,
      received: first.length,
    });
    for (const part of rest) await after.migrator.addEvidence(st2.edit, part);
    const progress = await after.migrator.finishEvidence(st2.edit);
    expect(progress.files).toBe(source.files().length);
    // Opening, sending and finishing again changes nothing.
    expect(await after.migrator.finishEvidence(st2.edit)).toEqual(progress);
    expect((await after.migrator.status('acme', 'web'))?.state).toBe(
      'importing'
    );
    await transfer(source, owner, after.migrator, st2.edit, token);
    await buildPatches(after.migrator, st2);
    expect((await after.migrator.verify(st2.read)).files).toBe(progress.files);
  });
});

describe('the report inventory', () => {
  test('an inventory built file by file digests as the whole list did', () => {
    // Reports stored before verify ran in slices hold this digest of the
    // whole [path, content id, size] list; a report built now must match.
    const list: [string, string, number][] = [
      ['README.md', 'b3-one', 12],
      ['docs/a "quoted", name.md', 'b3-two', 0],
      ['src/ünïcode.ts', 'b3-three', 4096],
    ];
    const inventory = new Inventory();
    for (const [path, contentId, size] of list) {
      inventory.add(path, contentId, size);
    }
    expect([inventory.files, inventory.bytes]).toEqual([3, 4108]);
    expect(inventory.digest()).toBe(
      digest('thaddeus.migrate.inventory.v1', JSON.stringify(list))
    );
    expect(new Inventory().digest()).toBe(
      digest('thaddeus.migrate.inventory.v1', JSON.stringify([]))
    );
  });
});

describe('a stored summary', () => {
  test('an importing migration without a summary asks to roll back and start again', async () => {
    const { s, source, token, st } = await sizable();
    await s.migrator.begin(st.edit, token, source.evidence);
    // A hub before this change kept no summary.
    for (const key of await s.backend.list('migrate/')) {
      if (key.includes('/summary/')) await s.backend.delete(key);
    }
    const [file] = source.files();
    if (file === undefined) throw new Error('need a file');
    const attempts: (() => Promise<unknown>)[] = [
      () => s.migrator.missing(st.edit),
      () => s.migrator.put(st.edit, { ...file, bytes: new Uint8Array() }),
      () => s.migrator.verify(st.read),
      () => s.migrator.finishEvidence(st.edit),
      () => s.migrator.openEvidence(st.edit, token),
      () => s.migrator.begin(st.edit, token, source.evidence),
    ];
    for (const attempt of attempts) {
      const error = await refused(attempt, 'wrong_state');
      expect(error.message).toBe(OLDER_HUB);
    }

    expect((await s.migrator.rollback(st.integrate)).state).toBe('rolled_back');
    const again = await s.migrator.begin(st.edit, token, source.evidence);
    expect(again.files).toBe(source.files().length);
    expect(await s.migrator.missing(st.edit)).toHaveLength(again.files);
  });

  test('rolling back a cut-over repository reads only the consent', async () => {
    const backend = new Counting();
    const { owner, s, source, token, st, records, consent } = await sizable({
      backend,
    });
    await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    await s.migrator.verify(st.read);
    await s.migrator.cutover(st.integrate, await source.latest());
    // A repository cut over by an older hub has no summary.
    for (const key of await backend.list('migrate/')) {
      if (key.includes('/summary/')) await backend.delete(key);
    }

    backend.forget();
    expect((await s.migrator.rollback(st.integrate)).state).toBe('rolled_back');
    const consentKey = (await backend.list('migrate/')).find((k) =>
      k.endsWith(`/consent/${consent}`)
    );
    expect(
      backend.gets.filter(
        (k) => k.startsWith('migrate/') && !k.includes('/state/')
      )
    ).toEqual([consentKey as string]);
    expect(await backend.list('trusted/acme/')).toEqual([]);
  });

  test('a file is found in the one chunk whose range holds it', async () => {
    const backend = new MemoryBackend();
    const prefix = 'migrate/t/r/summary/c/';
    // 4,500 files: three chunks of 2,000, 2,000 and 500. One path holds two
    // contents that straddle the first chunk boundary.
    const files = Array.from({ length: 4_500 }, (_, i) => ({
      path: `f/${String(i).padStart(5, '0')}`,
      contentId: 'a'.repeat(64),
    }));
    files[1_999] = { path: 'f/01999', contentId: 'a'.repeat(64) };
    files[2_000] = { path: 'f/01999', contentId: 'b'.repeat(64) };
    const head = 'h'.repeat(64);
    await writeSummary(
      backend,
      prefix,
      'c',
      {
        owner: 'did:key:owner',
        repo: 'acme/web',
        views: [
          {
            view: 'main',
            chain: [],
            history: [{ version: 0, head, revision: 'r', entries: files }],
          },
        ],
        files,
      },
      'evidence-digest'
    );
    const meta = await readMeta(backend, prefix);
    if (meta === undefined) throw new Error('no meta');
    expect(meta.files).toBe(4_500);
    expect(meta.chunks).toHaveLength(3);
    expect(chunkOf(meta, files[0])).toBe(0);
    expect(chunkOf(meta, files[1_999])).toBe(0);
    expect(chunkOf(meta, files[2_000])).toBe(1);
    expect(chunkOf(meta, files[4_499])).toBe(2);
    for (const i of [0, 1_999, 2_000, 2_001, 3_999, 4_000, 4_499]) {
      expect(await holds(backend, prefix, meta, files[i])).toBe(true);
    }
    for (const absent of [
      { path: 'a', contentId: 'a'.repeat(64) },
      { path: 'f/01999', contentId: 'c'.repeat(64) },
      { path: 'f/02500', contentId: 'b'.repeat(64) },
      { path: 'z', contentId: 'a'.repeat(64) },
    ]) {
      expect(await holds(backend, prefix, meta, absent)).toBe(false);
    }
  });
});

// Decrypts `files` with the owner's keys, as transferTo does before a batch.
async function uploads(
  source: Source,
  owner: Identity,
  files: readonly FileRef[]
): Promise<FileUpload[]> {
  const out: FileUpload[] = [];
  for (const file of files) {
    out.push({ ...file, bytes: await source.plaintext(owner, file) });
  }
  return out;
}

describe('batched uploads and verify in slices', () => {
  test('putMany stores a batch and reports present ones', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    await inParts(s.migrator, st.edit, token, records);
    const missing = await s.migrator.missing(st.edit);
    const batch = await uploads(source, owner, missing.slice(0, 5));
    const [first, second] = batch;
    if (first === undefined || second === undefined) {
      throw new Error('need five files');
    }

    expect(await s.migrator.putMany(st.edit, [first, second])).toEqual({
      stored: 2,
      present: 0,
    });
    expect(await s.migrator.putMany(st.edit, batch)).toEqual({
      stored: 3,
      present: 2,
    });
    expect(await s.migrator.missing(st.edit)).toEqual(missing.slice(5));
    // A file twice in one batch is sealed once.
    const [sixth] = await uploads(source, owner, missing.slice(5, 6));
    if (sixth === undefined) throw new Error('need a sixth file');
    expect(await s.migrator.putMany(st.edit, [sixth, sixth])).toEqual({
      stored: 1,
      present: 1,
    });
    expect(await s.migrator.putMany(st.edit, [])).toEqual({
      stored: 0,
      present: 0,
    });
    // `put` is a batch of one.
    expect(await s.migrator.put(st.edit, first)).toBe('present');
    expect(await audited(s, 'plaintext.write')).toBe(6);
  });

  test("putMany writes each file's facts record before its content record", async () => {
    const owner = Identity.create();
    const server = keyless();
    const web = await Author.create(server, owner, 'acme/web');
    await web.publish({
      'logo.png': 'PNG\u0000data\n',
      'no-newline.txt': 'a\nb',
      'two.txt': 'one\ntwo\n',
      'blank.txt': '\n\n\n',
    });
    const backend = new Counting();
    const s = await service({ backend });
    await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
    const source = await readSource(server, owner, 'acme/web');
    const token = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const st = await steps(s, owner, 'acme', 'web');
    await s.migrator.begin(st.edit, token, source.evidence);
    backend.writes.length = 0;
    await transfer(source, owner, s.migrator, st.edit, token);

    const read = async (key: string) =>
      decodeRecord((await s.backend.get(key)) as Uint8Array) as Record<
        string,
        unknown
      >;
    const facts: Record<string, unknown> = {};
    for (const key of await s.backend.list('trusted/acme/')) {
      if (key.includes('/content-facts/')) {
        const { path, ...rest } = await read(key);
        facts[path as string] = rest;
        // The facts record of a file is written before its content record.
        const content = key.replace('/content-facts/', '/content/');
        expect(backend.writes.indexOf(key)).toBeLessThan(
          backend.writes.indexOf(content)
        );
        expect(backend.writes.indexOf(key)).toBeGreaterThanOrEqual(0);
      }
      if (key.includes('/content/')) {
        // The content record carries no facts.
        const record = await read(key);
        expect('binary' in record || 'lines' in record).toBe(false);
      }
    }
    const id = (path: string) =>
      source.files().find((f) => f.path === path)?.contentId;
    expect(facts).toEqual({
      'logo.png': {
        v: 1,
        contentId: id('logo.png'),
        size: 9,
        binary: true,
        lines: 1,
      },
      'no-newline.txt': {
        v: 1,
        contentId: id('no-newline.txt'),
        size: 3,
        binary: false,
        lines: 2,
      },
      'two.txt': {
        v: 1,
        contentId: id('two.txt'),
        size: 8,
        binary: false,
        lines: 2,
      },
      'blank.txt': {
        v: 1,
        contentId: id('blank.txt'),
        size: 3,
        binary: false,
        lines: 3,
      },
    });
  });

  test("patches reads each file's facts record and no content record it need not open", async () => {
    const backend = new Counting();
    const { owner, s, source, token, st, records } = await sizable({
      backend,
    });
    await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    backend.forget();
    await buildPatches(s.migrator, st);
    // 40 files added, then src/file-00.ts changed, src/file-01.ts deleted
    // and docs/readme.md added: 44 sides looked up. Only file-00's change
    // is diffed, which reads its two content records.
    expect(
      backend.gets.filter((k) => k.includes('/content-facts/'))
    ).toHaveLength(44);
    expect(backend.gets.filter((k) => k.includes('/content/'))).toHaveLength(2);
    expect(await audited(s, 'plaintext.read')).toBe(2);
  });

  test('verify refuses a facts record that does not match its file', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    await inParts(s.migrator, st.edit, token, records);
    // Summary order, which verification follows.
    const order = await s.migrator.missing(st.edit);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    const factsKey = async (n: number) => {
      const file = order[n];
      if (file === undefined) throw new Error(`need file ${n}`);
      const key = (await s.backend.list('trusted/acme/')).find(
        (k) => k.includes('/content-facts/') && k.endsWith(`/${file.contentId}`)
      );
      if (key === undefined) throw new Error(`no facts for file ${n}`);
      return key;
    };
    // Each kind of change to a later file's facts is refused when verify
    // reaches it, and verify carries on once the facts are right again.
    const changes: [number, (f: Record<string, unknown>) => unknown][] = [
      [5, (f) => ({ ...f, lines: (f.lines as number) + 1 })],
      [10, (f) => ({ ...f, binary: !(f.binary as boolean) })],
      [20, (f) => ({ ...f, size: (f.size as number) + 1 })],
    ];
    for (const [n, change] of changes) {
      const key = await factsKey(n);
      const original = (await s.backend.get(key)) as Uint8Array;
      await s.backend.put(
        key,
        encodeRecord(change(decodeRecord(original) as Record<string, unknown>))
      );
      const error = await refused(
        s.migrator.verify(st.read),
        'invalid_evidence'
      );
      expect(error.message).toBe(
        `the facts stored for ${order[n]?.path} do not match its content`
      );
      await s.backend.put(key, original);
    }
    expect((await s.migrator.verify(st.read)).files).toBe(order.length);
  });

  test('putMany refuses the whole batch when one file does not hash to its content id', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    await inParts(s.migrator, st.edit, token, records);
    const missing = await s.migrator.missing(st.edit);
    const batch = await uploads(source, owner, missing.slice(0, 4));
    const last = batch[3];
    if (last === undefined) throw new Error('need four files');

    await refused(
      s.migrator.putMany(st.edit, [
        ...batch.slice(0, 3),
        { ...last, bytes: bytes('not the signed content') },
      ]),
      'content_mismatch'
    );
    // A file at a path no migrated version holds refuses the batch too.
    await refused(
      s.migrator.putMany(st.edit, [
        ...batch.slice(0, 3),
        { ...last, path: 'elsewhere.txt' },
      ]),
      'not_in_evidence'
    );
    await refused(
      s.migrator.putMany(st.edit, 'not a list' as never),
      'malformed'
    );
    // Nothing from the refused batches was sealed or reached custody.
    expect(await s.migrator.missing(st.edit)).toEqual(missing);
    expect(await audited(s, 'plaintext.write')).toBe(0);

    expect(await s.migrator.putMany(st.edit, batch)).toEqual({
      stored: 4,
      present: 0,
    });
  });

  test('verify in slices of 7 builds the same report as one call', async () => {
    const { owner, identity, s, source, token, st, records } = await sizable();
    await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    const whole = await s.migrator.verify(st.read);

    // A second service with the same identity takes the same consent and
    // verifies seven files at a time.
    const other = await service({ identity });
    await tenant(other, 'acme', [{ who: owner, repos: ['web'] }]);
    const ot = await steps(other, owner, 'acme', 'web');
    const progress = await inParts(other.migrator, ot.edit, token, records);
    await transfer(source, owner, other.migrator, ot.edit, token);
    await buildPatches(other.migrator, ot);
    const total = progress.files;
    expect(total).toBeGreaterThan(14);

    let checked = 0;
    while (true) {
      const step = await other.migrator.verifyNext(ot.read, 7);
      if (step.done) {
        expect(step.report).toEqual(whole);
        break;
      }
      checked += 7;
      expect(step).toEqual({ done: false, checked, total });
      expect((await other.migrator.status('acme', 'web'))?.state).toBe(
        'importing'
      );
    }
    expect(checked).toBe(Math.ceil(total / 7) * 7 - 7);
    const state = await other.migrator.status('acme', 'web');
    expect(state?.state).toBe('verified');
    expect(state?.report).toBe(
      (await s.migrator.status('acme', 'web'))?.report as string
    );
    // The verified copy cuts over.
    const cut = await other.migrator.cutover(
      ot.integrate,
      await source.latest()
    );
    expect(cut.views.map((v) => v.view)).toEqual(['main']);
  });

  test('a verify slice opens at most its limit', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    const progress = await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);

    const opened: number[] = [];
    let done = false;
    while (!done) {
      const before = await audited(s, 'plaintext.read');
      done = (await s.migrator.verifyNext(st.read, 7)).done;
      opened.push((await audited(s, 'plaintext.read')) - before);
    }
    expect(Math.max(...opened)).toBeLessThanOrEqual(7);
    // Every file is opened once across the slices.
    expect(opened.reduce((a, b) => a + b, 0)).toBe(progress.files);

    await refused(s.migrator.verifyNext(st.read, 0), 'malformed');
    await refused(s.migrator.verifyNext(st.read, 1.5), 'malformed');
    await refused(s.migrator.verifyNext(st.edit, 7), 'scope_denied');
  });

  test('verify resumes from its cursor after the migrator is reopened', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    const progress = await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    // The opens building the patches made, before verify opens any file.
    const patching = await audited(s, 'plaintext.read');
    const total = progress.files;
    await s.migrator.verifyNext(st.read, 7);
    expect(await s.migrator.verifyNext(st.read, 7)).toEqual({
      done: false,
      checked: 14,
      total,
    });

    const after = await s.reopen();
    const st2 = await steps(after, owner, 'acme', 'web');
    expect(await after.migrator.verifyNext(st2.read, 7)).toEqual({
      done: false,
      checked: 21,
      total,
    });
    const report = await after.migrator.verify(st2.read);
    expect(report.files).toBe(total);
    expect((await after.migrator.status('acme', 'web'))?.state).toBe(
      'verified'
    );
    expect(await audited(after, 'plaintext.read')).toBe(patching + total);

    // A verified migration answers again from its stored sizes, opening
    // nothing.
    expect(await after.migrator.verifyNext(st2.read, 7)).toEqual({
      done: true,
      report,
    });
    expect(await audited(after, 'plaintext.read')).toBe(patching + total);
  });

  test('verify refuses a summary that names more files than its chunks hold, instead of looping', async () => {
    const { owner, s, source, token, st, records, consent } = await sizable();
    const progress = await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    // The stored summary claims one file more than its chunks list, as
    // storage changed behind the service would.
    const [key] = (await s.backend.list('migrate/acme/')).filter((k) =>
      k.endsWith(`/summary/${consent}/meta`)
    );
    if (key === undefined) throw new Error('no summary meta');
    const meta = decodeRecord(
      (await s.backend.get(key)) as Uint8Array
    ) as Record<string, unknown>;
    await s.backend.put(
      key,
      encodeRecord({ ...meta, files: progress.files + 1 })
    );

    // A slice checks every file there is and still falls one short. The CLI
    // calls verifyNext directly, so verifyNext itself refuses, every time.
    const stopped = `verify stopped at ${progress.files} of ${progress.files + 1} files: the stored summary names files its chunks do not hold`;
    for (let call = 0; call < 2; call++) {
      const error = await refused(
        s.migrator.verifyNext(st.read, VERIFY_FILES),
        'malformed'
      );
      expect(error.message).toBe(stopped);
    }
    const error = await refused(s.migrator.verify(st.read), 'malformed');
    expect(error.message).toBe(stopped);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');
  });

  test('verify still refuses with incomplete while files are missing', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    const progress = await inParts(s.migrator, st.edit, token, records);
    const total = progress.files;
    // Summary order, which verification follows.
    const order = await s.migrator.missing(st.edit);
    await transfer(source, owner, s.migrator, st.edit, token, { limit: 10 });

    // Patches open both sides of every change, so they wait for every file,
    // and verify waits for them.
    await refused(s.migrator.patches(st.read, st.edit, 200), 'incomplete');
    await refused(s.migrator.verifyNext(st.read, 7), 'incomplete');
    await refused(s.migrator.verify(st.read), 'incomplete');
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');
    await refused(
      s.migrator.cutover(st.integrate, await source.latest()),
      'wrong_state'
    );

    // The eleventh file is lost from storage after the patches are built:
    // verify checks the ten before it and refuses there.
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    const lost = order[10];
    if (lost === undefined) throw new Error('need eleven files');
    const key = (await s.backend.list('trusted/acme/')).find(
      (k) => k.includes('/content/') && k.endsWith(`/${lost.contentId}`)
    );
    if (key === undefined) throw new Error('the eleventh file is not sealed');
    await s.backend.delete(key);
    const patching = await audited(s, 'plaintext.read');
    expect(await s.migrator.verifyNext(st.read, 7)).toEqual({
      done: false,
      checked: 7,
      total,
    });
    await refused(s.migrator.verifyNext(st.read, 7), 'incomplete');
    await refused(s.migrator.verify(st.read), 'incomplete');
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');

    await transfer(source, owner, s.migrator, st.edit, token);
    expect((await s.migrator.verify(st.read)).files).toBe(total);
    // The ten files checked before the refusal were not opened again.
    expect((await audited(s, 'plaintext.read')) - patching).toBe(total);
  });

  test('verify refuses a file lost after an earlier slice checked it', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    const progress = await inParts(s.migrator, st.edit, token, records);
    // Summary order, which verification follows.
    const order = await s.migrator.missing(st.edit);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    expect((await s.migrator.verifyNext(st.read, 7)).done).toBe(false);

    // The first file, which that slice checked, is lost from storage. The
    // cursor is past it, so no later slice opens it again.
    const lost = order[0];
    if (lost === undefined) throw new Error('need a file');
    const key = (await s.backend.list('trusted/acme/')).find(
      (k) => k.includes('/content/') && k.endsWith(`/${lost.contentId}`)
    );
    if (key === undefined) throw new Error('the first file is not sealed');
    await s.backend.delete(key);
    const error = await refused(s.migrator.verify(st.read), 'incomplete');
    expect(error.message).toBe(
      `${lost.path} is no longer sealed; upload it again and verify again`
    );
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');

    // Uploaded again, the migration verifies.
    await transfer(source, owner, s.migrator, st.edit, token);
    expect((await s.migrator.verify(st.read)).files).toBe(progress.files);
  });

  test('a file lost before the last slice is opened again once it is uploaded', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    const progress = await inParts(s.migrator, st.edit, token, records);
    const order = await s.migrator.missing(st.edit);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);

    // Slices until the next one is the last.
    let slice = await s.migrator.verifyNext(st.read, 7);
    while (!slice.done && slice.total - slice.checked > 7) {
      slice = await s.migrator.verifyNext(st.read, 7);
    }
    expect(slice.done).toBe(false);

    // A file an earlier slice checked is lost; the last slice refuses.
    const lost = order[0];
    if (lost === undefined) throw new Error('need a file');
    const key = (await s.backend.list('trusted/acme/')).find(
      (k) => k.includes('/content/') && k.endsWith(`/${lost.contentId}`)
    );
    if (key === undefined) throw new Error('the first file is not sealed');
    await s.backend.delete(key);
    await refused(s.migrator.verifyNext(st.read, 7), 'incomplete');

    // Uploaded again, every file is opened again, the new record included.
    const [again] = await uploads(source, owner, [lost]);
    if (again === undefined) throw new Error('need an upload');
    expect(await s.migrator.putMany(st.edit, [again])).toEqual({
      stored: 1,
      present: 0,
    });
    const before = await audited(s, 'plaintext.read');
    let next = await s.migrator.verifyNext(st.read, 7);
    while (!next.done) next = await s.migrator.verifyNext(st.read, 7);
    expect((await audited(s, 'plaintext.read')) - before).toBe(progress.files);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('verified');
  });

  test('the step limits are the numbers the hub bounds requests with', () => {
    expect(BATCH_FILES).toBe(200);
    expect(BATCH_BYTES).toBe(8 * 1024 * 1024);
    expect(VERIFY_FILES).toBe(500);
    expect(VERIFY_BYTES).toBe(64 * 1024 * 1024);
  });

  test('putMany refuses more than 200 files or several files over 8 MiB', async () => {
    const { s, token, st, records } = await sizable();
    await inParts(s.migrator, st.edit, token, records);
    const MiB = 1024 * 1024;
    // Files no migrated version holds: a batch within the bounds gets as
    // far as the summary lookup and is refused there.
    const fake = (i: number, size: number): FileUpload => ({
      path: `f/${i}`,
      contentId: 'a'.repeat(64),
      bytes: new Uint8Array(size),
    });
    const many = Array.from({ length: 201 }, (_, i) => fake(i, 1));

    const tooMany = await refused(
      s.migrator.putMany(st.edit, many),
      'malformed'
    );
    expect(tooMany.message).toBe('a batch holds at most 200 files');
    const tooBig = await refused(
      s.migrator.putMany(st.edit, [fake(0, 4 * MiB), fake(1, 4 * MiB + 1)]),
      'malformed'
    );
    expect(tooBig.message).toBe(
      'a batch of several files holds at most 8388608 bytes'
    );
    // At the bounds a batch is let through to the file checks.
    await refused(
      s.migrator.putMany(st.edit, many.slice(0, 200)),
      'not_in_evidence'
    );
    await refused(
      s.migrator.putMany(st.edit, [fake(0, 4 * MiB), fake(1, 4 * MiB)]),
      'not_in_evidence'
    );
    // One file larger than the byte bound goes alone, as transferTo sends
    // it; the host bounds its size.
    await refused(
      s.migrator.putMany(st.edit, [fake(0, 9 * MiB)]),
      'not_in_evidence'
    );
    expect(await audited(s, 'plaintext.write')).toBe(0);
  });

  test('a verify slice stops after its byte budget even when its limit allows more files', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    await inParts(s.migrator, st.edit, token, records);
    // Summary order, which verification follows, and each file's size.
    const order = await s.migrator.missing(st.edit);
    const sizes = (await uploads(source, owner, order)).map(
      (f) => f.bytes.length
    );
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    const patching = await audited(s, 'plaintext.read');
    const budgeted = (verifyBytes: number) =>
      new Migrator({
        authority: s.authority,
        custody: s.custody,
        backend: s.backend,
        now: s.clock.now,
        verifyBytes,
      });

    // A one-byte budget still opens one file a slice.
    const tiny = budgeted(1);
    for (const checked of [1, 2, 3]) {
      const before = await audited(s, 'plaintext.read');
      expect(await tiny.verifyNext(st.read, 7)).toEqual({
        done: false,
        checked,
        total: order.length,
      });
      expect((await audited(s, 'plaintext.read')) - before).toBe(1);
    }

    // With 50 bytes, each slice goes on while it is under the budget and
    // stops at the file that reaches it, well before 7 files.
    const budget = 50;
    const small = budgeted(budget);
    const lengths: number[] = [];
    let at = 3;
    let report;
    while (report === undefined) {
      const step = await small.verifyNext(st.read, 7);
      const end = step.done ? order.length : step.checked;
      const slice = sizes.slice(at, end);
      const bytes = slice.reduce((a, b) => a + b, 0);
      lengths.push(slice.length);
      expect(slice.length).toBeGreaterThan(0);
      expect(bytes - (slice.at(-1) ?? 0)).toBeLessThan(budget);
      expect(bytes >= budget || end === order.length).toBe(true);
      if (step.done) report = step.report;
      at = end;
    }
    expect(Math.max(...lengths)).toBeLessThan(7);
    expect(report.files).toBe(order.length);
    expect(report.bytes).toBe(sizes.reduce((a, b) => a + b, 0));
    expect((await audited(s, 'plaintext.read')) - patching).toBe(order.length);
  });

  test('verify starts over after a rollback under the same consent', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    const report = await s.migrator.verify(st.read);
    // Every open the patches and verification made.
    const once = await audited(s, 'plaintext.read');
    await s.migrator.rollback(st.integrate);

    // The rollback withdrew every sealed file and patch, so the stored
    // cursors must not carry the earlier patches or verification over.
    await inParts(s.migrator, st.edit, token, records);
    await refused(s.migrator.verifyNext(st.read, 7), 'incomplete');
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    expect(await s.migrator.verify(st.read)).toEqual(report);
    expect(await audited(s, 'plaintext.read')).toBe(2 * once);
  });

  test('transferTo sends what is missing through putMany', async () => {
    const { owner, s, source, token, st, records } = await sizable();
    const progress = await inParts(s.migrator, st.edit, token, records);
    const inner = boundTarget(s.migrator, st.edit);
    const batches: FileUpload[][] = [];
    const target: MigrationTarget = {
      ...inner,
      putMany: (files) => {
        batches.push([...files]);
        return inner.putMany(files);
      },
    };

    expect(await transferTo(source, owner, target, token)).toEqual({
      stored: progress.files,
      present: 0,
      remaining: 0,
    });
    expect(batches.flat()).toHaveLength(progress.files);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(200);
      expect(batch.reduce((n, f) => n + f.bytes.length, 0)).toBeLessThanOrEqual(
        8 * 1024 * 1024
      );
    }
    expect(await s.migrator.missing(st.edit)).toEqual([]);
    expect(await inner.missing(1)).toEqual([]);
  });

  test('transferTo sends batches of at most 200 files or 8 MiB', async () => {
    const owner = Identity.create();
    const hub = Identity.create().did;
    const MiB = 1024 * 1024;
    // 250 small files, three of 3 MiB, one of 9 MiB and two more small ones.
    const sizes = [
      ...Array<number>(250).fill(10),
      3 * MiB,
      3 * MiB,
      3 * MiB,
      9 * MiB,
      10,
      10,
    ];
    const files = sizes.map((size, i) => ({
      path: `f/${String(i).padStart(4, '0')}`,
      contentId: String(size),
    }));
    // Only what transferTo reads of a source: its owner and plaintext.
    const source = {
      owner: owner.did,
      plaintext: (_: Identity, file: FileRef) =>
        Promise.resolve(new Uint8Array(Number(file.contentId))),
    } as unknown as Source;
    const token = signConsent(owner, {
      service: hub,
      tenant: 'acme',
      repo: 'web',
      source: { server: 'http://keyless.test', repo: 'acme/web' },
      views: [
        {
          view: 'main',
          version: 0,
          head: 'a'.repeat(64),
          revisions: ['b'.repeat(64)],
        },
      ],
    });
    const batches: number[][] = [];
    // Lists every file it has not accepted yet.
    const sealed = new Set<string>();
    const target: MigrationTarget = {
      service: hub,
      missing: () => Promise.resolve(files.filter((f) => !sealed.has(f.path))),
      putMany: (batch) => {
        batches.push(batch.map((f) => f.bytes.length));
        for (const f of batch) sealed.add(f.path);
        return Promise.resolve({ stored: batch.length, present: 0 });
      },
    };

    expect(await transferTo(source, owner, target, token)).toEqual({
      stored: files.length,
      present: 0,
      remaining: 0,
    });
    expect(batches.map((b) => b.length)).toEqual([200, 52, 1, 1, 2]);
    for (const batch of batches) {
      const total = batch.reduce((a, b) => a + b, 0);
      // One file larger than the byte bound goes on its own.
      expect(total <= 8 * MiB || batch.length === 1).toBe(true);
    }
    expect(batches.flat()).toEqual(sizes);

    // A limit stops after that many files, mid-batch.
    batches.length = 0;
    sealed.clear();
    expect(
      await transferTo(source, owner, target, token, { limit: 210 })
    ).toEqual({ stored: 210, present: 0, remaining: files.length - 210 });
    expect(batches.map((b) => b.length)).toEqual([200, 10]);
  });
});
