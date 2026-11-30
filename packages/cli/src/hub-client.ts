import {
  type Action,
  type Grant,
  type IssueRequest,
  proveAction,
  proveIssue,
  type Scope,
} from '@thaddeus.run/authority';
import type { Identity } from '@thaddeus.run/identity';
import type {
  Cutover,
  FileRef,
  FileUpload,
  MigrationState,
  MigrationTarget,
  Progress,
  Report,
} from '@thaddeus.run/migrate';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';

// The client side of a hub's trusted routes: linking a machine key to a user,
// and moving a repository into an organization step by step. A hub is any
// service that speaks this protocol, such as ThadHub; nothing here is
// specific to one. Every request is signed by the machine's own key. There is
// no bearer secret: a credential token only works with a fresh proof from the
// key it was issued to, and each proof is bound to one exact request.
//
// The hub computes the same bytes in ee/hub/src/server/signed-request.ts and
// ee/hub/src/server/link.ts; change them together.

export const REQUEST_DOMAIN = 'thaddeus.hub.request.v1';
export const PREPARE_DOMAIN = 'thaddeus.hub.prepare.v1';
export const LINK_DOMAIN = 'thaddeus.hub.link.v1';

const encoder = new TextEncoder();

export type FetchLike = (request: Request) => Promise<Response>;

/** A refusal from a hub, with its stable code and HTTP status. */
export class HubRefusal extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HubRefusal';
    this.code = code;
    this.status = status;
  }
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/**
 * The digest a signed request's action carries: SHA-256 over the domain, the
 * method, the path with its query, and the hex SHA-256 of the body, as
 * base64url. Route: POST /api/trusted/:org/:repo/migrate/:step.
 */
export async function requestDigest(
  method: string,
  path: string,
  body: Uint8Array
): Promise<string> {
  const bodyHash = hex(await crypto.subtle.digest('SHA-256', body.slice()));
  const text = `${REQUEST_DOMAIN}\0${method.toUpperCase()}\0${path}\0${bodyHash}`;
  return base64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
  );
}

/**
 * What a machine signs to finish linking its key: the domain, the hub's
 * origin and the device code. Route: POST /api/hub/link/complete.
 */
export function linkChallenge(deviceCode: string, origin: string): Uint8Array {
  return encoder.encode(`${LINK_DOMAIN}\0${origin}\0${deviceCode}`);
}

/** Signs a domain-tagged body, as the prepare and link routes expect. */
export function signBody(
  key: Identity,
  domain: string,
  body: Uint8Array
): string {
  return base64url(
    key.sign(new Uint8Array([...encoder.encode(`${domain}\0`), ...body]))
  );
}

async function refusal(res: Response): Promise<HubRefusal> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as { error?: string; message?: string };
    return new HubRefusal(
      res.status,
      body.error ?? 'refused',
      body.message ?? body.error ?? text
    );
  } catch {
    return new HubRefusal(
      res.status,
      'refused',
      text !== '' ? text : res.statusText
    );
  }
}

export interface LinkStart {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verifyUrl: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export interface Linked {
  readonly email: string;
  readonly did: string;
  // The DID of the hub's trusted service, which every credential request
  // names.
  readonly service?: string;
}

const ALL_SCOPES: Scope[] = ['edit', 'execute', 'integrate', 'read', 'review'];

/** A machine's connection to one hub, signing with the machine's key. */
export class HubClient {
  readonly url: string;
  readonly key: Identity;
  readonly #fetch: FetchLike;

  constructor(
    url: string,
    key: Identity,
    fetchImpl: FetchLike = (r) => fetch(r)
  ) {
    this.url = url.replace(/\/+$/, '');
    this.key = key;
    this.#fetch = fetchImpl;
  }

  /** The origin the hub signs link challenges for. */
  get origin(): string {
    return new URL(this.url).origin;
  }

