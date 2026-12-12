import { Identity, ready } from '@thaddeus.run/identity';
import {
  decodeHeadRecord,
  type HeadRecordWire,
  OpLog,
} from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import {
  type ReviewerCapability,
  reviewerCapabilityId,
  signReviewerCapability,
  signReviewRevocation,
  signScopedVeto,
  signVeto,
  signVetoWithdrawal,
  type Veto,
  vetoId,
  VetoLog,
} from '@thaddeus.run/review';
import { MemoryStore, scoped } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';

import { encodeBundle, encodeReviewRecord } from '../src/dto';
import { createServer, type Server } from '../src/server';
import { createRepo, enc, get, grantAgent, landBody, post } from './helpers';

beforeAll(ready);

type Result = {
  accepted: { veto: number };
  rejected: { reason: string }[];
  landed: boolean;
  records: { status?: string }[];
  recalled: { accepted: { veto: number } };
};

const at = '2026-09-11T12:00:00.000Z';
const opts = { now: at };

async function fixture(
  backend: MemoryBackend = new MemoryBackend(),
  reviewLimits?: { maxVetoesPerHour?: number; maxVetoesPerRequest?: number }
) {
  const owner = Identity.create();
  const reviewer = Identity.create();
  const srv = createServer({ backend, now: () => at, reviewLimits });
  expect((await createRepo(srv, 'r', owner, at)).status).toBe(201);
  const op = await new OpLog(new MemoryStore()).write(
    'main',
    'src/auth.ts',
    enc('safe'),
    owner
  );
  expect(
    (await post(srv, '/repos/r/push', encodeBundle([op], [], []), owner, opts))
      .status
  ).toBe(200);
  return { owner, reviewer, backend, srv, op };
}

const capability = (
  owner: Identity,
  reviewer: Identity,
  paths = ['src/**'],
  nonce = 'one'
) =>
  signReviewerCapability(
    {
      repo: 'r',
      reviewer: reviewer.did,
      paths,
      nonce,
      at,
      maxVetoesPerHour: 60,
      maxActiveVetoes: 256,
    },
    owner
  );

async function grantReview(
  srv: Server,
  owner: Identity,
  cap: ReviewerCapability
) {
  expect(
    (
      await post(
        srv,
        '/repos/r/reviewers',
        { capability: encodeReviewRecord(cap) },
        owner,
        opts
      )
    ).status
  ).toBe(200);
  return reviewerCapabilityId(cap);
}

const scopedVeto = (
  op: string,
  grant: string,
  reviewer: Identity,
  reason = 'unsafe'
) => signScopedVeto({ repo: 'r', grant, op, reason, at }, reviewer);

const submit = async (srv: Server, veto: Veto, signer: Identity) =>
  (await (
    await post(
      srv,
      '/repos/r/vetoes',
      { veto: encodeBundle([], [], [], [], [veto]).veto },
      signer,
      opts
    )
  ).json()) as Result;

const land = async (srv: Server, op: string, owner: Identity) =>
  (await (
    await post(
      srv,
      '/repos/r/land',
      await landBody(srv.fetch, 'r', [op], owner),
      owner,
      opts
    )
  ).json()) as Result;

