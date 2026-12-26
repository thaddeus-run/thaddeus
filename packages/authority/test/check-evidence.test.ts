import { expect, test } from 'bun:test';

import {
  type CheckEvidence,
  type CheckStatus,
  checkTarget,
  signCheckEvidence,
  verifyCheckEvidence,
} from '../src';
import { seeded } from './helpers';

const runner = seeded(1);
const service = seeded(2);
const input = {
  checkpoint: {
    id: '1'.repeat(64),
    base: { head: '2'.repeat(64) },
    revision: '3'.repeat(64),
    changed: 0,
    changes: [],
  },
  command: { cwd: '.', argv: ['bun', 'test'] },
  environment: '4'.repeat(64),
  runner: runner.did,
  attempt: 1,
};
const expected = {
  ...checkTarget(input),
  kind: 'attestation',
  now: 150,
} as const;
const fixture: {
  expected: typeof expected;
  record: CheckEvidence;
  service: { kind: 'service'; service: string; signature: string };
  outcomes: { status: CheckStatus; signature: string }[];
  retried: { attempt: number; signature: string };
} = await Bun.file(new URL('./fixtures/check-v1.json', import.meta.url)).json();
const { record } = fixture;

test('THA-132: v1 signs an unchanged checkpoint and distinguishes service attribution', async () => {
  expect(expected).toEqual(fixture.expected);
  const run = {
    ...checkTarget(input),
    status: 'pass' as const,
    artifacts: ['5'.repeat(64)],
    startedAt: 100,
    finishedAt: 120,
    expiresAt: 200,
    secrets: { token: 'SECRET_CANARY' },
    log: 'LOG_CANARY',
  };
  const signed = await signCheckEvidence(run, {
    kind: 'attestation',
    signer: runner,
  });
  expect(signed).toEqual(record);
  expect(JSON.stringify(signed)).not.toMatch(/CANARY|src\/|bun/);
  const attributed = await signCheckEvidence(run, {
    kind: 'service',
    signer: service,
  });
  expect(attributed).toEqual({ ...record, ...fixture.service });
  const trust = { ...expected, kind: 'service', service: service.did } as const;
  expect(verifyCheckEvidence(attributed, trust)).toEqual({
    kind: 'service',
    status: 'pass',
  });
  for (const other of [expected, { ...trust, service: runner.did }]) {
    expect(verifyCheckEvidence(attributed, other)).toEqual({
      kind: 'rejected',
      reason: 'forged',
    });
  }
});

test('THA-132: only the current attempt counts, with its own status and validity window', () => {
  expect(verifyCheckEvidence(record, expected)).toEqual({
    kind: 'attestation',
    status: 'pass',
  });
  const outcomes = fixture.outcomes.map((outcome) =>
    verifyCheckEvidence({ ...record, ...outcome }, expected)
  );
  expect(outcomes).toEqual([
    { kind: 'attestation', status: 'fail' },
    { kind: 'attestation', status: 'retry' },
    { kind: 'attestation', status: 'cancelled' },
    { kind: 'attestation', status: 'partial' },
    { kind: 'attestation', status: 'expired' },
  ]);
  const next = { ...expected, attempt: 2 };
  expect(verifyCheckEvidence(record, next)).toEqual({
    kind: 'rejected',
    reason: 'stale',
  });
  expect(verifyCheckEvidence({ ...record, ...fixture.retried }, next)).toEqual({
    kind: 'attestation',
    status: 'pass',
  });
  expect(verifyCheckEvidence(record, { ...expected, now: 119 })).toEqual({
    kind: 'rejected',
    reason: 'future',
  });
  expect(verifyCheckEvidence(record, { ...expected, now: 200 })).toEqual({
    kind: 'rejected',
    reason: 'expired',
  });
});

test('THA-132: stale targets, forged observations and private extensions fail closed', () => {
  const other = '9'.repeat(64);
  const { checkpoint } = input;
  const changes = [
    { checkpoint: { ...checkpoint, id: other } },
    { checkpoint: { ...checkpoint, revision: other } },
    { checkpoint: { ...checkpoint, base: { head: other } } },
    { command: { cwd: '.', argv: ['bun', 'build'] } },
    { environment: other },
  ];
  for (const change of changes) {
    const target = checkTarget({ ...input, ...change });
    expect(
      verifyCheckEvidence(record, { ...expected, ...target }),
      JSON.stringify(change)
    ).toEqual({ kind: 'rejected', reason: 'stale' });
  }
  for (const change of [
    { status: 'fail' },
    { runner: service.did },
    { artifacts: [other] },
    { expiresAt: 201 },
    { revision: other },
  ]) {
    expect(
      verifyCheckEvidence({ ...record, ...change }, expected),
      JSON.stringify(change)
    ).toEqual({ kind: 'rejected', reason: 'forged' });
  }
  for (const change of [
    { v: 2 },
    { log: 'private' },
    { artifacts: ['private'] },
    { attempt: 0 },
    { finishedAt: 99 },
  ]) {
    expect(
      verifyCheckEvidence({ ...record, ...change }, expected),
      JSON.stringify(change)
    ).toEqual({ kind: 'rejected', reason: 'malformed' });
  }
});
