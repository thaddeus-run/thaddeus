import { TRUST_STATES, type TrustState } from '@thaddeus.run/trust';
import type { ReactNode } from 'react';

import {
  Attested,
  CHECKED_BY,
  type Shown,
  TrustMark,
} from '../../src/components/trust';
import { RecordedBy } from '../../src/components/why-records';
import type { WhyPage } from '../../src/server/why';

// The trust marks in every state, for test/trust.test.tsx. The test renders
// these on the server, and trust-view.tsx hydrates them in Chromium.

export const SIGNER =
  'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
export const SERVICE =
  'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH';
export const WEB_KEY =
  'did:key:z6MkjchhfUsD6mmvni8mCdXHw216Xrm9bQe2mBH1P5RDjVJG';

// A record in `state` as the why page would hand it over: a why signed by
// a member's machine and checked by the Worker, or, for `attributed`,
// ThadHub's record of who asked.
export function sample(state: TrustState): Shown {
  const omitted = state === 'omitted';
  const unchecked = omitted || state === 'unverifiable';
  return {
    state,
    record: state === 'attributed' ? 'service-record' : 'provenance-claim',
    id: omitted ? null : 'b3f1c2d4e5f60718',
    signer: omitted ? null : (
      <span>
        {state === 'attributed' ? 'ThadHub’s service key ' : 'alice, machine '}
        {SIGNER}
      </span>
    ),
    verifier: unchecked ? null : CHECKED_BY.server,
  };
}

// A verified record that names nobody as its checker, as a page that
// forgot the checker would build it.
export const BROKEN: Shown = { ...sample('verified'), verifier: null };

// One why in `v`'s state: its mark, its text and, unless verified, its
// caution.
export function Why(props: {
  readonly v: Shown;
  readonly of: string;
}): ReactNode {
  return (
    <Attested v={props.v} testId="claim">
      <p>
        <TrustMark v={props.v} of={props.of} /> human
      </p>
      <p>rotate the key</p>
    </Attested>
  );
}

export function Gallery(): ReactNode {
  return (
    <main>
      {TRUST_STATES.map((state) => (
        <section key={state} data-gallery={state} aria-label={state}>
          <Why v={sample(state)} of={`the ${state} why`} />
        </section>
      ))}
      <section data-gallery="broken" aria-label="broken">
        <Why v={BROKEN} of="the broken why" />
      </section>
    </main>
  );
}

// A version recorded for a member's web session: ThadHub names the web key
// under requestedBy and nobody signed (ADR 0006, ADR 0007).
export const WEB_SESSION_RECORD: WhyPage['recorded'] = {
  id: 'c0ffee'.repeat(10),
  at: Date.UTC(2026, 11, 3, 12),
  service: SERVICE,
  kind: 'human',
  requestedBy: {
    did: WEB_KEY,
    role: 'web',
    name: 'alice@hub.test',
    machine: null,
  },
  onBehalfOf: null,
  signedBy: [],
};

export function WebSessionRecord(): ReactNode {
  return <RecordedBy recorded={WEB_SESSION_RECORD} version={7} />;
}
