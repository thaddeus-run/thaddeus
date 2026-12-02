import { Identity } from '@thaddeus.run/identity';
import { type HeadRecord, type Op, signOp } from '@thaddeus.run/log';
import type { EncryptedObject } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import {
  checkGraph,
  checkRecord,
  decodeConsent,
  type EvidenceKind,
  type EvidenceRecord,
  evidenceRecords,
  graphOf,
  verifyEvidence,
} from '../src';
import { Author, bytes, keyless, readSource, refused } from './helpers';

// A keyless repository with two owner versions on main, read as the owner's
// client reads it for migration, and the consent that pins it.
async function twoVersions() {
  const owner = Identity.create();
  const server = keyless();
  const web = await Author.create(server, owner, 'acme/web');
  await web.publish({
    'README.md': 'hello readme',
    'src/main.rs': 'fn main() {}',
  });
  await web.publish({
    'src/main.rs': 'fn main() { run() }',
    'src/lib.rs': 'pub fn run() {}',
  });
  const source = await readSource(server, owner, 'acme/web');
  const consent = decodeConsent(
    source.consent(owner, {
      service: Identity.create().did,
      tenant: 'acme',
      repo: 'web',
    })
  );
  const records = evidenceRecords(source.evidence);
  return { owner, evidence: source.evidence, consent, records };
}

function first(
  records: readonly EvidenceRecord[],
  kind: EvidenceKind
): EvidenceRecord {
  const found = records.find((r) => r.kind === kind);
  if (found === undefined) throw new Error(`no ${kind} record`);
  return found;
}

describe('checkRecord', () => {
  test('checkRecord refuses an op whose signature fails', async () => {
    const { records } = await twoVersions();
    const op = first(records, 'op');
    checkRecord(op);
    const forged = {
      ...op,
      record: { ...(op.record as Op), sig: new Uint8Array(64) },
    };
    const error = await refused(() => checkRecord(forged), 'invalid_evidence');
    expect(error.message).toBe(`operation ${op.key} does not verify`);
  });

  test('checkRecord refuses an object not addressed by its ciphertext', async () => {
    const { records } = await twoVersions();
    const object = first(records, 'object');
    checkRecord(object);
    const swapped = {
      ...object,
      record: {
        ...(object.record as EncryptedObject),
        ciphertext: bytes('other ciphertext'),
      },
    };
    const error = await refused(() => checkRecord(swapped), 'invalid_evidence');
    expect(error.message).toBe(
      'an encrypted object is not addressed by its ciphertext'
    );
  });

  test('checkRecord refuses a record filed under another key or kind', async () => {
    const { records } = await twoVersions();
    const ops = records.filter((r) => r.kind === 'op');
    const [a, b] = ops;
    if (a === undefined || b === undefined) throw new Error('need two ops');
    await refused(() => checkRecord({ ...a, key: b.key }), 'invalid_evidence');
    await refused(
      () => checkRecord({ ...a, kind: 'commit' as unknown as EvidenceKind }),
      'invalid_evidence'
    );
  });
});

describe('checkGraph', () => {
  test('checkGraph refuses an operation no pinned head reaches', async () => {
    const { owner, evidence, consent } = await twoVersions();
    const stray = signOp(
      {
        path: 'stray.txt',
        parents: [],
        lamport: 0,
        at: '2026-12-01T00:00:00.000Z',
        payload: null,
      },
      owner
    );
    // The stray op is signed, so it passes on its own; only the graph
    // shows that nothing the owner pinned reaches it.
    checkRecord({ kind: 'op', key: stray.id, record: stray });
    const graph = graphOf(evidence);
    const error = await refused(
      () => checkGraph({ ...graph, ops: [...graph.ops, stray] }, consent),
      'invalid_evidence'
    );
    expect(error.message).toBe(
      `operation ${stray.id} is not reachable from a pinned head`
    );
  });

  test('checkGraph over graphOf(evidence) equals verifyEvidence(evidence)', async () => {
    const { evidence, consent, records } = await twoVersions();
    for (const record of records) checkRecord(record);
    const graph = graphOf(evidence);
    // The graph carries object addresses, never ciphertext.
    expect(graph.objects.length).toBe(evidence.objects.length);
    for (const ref of graph.objects) {
      expect(Object.keys(ref).sort()).toEqual(['id', 'plaintext_id']);
    }
    const checked = checkGraph(graph, consent);
    expect(checked).toEqual(verifyEvidence(evidence, consent));
    expect(checked.views.map((v) => v.history.length)).toEqual([3]);
    expect(checked.files.map((f) => f.path)).toEqual([
      'README.md',
      'src/lib.rs',
      'src/main.rs',
      'src/main.rs',
    ]);
  });

  test('checkGraph does not check op signatures again', async () => {
    const { evidence, consent } = await twoVersions();
    // checkRecord checked every op signature as its record arrived. The
    // graph check runs once over every op, so checking them again there
    // would cost a signature verification per op per view.
    const graph = graphOf(evidence);
    const unsigned = graph.ops.map((op) => ({
      ...op,
      sig: new Uint8Array(64),
    }));
    expect(checkGraph({ ...graph, ops: unsigned }, consent)).toEqual(
      verifyEvidence(evidence, consent)
    );
  });
});

describe('verifyEvidence after the split', () => {
  test('a forged head is refused with the message it had before', async () => {
    const { evidence, consent } = await twoVersions();
    const heads = evidence.heads.map(
      (h, i): HeadRecord => (i === 0 ? { ...h, sig: new Uint8Array(64) } : h)
    );
    const error = await refused(
      () => verifyEvidence({ ...evidence, heads }, consent),
      'invalid_evidence'
    );
    expect(error.message).toBe(
      'main: bad_signature: head signature is invalid'
    );
  });

  test('two objects at one address naming different plaintext ids are refused', async () => {
    const { evidence, consent } = await twoVersions();
    const [good, other, ...rest] = evidence.objects;
    if (good === undefined || other === undefined) {
      throw new Error('need two objects');
    }
    // A copy of the good object, ciphertext and all, that names the other
    // file's plaintext id. The other file's own object is left out, so each
    // plaintext id still has one object, but `evidenceRecords` keeps one
    // record per address and would drop one of the two claims.
    const twin = { ...good, plaintext_id: other.plaintext_id };
    const error = await refused(
      () =>
        verifyEvidence(
          { ...evidence, objects: [good, twin, ...rest] },
          consent
        ),
      'invalid_evidence'
    );
    expect(error.message).toBe(
      `encrypted object ${good.id} names two plaintext ids`
    );
  });

  test('a forged copy of an object beside the good one is refused', async () => {
    const { evidence, consent } = await twoVersions();
    const [good, other, ...rest] = evidence.objects;
    if (good === undefined || other === undefined) {
      throw new Error('need two objects');
    }
    // The forged copy claims the good object's address but holds another
    // file's plaintext, whose real object is left out. Only the good copy
    // is kept as a record, so the graph must not accept the forged claim.
    const forged = {
      ...good,
      plaintext_id: other.plaintext_id,
      ciphertext: bytes('forged ciphertext'),
    };
    await refused(
      () =>
        verifyEvidence(
          { ...evidence, objects: [forged, ...rest, good] },
          consent
        ),
      'invalid_evidence'
    );
  });
});
