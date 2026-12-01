import type { Identity } from '@thaddeus.run/identity';
import {
  type Cutover,
  EVIDENCE_PART_BYTES,
  type EvidenceRecord,
  PATCH_FILES,
  type Progress,
  VERIFY_FILES,
} from '@thaddeus.run/migrate';

import {
  evidenceSize,
  HubClient,
  type HubMigration,
} from '../../../../packages/cli/src/hub-client';
import type { Dev } from './dev';
import {
  evidenceRecords,
  type Keyless,
  readSource,
  type Source,
  sourceRepo,
  transferTo,
} from './source';

/** A step a run can stop in, as a CLI killed partway through it would. */
export type Stop =
  | 'open'
  | 'evidence'
  | 'finish'
  | 'upload'
  | 'patches'
  | 'verify';

export interface StepOptions {
  // Ends the run in this step: after open or finish, after half the
  // evidence parts or half the uploads, or after one patch or one verified
  // file.
  readonly stop?: Stop;
  // The most encoded bytes one evidence part holds; EVIDENCE_PART_BYTES
  // unless a test wants several small parts.
  readonly partBytes?: number;
}

export interface StepRun {
  // What finish answered, or null when the run stopped before it.
  readonly finished: Progress | null;
  // What cutover answered, or null when the run stopped before it.
  readonly cutover: Cutover | null;
}

/**
 * Splits evidence records into parts of at most `partBytes` bytes once
 * framed as HubMigration.evidence frames them, in order. A record larger
 * than that, such as a large file's encrypted object, goes in a part of its
 * own.
 */
export function evidenceParts(
  records: readonly EvidenceRecord[],
  partBytes: number
): EvidenceRecord[][] {
  // Each header entry encoded alone carries the record wrapper, which is
  // more than the comma it costs in a list; the frame's length and the
  // list's own wrapper fit in 64.
  const budget = partBytes - 64;
  const parts: EvidenceRecord[][] = [];
  let part: EvidenceRecord[] = [];
  let bytes = 0;
  for (const record of records) {
    const size = evidenceSize(record);
    if (part.length > 0 && bytes + size > budget) {
      parts.push(part);
      part = [];
      bytes = 0;
    }
    part.push(record);
    bytes += size;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

/**
 * Runs the steps `thaddeus hub migrate` runs against a hub, in order: open
 * the consent, send the evidence in parts, finish it, upload what is
 * missing, build patches and verify a slice at a time, then cut over.
 * `stop` ends the run partway through one step and leaves the rest undone.
 */
export async function migrateSteps(
  migration: HubMigration,
  read: Source,
  owner: Identity,
  consent: string,
  options: StepOptions = {}
): Promise<StepRun> {
  const { stop } = options;
  const stopped = (finished: Progress | null = null): StepRun => ({
    finished,
    cutover: null,
  });
  await migration.open(consent);
  if (stop === 'open') return stopped();
  const parts = evidenceParts(
    evidenceRecords(read.evidence),
    options.partBytes ?? EVIDENCE_PART_BYTES
  );
  const sent =
    stop === 'evidence' ? parts.slice(0, Math.ceil(parts.length / 2)) : parts;
  for (const part of sent) await migration.evidence(part);
  if (stop === 'evidence') return stopped();
  const finished = await migration.finish();
  if (stop === 'finish') return stopped(finished);
  await transferTo(
    read,
    owner,
    migration,
    consent,
    stop === 'upload' ? { limit: Math.ceil(finished.missing / 2) } : {}
  );
  if (stop === 'upload') return stopped(finished);
  for (;;) {
    const built = await migration.patches(stop === 'patches' ? 1 : PATCH_FILES);
    if (built.done || stop === 'patches') break;
  }
  if (stop === 'patches') return stopped(finished);
  for (;;) {
    const checked = await migration.verifyNext(
      stop === 'verify' ? 1 : VERIFY_FILES
    );
    if (checked.done || stop === 'verify') break;
  }
  if (stop === 'verify') return stopped(finished);
  return { finished, cutover: await migration.cutover(await read.latest()) };
}

/**
 * Publishes `versions` to a fresh keyless repository owned by `owner` and
 * moves it into `org/repo` through the hub's signed routes, as `thaddeus hub
 * migrate` does. `owner` must be linked to an admin of `org`.
 */
export async function migrateRepo(
  dev: Dev,
  owner: Identity,
  org: string,
  repo: string,
  versions: Record<string, string | null>[],
  options: { maxRequestBodyBytes?: number } = {}
): Promise<{ source: Keyless; hub: HubClient; service: string }> {
  const name = `src/${repo}`;
  const source = await sourceRepo(owner, name, versions, options);
  const hub = new HubClient(dev.base, owner);
  const { tenant, handle } = await hub.resolve(org);
  const target = { org: handle, tenant, repo };
  const service = await hub.prepare(target, {
    server: source.url,
    repo: name,
  });
  const token = await hub.issue(target, service);
  const migration = hub.migration(target, token, service);
  const read = await readSource(source, owner, name);
  const consent = read.consent(owner, { service, tenant, repo });
  await migrateSteps(migration, read, owner, consent);
  return { source, hub, service };
}
