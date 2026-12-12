import type { HolderKey, Scope } from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import { type FetchLike, openSession } from '@thaddeus.run/workspace';

import {
  type AgentCredential,
  CREDENTIAL_TYPE,
  CredentialError,
  newAgentKey,
} from './credential';

// Making and renewing an agent credential: a member's key opens a session
// for an agent key it runs, cut from the member's own grants, and the result
// is written as one credential file. `thaddeus hub agent` calls these with
// the machine key linked to the member's hub account.

export interface IssueAgentOptions {
  // The tenant's routes, such as `https://hub.thaddeus.run/api/trusted/acme`.
  readonly url: string;
  readonly tenant: string;
  readonly repo: string;
  // The DID of the trusted service, which the signed request names.
  readonly service: string;
  // The member that opens the session and signs the request.
  readonly principal: HolderKey;
  readonly scopes: readonly Scope[];
  readonly paths: readonly string[];
  readonly except?: readonly string[];
  readonly ttlMs?: number;
  readonly fetch?: FetchLike;
}

// Opens a session for `key` and returns the credential file's content.
async function sessionFor(
  options: IssueAgentOptions,
  key: Identity,
  seed: string
): Promise<AgentCredential> {
  const except =
    options.except === undefined || options.except.length === 0
      ? undefined
      : [...options.except];
  const { token, expiresAt } = await openSession({
    url: options.url,
    tenant: options.tenant,
    service: options.service,
    principal: options.principal,
    subject: key.did,
    kind: 'agent',
    grants: [
      {
        repo: options.repo,
        scopes: [...options.scopes],
        paths: [...options.paths],
        ...(except === undefined ? {} : { except }),
      },
    ],
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  return {
    v: 1,
    type: CREDENTIAL_TYPE,
    url: options.url.replace(/\/+$/, ''),
    tenant: options.tenant,
    repo: options.repo,
    service: options.service,
    did: key.did,
    seed,
    token,
    expiresAt,
    scopes: [...options.scopes],
    paths: [...options.paths],
    ...(except === undefined ? {} : { except }),
    principal: options.principal.did,
  };
}

/** A new agent key and a session for it, as one credential. */
export function issueAgentCredential(
  options: IssueAgentOptions
): Promise<AgentCredential> {
  const { key, seed } = newAgentKey();
  return sessionFor(options, key, seed);
}

/**
 * A new session for the agent key in `credential`, with the same repository,
 * scopes and paths. Only the member that opened the first session renews it,
 * so the agent's work stays charged to the same member.
 */
export function renewAgentCredential(
  credential: AgentCredential,
  principal: HolderKey,
  options: { readonly ttlMs?: number; readonly fetch?: FetchLike } = {}
): Promise<AgentCredential> {
  if (principal.did !== credential.principal) {
    throw new CredentialError(
      `this credential was opened by ${credential.principal}; only that key renews it`
    );
  }
  const seed = Uint8Array.from(Buffer.from(credential.seed, 'base64'));
  const key = Identity.fromSeed(seed);
  if (key.did !== credential.did) {
    throw new CredentialError(
      'the credential seed is not the key its DID names'
    );
  }
  return sessionFor(
    {
      url: credential.url,
      tenant: credential.tenant,
      repo: credential.repo,
      service: credential.service,
      principal,
      scopes: credential.scopes,
      paths: credential.paths,
      ...(credential.except === undefined ? {} : { except: credential.except }),
      ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    },
    key,
    credential.seed
  );
}
