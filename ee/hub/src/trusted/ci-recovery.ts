import {
  AuthorityError,
  type Authorization,
  landingRule,
  reaches,
  type ServiceHeadRecord,
} from '@thaddeus.run/authority';
import type { FileRef } from '@thaddeus.run/migrate';
import {
  address,
  type Backend,
  decodeRecord,
  encodeRecord,
} from '@thaddeus.run/store';
import {
  CALL_BYTES,
  CALL_FILES,
  checkpointId,
  checkpointKey,
  type CheckpointRecord,
  type FileEdit,
  WorkspaceError,
} from '@thaddeus.run/workspace';

import type { RepoCI } from '../../runner/ci-policy';
import type { Access, Alert, CIService, Preflight } from './ci';

export const hash = (value: unknown) => address(encodeRecord(value));
export const invalidRecord = () =>
  new WorkspaceError('invalid_record', 'Invalid CI history');

export async function checkpoint(
  backend: Backend,
  who: Authorization,
  ref: Preflight
) {
  const bytes = await backend.get(
    checkpointKey(who.tenant, who.repo, ref.workspace, ref.seq)
  );
  if (bytes === undefined)
    throw new WorkspaceError('unknown_checkpoint', 'Missing CI checkpoint');
  const cp = decodeRecord(bytes) as CheckpointRecord;
  if (
    cp.workspace !== ref.workspace ||
    cp.seq !== ref.seq ||
    checkpointId(cp) !== cp.id
  )
    throw invalidRecord();
  return cp;
}

export interface Undo {
  version: number;
  revert: number;
}

// A migrated file can exceed the runner's entire input budget. Refuse
// unknown sizes too, so checking the limit never opens an unbounded blob.
export async function ciFile(
  s: CIService,
  read: Authorization,
  file: FileRef,
  remaining: number
) {
  const [facts] = await s.migrator.contentFacts(read, [file]);
  if (facts === null || facts.size < 0 || facts.size > remaining)
    throw new WorkspaceError('too_large', 'CI input cannot fit within 8 MiB');
  const bytes = await s.migrator.readContent(read, file);
  if (bytes.length !== facts.size) throw invalidRecord();
  return bytes;
}

// For a second regression in the same interval, remove an already reverted
// change from historical probes. The resulting private checkpoint has its own
// revision and can never supply release evidence for the original head.
async function inverse(s: CIService, a: Access, view: string, version: number) {
  const { changed } = await s.migrator.changes(a.read, view, version);
  if (changed.length > CALL_FILES)
    throw new WorkspaceError('too_large', 'Too many inverse paths');
  const edits: FileEdit[] = [];
  let size = 0;
  for (const { path, before, after } of changed) {
    if (before === null) {
      if (!after) throw invalidRecord();
      edits.push({ kind: 'delete', path, expect: after });
    } else {
      const bytes = await ciFile(
        s,
        a.read,
        { path, contentId: before },
        CALL_BYTES - size
      );
      size += bytes.length;
      edits.push({ kind: 'write', path, bytes, expect: after });
    }
  }
  return edits;
}

export async function trialCheckpoint(
  s: CIService,
  a: Access,
  head: ServiceHeadRecord,
  undo: Undo[]
) {
  const { published: w } = s;
  const { view, version } = head;
  const mask = undo.filter((u) => u.version <= version && version < u.revert);
  const retry = hash(['ci', head.id, mask]);
  const { id } = await w.create(a.edit, {
    base: { view, version },
    name: 'CI ' + version,
    retry,
  });
  let seq = 0;
  for (const u of mask) {
    const edits = await inverse(s, a, view, u.version);
    const result = await w.write(a.edit, id, {
      retry: 'undo-' + u.version,
      expect: { seq },
      edits,
    });
    seq = result.seq;
  }
  const cp = await w.checkpoint(a.edit, id, {
    name: 'ci',
    retry,
    expect: { seq },
  });
  if (
    cp.base.head !== head.id ||
    (mask.length === 0 && cp.revision !== head.revision)
  )
    throw invalidRecord();
  return checkpoint(s.backend, a.read, { workspace: id, seq: cp.seq });
}

