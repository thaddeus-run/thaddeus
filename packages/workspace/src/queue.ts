import {
  type Authority,
  type Authorization,
  type EvidenceRecord,
  MAX_EVIDENCE,
  type ReviewContext,
} from '@thaddeus.run/authority';
import {
  type Backend,
  decodeRecord,
  encodeRecord,
  hasConditionalWrites,
} from '@thaddeus.run/store';

import { WorkspaceError } from './errors';
import { APPEND_TRIES } from './limits';
import type { QueueItem, RecordCheckInput } from './protocol';
import { digest, type ProposalRecord, workspacePrefix } from './records';

interface Approval {
  readonly by: string;
  readonly id: string;
}

interface Reviewer {
  readonly principal: string;
  readonly human?: Approval;
  readonly delegated?: Approval;
}

export function reviewPrefix(
  auth: Authorization,
  proposal: ProposalRecord
): string {
  return `${workspacePrefix(auth.tenant, auth.repo, proposal.workspace)}review/${proposal.id}/`;
}

function reviewers(bytes?: Uint8Array): readonly Reviewer[] {
  return bytes === undefined ? [] : (decodeRecord(bytes) as Reviewer[]);
}

// The index only discovers evidence. The authority verifies every signature,
// candidate, policy and revocation again before it counts anything.
export async function reviewState(
  backend: Backend,
  authority: Authority,
  auth: Authorization,
  proposal: ProposalRecord & ReviewContext
): Promise<Exclude<QueueItem['state'], { kind: 'landed' | 'conflict' }>> {
  const policy = authority.policy(auth.tenant);
  const rows = reviewers(
    await backend.get(reviewPrefix(auth, proposal) + policy.version)
  );
  const status = await authority.landingStatus(
    auth,
    proposal,
    rows
      .flatMap(({ human, delegated }) => [human?.id, delegated?.id])
      .filter((id) => id !== undefined),
    { backend, context: proposal }
  );
  if (status.policyVersion !== policy.version)
    throw new WorkspaceError(
      'stale_result',
      'the policy changed during review'
    );
  const pending =
    status.approvals < status.requiredApprovals ||
    status.checks.some((c) => c.outcome !== 'pass');
  return {
    ...status,
    kind:
      status.escalation !== null ? 'escalated' : pending ? 'pending' : 'ready',
  };
}

// Workspace approvals predate the queue. Keep recording them on stores that
// support atomic creation but cannot replace a shared index conditionally.
export async function publishReview(
  backend: Backend,
  authority: Authority,
  auth: Authorization,
  proposal: ProposalRecord,
  check: RecordCheckInput | undefined,
  beforeWrite: () => Promise<void>
): Promise<EvidenceRecord> {
  const { tenant } = auth;
  if (check !== undefined) {
    if (proposal.id !== check.proposal)
      throw new WorkspaceError('stale_result', 'check names another proposal');
    return authority.recordCheck(auth, proposal, check, {
      ...check,
      backend,
      storing: beforeWrite,
    });
  }
  const approve = async () => {
    await beforeWrite();
    return authority.approve(auth, proposal, {
      backend,
      proposal: proposal.id,
    });
  };
  if (!hasConditionalWrites(backend)) return approve();
  const policy = authority.policy(tenant);
  const key = reviewPrefix(auth, proposal) + policy.version;
  // Bound the index by principal. A delegated approval must neither
  // displace another reviewer nor replace its own human's approval.
  const { principal } = auth;
  const slot = auth.kind === 'human' ? 'human' : 'delegated';
  const by = digest(
    'thaddeus.workspace.reviewer.v1',
    JSON.stringify([auth.credential, auth.symbols])
  );
  let record: EvidenceRecord | undefined;
  for (let tries = 0; tries < APPEND_TRIES; tries++) {
    const current = await backend.getVersioned(key);
    const rows = reviewers(current?.bytes);
    const reviewer = rows.find((row) => row.principal === principal);
    const prior = reviewer?.[slot];
    if (prior?.by === by) {
      const found = await authority.evidence(tenant, prior.id);
      if (
        found === null ||
        found.proposal !== proposal.id ||
        found.policyVersion !== policy.version ||
        found.kind !== 'approval' ||
        found.requestedBy.credential !== auth.credential
      )
        throw new WorkspaceError(
          'invalid_record',
          'missing or mismatched approval'
        );
      return found;
    }
    record ??= await approve();
    if (record.policyVersion !== policy.version)
      throw new WorkspaceError(
        'stale_result',
        'policy changed while recording evidence'
      );
    const next = [
      ...rows.filter((row) => row.principal !== principal),
      { ...reviewer, principal, [slot]: { by, id: record.id } },
    ].slice(-(MAX_EVIDENCE + 1));
    const written = await backend.putIf(
      key,
      encodeRecord(next),
      current === undefined ? { absent: true } : { version: current.version }
    );
    if (written.status === 'written') return record;
  }
  throw new WorkspaceError('conflict', 'review changed concurrently, retry');
}
