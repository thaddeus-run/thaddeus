import {
  describeAttribution,
  type RequestedBy,
  type ServiceHeadRecord,
} from '@thaddeus.run/authority';
import type { HeadRecordWire, Op } from '@thaddeus.run/log';
import type { Provenance } from '@thaddeus.run/provenance';
import { type Backend, encodeRecord } from '@thaddeus.run/store';

import { byCodeUnit, digest, isRecord, pad } from './codec';
import type { Consent } from './consent';
import { MigrationError, unsupported } from './errors';
import { readRecord } from './summary';

/**
 * Why one version of a cut-over view changed, from the records that say so:
 * the service head record that made it the view's version, the owner-signed
 * source head record it reproduces, and the operations it added on paths the
 * reader may read that carry a provenance claim ("why"), each with those
 * claims. Every record is returned exactly as stored, unchecked, so a reader
 * verifies each signature itself and presents what fails as unverified.
 */
export interface VersionWhy {
  readonly version: number;
  readonly recorded: Recorded;
  // Null for a version the service recorded after the migration.
  readonly source: HeadRecordWire | null;
  // The readable operations with a why, from `from`, oldest first: at most
  // WHY_PAGE of them, fewer once their claims hold WHY_BYTES of text.
  readonly ops: readonly WhyOp[];
  // How many readable operations with a why the version added in all.
  readonly total: number;
  // Readable operations the version added that carry no why.
  readonly unexplained: number;
  // Operations the version added on paths the reader may not read.
  readonly hidden: number;
}

/**
 * How the service recorded a version, from its service head record, which
 * the authority verified before this read got it (ADR 0006): which record,
 * when, which credential asked for it, and the actors whose own signatures
 * over its content verify. `requestedBy` is the service's attribution and
 * never a signature. The record's changed paths are left out, since they
 * may name paths the reader may not read; without them its signature cannot
 * be checked again, so it is not sent either.
 */
export interface Recorded {
  readonly id: string;
  readonly service: string;
  readonly at: number;
  readonly requestedBy: RequestedBy;
  readonly signedBy: readonly string[];
}

/** One operation a version added, and the provenance claims bound to it. */
export interface WhyOp {
  readonly op: Op;
  readonly provenance: readonly Provenance[];
}

/** The most operations one `why` call answers. */
export const WHY_PAGE = 200;

/**
 * The bytes of claim text (intent, reasoning and task) after which one
 * `why` call stops adding operations, once it has one.
 */
export const WHY_BYTES: number = 1024 * 1024;

/** How many bytes of text one claim carries, as WHY_BYTES counts them. */
export function claimText(p: Provenance): number {
  const size = (s: unknown) =>
    typeof s === 'string' ? Buffer.byteLength(s, 'utf8') : 0;
  return size(p.intent) + size(p.reasoning) + size(p.task);
}

// The index the why of a version is read from, written once per consent
// the first time any version's why is asked for. A migration stores the
// operations and provenance claims as evidence, filed by operation id and
// by content hash, so nothing there says which version added an operation
// or which claims name it. Under `migrate/<tenant>/<repo digest>/why/<consent>/`:
//
//   <view digest>/<version>   that version's source head and the operations
//                             it added: [op id, path, provenance keys]
//   built                     written last, so an index with it is complete
//
// It is derived only from the consent and the evidence, which every
// migration has stored since the first, so a repository migrated before
// this index existed gets it on its first read.

interface StoredWhyVersion {
  readonly v: 1;
  readonly view: string;
  readonly version: number;
  readonly head: string;
  readonly ops: readonly (readonly [string, string, readonly string[]])[];
}

interface StoredWhyBuilt {
  readonly v: 1;
  readonly consent: string;
  readonly ops: number;
  readonly provenance: number;
}

interface StoredIndex {
  readonly v: 1;
  readonly keys: readonly string[];
}

interface StoredEvidence {
  readonly v: number;
  readonly kind: string;
  readonly key: string;
  readonly record: unknown;
}

/** One indexed operation: its id, path and the keys of its provenance. */
export interface WhyEntry {
  readonly id: string;
  readonly path: string;
  readonly provenance: readonly string[];
}

/** One version's index entry: the source head it reproduces and its operations. */
export interface WhyVersionIndex {
  readonly head: string;
  readonly ops: readonly WhyEntry[];
}

const whyPrefix = (base: string, consent: string): string =>
  `${base}why/${consent}/`;
const versionKey = (prefix: string, view: string, version: number): string =>
  `${prefix}${digest('thaddeus.migrate.view', view)}/${pad(version)}`;
const evidenceKey = (base: string, name: string): string =>
  `${base}evidence/${name}`;

function invalid(message: string): never {
  throw new MigrationError('invalid_evidence', message);
}

// One evidence record by its `kind/key` name, as the migration stored it.
async function readEvidence(
  backend: Backend,
  base: string,
  name: string
): Promise<unknown> {
  const stored = await readRecord<StoredEvidence>(
    backend,
    evidenceKey(base, name)
  );
  if (stored === undefined) invalid(`evidence ${name} is missing`);
  if (stored.v !== 1) unsupported('evidence version', stored.v);
  return stored.record;
}

/** One stored operation, or `invalid_evidence` when it is missing. */
export async function readOp(
  backend: Backend,
  base: string,
  id: string
): Promise<Op> {
  const op = await readEvidence(backend, base, `op/${id}`);
  if (!isRecord(op) || op.id !== id) invalid(`operation ${id} is malformed`);
  return op as unknown as Op;
}

/** One stored provenance claim by its evidence key. */
export async function readProvenance(
  backend: Backend,
  base: string,
  key: string
): Promise<Provenance> {
  const p = await readEvidence(backend, base, `provenance/${key}`);
  if (!isRecord(p) || typeof p.op !== 'string') {
    invalid(`provenance claim ${key} is malformed`);
  }
  return p as unknown as Provenance;
}

