import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import type { Backend } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  decodeReputationArchive as decodeArchive,
  encodeReputationArchive as encodeArchive,
  REPUTATION_ARCHIVE_FORMAT,
  ReputationArchiveLimitError,
} from '../src/archive';
import {
  attest,
  attestWithSigner,
  canonicalContribution,
  type Contribution,
  type ContributionFields,
  signClaim,
  signContribution,
  verifyContribution,
} from '../src/contribution';
import { ReputationLog } from '../src/reputationlog';

beforeAll(ready);

const f = (over: Partial<ContributionFields> = {}): ContributionFields => ({
  repo: 'acme/web',
  ref: 'op-1',
  kind: 'merge',
  at: '2026-07-01T00:00:00Z',
  ...over,
});
const mk = (s: Identity, h: Identity, over?: Partial<ContributionFields>) =>
  signContribution(f(over), s, h);
const arch = (subject: string, contributions: readonly Contribution[]) => ({
  format: REPUTATION_ARCHIVE_FORMAT,
  subject,
  contributions,
});

async function errMsg(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error('expected rejection');
}

describe('contribution signing and verification', () => {
  test('sync/async signing verifies, derives fields, and rejects bad sigs or kinds', async () => {
    const sub = Identity.create();
    const host = Identity.create();
    const c = mk(sub, host);
    expect(verifyContribution(c)).toEqual({ authentic: true, attested: true });
    expect([c.subject, c.host, c.repo, c.ref, c.kind]).toEqual([
      sub.did,
      host.did,
      'acme/web',
      'op-1',
      'merge',
    ]);

    const asyncC = await attestWithSigner(signClaim(f(), sub), {
      did: host.did,
      sign: (m) => Promise.resolve(host.sign(m)),
    });
    expect(verifyContribution(asyncC)).toEqual({
      authentic: true,
      attested: true,
    });
    expect(
      await errMsg(
        attestWithSigner(signClaim(f(), sub), {
          did: host.did,
          sign: () => Promise.resolve(new Uint8Array(64)),
        })
      )
    ).toContain('invalid signature');
    expect(() =>
      mk(sub, host, { kind: 'bogus' as ContributionFields['kind'] })
    ).toThrow();
  });

  test('tampering and malformed DIDs fail per-side while keeping subject portability', () => {
    const sub = Identity.create();
    const host = Identity.create();
    const other = Identity.create();
    const c = mk(sub, host);
    expect(verifyContribution({ ...c, ref: 'op-evil' })).toEqual({
      authentic: false,
      attested: false,
    });
    expect(verifyContribution({ ...c, subject: other.did }).authentic).toBe(
      false
    );

    const bytes = canonicalContribution({
      ...f(),
      subject: sub.did,
      host: host.did,
    });
    for (const bad of [
      { ...c, host: other.did },
      { ...c, host_sig: other.sign(bytes) },
      { ...c, host: 'did:key:notvalid' },
      { ...c, host: '' },
    ]) {
      expect(verifyContribution(bad)).toEqual({
        authentic: true,
        attested: false,
      });
    }
  });
});

