// One vocabulary for how a signed record is shown, shared by every surface
// that shows one: ThadHub's pages and the CLI's output. A surface never says
// "verified" in its own words. It names a state from here, and the mark, the
// meaning and the caution come with it, so the same record reads the same
// wherever it appears.

/**
 * Every state a signed record can be shown in.
 *
 * - `verified`: the signature checks out against the record it signs.
 * - `attributed`: a service recorded who asked for this and signed that
 *   record itself. The person it names did not sign it (ADR 0006, ADR 0007).
 * - `stale`: the signature checked out against a copy that may be out of
 *   date.
 * - `revoked`: the signature checks out, but the key or grant behind it has
 *   been revoked.
 * - `unverified`: the signature does not check out.
 * - `unverifiable`: the signature could not be checked here.
 * - `omitted`: the record was left out of what the reader can see, so
 *   whether it would verify is unknown.
 */
export const TRUST_STATES: readonly [
  'verified',
  'attributed',
  'stale',
  'revoked',
  'unverified',
  'unverifiable',
  'omitted',
] = [
  'verified',
  'attributed',
  'stale',
  'revoked',
  'unverified',
  'unverifiable',
  'omitted',
];

export type TrustState = (typeof TRUST_STATES)[number];

const isState = (value: unknown): value is TrustState =>
  (TRUST_STATES as readonly unknown[]).includes(value);

/**
 * How a surface sets a state apart. Only `trusted` may look like a pass;
 * `refused` is for a signature that fails or was withdrawn, `caution` for
 * one that was not checked against what is current, and `neutral` for a
 * record that is not a signature by the person it names.
 */
export type TrustTone = 'trusted' | 'neutral' | 'caution' | 'refused';

/** What a state says, the same on every surface. */
export interface StateFacts {
  // The bracketed word printed next to the record, such as `[verified]`.
  readonly mark: string;
  // One sentence on what the state means.
  readonly meaning: string;
  // The sentence shown with the record's content when it cannot be relied
  // on as signed; null only for `verified`.
  readonly caution: string | null;
  readonly trusted: boolean;
  readonly tone: TrustTone;
}

export const STATES: Readonly<Record<TrustState, StateFacts>> = {
  verified: {
    mark: '[verified]',
    meaning: 'The signature checks out against the record it signs.',
    caution: null,
    trusted: true,
    tone: 'trusted',
  },
  attributed: {
    mark: '[attributed]',
    meaning:
      'The service recorded who asked for this and signed that record itself.',
    caution: 'The service names who asked. That person did not sign it.',
    trusted: false,
    tone: 'neutral',
  },
  stale: {
    mark: '[stale]',
    meaning:
      'The signature checked out against a copy that may be out of date.',
    caution: 'This was checked against an older copy and may have changed.',
    trusted: false,
    tone: 'caution',
  },
  revoked: {
    mark: '[revoked]',
    meaning:
      'The signature checks out, but the key or grant behind it has been revoked.',
    caution: 'The key or grant behind this signature has been revoked.',
    trusted: false,
    tone: 'refused',
  },
  unverified: {
    mark: '[unverified]',
    meaning: 'The signature does not check out against the record it signs.',
    caution:
      'This signature does not check out. Nobody vouches for what this record says.',
    trusted: false,
    tone: 'refused',
  },
  unverifiable: {
    mark: '[unverifiable]',
    meaning:
      'The signature could not be checked here: the key, the record or the check was missing.',
    caution:
      'Nobody checked this signature here. Treat what this record says as unchecked.',
    trusted: false,
    tone: 'caution',
  },
  omitted: {
    mark: '[omitted]',
    meaning:
      'The record was left out of what you can see, so whether it would verify is unknown.',
    caution: 'This was left out. Whether it would verify is unknown.',
    trusted: false,
    tone: 'neutral',
  },
};

/** The bracketed mark for a state, as the CLI prints it and ThadHub shows it. */
export function trustMark(state: TrustState): string {
  return STATES[state].mark;
}

/** The state of a signature check that ran: it held, or it did not. */
export function checked(ok: boolean): 'verified' | 'unverified' {
  return ok ? 'verified' : 'unverified';
}

/**
 * A state read from data a surface did not make itself, such as JSON from an
 * older server. Anything that is not a known state is `unverifiable`, never
 * `verified`.
 */
export function readTrustState(value: unknown): TrustState {
  return isState(value) ? value : 'unverifiable';
}

/** The kinds of signed record a surface shows. */
export const RECORD_KINDS: readonly [
  'operation',
  'provenance-claim',
  'head-record',
  'service-record',
  'actor-claim',
  'veto',
  'delegation',
] = [
  'operation',
  'provenance-claim',
  'head-record',
  'service-record',
  'actor-claim',
  'veto',
  'delegation',
];

export type RecordKind = (typeof RECORD_KINDS)[number];

const isRecord = (value: unknown): value is RecordKind =>
  (RECORD_KINDS as readonly unknown[]).includes(value);

/** What a kind of record is, what its signature covers, and what is left to trust. */
export interface RecordFacts {
  readonly name: string;
  // What the signature covers and who makes it.
  readonly covers: string;
  // What a reader still has to trust when the signature checks out.
  readonly assumption: string;
}

