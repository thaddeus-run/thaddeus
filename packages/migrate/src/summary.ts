import { type Backend, decodeRecord, encodeRecord } from '@thaddeus.run/store';

import { byCodeUnit, digest, pad } from './codec';
import { MigrationError, unsupported } from './errors';
import type { VerifiedEvidence } from './evidence';
import type { Entry, Version } from './history';
import type { ReportVersion } from './report';

/**
 * What later migration steps need from a consent's checked evidence, stored
 * so that no step after `finishEvidence` loads the evidence again:
 *
 * - `meta`: each view's versions (the source head id, revision and file
 *   count of each), how many files there are, the evidence digest, and the
 *   first file of each chunk.
 * - `files/<n>`: every (path, content id) pair any migrated version holds,
 *   sorted, `CHUNK_FILES` to a chunk. A file belongs to the migration when
 *   the one chunk whose range holds it lists it.
 * - `history/<view digest>/<version>`: the revision and entries of one
 *   version of one view.
 *
 * Every key sits under one consent's prefix, so a newer consent for the
 * same repository has its own summary.
 */
export const CHUNK_FILES = 2_000;

/** A view's versions, oldest first. Each `head` is a source head record id. */
export interface SummaryView {
  readonly view: string;
  readonly versions: readonly ReportVersion[];
}

export interface SummaryMeta {
  readonly v: 1;
  readonly consent: string;
  // The digest of every evidence record's kind and key, as `evidenceDigest`.
  readonly evidence: string;
  // Distinct (path, content id) pairs across every version.
  readonly files: number;
  readonly views: readonly SummaryView[];
  // The first [path, content id] of each file chunk, in chunk order.
  readonly chunks: readonly (readonly [string, string])[];
}

interface StoredChunk {
  readonly v: 1;
  readonly index: number;
  readonly entries: readonly (readonly [string, string])[];
}

interface StoredHistory {
  readonly v: 1;
  readonly view: string;
  readonly version: number;
  readonly head: string;
  readonly revision: string;
  readonly entries: readonly (readonly [string, string])[];
}

const OLDER_HUB =
  'This migration began on an older hub. Roll it back and start again.';

const chunkKey = (prefix: string, index: number): string =>
  `${prefix}files/${pad(index)}`;
// View names may hold `/`, so a view is filed under a digest of its name.
const historyKey = (prefix: string, view: string, version: number): string =>
  `${prefix}history/${digest('thaddeus.migrate.view', view)}/${pad(version)}`;

/** Orders files as `sortEntries` does: by path, then by content id. */
function compare(
  path: string,
  contentId: string,
  entry: readonly [string, string]
): number {
  const byPath = byCodeUnit(path, entry[0]);
  return byPath !== 0 ? byPath : byCodeUnit(contentId, entry[1]);
}

/** Reads and decodes one stored record; a record that does not decode is malformed. */
export async function readRecord<T>(
  backend: Backend,
  key: string
): Promise<T | undefined> {
  const bytes = await backend.get(key);
  if (bytes === undefined) return undefined;
  try {
    return decodeRecord(bytes) as T;
  } catch {
    throw new MigrationError(
      'malformed',
      `the record at ${key} does not decode`
    );
  }
}

/**
 * Writes the summary of checked evidence under `prefix`: the file chunks
 * and history records first and the meta record last, so a summary with a
 * meta record is complete. Writing it again overwrites it in place.
 */
export async function writeSummary(
  backend: Backend,
  prefix: string,
  consent: string,
  verified: VerifiedEvidence,
  evidence: string
): Promise<SummaryMeta> {
  const chunks: (readonly [string, string])[] = [];
  for (let at = 0; at < verified.files.length; at += CHUNK_FILES) {
    const entries = verified.files
      .slice(at, at + CHUNK_FILES)
      .map((e) => [e.path, e.contentId] as const);
    const first = entries[0];
    if (first === undefined) break;
    chunks.push(first);
    const chunk: StoredChunk = { v: 1, index: chunks.length - 1, entries };
    await backend.put(chunkKey(prefix, chunk.index), encodeRecord(chunk));
  }
  for (const view of verified.views) {
    for (const version of view.history) {
      const record: StoredHistory = {
        v: 1,
        view: view.view,
        version: version.version,
        head: version.head,
        revision: version.revision,
        entries: version.entries.map((e) => [e.path, e.contentId] as const),
      };
      await backend.put(
        historyKey(prefix, view.view, version.version),
        encodeRecord(record)
      );
    }
  }
  const meta: SummaryMeta = {
    v: 1,
    consent,
    evidence,
    files: verified.files.length,
    views: verified.views.map((view) => ({
      view: view.view,
      versions: view.history.map((v) => ({
        version: v.version,
        head: v.head,
        revision: v.revision,
        files: v.entries.length,
      })),
    })),
    chunks,
  };
  await backend.put(`${prefix}meta`, encodeRecord(meta));
  return meta;
}

