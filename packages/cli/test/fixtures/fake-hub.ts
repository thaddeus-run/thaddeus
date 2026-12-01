import {
  type Action,
  Authority,
  AuthorityError,
  type Grant,
  type IssueRequest,
  KeyCustody,
  LocalRootKey,
  type PolicyChange,
  type PolicyMember,
  type Proof,
  proveAction,
  proveChangePolicy,
  proveIssue,
  type Scope,
} from '@thaddeus.run/authority';
import { Identity, PublicIdentity } from '@thaddeus.run/identity';
import type { HeadRecord } from '@thaddeus.run/log';
import {
  decodeConsent,
  type Evidence,
  MigrationError,
  type MigrationState,
  Migrator,
} from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';

// A fake hub for `thaddeus hub` tests: the real Authority, KeyCustody and
// Migrator over a MemoryBackend behind the same machine routes ThadHub
// serves, so no ThadHub code enters this Apache-2.0 package. Its `fetch`
// takes a Request, so it runs in-process as the CLI's injected fetch or
// behind Bun.serve. As on ThadHub, an organization's tenant ID is not its
// handle, so a CLI that names one where the other belongs fails here.

/** The account email every link approves into. */
export const EMAIL = 'alice@example.com';
const ALL_SCOPES: Scope[] = ['edit', 'execute', 'integrate', 'read', 'review'];
const STEPS: Record<string, Scope> = {
  begin: 'edit',
  missing: 'edit',
  put: 'edit',
  verify: 'read',
  cutover: 'integrate',
  rollback: 'integrate',
  status: 'read',
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// The wire bytes, written out again here rather than imported from
// src/hub-client.ts, so a change on one side alone fails these tests.
function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function fromBase64url(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64url'));
}

async function requestDigest(
  method: string,
  path: string,
  body: Uint8Array
): Promise<string> {
  const bodyHash = hex(await crypto.subtle.digest('SHA-256', body.slice()));
  const text = `thaddeus.hub.request.v1\0${method}\0${path}\0${bodyHash}`;
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Buffer.from(digest).toString('base64url');
}

function verifies(
  did: string,
  message: Uint8Array,
  signature: string | null
): boolean {
  if (signature === null) return false;
  try {
    return PublicIdentity.fromDid(did).verify(
      message,
      fromBase64url(signature)
    );
  } catch {
    return false;
  }
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

// ThadHub's answer to a CLI that signs an organization's handle as its
// tenant.
function updateCli(): Refusal {
  return new Refusal(
    426,
    'update_cli',
    'this organization needs a newer thaddeus CLI; update the CLI and run the command again'
  );
}

function refuse(status: number, code: string, message: string): Response {
  return Response.json({ error: code, message }, { status });
}

// Trusted routes answer in store records: JSON that keeps byte arrays.
function record(value: unknown): Response {
  return new Response(new Uint8Array(encodeRecord(value ?? null)), {
    headers: { 'content-type': 'application/json' },
  });
}

/** A hub that speaks ThadHub's machine routes over a real trusted service. */
export class FakeHub {
  readonly backend: MemoryBackend = new MemoryBackend();
  readonly signer: Identity = Identity.create();
  // The web key that signs policy changes, as a ThadHub admin's would.
  readonly admin: Identity = Identity.create();
  readonly rootBytes: Uint8Array = crypto.getRandomValues(new Uint8Array(32));
  authority!: Authority;
  migrator!: Migrator;
  readonly linked: Set<string> = new Set<string>();
  readonly machines: string[] = [];
  readonly prepared: { org: string; repo: string; source: unknown }[] = [];
  userCode = 'BCDF-GHJK';
  deviceCode: string = 'd'.repeat(40);
  // How many polls answer authorization_pending before the user approves.
  pendingPolls = 1;
  expiresIn = 600;
  interval = 2;
  polls = 0;
  requests = 0;
  puts = 0;
  // After this many puts, every put fails as if the hub went away.
  dieAfterPuts: number | undefined;
  // When set, prepare and issue answer 426 update_cli, as ThadHub does for a
  // CLI older than an organization needs.
  updateCli = false;
  // The path of every request, in order.
  readonly paths: string[] = [];
  // Each tenant the CLI named and where: `prepare`, `issue`, `consent`, or a
  // step such as `put`. A step's tenant is the one its proof verified for.
  readonly named: { where: string; tenant: string }[] = [];
  // Each organization's tenant ID by its current handle.
  readonly #tenants = new Map<string, string>();
  // Each old handle and the handle it is now.
  readonly #moved = new Map<string, string>();

  static async open(): Promise<FakeHub> {
    const hub = new FakeHub();
    await hub.restart();
    return hub;
  }

  // Opens the service again over the same storage, as a restarted hub would.
  async restart(): Promise<void> {
    this.authority = await Authority.open({
      backend: this.backend,
      signer: this.signer,
    });
    const custody = new KeyCustody({
      authority: this.authority,
      backend: this.backend,
      root: LocalRootKey.fromBytes(this.rootBytes),
    });
    this.migrator = new Migrator({
      authority: this.authority,
      custody,
      backend: this.backend,
    });
  }

  /**
   * The tenant ID of the organization with this handle, drawn on first use as
   * ThadHub draws one for a new organization: `org-` and 36 hex characters,
   * never equal to a handle.
   */
  tenantOf(handle: string): string {
    let tenant = this.#tenants.get(handle);
    if (tenant === undefined) {
      tenant = `org-${hex(crypto.getRandomValues(new Uint8Array(18)).buffer)}`;
      this.#tenants.set(handle, tenant);
    }
    return tenant;
  }

  /** Gives an organization a new handle. The old one resolves to it. */
  rename(from: string, to: string): void {
    this.#tenants.set(to, this.tenantOf(from));
    this.#tenants.delete(from);
    this.#moved.set(from, to);
  }

  // The tenant ID behind a handle in a request path. A handle that is not
  // current, such as one that moved, names nothing.
  #current(handle: string): string {
    const tenant = this.#tenants.get(handle);
    if (tenant === undefined) throw new Refusal(404, 'not_found', 'not found');
    return tenant;
  }

  status(org: string, repo: string): Promise<MigrationState | null> {
    return this.migrator.status(this.tenantOf(org), repo);
  }

  // Reads one file of a cut-over repository the way the owner could.
  async read(
    who: Identity,
    org: string,
    repo: string,
    path: string
  ): Promise<string> {
    const tenant = this.tenantOf(org);
    const request: IssueRequest = {
      service: this.authority.did,
      tenant,
      principal: who.did,
      subject: who.did,
      kind: 'human',
      grants: [{ repo, scopes: ['read'], paths: ['**'] }],
    };
    const { token } = await this.authority.issue(
      request,
      proveIssue(who, request)
    );
    const action: Action = { scope: 'read', tenant, repo, paths: ['**'] };
    const authorization = await this.authority.authorize(
      token,
      action,
      proveAction(who, token, action)
    );
    return decoder.decode(
      await this.migrator.read(authorization, 'main', path)
    );
  }

  fetch: (request: Request) => Promise<Response> = async (request) => {
    this.requests += 1;
    const url = new URL(request.url);
    this.paths.push(url.pathname);
    const parts = url.pathname.split('/').filter((p) => p !== '');
    if (
      parts[4] === 'migrate' &&
      parts[5] === 'put' &&
      this.dieAfterPuts !== undefined &&
      this.puts >= this.dieAfterPuts
    ) {
      throw new TypeError('the hub went away');
    }
    const body = new Uint8Array(await request.arrayBuffer());
    try {
      if (url.pathname === '/api/hub/link/start') {
        return Response.json(
          this.#start(JSON.parse(decoder.decode(body)), url.origin)
        );
      }
      if (url.pathname === '/api/hub/link/complete') {
        return Response.json(
          this.#complete(JSON.parse(decoder.decode(body)), url.origin)
        );
      }
      const [api, trusted, org = '', repo = '', migrate, step = ''] = parts;
      if (api === 'api' && trusted === 'trusted') {
        if (parts.length === 4 && repo === 'resolve') {
          return record(this.#resolve(org, body, request));
        }
        if (parts.length === 4 && repo === 'issue') {
          return record(await this.#issue(org, body));
        }
        if (parts.length === 6 && migrate === 'migrate') {
          if (step === 'prepare') {
            return record(await this.#prepare(org, repo, body, request));
          }
          return record(await this.#step(org, repo, step, url, body, request));
        }
      }
      return refuse(404, 'not_found', 'not found');
    } catch (error) {
      if (error instanceof Refusal) {
        return refuse(error.status, error.code, error.message);
      }
      if (error instanceof MigrationError || error instanceof AuthorityError) {
        return refuse(
          error.code === 'wrong_state' ? 409 : 403,
          error.code,
          error.message
        );
      }
      throw error;
    }
  };

  #start(body: { did: string; machine: string }, origin: string) {
    this.machines.push(body.machine);
    return {
      deviceCode: this.deviceCode,
      userCode: this.userCode,
      verifyUrl: `${origin}/link?code=${this.userCode}`,
      expiresIn: this.expiresIn,
      interval: this.interval,
    };
  }

  #complete(
    body: { deviceCode: string; did: string; signature: string },
    origin: string
  ) {
    this.polls += 1;
    const challenge = encoder.encode(
      `thaddeus.hub.link.v1\0${origin}\0${body.deviceCode}`
    );
    if (
      body.deviceCode !== this.deviceCode ||
      !verifies(body.did, challenge, body.signature)
    ) {
      throw new Refusal(400, 'invalid_grant', 'the signature does not match');
    }
    if (this.polls <= this.pendingPolls) {
      throw new Refusal(400, 'authorization_pending', 'not approved yet');
    }
    this.linked.add(body.did);
    return { email: EMAIL, did: body.did, service: this.authority.did };
  }

  // The tenant ID and current handle behind a handle, for a linked key. An
  // old handle answers with the handle it moved to.
  #resolve(org: string, body: Uint8Array, req: Request) {
    const parsed = JSON.parse(decoder.decode(body)) as {
      did: string;
      org: string;
    };
    if (parsed.org !== org) {
      throw new Refusal(400, 'malformed', 'the body names another handle');
    }
    const signed = new Uint8Array([
      ...encoder.encode('thaddeus.hub.resolve.v1\0'),
      ...body,
    ]);
    if (
      !verifies(parsed.did, signed, req.headers.get('x-thaddeus-signature'))
    ) {
      throw new Refusal(403, 'bad_proof', 'the signature does not match');
    }
    if (!this.linked.has(parsed.did)) {
      throw new Refusal(403, 'not_linked', 'this key is not linked to a user');
    }
    const handle = this.#moved.get(org) ?? org;
    return { tenant: this.tenantOf(handle), handle };
  }

  // Gives the linked key an admin seat and every scope over the repository,
  // creating the organization's tenant on first use. The body must name the
  // organization's tenant ID; a CLI too old to send one is told to update.
  async #prepare(org: string, repo: string, body: Uint8Array, req: Request) {
    if (this.updateCli) throw updateCli();
    const tenant = this.#current(org);
    const parsed = JSON.parse(decoder.decode(body)) as {
      did: string;
      org: string;
      tenant?: string;
      repo: string;
      source: unknown;
    };
    if (parsed.org !== org || parsed.repo !== repo) {
      throw new Refusal(400, 'malformed', 'the body names another repository');
    }
    const signed = new Uint8Array([
      ...encoder.encode('thaddeus.hub.prepare.v1\0'),
      ...body,
    ]);
    if (
      !verifies(parsed.did, signed, req.headers.get('x-thaddeus-signature'))
    ) {
      throw new Refusal(403, 'bad_proof', 'the signature does not match');
    }
    if (!this.linked.has(parsed.did)) {
      throw new Refusal(403, 'not_linked', 'this key is not linked to a user');
    }
    if (parsed.tenant === undefined) throw updateCli();
    if (parsed.tenant !== tenant) {
      throw new Refusal(400, 'malformed', 'the body names another tenant');
    }
    this.named.push({ where: 'prepare', tenant: parsed.tenant });
    this.prepared.push({ org, repo, source: parsed.source });
    await this.grant(org, repo, parsed.did);
    return { service: this.authority.did };
  }

  /**
   * Makes `did` an admin of `org` holding every scope over `repo`, creating
   * the organization's tenant on first use. Prepare does this for the key
   * that asks.
   */
  async grant(org: string, repo: string, did: string): Promise<void> {
    const tenant = this.tenantOf(org);
    const full: Grant = { repo, scopes: ALL_SCOPES, paths: ['**'] };
    let current;
    try {
      current = this.authority.policy(tenant);
    } catch {
      await this.authority.createTenant(tenant, {
        admins: [this.admin.did, did],
        members: [{ subject: did, kind: 'human', grants: [full] }],
      });
      return;
    }
    const mine = current.members.find((m) => m.subject === did);
    const member: PolicyMember = {
      subject: did,
      kind: 'human',
      grants: [...(mine?.grants ?? []).filter((g) => g.repo !== repo), full],
    };
    const change: PolicyChange = {
      service: this.authority.did,
      tenant,
      admin: this.admin.did,
      expectedVersion: current.version,
      policy: {
        admins: [...new Set([...current.admins, did])],
        members: [...current.members.filter((m) => m.subject !== did), member],
      },
    };
    await this.authority.changePolicy(
      change,
      proveChangePolicy(this.admin, change)
    );
  }

  // A credential for a signed issue request. A request that names the
  // handle as the tenant comes from a CLI too old for tenant IDs.
  async #issue(org: string, body: Uint8Array) {
    if (this.updateCli) throw updateCli();
    this.#current(org);
    const { request, proof } = decodeRecord(body) as {
      request: IssueRequest;
      proof: Proof;
    };
    if (request.tenant === org) throw updateCli();
    this.named.push({ where: 'issue', tenant: request.tenant });
    const issued = await this.authority.issue(request, proof);
    return { token: issued.token, expiresAt: issued.claims.expiresAt };
  }

  // One signed migration step: the action carries the digest of exactly this
  // request, and the authority checks the proof against it.
  async #step(
    org: string,
    repo: string,
    step: string,
    url: URL,
    body: Uint8Array,
    req: Request
  ): Promise<unknown> {
    const scope = STEPS[step];
    if (scope === undefined) throw new Refusal(404, 'not_found', 'not found');
    const tenant = this.#current(org);
    const token = req.headers.get('x-thaddeus-token');
    const proofText = req.headers.get('x-thaddeus-proof');
    if (token === null || proofText === null) {
      throw new Refusal(401, 'unsigned', 'this route needs a signed request');
    }
    const proof = JSON.parse(decoder.decode(fromBase64url(proofText))) as Proof;
    const action: Action = {
      scope,
      tenant,
      repo,
      paths: ['**'],
      digest: await requestDigest('POST', url.pathname + url.search, body),
    };
    const authorization = await this.authority.authorize(token, action, proof);
    this.named.push({ where: step, tenant });
    const m = this.migrator;
    switch (step) {
      case 'begin': {
        const { consent, evidence } = decodeRecord(body) as {
          consent: string;
          evidence: Evidence;
        };
        this.named.push({
          where: 'consent',
          tenant: decodeConsent(consent).tenant,
        });
        return m.begin(authorization, consent, evidence);
      }
      case 'missing':
        return m.missing(authorization);
      case 'put': {
        const outcome = await m.put(authorization, {
          path: url.searchParams.get('path') ?? '',
          contentId: url.searchParams.get('content') ?? '',
          bytes: body,
        });
        this.puts += 1;
        return outcome;
      }
      case 'verify':
        return m.verify(authorization);
      case 'cutover': {
        const { latest } = decodeRecord(body) as { latest: HeadRecord[] };
        return m.cutover(authorization, latest);
      }
      case 'rollback':
        return m.rollback(authorization);
      default:
        return m.status(tenant, repo);
    }
  }
}
