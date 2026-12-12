import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import {
  DEFAULT_REVIEW_LIMITS,
  reviewerCapabilityId,
  type ReviewLimits,
  ReviewLog,
  signReviewerCapability,
  signReviewRevocation,
  signScopedVeto,
  signVeto,
  signVetoWithdrawal,
  verifyVeto,
  vetoId,
  VetoLog,
} from '../src';
import { canonicalVeto } from '../src/veto';

beforeAll(ready);

const AT = '2026-07-01T00:00:00Z';
const enc = (s: string) => new TextEncoder().encode(s);

async function rejects(p: Promise<unknown>, msg?: string): Promise<void> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(Error);
  if (msg !== undefined) expect((err as Error).message).toContain(msg);
}

function setup(backend = new MemoryBackend()) {
  const owner = Identity.create();
  const rev = Identity.create();
  const log = new ReviewLog('repo', owner.did, backend);
  const mkCap = (nonce = 'one', who = owner) =>
    signReviewerCapability(
      {
        repo: 'repo',
        reviewer: rev.did,
        paths: ['src/**'],
        at: AT,
        nonce,
        maxVetoesPerHour: 2,
        maxActiveVetoes: 2,
      },
      who
    );
  const cap = mkCap();
  const cid = reviewerCapabilityId(cap);
  const veto = (op = 'op', grant = cid, who = rev) =>
    signScopedVeto({ repo: 'repo', grant, op, reason: 'no', at: AT }, who);
  const wd = (
    v: Parameters<typeof vetoId>[0],
    who = rev,
    reason = 'ok',
    at = AT
  ) => signVetoWithdrawal({ repo: 'repo', veto: vetoId(v), reason, at }, who);
  const revoke = (grant = cid, who = owner) =>
    signReviewRevocation({ repo: 'repo', grant, reason: 'stop', at: AT }, who);
  const sub = (
    t: ReviewLog,
    v: ReturnType<typeof veto>,
    ts = 1000,
    path = 'src/a',
    lim: ReviewLimits = DEFAULT_REVIEW_LIMITS,
    who = rev
  ) => t.submit(v, who.did, { id: v.op, path }, ts, lim);
  return { owner, rev, log, cap, cid, mkCap, veto, wd, revoke, sub, backend };
}

describe('v1 veto and VetoLog', () => {
  test('signVeto/canonicalVeto are deterministic and reject tampering or empty fields', () => {
    const r = Identity.create();
    const other = Identity.create();
    const f = { op: 'op-1', reason: 'secret leak', at: AT };
    const v = signVeto(f, r);
    expect(v.reviewer).toBe(r.did);
    expect(verifyVeto(v)).toBe(true);
    for (const bad of [
      { ...v, op: 'other' },
      { ...v, reason: 'ok' },
      { ...v, at: '2020-01-01T00:00:00Z' },
      { ...v, reviewer: other.did },
      { ...v, sig: other.sign(new Uint8Array([1])) },
      { ...v, op: '' },
    ]) {
      expect(verifyVeto(bad)).toBe(false);
    }
    expect(() => signVeto({ ...f, reason: '' }, r)).toThrow(TypeError);
    const bytes = canonicalVeto(f, r.did);
    expect(bytes).toEqual(canonicalVeto(f, r.did));
    expect(new TextDecoder().decode(bytes)).toContain('thaddeus.veto.v1');
  });

  test('VetoLog records, retains unverified, dedups, orders deterministically, and reloads cleanly', async () => {
    const oplog = new OpLog(new MemoryStore());
    const author = Identity.create();
    const r1 = Identity.create();
    const r2 = Identity.create();
    const op = await oplog.write('main', 'src/a.rs', enc('fn a() {}'), author);

    const backend = new MemoryBackend();
    const durable = new VetoLog(backend);
    const v1 = await durable.record(op, { reason: 'secret', at: AT }, r1);
    expect(durable.status(v1)).toBe('verified');
    await new VetoLog(backend).ingest(v1);
    await backend.put('veto/torn', enc('{not valid'));
    const reloaded = await VetoLog.load(backend);
    expect(reloaded.forOp(op.id)).toHaveLength(1);
    expect(reloaded.status(reloaded.forOp(op.id)[0])).toBe('verified');

    const mem = new VetoLog();
    const v2 = signVeto({ op: op.id, reason: 'leak', at: AT }, r2);
    mem.append({ ...v1, reason: 'forged' });
    expect(mem.status(mem.forOp(op.id)[0])).toBe('unverified');
    mem.append(v1);
    mem.append(v1);
    mem.append(v2);
    expect(mem.forOp(op.id)).toHaveLength(3);

    const [a, b] = [new VetoLog(), new VetoLog()];
    a.append(v1);
    a.append(v2);
    b.append(v2);
    b.append(v1);
    expect(a.forOp(op.id).map((v) => v.reviewer)).toEqual(
      b.forOp(op.id).map((v) => v.reviewer)
    );
  });
});

