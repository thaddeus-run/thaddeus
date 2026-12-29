import type {
  Authority,
  Authorization,
  ServiceHeadRecord,
  ServiceHeadRecordV2,
} from '@thaddeus.run/authority';
import { trustedPrefix } from '@thaddeus.run/migrate';
import {
  type Backend,
  type ConditionalBackend,
  decodeRecord,
  encodeRecord,
  hasConditionalWrites,
} from '@thaddeus.run/store';

import { WorkspaceError } from './errors';
import { APPEND_TRIES } from './limits';
import type { CoordinationResult } from './protocol';
import { digest, type ProposalRecord } from './records';

// Bound rebuilds across moving heads, including retries with another key or batch.
// The policy separately caps how many candidates can be tried on one head.
export const MAX_RESOLUTIONS = 4;

export type Resolution =
  | { kind: 'conflict' | 'compute_limit' }
  | {
      kind: 'prepared';
      workspace: string;
      checkpoint: number;
      attempt: string;
      revision: string;
      base: string;
      version: number;
    };

export function landed(record: ServiceHeadRecordV2): CoordinationResult {
  return {
    kind: 'landed',
    head: record.id,
    version: record.version,
    revision: record.revision,
    attempt: record.attempt,
    evidence: record.evidence,
  };
}

// Only the final signed head proves a resolution landed. A stored preparation
// lets each source find that head even when the worker lost the response.
export async function resolvedHead(
  backend: Backend,
  authority: Authority,
  auth: Authorization,
  proposal: ProposalRecord
): Promise<ServiceHeadRecordV2 | null> {
  const { tenant, repo } = auth;
  const prefix =
    trustedPrefix(tenant, repo) + 'resolution/source/' + proposal.id + '/';
  for (let i = 0; i < MAX_RESOLUTIONS; i++) {
    const slot = await backend.get(prefix + i);
    if (slot === undefined) break;
    const id = decodeRecord(slot);
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))
      throw new WorkspaceError('invalid_record', 'invalid resolution id');
    const bytes = await backend.get(
      trustedPrefix(tenant, repo) + 'resolution/' + id
    );
    if (bytes === undefined) continue;
    const result = decodeRecord(bytes) as Preparation;
    if (result.kind !== 'prepared') continue;
    const record = await authority.headAt(
      tenant,
      repo,
      proposal.view,
      result.version
    );
    if (
      record?.v === 2 &&
      record.previous === result.base &&
      record.attempt === result.attempt &&
      record.revision === result.revision
    )
      return record;
  }
  return null;
}

type Mode = 'direct' | 'prepare' | 'resume';

interface Budget {
  version: number;
  jobs: string[];
  last: { source: string; slot: number }[];
}

