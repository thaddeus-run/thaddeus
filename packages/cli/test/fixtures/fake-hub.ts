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
  EVIDENCE_PART_BYTES,
  EVIDENCE_PART_RECORDS,
  type EvidenceRecord,
  type FileUpload,
  MigrationError,
  type MigrationState,
  Migrator,
  MISSING_LIMIT,
} from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';

export const EMAIL = 'alice@example.com';
const ALL_SCOPES: Scope[] = ['edit', 'execute', 'integrate', 'read', 'review'];
const STEPS: Record<string, Scope> = {
  open: 'edit',
  evidence: 'edit',
  finish: 'edit',
  missing: 'edit',
  upload: 'edit',
  patches: 'edit',
  verify: 'read',
  cutover: 'integrate',
  rollback: 'integrate',
  status: 'read',
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

const fromBase64url = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, 'base64url'));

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

const updateCli = (): Refusal =>
  new Refusal(
    426,
    'update_cli',
    'this organization needs a newer thaddeus CLI; update the CLI and run the command again'
  );

const refuse = (status: number, code: string, message: string): Response =>
  Response.json({ error: code, message }, { status });

function unframe(body: Uint8Array) {
  const malformed = (why: string): never => {
    throw new Refusal(400, 'malformed', `the body ${why}`);
  };
  if (body.byteLength < 4) malformed('has no header length');
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let offset = 4 + view.getUint32(0);
  if (offset > body.byteLength) malformed('ends inside its header');
  const header = decodeRecord(body.subarray(4, offset));
  return {
    header,
    take(length: unknown): Uint8Array {
      if (typeof length !== 'number' || !Number.isSafeInteger(length)) {
        return malformed('lists a non-integer length');
      }
      if (offset + length > body.byteLength) malformed('ends inside a segment');
      const segment = body.subarray(offset, offset + length);
      offset += length;
      return segment;
    },
    end() {
      if (offset !== body.byteLength) malformed('has trailing bytes');
    },
  };
}

function uploadFiles(body: Uint8Array): FileUpload[] {
  const { header, take, end } = unframe(body);
  const files = (
    header as { path: string; contentId: string; length: number }[]
  ).map((f) => ({
    path: f.path,
    contentId: f.contentId,
    bytes: take(f.length),
  }));
  end();
  return files;
}

function evidenceOf(body: Uint8Array): EvidenceRecord[] {
  const { header, take, end } = unframe(body);
  const entries = header as EvidenceRecord[];
  if (body.byteLength > EVIDENCE_PART_BYTES && entries.length !== 1) {
    throw new Refusal(413, 'too_large', 'evidence part too large');
  }
  if (entries.length > EVIDENCE_PART_RECORDS) {
    throw new Refusal(413, 'too_large', 'too many evidence records');
  }
  const records = entries.map((entry) => {
    if (entry.kind !== 'object') return entry;
    const object = entry.record as { ciphertext: unknown };
    return {
      ...entry,
      record: { ...object, ciphertext: take(object.ciphertext) },
    };
  });
  end();
  return records;
}

const record = (value: unknown): Response =>
  new Response(new Uint8Array(encodeRecord(value ?? null)), {
    headers: { 'content-type': 'application/json' },
  });

/** In-process hub speaking ThadHub machine routes over real Authority/KeyCustody/Migrator. */
export class FakeHub {
  readonly backend: MemoryBackend = new MemoryBackend();
  readonly signer: Identity = Identity.create();
  readonly admin: Identity = Identity.create();
  readonly rootBytes: Uint8Array = crypto.getRandomValues(new Uint8Array(32));
  authority!: Authority;
  migrator!: Migrator;
  readonly linked: Set<string> = new Set<string>();
  readonly machines: string[] = [];
  readonly prepared: { org: string; repo: string; source: unknown }[] = [];
  userCode = 'BCDF-GHJK';
  deviceCode: string = 'd'.repeat(40);
  pendingPolls = 1;
  expiresIn = 600;
  interval = 2;
  polls = 0;
  requests = 0;
  readonly steps: string[] = [];
  uploaded = 0;
  readonly evidenceRecords: number[] = [];
  missingLimit: number = MISSING_LIMIT;
  patchLimit: number = Number.POSITIVE_INFINITY;
  verifyLimit: number = Number.POSITIVE_INFINITY;
  dieAt: { step: string; after: number } | undefined;
  loseAnswerTo: string | undefined;
  updateCli = false;
  readonly paths: string[] = [];
  readonly named: { where: string; tenant: string }[] = [];
  readonly #tenants = new Map<string, string>();
  readonly #moved = new Map<string, string>();
  answerWith: { status: number; body: string } | undefined;

  static async open(): Promise<FakeHub> {
    const hub = new FakeHub();
    await hub.restart();
    return hub;
  }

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

