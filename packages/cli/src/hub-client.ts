import {
  type Action,
  type Grant,
  type IssueRequest,
  type Proof,
  proveAction,
  proveIssue,
  type Scope,
} from '@thaddeus.run/authority';
import type { Identity } from '@thaddeus.run/identity';
import {
  type Cutover,
  EVIDENCE_PART_BYTES,
  EVIDENCE_PART_RECORDS,
  type EvidenceProgress,
  type EvidenceRecord,
  type FileRef,
  type FileUpload,
  type MigrationState,
  type MigrationTarget,
  type PatchProgress,
  type Progress,
  type Report,
  VERIFY_FILES,
  type VerifyProgress,
} from '@thaddeus.run/migrate';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';

// The client side of a hub's trusted routes: linking a machine key to a user,
// learning the tenant ID behind an organization's handle, and moving a
// repository into an organization step by step. A hub is any service that
// speaks this protocol, such as ThadHub; nothing here is specific to one.
// Every request is signed by the machine's own key. There is no bearer
// secret: a credential token only works with a fresh proof from the key it
// was issued to, and each proof is bound to one exact request.
//
// An organization has two names. Its handle is in every URL and can change.
// Its tenant ID never changes, and it is what the CLI signs: in the issue
// request, in every step's action and in the owner's consent. Resolve turns
// the handle the user typed into both.
//
// The routes, all POST:
//   /api/hub/link/start and /api/hub/link/complete   link this machine's key
//   /api/trusted/:org/resolve                        the tenant ID and handle
//   /api/trusted/:org/:repo/migrate/prepare          ready a migration
//   /api/trusted/:org/issue                          a credential
//   /api/trusted/:org/:repo/migrate/:step            one signed step
// where :org is the organization's current handle.
//
// The hub computes the same bytes in ee/hub/src/server/signed-request.ts and
// ee/hub/src/server/link.ts; change them together.

export const REQUEST_DOMAIN = 'thaddeus.hub.request.v1';
export const PREPARE_DOMAIN = 'thaddeus.hub.prepare.v1';
export const RESOLVE_DOMAIN = 'thaddeus.hub.resolve.v1';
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

/** Signs a domain-tagged body, as the resolve and prepare routes expect. */
export function signBody(
  key: Identity,
  domain: string,
  body: Uint8Array
): string {
  return base64url(
    key.sign(new Uint8Array([...encoder.encode(`${domain}\0`), ...body]))
  );
}

