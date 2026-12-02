import {
  type Action,
  Authority,
  AuthorityError,
  type Authorization,
  type Issued,
  type IssueRequest,
  KeyCustody,
  type PolicyBody,
  type PolicyChange,
  type Proof,
  type RevokeRequest,
  type Scope,
  type TenantPolicy,
} from '@thaddeus.run/authority';
import { ready } from '@thaddeus.run/identity';
import type { HeadRecord } from '@thaddeus.run/log';
import {
  type Cutover,
  type Entry,
  EVIDENCE_PART_BYTES,
  EVIDENCE_PART_RECORDS,
  type EvidenceProgress,
  type EvidenceRecord,
  type FileRef,
  type FileUpload,
  type MigratedVersion,
  type MigrationState,
  Migrator,
  MISSING_LIMIT,
  type PatchProgress,
  type Progress,
  type Snapshot,
  type StoredFilePatch,
  type VerifyProgress,
  type VersionChanges,
} from '@thaddeus.run/migrate';
import { decodeRecord } from '@thaddeus.run/store';
import { DurableObject } from 'cloudflare:workers';

import type { HubEnv } from '../env';
import { type Outcome, PUT_LIMIT, type Signed, TrustedError } from './client';
import { DurableBackend } from './durable-backend';
import { rootKey, serviceSigner } from './keys';

// One request to the backend, sent by the /__test/backend hook. Values travel
// as base64, or as `fill` to have the object generate `size` bytes itself so
// a test can store a large value without sending it.
export interface BackendProbe {
  readonly op:
    | 'put'
    | 'putIfAbsent'
    | 'get'
    | 'list'
    | 'delete'
    | 'consumeNonce'
    | 'racePutIfAbsent'
    | 'inspect'
    | 'find'
    | 'objects';
  readonly key?: string;
  readonly value?: string;
  readonly fill?: { readonly size: number; readonly seed: number };
  readonly prefix?: string;
  readonly count?: number;
  // For `find`: byte strings, as base64, to look for in everything stored.
  readonly needles?: readonly string[];
  readonly nonce?: {
    readonly key: string;
    readonly expiresAt: number;
    readonly now: number;
    readonly capacity: number;
  };
}

interface Service {
  readonly backend: DurableBackend;
  readonly authority: Authority;
  readonly custody: KeyCustody;
  readonly migrator: Migrator;
}

