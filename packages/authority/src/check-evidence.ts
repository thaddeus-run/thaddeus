import {
  assertDid,
  base64url,
  deepFreeze,
  digest,
  fromBase64url,
  serviceSigningBytes,
  signedBytes,
  verifyDid,
} from './codec';
import { AuthorityError } from './errors';
import { assertRecordId } from './evidence';
import type { ServiceSigner } from './token';

/** The caller pins these independently of the record, including the current attempt. */
export interface CheckTarget {
  readonly checkpoint: string;
  readonly revision: string;
  readonly base: string;
  readonly command: string;
  readonly environment: string;
  readonly runner: string;
  readonly attempt: number;
}

const STATUSES = [
  'pass',
  'fail',
  'retry',
  'cancelled',
  'partial',
  'expired',
] as const;
export type CheckStatus = (typeof STATUSES)[number];

export interface CheckObservation extends CheckTarget {
  readonly status: CheckStatus;
  readonly artifacts: readonly string[];
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly expiresAt: number;
}

export type CheckSource =
  | { readonly kind: 'attestation' }
  | { readonly kind: 'service'; readonly service: string };

export type CheckEvidence = CheckObservation &
  CheckSource & {
    readonly v: 1;
    readonly signature: string;
  };

export type CheckVerification =
  | { readonly kind: CheckSource['kind']; readonly status: CheckStatus }
  | {
      readonly kind: 'rejected';
      readonly reason: 'malformed' | 'forged' | 'stale' | 'expired' | 'future';
    };

function malformed(): never {
  throw new AuthorityError('malformed', 'invalid checkpoint check evidence');
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The checkpoint ID already binds every changed path, even if a workspace
 * returns only a page of them. A check can also run on an unchanged base.
 */
export function checkTarget(
  input: Pick<CheckTarget, 'environment' | 'runner' | 'attempt'> & {
    readonly checkpoint: {
      readonly id: string;
      readonly revision: string;
      readonly base: { readonly head: string };
    };
    readonly command: {
      readonly cwd: string;
      readonly argv: readonly string[];
    };
  }
): CheckTarget {
  const { checkpoint, command, environment, runner, attempt } = input;
  const { cwd, argv } = command;
  if (
    typeof cwd !== 'string' ||
    cwd.length === 0 ||
    !Array.isArray(argv) ||
    argv.length === 0 ||
    argv[0] === ''
  )
    malformed();
  const args = [...argv];
  if (args.some((arg) => typeof arg !== 'string')) malformed();
  return publicTarget({
    checkpoint: checkpoint.id,
    revision: checkpoint.revision,
    base: checkpoint.base.head,
    command: digest('thaddeus.check.command.v1', JSON.stringify([cwd, args])),
    environment,
    runner,
    attempt,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function publicTarget(value: Record<string, unknown>): CheckTarget {
  const { checkpoint, revision, base, command, environment, runner, attempt } =
    value;
  assertRecordId('checkpoint', checkpoint);
  assertRecordId('revision', revision);
  assertRecordId('base', base);
  assertRecordId('command', command);
  assertRecordId('environment', environment);
  assertDid('runner', runner);
  if (!isCount(attempt) || attempt === 0) malformed();
  return {
    checkpoint,
    revision,
    base,
    command,
    environment,
    runner,
    attempt,
  };
}

/** Rebuild the public fields in signing order. Never spread a private run into a record. */
function observation(value: unknown): CheckObservation {
  if (!isRecord(value)) malformed();
  const target = publicTarget(value);
  const { artifacts, startedAt, finishedAt, expiresAt } = value;
  const status = STATUSES.find((entry) => entry === value.status);
  if (
    !isCount(startedAt) ||
    !isCount(finishedAt) ||
    !isCount(expiresAt) ||
    startedAt > finishedAt ||
    finishedAt >= expiresAt ||
    !Array.isArray(artifacts) ||
    status === undefined
  )
    malformed();
  const ids: string[] = [];
  for (const id of artifacts) {
    assertRecordId('artifact', id);
    ids.push(id);
  }
  return {
    ...target,
    status,
    artifacts: ids,
    startedAt,
    finishedAt,
    expiresAt,
  };
}

function checkSource(kind: unknown, service: unknown): CheckSource {
  if (kind === 'attestation') return { kind };
  if (kind !== 'service') malformed();
  assertDid('service', service);
  return { kind, service };
}

function checkBytes(
  body: CheckObservation & CheckSource & { v: 1 }
): Uint8Array {
  return serviceSigningBytes(signedBytes('thaddeus.authority.check.v1', body));
}

/** The runner attests directly, or a service signs its own attribution to the runner. */
export async function signCheckEvidence(
  run: CheckObservation,
  { kind, signer }: { kind: CheckSource['kind']; signer: ServiceSigner }
): Promise<CheckEvidence> {
  const observed = observation(run);
  const did = signer.did;
  const source = checkSource(kind, did);
  if (kind === 'attestation' && did !== observed.runner) malformed();
  const body = { v: 1 as const, ...source, ...observed };
  const bytes = checkBytes(body);
  const signature = await signer.sign(bytes);
  if (!verifyDid(did, bytes, signature)) {
    throw new AuthorityError('invalid_claim', 'invalid check signature');
  }
  return deepFreeze({ ...body, signature: base64url(signature) });
}

/** Authenticate first. Only an authentic observation can be stale or expired. */
export function verifyCheckEvidence(
  record: unknown,
  expected: CheckTarget & CheckSource & { readonly now: number }
): CheckVerification {
  try {
    if (
      !isRecord(record) ||
      record.v !== 1 ||
      typeof record.signature !== 'string' ||
      // A 64-byte Ed25519 signature in unpadded base64url.
      record.signature.length !== 86 ||
      !isCount(expected.now)
    )
      malformed();
    const source = checkSource(record.kind, record.service);
    const run = observation(record);
    const body = { v: 1 as const, ...source, ...run };
    if (
      Object.keys(record).some(
        (key) => key !== 'signature' && !Object.hasOwn(body, key)
      )
    )
      malformed();
    const signer = source.kind === 'service' ? source.service : run.runner;
    if (
      source.kind !== expected.kind ||
      (expected.kind === 'service' && signer !== expected.service) ||
      run.runner !== expected.runner ||
      !verifyDid(signer, checkBytes(body), fromBase64url(record.signature))
    ) {
      return { kind: 'rejected', reason: 'forged' };
    }
    if (
      run.checkpoint !== expected.checkpoint ||
      run.revision !== expected.revision ||
      run.base !== expected.base ||
      run.command !== expected.command ||
      run.environment !== expected.environment ||
      run.attempt !== expected.attempt
    ) {
      return { kind: 'rejected', reason: 'stale' };
    }
    if (expected.now < run.finishedAt)
      return { kind: 'rejected', reason: 'future' };
    if (expected.now >= run.expiresAt)
      return { kind: 'rejected', reason: 'expired' };
    return { kind: source.kind, status: run.status };
  } catch {
    return { kind: 'rejected', reason: 'malformed' };
  }
}