  async #post(
    path: string,
    body: Uint8Array,
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return this.#fetch(
      new Request(`${this.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', ...headers },
        body: body.slice(),
      })
    );
  }

  async #json<T>(path: string, value: unknown): Promise<T> {
    const res = await this.#post(path, encoder.encode(JSON.stringify(value)), {
      'content-type': 'application/json',
    });
    if (!res.ok) throw await refusal(res);
    return (await res.json()) as T;
  }

  /** Starts linking this machine's key. The user approves the user code. */
  async startLink(machine: string): Promise<LinkStart> {
    return this.#json('/api/hub/link/start', { did: this.key.did, machine });
  }

  /**
   * Finishes linking once the user approved. Returns null while the approval
   * is still pending.
   */
  async completeLink(deviceCode: string): Promise<Linked | null> {
    const signature = base64url(
      this.key.sign(linkChallenge(deviceCode, this.origin))
    );
    try {
      return await this.#json('/api/hub/link/complete', {
        deviceCode,
        did: this.key.did,
        signature,
      });
    } catch (error) {
      if (error instanceof HubRefusal && error.code === 'authorization_pending')
        return null;
      throw error;
    }
  }

  /**
   * Readies a migration into `org/repo`: the key must be linked to an admin of
   * the organization. Returns the DID of the service the consent must name.
   */
  async prepare(
    org: string,
    repo: string,
    source: { server: string; repo: string }
  ): Promise<string> {
    const body = encoder.encode(
      JSON.stringify({ did: this.key.did, org, repo, source, at: Date.now() })
    );
    const res = await this.#post(
      `/api/trusted/${org}/${repo}/migrate/prepare`,
      body,
      {
        'content-type': 'application/json',
        'x-thaddeus-signature': signBody(this.key, PREPARE_DOMAIN, body),
      }
    );
    if (!res.ok) throw await refusal(res);
    return (
      decodeRecord(new Uint8Array(await res.arrayBuffer())) as {
        service: string;
      }
    ).service;
  }

  /** A credential for this key with every scope over the repository. */
  async issue(
    org: string,
    repo: string,
    service: string,
    ttlMs?: number
  ): Promise<string> {
    const grants: Grant[] = [{ repo, scopes: ALL_SCOPES, paths: ['**'] }];
    const request: IssueRequest = {
      service,
      tenant: org,
      principal: this.key.did,
      subject: this.key.did,
      kind: 'human',
      grants,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    };
    const res = await this.#post(
      `/api/trusted/${org}/issue`,
      encodeRecord({ request, proof: proveIssue(this.key, request) })
    );
    if (!res.ok) throw await refusal(res);
    return (
      decodeRecord(new Uint8Array(await res.arrayBuffer())) as { token: string }
    ).token;
  }

  /** One signed migration step. */
  async step<T>(
    org: string,
    repo: string,
    token: string,
    step: string,
    scope: Scope,
    body: Uint8Array = new Uint8Array(),
    query: Record<string, string> = {}
  ): Promise<T> {
    const search = new URLSearchParams(query).toString();
    const path = `/api/trusted/${org}/${repo}/migrate/${step}${search === '' ? '' : `?${search}`}`;
    // The hub hashes the path and query exactly as it receives them.
    const url = new URL(`${this.url}${path}`);
    const action: Action = {
      scope,
      tenant: org,
      repo,
      paths: ['**'],
      digest: await requestDigest('POST', url.pathname + url.search, body),
    };
    const proof = proveAction(this.key, token, action);
    const res = await this.#post(path, body, {
      'x-thaddeus-token': token,
      'x-thaddeus-proof': base64url(encoder.encode(JSON.stringify(proof))),
    });
    if (!res.ok) throw await refusal(res);
    return decodeRecord(new Uint8Array(await res.arrayBuffer())) as T;
  }

  /** The steps of one migration into `org/repo` under one credential. */
  migration(
    org: string,
    repo: string,
    token: string,
    service: string
  ): HubMigration {
    return new HubMigration(this, org, repo, token, service);
  }
}

/** One migration into a hub repository, and the target transferTo fills. */
export class HubMigration implements MigrationTarget {
  readonly service: string;
  readonly #client: HubClient;
  readonly #org: string;
  readonly #repo: string;
  readonly #token: string;

  constructor(
    client: HubClient,
    org: string,
    repo: string,
    token: string,
    service: string
  ) {
    this.#client = client;
    this.#org = org;
    this.#repo = repo;
    this.#token = token;
    this.service = service;
  }

  #step<T>(
    step: string,
    scope: Scope,
    body?: Uint8Array,
    query?: Record<string, string>
  ): Promise<T> {
    return this.#client.step<T>(
      this.#org,
      this.#repo,
      this.#token,
      step,
      scope,
      body,
      query
    );
  }

  begin(consent: string, evidence: unknown): Promise<Progress> {
    return this.#step('begin', 'edit', encodeRecord({ consent, evidence }));
  }

  missing(): Promise<FileRef[]> {
    return this.#step('missing', 'edit');
  }

  put(file: FileUpload): Promise<'stored' | 'present'> {
    return this.#step('put', 'edit', file.bytes, {
      path: file.path,
      content: file.contentId,
    });
  }

  verify(): Promise<Report> {
    return this.#step('verify', 'read');
  }

  cutover(latest: unknown): Promise<Cutover> {
    return this.#step('cutover', 'integrate', encodeRecord({ latest }));
  }

  rollback(): Promise<MigrationState> {
    return this.#step('rollback', 'integrate');
  }

  status(): Promise<MigrationState | null> {
    return this.#step('status', 'read');
  }
}
