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
import { beforeAll, describe, expect, test } from 'bun:test';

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
  CountingBackend,
  keyless,
  readSource,
  refused,
  service,
  steps,
  tenant,
} from './helpers';

const OLDER_HUB =
  'This migration began on an older hub. Roll it back and start again.';

const ownReads = (b: CountingBackend) =>
  b.gets.filter((k) => !k.startsWith('authority/'));
const tenantReads = (b: CountingBackend) =>
  b.gets.filter((k) => k.startsWith('authority/'));

function parts<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

async function inParts(
  migrator: Migrator,
  edit: Authorization,
  token: string,
  records: readonly EvidenceRecord[],
  size = 15
) {
  await migrator.openEvidence(edit, token);
  for (const part of parts(records, size)) {
    await migrator.addEvidence(edit, part);
  }
  return migrator.finishEvidence(edit);
}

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

let sharedOwner: Identity;
let sharedSource: Source;
let sharedRecords: EvidenceRecord[];

beforeAll(async () => {
  sharedOwner = Identity.create();
  const server = keyless();
  const web = await Author.create(server, sharedOwner, 'acme/web');
  const first: Record<string, string> = {};
  for (let i = 0; i < 12; i++) {
    first[`src/file-${String(i).padStart(2, '0')}.ts`] =
      `export const v${i} = ${i};`;
  }
  await web.publish(first);
  await web.publish({
    'src/file-00.ts': 'export const v0 = "changed";',
    'src/file-01.ts': null,
    'docs/readme.md': 'the docs',
  });
  sharedSource = await readSource(server, sharedOwner, 'acme/web');
  sharedRecords = evidenceRecords(sharedSource.evidence);
});

async function freshEnv(
  options: { backend?: MemoryBackend; identity?: Identity } = {}
) {
  const identity = options.identity ?? Identity.create();
  const s = await service({ identity, backend: options.backend });
  await tenant(s, 'acme', [{ who: sharedOwner, repos: ['web'] }]);
  const token = sharedSource.consent(sharedOwner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, sharedOwner, 'acme', 'web');
  return {
    owner: sharedOwner,
    identity,
    s,
    source: sharedSource,
    records: sharedRecords,
    token,
    st,
    consent: decodeConsent(token).id,
  };
}