describe('review capabilities and vetoes', () => {
  test('THA-24: write grants and review capabilities are isolated across scope and revocation', async () => {
    const { owner, reviewer, backend, srv, op } = await fixture();
    expect(
      (
        await grantAgent(srv, 'r', reviewer, owner, {
          paths: ['docs/**'],
          now: at,
        })
      ).status
    ).toBe(200);

    const legacyVeto = signVeto({ op: op.id, reason: 'deny', at }, reviewer);
    const pushed = (await (
      await post(
        srv,
        '/repos/r/push',
        encodeBundle([], [], [], [], [legacyVeto]),
        reviewer,
        opts
      )
    ).json()) as Result;
    expect(pushed.accepted.veto).toBe(0);
    expect(pushed.rejected).toHaveLength(1);

    const grant = await grantReview(srv, owner, capability(owner, reviewer));
    await post(srv, '/repos/r/revoke', { agent: reviewer.did }, owner, opts);
    const restarted = createServer({ backend, now: () => at });

    // Write revocation leaves review authority intact, but reviewer cannot push/land/grant.
    expect(
      (await submit(restarted, scopedVeto(op.id, grant, reviewer), reviewer))
        .accepted.veto
    ).toBe(1);
    expect((await land(restarted, op.id, owner)).landed).toBe(false);
    expect(
      (
        await post(
          restarted,
          '/repos/r/push',
          encodeBundle([op], [], []),
          reviewer,
          opts
        )
      ).status
    ).toBe(403);
    expect(
      (
        await post(
          restarted,
          '/repos/r/land',
          await landBody(restarted.fetch, 'r', [op.id], owner),
          reviewer,
          opts
        )
      ).status
    ).toBe(403);
    expect(
      (
        await post(
          restarted,
          '/repos/r/reviewers',
          { capability: encodeReviewRecord(capability(owner, reviewer)) },
          reviewer,
          opts
        )
      ).status
    ).toBe(403);

    const docsGrant = await grantReview(
      restarted,
      owner,
      capability(owner, reviewer, ['docs/**'], 'docs')
    );
    expect(
      (
        await submit(
          restarted,
          scopedVeto(op.id, docsGrant, reviewer),
          reviewer
        )
      ).accepted.veto
    ).toBe(0);
  });

  test('review revocation and veto withdrawal are durable and cannot be resurrected', async () => {
    const f1 = await fixture();
    const g1 = await grantReview(
      f1.srv,
      f1.owner,
      capability(f1.owner, f1.reviewer)
    );
    const v1 = scopedVeto(f1.op.id, g1, f1.reviewer);
    await submit(f1.srv, v1, f1.reviewer);
    const rev = signReviewRevocation(
      { repo: 'r', grant: g1, reason: 'access ended', at },
      f1.owner
    );
    expect(
      (
        await post(
          f1.srv,
          '/repos/r/reviewer-revocations',
          { revocation: encodeReviewRecord(rev) },
          f1.owner,
          opts
        )
      ).status
    ).toBe(200);
    const r1 = createServer({ backend: f1.backend, now: () => at });
    await grantReview(
      r1,
      f1.owner,
      capability(f1.owner, f1.reviewer, ['src/**'], 'two')
    );
    expect((await submit(r1, v1, f1.reviewer)).accepted.veto).toBe(0);
    expect((await land(r1, f1.op.id, f1.owner)).landed).toBe(true);
    const hist = (await (await get(r1, '/repos/r/vetoes')).json()) as Result;
    expect(hist.records.some((r) => r.status === 'revoked')).toBe(true);

    const f2 = await fixture();
    const g2 = await grantReview(
      f2.srv,
      f2.owner,
      capability(f2.owner, f2.reviewer)
    );
    const v2 = scopedVeto(f2.op.id, g2, f2.reviewer);
    await submit(f2.srv, v2, f2.reviewer);
    const withdrawal = signVetoWithdrawal(
      { repo: 'r', veto: vetoId(v2), reason: 'resolved', at },
      f2.reviewer
    );
    expect(
      (
        await post(
          f2.srv,
          '/repos/r/veto-withdrawals',
          { withdrawal: encodeReviewRecord(withdrawal) },
          f2.reviewer,
          opts
        )
      ).status
    ).toBe(200);
    const r2 = createServer({ backend: f2.backend, now: () => at });
    expect((await submit(r2, v2, f2.reviewer)).accepted.veto).toBe(0);
    expect((await land(r2, f2.op.id, f2.owner)).landed).toBe(true);
  });

  test('rejects substituted signers/targets/repos, batch overflow, forged capabilities, and outsider withdrawals', async () => {
    const { owner, reviewer, srv, op } = await fixture(new MemoryBackend(), {
      maxVetoesPerRequest: 1,
    });
    const cap = capability(owner, reviewer);
    const grant = await grantReview(srv, owner, cap);
    const veto = scopedVeto(op.id, grant, reviewer);

    expect((await submit(srv, veto, owner)).accepted.veto).toBe(0);
    expect(
      (await submit(srv, scopedVeto('absent', grant, reviewer), reviewer))
        .accepted.veto
    ).toBe(0);
    expect(
      (await submit(srv, { ...veto, reason: 'tampered' }, reviewer)).accepted
        .veto
    ).toBe(0);
    expect(
      (
        await submit(
          srv,
          signScopedVeto(
            { repo: 'other', grant, op: op.id, reason: 'x', at },
            reviewer
          ),
          reviewer
        )
      ).accepted.veto
    ).toBe(0);
    expect(
      (
        await post(
          srv,
          '/repos/r/vetoes',
          { veto: encodeBundle([], [], [], [], [veto]).veto, ops: [op] },
          reviewer,
          opts
        )
      ).status
    ).toBe(400);

    const recalled = (await (
      await post(
        srv,
        '/repos/r/revoke',
        {
          agent: Identity.create().did,
          recall: encodeBundle([], [], [], [], [veto]),
        },
        owner,
        opts
      )
    ).json()) as Result;
    expect(recalled.recalled.accepted.veto).toBe(0);

    const batch = await post(
      srv,
      '/repos/r/vetoes',
      { veto: encodeBundle([], [], [], [], [veto, veto]).veto },
      reviewer,
      opts
    );
    expect(batch.status).toBe(413);
    expect(await batch.json()).toEqual({
      error: 'veto submission limit exceeded',
      code: 'veto_limit_exceeded',
      maxVetoes: 1,
    });
    expect(
      (
        await post(
          srv,
          '/repos/r/reviewers',
          { capability: encodeReviewRecord({ ...cap, paths: ['**'] }) },
          owner,
          opts
        )
      ).status
    ).toBe(403);
    const stranger = Identity.create();
    expect(
      (
        await post(
          srv,
          '/repos/r/veto-withdrawals',
          {
            withdrawal: encodeReviewRecord(
              signVetoWithdrawal(
                { repo: 'r', veto: vetoId(veto), reason: 'no', at },
                stranger
              )
            ),
          },
          stranger,
          opts
        )
      ).status
    ).toBe(403);
    expect(
      ((await (await get(srv, '/repos/r/vetoes')).json()) as Result).records
    ).toHaveLength(1);
    expect((await land(srv, op.id, owner)).landed).toBe(true);
  });

  test('review rate limits survive restart and duplicate retries consume no extra budget', async () => {
    const f = await fixture(new MemoryBackend(), { maxVetoesPerHour: 1 });
    const grant = await grantReview(
      f.srv,
      f.owner,
      capability(f.owner, f.reviewer)
    );
    const veto = scopedVeto(f.op.id, grant, f.reviewer);
    expect((await submit(f.srv, veto, f.reviewer)).accepted.veto).toBe(1);
    expect((await submit(f.srv, veto, f.reviewer)).accepted.veto).toBe(1);

    const restarted = createServer({
      backend: f.backend,
      now: () => at,
      reviewLimits: { maxVetoesPerHour: 1 },
    });
    const limited = await submit(
      restarted,
      scopedVeto(f.op.id, grant, f.reviewer, 'another'),
      f.reviewer
    );
    expect(limited.accepted.veto).toBe(0);
    expect(limited.rejected[0].reason).toContain('rate');
    const clear = signVetoWithdrawal(
      { repo: 'r', veto: vetoId(veto), reason: 'clear', at },
      f.owner
    );
    expect(
      (
        await post(
          restarted,
          '/repos/r/veto-withdrawals',
          { withdrawal: encodeReviewRecord(clear) },
          f.owner,
          opts
        )
      ).status
    ).toBe(200);
  });

  test('upgrades preserve owner v1 vetoes and ignore outsider v1 even after review grant', async () => {
    const f1 = await fixture();
    await new VetoLog(scoped(f1.backend, 'repo/r/')).ingest(
      signVeto({ op: f1.op.id, reason: 'old outsider', at }, f1.reviewer)
    );
    const s1 = createServer({ backend: f1.backend, now: () => at });
    await grantReview(s1, f1.owner, capability(f1.owner, f1.reviewer));
    expect((await land(s1, f1.op.id, f1.owner)).landed).toBe(true);

    const f2 = await fixture();
    const ownerVeto = signVeto(
      { op: f2.op.id, reason: 'old owner', at },
      f2.owner
    );
    await new VetoLog(scoped(f2.backend, 'repo/r/')).ingest(ownerVeto);
    const s2 = createServer({ backend: f2.backend, now: () => at });
    expect((await land(s2, f2.op.id, f2.owner)).landed).toBe(false);
    expect(
      (
        await post(
          s2,
          '/repos/r/veto-withdrawals',
          {
            withdrawal: encodeReviewRecord(
              signVetoWithdrawal(
                { repo: 'r', veto: vetoId(ownerVeto), reason: 'clear', at },
                f2.owner
              )
            ),
          },
          f2.owner,
          opts
        )
      ).status
    ).toBe(200);
    expect((await land(s2, f2.op.id, f2.owner)).landed).toBe(true);
  });

  test('concurrent revoke/submit and land/veto serialize coherently', async () => {
    const f1 = await fixture();
    const g1 = await grantReview(
      f1.srv,
      f1.owner,
      capability(f1.owner, f1.reviewer)
    );
    const v1 = scopedVeto(f1.op.id, g1, f1.reviewer);
    const rev = signReviewRevocation(
      { repo: 'r', grant: g1, reason: 'end', at },
      f1.owner
    );
    const [subRes, revRes] = await Promise.all([
      submit(f1.srv, v1, f1.reviewer),
      post(
        f1.srv,
        '/repos/r/reviewer-revocations',
        { revocation: encodeReviewRecord(rev) },
        f1.owner,
        opts
      ),
    ]);
    expect([0, 1]).toContain(subRes.accepted.veto);
    expect(revRes.status).toBe(200);
    expect((await submit(f1.srv, v1, f1.reviewer)).accepted.veto).toBe(0);
    expect((await land(f1.srv, f1.op.id, f1.owner)).landed).toBe(true);

    const f2 = await fixture();
    const g2 = await grantReview(
      f2.srv,
      f2.owner,
      capability(f2.owner, f2.reviewer)
    );
    const [landed, submitted] = await Promise.all([
      land(f2.srv, f2.op.id, f2.owner),
      submit(f2.srv, scopedVeto(f2.op.id, g2, f2.reviewer), f2.reviewer),
    ]);
    expect(submitted.accepted.veto).toBe(1);
    const view = (await (await get(f2.srv, '/repos/r/views/main')).json()) as {
      head: HeadRecordWire;
    };
    expect(decodeHeadRecord(view.head).heads).toEqual(
      landed.landed ? [f2.op.id] : []
    );
    expect((await land(f2.srv, f2.op.id, f2.owner)).landed).toBe(landed.landed);
  });

  test('ambiguous review writes roll back or recover journal cleanly, and slash repos stay isolated', async () => {
    for (const failRollback of [false, true]) {
      class AmbiguousBackend extends MemoryBackend {
        failReviewWrite = false;
        reviewWriteFailed = false;
        override async put(key: string, value: Uint8Array): Promise<void> {
          if (
            failRollback &&
            this.reviewWriteFailed &&
            key === 'quota/v1/journal'
          ) {
            this.reviewWriteFailed = false;
            throw new Error('injected rollback journal failure');
          }
          await super.put(key, value);
          if (this.failReviewWrite && key.includes('/review/')) {
            this.failReviewWrite = false;
            this.reviewWriteFailed = true;
            throw new Error('injected failure after durable review write');
          }
        }
      }
      const backend = new AmbiguousBackend();
      const { owner, reviewer, srv, op } = await fixture(backend, {
        maxVetoesPerHour: 1,
      });
      const grant = await grantReview(srv, owner, capability(owner, reviewer));
      const veto = scopedVeto(op.id, grant, reviewer);
      backend.failReviewWrite = true;
      expect(
        (
          await post(
            srv,
            '/repos/r/vetoes',
            { veto: encodeBundle([], [], [], [], [veto]).veto },
            reviewer,
            opts
          )
        ).status
      ).toBe(503);

      const activeCount = async () =>
        (
          (await (await get(srv, '/repos/r/vetoes')).json()) as Result
        ).records.filter((r) => r.status === 'active').length;
      expect(await activeCount()).toBe(failRollback ? 1 : 0);
      expect((await submit(srv, veto, reviewer)).accepted.veto).toBe(1);
      expect((await land(srv, op.id, owner)).landed).toBe(false);
      const second = await submit(
        srv,
        scopedVeto(op.id, grant, reviewer, '2'),
        reviewer
      );
      expect(second.accepted.veto).toBe(0);
      expect(second.rejected[0].reason).toBe('rate_limit');
      expect(await activeCount()).toBe(1);
    }

    const owner = Identity.create();
    const delegate = Identity.create();
    const srv = createServer({ backend: new MemoryBackend(), now: () => at });
    for (const name of ['a', 'a/reviewers', 'a/vetoes']) {
      expect((await createRepo(srv, name, owner, at)).status).toBe(201);
      expect(
        (await grantAgent(srv, name, delegate, owner, { now: at })).status
      ).toBe(200);
    }
    for (const name of ['a/reviewers', 'a/vetoes']) {
      const res = await post(
        srv,
        `/repos/${name}/revoke`,
        { agent: delegate.did },
        owner,
        opts
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        agent: delegate.did,
        revoked: true,
      });
      expect(
        (
          await post(
            srv,
            `/repos/${name}/push`,
            encodeBundle([], [], []),
            delegate,
            opts
          )
        ).status
      ).toBe(403);
    }
    expect(
      (
        await post(
          srv,
          '/repos/a/push',
          encodeBundle([], [], []),
          delegate,
          opts
        )
      ).status
    ).toBe(200);
  });
});
