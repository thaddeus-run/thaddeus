import type { ReactNode } from 'react';

import { IconAgent } from './icons';
import { Attested, Caution, CHECKED_BY, type Shown, TrustMark } from './trust';
import { When } from './when';
import type { KeyName, VersionBrief, WhyClaim, WhyPage } from '@/server/why';

// The signed records on the why page: ThadHub's record of a version, the
// owner's record it reproduces, and the claims on each operation. Each one
// is marked through ./trust, so ThadHub's record names who asked as an
// attribution and never as their signature (ADR 0006, ADR 0007).

// The two records stand beside the whys, as what backs them: a small title,
// a sentence in quiet text, then each fact as a quiet label over its value
// (`.facts` in styles.css). The value is what a reader looks for, so the
// label is the smaller of the two.
export const SECTION_TITLE =
  'mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-semibold';

// One record: one panel.
export const SECTION = 'panel p-4';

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
export function ServiceKey(props: { readonly did: string }): ReactNode {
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
      <p className="text-muted mb-3 text-[13px]">
        {`ThadHub signed this record when it made version ${version} the newest version of main. It names who asked for it. It is not their signature.`}
      </p>
      <dl className="facts">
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
        <dd>
          <When at={recorded.at} />
        </dd>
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
        <p className="text-muted text-[13px]">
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
      <p className="text-muted mb-3 text-[13px]">
        {`The record of version ${version} on the server the repository moved in from, signed by its owner.`}
      </p>
      <Caution v={owner} />
      <dl className="facts mt-3">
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
        {/* What the why says is what the reader came for, so it leads and
            is the one strong line; who signed it and how sits under it. */}
        <p
          className="max-w-[68ch] text-[15px] font-medium"
          data-testid="intent"
        >
          {claim.intent}
        </p>
        {claim.reasoning !== null && (
          <p className="text-muted mt-1 max-w-[68ch]">{claim.reasoning}</p>
        )}
        <div className="text-muted mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px]">
          <TrustMark
            v={v}
            of={`the signature on ${claim.actorKind}’s why for ${path}`}
          />
          <span>{claim.actorKind}</span>
          <Key k={claim.actor} />
          {claim.task !== null && (
            <span className="tag">{`task ${claim.task}`}</span>
          )}
        </div>
        {claim.prompt && (
          <p className="text-muted mt-1 text-[12.5px]">
            A prompt is bound to this why. ThadHub does not show prompts.
          </p>
        )}
      </Attested>
    </div>
  );
}

// The name an agent declared for itself: `agent:claude@1` is "claude".
function agentOf(actorKind: string): string | null {
  return /^agent:([^@]+)/.exec(actorKind)?.[1] ?? null;
}

// A key in two parts, for a line with little room: who, then the rest in
// small print. A key the hub has no name for is only what it is.
function inTwo(k: KeyName): readonly [string, string | null] {
  if (k.name === null) return [keyLabel(k), null];
  if (k.role === 'web') return [k.name, 'web session'];
  if (k.role === 'machine') return [k.name, `machine ${k.machine ?? ''}`];
  return [k.name, null];
}

/**
 * Who a version is by, as one line of the list of versions: the signer of
 * its first why with the mark of that signature. An agent shows under the
 * name it declared, then the key it signed with. A version nobody signed a
 * why for shows who asked ThadHub to record it, which is ThadHub's word and
 * nobody's signature, so its mark says attributed.
 */
export function VersionBy(props: { readonly brief: VersionBrief }): ReactNode {
  const { brief } = props;
  const claim = brief.why;
  const key = claim?.actor ?? brief.recorded.requestedBy;
  const agent = claim === null ? null : agentOf(claim.actorKind);
  const [who, rest] = agent === null ? inTwo(key) : [agent, keyLabel(key)];
  const v: Shown =
    claim === null
      ? {
          state: 'attributed',
          record: 'service-record',
          id: brief.recorded.id,
          signer: <ServiceKey did={brief.recorded.service} />,
          verifier: CHECKED_BY.tenant,
        }
      : {
          state: claim.status,
          record: 'provenance-claim',
          id: null,
          signer: <Key k={claim.actor} />,
          verifier: CHECKED_BY.server,
        };
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="avatar" aria-hidden="true">
        {agent !== null ? (
          <IconAgent size={12} />
        ) : key.name !== null ? (
          key.name.slice(0, 1).toUpperCase()
        ) : (
          '?'
        )}
      </span>
      <span className="min-w-0 truncate" title={key.did}>
        {who}
        {rest !== null && <span className="text-muted">{`, ${rest}`}</span>}
      </span>
      {/* Over the row's own link, so the mark opens its card. */}
      <span className="relative z-10 flex-none">
        <TrustMark
          v={v}
          of={
            claim === null
              ? `who asked for version ${brief.version}`
              : `the signature on the why of version ${brief.version}`
          }
        />
      </span>
    </span>
  );
}