describe('evidence parts and summary', () => {
  test('evidence sent in parts matches begin, resumes after reopen, and keeps bounded reads per part', async () => {
    const backend = new CountingBackend();
    const { owner, identity, s, source, token, st, records, consent } =
      await freshEnv({ backend });
    expect(records.length).toBeGreaterThan(30);

    const begun = await s.migrator.begin(st.edit, token, source.evidence);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    const viaBegin = await s.migrator.verify(st.read);

    const pBackend = new CountingBackend();
    const other = await service({ identity, backend: pBackend });
    await tenant(other, 'acme', [{ who: owner, repos: ['web'] }]);
    const ot = await steps(other, owner, 'acme', 'web');
    const chunks = parts(records, 10);
    const [first, ...rest] = chunks;

    expect(await other.migrator.openEvidence(ot.edit, token)).toEqual({
      consent,
      received: 0,
    });
    pBackend.forget();
    expect(await other.migrator.addEvidence(ot.edit, first)).toEqual({
      consent,
      received: first.length,
    });
    expect(ownReads(pBackend).length).toBeLessThanOrEqual(first.length + 3);
    expect(tenantReads(pBackend).length).toBeLessThanOrEqual(2);
    expect(pBackend.scans.filter((p) => p.includes('/received/'))).toEqual([]);

    const reopened = await other.reopen();
    const ot2 = await steps(reopened, owner, 'acme', 'web');
    pBackend.forget();
    expect(await reopened.migrator.openEvidence(ot2.edit, token)).toEqual({
      consent,
      received: first.length,
    });
    expect(ownReads(pBackend).length).toBeLessThanOrEqual(3);
    expect(tenantReads(pBackend).length).toBeLessThanOrEqual(2);
    // Resending an already-stored part does not double count.
    expect(await reopened.migrator.addEvidence(ot2.edit, first)).toEqual({
      consent,
      received: first.length,
    });

    let received = first.length;
    for (const part of rest) {
      pBackend.forget();
      received += part.length;
      expect(await reopened.migrator.addEvidence(ot2.edit, part)).toEqual({
        consent,
        received,
      });
      expect(ownReads(pBackend).length).toBeLessThanOrEqual(part.length + 3);
      expect(pBackend.scans.filter((p) => p.includes('/received/'))).toEqual(
        []
      );
    }
    expect((await reopened.migrator.status('acme', 'web'))?.state).toBe(
      'receiving'
    );
    expect(await reopened.migrator.finishEvidence(ot2.edit)).toEqual(begun);
    expect(await reopened.migrator.finishEvidence(ot2.edit)).toEqual(begun);
    expect((await reopened.migrator.status('acme', 'web'))?.state).toBe(
      'importing'
    );

    await transfer(source, owner, reopened.migrator, ot2.edit, token);
    await buildPatches(reopened.migrator, ot2);
    expect(await reopened.migrator.verify(ot2.read)).toEqual(viaBegin);
    const digest = (await s.migrator.status('acme', 'web'))?.report;
    expect(digest).toBeString();
    expect((await reopened.migrator.status('acme', 'web'))?.report).toBe(
      digest
    );
  });

  test('addEvidence and finishEvidence reject forged, miskeyed, conflicting, missing, or stale-consent records', async () => {
    const { owner, s, source, token, st, records, consent } = await freshEnv();
    await s.migrator.openEvidence(st.edit, token);
    const before = [...(await s.backend.list('migrate/'))].sort();

    const ops = records.filter((r) => r.kind === 'op');
    const [op, otherOp] = ops;
    const objects = records.filter((r) => r.kind === 'object');
    const [obj, otherObj] = objects;
    const good = records.filter((r) => r.kind !== 'op').slice(0, 10);

    await refused(
      s.migrator.addEvidence(st.edit, [
        ...good,
        { ...op, record: { ...(op.record as Op), sig: new Uint8Array(64) } },
      ]),
      'invalid_evidence'
    );
    await refused(
      s.migrator.addEvidence(st.edit, [...good, { ...op, key: otherOp.key }]),
      'invalid_evidence'
    );
    await refused(
      s.migrator.addEvidence(st.edit, [
        {
          ...otherObj,
          record: { ...(otherObj.record as object), plaintext_id: 42 },
        },
      ]),
      'invalid_evidence'
    );
    expect([...(await s.backend.list('migrate/'))].sort()).toEqual(before);

    // Extra v field on a record is normalized to storage v1; relabelled object refused.
    await s.migrator.addEvidence(st.edit, [obj]);
    const relabelled = {
      ...obj,
      record: {
        ...(obj.record as EncryptedObject),
        plaintext_id: (otherObj.record as EncryptedObject).plaintext_id,
      },
    };
    await refused(
      s.migrator.addEvidence(st.edit, [relabelled]),
      'invalid_evidence'
    );
    await refused(
      s.migrator.addEvidence(st.edit, [otherObj, relabelled]),
      'invalid_evidence'
    );

    // Omitting one required op fails finishEvidence and stays receiving until it arrives.
    const restWithoutOp = records
      .filter((r) => r !== obj && r !== op)
      .map((r) => (r === otherOp ? ({ ...r, v: 2 } as EvidenceRecord) : r));
    for (const part of parts(restWithoutOp, 15)) {
      await s.migrator.addEvidence(st.edit, part);
    }
    const missingErr = await refused(
      s.migrator.finishEvidence(st.edit),
      'invalid_evidence'
    );
    expect(missingErr.message).toBe(`operation ${op.key} is missing`);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('receiving');
    await refused(s.migrator.missing(st.edit), 'wrong_state');

    expect(await s.migrator.addEvidence(st.edit, [op])).toEqual({
      consent,
      received: records.length,
    });
    expect((await s.migrator.finishEvidence(st.edit)).files).toBe(
      source.files().length
    );

    // A mislabelled object under one consent does not poison a later consent after rollback.
    await s.migrator.rollback(st.integrate);
    const badConsent = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const mislabelled = {
      ...obj,
      record: {
        ...(obj.record as EncryptedObject),
        plaintext_id: (otherObj.record as EncryptedObject).plaintext_id,
        nonce: new Uint8Array(24),
      },
    };
    await s.migrator.openEvidence(st.edit, badConsent);
    await s.migrator.addEvidence(st.edit, [mislabelled]);
    for (const part of parts(
      records.filter((r) => r !== obj),
      15
    )) {
      await s.migrator.addEvidence(st.edit, part);
    }
    await refused(s.migrator.finishEvidence(st.edit), 'invalid_evidence');
    await s.migrator.rollback(st.integrate);

    const cleanConsent = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    await inParts(s.migrator, st.edit, cleanConsent, records);
    await transfer(source, owner, s.migrator, st.edit, cleanConsent);
    await buildPatches(s.migrator, st);
    await s.migrator.verify(st.read);
    const archive = verifyArchive(await s.migrator.export(st.read));
    expect(archive.evidence.objects.find((o) => o.id === obj.key)).toEqual(
      obj.record as EncryptedObject
    );

    // Records from an earlier multi-view consent do not leak into a narrower later consent.
    const srv = keyless('http://views.test');
    const author = await Author.create(srv, owner, 'acme/views');
    await author.publish({ 'README.md': 'hi', 'src/a.ts': 'a' });
    await author.client.createView('acme/views', author.repo, 'release', [
      ...author.repo.log.heads('main'),
    ]);
    const s2 = await service();
    await tenant(s2, 'acme', [{ who: owner, repos: ['views'] }]);
    const st2 = await steps(s2, owner, 'acme', 'views');
    const target2 = {
      service: s2.authority.did,
      tenant: 'acme',
      repo: 'views',
    };
    const both = await readSource(srv, owner, 'acme/views');
    await inParts(
      s2.migrator,
      st2.edit,
      both.consent(owner, target2),
      evidenceRecords(both.evidence)
    );
    await s2.migrator.rollback(st2.integrate);

    const mainOnly = await Source.read(
      new Client(srv.url, owner, srv.fetch),
      'acme/views',
      { server: srv.url, views: ['main'] }
    );
    const mainToken = mainOnly.consent(owner, target2);
    const prog = await inParts(
      s2.migrator,
      st2.edit,
      mainToken,
      evidenceRecords(mainOnly.evidence)
    );
    expect(prog.consent).toBe(decodeConsent(mainToken).id);
    expect(prog.files).toBe(mainOnly.files().length);
  });

  test('summary chunk lookups, Inventory digest, and post-finishEvidence reads stay bounded', async () => {
    const backend = new CountingBackend();
    const { owner, s, source, token, st, records } = await freshEnv({
      backend,
    });
    const progress = await inParts(s.migrator, st.edit, token, records);

    backend.forget();
    const missing = await s.migrator.missing(st.edit);
    expect(missing).toHaveLength(progress.files);
    expect(await s.migrator.missing(st.edit, 3)).toEqual(missing.slice(0, 3));
    const [first, second] = missing;
    expect(
      await s.migrator.put(st.edit, {
        ...first,
        bytes: await source.plaintext(owner, first),
      })
    ).toBe('stored');
    expect(
      backend.gets.filter(
        (k) =>
          k.startsWith('migrate/') &&
          (k.includes('/evidence/') || k.includes('/index/'))
      )
    ).toEqual([]);

    const data = await source.plaintext(owner, second);
    backend.forget();
    await s.migrator.put(st.edit, { ...second, bytes: data });
    expect(
      backend.gets.filter(
        (k) => k.includes('/summary/') && k.includes('/files/')
      )
    ).toHaveLength(1);
    expect(backend.gets.filter((k) => k.includes('/evidence/'))).toEqual([]);

    // Inventory digests identically to JSON list.
    const list: [string, string, number][] = [
      ['README.md', 'b3-one', 12],
      ['docs/a "quoted", name.md', 'b3-two', 0],
      ['src/ünïcode.ts', 'b3-three', 4096],
    ];
    const inv = new Inventory();
    for (const [p, id, sz] of list) inv.add(p, id, sz);
    expect([inv.files, inv.bytes]).toEqual([3, 4108]);
    expect(inv.digest()).toBe(
      digest('thaddeus.migrate.inventory.v1', JSON.stringify(list))
    );
    expect(new Inventory().digest()).toBe(
      digest('thaddeus.migrate.inventory.v1', JSON.stringify([]))
    );

    // 4,500 files straddling the 2,000-file chunk boundary.
    const mem = new MemoryBackend();
    const prefix = 'migrate/t/r/summary/c/';
    const files = Array.from({ length: 4_500 }, (_, i) => ({
      path: `f/${String(i).padStart(5, '0')}`,
      contentId: 'a'.repeat(64),
    }));
    files[1_999] = { path: 'f/01999', contentId: 'a'.repeat(64) };
    files[2_000] = { path: 'f/01999', contentId: 'b'.repeat(64) };
    await writeSummary(
      mem,
      prefix,
      'c',
      {
        owner: 'did:key:owner',
        repo: 'acme/web',
        views: [
          {
            view: 'main',
            chain: [],
            history: [
              {
                version: 0,
                head: 'h'.repeat(64),
                revision: 'r',
                entries: files,
              },
            ],
          },
        ],
        files,
      },
      'evidence-digest'
    );
    const meta = (await readMeta(mem, prefix))!;
    expect(meta.files).toBe(4_500);
    expect(meta.chunks).toHaveLength(3);
    expect([
      chunkOf(meta, files[0]),
      chunkOf(meta, files[1_999]),
      chunkOf(meta, files[2_000]),
      chunkOf(meta, files[4_499]),
    ]).toEqual([0, 0, 1, 2]);
    for (const i of [0, 1_999, 2_000, 3_999, 4_499]) {
      expect(await holds(mem, prefix, meta, files[i])).toBe(true);
    }
    for (const absent of [
      { path: 'a', contentId: 'a'.repeat(64) },
      { path: 'f/01999', contentId: 'c'.repeat(64) },
      { path: 'z', contentId: 'a'.repeat(64) },
    ]) {
      expect(await holds(mem, prefix, meta, absent)).toBe(false);
    }
  });

  test('missing summary from older hub asks to roll back, and cut-over rollback reads only consent', async () => {
    const backend = new CountingBackend();
    const { owner, s, source, token, st, records, consent } = await freshEnv({
      backend,
    });
    await s.migrator.begin(st.edit, token, source.evidence);
    for (const key of await backend.list('migrate/')) {
      if (key.includes('/summary/')) await backend.delete(key);
    }
    const [file] = source.files();
    for (const attempt of [
      () => s.migrator.missing(st.edit),
      () => s.migrator.put(st.edit, { ...file, bytes: new Uint8Array() }),
      () => s.migrator.verify(st.read),
      () => s.migrator.finishEvidence(st.edit),
      () => s.migrator.openEvidence(st.edit, token),
      () => s.migrator.begin(st.edit, token, source.evidence),
    ]) {
      expect((await refused(attempt, 'wrong_state')).message).toBe(OLDER_HUB);
    }
    expect((await s.migrator.rollback(st.integrate)).state).toBe('rolled_back');

    await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    await s.migrator.verify(st.read);
    await s.migrator.cutover(st.integrate, await source.latest());
    for (const key of await backend.list('migrate/')) {
      if (key.includes('/summary/')) await backend.delete(key);
    }

    backend.forget();
    expect((await s.migrator.rollback(st.integrate)).state).toBe('rolled_back');
    const consentKey = (await backend.list('migrate/')).find((k) =>
      k.endsWith(`/consent/${consent}`)
    )!;
    expect(
      backend.gets.filter(
        (k) => k.startsWith('migrate/') && !k.includes('/state/')
      )
    ).toEqual([consentKey]);
    expect(await backend.list('trusted/acme/')).toEqual([]);
  });
});

