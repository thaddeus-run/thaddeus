import type { Authorization } from '@thaddeus.run/authority';
import { Client } from '@thaddeus.run/client';
import { Identity } from '@thaddeus.run/identity';
import type { Op } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import type { EncryptedObject } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  decodeConsent,
  type EvidenceRecord,
  evidenceRecords,
  type Migrator,
  Source,
  transfer,
  verifyArchive,
} from '../src';
import { chunkOf, holds, readMeta, writeSummary } from '../src/summary';
import {
  Author,
  keyless,
  readSource,
  refused,
  service,
  steps,
  tenant,
} from './helpers';

const OLDER_HUB =
  'This migration began on an older hub. Roll it back and start again.';

// A MemoryBackend that remembers every key read and every prefix scanned
// (`list` scans too), so a test can say which stored records a step touched.
class Counting extends MemoryBackend {
  readonly gets: string[] = [];
  readonly scans: string[] = [];

  override async get(key: string): Promise<Uint8Array | undefined> {
    this.gets.push(key);
    return super.get(key);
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
      expect(backend.gets.length).toBeLessThanOrEqual(part.length + 3);
      expect(backend.scans.filter((p) => p.includes('/received/'))).toEqual([]);
    }
    backend.forget();
    expect(await s.migrator.openEvidence(st.edit, token)).toEqual({
      consent,
      received: records.length,
    });
    expect(backend.gets.length).toBeLessThanOrEqual(3);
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
    expect((await after.migrator.verify(st2.read)).files).toBe(progress.files);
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
