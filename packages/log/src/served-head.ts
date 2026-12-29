import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { PublicIdentity } from '@thaddeus.run/identity';

import {
  type HeadRecord,
  type HeadRejectionCode,
  verifyHead,
  verifyHeadChain,
} from './head';

export interface ServedHeadScope {
  readonly repo: string;
  readonly view: string;
  readonly owner: string;
  readonly signer: string;
}

/** One service observation. Owner versions can skip ahead between reads. */
export interface ServedHead extends ServedHeadScope {
  readonly sequence: number;
  readonly previous: string | null;
  readonly version: number;
  readonly head: string;
  readonly at: string;
  readonly sig: string;
}

export interface ServedHeadSigner {
  readonly did: string;
  sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export type ServedHeadVerification =
  | { readonly ok: true; readonly checkpoint: ServedHead }
  | {
      readonly ok: false;
      readonly code:
        | HeadRejectionCode
        | 'wrong_signer'
        | 'equivocation'
        | 'head_mismatch'
        | 'clock_regressed';
    };

const id = /^[0-9a-f]{64}$/;
const fields = [
  'repo',
  'view',
  'owner',
  'signer',
  'sequence',
  'previous',
  'version',
  'head',
  'at',
  'sig',
];

function validTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 24 &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Check the exact JSON shape. Use verifyServedHead to authenticate it. */
export function isServedHead(entry: unknown): entry is ServedHead {
  if (!isRecord(entry)) return false;
  return (
    Object.keys(entry).length === fields.length &&
    fields.every((key) => Object.hasOwn(entry, key)) &&
    typeof entry.repo === 'string' &&
    entry.repo.length > 0 &&
    typeof entry.view === 'string' &&
    entry.view.length > 0 &&
    typeof entry.owner === 'string' &&
    entry.owner.length > 0 &&
    typeof entry.signer === 'string' &&
    entry.signer.length > 0 &&
    typeof entry.sequence === 'number' &&
    Number.isSafeInteger(entry.sequence) &&
    entry.sequence >= 0 &&
    typeof entry.version === 'number' &&
    Number.isSafeInteger(entry.version) &&
    entry.version >= entry.sequence &&
    (entry.sequence === 0
      ? entry.previous === null
      : typeof entry.previous === 'string' && id.test(entry.previous)) &&
    typeof entry.head === 'string' &&
    id.test(entry.head) &&
    validTime(entry.at) &&
    typeof entry.sig === 'string' &&
    /^[0-9a-f]{128}$/.test(entry.sig)
  );
}

/** Fixed tuple for both the service signature and the next observation's link. */
export function canonicalServedHead(
  entry: Omit<ServedHead, 'sig'>
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      'thaddeus.log.served-head.v1',
      entry.repo,
      entry.view,
      entry.owner,
      entry.signer,
      entry.sequence,
      entry.previous,
      entry.version,
      entry.head,
      entry.at,
    ])
  );
}

function digest(entry: ServedHead): string {
  return bytesToHex(blake3(canonicalServedHead(entry)));
}

/** Authenticate a portable checkpoint against independently supplied identities. */
export function verifyServedHead(
  value: unknown,
  scope: ServedHeadScope
): ServedHeadVerification {
  if (!isServedHead(value)) return { ok: false, code: 'malformed_record' };
  if (value.repo !== scope.repo) return { ok: false, code: 'wrong_repo' };
  if (value.view !== scope.view) return { ok: false, code: 'wrong_view' };
  if (value.owner !== scope.owner) return { ok: false, code: 'wrong_owner' };
  if (value.signer !== scope.signer) return { ok: false, code: 'wrong_signer' };
  try {
    if (
      PublicIdentity.fromDid(scope.signer).verify(
        canonicalServedHead(value),
        hexToBytes(value.sig)
      )
    ) {
      return { ok: true, checkpoint: Object.freeze({ ...value }) };
    }
  } catch {
    // Invalid public keys and signatures have the same verification outcome.
  }
  return { ok: false, code: 'bad_signature' };
}