/** The meta record under `prefix`, or undefined when no summary was written. */
export async function readMeta(
  backend: Backend,
  prefix: string
): Promise<SummaryMeta | undefined> {
  const meta = await readRecord<SummaryMeta>(backend, `${prefix}meta`);
  if (meta !== undefined && meta.v !== 1) {
    unsupported('summary version', meta.v);
  }
  return meta;
}

/**
 * The meta record of a migration that is past its evidence step. A
 * migration an older hub began has none, and it cannot be resumed: its
 * owner rolls it back and starts again.
 */
export async function requireMeta(
  backend: Backend,
  prefix: string
): Promise<SummaryMeta> {
  const meta = await readMeta(backend, prefix);
  if (meta === undefined) throw new MigrationError('wrong_state', OLDER_HUB);
  return meta;
}

/** The files in chunk `index`, sorted. */
export async function readChunk(
  backend: Backend,
  prefix: string,
  index: number
): Promise<Entry[]> {
  const chunk = await readRecord<StoredChunk>(backend, chunkKey(prefix, index));
  if (chunk === undefined) {
    throw new MigrationError('incomplete', `file chunk ${index} is missing`);
  }
  if (chunk.v !== 1) unsupported('file chunk version', chunk.v);
  if (chunk.index !== index) {
    throw new MigrationError(
      'malformed',
      `file chunk ${index} is stored as chunk ${chunk.index}`
    );
  }
  return chunk.entries.map(([path, contentId]) => ({ path, contentId }));
}

/**
 * The index of the one chunk whose range could hold `file`: the last chunk
 * whose first file sorts at or before it. -1 when it sorts before them all.
 */
export function chunkOf(meta: SummaryMeta, file: Entry): number {
  let low = 0;
  let high = meta.chunks.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const first = meta.chunks[mid];
    if (first === undefined) break;
    if (compare(file.path, file.contentId, first) >= 0) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/**
 * True when some migrated version holds `file`. It reads only the one chunk
 * whose range holds the file, so a lookup costs the same however many files
 * the repository has.
 */
export async function holds(
  backend: Backend,
  prefix: string,
  meta: SummaryMeta,
  file: Entry
): Promise<boolean> {
  return holder(backend, prefix, meta)(file);
}

/**
 * `holds` for many files in turn, as a batch upload checks them. It keeps
 * the last chunk it read, so a sorted batch reads each chunk once and holds
 * at most one chunk in memory.
 */
export function holder(
  backend: Backend,
  prefix: string,
  meta: SummaryMeta
): (file: Entry) => Promise<boolean> {
  let last: { readonly index: number; readonly entries: Entry[] } | undefined;
  return async (file) => {
    if (typeof file.path !== 'string' || typeof file.contentId !== 'string') {
      return false;
    }
    const index = chunkOf(meta, file);
    if (index < 0) return false;
    if (last?.index !== index) {
      last = { index, entries: await readChunk(backend, prefix, index) };
    }
    const { entries } = last;
    let low = 0;
    let high = entries.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const entry = entries[mid];
      if (entry === undefined) break;
      const order = compare(file.path, file.contentId, [
        entry.path,
        entry.contentId,
      ]);
      if (order === 0) return true;
      if (order > 0) low = mid + 1;
      else high = mid - 1;
    }
    return false;
  };
}

/** One version of one view: its source head, revision and entries. */
export async function readHistory(
  backend: Backend,
  prefix: string,
  view: string,
  version: number
): Promise<Version> {
  const record = await readRecord<StoredHistory>(
    backend,
    historyKey(prefix, view, version)
  );
  if (record === undefined) {
    throw new MigrationError(
      'incomplete',
      `the history of ${view} at version ${version} is missing`
    );
  }
  if (record.v !== 1) unsupported('history version', record.v);
  if (record.view !== view || record.version !== version) {
    throw new MigrationError(
      'malformed',
      `the history stored for ${view} version ${version} names another version`
    );
  }
  return {
    version: record.version,
    head: record.head,
    revision: record.revision,
    entries: record.entries.map(([path, contentId]) => ({ path, contentId })),
  };
}
