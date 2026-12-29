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

const PREPARATION_MS = 30_000;
const RENEW_MS = PREPARATION_MS / 3;

type Preparation = Resolution | { kind: 'preparing'; until: number };
export type CheckClaim = () => Promise<void> | undefined;
class LostClaim extends Error {}

// Renew during slow I/O and between steps in case analysis delayed the timer.
// Both paths share the same write. A failed renewal stays visible to the
// builder and to the final write, even if the timer saw it first.
function maintainClaim(
  backend: ConditionalBackend,
  key: string,
  version: string,
  claimedAt: number,
  now: () => number
) {
  const held = { version };
  let stopped = false;
  let pending: Promise<void> | undefined;
  const renew = async () => {
    const start = now();
    const result = await backend.putIf(
      key,
      encodeRecord({ kind: 'preparing', until: start + PREPARATION_MS }),
      held
    );
    if (result.status === 'conflict') throw new LostClaim();
    held.version = result.version;
    claimedAt = start;
    pending = undefined;
  };
  const check = () => {
    if (stopped) throw new LostClaim();
    if (now() >= claimedAt + RENEW_MS) pending ??= renew();
    return pending;
  };
  const timer = setInterval(() => {
    void check()?.catch(() => clearInterval(timer));
  }, RENEW_MS);
  return {
    held,
    check,
    stop() {
      clearInterval(timer);
      stopped = true;
      return pending;
    },
  };
}

// Prepare a given batch at most once in the durable log. A different head
// or key gets its own workspace and can never inherit a check from this one.
export async function prepareOnce(
  backend: Backend,
  auth: Authorization,
  head: ServiceHeadRecord,
  sources: readonly ProposalRecord[],
  limit: number,
  mode: Mode,
  build: (id: string, check: CheckClaim) => Promise<Resolution>,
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
    const start = now();
    const owner = await backend.putIf(
      key,
      encodeRecord({ kind: 'preparing', until: start + PREPARATION_MS }),
      current === undefined ? { absent: true } : { version: current.version }
    );
    if (owner.status === 'conflict') continue;
    const lease = maintainClaim(backend, key, owner.version, start, now);
    let result: Resolution;
    try {
      try {
        await lease.check();
        result = await build(id, lease.check);
      } finally {
        await lease.stop();
      }
    } catch (error) {
      if (error instanceof LostClaim) break;
      await backend.putIf(
        key,
        encodeRecord({ kind: 'preparing', until: 0 }),
        lease.held
      );
      throw error;
    }
    const published = await backend.putIf(
      key,
      encodeRecord(result),
      lease.held
    );
    if (published.status === 'written') return result;
    break;
  }
  // A paused owner that lost its claim may replay the winner, never rebuild.
  const winner = await backend.get(key);
  if (winner !== undefined) {
    const result = decodeRecord(winner) as Preparation;
    if (result.kind !== 'preparing') return result;
  }
  return { kind: 'preparing' };
}