describe('ReputationLog aggregation and trust sets', () => {
  test('verifies cross-instance, keeps invalid records idempotently, orders deterministically, and avoids unrelated scans', () => {
    const alice = Identity.create();
    const host = Identity.create();
    const stray = Identity.create();
    const [c1, c2, c3] = ['op-1', 'op-2', 'op-3'].map((ref) =>
      mk(alice, host, { ref })
    );

    const log = new ReputationLog();
    log.append(c1);
    expect(log.verify(c1)).toEqual({ authentic: true, attested: true });
    expect(log.forSubject(alice.did)).toHaveLength(1);
    Object.defineProperty(c1, 'subject', {
      get: () => {
        throw new Error('unrelated contribution was inspected');
      },
    });
    expect([...log.iterateArchiveContributions(Identity.create().did)]).toEqual(
      []
    );

    const forged = { ...c2, subj_sig: stray.sign(new Uint8Array([1])) };
    const logF = new ReputationLog();
    logF.append(forged);
    logF.append(forged);
    expect(logF.forSubject(alice.did)).toHaveLength(1);

    const a = new ReputationLog();
    const b = new ReputationLog();
    for (const c of [c2, c3]) a.append(c);
    for (const c of [c3, c2]) b.append(c);
    expect(a.forSubject(alice.did).map((c) => c.ref)).toEqual(
      b.forSubject(alice.did).map((c) => c.ref)
    );
  });

  test('profile partitions attested/untrusted/claimed/dropped and reflects host rotation', () => {
    const alice = Identity.create();
    const trusted = Identity.create();
    const foreign = Identity.create();
    const stray = Identity.create();
    const log = new ReputationLog();
    log.append(mk(alice, trusted, { ref: 'trusted' }));
    log.append(mk(alice, foreign, { ref: 'foreign' }));
    log.append({
      ...mk(alice, trusted, { ref: 'claimed' }),
      host_sig: stray.sign(new Uint8Array([9])),
    });
    log.append({
      ...mk(alice, trusted, { ref: 'dropped', kind: 'review' }),
      subj_sig: stray.sign(new Uint8Array([7])),
    });

    const p = log.profile(alice.did, new Set([trusted.did]));
    expect(p.attested.map((c) => c.ref)).toEqual(['trusted']);
    expect(p.untrusted.map((c) => c.ref)).toEqual(['foreign']);
    expect(p.claimed.map((c) => c.ref)).toEqual(['claimed']);
    expect(p.byKind).toEqual({ merge: 1, review: 0, release: 0 });

    const rotated = log.profile(alice.did, new Set());
    expect([
      rotated.counted.length,
      rotated.attested.length,
      rotated.untrusted.length,
    ]).toEqual([0, 0, 2]);
  });

  test('counts one event across timestamps and trusted hosts regardless of append order', () => {
    const alice = Identity.create();
    const h1 = Identity.create();
    const h2 = Identity.create();
    const c1 = mk(alice, h1);
    const c2 = mk(alice, h2, { at: '2026-07-02T00:00:00Z' });
    const trust = new Set([h1.did, h2.did]);
    const [fwd, rev] = [new ReputationLog(), new ReputationLog()];
    fwd.append(c1);
    fwd.append(c2);
    rev.append(c2);
    rev.append(c1);
    const p = fwd.profile(alice.did, trust);
    expect([p.attested.length, p.counted.length, p.byKind.merge]).toEqual([
      2, 1, 1,
    ]);
    expect(rev.profile(alice.did, trust).counted).toEqual(p.counted);
  });
});

