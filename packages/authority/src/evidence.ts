import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';

import {
  byCodeUnit,
  fromBase64url,
  serviceSigningBytes,
  signedBytes,
  verifyDid,
} from './codec';
import { AuthorityError } from './errors';
import type { RequestedBy } from './head';
import { assertCheckName, MAX_EVIDENCE } from './policy';
import { assertName, assertPath, type SymbolScope } from './scope';

// One proposed landing: the exact revision that would become the view's
// head, the head record it was built on and the paths it changes against
// that record. Approvals and checks are recorded for a candidate, and a
// landing counts only evidence recorded for its own candidate.
export interface Candidate {
  readonly view: string;
  // The id of the head record the candidate was built on, or null when the
  // view has no record yet.
  readonly base: string | null;
  readonly revision: string;
  // Every path the revision changes against the base, from the host's diff.
  readonly paths: readonly string[];
}

export const CHECK_OUTCOMES = ['pass', 'fail'] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

// What a check run found for a candidate. Only `pass` satisfies a rule.
export interface CheckResult {
  readonly name: string;
  readonly outcome: CheckOutcome;
}

// An approval or a check result the service recorded for one candidate under
// one policy version. The service signs it, and its id is the hash of what it
// signed, so a head record that names the id names exactly this record.
// `requestedBy` is who recorded it, taken from the credential; it is an
// attribution, not a signature by that actor.
export type EvidenceRecord = UnsignedEvidence & {
  readonly id: string;
  readonly signature: string;
};

// Format 2 binds a workspace review to one proposal. A file reviewer
// signs null for the symbol restriction.
// Format 1 retains the original signed bytes for approvals and checks.
export type EvidenceVersion =
  | { readonly v: 1; readonly symbols?: never; readonly proposal?: never }
  | {
      readonly v: 2;
      readonly symbols: SymbolScope | null;
      readonly proposal: string;
    };

export type UnsignedEvidence = EvidenceVersion & {
  readonly kind: 'approval' | 'check';
  readonly tenant: string;
  readonly repo: string;
  readonly view: string;
  readonly base: string | null;
  readonly revision: string;
  readonly paths: readonly string[];
  // The check and its outcome; null for an approval.
  readonly check: (CheckResult & { readonly run?: number }) | null;
  readonly policyVersion: number;
  readonly service: string;
  readonly at: number;
  readonly requestedBy: RequestedBy;
  // When the recording credential was issued, so a later revocation of its
  // holder's DID can be matched against it as `authorize` matches one.
  readonly credentialIssuedAt: number;
};

// A reviewer's standing objection to landings on one view that change any
// path its patterns reach. It stands until the reviewer withdraws it, or
// until the reviewer's credential is revoked or the policy stops granting
// them veto over those paths. Expiry of the credential does not lift it.
export interface VetoRecord {
  readonly v: 1;
  // Earlier vetoes stood under the combined review grant.
  readonly scope?: 'veto';
  readonly id: string;
  readonly tenant: string;
  readonly repo: string;
  readonly view: string;
  readonly paths: readonly string[];
  readonly except: readonly string[];
  readonly reason: string;
  readonly policyVersion: number;
  readonly at: number;
  readonly requestedBy: RequestedBy;
  readonly credentialIssuedAt: number;
}

// A veto as a landing would see it right now. `withdrawn` and `lapsed` vetoes
// block nothing; `lapsed` means the reviewer's credential was revoked or the
// policy no longer grants them review over the vetoed paths.
export interface VetoState {
  readonly veto: VetoRecord;
  readonly status: 'standing' | 'withdrawn' | 'lapsed';
  readonly withdrawnAt: number | null;
}

export { MAX_EVIDENCE };
export const MAX_VETO_REASON = 2000;
const ID = /^[0-9a-f]{64}$/;
const EVIDENCE_DOMAIN = 'thaddeus.authority.evidence.v1';

/** Throws unless `id` is a head record or evidence id (64 hex digits). */
export function assertRecordId(
  what: string,
  id: unknown
): asserts id is string {
  if (typeof id !== 'string' || !ID.test(id)) {
    throw new AuthorityError('malformed', `${what} must be 64 hex digits`);
  }
}