describe('batched uploads, facts, and verify slices', () => {
  test('putMany enforces idempotency, atomicity, and 200-file / 8 MiB batch limits', async () => {
    expect([BATCH_FILES, BATCH_BYTES, VERIFY_FILES, VERIFY_BYTES]).toEqual([
      200,
      8 * 1024 * 1024,
      500,
      64 * 1024 * 1024,
    ]);
    const { owner, s, source, token, st, records } = await freshEnv();
    await inParts(s.migrator, st.edit, token, records);
    const missing = await s.migrator.missing(st.edit);
    const batch = await uploads(source, owner, missing.slice(0, 4));
    const [first, second, , fourth] = batch;

    // Atomic refusal leaves zero sealed files.
    await refused(
      s.migrator.putMany(st.edit, [
        ...batch.slice(0, 3),
        { ...fourth, bytes: bytes('bad') },
      ]),
      'content_mismatch'
    );
    await refused(
      s.migrator.putMany(st.edit, [
        ...batch.slice(0, 3),
        { ...fourth, path: 'elsewhere.txt' },
      ]),
      'not_in_evidence'
    );
    await refused(
      s.migrator.putMany(st.edit, 'not a list' as never),
      'malformed'
    );

    const MiB = 1024 * 1024;
    const fake = (i: number, size: number): FileUpload => ({
      path: `f/${i}`,
      contentId: 'a'.repeat(64),
      bytes: new Uint8Array(size),
    });
    const many = Array.from({ length: 201 }, (_, i) => fake(i, 1));
    expect(
      (await refused(s.migrator.putMany(st.edit, many), 'malformed')).message
    ).toBe('a batch holds at most 200 files');
    expect(
      (
        await refused(
          s.migrator.putMany(st.edit, [fake(0, 4 * MiB), fake(1, 4 * MiB + 1)]),
          'malformed'
        )
      ).message
    ).toBe('a batch of several files holds at most 8388608 bytes');
    // At-bound batches and oversized single files pass limit checks to summary lookup.
    await refused(
      s.migrator.putMany(st.edit, many.slice(0, 200)),
      'not_in_evidence'
    );
    await refused(
      s.migrator.putMany(st.edit, [fake(0, 4 * MiB), fake(1, 4 * MiB)]),
      'not_in_evidence'
    );
    await refused(
      s.migrator.putMany(st.edit, [fake(0, 9 * MiB)]),
      'not_in_evidence'
    );
    expect(await audited(s, 'plaintext.write')).toBe(0);

    expect(await s.migrator.putMany(st.edit, [first, second])).toEqual({
      stored: 2,
      present: 0,
    });
    expect(await s.migrator.putMany(st.edit, batch)).toEqual({
      stored: 2,
      present: 2,
    });
    const [fifth] = await uploads(source, owner, missing.slice(4, 5));
    expect(await s.migrator.putMany(st.edit, [fifth, fifth])).toEqual({
      stored: 1,
      present: 1,
    });
    expect(await s.migrator.putMany(st.edit, [])).toEqual({
      stored: 0,
      present: 0,
    });
    expect(await s.migrator.put(st.edit, first)).toBe('present');
    expect(await audited(s, 'plaintext.write')).toBe(5);
  });

  test('putMany writes content-facts before content, patches uses facts, and verify rejects tampered facts', async () => {
    const owner = Identity.create();
    const srv = keyless('http://facts.test');
    const web = await Author.create(srv, owner, 'acme/web');
    await web.publish({
      'logo.png': 'PNG\u0000data\n',
      'no-newline.txt': 'a\nb',
      'two.txt': 'one\ntwo\n',
      'blank.txt': '\n\n\n',
    });
    const b1 = new CountingBackend();
    const s1 = await service({ backend: b1 });
    await tenant(s1, 'acme', [{ who: owner, repos: ['web'] }]);
    const src1 = await readSource(srv, owner, 'acme/web');
    const tok1 = src1.consent(owner, {
      service: s1.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const st1 = await steps(s1, owner, 'acme', 'web');
    await s1.migrator.begin(st1.edit, tok1, src1.evidence);
    b1.forget();
    await transfer(src1, owner, s1.migrator, st1.edit, tok1);

    const facts: Record<string, unknown> = {};
    for (const key of await b1.list('trusted/acme/')) {
      const rec = decodeRecord((await b1.get(key))!) as Record<string, unknown>;
      if (key.includes('/content-facts/')) {
        const { path, ...rest } = rec;
        facts[path as string] = rest;
        const contentKey = key.replace('/content-facts/', '/content/');
        expect(b1.writes.indexOf(key)).toBeGreaterThanOrEqual(0);
        expect(b1.writes.indexOf(key)).toBeLessThan(
          b1.writes.indexOf(contentKey)
        );
      } else if (key.includes('/content/')) {
        expect('binary' in rec || 'lines' in rec).toBe(false);
      }
    }
    const idOf = (p: string) =>
      src1.files().find((f) => f.path === p)?.contentId;
    expect(facts).toEqual({
      'logo.png': {
        v: 1,
        contentId: idOf('logo.png'),
        size: 9,
        binary: true,
        lines: 1,
      },
      'no-newline.txt': {
        v: 1,
        contentId: idOf('no-newline.txt'),
        size: 3,
        binary: false,
        lines: 2,
      },
      'two.txt': {
        v: 1,
        contentId: idOf('two.txt'),
        size: 8,
        binary: false,
        lines: 2,
      },
      'blank.txt': {
        v: 1,
        contentId: idOf('blank.txt'),
        size: 3,
        binary: false,
        lines: 3,
      },
    });

    // On sizable repo: patches reads facts for all 16 sides and opens only the 2 modified sides.
    const b2 = new CountingBackend();
    const { s, source, token, st, records } = await freshEnv({ backend: b2 });
    await inParts(s.migrator, st.edit, token, records);
    const order = await s.migrator.missing(st.edit);
    await transfer(source, sharedOwner, s.migrator, st.edit, token);
    b2.forget();
    await buildPatches(s.migrator, st);
    expect(b2.gets.filter((k) => k.includes('/content-facts/'))).toHaveLength(
      16
    );
    expect(b2.gets.filter((k) => k.includes('/content/'))).toHaveLength(2);
    expect(await audited(s, 'plaintext.read')).toBe(2);

    // Tampering lines, binary, or size fails verify until restored.
    const mutations: [number, (f: Record<string, unknown>) => unknown][] = [
      [2, (f) => ({ ...f, lines: (f.lines as number) + 1 })],
      [5, (f) => ({ ...f, binary: !(f.binary as boolean) })],
      [9, (f) => ({ ...f, size: (f.size as number) + 1 })],
    ];
    const trusted = await b2.list('trusted/acme/');
    for (const [n, mutate] of mutations) {
      const file = order[n];
      const key = trusted.find(
        (k) => k.includes('/content-facts/') && k.endsWith(`/${file.contentId}`)
      )!;
      const original = (await b2.get(key))!;
      await b2.put(
        key,
        encodeRecord(mutate(decodeRecord(original) as Record<string, unknown>))
      );
      const err = await refused(s.migrator.verify(st.read), 'invalid_evidence');
      expect(err.message).toBe(
        `the facts stored for ${file.path} do not match its content`
      );
      await b2.put(key, original);
    }
    expect((await s.migrator.verify(st.read)).files).toBe(order.length);
  });

  test('verifyNext slices match verify, honor file and byte limits, and resume after reopen', async () => {
    const { owner, identity, s, source, token, st, records } = await freshEnv();
    await inParts(s.migrator, st.edit, token, records);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    const whole = await s.migrator.verify(st.read);

    // Second service with same identity verifies in slices of 4, reopening mid-way.
    const other = await service({ identity });
    await tenant(other, 'acme', [{ who: owner, repos: ['web'] }]);
    const ot = await steps(other, owner, 'acme', 'web');
    const progress = await inParts(other.migrator, ot.edit, token, records);
    await transfer(source, owner, other.migrator, ot.edit, token);
    await buildPatches(other.migrator, ot);
    const patching = await audited(other, 'plaintext.read');

    await refused(other.migrator.verifyNext(ot.read, 0), 'malformed');
    await refused(other.migrator.verifyNext(ot.read, 1.5), 'malformed');
    await refused(other.migrator.verifyNext(ot.edit, 4), 'scope_denied');

    expect(await other.migrator.verifyNext(ot.read, 4)).toEqual({
      done: false,
      checked: 4,
      total: progress.files,
    });
    expect((await other.migrator.status('acme', 'web'))?.state).toBe(
      'importing'
    );
    const reopened = await other.reopen();
    const ot2 = await steps(reopened, owner, 'acme', 'web');
    let lastReport;
    const opened: number[] = [];
    while (lastReport === undefined) {
      const before = await audited(reopened, 'plaintext.read');
      const step = await reopened.migrator.verifyNext(ot2.read, 4);
      opened.push((await audited(reopened, 'plaintext.read')) - before);
      if (step.done) lastReport = step.report;
    }
    expect(Math.max(...opened)).toBeLessThanOrEqual(4);
    expect(lastReport).toEqual(whole);
    expect(await audited(reopened, 'plaintext.read')).toBe(
      patching + progress.files
    );
    expect((await reopened.migrator.status('acme', 'web'))?.report).toBe(
      (await s.migrator.status('acme', 'web'))?.report as string
    );
    // Calling again after verified opens nothing.
    expect(await reopened.migrator.verifyNext(ot2.read, 4)).toEqual({
      done: true,
      report: whole,
    });
    expect(await audited(reopened, 'plaintext.read')).toBe(
      patching + progress.files
    );
    expect(
      (
        await reopened.migrator.cutover(ot2.integrate, await source.latest())
      ).views.map((v) => v.view)
    ).toEqual(['main']);

    // Byte budget enforcement (1 byte and 45 bytes).
    const env3 = await freshEnv();
    await inParts(env3.s.migrator, env3.st.edit, env3.token, env3.records);
    const order = await env3.s.migrator.missing(env3.st.edit);
    const sizes = (await uploads(env3.source, owner, order)).map(
      (f) => f.bytes.length
    );
    await transfer(
      env3.source,
      owner,
      env3.s.migrator,
      env3.st.edit,
      env3.token
    );
    await buildPatches(env3.s.migrator, env3.st);
    const p3 = await audited(env3.s, 'plaintext.read');
    const budgeted = (verifyBytes: number) =>
      new Migrator({
        authority: env3.s.authority,
        custody: env3.s.custody,
        backend: env3.s.backend,
        now: env3.s.clock.now,
        verifyBytes,
      });

    const tiny = budgeted(1);
    for (const checked of [1, 2]) {
      const before = await audited(env3.s, 'plaintext.read');
      expect(await tiny.verifyNext(env3.st.read, 7)).toEqual({
        done: false,
        checked,
        total: order.length,
      });
      expect((await audited(env3.s, 'plaintext.read')) - before).toBe(1);
    }
    const small = budgeted(45);
    const lengths: number[] = [];
    let at = 2;
    let rep;
    while (rep === undefined) {
      const step = await small.verifyNext(env3.st.read, 7);
      const end = step.done ? order.length : step.checked;
      const slice = sizes.slice(at, end);
      const totalBytes = slice.reduce((a, b) => a + b, 0);
      lengths.push(slice.length);
      expect(totalBytes - (slice.at(-1) ?? 0)).toBeLessThan(45);
      expect(totalBytes >= 45 || end === order.length).toBe(true);
      if (step.done) rep = step.report;
      at = end;
    }
    expect(Math.max(...lengths)).toBeLessThan(7);
    expect(rep.bytes).toBe(sizes.reduce((a, b) => a + b, 0));
    expect((await audited(env3.s, 'plaintext.read')) - p3).toBe(order.length);
  });

  test('verify detects corrupt summary counts, missing or vanished files, and resets on rollback', async () => {
    const { owner, s, source, token, st, records, consent } = await freshEnv();
    const progress = await inParts(s.migrator, st.edit, token, records);
    const order = await s.migrator.missing(st.edit);
    await transfer(source, owner, s.migrator, st.edit, token, { limit: 5 });

    await refused(s.migrator.patches(st.read, st.edit, 200), 'incomplete');
    await refused(s.migrator.verifyNext(st.read, 4), 'incomplete');
    await refused(s.migrator.verify(st.read), 'incomplete');
    await refused(
      s.migrator.cutover(st.integrate, await source.latest()),
      'wrong_state'
    );

    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);

    // File lost ahead of cursor fails mid-verify; re-upload resumes without re-opening prior files.
    const contentKeyOf = async (file: FileRef) =>
      (await s.backend.list('trusted/acme/')).find(
        (k) => k.includes('/content/') && k.endsWith(`/${file.contentId}`)
      )!;
    await s.backend.delete(await contentKeyOf(order[5]));
    const beforeMid = await audited(s, 'plaintext.read');
    expect(await s.migrator.verifyNext(st.read, 4)).toEqual({
      done: false,
      checked: 4,
      total: progress.files,
    });
    await refused(s.migrator.verifyNext(st.read, 4), 'incomplete');
    await transfer(source, owner, s.migrator, st.edit, token);

    // File lost behind cursor fails at the final slice and triggers a full re-open after re-upload.
    let slice = await s.migrator.verifyNext(st.read, 4);
    while (!slice.done && slice.total - slice.checked > 4) {
      slice = await s.migrator.verifyNext(st.read, 4);
    }
    const lost = order[0];
    await s.backend.delete(await contentKeyOf(lost));
    const vanished = await refused(
      s.migrator.verifyNext(st.read, 4),
      'incomplete'
    );
    expect(vanished.message).toBe(
      `${lost.path} is no longer sealed; upload it again and verify again`
    );
    const [reupload] = await uploads(source, owner, [lost]);
    expect(await s.migrator.putMany(st.edit, [reupload])).toEqual({
      stored: 1,
      present: 0,
    });
    const beforeReopen = await audited(s, 'plaintext.read');
    const report = await s.migrator.verify(st.read);
    expect((await audited(s, 'plaintext.read')) - beforeReopen).toBe(
      progress.files
    );
    expect(beforeReopen).toBeGreaterThan(beforeMid);

    // Rollback clears cursors; corrupted summary count refuses without looping.
    const once = await audited(s, 'plaintext.read');
    await s.migrator.rollback(st.integrate);
    await inParts(s.migrator, st.edit, token, records);
    await refused(s.migrator.verifyNext(st.read, 4), 'incomplete');
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);

    const metaKey = (await s.backend.list('migrate/acme/')).find((k) =>
      k.endsWith(`/summary/${consent}/meta`)
    )!;
    const origMeta = (await s.backend.get(metaKey))!;
    const metaObj = decodeRecord(origMeta) as Record<string, unknown>;
    await s.backend.put(
      metaKey,
      encodeRecord({ ...metaObj, files: progress.files + 1 })
    );
    const stopped = `verify stopped at ${progress.files} of ${progress.files + 1} files: the stored summary names files its chunks do not hold`;
    for (let call = 0; call < 2; call++) {
      expect(
        (
          await refused(
            s.migrator.verifyNext(st.read, VERIFY_FILES),
            'malformed'
          )
        ).message
      ).toBe(stopped);
    }
    expect(
      (await refused(s.migrator.verify(st.read), 'malformed')).message
    ).toBe(stopped);
    expect((await s.migrator.status('acme', 'web'))?.state).toBe('importing');

    await s.backend.put(metaKey, origMeta);
    expect(await s.migrator.verify(st.read)).toEqual(report);
    expect((await audited(s, 'plaintext.read')) - once).toBe(
      progress.files + 2
    );
  });

  test('transferTo batches up to 200 files or 8 MiB, isolates oversized files, and honors limit', async () => {
    const { owner, s, source, token, st, records } = await freshEnv();
    const progress = await inParts(s.migrator, st.edit, token, records);
    const inner = boundTarget(s.migrator, st.edit);
    const realBatches: FileUpload[][] = [];
    expect(
      await transferTo(
        source,
        owner,
        {
          ...inner,
          putMany: (files) => {
            realBatches.push([...files]);
            return inner.putMany(files);
          },
        },
        token
      )
    ).toEqual({ stored: progress.files, present: 0, remaining: 0 });
    expect(realBatches.flat()).toHaveLength(progress.files);
    expect(await inner.missing(1)).toEqual([]);

    const hub = Identity.create().did;
    const MiB = 1024 * 1024;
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
    const synthSource = {
      owner: owner.did,
      plaintext: (_: Identity, file: FileRef) =>
        Promise.resolve(new Uint8Array(Number(file.contentId))),
    } as unknown as Source;
    const synthToken = signConsent(owner, {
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

    expect(await transferTo(synthSource, owner, target, synthToken)).toEqual({
      stored: files.length,
      present: 0,
      remaining: 0,
    });
    expect(batches.map((b) => b.length)).toEqual([200, 52, 1, 1, 2]);
    for (const batch of batches) {
      const total = batch.reduce((a, b) => a + b, 0);
      expect(total <= 8 * MiB || batch.length === 1).toBe(true);
    }
    expect(batches.flat()).toEqual(sizes);

    batches.length = 0;
    sealed.clear();
    expect(
      await transferTo(synthSource, owner, target, synthToken, { limit: 210 })
    ).toEqual({ stored: 210, present: 0, remaining: files.length - 210 });
    expect(batches.map((b) => b.length)).toEqual([200, 10]);
  });
});
