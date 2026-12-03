import { describe, expect, test } from 'bun:test';

import {
  checked,
  present,
  readTrustState,
  RECORD_KINDS,
  STATES,
  TRUST_STATES,
  trustMark,
  type TrustState,
  type Verification,
  type Verifier,
} from '../src';

const CHECKER: Verifier = {
  name: 'the test, just now',
  assumption: 'The test ran the check.',
};

// A well-formed verification in `state`, as a surface would build it.
function inState(state: TrustState): Verification {
  const checkedHere =
    state === 'verified' ||
    state === 'stale' ||
    state === 'revoked' ||
    state === 'attributed' ||
    state === 'unverified';
  return {
    state,
    record: 'operation',
    id: state === 'omitted' ? null : 'abc123',
    signer: state === 'omitted' ? null : 'did:key:z6Mksigner',
    verifier: checkedHere ? CHECKER : null,
  };
}

describe('the states', () => {
  test('every state has its own mark, meaning and caution', () => {
    const marks = TRUST_STATES.map((s) => STATES[s].mark);
    expect(new Set(marks).size).toBe(TRUST_STATES.length);
    for (const state of TRUST_STATES) {
      expect(STATES[state].mark).toBe(`[${state}]`);
      expect(STATES[state].meaning.length).toBeGreaterThan(0);
    }
  });

  test('only verified is trusted, and only it has no caution', () => {
    for (const state of TRUST_STATES) {
      const facts = STATES[state];
      expect(facts.trusted).toBe(state === 'verified');
      expect(facts.tone === 'trusted').toBe(state === 'verified');
      expect(facts.caution === null).toBe(state === 'verified');
    }
  });

  test('the CLI marks keep their text', () => {
    expect(trustMark(checked(true))).toBe('[verified]');
    expect(trustMark(checked(false))).toBe('[unverified]');
  });

  test('a state read from outside is never verified unless it says so', () => {
    expect(readTrustState('verified')).toBe('verified');
    expect(readTrustState('revoked')).toBe('revoked');
    for (const odd of ['Verified', 'ok', '', null, undefined, true, 1, {}]) {
      expect(readTrustState(odd)).toBe('unverifiable');
    }
  });
});

describe('present', () => {
  test('a well-formed verification in every state shows as that state', () => {
    for (const state of TRUST_STATES) {
      const shown = present(inState(state));
      expect(shown.state).toBe(state);
      expect(shown.downgraded).toBe(false);
      expect(shown.mark).toBe(`[${state}]`);
      expect(shown.verifier.length).toBeGreaterThan(0);
      expect(shown.evidence.length).toBeGreaterThan(0);
      expect(shown.assumption.length).toBeGreaterThan(0);
    }
  });

  test('a verified record names its signer, its checker, its evidence and what is left to trust', () => {
    const shown = present(inState('verified'));
    expect(shown).toMatchObject({
      trusted: true,
      signer: 'did:key:z6Mksigner',
      verifier: 'the test, just now',
      evidence:
        'The author’s signature over the operation: its path, content, parents and time.',
      id: 'abc123',
      assumption:
        'The key belongs to who it is named for. A signature shows which key signed, not who held it. The test ran the check.',
    });
  });

  test('a verified record without a checker or signer is shown as unverifiable', () => {
    for (const v of [
      { ...inState('verified'), verifier: null },
      { ...inState('verified'), signer: null },
      { ...inState('verified'), verifier: { name: ' ', assumption: 'x' } },
      { ...inState('verified'), verifier: { name: 'x', assumption: '' } },
      { ...inState('revoked'), verifier: null },
      { ...inState('attributed'), signer: null },
    ]) {
      const shown = present(v);
      expect(shown.state).toBe('unverifiable');
      expect(shown.trusted).toBe(false);
      expect(shown.downgraded).toBe(true);
      expect(shown.verifier).toBe('Nobody, here.');
    }
  });

  test('an unknown state or record kind is shown as unverifiable', () => {
    const unknownState = present({
      ...inState('verified'),
      state: 'trusted' as TrustState,
    });
    expect(unknownState.state).toBe('unverifiable');
    expect(unknownState.trusted).toBe(false);
    const unknownRecord = present({
      ...inState('verified'),
      record: 'release' as Verification['record'],
    });
    expect(unknownRecord.state).toBe('unverifiable');
    expect(unknownRecord.record.name).toBe('record');
  });

  test('an omitted record shows no evidence and says the count is taken on trust', () => {
    const shown = present(inState('omitted'));
    expect(shown).toMatchObject({
      signer: null,
      verifier: 'Not shown to you.',
      evidence: 'None. The record was left out of what you can see.',
      id: null,
      assumption:
        'Whoever left it out counted it truthfully. Nothing here proves the count.',
    });
  });

  test('an attributed record says the service, not the person, signed it', () => {
    const shown = present({
      ...inState('attributed'),
      record: 'service-record',
    });
    expect(shown.caution).toBe(
      'The service names who asked. That person did not sign it.'
    );
    expect(shown.assumption).toContain(
      'for a web session this is its word alone'
    );
  });

  test('every record kind says what it covers and what is left to trust', () => {
    for (const record of RECORD_KINDS) {
      const shown = present({ ...inState('verified'), record });
      expect(shown.record.covers.length).toBeGreaterThan(0);
      expect(shown.assumption.startsWith(shown.record.assumption)).toBe(true);
    }
  });
});
