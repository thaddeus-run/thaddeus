import type { ReactNode } from 'react';

import { Attested, Caution, CHECKED_BY, type Shown, TrustMark } from './trust';
import type { KeyName, WhyClaim, WhyPage } from '@/server/why';

// The signed records on the why page: ThadHub's record of a version, the
// owner's record it reproduces, and the claims on each operation. Each one
// is marked through ./trust, so ThadHub's record names who asked as an
// attribution and never as their signature (ADR 0006, ADR 0007).

export const SECTION_TITLE =
  'mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[15px] font-semibold tracking-tight';

// A section of the why page: one panel.
export const SECTION = 'panel p-5';

// A did:key cut to its start and end, the whole of it on hover.
function shortDid(did: string): string {
  return did.length > 24 ? `${did.slice(0, 14)}…${did.slice(-6)}` : did;
}

// What the hub knows a key as, then the key itself.
function keyLabel(k: KeyName): string {
  if (k.name !== null) {
    if (k.role === 'web') return `${k.name}, web session`;
    if (k.role === 'machine') return `${k.name}, machine ${k.machine ?? ''}`;
    return k.name;
  }
  switch (k.role) {
    case 'web':
      return 'a member’s web session';
    case 'machine':
      return 'a member’s linked machine';
    case 'public':
      return 'the public reader';
    default:
      return 'a key ThadHub does not know';
  }
}

export function Key(props: { readonly k: KeyName }): ReactNode {
  return (
    <span title={props.k.did} data-did={props.k.did}>
      {keyLabel(props.k)}{' '}
      <span className="text-muted font-mono text-[12.5px]">
        {shortDid(props.k.did)}
      </span>
    </span>
  );
}

// ThadHub's own service key, which signs its records.
function ServiceKey(props: { readonly did: string }): ReactNode {
  return (
    <span title={props.did} data-did={props.did}>
      ThadHub’s service key{' '}
      <span className="text-muted font-mono text-[12.5px]">
        {shortDid(props.did)}
      </span>
    </span>
  );
}

/**
 * ThadHub's record of a version: its own signature, who asked for it, and
 * the actors whose own signatures over it verify.
 */
export function RecordedBy(props: {
  readonly recorded: WhyPage['recorded'];
  readonly version: number;
}): ReactNode {
  const { recorded, version } = props;
  // The tenant object refuses a record whose signature does not hold, so
  // a record it read is verified.
  const record: Shown = {
    state: 'verified',
    record: 'service-record',
    id: recorded.id,
    signer: <ServiceKey did={recorded.service} />,
    verifier: CHECKED_BY.tenant,
  };
  // Who asked is ThadHub's word, signed by ThadHub, not by them.
  const asked: Shown = { ...record, state: 'attributed' };
  return (
    <section data-testid="recorded" className={SECTION}>
      <div className={SECTION_TITLE}>
        <h2>Recorded by ThadHub</h2>
        <TrustMark v={record} of="ThadHub’s signature on its record" />
      </div>
      <p className="text-muted mb-4 max-w-prose">
        {`ThadHub signed this record when it made version ${version} the newest version of main. It names who asked for it. It is not their signature.`}
      </p>
      <dl className="grid grid-cols-[8rem_1fr] items-baseline gap-y-2.5">
        <dt className="text-muted">Requested by</dt>
        <dd data-testid="requested-by">
          <Key k={recorded.requestedBy} />
          <span className="text-muted">{` · ${recorded.kind}`}</span>{' '}
          <TrustMark v={asked} of="who asked for this version" />
        </dd>
        {recorded.onBehalfOf !== null && (
          <>
            <dt className="text-muted">On behalf of</dt>
            <dd>
              <Key k={recorded.onBehalfOf} />
            </dd>
          </>
        )}
        <dt className="text-muted">Signed by</dt>
        <dd data-testid="signed-by">
          {recorded.signedBy.length === 0 ? (
            <span>Nobody. No person or agent signed this version.</span>
          ) : (
            <ul>
              {recorded.signedBy.map((k) => (
                <li key={k.did}>
                  {/* The tenant object checks every actor claim before it
                      stores the record, and lists only those that hold. */}
                  <TrustMark
                    v={{
                      state: 'verified',
                      record: 'actor-claim',
                      id: null,
                      signer: <Key k={k} />,
                      verifier: CHECKED_BY.tenant,
                    }}
                    of="the actor’s signature"
                  />{' '}
                  <Key k={k} />
                </li>
              ))}
            </ul>
          )}
        </dd>
        <dt className="text-muted">Recorded</dt>
        <dd>{new Date(recorded.at).toLocaleString()}</dd>
        <dt className="text-muted">Record</dt>
        <dd className="text-muted font-mono text-[12.5px]" title={recorded.id}>
          {recorded.id.slice(0, 16)}
        </dd>
      </dl>
    </section>
  );
}

