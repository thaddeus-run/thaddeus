import type { Authority, Authorization } from '@thaddeus.run/authority';
import { type Backend, decodeRecord } from '@thaddeus.run/store';
import {
  proposalId,
  proposalKey,
  type ProposalRecord,
  type QueueItem,
  WorkspaceError,
  type Workspaces,
} from '@thaddeus.run/workspace';

export type Decision =
  | { action: 'approve'; policyVersion: number }
  | { action: 'veto'; policyVersion: number; reason: string; attempt: string }
  | { action: 'withdraw'; veto: string };

type State = QueueItem['state'];
export interface ReviewItem extends Omit<QueueItem, 'state'> {
  readonly paths: readonly string[];
  readonly vetoes: readonly { id: string; reason: string }[];
  readonly state:
    | Exclude<State, { kind: 'landed' }>
    | (Extract<State, { kind: 'landed' }> & {
        readonly landingPolicy: number;
        readonly attempt: string;
        readonly by: string;
      });
}

export interface ReviewPage {
  readonly queue: readonly ReviewItem[];
  readonly next: number | null;
}

// The core queue has already checked the share and every changed path.
// Recover the exact paths it authorized for signing, never the live diff.
async function proposalPaths(
  backend: Backend,
  auth: Authorization,
  workspace: string,
  { id, position }: QueueItem['proposal']
) {
  const bytes = await backend.get(
    proposalKey(auth.tenant, auth.repo, workspace, position)
  );
  const record =
    bytes === undefined ? null : (decodeRecord(bytes) as ProposalRecord);
  if (
    record === null ||
    record.workspace !== workspace ||
    proposalId(record) !== id
  )
    throw new WorkspaceError(
      'invalid_record',
      'Missing or mismatched proposal'
    );
  return record.paths;
}

// A reviewer can withdraw their own standing veto even after the base moves.
// Never expose another reviewer's reason or paths outside this proposal.
export async function reviewPage(
  {
    workspaces,
    authority,
    backend,
  }: {
    workspaces: Workspaces;
    authority: Authority;
    backend: Backend;
  },
  auth: Authorization,
  workspace: string,
  after: number,
  limit?: number
): Promise<ReviewPage> {
  const page = await workspaces.queue(auth, workspace, { after, limit });
  const queue: ReviewItem[] = [];
  const { tenant, repo } = auth;
  const byView = new Map<string, Awaited<ReturnType<Authority['vetoes']>>>();
  for (const item of page.items ?? []) {
    const { proposal, state } = item;
    const { view } = proposal;
    const paths = await proposalPaths(backend, auth, workspace, proposal);
    const all =
      byView.get(view) ?? (await authority.vetoes(tenant, repo, view));
    byView.set(view, all);
    const vetoes = all.flatMap(({ veto, status }) =>
      status === 'standing' &&
      veto.requestedBy.principal === auth.principal &&
      veto.paths.length === paths.length &&
      veto.paths.every((path, i) => path === paths[i])
        ? [{ id: veto.id, reason: veto.reason }]
        : []
    );
    if (state.kind === 'landed') {
      const head = await authority.headAt(tenant, repo, view, state.version);
      if (head?.v !== 2 || head.id !== state.head)
        throw new WorkspaceError(
          'invalid_record',
          'Missing or mismatched landing'
        );
      queue.push({
        ...item,
        paths,
        vetoes,
        state: {
          ...state,
          landingPolicy: head.policyVersion,
          attempt: head.attempt,
          by: head.requestedBy.subject,
        },
      });
    } else queue.push({ ...item, paths, vetoes, state });
  }
  return { queue, next: page.next };
}