// The scope each migration step needs, over the whole repository. The
// patches step also needs a read authorization, which its request carries
// beside this one.
const STEP_SCOPE: Record<string, Scope> = {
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

/**
 * The second proof a patches request carries: a read action over the whole
 * repository, for the same request and the same credential as its edit
 * proof, signed by the same key.
 */
export interface ReadProof {
  readonly action: Action;
  readonly proof: Proof;
}

/**
 * One answer to `missing`: at most MISSING_LIMIT files, and whether more
 * are missing after them.
 */
export interface MissingPage {
  readonly files: FileRef[];
  readonly more: boolean;
}

/**
 * One trusted-service tenant: the authority, key custody and storage for one
 * organization. Cloudflare runs exactly one instance of this object per name
 * at a time, which the authority's in-memory per-tenant lock requires, and
 * keeps its SQLite storage across restarts and evictions.
 *
 * The Worker never holds a credential's authorization or a data key. It sends
 * a signed request, and everything that checks or uses it happens in here.
 */
/** The most file bytes one readAt answers with. */
export const READ_AT_BUDGET = 8 * 1024 * 1024;

export class TenantObject extends DurableObject<HubEnv> {
  readonly #tenant: string;
  #service: Service | undefined;
  // Added to the clock by the /__test/ clock hook. Always 0 otherwise.
  #clockOffset = 0;
  // A method the /__test/ fail hook makes throw once, to test recovery,
  // after letting `after` calls of it through.
  #failNext: { method: string; after: number } | undefined;

  constructor(ctx: DurableObjectState, env: HubEnv) {
    super(ctx, env);
    // Every method needs the tenant's name, which only a stub made from the
    // name carries. Cloudflare's Data Studio opens an object by its ID to run
    // SQL on its storage and calls no method, so an unnamed object still
    // starts; it never opens the tenant, and #svc() refuses every method.
    const name = ctx.id.name;
    this.#tenant = name ?? '';
    if (name === undefined) return;
    // Opening reads the tenant's state from storage. Requests wait for it.
    void ctx.blockConcurrencyWhile(async () => {
      await ready();
      const backend = new DurableBackend(ctx.storage, env.CONTENT, name);
      const authority = await Authority.open({
        backend,
        signer: await serviceSigner(env),
        now: () => Date.now() + this.#clockOffset,
      });
      const custody = new KeyCustody({
        authority,
        backend,
        root: rootKey(env),
      });
      const migrator = new Migrator({ authority, custody, backend });
      this.#service = { backend, authority, custody, migrator };
    });
  }

  /** The service DID that signs this tenant's credentials. */
  async did(): Promise<string> {
    return this.#svc().authority.did;
  }

  /** Creates this tenant with its first policy, version 0. */
  async createTenant(body: PolicyBody): Promise<Outcome<TenantPolicy>> {
    this.#maybeFail('createTenant');
    return this.#run(() =>
      this.#svc().authority.createTenant(this.#tenant, body)
    );
  }

  /** The tenant's current policy, or null before createTenant. */
  async policy(): Promise<Outcome<TenantPolicy | null>> {
    this.#maybeFail('policy');
    return this.#run(() => {
      try {
        return this.#svc().authority.policy(this.#tenant);
      } catch (error) {
        if (error instanceof AuthorityError && error.code === 'unknown_tenant')
          return null;
        throw error;
      }
    });
  }

  /**
   * The newest state of a repository's migration, or null when none began.
   * The hub reads it to record a cutover whose own Postgres write failed and
   * to cancel a reservation that no migration ever used.
   */
  async migrationState(repo: string): Promise<Outcome<MigrationState | null>> {
    return this.#run(() => this.#svc().migrator.status(this.#tenant, repo));
  }

  async changePolicy(
    change: PolicyChange,
    proof: Proof
  ): Promise<Outcome<TenantPolicy>> {
    this.#maybeFail('changePolicy');
    return this.#run(() => {
      this.#mine(change.tenant);
      return this.#svc().authority.changePolicy(change, proof);
    });
  }

  async issue(request: IssueRequest, proof: Proof): Promise<Outcome<Issued>> {
    return this.#run(() => {
      this.#mine(request.tenant);
      return this.#svc().authority.issue(request, proof);
    });
  }

  async revoke(request: RevokeRequest, proof: Proof): Promise<Outcome<null>> {
    return this.#run(async () => {
      this.#mine(request.tenant);
      await this.#svc().authority.revoke(request, proof);
      return null;
    });
  }

  /** Checks a signed action against the current policy without doing it. */
  async whoCan(
    signed: Signed
  ): Promise<Outcome<{ allowed: true; principal: string }>> {
    return this.#run(async () => {
      this.#mine(signed.action.tenant);
      const authorization = await this.#svc().authority.authorize(
        signed.token,
        signed.action,
        signed.proof
      );
      return { allowed: true as const, principal: authorization.principal };
    });
  }

  // Migration, step by step, each under its own signed authorization. The
  // routes check that the action names the step's scope over the whole
  // repository; the authority checks the signature, the credential and the
  // current policy; the migrator checks the consent and the evidence.

  async migrateOpen(
    signed: Signed,
    consent: string
  ): Promise<Outcome<EvidenceProgress>> {
    return this.#step(signed, 'open', (m, a) => m.openEvidence(a, consent));
  }

  // The evidence and upload bodies arrive as byte streams and are read here,
  // so the route never passes one as a single RPC value. Both are framed
  // (see unframe).
  async migrateEvidence(
    signed: Signed,
    body: ReadableStream<Uint8Array>
  ): Promise<Outcome<EvidenceProgress>> {
    return this.#step(signed, 'evidence', async (m, a) =>
      m.addEvidence(a, evidenceOf(await readStream(body)))
    );
  }

  async migrateFinish(signed: Signed): Promise<Outcome<Progress>> {
    return this.#step(signed, 'finish', (m, a) => m.finishEvidence(a));
  }

  // At most MISSING_LIMIT files, or `limit` when it is lower. Asking the
  // migrator for one more says whether more remain.
  async migrateMissing(
    signed: Signed,
    limit?: number
  ): Promise<Outcome<MissingPage>> {
    return this.#step(signed, 'missing', async (m, a) => {
      const most = Math.min(limit ?? MISSING_LIMIT, MISSING_LIMIT);
      const files = await m.missing(a, most + 1);
      return { files: files.slice(0, most), more: files.length > most };
    });
  }

  // The body is framed by uploadFiles. A file over PUT_LIMIT is refused
  // before the migrator sees the batch.
  async migrateUpload(
    signed: Signed,
    body: ReadableStream<Uint8Array>
  ): Promise<Outcome<{ stored: number; present: number }>> {
    return this.#step(signed, 'upload', async (m, a) =>
      m.putMany(a, uploadFiles(await readStream(body)))
    );
  }

  // Builds patches under two authorizations from one credential: the
  // request's edit proof, and `read`, whose proof the holder's key signed
  // for the same token. Both are checked and their nonces spent before the
  // migrator opens anything.
  async migratePatches(
    signed: Signed,
    read: ReadProof,
    limit: number
  ): Promise<Outcome<PatchProgress>> {
    return this.#step(signed, 'patches', async (m, edit) => {
      const action = read?.action;
      if (
        action?.scope !== 'read' ||
        action.tenant !== signed.action.tenant ||
        action.repo !== signed.action.repo ||
        !isWhole(action)
      ) {
        throw new AuthorityError(
          'scope_denied',
          'patches needs a read proof over the whole repository'
        );
      }
      const reader = await this.#authorize({
        token: signed.token,
        action,
        proof: read.proof,
      });
      return m.patches(reader, edit, limit);
    });
  }

  async migrateVerify(
    signed: Signed,
    limit: number
  ): Promise<Outcome<VerifyProgress>> {
    return this.#step(signed, 'verify', (m, a) => m.verifyNext(a, limit));
  }

  async migrateCutover(
    signed: Signed,
    latest: HeadRecord[]
  ): Promise<Outcome<Cutover>> {
    return this.#step(signed, 'cutover', (m, a) => m.cutover(a, latest));
  }

  // A rollback of a migration that is already rolled back answers with that
  // state instead of refusing. The hub records a rollback in Postgres after
  // this call, so if that write failed, running the same rollback again
  // lets the hub record it. With no migration at all, as after a prepare
  // that never began, it answers null: there is nothing here to withdraw,
  // and the hub cancels the reservation.
  async migrateRollback(
    signed: Signed
  ): Promise<Outcome<MigrationState | null>> {
    return this.#step(signed, 'rollback', async (m, a) => {
      const current = await m.status(a.tenant, a.repo);
      if (current === null) return null;
      return current.state === 'rolled_back' ? current : m.rollback(a);
    });
  }

  async migrateStatus(signed: Signed): Promise<Outcome<MigrationState | null>> {
    return this.#step(signed, 'status', (m, a) => m.status(a.tenant, a.repo));
  }

  // Reads of a cut-over repository, for the file and change pages. The
  // migrator refuses a repository that is not cut over, so a withdrawn one is
  // never served.

  async tree(signed: Signed, view: string): Promise<Outcome<Entry[]>> {
    return this.#read(signed, (m, a) => m.tree(a, view));
  }

  // One file at the head, or at `version` when one is given, with no
  // budget: the raw route and the file page read one file at a time.
  async read(
    signed: Signed,
    view: string,
    path: string,
    version?: number
  ): Promise<Outcome<Uint8Array>> {
    return this.#read(signed, (m, a) =>
      version === undefined
        ? m.read(a, view, path)
        : m.readAt(a, view, version, path)
    );
  }

  // One version with what identifies it and the view's head version; the
  // head when `version` is null. The file page shows which version it has.
  async snapshot(
    signed: Signed,
    view: string,
    version: number | null
  ): Promise<Outcome<Snapshot>> {
    return this.#read(signed, (m, a) => m.snapshot(a, view, version));
  }

  async versions(
    signed: Signed,
    view: string
  ): Promise<Outcome<MigratedVersion[]>> {
    return this.#read(signed, (m, a) => m.versions(a, view));
  }

  async treeAt(
    signed: Signed,
    view: string,
    version: number
  ): Promise<Outcome<Entry[]>> {
    return this.#read(signed, (m, a) => m.treeAt(a, view, version));
  }

  // Files of one version, in order, up to READ_AT_BUDGET bytes in all. A file
  // that would pass the budget comes back with null bytes, so one answer
  // stays well under the 32 MiB Workers RPC carries and the page can say the
  // file is too large to show.
  async readAt(
    signed: Signed,
    view: string,
    version: number,
    paths: string[]
  ): Promise<Outcome<{ path: string; bytes: Uint8Array | null }[]>> {
    return this.#read(signed, async (m, a) => {
      const out: { path: string; bytes: Uint8Array | null }[] = [];
      let total = 0;
      for (const path of paths) {
        const bytes =
          total >= READ_AT_BUDGET
            ? null
            : await m.readAt(a, view, version, path);
        if (bytes === null || total + bytes.byteLength > READ_AT_BUDGET) {
          out.push({ path, bytes: null });
          continue;
        }
        total += bytes.byteLength;
        out.push({ path, bytes });
      }
      return out;
    });
  }

  async changes(
    signed: Signed,
    view: string,
    version: number
  ): Promise<Outcome<VersionChanges>> {
    return this.#read(signed, (m, a) => m.changes(a, view, version));
  }

  // The stored patches of `paths` in one version, in order; null where none
  // is stored. A whole patch has no text and is built from both versions.
  async patchesAt(
    signed: Signed,
    view: string,
    version: number,
    paths: string[]
  ): Promise<Outcome<(StoredFilePatch | null)[]>> {
    return this.#read(signed, (m, a) => m.patchesAt(a, view, version, paths));
  }

  async #step<T>(
    signed: Signed,
    step: string,
    run: (migrator: Migrator, authorization: Authorization) => Promise<T>
  ): Promise<Outcome<T>> {
    return this.#run(async () => {
      const scope = STEP_SCOPE[step];
      const { action } = signed;
      if (scope === undefined || action.scope !== scope || !isWhole(action)) {
        throw new AuthorityError(
          'scope_denied',
          `${step} needs ${String(scope)} over the whole repository`
        );
      }
      return run(this.#svc().migrator, await this.#authorize(signed));
    });
  }

  async #read<T>(
    signed: Signed,
    run: (migrator: Migrator, authorization: Authorization) => Promise<T>
  ): Promise<Outcome<T>> {
    return this.#run(async () => {
      if (signed.action.scope !== 'read') {
        throw new AuthorityError('scope_denied', 'reading needs read');
      }
      return run(this.#svc().migrator, await this.#authorize(signed));
    });
  }

  async #authorize(signed: Signed): Promise<Authorization> {
    this.#mine(signed.action.tenant);
    return this.#svc().authority.authorize(
      signed.token,
      signed.action,
      signed.proof
    );
  }

  // Test hook: runs one backend operation inside the object and returns its
  // result as JSON text.
  async testBackend(probe: BackendProbe): Promise<string> {
    return JSON.stringify((await this.#probe(probe)) ?? null);
  }

  // Test hook: makes a call to `method` throw, as a failing tenant would:
  // the next one, or the one after `after` calls that go through.
  async testFailNext(method: string, after = 0): Promise<void> {
    this.#failNext = { method, after };
  }

  #maybeFail(method: string): void {
    const armed = this.#failNext;
    if (armed?.method !== method) return;
    if (armed.after > 0) {
      this.#failNext = { method, after: armed.after - 1 };
      return;
    }
    this.#failNext = undefined;
    throw new Error(`${method} failed on purpose`);
  }

  // Test hook: moves this object's clock, for expiry checks.
  async testClock(offsetMs: number): Promise<void> {
    this.#clockOffset = offsetMs;
  }

  // Test hook: throws the object away. The next call builds a new instance
  // from storage, as after Cloudflare evicts an idle object.
  async testEvict(): Promise<void> {
    this.ctx.abort('evicted by a test');
  }

  #svc(): Service {
    if (this.#tenant === '') {
      throw new Error('a TenantObject is addressed by its tenant name');
    }
    if (this.#service === undefined) {
      throw new Error('the tenant object has not finished opening');
    }
    return this.#service;
  }

  // Refuses a request that names another tenant than this object's.
  #mine(tenant: string): void {
    if (tenant !== this.#tenant) {
      throw new AuthorityError(
        'wrong_tenant',
        `this object serves ${this.#tenant}, not ${tenant}`
      );
    }
  }

  // Runs one call and turns a refusal into data, since Workers RPC would drop
  // the error's code. Anything that is not a refusal still throws.
  async #run<T>(call: () => T | Promise<T>): Promise<Outcome<T>> {
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (error instanceof Error && typeof code === 'string') {
        return { ok: false, code, message: error.message };
      }
      throw error;
    }
  }

  async #probe(probe: BackendProbe): Promise<unknown> {
    const b = this.#svc().backend;
    const key = probe.key ?? '';
    const bytes = (): Uint8Array =>
      probe.fill !== undefined
        ? fill(probe.fill.size, probe.fill.seed)
        : Uint8Array.from(atob(probe.value ?? ''), (c) => c.charCodeAt(0));
    switch (probe.op) {
      case 'put':
        await b.put(key, bytes());
        return null;
      case 'putIfAbsent':
        return b.putIfAbsent(key, bytes());
      case 'racePutIfAbsent': {
        const results = await Promise.all(
          Array.from({ length: probe.count ?? 2 }, (_, i) =>
            b.putIfAbsent(
              key,
              probe.fill !== undefined
                ? fill(probe.fill.size, probe.fill.seed + i)
                : bytes()
            )
          )
        );
        return results.filter(Boolean).length;
      }
      case 'get': {
        const value = await b.get(key);
        if (value === undefined) return null;
        return {
          size: value.byteLength,
          sha256: await sha256(value),
          value:
            value.byteLength <= 4096
              ? btoa(String.fromCharCode(...value))
              : undefined,
        };
      }
      case 'list':
        return b.list(probe.prefix ?? '');
      case 'delete':
        await b.delete(key);
        return null;
      case 'consumeNonce':
        if (probe.nonce === undefined) throw new Error('nonce missing');
        return b.consumeNonce(probe.nonce);
      case 'inspect': {
        const row = this.ctx.storage.sql
          .exec<{ r2: string | null }>('SELECT r2 FROM kv WHERE k = ?', key)
          .toArray()[0];
        const objects = await this.env.CONTENT.list({
          prefix: `${this.#tenant}/`,
        });
        return { r2: row?.r2 ?? null, r2Objects: objects.objects.length };
      }
      case 'find':
        return this.#find(
          (probe.needles ?? []).map((n) =>
            Uint8Array.from(atob(n), (c) => c.charCodeAt(0))
          )
        );
      case 'objects':
        return (await allObjects(this.env.CONTENT, true)).map((o) => ({
          key: o.key,
          size: o.size,
          customMetadata: o.customMetadata ?? {},
          httpMetadata: o.httpMetadata ?? {},
        }));
    }
  }

  // Test hook: looks for each needle in every key and value this object
  // stores, its nonce table and every object in the R2 bucket, so a test can
  // show that no plaintext or key sits anywhere in storage.
  async #find(needles: Uint8Array[]): Promise<{
    rows: number;
    objects: number;
    hits: { at: string; needle: number }[];
  }> {
    const hits: { at: string; needle: number }[] = [];
    const look = (at: string, bytes: Uint8Array) => {
      needles.forEach((needle, i) => {
        if (contains(bytes, needle)) hits.push({ at, needle: i });
      });
    };
    const encoder = new TextEncoder();
    let rows = 0;
    const kv = this.ctx.storage.sql.exec<{ k: string; v: ArrayBuffer | null }>(
      'SELECT k, v FROM kv'
    );
    for (const row of kv) {
      rows++;
      look(`kv key ${row.k}`, encoder.encode(row.k));
      if (row.v !== null) look(`kv ${row.k}`, new Uint8Array(row.v));
    }
    const nonces = this.ctx.storage.sql.exec<{ k: string }>(
      'SELECT k FROM nonce'
    );
    for (const row of nonces) {
      rows++;
      look(`nonce ${row.k}`, encoder.encode(row.k));
    }
    const objects = await allObjects(this.env.CONTENT, false);
    for (const o of objects) {
      look(`r2 key ${o.key}`, encoder.encode(o.key));
      const body = await this.env.CONTENT.get(o.key);
      if (body !== null)
        look(`r2 ${o.key}`, new Uint8Array(await body.arrayBuffer()));
    }
    return { rows, objects: objects.length, hits };
  }
}