// A durable repair remembers its original tip. A retry can recover a committed
// landing by proposal id but cannot apply a second inverse on a newer base.
export async function repair(
  s: CIService,
  a: Access,
  rule: RepoCI,
  plan: { version: number; tip: number },
  reserve: (head: string) => Promise<boolean>
) {
  const { authority, published: w } = s;
  const { tenant, repo } = a.read;
  const { view, reviewer } = rule;
  const { version, tip } = plan;
  const at = (n: number) => authority.headAt(tenant, repo, view, n);
  const culprit = await at(version);
  const parent = await at(version - 1);
  if (culprit === null || parent === null || culprit.previous !== parent.id)
    throw invalidRecord();
  const retry = hash(['ci-revert', culprit.id, tip]);
  const { id } = await w.create(a.edit, {
    base: { view, version: tip },
    name: 'Revert ' + version,
    retry,
  });
  const escalate = (reason: string): Alert => ({
    kind: 'escalated',
    reason,
    reviewer,
    version,
    workspace: id,
  });
  const landed = async (n: number) => {
    const head = await at(n);
    if (head === null) throw invalidRecord();
    return {
      kind: 'reverted' as const,
      version,
      revert: n,
      elapsedMs: head.at - culprit.at,
    };
  };
  const existing = await at(tip + 1);
  if (existing !== null) {
    const cp = (await w.checkpoints(a.read, id, { limit: 1 })).checkpoints[0];
    if (existing.v === 2 && cp?.proposal?.id === existing.attempt)
      return landed(existing.version);
    return escalate('conflict');
  }
  try {
    // THA-149 reads a bounded 100-head history. For older introductions
    // use the signed adjacent delta with the same exact postimage guards.
    const result =
      tip - version < 99
        ? await w.revert(a.edit, a.read, id, {
            head: culprit.id,
            version,
            retry,
            read: { proof: a.proof },
          })
        : await w.write(a.edit, id, {
            retry,
            expect: { seq: 0 },
            edits: await inverse(s, a, view, version),
          });
    if (result.seq !== 1) throw invalidRecord();
    const cp = await w.checkpoint(a.edit, id, {
      name: 'revert',
      retry,
      expect: result,
    });
    await w.propose(a.edit, id, { checkpoint: cp.seq }, {}, a.read);
    const policy = landingRule(authority.policy(tenant), repo, view);
    const reviewers = new Set([
      reviewer,
      ...(policy?.semanticReview?.reviewers ?? []),
    ]);
    reviewers.delete(a.edit.subject);
    await w.share(a.edit, id, {
      expectedVersion: 0,
      members: Array.from(reviewers, (did) => ({
        did,
        scopes: ['read'],
        paths: ['**'],
      })),
    });
    if (
      !rule.autoRevert ||
      culprit.paths.some(
        (path) =>
          reaches(rule.beforeLand, [], path) ||
          reaches(policy?.semanticReview?.paths ?? [], [], path)
      )
    )
      return escalate('review_required');
    if (!(await reserve(retry))) return escalate('revert_limit');
    const reverted = await w.land(a.integrate, id, { checkpoint: cp.seq });
    return landed(reverted.version);
  } catch (error) {
    if (
      error instanceof AuthorityError &&
      ['vetoed', 'requirements_unmet', 'scope_denied'].includes(error.code)
    )
      return escalate('review_required');
    if (error instanceof WorkspaceError && error.code === 'too_large')
      return escalate('inputs_unavailable');
    if (
      error instanceof WorkspaceError &&
      ['stale_write', 'stale_base', 'conflict', 'stale_precondition'].includes(
        error.code
      )
    )
      return escalate('conflict');
    throw error;
  }
}