  tenantOf(handle: string): string {
    let tenant = this.#tenants.get(handle);
    if (tenant === undefined) {
      tenant = `org-${hex(crypto.getRandomValues(new Uint8Array(18)).buffer)}`;
      this.#tenants.set(handle, tenant);
    }
    return tenant;
  }

  rename(from: string, to: string): void {
    this.#tenants.set(to, this.tenantOf(from));
    this.#tenants.delete(from);
    this.#moved.set(from, to);
  }

  #current(handle: string): string {
    const tenant = this.#tenants.get(handle);
    if (tenant === undefined) throw new Refusal(404, 'not_found', 'not found');
    return tenant;
  }

  status(org: string, repo: string): Promise<MigrationState | null> {
    return this.migrator.status(this.tenantOf(org), repo);
  }

  async read(
    who: Identity,
    org: string,
    repo: string,
    path: string
  ): Promise<string> {
    const tenant = this.tenantOf(org);
    const req: IssueRequest = {
      service: this.authority.did,
      tenant,
      principal: who.did,
      subject: who.did,
      kind: 'human',
      grants: [{ repo, scopes: ['read'], paths: ['**'] }],
    };
    const { token } = await this.authority.issue(req, proveIssue(who, req));
    const action: Action = { scope: 'read', tenant, repo, paths: ['**'] };
    const auth = await this.authority.authorize(
      token,
      action,
      proveAction(who, token, action)
    );
    return decoder.decode(await this.migrator.read(auth, 'main', path));
  }

  fetch: (request: Request) => Promise<Response> = async (request) => {
    this.requests += 1;
    const url = new URL(request.url);
    this.paths.push(url.pathname);
    const parts = url.pathname.split('/').filter((p) => p !== '');
    if (parts[4] === 'migrate' && parts[5] !== undefined) {
      const step = parts[5];
      const done = this.steps.filter((s) => s === step).length;
      if (this.dieAt?.step === step && done >= this.dieAt.after) {
        throw new TypeError('the hub went away');
      }
      if (step !== 'prepare') this.steps.push(step);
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
        if (this.answerWith !== undefined) {
          return new Response(this.answerWith.body, {
            status: this.answerWith.status,
          });
        }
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
          const answer = await this.#step(org, repo, step, url, body, request);
          if (this.loseAnswerTo === step)
            throw new TypeError('the hub went away');
          return record(answer);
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
    if ((await this.migrator.status(tenant, repo))?.state === 'cutover') {
      throw new Refusal(409, 'exists', `${org}/${repo} is already in ThadHub`);
    }
    this.named.push({ where: 'prepare', tenant: parsed.tenant });
    this.prepared.push({ org, repo, source: parsed.source });
    await this.grant(org, repo, parsed.did);
    return { service: this.authority.did };
  }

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
    const path = url.pathname + url.search;
    const action: Action = {
      scope,
      tenant,
      repo,
      paths: ['**'],
      digest: await requestDigest('POST', path, body),
    };
    const authorization = await this.authority.authorize(token, action, proof);
    this.named.push({ where: step, tenant });
    const limit = url.searchParams.get('limit');
    const m = this.migrator;
    switch (step) {
      case 'open': {
        const { consent } = decodeRecord(body) as { consent: string };
        this.named.push({
          where: 'consent',
          tenant: decodeConsent(consent).tenant,
        });
        return m.openEvidence(authorization, consent);
      }
      case 'evidence': {
        const records = evidenceOf(body);
        this.evidenceRecords.push(records.length);
        return m.addEvidence(authorization, records);
      }
      case 'finish':
        return m.finishEvidence(authorization);
      case 'missing': {
        const most = Math.min(
          limit === null ? MISSING_LIMIT : Number(limit),
          this.missingLimit
        );
        const files = await m.missing(authorization, most + 1);
        return { files: files.slice(0, most), more: files.length > most };
      }
      case 'upload': {
        const files = uploadFiles(body);
        const outcome = await m.putMany(authorization, files);
        this.uploaded += files.length;
        return outcome;
      }
      case 'patches': {
        const { read } = decodeRecord(body) as {
          read: { action: Action; proof: Proof };
        };
        const readAction: Action = {
          scope: 'read',
          tenant,
          repo,
          paths: ['**'],
          digest: await requestDigest('POST', path, new Uint8Array()),
        };
        if (read.action.digest !== readAction.digest) {
          throw new Refusal(403, 'scope_denied', 'read proof mismatch');
        }
        const reader = await this.authority.authorize(
          token,
          readAction,
          read.proof
        );
        return m.patches(
          reader,
          authorization,
          Math.min(Number(limit), this.patchLimit)
        );
      }
      case 'verify':
        return m.verifyNext(
          authorization,
          Math.min(Number(limit), this.verifyLimit)
        );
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