export const RECORDS: Readonly<Record<RecordKind, RecordFacts>> = {
  operation: {
    name: 'operation',
    covers:
      'The author’s signature over the operation: its path, content, parents and time.',
    assumption:
      'The key belongs to who it is named for. A signature shows which key signed, not who held it.',
  },
  'provenance-claim': {
    name: 'why',
    covers:
      'The actor’s signature over the why: the operation it explains, the actor kind, intent, reasoning, task and prompt reference.',
    assumption:
      'The actor kind and the text are the signer’s own declaration. They do not prove how an agent behaved or that it was allowed to act.',
  },
  'head-record': {
    name: 'owner-signed head record',
    covers:
      'The owner’s signature over the version: its number, its operations and the record before it.',
    assumption:
      'The key is the repository owner’s. The server the record came from could have held back newer records.',
  },
  'service-record': {
    name: 'service record',
    covers:
      'The service’s own signature over the version, who asked for it and the actors who signed it.',
    assumption:
      'The service tells the truth about who asked. It holds the key behind every web session, so for a web session this is its word alone.',
  },
  'actor-claim': {
    name: 'actor claim',
    covers: 'The actor’s own signature over the exact content of the record.',
    assumption:
      'The key belongs to who it is named for. A signature shows which key signed, not who held it.',
  },
  veto: {
    name: 'veto',
    covers:
      'The reviewer’s signature over the veto: the operation it blocks, the reason and the time.',
    assumption:
      'The reviewer had review authority when they signed. The signature alone does not show it.',
  },
  delegation: {
    name: 'delegation',
    covers:
      'The operator’s signature over the delegation: the agent key, its scope and its limits.',
    assumption:
      'The operator controls the repository, and no revocation has arrived since the copy was synced.',
  },
};

/** Who ran a check, and what a reader trusts about the check itself. */
export interface Verifier {
  // Who checked, and when, e.g. "ThadHub, on its server, when it built this
  // page".
  readonly name: string;
  readonly assumption: string;
}

/**
 * One signed record as a surface shows it: its state, which record it is,
 * who signed it and who checked it. `Signer` is however the surface names a
 * key: a DID string in the CLI, a rendered name on a page.
 */
export interface Verification<Signer = string> {
  readonly state: TrustState;
  readonly record: RecordKind;
  // The record's id, when the surface can show one.
  readonly id: string | null;
  // The key that signed the record, or that the record names as its signer.
  // Null only when the record was left out.
  readonly signer: Signer | null;
  // Who checked the signature. Null when nobody did here.
  readonly verifier: Verifier | null;
}

/** Everything a surface shows for one record, in display order. */
export interface Presentation<Signer = string> extends StateFacts {
  readonly state: TrustState;
  readonly record: RecordFacts;
  readonly signer: Signer | null;
  // Who checked it, or a sentence saying nobody did here.
  readonly verifier: string;
  // What the signature covers.
  readonly evidence: string;
  // Which record was checked, when the surface can show its id.
  readonly id: string | null;
  // What a reader still trusts: about the record, then about the check.
  readonly assumption: string;
  // Set when the verification was not well formed and is shown as
  // `unverifiable` instead of what it claimed to be.
  readonly downgraded: boolean;
}

// A record kind this version does not know, read from someone else's data.
const UNKNOWN_RECORD: RecordFacts = {
  name: 'record',
  covers: 'A kind of record this version does not know.',
  assumption: 'Nothing is known about what it signs.',
};

// Whether `v` holds what its state needs. A `verified`, `stale`, `revoked`
// or `attributed` record was checked by someone, so it names its signer and
// who checked it, and a reader is told what the check leaves to trust.
function wellFormed<Signer>(v: Verification<Signer>): boolean {
  if (!isState(v.state) || !isRecord(v.record)) return false;
  switch (v.state) {
    case 'verified':
    case 'stale':
    case 'revoked':
    case 'attributed':
      return (
        v.signer != null &&
        v.verifier != null &&
        v.verifier.name.trim() !== '' &&
        v.verifier.assumption.trim() !== ''
      );
    case 'unverified':
    case 'unverifiable':
    case 'omitted':
      return true;
  }
}

// What a reader still has to trust about a record in `state`, after the
// check `verifier` ran, if any.
function assumptionOf(
  state: TrustState,
  record: RecordFacts,
  verifier: Verifier | null
): string {
  const check = verifier === null ? '' : ` ${verifier.assumption}`;
  switch (state) {
    case 'verified':
    case 'attributed':
    case 'stale':
    case 'revoked':
      return `${record.assumption}${check}`;
    case 'unverified':
      return `Nothing vouches for this record.${check}`;
    case 'unverifiable':
      return 'Nothing vouches for this record until someone checks it.';
    case 'omitted':
      return 'Whoever left it out counted it truthfully. Nothing here proves the count.';
  }
}

/**
 * What a surface shows for `v`. A verification that does not hold what its
 * state needs, such as a `verified` with nobody named as its checker, or a
 * state or record kind this version does not know, is shown as
 * `unverifiable`: a surface cannot present a record as trusted without
 * saying who signed it and who checked it.
 */
export function present<Signer>(v: Verification<Signer>): Presentation<Signer> {
  const ok = wellFormed(v);
  const state: TrustState = ok ? v.state : 'unverifiable';
  const record = isRecord(v.record) ? RECORDS[v.record] : UNKNOWN_RECORD;
  const verifier = ok ? v.verifier : null;
  const omitted = state === 'omitted';
  return {
    ...STATES[state],
    state,
    record,
    signer: v.signer ?? null,
    verifier:
      verifier?.name ??
      (state === 'omitted' ? 'Not shown to you.' : 'Nobody, here.'),
    evidence: omitted
      ? 'None. The record was left out of what you can see.'
      : record.covers,
    id: omitted ? null : (v.id ?? null),
    assumption: assumptionOf(state, record, verifier),
    downgraded: !ok,
  };
}
