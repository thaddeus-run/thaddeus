import type { Authorization, SealedContent } from '@thaddeus.run/authority';
import { type Backend, decodeRecord } from '@thaddeus.run/store';
import {
  WorkspaceError,
  workspacePrefix,
  type WorkspaceStatus,
} from '@thaddeus.run/workspace';

export interface RunState {
  readonly id: string;
  readonly checkpoint: string;
  readonly revision: string;
  readonly environment: string;
  readonly kind: 'build' | 'test' | 'development';
  readonly attempt: number;
  readonly execution: string | null;
  readonly status:
    | 'queued'
    | 'starting'
    | 'running'
    | 'lost'
    | 'cancelled'
    | 'timed_out'
    | 'passed'
    | 'failed'
    | 'finished';
}

export interface RunRecord {
  readonly state: RunState;
  readonly definition: SealedContent;
  readonly leaseUntil: number | null;
  readonly output?: {
    readonly expiresAt: number;
    readonly sealed: SealedContent;
  };
}

export function runKey(auth: Authorization, workspace: string, id: string) {
  if (!/^[0-9a-f]{64}$/.test(id))
    throw new WorkspaceError('not_found', 'Unknown run');
  return workspacePrefix(auth.tenant, auth.repo, workspace) + 'runs/' + id;
}

// An abandoned attempt is reclaimable even if no process survived to mark it.
export function readRun(bytes: Uint8Array, id: string): RunRecord {
  const record = decodeRecord(bytes) as RunRecord;
  const { state, leaseUntil } = record;
  if (state.id !== id)
    throw new WorkspaceError('invalid_record', 'Misplaced run');
  if (leaseUntil !== null && leaseUntil <= Date.now()) {
    return { ...record, state: { ...state, status: 'lost' }, leaseUntil: null };
  }
  return record;
}

export function canReadRun(auth: Authorization, workspace: WorkspaceStatus) {
  const { paths, except } = workspace.access;
  return auth.whole && paths.includes('**') && except.length === 0;
}

// Even a pass/fail bit can disclose a file outside a share. Require whole
// repository and workspace grants, including for web keys. Never return the
// command, inputs, lease, or a credentialed command's outcome.
export async function inspectRun(
  backend: Backend,
  auth: Authorization,
  workspace: WorkspaceStatus,
  id: string | undefined
): Promise<RunState | null> {
  if (id === undefined || !canReadRun(auth, workspace)) return null;
  const bytes = await backend.get(runKey(auth, workspace.id, id));
  if (bytes === undefined) return null;
  const { state } = readRun(bytes, id);
  const {
    checkpoint,
    revision,
    environment,
    kind,
    attempt,
    execution,
    status,
  } = state;
  return {
    id,
    checkpoint,
    revision,
    environment,
    kind,
    attempt,
    execution,
    status,
  };
}