// Reserve the head and all source slots with one conditional write per view.
// Every writer finishes indexing the last reservation before replacing it,
// so a crash cannot charge a partial batch or lose a source's retry history.
async function claimAttempt(
  backend: Backend & ConditionalBackend,
  head: ServiceHeadRecord,
  id: string,
  limit: number,
  storing: () => Promise<void>,
  sources: readonly ProposalRecord[],
  mode: Mode
): Promise<'prepare' | 'direct' | 'attempt_limit'> {
  const prefix = trustedPrefix(head.tenant, head.repo) + 'resolution/';
  const key =
    prefix + 'budget/' + digest('thaddeus.workspace.view.v1', head.view);
  const index = (source: string, slot: number) =>
    prefix + 'source/' + source + '/' + slot;
  const finish = async ({ jobs, last }: Budget) => {
    const job = encodeRecord(jobs.at(-1));
    for (const { source, slot } of last) {
      const path = index(source, slot);
      if ((await backend.get(path)) === undefined) {
        await storing();
        await backend.putIfAbsent?.(path, job);
      }
    }
  };
  for (let tries = 0; tries < APPEND_TRIES; tries++) {
    const current = await backend.getVersioned(key);
    const prior =
      current === undefined
        ? undefined
        : (decodeRecord(current.bytes) as Budget);
    if (prior !== undefined) {
      if (prior.version > head.version)
        throw new WorkspaceError(
          'stale_base',
          'the view advanced during reservation'
        );
      await finish(prior);
    }
    const jobs = prior?.version === head.version ? prior.jobs : [];
    // A worker may have finished the original checks after an isolated
    // rerun started. Resume that job even if the original is now ready.
    const kind = mode === 'direct' && !jobs.includes(id) ? 'direct' : 'prepare';
    const attempt = kind === 'direct' ? sources[0].id : id;
    const reserved = jobs.indexOf(attempt);
    if (reserved !== -1) return reserved < limit ? kind : 'attempt_limit';
    if (mode === 'resume' || jobs.length >= limit) return 'attempt_limit';
    const last: Budget['last'] = [];
    for (const { id: source } of kind === 'direct' ? [] : sources) {
      let slot = 0;
      while (slot < MAX_RESOLUTIONS) {
        const used = await backend.get(index(source, slot));
        // A concurrent retry may have won the last slot since our read.
        // In that case the conditional write below will make us reread it.
        if (used === undefined || decodeRecord(used) === id) break;
        slot++;
      }
      if (slot === MAX_RESOLUTIONS) return 'attempt_limit';
      last.push({ source, slot });
    }
    const next = { version: head.version, jobs: [...jobs, attempt], last };
    await storing();
    const written = await backend.putIf(
      key,
      encodeRecord(next),
      current === undefined ? { absent: true } : { version: current.version }
    );
    if (written.status === 'written') {
      await finish(next);
      return kind;
    }
  }
  throw new WorkspaceError(
    'conflict',
    'resolution budget changed concurrently'
  );
}

// An abandoned build can be reclaimed after 30 seconds. Only the worker
// holding the current store version can publish a result for the job.
const PREPARATION_MS = 30_000;

type Preparation = Resolution | { kind: 'preparing'; until: number };

// Prepare a given batch at most once in the durable log. A different head
// or key gets its own workspace and can never inherit a check from this one.
export async function prepareOnce(
  backend: Backend,
  auth: Authorization,
  head: ServiceHeadRecord,
  sources: readonly ProposalRecord[],
  limit: number,
  mode: Mode,
  build: (id: string) => Promise<Resolution>,
  storing: () => Promise<void>,
  now: () => number
): Promise<
  Resolution | { kind: 'attempt_limit' | 'direct' } | { kind: 'preparing' }
> {
  const id = digest(
    'thaddeus.workspace.resolution.v1',
    JSON.stringify([auth.subject, head.id, sources.map((s) => s.id)])
  );
  const prefix = trustedPrefix(auth.tenant, auth.repo) + 'resolution/';
  const key = prefix + id;
  if (!hasConditionalWrites(backend))
    throw new TypeError('coordination needs a backend with conditional writes');
  const claim = await claimAttempt(
    backend,
    head,
    id,
    limit,
    storing,
    sources,
    mode
  );
  if (claim !== 'prepare') return { kind: claim };
  for (let tries = 0; tries < APPEND_TRIES; tries++) {
    const current = await backend.getVersioned(key);
    if (current !== undefined) {
      const known = decodeRecord(current.bytes) as Preparation;
      if (known.kind !== 'preparing') return known;
      if (known.until > now()) return { kind: 'preparing' };
    }
    if (mode === 'resume') return { kind: 'attempt_limit' };
    await storing();
    const owner = await backend.putIf(
      key,
      encodeRecord({ kind: 'preparing', until: now() + PREPARATION_MS }),
      current === undefined ? { absent: true } : { version: current.version }
    );
    if (owner.status === 'conflict') continue;
    const held = { version: owner.version };
    let result: Resolution;
    try {
      result = await build(id);
    } catch (error) {
      await backend.putIf(
        key,
        encodeRecord({ kind: 'preparing', until: 0 }),
        held
      );
      throw error;
    }
    const published = await backend.putIf(key, encodeRecord(result), held);
    if (published.status === 'written') return result;
  }
  return { kind: 'preparing' };
}