/** Validates a candidate and returns it with its paths sorted, each once. */
export function canonicalCandidate(candidate: Candidate): Candidate {
  if (candidate === null || typeof candidate !== 'object') {
    throw new AuthorityError('malformed', 'a candidate must be an object');
  }
  assertName('view', candidate.view);
  if (candidate.base !== null) assertRecordId('base', candidate.base);
  assertName('revision', candidate.revision);
  if (!Array.isArray(candidate.paths) || candidate.paths.length === 0) {
    throw new AuthorityError(
      'malformed',
      'a candidate names the paths it changes'
    );
  }
  for (const path of candidate.paths) assertPath(path);
  return {
    view: candidate.view,
    base: candidate.base,
    revision: candidate.revision,
    paths: [...new Set(candidate.paths)].sort(byCodeUnit),
  };
}

/** Throws unless `result` is a check name with a known outcome. */
export function assertCheckResult(
  result: unknown
): asserts result is CheckResult {
  if (result === null || typeof result !== 'object') {
    throw new AuthorityError('malformed', 'a check result must be an object');
  }
  const { name, outcome } = result as Record<string, unknown>;
  assertCheckName(name);
  if (!CHECK_OUTCOMES.includes(outcome as CheckOutcome)) {
    throw new AuthorityError('malformed', 'a check outcome is pass or fail');
  }
}

export function evidenceBytes(record: UnsignedEvidence): Uint8Array {
  return signedBytes(
    record.v === 1 ? EVIDENCE_DOMAIN : 'thaddeus.authority.evidence.v2',
    [
      record.v,
      record.service,
      record.at,
      record.policyVersion,
      record.kind,
      [
        record.tenant,
        record.repo,
        record.view,
        record.base,
        record.revision,
        [...record.paths].sort(byCodeUnit),
      ],
      record.check === null ? null : [record.check.name, record.check.outcome],
      [
        record.requestedBy.principal,
        record.requestedBy.subject,
        record.requestedBy.kind,
        record.requestedBy.credential,
      ],
      record.credentialIssuedAt,
      ...(record.v === 1 ? [] : [record.symbols, record.proposal]),
      ...(record.v === 2 && record.check !== null ? [record.check.run] : []),
    ]
  );
}

/** The evidence id: hex BLAKE3 of the bytes the service signs. */
export function evidenceId(record: UnsignedEvidence): string {
  return bytesToHex(blake3(evidenceBytes(record)));
}

/**
 * Throws unless `record` carries a valid signature by `service` and its id
 * matches its content.
 */
export function verifyEvidenceRecord(
  record: EvidenceRecord,
  service: string
): void {
  if (
    record === null ||
    typeof record !== 'object' ||
    (record.v === 1
      ? 'symbols' in record ||
        'proposal' in record ||
        record.check?.run !== undefined
      : record.v !== 2 ||
        record.symbols === undefined ||
        typeof record.proposal !== 'string' ||
        (record.kind === 'check' &&
          (record.symbols !== null ||
            !Number.isSafeInteger(record.check?.run) ||
            (record.check?.run ?? 0) < 1))) ||
    record.service !== service ||
    (record.kind !== 'approval' && record.kind !== 'check') ||
    (record.kind === 'approval') !== (record.check === null)
  ) {
    throw new AuthorityError(
      'invalid_claim',
      'the evidence record is not from this service'
    );
  }
  const { id, signature, ...unsigned } = record;
  if (id !== evidenceId(unsigned)) {
    throw new AuthorityError('invalid_claim', 'the evidence id is wrong');
  }
  let sig: Uint8Array;
  try {
    sig = fromBase64url(signature);
  } catch {
    throw new AuthorityError(
      'invalid_claim',
      'the evidence signature is malformed'
    );
  }
  if (!verifyDid(service, serviceSigningBytes(evidenceBytes(unsigned)), sig)) {
    throw new AuthorityError(
      'invalid_claim',
      'the evidence signature is invalid'
    );
  }
}
