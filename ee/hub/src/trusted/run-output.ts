import type {
  Authorization,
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
  type Workspaces,
} from '@thaddeus.run/workspace';

import type { DurableBackend } from './durable-backend';
import {
  attemptKey,
  canReadRun,
  outputPath,
  readRun,
  runKey,
  type RunRecord,
} from './run-state';

export interface Artifact {
  readonly name: string;
  readonly digest: string;
  readonly size: number;
}

export interface Output {
  readonly log: string;
  readonly truncated: boolean;
  readonly artifacts: readonly Artifact[];
}

export type OutputRequest = {
  readonly workspace: string;
  readonly id: string;
  readonly execution: string;
} & ({ readonly after: number } | { readonly artifact: string });

export function artifactPrefix(auth: Authorization, workspace: string) {
  return workspacePrefix(auth.tenant, auth.repo, workspace) + 'artifacts/';
}

function missing(): never {
  throw new WorkspaceError('not_found', 'Unknown run output');
}

// Each pull rechecks both grants. Reconnecting with a previous attempt's
// cursor must not splice in output from its replacement.
export async function* runOutput(
  {
    backend,
    custody,
    workspaces,
  }: {
    backend: Backend;
    custody: KeyCustody;
    workspaces: Pick<Workspaces, 'get'>;
  },
  auth: Authorization,
  request: OutputRequest
): AsyncGenerator<Uint8Array> {
  const { workspace, id, execution } = request;
  const key = runKey(auth, workspace, id);
  let after = 'after' in request ? request.after : 0;
  const encoder = new TextEncoder();
  let snapshot: { fingerprint: string; data: Output } | undefined;
  for (let page = 0; page < 20; page++) {
    if (page > 0) await new Promise((resolve) => setTimeout(resolve, 500));
    const before = await workspaces.get(auth, workspace);
    if (!canReadRun(auth, before)) missing();
    const stored = await backend.get(key);
    if (stored === undefined) missing();
    let { state, output } = readRun(stored, id);
    if (state.execution !== execution) {
      const archived = await backend.get(
        attemptKey(auth, workspace, id, execution)
      );
      if (archived === undefined) missing();
      ({ state, output } = decodeRecord(archived) as Pick<
        RunRecord,
        'state' | 'output'
      >);
    }
    if (
      state.id !== id ||
      state.execution !== execution ||
      output === undefined ||
      output.expiresAt <= Date.now()
    )
      missing();
    const { expiresAt, sealed } = output;
    // Heartbeats can advance the lease without changing the log. Reuse
    // this reader's copy only under the same binding and sealed bytes.
    const path = outputPath(key, state, expiresAt);
    const fingerprint = address(encodeRecord([path, sealed]));
    if (snapshot?.fingerprint !== fingerprint) {
      const data = decodeRecord(
        await custody.open(auth, path, sealed)
      ) as Output;
      snapshot = { fingerprint, data };
    }
    const { log, truncated, artifacts } = snapshot.data;
    let chunk: Uint8Array;
    if ('artifact' in request) {
      const file = artifacts.find((f) => f.name === request.artifact);
      if (
        file === undefined ||
        (state.status !== 'passed' && state.status !== 'failed')
      )
        missing();
      const path =
        artifactPrefix(auth, workspace) + expiresAt + '/' + file.digest;
      const blob = await backend.get(path);
      if (blob === undefined) missing();
      chunk = await custody.open(
        auth,
        path,
        decodeRecord(blob) as SealedContent
      );
      if (chunk.length !== file.size || address(chunk) !== file.digest)
        throw new WorkspaceError('invalid_record', 'Artifact changed');
    } else {
      if (!Number.isSafeInteger(after) || after < 0 || after > log.length)
        missing();
      chunk = encoder.encode(
        JSON.stringify({
          execution,
          checkpoint: state.checkpoint,
          revision: state.revision,
          status: state.status,
          exitCode: state.exitCode,
          evidence: state.evidence,
          log: log.slice(after),
          next: log.length,
          truncated,
          artifacts,
          expiresAt,
        }) + '\n'
      );
      after = log.length;
    }
    const current = await workspaces.get(auth, workspace);
    if (
      current.membersVersion !== before.membersVersion ||
      expiresAt <= Date.now()
    )
      missing();
    yield chunk;
    if ('artifact' in request || state.status !== 'running') return;
  }
}

// Tenant maintenance never opens output or needs the former owner's key.
// Blob keys include a fixed expiry, so no newer run can extend a bucket
// under a sweep. Fence run updates against a concurrent reclaim or rollback.
export async function collectRunOutput(
  backend: DurableBackend,
  tenant: string,
  key: string
) {
  const now = Date.now();
  const prefix = 'trusted/' + tenant + '/';
  if (!key.startsWith(prefix)) return;
  if (
    /^[0-9a-f]{64}\/workspace\/[0-9a-f]{32}\/attempts\/[0-9a-f]{64}\/[0-9a-f-]{36}$/.test(
      key.slice(prefix.length)
    )
  ) {
    const bytes = await backend.get(key);
    if (bytes === undefined) return;
    const { output } = decodeRecord(bytes) as Pick<RunRecord, 'output'>;
    if (output !== undefined && output.expiresAt <= now)
      await backend.deleteExpiredOutput(key);
    return;
  }
  const match =
    /^[0-9a-f]{64}\/workspace\/[0-9a-f]{32}\/(?:artifacts\/(\d+)\/[0-9a-f]{64}|runs\/([0-9a-f]{64})|stale-output\/[0-9a-f-]{36})$/.exec(
      key.slice(prefix.length)
    );
  if (match === null) return;
  const [, expiry, id] = match;
  if (id === undefined) {
    if (expiry === undefined || Number(expiry) <= now)
      await backend.deleteExpiredOutput(key);
    return;
  }
  const stored = await backend.getVersioned(key);
  if (stored === undefined) return;
  const { output, ...record } = readRun(stored.bytes, id);
  if (
    record.leaseUntil === null &&
    output !== undefined &&
    output.expiresAt <= now
  )
    await backend.putIf(key, encodeRecord(record), {
      version: stored.version,
    });
}
