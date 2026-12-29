import type {
  Authorization,
  CheckEvidence,
  KeyCustody,
  SealedContent,
} from '@thaddeus.run/authority';
import {
  address,
  type Backend,
  decodeRecord,
  encodeRecord,
} from '@thaddeus.run/store';
import {
  WorkspaceError,
  workspacePrefix,
  type WorkspaceStatus,
} from '@thaddeus.run/workspace';

import type { Artifact, Output } from './run-output';

export interface RunState {
  readonly id: string;
  readonly checkpoint: string;
  readonly revision: string;
  readonly environment: string;
  readonly runner?: string;
  readonly kind: 'build' | 'test' | 'development';
  readonly attempt: number;
  readonly execution: string | null;
  readonly exitCode?: number;
  readonly queueMs?: number;
  readonly losses?: number;
  readonly evidence?: CheckEvidence;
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
  // Older runs predate key revocation in Hub. No credential is stored.
  readonly owner?: Pick<Authorization, 'principal' | 'subject'>;
  // The workspace owner may dispatch with a different issuer's credential.
  readonly dispatchedBy?: string;
  readonly state: RunState;
  readonly definition: SealedContent;
  readonly leaseUntil: number | null;
  readonly startedAt?: number;
  readonly queuedAt?: number;
  readonly output?: {
    readonly expiresAt: number;
    readonly sealed: SealedContent;
  };
}

// Each named checkpoint has one immutable job per kind. A retry advances
// its attempt instead of creating another attempt one for the same target.
export function checkRetry(kind: string, checkpoint: string) {
  return 'check/' + kind + '/' + checkpoint;
}

export function checkId(workspace: string, kind: string, checkpoint: string) {
  return address(encodeRecord([workspace, checkRetry(kind, checkpoint)]));
}

export function runKey(auth: Authorization, workspace: string, id: string) {
  if (!/^[0-9a-f]{64}$/.test(id))
    throw new WorkspaceError('not_found', 'Unknown run');
  return workspacePrefix(auth.tenant, auth.repo, workspace) + 'runs/' + id;
}

export function attemptKey(
  auth: Authorization,
  workspace: string,
  id: string,
  execution: string
) {
  if (!/^[0-9a-f-]{36}$/.test(execution))
    throw new WorkspaceError('not_found', 'Unknown execution');
  return (
    workspacePrefix(auth.tenant, auth.repo, workspace) +
    'attempts/' +
    id +
    '/' +
    execution
  );
}

// An abandoned attempt is reclaimable even if no process survived to mark it.
export function readRun(bytes: Uint8Array, id: string): RunRecord {
  const record = decodeRecord(bytes) as RunRecord;
  const { state, leaseUntil } = record;
  if (state.id !== id)
    throw new WorkspaceError('invalid_record', 'Misplaced run');
  if (leaseUntil !== null && leaseUntil <= Date.now()) {
    return {
      ...record,
      queuedAt: leaseUntil,
      state: { ...state, status: 'lost', losses: (state.losses ?? 0) + 1 },
      leaseUntil: null,
    };
  }
  return record;
}

export function canReadRun(auth: Authorization, workspace: WorkspaceStatus) {
  const { paths, except } = workspace.access;
  return auth.whole && paths.includes('**') && except.length === 0;
}

// Bind the private log and artifact list to the exact attempt. Content can
// be shared by runs, but a blob address alone never grants access to it.
export function outputPath(key: string, state: RunState, expiresAt: number) {
  return [
    key,
    state.checkpoint,
    state.revision,
    state.execution,
    expiresAt,
  ].join('/');
}

export type InspectedRun = RunState & {
  readonly artifacts?: readonly Artifact[];
};

// Even a pass/fail bit can disclose a file outside a share. Require whole
// repository and workspace grants, including for web keys. Never return the
// command, inputs, lease, or a credentialed command's outcome.
export async function inspectRun(
  { backend, custody }: { backend: Backend; custody: KeyCustody },
  auth: Authorization,
  workspace: WorkspaceStatus,
  id: string | undefined
): Promise<InspectedRun | null> {
  if (id === undefined || !canReadRun(auth, workspace)) return null;
  const key = runKey(auth, workspace.id, id);
  const bytes = await backend.get(key);
  if (bytes === undefined) return null;
  const { state, output } = readRun(bytes, id);
  let artifacts: readonly Artifact[] | undefined;
  if (
    (state.evidence?.artifacts.length ?? 0) > 0 &&
    output !== undefined &&
    output.expiresAt > Date.now()
  ) {
    const path = outputPath(key, state, output.expiresAt);
    artifacts = (
      decodeRecord(await custody.open(auth, path, output.sealed)) as Output
    ).artifacts;
  }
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
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(state.losses === undefined ? {} : { losses: state.losses }),
    ...(state.queueMs === undefined ? {} : { queueMs: state.queueMs }),
    ...(state.runner === undefined ? {} : { runner: state.runner }),
    ...(state.exitCode === undefined ? {} : { exitCode: state.exitCode }),
    ...(state.evidence === undefined ? {} : { evidence: state.evidence }),
  };
}
