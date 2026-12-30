import { proveAction, signCheckEvidence } from '@thaddeus.run/authority';
import { address, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import {
  encodeProof,
  PROOF_HEADER,
  requestDigest,
  TOKEN_HEADER,
  type WorkspaceClientOptions,
  WorkspaceRefusal,
} from '@thaddeus.run/workspace';

import type {
  Alert,
  CIRequest,
  CIResult,
  Job,
  Preflight,
} from '../src/trusted/ci';
import { ciTarget } from './ci-policy';
import { Capture, receiveArtifacts } from './output';
import { workerRuntime } from './profile';
import { WorkerEnvironment } from './workload';

export type Agent = WorkspaceClientOptions & {
  check: string;
  preflight?: Preflight;
};

// Every delivery and report uses fresh proofs over the entire request.
// The worker key stays in the supervisor, outside the command's namespaces.
async function send(agent: Agent, request: CIRequest): Promise<CIResult> {
  const { url, repo, tenant, key, token } = agent;
  const target = new URL(
    url + '/' + encodeURIComponent(repo) + '/workspaces/ci'
  );
  const body = new Uint8Array(encodeRecord(request));
  const digest = await requestDigest('POST', target.pathname, body);
  const proof = (scope: 'read' | 'edit' | 'execute' | 'integrate') =>
    encodeProof(
      proveAction(key, token, { scope, tenant, repo, paths: ['**'], digest })
    );
  const response = await fetch(target, {
    method: 'POST',
    body,
    redirect: 'error',
    headers: {
      [TOKEN_HEADER]: token,
      [PROOF_HEADER]: proof('execute'),
      'x-thaddeus-read-proof': proof('read'),
      'x-thaddeus-edit-proof': proof('edit'),
      'x-thaddeus-integrate-proof': proof('integrate'),
    },
  });
  if (!response.ok) {
    const error = await response.json<{ error: string; message: string }>();
    throw new WorkspaceRefusal(response.status, error.error, error.message);
  }
  return decodeRecord(new Uint8Array(await response.arrayBuffer())) as CIResult;
}

// Pin the supervisor profile once. WorkerEnvironment rechecks the mounted
// files at every launch, including after a retry on another machine.
let profile: string | undefined;
function runtime() {
  return (profile ??= workerRuntime());
}

export function claimCI(agent: Agent) {
  return send(agent, {
    action: 'claim',
    check: agent.check,
    preflight: agent.preflight,
    runtime: address(encodeRecord(runtime())),
  });
}

export async function executeCI(agent: Agent, job: Job) {
  const { tenant, repo } = agent;
  const { workspace, seq, files, args, until } = job;
  const target = ciTarget(
    job.target,
    address(encodeRecord(runtime())),
    job.nonce,
    args,
    files
  );
  if (
    target.command !== job.target.command ||
    target.environment !== job.target.environment
  )
    throw new Error('CI delivery does not match the issued target');
  const env = new WorkerEnvironment({
    name: 'post-land',
    tenant,
    repo,
    approval: 'automatic',
    runtime: runtime(),
    secrets: new Map(),
  });
  const grant = env.grant({
    workspace,
    seq,
    paths: files.map((f) => f.path),
    args,
    kind: 'test',
    checkpoint: target.checkpoint,
    secrets: [],
    expiresAt: until,
  });
  const startedAt = Date.now();
  const worker = await env.start(
    {
      tenant,
      repo,
      checkpointId: target.checkpoint,
      file(path) {
        const file = files.find((f) => f.path === path);
        if (file === undefined) throw new Error('Missing CI file');
        return Promise.resolve(file.bytes);
      },
    },
    grant
  );
  const [result] = await Promise.all([
    receiveArtifacts(worker.upload, []),
    new Capture().drain(worker.stdout),
    worker.exited,
  ]);
  if (env.interrupted(grant) || result.files === null || Date.now() >= until)
    return { kind: 'lost' as const, version: job.version };
  const finishedAt = Date.now();
  const evidence = await signCheckEvidence(
    {
      ...target,
      status:
        env.passed(grant) === true && result.exitCode === 0 ? 'pass' : 'fail',
      startedAt,
      finishedAt,
      expiresAt: finishedAt + 7 * 86400000,
      artifacts: [],
    },
    { kind: 'attestation', signer: agent.key }
  );
  return send(agent, {
    action: 'report',
    check: agent.check,
    preflight: agent.preflight,
    evidence,
  });
}

// Pull the latest head after each run. Reopening the session on demand
// keeps the supervisor independent of the lifetime of a single credential.
export async function watchCI(
  session: () => Promise<Agent>,
  notify: (event: Alert) => Promise<void>,
  signal: AbortSignal
) {
  let last = '';
  while (!signal.aborted) {
    const agent = await session();
    const claimed = await claimCI(agent);
    const result =
      claimed.kind === 'run' ? await executeCI(agent, claimed) : claimed;
    if (
      result.kind === 'passed' ||
      result.kind === 'retry' ||
      result.kind === 'failed' ||
      result.kind === 'reverted'
    ) {
      last = '';
      continue;
    }
    if (result.kind === 'escalated' && JSON.stringify(result) !== last) {
      await notify(result);
      last = JSON.stringify(result);
    }
    await Bun.sleep(1000);
  }
}
