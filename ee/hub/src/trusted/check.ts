import { type Authorization } from '@thaddeus.run/authority';
import {
  CALL_FILES,
  type CheckpointInfo,
  WorkspaceError,
} from '@thaddeus.run/workspace';

import { channel } from '../../runner/channel';
import { RunnerPool } from '../../runner/dispatch';
import { RunQueue } from '../../runner/queue';
import { remoteRunner } from '../../runner/remote';
import { WorkerEnvironment } from '../../runner/workload';
import type { HubEnv } from '../env';
import { checkId, checkRetry } from './run-state';

export type CheckRequest = {
  kind: 'build' | 'test';
  checkpoint: Pick<CheckpointInfo, 'id' | 'seq'>;
} & (
  | { action: 'queue'; paths: string[]; args: string[]; artifacts: string[] }
  | { action: 'dispatch' | 'status' }
  | { action: 'retry' | 'cancel'; attempt: number }
);

function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

// Only Bun build/test jobs on the development profile cross this boundary.
// The caller cannot select a runner, supply a grant or submit its own result.
export function parseCheck(value: unknown): CheckRequest {
  const malformed = () =>
    new WorkspaceError('malformed', 'Invalid checkpoint check');
  if (
    value === null ||
    typeof value !== 'object' ||
    !('kind' in value) ||
    !('action' in value) ||
    !('checkpoint' in value)
  )
    throw malformed();
  const { kind, action, checkpoint } = value;
  if (
    (kind !== 'build' && kind !== 'test') ||
    typeof checkpoint !== 'object' ||
    checkpoint === null ||
    !('id' in checkpoint) ||
    typeof checkpoint.id !== 'string' ||
    !/^[0-9a-f]{64}$/.test(checkpoint.id) ||
    !('seq' in checkpoint) ||
    typeof checkpoint.seq !== 'number' ||
    !Number.isSafeInteger(checkpoint.seq) ||
    checkpoint.seq < 1
  )
    throw malformed();
  const target = { id: checkpoint.id, seq: checkpoint.seq };
  switch (action) {
    case 'queue':
      if (
        !('paths' in value) ||
        !strings(value.paths) ||
        value.paths.length > CALL_FILES ||
        !('args' in value) ||
        !strings(value.args) ||
        !('artifacts' in value) ||
        !strings(value.artifacts)
      )
        throw malformed();
      return {
        kind,
        action,
        checkpoint: target,
        paths: value.paths,
        args: value.args,
        artifacts: value.artifacts,
      };
    case 'dispatch':
    case 'status':
      return { kind, action, checkpoint: target };
    case 'retry':
    case 'cancel':
      if (
        !('attempt' in value) ||
        typeof value.attempt !== 'number' ||
        !Number.isSafeInteger(value.attempt) ||
        value.attempt < 0
      )
        throw malformed();
      return { kind, action, checkpoint: target, attempt: value.attempt };
    default:
      throw malformed();
  }
}

export async function runCheck(
  env: HubEnv,
  service: ConstructorParameters<typeof RunQueue>[0],
  workspace: string,
  read: Authorization,
  edit: Authorization,
  execute: Authorization,
  request: CheckRequest
) {
  if (
    !__HUB_LOCAL__ ||
    !env.HUB_CHECK_PORT ||
    !env.HUB_CHECK_KEY ||
    !env.HUB_CHECK_RUNTIME
  )
    throw new WorkspaceError('not_found', 'Checks disabled');
  const { runner } = channel(env.HUB_CHECK_KEY);
  const queue = new RunQueue(
    { ...service, runner },
    workspace,
    read,
    edit,
    execute
  );
  const profile = new WorkerEnvironment({
    tenant: read.tenant,
    repo: read.repo,
    name: 'development-check',
    runtime: env.HUB_CHECK_RUNTIME,
    approval: 'automatic',
    secrets: new Map(),
  });
  const { checkpoint, kind } = request;
  const id = checkId(workspace, kind, checkpoint.id);
  switch (request.action) {
    case 'queue':
      return queue.schedule(
        {
          kind,
          checkpoint,
          retry: checkRetry(kind, checkpoint.id),
          paths: request.paths,
          args: [kind, ...request.args],
          artifacts: request.artifacts,
        },
        profile
      );
    case 'status':
      return queue.status(id);
    case 'cancel':
      return queue.cancel(id, request.attempt);
    case 'retry':
      return queue.retry(id, request.attempt);
    case 'dispatch': {
      const pool = new RunnerPool({
        limit: 1,
        remote: remoteRunner(Number(env.HUB_CHECK_PORT), env.HUB_CHECK_KEY),
      });
      await pool.dispatch(queue, id, profile);
      return queue.status(id);
    }
  }
}