// A non-empty string, or undefined for anything else.
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// The fields of a JSON object, or none for anything else.
function fields(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * A refusal from an error response of any shape. The hub answers
 * `{ error, message }` with string fields; a proxy in front of it may nest
 * an object under `error`, such as `{ _tag, message }`. The code and
 * message come from whichever string fields there are, and otherwise the
 * code is `refused` and the message the raw body.
 */
async function refusal(res: Response): Promise<HubRefusal> {
  const raw = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const body = fields(parsed);
  const inner = fields(body.error);
  const code =
    text(body.error) ?? text(inner._tag) ?? text(inner.code) ?? text(body._tag);
  const message =
    text(body.message) ??
    text(inner.message) ??
    text(body.error) ??
    text(raw) ??
    res.statusText;
  return new HubRefusal(res.status, code ?? 'refused', message);
}

/**
 * Frames a header and the byte segments that follow it as one request body:
 * a 4-byte big-endian header length, the header as a store record, then the
 * segments back to back. Upload and evidence bodies use it, so file and
 * ciphertext bytes travel raw instead of as base64 inside JSON. The hub reads
 * it in ee/hub/src/trusted/tenant-object.ts (unframe); change both together.
 */
function frame(header: unknown, segments: readonly Uint8Array[]): Uint8Array {
  const head = encodeRecord(header);
  let size = 4 + head.byteLength;
  for (const segment of segments) size += segment.byteLength;
  const body = new Uint8Array(size);
  new DataView(body.buffer).setUint32(0, head.byteLength);
  body.set(head, 4);
  let offset = 4 + head.byteLength;
  for (const segment of segments) {
    body.set(segment, offset);
    offset += segment.byteLength;
  }
  return body;
}

/**
 * An upload body: the header lists `{ path, contentId, length }` for each
 * file, and the files' bytes follow in that order.
 */
export function uploadBody(files: readonly FileUpload[]): Uint8Array {
  return frame(
    files.map((f) => ({
      path: f.path,
      contentId: f.contentId,
      length: f.bytes.byteLength,
    })),
    files.map((f) => f.bytes)
  );
}

// An evidence record as an evidence part's header lists it, with an
// encrypted object's ciphertext replaced by its length, and the ciphertext
// that follows the header for it; null for any other record.
function framedRecord(record: EvidenceRecord): {
  entry: EvidenceRecord;
  bytes: Uint8Array | null;
} {
  const object = record.record as { ciphertext?: unknown } | null;
  if (record.kind !== 'object' || !(object?.ciphertext instanceof Uint8Array)) {
    return { entry: record, bytes: null };
  }
  return {
    entry: {
      ...record,
      record: { ...object, ciphertext: object.ciphertext.byteLength },
    },
    bytes: object.ciphertext,
  };
}

/**
 * The bytes `record` adds to an evidence part: its header entry and its
 * ciphertext. A part holds at most EVIDENCE_PART_BYTES unless it holds one
 * record, so a record larger than that goes in a part of its own.
 */
export function evidenceSize(record: EvidenceRecord): number {
  const { entry, bytes } = framedRecord(record);
  return encodeRecord(entry).byteLength + (bytes?.byteLength ?? 0);
}

/**
 * Splits evidence records into parts, in order, of at most `partBytes`
 * bytes once framed by `evidenceBody` and at most `partRecords` records,
 * since the hub checks every record of a part in one request. A record
 * larger than `partBytes`, such as a large file's encrypted object, goes
 * in a part of its own, which the hub takes up to its upload limit.
 */
export function evidenceParts(
  records: readonly EvidenceRecord[],
  partBytes: number = EVIDENCE_PART_BYTES,
  partRecords: number = EVIDENCE_PART_RECORDS
): EvidenceRecord[][] {
  // Each header entry encoded alone carries the record wrapper, which is
  // more than the comma it costs in a list; the frame's length and the
  // list's own wrapper fit in 64.
  const budget = partBytes - 64;
  const parts: EvidenceRecord[][] = [];
  let part: EvidenceRecord[] = [];
  let bytes = 0;
  for (const record of records) {
    const size = evidenceSize(record);
    if (
      part.length > 0 &&
      (bytes + size > budget || part.length >= partRecords)
    ) {
      parts.push(part);
      part = [];
      bytes = 0;
    }
    part.push(record);
    bytes += size;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

/**
 * An evidence part body: the header lists the records, each encrypted
 * object's ciphertext replaced by its length, and the ciphertexts follow in
 * that order.
 */
export function evidenceBody(records: readonly EvidenceRecord[]): Uint8Array {
  const framed = records.map(framedRecord);
  return frame(
    framed.map((f) => f.entry),
    framed.flatMap((f) => (f.bytes === null ? [] : [f.bytes]))
  );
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

/**
 * One repository of an organization on a hub. `org` is the organization's
 * current handle, which goes in URL paths. `tenant` is its tenant ID, which
 * goes in everything signed. Both come from `HubClient.resolve`.
 */
export interface HubTarget {
  readonly org: string;
  readonly tenant: string;
  readonly repo: string;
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
   * The tenant ID of the organization with the handle `org`, and the handle
   * it has now, which differs when `org` is one it used to have. The key must
   * be linked to a member of the organization.
   */
  async resolve(org: string): Promise<{ tenant: string; handle: string }> {
    const body = encoder.encode(
      JSON.stringify({ did: this.key.did, org, at: Date.now() })
    );
    const res = await this.#post(`/api/trusted/${org}/resolve`, body, {
      'content-type': 'application/json',
      'x-thaddeus-signature': signBody(this.key, RESOLVE_DOMAIN, body),
    });
    if (!res.ok) throw await refusal(res);
    const answer = decodeRecord(new Uint8Array(await res.arrayBuffer())) as {
      tenant?: unknown;
      handle?: unknown;
    } | null;
    if (
      typeof answer?.tenant !== 'string' ||
      typeof answer.handle !== 'string'
    ) {
      throw new Error('the hub answered resolve without a tenant and handle');
    }
    return { tenant: answer.tenant, handle: answer.handle };
  }

  /**
   * Readies a migration into the target: the key must be linked to an admin
   * of the organization. Returns the DID of the service the consent must
   * name.
   */
  async prepare(
    target: HubTarget,
    source: { server: string; repo: string }
  ): Promise<string> {
    const { org, tenant, repo } = target;
    const body = encoder.encode(
      JSON.stringify({
        did: this.key.did,
        org,
        tenant,
        repo,
        source,
        at: Date.now(),
      })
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
    target: HubTarget,
    service: string,
    ttlMs?: number
  ): Promise<string> {
    const { org, tenant, repo } = target;
    const grants: Grant[] = [{ repo, scopes: ALL_SCOPES, paths: ['**'] }];
    const request: IssueRequest = {
      service,
      tenant,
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

  // The path of one migration step, with its query. The path names the
  // organization by handle.
  #stepPath(
    target: HubTarget,
    step: string,
    query: Record<string, string>
  ): string {
    const search = new URLSearchParams(query).toString();
    return `/api/trusted/${target.org}/${target.repo}/migrate/${step}${search === '' ? '' : `?${search}`}`;
  }

  /**
   * A single-use proof for `scope` over the whole repository, bound to one
   * migration step request with `body` and `query`. The action names the
   * organization by tenant ID.
   */
  async prove(
    target: HubTarget,
    token: string,
    step: string,
    scope: Scope,
    body: Uint8Array = new Uint8Array(),
    query: Record<string, string> = {}
  ): Promise<{ action: Action; proof: Proof }> {
    const { tenant, repo } = target;
    // The hub hashes the path and query exactly as it receives them.
    const url = new URL(`${this.url}${this.#stepPath(target, step, query)}`);
    const action: Action = {
      scope,
      tenant,
      repo,
      paths: ['**'],
      digest: await requestDigest('POST', url.pathname + url.search, body),
    };
    return { action, proof: proveAction(this.key, token, action) };
  }

  /** One signed migration step. */
  async step<T>(
    target: HubTarget,
    token: string,
    step: string,
    scope: Scope,
    body: Uint8Array = new Uint8Array(),
    query: Record<string, string> = {}
  ): Promise<T> {
    const { proof } = await this.prove(target, token, step, scope, body, query);
    const res = await this.#post(this.#stepPath(target, step, query), body, {
      'x-thaddeus-token': token,
      'x-thaddeus-proof': base64url(encoder.encode(JSON.stringify(proof))),
    });
    if (!res.ok) throw await refusal(res);
    return decodeRecord(new Uint8Array(await res.arrayBuffer())) as T;
  }

  /** The steps of one migration into the target under one credential. */
  migration(target: HubTarget, token: string, service: string): HubMigration {
    return new HubMigration(this, target, token, service);
  }
}

/** One migration into a hub repository, and the target transferTo fills. */
export class HubMigration implements MigrationTarget {
  readonly service: string;
  readonly #client: HubClient;
  readonly #target: HubTarget;
  readonly #token: string;

  constructor(
    client: HubClient,
    target: HubTarget,
    token: string,
    service: string
  ) {
    this.#client = client;
    this.#target = target;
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
      this.#target,
      this.#token,
      step,
      scope,
      body,
      query
    );
  }

  /** Accepts the owner's consent and starts receiving its evidence. */
  open(consent: string): Promise<EvidenceProgress> {
    return this.#step('open', 'edit', encodeRecord({ consent }));
  }

  /**
   * Sends one part of the evidence, framed by `evidenceBody`. The hub
   * refuses a part over EVIDENCE_PART_BYTES unless it holds one record, and
   * a part of more than EVIDENCE_PART_RECORDS records.
   */
  evidence(records: readonly EvidenceRecord[]): Promise<EvidenceProgress> {
    return this.#step('evidence', 'edit', evidenceBody(records));
  }

  /** Checks the evidence as a whole once every part is in. */
  finish(): Promise<Progress> {
    return this.#step('finish', 'edit');
  }

  /**
   * Files the hub still lacks, sorted: at most MISSING_LIMIT, or `limit`
   * when it is lower, and whether more remain after them.
   */
  missingPage(limit?: number): Promise<{ files: FileRef[]; more: boolean }> {
    return this.#step(
      'missing',
      'edit',
      undefined,
      limit === undefined ? {} : { limit: String(limit) }
    );
  }

  /** The files of `missingPage`. */
  async missing(limit?: number): Promise<FileRef[]> {
    return (await this.missingPage(limit)).files;
  }

  /** Uploads a batch of decrypted files, framed by `uploadBody`. */
  putMany(
    files: readonly FileUpload[]
  ): Promise<{ stored: number; present: number }> {
    return this.#step('upload', 'edit', uploadBody(files));
  }

  /**
   * Builds up to `limit` more patches. The hub opens files with read and
   * seals patches with edit, so beside the request's edit proof the body
   * carries a read proof for the same request. Its digest covers the method,
   * path and query over an empty body, since the body holds the proof.
   */
  async patches(limit: number): Promise<PatchProgress> {
    const query = { limit: String(limit) };
    const read = await this.#client.prove(
      this.#target,
      this.#token,
      'patches',
      'read',
      new Uint8Array(),
      query
    );
    return this.#step('patches', 'edit', encodeRecord({ read }), query);
  }

  /** Verifies up to `limit` more files; the last slice answers the report. */
  verifyNext(limit: number): Promise<VerifyProgress> {
    return this.#step('verify', 'read', undefined, { limit: String(limit) });
  }

  /** Runs verifyNext to the end and returns the report. */
  async verify(): Promise<Report> {
    for (;;) {
      const progress = await this.verifyNext(VERIFY_FILES);
      if (progress.done) return progress.report;
    }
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