describe('ReviewLog scoped capabilities and enforcement', () => {
  test('v2 vetoes bind repo/grant, resist downgrade, enforce path scope, and survive lifecycle reload', async () => {
    const { owner, rev, log, cap, veto, wd, revoke, sub, backend } = setup();
    const v = veto();
    expect(verifyVeto(v)).toBe(true);
    expect(verifyVeto({ ...v, repo: 'other' })).toBe(false);
    const { repo: _, grant: __, ...legacy } = v;
    expect(verifyVeto(legacy)).toBe(false);
    expect(verifyVeto({ ...v, grant: undefined })).toBe(false);

    await log.grant(cap);
    const op = { id: 'op', path: 'src/a' };
    expect(await sub(log, v, 1000)).toBe(true);
    expect(await sub(log, v, 1001)).toBe(false);
    for (const p of [
      'src/../a',
      'src//a',
      '/src/a',
      'src\\a',
      'src/./a',
      'other/a',
    ]) {
      await rejects(sub(log, veto('bad'), 1002, p));
    }

    const revLeg = signVeto({ op: 'op', reason: 'no', at: AT }, rev);
    expect(log.status(revLeg, op)).toBe('legacy');
    const ownerLeg = signVeto({ op: 'old', reason: 'no', at: AT }, owner);
    expect(log.status(ownerLeg, { id: 'old', path: 'src/a' })).toBe('active');
    await log.withdraw(wd(ownerLeg, owner));
    expect(log.status(ownerLeg, { id: 'old', path: 'src/a' })).toBe(
      'withdrawn'
    );

    await log.revoke(revoke());
    expect(log.status(v, op)).toBe('revoked');
    await rejects(sub(log, v, 1003));
    await log.withdraw(wd(v));
    expect(log.status(v, op)).toBe('withdrawn');

    const reopened = await ReviewLog.load(backend, 'repo', owner.did);
    expect(reopened.status(v, op)).toBe('withdrawn');
    expect(reopened.grants()).toHaveLength(0);
  });

  test('authority checks block wrong signers, protect event immutability, and forbid revoking owner marker', async () => {
    const { owner, rev, log, cap, mkCap, veto, wd, revoke, sub } = setup();
    const other = Identity.create();
    await log.grant(cap);
    await rejects(log.grant(mkCap('bad', other)));
    await rejects(log.revoke(revoke(undefined, rev)));
    await sub(log, veto(), 10);
    await rejects(log.withdraw(wd(veto(), other)));

    const grantEvt = [...log.events()].find((e) => e.kind === 'grant')!;
    if (grantEvt.kind === 'grant') grantEvt.capability.sig.fill(0);
    expect(log.grants()[0].sig.some((x) => x !== 0)).toBe(true);

    const lim = { maxVetoesPerHour: 10, maxActiveVetoes: 1 };
    const own = (id: string) => veto(id, 'owner', owner);
    await sub(log, own('a'), 1, 'src/a', lim, owner);
    await rejects(log.revoke(revoke('owner', owner)));
    await rejects(
      sub(log, own('b'), 2, 'src/b', lim, owner),
      'active veto limit'
    );
  });

  test('rate limits, active budgets across grants, owner limits, and restart recovery hold', async () => {
    const { owner, log, cap, veto, wd, sub, backend } = setup();
    await log.grant(cap);
    await sub(log, veto('a'), 1000);
    await sub(log, veto('b'), 1001);
    const reopened = await ReviewLog.load(backend, 'repo', owner.did);
    await rejects(sub(reopened, veto('c'), 1002));
    await reopened.withdraw(wd(veto('a'), owner));
    await rejects(sub(reopened, veto('c'), 1003));
    expect(await sub(reopened, veto('c'), 3601000)).toBe(true);

    const s = setup();
    await s.log.grant(s.cap);
    const lim = { maxVetoesPerHour: 20, maxActiveVetoes: 1 };
    await s.sub(s.log, s.veto('op'), 1, 'src/a', lim);
    const rep = s.mkCap('rep');
    const repId = reviewerCapabilityId(rep);
    await s.log.grant(rep);
    await rejects(
      s.sub(s.log, s.veto('next', repId), 2, 'src/a', lim),
      'active veto limit'
    );
    await s.log.withdraw(s.wd(s.veto('op')));
    expect(await s.sub(s.log, s.veto('next', repId), 3, 'src/a', lim)).toBe(
      true
    );
    const own = (id: string) => s.veto(id, 'owner', s.owner);
    await s.sub(s.log, own('oa'), 4, 'out/a', lim, s.owner);
    await rejects(
      s.sub(s.log, own('ob'), 5, 'out/a', lim, s.owner),
      'active veto limit'
    );
  });

  test('clock rollback cannot reopen pruned receipt windows before or after restart', async () => {
    const { owner, log, cap, veto, sub, backend } = setup();
    await log.grant(cap);
    const lim = { maxVetoesPerHour: 1, maxActiveVetoes: 10 };
    await sub(log, veto('old'), 1, 'src/a', lim);
    await sub(log, veto('new'), 3600001, 'src/b', lim);
    for (const cur of [log, await ReviewLog.load(backend, 'repo', owner.did)]) {
      await rejects(sub(cur, veto('rb'), 2, 'src/c', lim), 'server clock');
      await rejects(sub(cur, veto('lim'), 3600002, 'src/c', lim), 'hourly');
    }
  });

  test('terminal revocation survives out-of-order replay and replacement keeps DID usage', async () => {
    const { owner, log, cap, mkCap, veto, revoke, sub } = setup();
    const lim = { maxVetoesPerHour: 1, maxActiveVetoes: 10 };
    await log.grant(cap);
    await sub(log, veto(), 10, 'src/a', lim);
    const revocation = revoke();
    await log.revoke(revocation);
    await rejects(log.grant(cap));
    const rep = mkCap('two');
    await log.grant(rep);
    await rejects(
      sub(log, veto('next', reviewerCapabilityId(rep)), 11, 'src/a', lim)
    );

    const offline = new ReviewLog('repo', owner.did);
    await offline.import({ kind: 'revoke', revocation });
    await offline.import({ kind: 'grant', capability: cap });
    expect(offline.grants()).toHaveLength(0);
  });

  test('network withdrawal rejects unknown targets and deduplicates changed reason', async () => {
    const { rev, log, cap, veto, wd, sub } = setup();
    const v = veto();
    await rejects(log.withdraw(wd(v, rev, 'first')));
    await log.grant(cap);
    await sub(log, v, 1);
    await log.withdraw(wd(v, rev, 'first'));
    await log.withdraw(wd(v, rev, 'different', 'later'));
    expect([...log.events()].filter((e) => e.kind === 'withdraw')).toHaveLength(
      1
    );
  });

  test('offline replay orders out-of-order events and keeps forged withdrawals or wrong-grantee vetoes inert across reload', async () => {
    const { owner, rev, cap, veto, wd } = setup();
    const v = veto();
    const op = { id: 'op', path: 'src/a' };
    const off = new ReviewLog('repo', owner.did);
    await off.import({ kind: 'withdraw', withdrawal: wd(v) });
    await off.import({ kind: 'veto', veto: v, receivedAt: 1 });
    await off.import({ kind: 'grant', capability: cap });
    expect(off.status(v, op)).toBe('withdrawn');

    const b1 = new MemoryBackend();
    const log = new ReviewLog('repo', owner.did, b1);
    const attacker = Identity.create();
    const badVeto = veto('op2', undefined, attacker);
    await log.import({ kind: 'veto', veto: v, receivedAt: 1 });
    await log.import({ kind: 'veto', veto: badVeto, receivedAt: 1 });
    const pending = await ReviewLog.load(b1, 'repo', owner.did);
    expect(pending.status(v, op)).toBe('unauthorized');
    await pending.import({ kind: 'withdraw', withdrawal: wd(v, attacker) });
    await pending.grant(cap);
    expect(pending.status(v, op)).toBe('active');
    expect(pending.status(badVeto, { id: 'op2', path: 'src/a' })).toBe(
      'unauthorized'
    );

    const restored = await ReviewLog.load(b1, 'repo', owner.did);
    expect(restored.status(v, op)).toBe('active');
    expect(restored.status(badVeto, { id: 'op2', path: 'src/a' })).toBe(
      'unauthorized'
    );
    await restored.withdraw(wd(v, rev));
    expect((await ReviewLog.load(b1, 'repo', owner.did)).status(v, op)).toBe(
      'withdrawn'
    );
  });

  test('public projections cannot widen authority, corruption fails closed, and failed writes leave state intact', async () => {
    const { owner, log, cap, mkCap, veto, sub, backend } = setup();
    await log.grant(cap);
    (cap.paths as string[]).push('**');
    (log.grants()[0].paths as string[]).push('**');
    await rejects(sub(log, veto(), 1, 'other/a'));

    const key = (await backend.list('review/'))[0];
    const bytes = (await backend.get(key))!;
    await backend.put('review/wrong-address', bytes);
    await rejects(
      ReviewLog.load(backend, 'repo', owner.did),
      'review content address mismatch'
    );
    await backend.delete('review/wrong-address');
    await backend.put('review/malformed', new Uint8Array([255]));
    await rejects(
      ReviewLog.load(backend, 'repo', owner.did),
      'cannot decode review event'
    );

    const b2 = new MemoryBackend();
    const freshCap = mkCap('fresh');
    const failing = {
      put: () => Promise.reject(new Error('disk unavailable')),
      get: b2.get.bind(b2),
      list: b2.list.bind(b2),
      delete: b2.delete.bind(b2),
      openScan: b2.openScan.bind(b2),
    };
    const l1 = new ReviewLog('repo', owner.did, failing);
    await rejects(l1.grant(freshCap), 'disk unavailable');
    expect(l1.grants()).toHaveLength(0);
    const stable = new ReviewLog('repo', owner.did, b2);
    await stable.grant(freshCap);
    b2.put = () => Promise.reject(new Error('disk unavailable'));
    const fv = veto('op', reviewerCapabilityId(freshCap));
    await rejects(sub(stable, fv, 1), 'disk unavailable');
    expect(stable.vetoes()).toHaveLength(0);
  });
});