/** One stored owner-signed head record, in the wire form it was stored in. */
export async function readSourceHead(
  backend: Backend,
  base: string,
  id: string
): Promise<HeadRecordWire> {
  const head = await readEvidence(backend, base, `head/${id}`);
  if (!isRecord(head) || head.id !== id) {
    invalid(`head record ${id} is malformed`);
  }
  return head as unknown as HeadRecordWire;
}

/** A verified service head record as `VersionWhy` presents it. */
export function recordedOf(record: ServiceHeadRecord): Recorded {
  return {
    id: record.id,
    service: record.service,
    at: record.at,
    requestedBy: { ...record.requestedBy },
    signedBy: describeAttribution(record).signedBy,
  };
}

/** True once the why index of `consent` is complete. */
export async function whyBuilt(
  backend: Backend,
  base: string,
  consent: string
): Promise<boolean> {
  const built = await readRecord<StoredWhyBuilt>(
    backend,
    `${whyPrefix(base, consent)}built`
  );
  if (built === undefined) return false;
  if (built.v !== 1) unsupported('why index version', built.v);
  return true;
}

/**
 * Marks the why index of `consent` incomplete, so the next read builds it
 * again: evidence received again under it may hold more claims.
 */
export async function forgetWhy(
  backend: Backend,
  base: string,
  consent: string
): Promise<void> {
  await backend.delete(`${whyPrefix(base, consent)}built`);
}

/**
 * Writes the why index of a cut-over consent: for each version of each
 * pinned view, the source head it reproduces and the operations it added,
 * oldest first by Lamport clock and then id, each with the keys of the
 * provenance claims that name it. An operation belongs to the first version
 * whose signed heads reach it. One pass reads every operation the views
 * reach and every provenance claim the consent received, which is less than
 * the evidence step already read in one call, then writes one record per
 * version and the `built` marker last. Writing it again writes the same.
 */
export async function buildWhy(
  backend: Backend,
  base: string,
  consent: Consent
): Promise<void> {
  const prefix = whyPrefix(base, consent.id);
  const index = await readRecord<StoredIndex>(
    backend,
    `${base}index/${consent.id}`
  );
  if (index === undefined) {
    throw new MigrationError(
      'incomplete',
      `the evidence index of ${consent.id} is missing`
    );
  }
  if (index.v !== 1) unsupported('evidence index version', index.v);
  const claims = new Map<string, string[]>();
  let provenance = 0;
  for (const name of index.keys) {
    if (!name.startsWith('provenance/')) continue;
    const key = name.slice('provenance/'.length);
    const p = await readProvenance(backend, base, key);
    const list = claims.get(p.op) ?? [];
    list.push(key);
    claims.set(p.op, list);
    provenance += 1;
  }
  // What the walk needs of each operation it reaches, read once.
  const ops = new Map<
    string,
    { path: string; lamport: number; parents: readonly string[] }
  >();
  const opOf = async (id: string) => {
    let known = ops.get(id);
    if (known === undefined) {
      const op = await readOp(backend, base, id);
      known = { path: op.path, lamport: op.lamport, parents: op.parents };
      ops.set(id, known);
    }
    return known;
  };
  for (const pinned of consent.views) {
    // The view's chain from genesis to the pinned head.
    const chain: HeadRecordWire[] = [];
    const seen = new Set<string>();
    let id: string | null = pinned.head;
    while (id !== null) {
      if (seen.has(id)) invalid('head records link in a cycle');
      seen.add(id);
      const head = await readSourceHead(backend, base, id);
      chain.unshift(head);
      id = head.previous;
    }
    const assigned = new Set<string>();
    for (const head of chain) {
      const added: string[] = [];
      const stack = [...head.heads];
      while (stack.length > 0) {
        const next = stack.pop();
        if (next === undefined || assigned.has(next)) continue;
        assigned.add(next);
        added.push(next);
        stack.push(...(await opOf(next)).parents);
      }
      const order = (a: string, b: string): number => {
        const la = ops.get(a)?.lamport ?? 0;
        const lb = ops.get(b)?.lamport ?? 0;
        return la !== lb ? la - lb : byCodeUnit(a, b);
      };
      const record: StoredWhyVersion = {
        v: 1,
        view: pinned.view,
        version: head.version,
        head: head.id,
        ops: added
          .sort(order)
          .map(
            (op) =>
              [
                op,
                ops.get(op)?.path ?? '',
                (claims.get(op) ?? []).sort(byCodeUnit),
              ] as const
          ),
      };
      await backend.put(
        versionKey(prefix, pinned.view, head.version),
        encodeRecord(record)
      );
    }
  }
  const built: StoredWhyBuilt = {
    v: 1,
    consent: consent.id,
    ops: ops.size,
    provenance,
  };
  await backend.put(`${prefix}built`, encodeRecord(built));
}

/**
 * One version's entry in the why index, or undefined for a version the
 * consent did not migrate, such as one the service recorded after it.
 */
export async function readWhyVersion(
  backend: Backend,
  base: string,
  consent: string,
  view: string,
  version: number
): Promise<WhyVersionIndex | undefined> {
  const record = await readRecord<StoredWhyVersion>(
    backend,
    versionKey(whyPrefix(base, consent), view, version)
  );
  if (record === undefined) return undefined;
  if (record.v !== 1) unsupported('why index version', record.v);
  if (record.view !== view || record.version !== version) {
    throw new MigrationError(
      'malformed',
      `the why index stored for ${view} version ${version} names another version`
    );
  }
  return {
    head: record.head,
    ops: record.ops.map(([id, path, provenance]) => ({
      id,
      path,
      provenance,
    })),
  };
}