describe('portable archive, decode bounds, and durability', () => {
  test('archive round-trips, normalizes order/dups, accepts empty, and rejects invalid wire inputs', () => {
    const sub = Identity.create();
    const host = Identity.create();
    const a = mk(sub, host, { ref: 'a' });
    const b = mk(sub, host, {
      ref: 'b',
      kind: 'review',
      at: '2026-07-02T00:00:00Z',
    });
    const encoded = encodeArchive(arch(sub.did, [b, a, a]));
    const decoded = decodeArchive(encoded);
    expect(decoded.contributions.map((c) => c.ref)).toEqual(['a', 'b']);
    expect(decoded.contributions[0]?.subj_sig).toEqual(a.subj_sig);
    expect(decoded.contributions[0]?.host_sig).toEqual(a.host_sig);
    expect(encodeArchive(decoded)).toBe(encoded);
    expect(
      decodeArchive(encodeArchive(arch(sub.did, []))).contributions
    ).toEqual([]);

    expect(() => decodeArchive('{')).toThrow('malformed');
    expect(() =>
      decodeArchive(
        JSON.stringify({
          format: 'future',
          subject: sub.did,
          contributions: [],
        })
      )
    ).toThrow('unsupported');
    expect(() => encodeArchive(arch(Identity.create().did, [a]))).toThrow(
      'different subject'
    );
    expect(() =>
      encodeArchive(
        arch(sub.did, [{ ...a, host_sig: new Uint8Array(a.host_sig) }])
      )
    ).not.toThrow();

    const badSig = new Uint8Array(a.host_sig);
    badSig[0] = (badSig[0] ?? 0) ^ 1;
    expect(() =>
      encodeArchive(arch(sub.did, [{ ...a, host_sig: badSig }]))
    ).toThrow('authentic and host-attested');

    const wire = JSON.parse(encodeArchive(arch(sub.did, [a]))) as {
      contributions: { subj_sig: string }[];
    };
    wire.contributions[0].subj_sig += '=';
    expect(() => decodeArchive(JSON.stringify(wire))).toThrow(
      'canonical base64'
    );
  });

  test('bounded decode checks UTF-8 bytes before parse, inclusive multibyte fields, and raw count', () => {
    let caught: unknown;
    try {
      decodeArchive('💥{', { maxBytes: 4 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ReputationArchiveLimitError);
    expect((caught as ReputationArchiveLimitError).code).toBe(
      'archive_too_large'
    );

    const sub = Identity.create();
    const host = Identity.create();
    const encoded = encodeArchive(
      arch(sub.did, [mk(sub, host, { repo: 'é', ref: 'r' })])
    );
    expect(
      decodeArchive(encoded, {
        maxBytes: new TextEncoder().encode(encoded).length,
        maxContributions: 1,
        maxFieldBytes: 128,
      }).contributions
    ).toHaveLength(1);
    expect(() =>
      decodeArchive(encoded, { maxContributions: 0 as never })
    ).toThrow(RangeError);
    expect(() => decodeArchive(encoded, { maxFieldBytes: 1 })).toThrow(
      ReputationArchiveLimitError
    );

    const raw = JSON.parse(encoded) as { contributions: unknown[] };
    raw.contributions.push(null);
    expect(() =>
      decodeArchive(JSON.stringify(raw), { maxContributions: 1 })
    ).toThrow(ReputationArchiveLimitError);
  });

  test('durable log reloads attested claims, skips torn records, imports archives atomically, and rolls back on write error', async () => {
    const backend = new MemoryBackend();
    const sub = Identity.create();
    const host = Identity.create();
    const claim = signClaim(f({ ref: 'op-2' }), sub);
    expect(claim.subject).toBe(sub.did);
    expect(claim.subj_sig).toBeInstanceOf(Uint8Array);

    const reps = new ReputationLog(backend);
    await reps.ingest(mk(sub, host, { ref: 'op-1' }));
    await reps.ingest(attest(claim, host));
    await backend.put('rep/torn', new TextEncoder().encode('{not valid'));
    const reopened = await ReputationLog.load(backend);
    expect(reopened.profile(sub.did, new Set([host.did])).byKind.merge).toBe(2);

    const mem = new ReputationLog();
    await mem.ingest(mk(sub, host, { ref: 'op-3' }));
    expect(mem.profile(sub.did, new Set([host.did])).byKind.merge).toBe(1);

    const bundle = arch(sub.did, [mk(sub, host, { ref: 'portable' })]);
    expect(await reps.ingestArchive(bundle)).toEqual({
      imported: 1,
      duplicates: 0,
      total: 3,
    });
    expect(await reps.ingestArchive(bundle)).toEqual({
      imported: 0,
      duplicates: 1,
      total: 3,
    });
    expect(await backend.list('rep-import/')).toHaveLength(1);
    expect(
      (await ReputationLog.load(backend)).archive(sub.did).contributions
    ).toHaveLength(3);

    const failing: Backend = {
      get: (k) => backend.get(k),
      openScan: (p) => backend.openScan(p),
      list: (p) => backend.list(p),
      delete: (k) => backend.delete(k),
      put: () => Promise.reject(new Error('write failed')),
    };
    const failedLog = new ReputationLog(failing);
    expect(await errMsg(failedLog.ingestArchive(bundle))).toContain(
      'write failed'
    );
    expect(failedLog.forSubject(sub.did)).toEqual([]);
  });
});