// Whether an action is over the whole repository: `**` alone, with nothing
// left out. Every migration step needs that.
function isWhole(action: Action): boolean {
  return (
    Array.isArray(action.paths) &&
    action.paths.length === 1 &&
    action.paths[0] === '**' &&
    (action.except === undefined || action.except.length === 0)
  );
}

// Every object in the bucket, across pages.
async function allObjects(
  bucket: R2Bucket,
  metadata: boolean
): Promise<R2Object[]> {
  const out: R2Object[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({
      cursor,
      ...(metadata ? { include: ['httpMetadata', 'customMetadata'] } : {}),
    });
    out.push(...page.objects);
    if (!page.truncated) return out;
    cursor = page.cursor;
  }
}

/** Whether `needle` occurs in `haystack`. Test hooks use it. */
export function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0) return true;
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

// Reads a step body the route passed as a stream into one buffer.
async function readStream(
  body: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

// The most bytes an upload body's header may hold: it lists at most
// BATCH_FILES files.
const UPLOAD_HEADER_LIMIT = 1024 * 1024;

/**
 * Reads a framed body: a 4-byte big-endian header length, the header as a
 * store record, then byte segments back to back. `take` hands out the next
 * segment as a view into the body, not a copy, and `end` refuses bytes left
 * over. A header over `maxHeader` bytes is refused as too large before it
 * is decoded. packages/cli/src/hub-client.ts frames it; change both
 * together.
 */
function unframe(
  body: Uint8Array,
  what: string,
  maxHeader: number
): { header: unknown; take(length: unknown): Uint8Array; end(): void } {
  function malformed(why: string): never {
    throw new TrustedError('malformed', `the ${what} ${why}`);
  }
  if (body.byteLength < 4) malformed('has no header length');
  const headerLength = new DataView(
    body.buffer,
    body.byteOffset,
    body.byteLength
  ).getUint32(0);
  if (headerLength > maxHeader) {
    throw new TrustedError(
      'too_large',
      `the ${what} has a header over ${maxHeader} bytes`
    );
  }
  let offset = 4 + headerLength;
  if (offset > body.byteLength) malformed('ends inside its header');
  let header: unknown;
  try {
    header = decodeRecord(body.subarray(4, offset));
  } catch {
    malformed('has a header that is not a store record');
  }
  return {
    header,
    take(length) {
      if (
        typeof length !== 'number' ||
        !Number.isSafeInteger(length) ||
        length < 0
      ) {
        malformed('lists a length that is not a whole number');
      }
      if (offset + length > body.byteLength) malformed('ends inside a segment');
      const segment = body.subarray(offset, offset + length);
      offset += length;
      return segment;
    },
    end() {
      if (offset !== body.byteLength) malformed('has bytes after its end');
    },
  };
}

/**
 * The files of an upload body. Its header lists `{ path, contentId, length
 * }` for each file and the files' bytes follow in that order, so a 16 MiB
 * file costs its 16 MiB once. A file over PUT_LIMIT is refused as too
 * large before the migrator sees the batch.
 */
function uploadFiles(body: Uint8Array): FileUpload[] {
  const { header, take, end } = unframe(
    body,
    'upload body',
    UPLOAD_HEADER_LIMIT
  );
  if (!Array.isArray(header)) {
    throw new TrustedError('malformed', 'the upload body header is not a list');
  }
  const files = header.map((entry: unknown): FileUpload => {
    const { path, contentId, length } = (entry ?? {}) as Partial<
      Record<'path' | 'contentId' | 'length', unknown>
    >;
    if (typeof path !== 'string' || typeof contentId !== 'string') {
      throw new TrustedError(
        'malformed',
        'the upload body lists a file without path and contentId'
      );
    }
    if (typeof length === 'number' && length > PUT_LIMIT) {
      throw new TrustedError('too_large', `${path} is over ${PUT_LIMIT} bytes`);
    }
    return { path, contentId, bytes: take(length) };
  });
  end();
  return files;
}

/**
 * The records of an evidence part. Its header lists them with each
 * encrypted object's ciphertext replaced by its length, and the ciphertexts
 * follow in that order. Each is put back as a view into the body, so the
 * migrator checks the object's address over the real bytes. A part over
 * EVIDENCE_PART_BYTES must hold exactly one record, and no part may hold
 * more than EVIDENCE_PART_RECORDS, since addEvidence checks each record's
 * signatures in this one request; either is refused as too large. A header
 * is never larger than EVIDENCE_PART_BYTES.
 */
function evidenceOf(body: Uint8Array): EvidenceRecord[] {
  const { header, take, end } = unframe(
    body,
    'evidence part',
    EVIDENCE_PART_BYTES
  );
  if (!Array.isArray(header)) {
    throw new TrustedError(
      'malformed',
      'the evidence part header is not a list'
    );
  }
  if (body.byteLength > EVIDENCE_PART_BYTES && header.length !== 1) {
    throw new TrustedError(
      'too_large',
      `an evidence part over ${EVIDENCE_PART_BYTES} bytes holds one record`
    );
  }
  if (header.length > EVIDENCE_PART_RECORDS) {
    throw new TrustedError(
      'too_large',
      `an evidence part holds at most ${EVIDENCE_PART_RECORDS} records`
    );
  }
  const records = header.map((entry: unknown) => {
    const record = entry as { kind?: unknown; record?: unknown } | null;
    if (record?.kind !== 'object') return entry;
    const object = record.record as { ciphertext?: unknown } | null;
    return {
      ...record,
      record: { ...object, ciphertext: take(object?.ciphertext) },
    };
  });
  end();
  return records as EvidenceRecord[];
}

// Deterministic test bytes, so the test can hash the same content itself.
export function fill(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice());
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
