import { describe, expect, test } from 'bun:test';

import {
  checked,
  present,
  RECORD_KINDS,
  STATES,
  TRUST_STATES,
  trustMark,
  type TrustState,
  type Verification,
} from '../src';

const CHECKER = {
  name: 'the test, just now',
  assumption: 'The test ran the check.',
};
const CHECKED = new Set<TrustState>([
  'verified',
  'stale',
  'revoked',
  'attributed',
  'unverified',
]);

const inState = (state: TrustState): Verification => ({
  state,
  record: 'operation',
  id: state === 'omitted' ? null : 'abc123',
  signer: state === 'omitted' ? null : 'did:key:z6Mksigner',
  verifier: CHECKED.has(state) ? CHECKER : null,
});

describe('trust presentation', () => {
  test('states, CLI marks, and record kinds have distinct marks, trust polarity, and coverage', () => {
    expect(new Set(TRUST_STATES.map((s) => STATES[s].mark)).size).toBe(
      TRUST_STATES.length
    );
    for (const state of TRUST_STATES) {
      const f = STATES[state];
      expect(f.mark).toBe(`[${state}]`);
      expect(f.meaning.length).toBeGreaterThan(0);
      expect(f.trusted).toBe(state === 'verified');
      expect(f.tone === 'trusted').toBe(state === 'verified');
      expect(f.caution === null).toBe(state === 'verified');
    }
    expect(trustMark(checked(true))).toBe('[verified]');
    expect(trustMark(checked(false))).toBe('[unverified]');
    for (const record of RECORD_KINDS) {
      const shown = present({ ...inState('verified'), record });
      expect(shown.record.covers.length).toBeGreaterThan(0);
      expect(shown.assumption.startsWith(shown.record.assumption)).toBe(true);
    }
  });

  test('present preserves well-formed states and formats verified, omitted, and attributed details', () => {
    for (const state of TRUST_STATES) {
      const shown = present(inState(state));
      expect(shown).toMatchObject({
        state,
        downgraded: false,
        mark: `[${state}]`,
      });
      expect(shown.verifier.length).toBeGreaterThan(0);
      expect(shown.evidence.length).toBeGreaterThan(0);
      expect(shown.assumption.length).toBeGreaterThan(0);
    }
    expect(present(inState('verified'))).toMatchObject({
      trusted: true,
      signer: 'did:key:z6Mksigner',
      verifier: 'the test, just now',
      evidence:
        'The author’s signature over the operation: its path, content, parents and time.',
      id: 'abc123',
      assumption:
        'The key belongs to who it is named for. A signature shows which key signed, not who held it. The test ran the check.',
    });
    expect(present(inState('omitted'))).toMatchObject({
      signer: null,
      verifier: 'Nobody, here.',
      evidence: 'None. The record was left out of what you can see.',
      id: null,
      assumption:
        'Whoever left it out counted it truthfully. Nothing here proves the count.',
    });
    const attr = present({
      ...inState('attributed'),
      record: 'service-record',
    });
    expect(attr.caution).toBe(
      'The service names who asked. That person did not sign it.'
    );
    expect(attr.assumption).toContain(
      'for a web session this is its word alone'
    );
  });

  test('present downgrades missing or blank signer/verifier to unverifiable', () => {
    for (const v of [
      { ...inState('verified'), verifier: null },
      { ...inState('verified'), signer: null },
      { ...inState('verified'), signer: '' },
      { ...inState('verified'), signer: '   ' },
      { ...inState('verified'), verifier: { name: ' ', assumption: 'x' } },
      { ...inState('verified'), verifier: { name: 'x', assumption: '' } },
      { ...inState('revoked'), verifier: null },
      { ...inState('attributed'), signer: null },
      { ...inState('unverified'), verifier: null },
    ]) {
      expect(present(v)).toMatchObject({
        state: 'unverifiable',
        trusted: false,
        downgraded: true,
        verifier: 'Nobody, here.',
      });
    }
  });

  test('present downgrades unknown states and record kinds to unverifiable', () => {
    for (const odd of ['trusted', 'Verified', '', null, undefined, 1]) {
      expect(
        present({ ...inState('verified'), state: odd as TrustState })
      ).toMatchObject({ state: 'unverifiable', trusted: false });
    }
    expect(
      present({
        ...inState('verified'),
        record: 'release' as Verification['record'],
      })
    ).toMatchObject({ state: 'unverifiable', record: { name: 'record' } });
  });
});
