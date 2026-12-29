import type { Delegation } from '@thaddeus.run/agent';
import type { SymbolOp } from '@thaddeus.run/graph';
import type { Op } from '@thaddeus.run/log';
import type { Release } from '@thaddeus.run/platform';
import type { Provenance } from '@thaddeus.run/provenance';
import type { Contribution, ContributionClaim } from '@thaddeus.run/reputation';
import type {
  ReviewerCapability,
  ReviewEvent,
  ReviewRevocation,
  Veto,
  VetoWithdrawal,
} from '@thaddeus.run/review';
import {
  type Capability,
  decodeRecord,
  encodeRecord,
  type EncryptedObject,
} from '@thaddeus.run/store';

// The wire reuses the persistence record codec (JSON + {$u8: base64}) per item,
// so byte fields (sig/nonce/ciphertext/wrapped_key) survive JSON transport. Each
// item rides as a base64 string; the bundle is plain JSON. `prov` carries the
// signed "why" (P04), `veto` the standing human "no" (P10), and `symop` the
// signed semantic-graph operations (P08) alongside the code; all optional so an
// older client still round-trips.
export interface Bundle {
  ops: string[];
  objects: string[];
  caps: string[];
  prov?: string[];
  veto?: string[];
  review?: string[];
  symop?: string[];
  // Owner-authorized recall may carry scheduled public capabilities so key
  // rotation does not cancel a reveal. Normal pull never includes this field.
  pending?: string[];
}

const toWire = (value: unknown): string =>
  Buffer.from(encodeRecord(value)).toString('base64');

const fromWire = (s: string): unknown =>
  decodeRecord(new Uint8Array(Buffer.from(s, 'base64')));

export function encodeBundle(
  ops: readonly Op[],
  objects: readonly EncryptedObject[],
  caps: readonly Capability[],
  prov: readonly Provenance[] = [],
  veto: readonly Veto[] = [],
  symop: readonly SymbolOp[] = [],
  pending: readonly Capability[] = [],
  review: readonly ReviewEvent[] = []
): Bundle {
  return {
    ops: ops.map(toWire),
    objects: objects.map(toWire),
    caps: caps.map(toWire),
    prov: prov.map(toWire),
    veto: veto.map(toWire),
    ...(review.length > 0 ? { review: review.map(toWire) } : {}),
    symop: symop.map(toWire),
    ...(pending.length > 0 ? { pending: pending.map(toWire) } : {}),
  };
}

export function decodeBundle(b: Bundle): {
  ops: Op[];
  objects: EncryptedObject[];
  caps: Capability[];
  prov: Provenance[];
  veto: Veto[];
  review?: ReviewEvent[];
  symop: SymbolOp[];
  pending: Capability[];
} {
  return {
    ops: (b.ops ?? []).map((s) => fromWire(s) as Op),
    objects: (b.objects ?? []).map((s) => fromWire(s) as EncryptedObject),
    caps: (b.caps ?? []).map((s) => fromWire(s) as Capability),
    prov: (b.prov ?? []).map((s) => fromWire(s) as Provenance),
    veto: (b.veto ?? []).map((s) => fromWire(s) as Veto),
    ...(b.review === undefined
      ? {}
      : { review: b.review.map((s) => fromWire(s) as ReviewEvent) }),
    symop: (b.symop ?? []).map((s) => fromWire(s) as SymbolOp),
    pending: (b.pending ?? []).map((s) => fromWire(s) as Capability),
  };
}

// Scheduled-reveal endpoints transport one capability rather than a full
// bundle. Reuse the same binary-safe record codec as every bundle item.
export function encodeCapability(capability: Capability): string {
  return toWire(capability);
}

export function decodeCapability(wire: string): Capability {
  return fromWire(wire) as Capability;
}

// A single Delegation on the wire: base64 of the persistence record encoding (so
// its sig bytes survive JSON), same convention as the bundle items.
export function encodeDelegation(d: Delegation): string {
  return Buffer.from(encodeRecord(d)).toString('base64');
}
export function decodeDelegation(s: string): Delegation {
  return decodeRecord(new Uint8Array(Buffer.from(s, 'base64'))) as Delegation;
}

// A subject-signed reputation claim (P07) on the wire — base64 of the record
// encoding so its subj_sig survives JSON. Rides in the land request body (not the
// pull/push Bundle): the client claims a contribution for a landed op, and an
// attesting host co-signs it.
export function encodeClaim(claim: ContributionClaim): string {
  return Buffer.from(encodeRecord(claim)).toString('base64');
}
export function decodeClaim(s: string): ContributionClaim {
  return decodeRecord(
    new Uint8Array(Buffer.from(s, 'base64'))
  ) as ContributionClaim;
}

// A signed release record on the wire. Reuse the persistence codec so `sig`
// remains a Uint8Array after the JSON/base64 transport round trip.
export function encodeRelease(release: Release): string {
  return Buffer.from(encodeRecord(release)).toString('base64');
}

export function decodeRelease(s: string): Release {
  return decodeRecord(new Uint8Array(Buffer.from(s, 'base64'))) as Release;
}

/** Binary-safe review transport; authority is validated by the review domain. */
export function encodeReviewRecord(
  record: ReviewEvent | ReviewerCapability | ReviewRevocation | VetoWithdrawal
): string {
  return toWire(record);
}
export function decodeReviewRecord<T = ReviewEvent>(wire: string): T {
  return fromWire(wire) as T;
}

// Keep both signatures on the wire, including any that fail verification.
export function encodeContribution(record: Contribution): string {
  return toWire(record);
}

export function decodeContribution(wire: string): Contribution {
  return fromWire(wire) as Contribution;
}