/**
 * The owner-signed head record on the keyless server that a version
 * reproduces, or a line saying a version ThadHub recorded after the move
 * has none.
 */
export function SignedByOwner(props: {
  readonly source: WhyPage['source'];
  readonly version: number;
}): ReactNode {
  const { source, version } = props;
  if (source === null) {
    return (
      <section data-testid="source" className={SECTION}>
        <h2 className={SECTION_TITLE}>Signed by the owner</h2>
        <p className="text-muted max-w-prose">
          ThadHub recorded this version after the repository moved in. No
          owner-signed record stands behind it.
        </p>
      </section>
    );
  }
  const owner: Shown = {
    state: source.status,
    record: 'head-record',
    id: source.id,
    signer: <Key k={source.owner} />,
    verifier: CHECKED_BY.server,
  };
  return (
    <section data-testid="source" className={SECTION}>
      <div className={SECTION_TITLE}>
        <h2>Signed by the owner</h2>
        <TrustMark v={owner} of="the owner’s signature" />
      </div>
      <p className="text-muted mb-4 max-w-prose">
        {`The record of version ${version} on the server the repository moved in from, signed by its owner.`}
      </p>
      <Caution v={owner} />
      <dl className="mt-4 grid grid-cols-[8rem_1fr] items-baseline gap-y-2.5">
        <dt className="text-muted">Owner</dt>
        <dd>
          <Key k={source.owner} />
        </dd>
        <dt className="text-muted">Record</dt>
        <dd className="text-muted font-mono text-[12.5px]" title={source.id}>
          {source.id.slice(0, 16)}
        </dd>
      </dl>
    </section>
  );
}

/**
 * One signed why on the operation on `path`, with its mark and, when it
 * fails, its caution.
 */
export function Claim(props: {
  readonly claim: WhyClaim;
  readonly path: string;
}): ReactNode {
  const { claim, path } = props;
  const v: Shown = {
    state: claim.status,
    record: 'provenance-claim',
    id: null,
    signer: <Key k={claim.actor} />,
    verifier: CHECKED_BY.server,
  };
  return (
    <div className="mt-3">
      <Attested v={v} testId="claim">
        <div className="text-muted flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
          <TrustMark
            v={v}
            of={`the signature on ${claim.actorKind}’s why for ${path}`}
          />
          <span>{claim.actorKind}</span>
          <Key k={claim.actor} />
        </div>
        <p className="mt-1.5 text-[14.5px]" data-testid="intent">
          {claim.intent}
        </p>
        {claim.reasoning !== null && (
          <p className="text-muted mt-1">{claim.reasoning}</p>
        )}
        {claim.task !== null && (
          <p className="mt-2">
            <span className="tag">{`task ${claim.task}`}</span>
          </p>
        )}
        {claim.prompt && (
          <p className="text-muted mt-1 text-[13px]">
            A prompt is bound to this why. ThadHub does not show prompts.
          </p>
        )}
      </Attested>
    </div>
  );
}
