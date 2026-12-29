import {
  type CredentialClaims,
  decodeCredential,
  type HolderKey,
  type Scope,
  type SymbolScope,
} from '@thaddeus.run/authority';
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
  // Standalone services support delivery. Hosts with only the original
  // workspace routes select workspace-v1 before the first folder request.
  readonly folderProtocol?: AgentCredential['folderProtocol'];
  // The DID of the trusted service, which the signed request names.
  readonly service: string;
  // The member that opens the session and signs the request.
  readonly principal: HolderKey;
  readonly scopes: readonly Scope[];
  readonly paths: readonly string[];
  readonly except?: readonly string[];
  readonly symbols?: SymbolScope;
  readonly ttlMs?: number;
  readonly fetch?: FetchLike;
}

// The one grant an agent session holds, as the service signed it into
// `token`. The token is checked against `service`, the DID the member
// trusts; a token that fails the check, or holds another shape of session,
// is refused.
function signedGrant(
  token: string,
  service: string,
  expect: {
    readonly principal: string;
    readonly subject: string;
    readonly tenant: string;
  }
): CredentialClaims['grants'][number] {
  let claims: CredentialClaims;
  try {
    claims = decodeCredential(token, service);
  } catch {
    throw new CredentialError(
      `the session in this credential was not issued by ${service}`
    );
  }
  if (claims.principal !== expect.principal) {
    throw new CredentialError(
      `this credential was opened by ${claims.principal}; only that key renews it`
    );
  }
  const [grant, ...more] = claims.grants;
  if (
    claims.kind !== 'agent' ||
    claims.subject !== expect.subject ||
    claims.tenant !== expect.tenant ||
    grant === undefined ||
    more.length > 0
  ) {
    throw new CredentialError(
      'the credential file does not match the agent session the service signed'
    );
  }
  return grant;
}

// Opens a session for `key` and returns the credential file's content. The
// file's repo, scopes and paths are the grant the service signed, in the
// service's order, so an issued file and a renewed one read the same.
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
        ...(options.symbols === undefined ? {} : { symbols: options.symbols }),
        ...(except === undefined ? {} : { except }),
      },
    ],
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const grant = signedGrant(token, options.service, {
    principal: options.principal.did,
    subject: key.did,
    tenant: options.tenant,
  });
  return {
    v: 1,
    type: CREDENTIAL_TYPE,
    url: options.url.replace(/\/+$/, ''),
    tenant: options.tenant,
    repo: grant.repo,
    folderProtocol: options.folderProtocol ?? 'delivery-v1',
    service: options.service,
    did: key.did,
    seed,
    token,
    expiresAt,
    scopes: [...grant.scopes],
    paths: [...grant.paths],
    ...(grant.symbols === undefined ? {} : { symbols: grant.symbols }),
    ...(grant.except === undefined || grant.except.length === 0
      ? {}
      : { except: [...grant.except] }),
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
 * A new session for the agent key in `credential`, with the repository,
 * scopes and paths of the session it holds. The file is the agent's, and an
 * agent can edit it, so none of what the renewal asks for comes from the
 * file's fields: the grants are the ones the service signed into the old
 * token, checked against `service`, the DID the member trusts (from its own
 * hub link, never from the file). Only the member that opened that session
 * renews it, so the agent's work stays charged to the same member. An
 * expired token renews; a token the service did not sign does not.
 */
export function renewAgentCredential(
  credential: AgentCredential,
  principal: HolderKey,
  options: {
    readonly service: string;
    readonly ttlMs?: number;
    readonly fetch?: FetchLike;
  }
): Promise<AgentCredential> {
  const grant = signedGrant(credential.token, options.service, {
    principal: principal.did,
    subject: credential.did,
    tenant: credential.tenant,
  });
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
      folderProtocol: credential.folderProtocol ?? 'workspace-v1',
      tenant: credential.tenant,
      repo: grant.repo,
      service: options.service,
      principal,
      scopes: grant.scopes,
      paths: grant.paths,
      ...(grant.symbols === undefined ? {} : { symbols: grant.symbols }),
      ...(grant.except === undefined ? {} : { except: grant.except }),
      ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    },
    key,
    credential.seed
  );
}
