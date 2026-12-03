import {
  present,
  type Presentation,
  type TrustTone,
  type Verification,
  type Verifier,
} from '@thaddeus.run/trust';
import { type ReactNode, useId } from 'react';

// How ThadHub shows a signed record, from @thaddeus.run/trust, the vocabulary
// the CLI prints too. This is the only place in the hub that marks a record
// as verified or not: a page hands over a `Verification` and gets back the
// mark, its colour, the card that says who signed it, who checked it, what
// was checked and what is left to trust, and the caution that goes with
// content nobody vouches for. A verification that does not say who signed
// and who checked is shown as unverifiable, never as verified.

/** Who checks what ThadHub shows. */
export const CHECKED_BY = {
  // The Worker checks each signature against the record it signs when it
  // builds a page's data.
  server: {
    name: 'ThadHub, on its server, when it built this page',
    assumption:
      'ThadHub ran the check as it says. Your browser did not repeat it.',
  },
  // The tenant object checks ThadHub's own records, and the actor claims in
  // them, and refuses one that does not hold.
  tenant: {
    name: 'ThadHub’s tenant object, before it stored or read the record',
    assumption:
      'ThadHub ran the check as it says. Your browser did not repeat it.',
  },
} as const satisfies Record<string, Verifier>;

/** What ThadHub shows for one record: the signer is already rendered. */
export type Shown = Verification<ReactNode>;

// The colour of a mark and of the rule beside content, by tone. Colour is
// never the only signal: every state has its own word.
const TONE: Readonly<Record<TrustTone, { text: string; rule: string }>> = {
  trusted: { text: 'text-accent', rule: 'border-accent' },
  refused: { text: 'text-refuse', rule: 'border-refuse' },
  caution: { text: 'text-ink', rule: 'border-ink border-dashed' },
  neutral: { text: 'text-muted', rule: 'border-rule' },
};

/**
 * A record's mark, such as `[verified]`. It opens a card with the meaning,
 * the signer, who checked it, the evidence and what is left to trust.
 * `of` names what the mark is about, such as "the author’s signature".
 */
export function TrustMark(props: {
  readonly v: Shown;
  readonly of: string;
}): ReactNode {
  const shown = present(props.v);
  const id = useId();
  return (
    <span data-trust={shown.state} className="inline-block">
      <button
        type="button"
        popoverTarget={id}
        className={`${TONE[shown.tone].text} cursor-pointer hover:underline`}
        aria-label={`${shown.mark} ${props.of}: how this was checked`}
      >
        {shown.mark}
      </button>
      <TrustCard id={id} of={props.of} shown={shown} />
    </span>
  );
}

// The card a mark opens. It is built of spans only, so a mark can sit
// inside a paragraph: a <div>, <p> or <dl> there would end the paragraph
// when the browser parses the server's HTML, and the page would no longer
// match what React renders. The spans carry the roles those elements would
// have, so a screen reader meets paragraphs, terms and definitions.
function TrustCard(props: {
  readonly id: string;
  readonly of: string;
  readonly shown: Presentation<ReactNode>;
}): ReactNode {
  const { shown } = props;
  const facts: readonly [string, ReactNode][] = [
    ['Signed by', shown.signer ?? 'Not shown to you.'],
    ['Checked by', shown.verifier],
    [
      'Evidence',
      <>
        {shown.evidence}
        {shown.id !== null && (
          <span className="text-muted block">{`Record ${shown.id}`}</span>
        )}
      </>,
    ],
    ['You still trust', shown.assumption],
  ];
  return (
    <span
      id={props.id}
      popover="auto"
      role="dialog"
      aria-label={`How ${props.of} was checked`}
      className="trust-card bg-surface text-ink border-rule border p-4 text-left shadow-lg"
    >
      <span className="mb-1 block" role="paragraph">
        <span className={TONE[shown.tone].text}>{shown.mark}</span>{' '}
        <span>{props.of}</span>
      </span>
      <span className="text-muted mb-3 block" role="paragraph">
        {shown.meaning}
      </span>
      {shown.downgraded && (
        <span className="text-refuse mb-3 block" role="paragraph">
          This page got a verification without a signer or a checker, so it is
          shown as unverifiable.
        </span>
      )}
      <span className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-2">
        {facts.map(([term, value]) => (
          <span key={term} className="contents" data-fact={term}>
            <span className="text-muted" role="term">
              {term}
            </span>
            <span className="wrap-anywhere" role="definition">
              {value}
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * The caution for a record that cannot be relied on as signed, or nothing
 * for a verified one.
 */
export function Caution(props: { readonly v: Shown }): ReactNode {
  const shown = present(props.v);
  if (shown.caution === null) return null;
  return (
    <p
      className={`${TONE[shown.tone].text} mt-1`}
      role="note"
      data-caution={shown.state}
    >
      {shown.caution}
    </p>
  );
}

/**
 * Content a record carries, such as the text of a why, set off by a rule in
 * the record's tone and followed by its caution, so text nobody vouches for
 * never stands alone.
 */
export function Attested(props: {
  readonly v: Shown;
  readonly children: ReactNode;
  readonly testId?: string;
}): ReactNode {
  const shown = present(props.v);
  return (
    <div
      className={`border-l-2 pl-3 ${TONE[shown.tone].rule}`}
      data-testid={props.testId}
      data-trust={shown.state}
    >
      {props.children}
      <Caution v={props.v} />
    </div>
  );
}
