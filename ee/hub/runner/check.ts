import { proveAction } from '@thaddeus.run/authority';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import {
  encodeProof,
  PROOF_HEADER,
  requestDigest,
  TOKEN_HEADER,
  type WorkspaceClientOptions,
  WorkspaceRefusal,
} from '@thaddeus.run/workspace';

import type { CheckRequest } from '../src/trusted/check';
import type { RunState } from '../src/trusted/run-state';

// Each operation needs fresh proofs from the owner, including after a
// disconnect. The agent never needs the runner key or a local checkout.
export async function checkpointCheck(
  { url, tenant, repo, key, token }: WorkspaceClientOptions,
  workspace: string,
  request: CheckRequest
): Promise<RunState> {
  const target = new URL(
    url +
      '/' +
      encodeURIComponent(repo) +
      '/workspaces/' +
      encodeURIComponent(workspace) +
      '/check'
  );
  const { id, seq } = request.checkpoint;
  const body = new Uint8Array(
    encodeRecord({ ...request, checkpoint: { id, seq } })
  );
  const digest = await requestDigest('POST', target.pathname, body);
  const proof = (scope: 'read' | 'edit' | 'execute') =>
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
    },
  });
  if (response.status === 429) {
    const body: unknown = await response.json();
    if (
      body !== null &&
      typeof body === 'object' &&
      'error' in body &&
      body.error === 'queue_full'
    )
      throw new WorkspaceRefusal(
        429,
        'queue_full',
        'Too many outstanding runs. Retry after a run finishes.'
      );
    throw new Error('Check refused (429): ' + JSON.stringify(body));
  }
  if (!response.ok)
    throw new Error(
      'Check refused (' + response.status + '): ' + (await response.text())
    );
  return decodeRecord(new Uint8Array(await response.arrayBuffer())) as RunState;
}
