import { bytesToHex } from '@noble/hashes/utils';
import { Identity, ready } from '@thaddeus.run/identity';
import { beforeAll, expect, test } from 'bun:test';

import {
  canonicalServedHead,
  signHead,
  signServedHead,
  verifyServedHeadLog,
} from '../src';

beforeAll(ready);

test('THA-56: compare independent signed observations against the owner history and a saved checkpoint', async () => {
  const owner = Identity.create();
  const host = Identity.create();
  const scope = {
    repo: 'a/b',
    view: 'main',
    owner: owner.did,
    signer: host.did,
  };
  const at = '2026-10-19T13:00:00.000Z';
  const base = { repo: scope.repo, view: scope.view, heads: [] };
  const g = signHead({ ...base, version: 0, previous: null }, owner);
  const a = signHead({ ...base, version: 1, previous: g.id }, owner);
  const b = signHead({ ...base, version: 2, previous: a.id }, owner);
  const fork = signHead(
    { ...base, version: 2, previous: a.id, heads: ['a'.repeat(64)] },
    owner
  );
  const first = await signServedHead(g, host, { at });
  const next = await signServedHead(b, host, { at, previous: first });
  const split = await signServedHead(fork, host, { at, previous: first });
  const entries = [first, next];
  const options = { ...scope, chain: [g, a, b], checkpoint: first };
  expect(
    verifyServedHeadLog(JSON.parse(JSON.stringify(entries)), options)
  ).toEqual({ ok: true, checkpoint: next });
  expect(
    verifyServedHeadLog([first], { ...options, chain: [g], checkpoint: next })
  ).toMatchObject({ code: 'rollback' });
  expect(
    verifyServedHeadLog([first, split], {
      ...options,
      chain: [g, a, fork],
      checkpoint: next,
    })
  ).toMatchObject({ code: 'equivocation' });

  const other = await signServedHead(a, host, { at });
  const sparseFork = await signServedHead(fork, host, { at });
  const middle = await signServedHead(a, host, { at, previous: first });
  const sparse = await signServedHead(b, host, { at });
  // The host signs an impossible link from sequence two straight to zero.
  const skipped = { ...next, sequence: 2 };
  skipped.sig = bytesToHex(host.sign(canonicalServedHead(skipped)));
  const cases: [unknown, Partial<typeof options>, string][] = [
    [[first], { checkpoint: skipped, chain: [g] }, 'equivocation'],
    [[sparse], { checkpoint: middle }, 'equivocation'],
    [[other], { checkpoint: next, chain: [g, a] }, 'equivocation'],
    [[sparseFork], { checkpoint: next, chain: [g, a, fork] }, 'equivocation'],
    [[], {}, 'malformed_record'],
    [[{ ...first, at: 'yesterday' }], {}, 'malformed_record'],
    [[{ ...first, extra: true }], {}, 'malformed_record'],
    [[{ ...first, head: a.id }], {}, 'bad_signature'],
    [[next], {}, 'gap'],
    [[first, first], {}, 'gap'],
    [[other, next], { checkpoint: other }, 'broken_previous'],
    [entries, { repo: 'else' }, 'wrong_repo'],
    [entries, { view: 'else' }, 'wrong_view'],
    [entries, { owner: host.did }, 'wrong_owner'],
    [entries, { signer: owner.did }, 'wrong_signer'],
    [
      entries,
      { checkpoint: { ...first, sig: '0'.repeat(128) } },
      'bad_signature',
    ],
    [entries, { chain: [g, a, fork] }, 'head_mismatch'],
    [[first], {}, 'head_mismatch'],
  ];
  for (const [log, overrides, code] of cases) {
    expect(
      verifyServedHeadLog(log, { ...options, ...overrides })
    ).toMatchObject({ ok: false, code });
  }
});