/** Sign only verified owner heads and check the returned signature before publication. */
export async function signServedHead(
  head: HeadRecord,
  signer: ServedHeadSigner,
  options: { at: string; previous?: ServedHead }
): Promise<ServedHead> {
  const { repo, view, owner, version } = head;
  const scope = { repo, view, owner, signer: signer.did };
  const { at, previous } = options;
  if (
    !validTime(at) ||
    !verifyHead(head).ok ||
    (previous !== undefined &&
      (!verifyServedHead(previous, scope).ok ||
        previous.version >= version ||
        previous.at > at))
  )
    throw new TypeError('invalid served head transition');
  const fields = {
    ...scope,
    version,
    head: head.id,
    at,
    sequence: previous === undefined ? 0 : previous.sequence + 1,
    previous: previous === undefined ? null : digest(previous),
  };
  const sig = bytesToHex(await signer.sign(canonicalServedHead(fields)));
  const result = verifyServedHead({ ...fields, sig }, scope);
  if (!result.ok) throw new TypeError(result.code);
  return result.checkpoint;
}

/**
 * Verify every observation against the owner chain, then compare a saved or
 * independently witnessed checkpoint at its exact position in the log.
 */
export function verifyServedHeadLog(
  entries: unknown,
  options: ServedHeadScope & {
    readonly chain: readonly HeadRecord[];
    readonly checkpoint?: unknown;
  }
): ServedHeadVerification {
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    !Array.isArray(options.chain)
  )
    return { ok: false, code: 'malformed_record' };
  let prior: ServedHead | undefined;
  let pinned: ServedHead | undefined;
  if (options.checkpoint !== undefined) {
    const checked = verifyServedHead(options.checkpoint, options);
    if (!checked.ok) return checked;
    pinned = checked.checkpoint;
  }
  for (const [index, raw] of entries.entries()) {
    const checked = verifyServedHead(raw, options);
    if (!checked.ok) return checked;
    const entry = checked.checkpoint;
    if (entry.sequence !== index) return { ok: false, code: 'gap' };
    if (prior !== undefined) {
      if (entry.previous !== digest(prior))
        return { ok: false, code: 'broken_previous' };
      if (entry.version < prior.version) return { ok: false, code: 'rollback' };
      if (entry.version === prior.version)
        return { ok: false, code: 'equivocation' };
      if (entry.at < prior.at) return { ok: false, code: 'clock_regressed' };
    }
    if (
      (pinned?.sequence === index && digest(pinned) !== digest(entry)) ||
      (pinned?.version === entry.version && pinned.head !== entry.head) ||
      // A receipt cannot be the immediate predecessor of a distant checkpoint.
      (pinned !== undefined &&
        pinned.sequence > index + 1 &&
        pinned.previous === digest(entry))
    ) {
      return { ok: false, code: 'equivocation' };
    }
    if (options.chain[entry.version]?.id !== entry.head)
      return { ok: false, code: 'head_mismatch' };
    prior = entry;
  }
  if (prior === undefined) return { ok: false, code: 'malformed_record' };
  if (pinned !== undefined && prior.sequence < pinned.sequence) {
    // A shorter log can only be a prefix if there is room for every
    // intervening owner version and the next receipt links back to it.
    const distance = pinned.sequence - prior.sequence;
    if (
      pinned.version - prior.version < distance ||
      pinned.at < prior.at ||
      (distance === 1 && pinned.previous !== digest(prior))
    ) {
      return { ok: false, code: 'equivocation' };
    }
    return { ok: false, code: 'rollback' };
  }
  const ownerHistory = verifyHeadChain(options.chain, options);
  if (!ownerHistory.ok) return { ok: false, code: ownerHistory.code };
  if (prior.head !== options.chain.at(-1)?.id)
    return { ok: false, code: 'head_mismatch' };
  return { ok: true, checkpoint: prior };
}
