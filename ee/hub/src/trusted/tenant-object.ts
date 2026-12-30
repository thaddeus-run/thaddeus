import {
  type Action,
  Authority,
  AuthorityError,
  type Authorization,
  effectiveMembers,
  type Issued,
  type IssueRequest,
  KeyCustody,
  type PolicyBody,
  type PolicyChange,
  type Proof,
  PROOF_SKEW_MS,
  type RevokeRequest,
  type Scope,
  type TenantPolicy,
} from '@thaddeus.run/authority';
import { ready } from '@thaddeus.run/identity';
import type { HeadRecord } from '@thaddeus.run/log';
import {
  type ConsentSource,
  type Cutover,
  decodeConsent,
  type Entry,
  EVIDENCE_PART_BYTES,
  EVIDENCE_PART_RECORDS,
  type EvidenceProgress,
  type EvidenceRecord,
  type FileChange,
  type FileFacts,
  type FileRef,
  type FileUpload,
  type MigratedVersion,
  MigrationError,
  type MigrationState,
  Migrator,
  MISSING_LIMIT,
  patchFor,
  type PatchProgress,
  type PatchStats,
  type PinnedView,
  type Progress,
  repositoryKey,
  type Snapshot,
  type StoredFilePatch,
  type VerifyProgress,
  type VersionChanges,
  type VersionWhy,
  wholeFilePatch,
} from '@thaddeus.run/migrate';
import { BackendError, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import {
  callWorkspace,
  decodeBody,
  isFault,
  type ListResult,
  membersKey,
  type MembersRecord,
  metaKey,
  type RepositorySearch,
  type RepositorySearchPage,
  servedBy,
  whileServedBy,
  WORKSPACE_ID,
  WorkspaceError,
  type WorkspaceMeta,
  type WorkspaceOp,
  type WorkspaceOverview,
  Workspaces,
} from '@thaddeus.run/workspace';
import { DurableObject } from 'cloudflare:workers';

import { cancelForKey } from '../../runner/admission';
import type { OrgCI } from '../../runner/ci-policy';
import type { HubEnv } from '../env';
import { formatBytes } from '../lib/bytes';
import { MAILBOX } from '../server/email';
import { AgentSessions } from './agents';
import { type CheckRequest, runCheck } from './check';
import { beforeLand, type CIRequest, ciStep } from './ci';
import {
  type DeliveryRpcRequest,
  type Outcome,
  PUT_LIMIT,
  type Signed,
  STORAGE_CEILING,
  TrustedError,
  type WorkspaceRequest,
} from './client';
import {
  assertWorkspaceMemberCovers,
  coversDeliveryPaths,
  DELIVERY_RESPONSE_LIMIT,
  type DeliveryAuthorization,
  validateDeliveryIssueRequest,
  verifyIssueProofSignature,
} from './delivery';
import {
  type BucketCheck,
  DurableBackend,
  MissingObjectError,
  type RowsCheck,
  type StorageUsage,
} from './durable-backend';
import { rootKey, serviceSigner } from './keys';
import {
  createServiceRelease,
  existingServiceReleaseTags,
  getServiceRelease,
  inspectReleaseCandidate,
  listServiceReleases,
  type ReleaseCandidate,
  type ServiceReleaseRecord,
  type StoredReleaseDetail,
  type StoredReleasePage,
} from './releases';
import { type Decision, type ReviewPage, reviewPage } from './review';
import { collectRunOutput, type OutputRequest, runOutput } from './run-output';
import {
  type CacheFaultMode,
  openCacheKey,
  type SealedCacheStats,
  SealedObjectCache,
} from './sealed-cache';
import { SEED_SIDE_LINES, seededSides, seedFiles } from './seeded';
import {
  dateOf,
  nextRun,
  organizationExists,
  pruneDays,
  withDatabase,
  writeStorageDay,
} from './usage-days';
import {
  type InspectionRequest,
  inspectWorkspace,
  type WorkspaceInspection,
} from './workspace-inspection';

// One request to the backend, sent by the /__test/backend hook. Values travel
// as base64, or as `fill` to have the object generate `size` bytes itself so
// a test can store a large value without sending it. `watchReads` starts
// noting the key of every read, and `reads` answers those keys and stops.
// `putIf` writes when the key is `absent` or still has `version`, and
// answers a BackendError as data, since the hook would drop its code.
// `breakWrites` makes put, putIfAbsent and putIf fail partway while `broken`
// is true. `scan` reads a whole openScan of `prefix`, `count` entries a read,
// and answers each page's keys.
export interface BackendProbe {
  readonly op:
    | 'put'
    | 'putIfAbsent'
    | 'putIf'
    | 'getVersioned'
    | 'conditionalWrites'
    | 'breakWrites'
    | 'get'
    | 'list'
    | 'scan'
    | 'delete'
    | 'consumeNonce'
    | 'racePutIfAbsent'
    | 'inspect'
    | 'dropObject'
    | 'find'
    | 'objects'
    | 'watchReads'
    | 'reads'
    | 'indexes';
  readonly key?: string;
  readonly value?: string;
  readonly fill?: { readonly size: number; readonly seed: number };
  readonly prefix?: string;
  readonly count?: number;
  readonly version?: string;
  readonly absent?: boolean;
  readonly broken?: boolean;
  // For `find`: byte strings, as base64, to look for in everything stored.
  readonly needles?: readonly string[];
  readonly nonce?: {
    readonly key: string;
    readonly expiresAt: number;
    readonly now: number;
    readonly capacity: number;
  };
}

/**
 * One call of the storage check: which pass, and where it goes on from (null
 * for the first slice). The rows pass comes first, then the bucket's.
 */
export interface CheckStep {
  readonly phase: 'rows' | 'bucket';
  readonly cursor: string | null;
}

/**
 * What one call of the storage check answers: the counted totals as they
 * are now, beside one slice of the pass it was asked for.
 */
export interface CheckSlice {
  readonly counted: { sized: boolean; bytes: number; records: number };
  readonly rows?: RowsCheck;
  readonly bucket?: BucketCheck;
}

interface Service {
  readonly now: () => number;
  readonly ci?: OrgCI;
  readonly agents: AgentSessions;
  readonly backend: DurableBackend;
  readonly authority: Authority;
  readonly custody: KeyCustody;
  readonly migrator: Migrator;
  readonly sealedCache: SealedObjectCache;
  readonly workspaces: Workspaces;
  readonly published: Workspaces;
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
/**
 * The most file bytes one part of a change reads from each of its two
 * versions for files that have no stored patch, as pages did before patches
 * were stored, and the most bytes the two sides of one stored whole patch
 * may hold together. A file that would pass it is sent without its patch,
 * as too large to show.
 */
export const READ_AT_BUDGET = 8 * 1024 * 1024;

// What one workspace or published revision's symbol graph may read.
const GRAPH_LIMITS = {
  files: 200,
  bytes: 1024 * 1024,
  fileBytes: 256 * 1024,
};

export class TenantObject extends DurableObject<HubEnv> {
  readonly #tenant: string;
  #service: Service | undefined;
  // Only requests the service has authorized and is storing. Unsent drafts
  // stay on the agent's machine.
  readonly #saving = new Set<WorkspaceRequest>();
  readonly #saveEvents = new EventTarget();
  // Added to the clock by the /__test/ clock hook. Always 0 otherwise.
  #clockOffset = 0;
  #ciTail = Promise.resolve();
  // A method the /__test/ fail hook makes throw once, to test recovery,
  // after letting `after` calls of it through.
  #failNext: { method: string; after: number } | undefined;
  // Replaces STORAGE_CEILING while the /__test/ ceiling hook sets it, so a
  // test can reach the ceiling without storing gigabytes.
  #ceiling: number | undefined;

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
      const root = rootKey(env);
      const sealedCache = new SealedObjectCache({
        openKey: () => openCacheKey(ctx.storage, root, authority.did, name),
        serviceDid: authority.did,
        tenant: name,
      });
      backend.setSealedCache(sealedCache);
      const custody = new KeyCustody({
        authority,
        backend,
        root,
      });
      // Seeding patches (Migrator.seedPatches) only where the hub serves
      // its test hooks.
      const migrator = new Migrator({
        authority,
        custody,
        backend,
        testHooks: env.HUB_TEST_HOOKS === '1',
      });
      // Remote workspaces over the same backend: a workspace is served only
      // while its repository is cut over, as every other read is.
      const options = {
        authority,
        custody,
        backend,
        served: servedBy(migrator),
        whileServed: whileServedBy(migrator),
        now: () => Date.now() + this.#clockOffset,
      };
      // Only search and semantic review load the analyzer on deploy.
      // Local stages also share the cache with the inspector.
      const published = new Workspaces({
        ...options,
        analyzer: () => import('./semantic').then((m) => m.loadAnalyzer()),
        graphLimits: GRAPH_LIMITS,
        cachedGraphs: 2,
        graphEntries: 64,
      });
      const workspaces = __HUB_LOCAL__ ? published : new Workspaces(options);
      this.#service = {
        now: options.now,
        ci: (JSON.parse(env.HUB_POST_LAND ?? '[]') as OrgCI[]).find(
          (o) => o.tenant === name
        ),
        agents: new AgentSessions(ctx.storage.sql),
        backend,
        authority,
        custody,
        migrator,
        sealedCache,
        workspaces,
        published,
      };
      // An organization from before the storage count sizes its rows in the
      // alarm, a slice at a time (see alarm). Otherwise the alarm copies the
      // day's counts to Postgres; it is armed here, where the object has its
      // name, so the alarm has it too.
      if (!backend.usage().sized && !backend.sizingIsManual()) {
        await ctx.storage.setAlarm(Date.now());
      } else if ((await ctx.storage.getAlarm()) === null) {
        await ctx.storage.setAlarm(nextRun(name, Date.now()));
      }
    });
  }

  /**
   * While rows written before the storage count are unsized, sizes one
   * slice of them and arms itself again a second later until every row is
   * counted; until then the totals are too low, and the writing steps wait.
   * Once sized, and in the run that finishes the sizing, copies today's
   * storage per scope to Postgres, deletes the organization's daily rows
   * older than 400 days, and arms the next daily run, in the hour after the
   * next 00:00 UTC.
   */
  override async alarm(): Promise<void> {
    // Should an alarm wake this object without its name, there is no
    // tenant to size or copy, and an alarm armed from here would have no
    // name either; the next request, which carries the name, arms it.
    if (this.#tenant === '') return;
    const backend = this.#svc().backend;
    if (!backend.usage().sized) {
      if (backend.sizingIsManual()) return;
      if (!(await backend.sizeSlice())) {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
        return;
      }
    }
    // A tenant may outlive every workspace owner. Sweep even when there
    // are no active supervisors. Limit R2 operations per alarm and resume
    // at the last key on the next slice.
    const storage = this.ctx.storage;
    const cursor = await storage.get<string>('output-cursor');
    const keys = storage.sql
      .exec<{ k: string }>(
        `SELECT k FROM kv WHERE k > ? AND
       (k GLOB 'trusted/*/workspace/*/runs/*' OR
        k GLOB 'trusted/*/workspace/*/artifacts/*' OR
        k GLOB 'trusted/*/workspace/*/attempts/*' OR
        k GLOB 'trusted/*/workspace/*/stale-output/*')
       ORDER BY k LIMIT 32`,
        cursor ?? 'trusted/'
      )
      .toArray()
      .map((row) => row.k);
    // A bad record or unavailable object must not block other workspaces,
    // the daily usage copy or the next alarm. Retry on the next full pass.
    let failed = 0;
    for (const key of keys) {
      try {
        await collectRunOutput(backend, this.#tenant, key);
      } catch {
        failed++;
      }
    }
    if (failed > 0) console.error('Run output cleanup failed', { failed });
    if (keys.length === 32) {
      await storage.put('output-cursor', keys[31]);
      await storage.setAlarm(Date.now() + 1000);
      return;
    }
    if (cursor !== undefined) await storage.delete('output-cursor');
    await this.#copyDay();
    await storage.setAlarm(nextRun(this.#tenant, Date.now()));
  }

  // Today's storage per scope into Postgres, on one connection. The mailbox
  // object and a tenant whose organization has no row write nothing. A
  // failure is logged, not thrown, so Cloudflare does not retry the alarm
  // over and over; that day's row is then missing.
  async #copyDay(): Promise<void> {
    if (this.#tenant === MAILBOX) return;
    const orgId = this.#tenant;
    const today = Math.floor(Date.now() / 86_400_000);
    const { scopes } = this.#svc().backend.usage();
    try {
      await withDatabase(this.env, async (sql) => {
        if (!(await organizationExists(sql, orgId))) return;
        await writeStorageDay(sql, orgId, dateOf(today), scopes);
        await pruneDays(sql, orgId, today);
      });
    } catch (error) {
      console.error(`the daily storage copy of ${orgId} failed`, error);
    }
  }

  /** The service DID that signs this tenant's credentials. */
  async did(): Promise<string> {
    return this.#svc().authority.did;
  }

  /**
   * What this organization stores, in total and per repository, and
   * `databaseSize`, the bytes of the object's SQLite storage that
   * Cloudflare's per-object cap applies to. The usage page and the limit
   * checks read it.
   */
  async storageUsage(): Promise<StorageUsage & { databaseSize: number }> {
    return {
      ...this.#svc().backend.usage(),
      databaseSize: this.ctx.storage.sql.databaseSize,
    };
  }

  /**
   * One slice of the storage check (spec section 10): the counted totals
   * beside what the rows hold or what R2 holds under this tenant's prefix.
   * It changes nothing. `moonx hub:usage-check` calls it slice by slice
   * through a signed route that has checked the caller is an admin.
   */
  async storageCheck(step: CheckStep): Promise<CheckSlice> {
    const backend = this.#svc().backend;
    const { sized, bytes, records } = backend.usage();
    const counted = { sized, bytes, records };
    return step.phase === 'rows'
      ? { counted, rows: backend.checkRows(step.cursor) }
      : { counted, bucket: await backend.checkBucket(step.cursor) };
  }

  /**
   * Clears the storage totals and sizes every row again from its stored
   * size, in the alarm, a slice at a time (DurableBackend.recount). The
   * repair for a count that drifted. While it runs, the writing steps
   * answer usage_sizing and reads go on. The signed route has checked the
   * caller is an admin.
   */
  async storageRecount(): Promise<void> {
    this.#svc().backend.recount();
    await this.ctx.storage.setAlarm(Date.now());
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

  async issue(
    request: IssueRequest,
    proof: Proof,
    publicReader = false
  ): Promise<Outcome<Issued>> {
    return this.#run(async () => {
      this.#mine(request.tenant);
      const { authority, agents } = this.#svc();
      const issued = await authority.issue(request, proof);
      if (!publicReader && issued.claims.kind !== 'human')
        agents.issued(issued.claims);
      return issued;
    });
  }

  async agentSessions(admin: string, before: number) {
    return this.#run(() => {
      const { authority, agents } = this.#svc();
      if (!authority.policy(this.#tenant).admins.includes(admin))
        throw new TrustedError('policy_denied', 'Admin required');
      return agents.list(before);
    });
  }

  // End the old credentials before changing a standing grant. Block new
  // issuance between the two signatures. If publication fails, the old
  // policy remains visible and the admin can retry without reviving a token.
  async revokeAgent(
    request: RevokeRequest,
    proof: Proof,
    version: number,
    replacement: { change: PolicyChange; proof: Proof } | null
  ): Promise<Outcome<null>> {
    return this.ctx.blockConcurrencyWhile(() =>
      this.#run(async () => {
        this.#mine(request.tenant);
        const { authority, agents, backend } = this.#svc();
        const policy = authority.policy(this.#tenant);
        if (policy.version !== version)
          throw new TrustedError('conflict', 'Policy changed');
        if (
          !('did' in request.target) ||
          !policy.admins.includes(request.actor)
        )
          throw new TrustedError('policy_denied', 'Admin required');
        const { did } = request.target;
        const member = policy.members.find((m) => m.subject === did);
        if (
          member?.kind === 'human' ||
          (member === undefined && !agents.has(did))
        )
          throw new TrustedError('policy_denied', 'Unknown agent');
        await authority.revoke(request, proof);
        // Throwing out of blockConcurrencyWhile resets the object and can
        // roll back revocation. Return a refusal and keep the key visible
        // for retry even when it has no standing grant.
        try {
          this.#maybeFail('cancelForKey');
          await cancelForKey(backend, this.#tenant, did);
        } catch {
          throw new TrustedError(
            'cancellation_failed',
            'Credentials revoked. Retry to finish cancelling checks.'
          );
        }
        agents.revoked(request, true);
        if (replacement !== null) {
          this.#mine(replacement.change.tenant);
          await authority.changePolicy(replacement.change, replacement.proof);
        }
        return null;
      })
    );
  }

  async revoke(request: RevokeRequest, proof: Proof): Promise<Outcome<null>> {
    return this.#run(async () => {
      this.#mine(request.tenant);
      await this.#svc().authority.revoke(request, proof);
      this.#svc().agents.revoked(request);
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

  /**
   * Whether this organization may store more, checked as a writing step
   * checks it (see #gate), for prepare, which reserves a repository before
   * any credential exists. The route has already checked that the caller
   * is an admin.
   */
  async storageGate(limit: number): Promise<Outcome<null>> {
    return this.#run(async () => {
      await this.#gate(limit);
      return null;
    });
  }

  // Migration, step by step, each under its own signed authorization. The
  // routes check that the action names the step's scope over the whole
  // repository; the authority checks the signature, the credential and the
  // current policy; the migrator checks the consent and the evidence. The
  // steps that store a repository's data (open, evidence, upload and
  // patches) also take the organization's storage limit, in bytes, and are
  // refused at it (see #gate).

  async migrateOpen(
    signed: Signed,
    consent: string,
    storageLimit: number
  ): Promise<Outcome<EvidenceProgress>> {
    return this.#step(
      signed,
      'open',
      (m, a) => m.openEvidence(a, consent),
      storageLimit
    );
  }

  // The evidence and upload bodies arrive as byte streams and are read here,
  // so the route never passes one as a single RPC value. Both are framed
  // (see unframe).
  async migrateEvidence(
    signed: Signed,
    body: ReadableStream<Uint8Array>,
    storageLimit: number
  ): Promise<Outcome<EvidenceProgress>> {
    return this.#step(
      signed,
      'evidence',
      async (m, a) => m.addEvidence(a, evidenceOf(await readStream(body))),
      storageLimit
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
    body: ReadableStream<Uint8Array>,
    storageLimit: number
  ): Promise<Outcome<{ stored: number; present: number }>> {
    return this.#step(
      signed,
      'upload',
      async (m, a) => m.putMany(a, uploadFiles(await readStream(body))),
      storageLimit
    );
  }

  // Builds patches under two authorizations from one credential: the
  // request's edit proof, and `read`, whose proof the holder's key signed
  // for the same token. Both are checked and their nonces spent before the
  // migrator opens anything.
  async migratePatches(
    signed: Signed,
    read: ReadProof,
    limit: number,
    storageLimit: number
  ): Promise<Outcome<PatchProgress>> {
    return this.#step(
      signed,
      'patches',
      async (m, edit) => {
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
      },
      storageLimit
    );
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

  // A release can describe any path. Only a reader of the entire repository
  // may use the live source named in the owner's signed cutover consent.
  async releaseSource(
    signed: Signed
  ): Promise<Outcome<ConsentSource & Omit<PinnedView, 'revisions'>>> {
    return this.#read(signed, async (m, auth) => {
      if (!isWhole(signed.action) || auth.symbols !== undefined)
        throw new AuthorityError(
          'scope_denied',
          'Releases require full read access'
        );
      const { tenant, repo } = auth;
      const state = await m.status(tenant, repo);
      if (
        state?.state !== 'cutover' ||
        (await m.served(tenant, repo)) !== state.seq
      )
        throw new TrustedError('wrong_state', 'Repository is not served');
      const bytes = await this.#svc().backend.get(
        `migrate/${tenant}/${repositoryKey(repo)}/consent/${state.consent}`
      );
      const consent = decodeConsent(new TextDecoder().decode(bytes));
      if (
        consent.id !== state.consent ||
        consent.tenant !== tenant ||
        consent.repo !== repo ||
        consent.service !== this.#svc().authority.did ||
        consent.source.owner !== state.principal
      )
        throw new TrustedError(
          'invalid_record',
          'Mismatched migration consent'
        );
      const { view, head, version } =
        consent.views.find((v) => v.view === 'main') ?? consent.views[0];
      return { ...consent.source, view, head, version };
    });
  }

  /**
   * Release eligibility and bound target for one view, under a full-repository
   * integrate authorization.
   */
  async releaseCandidate(
    signed: Signed,
    view: string
  ): Promise<Outcome<ReleaseCandidate | null>> {
    return this.#run(async () => {
      if (signed.action.scope !== 'integrate' || !isWhole(signed.action)) {
        throw new AuthorityError(
          'scope_denied',
          'Creating a release requires full integrate access'
        );
      }
      const auth = await this.#authorize(signed);
      return inspectReleaseCandidate(this.#svc(), auth, view);
    });
  }

  /** Bounded page of service-authorized releases, verified on read. */
  async listReleases(
    signed: Signed,
    after?: string
  ): Promise<Outcome<StoredReleasePage>> {
    return this.#read(signed, (_, auth) =>
      listServiceReleases(
        this.#svc(),
        auth,
        after === undefined ? undefined : { after }
      )
    );
  }

  /** Service release tags present among `tags`, for source pagination precedence. */
  async existingReleaseTags(
    signed: Signed,
    tags: readonly string[]
  ): Promise<Outcome<string[]>> {
    return this.#read(signed, (_, auth) =>
      existingServiceReleaseTags(this.#svc(), auth, tags)
    );
  }

  /** One service-authorized release and its verified auditable evidence. */
  async getRelease(
    signed: Signed,
    tag: string
  ): Promise<Outcome<StoredReleaseDetail | null>> {
    return this.#read(signed, (_, auth) =>
      getServiceRelease(this.#svc(), auth, tag)
    );
  }

  /**
   * Creates a policy-authorized, service-signed release bound to an exact
   * tested revision and policy version. Storage is checked only after auth and
   * idempotency checks so retries of already-committed attempts still succeed.
   */
  async createRelease(
    signed: Signed,
    input: unknown,
    storageLimit: number | null
  ): Promise<
    Outcome<{
      readonly release: ServiceReleaseRecord;
      readonly created: boolean;
    }>
  > {
    this.#maybeFail('createRelease');
    return this.#run(async () => {
      if (signed.action.scope !== 'integrate' || !isWhole(signed.action)) {
        throw new AuthorityError(
          'scope_denied',
          'Creating a release requires full integrate access'
        );
      }
      const auth = await this.#authorize(signed);
      const svc = this.#svc();
      return createServiceRelease(
        {
          authority: svc.authority,
          backend: svc.backend,
          migrator: svc.migrator,
          ci: svc.ci,
          signer: await serviceSigner(this.env),
          now: svc.now,
        },
        auth,
        input,
        storageLimit === null ? undefined : () => this.#gate(storageLimit)
      );
    });
  }

  // One file at the head, or at `version` when one is given, with no
  // budget: the raw route and the file page read one file at a time, and
  // the change page reads both versions of a file to expand its context.
  // At a version that does not hold the path, it is refused as `read`
  // refuses.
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

  async search(
    signed: Signed,
    view: string,
    request: RepositorySearch
  ): Promise<Outcome<RepositorySearchPage>> {
    return this.#read(signed, async (_, auth) =>
      this.#svc().published.searchRepository(auth, view, request)
    );
  }

  // A file's size, line count and type at the head, or at `version` when
  // one is given, from the record stored at upload, without opening it,
  // refused as `read` refuses.
  async facts(
    signed: Signed,
    view: string,
    path: string,
    version?: number
  ): Promise<Outcome<FileFacts>> {
    return this.#read(signed, (m, a) => m.facts(a, view, path, version));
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

  async changes(
    signed: Signed,
    view: string,
    version: number
  ): Promise<Outcome<VersionChanges>> {
    return this.#read(signed, (m, a) => m.changes(a, view, version));
  }

  // What is stored beside each patch of `paths` in one version, read from
  // its small record without opening any patch: the bytes of text it serves
  // and its lines (how many it adds, deletes and holds), so the change page
  // can cut its parts and say how much the version changed from one read of
  // the records. Null where no patch is stored for a path. Refused for any
  // path outside the authorization, as a read is.
  async patchStats(
    signed: Signed,
    view: string,
    version: number,
    paths: string[]
  ): Promise<Outcome<(PatchStats | null)[]>> {
    return this.#read(signed, (m, a) => m.patchStats(a, view, version, paths));
  }

  // Counts the lines of the changed files of `paths` that were stored
  // without them, as a repository migrated before lines were recorded holds
  // them, and stores each count beside its patch (Migrator.countPatchLines).
  // One call does a bounded slice, COUNT_PATCHES files or COUNT_BYTES
  // opened, starting at path `from`, where the slice before it ended;
  // `left` is how many paths it did not reach. Once it is 0, `stats` is
  // what patchStats now answers for all of `paths`, and null before that.
  // It needs only read: every patch and file is opened as a read of it is,
  // and what is written holds counts, in the clear as the sizes are.
  async countLines(
    signed: Signed,
    view: string,
    version: number,
    paths: string[],
    from: number
  ): Promise<Outcome<{ left: number; stats: (PatchStats | null)[] | null }>> {
    return this.#read(signed, async (m, a) => {
      const rest = paths.slice(from);
      const { left } = await m.countPatchLines(a, view, version, rest, {
        patches: COUNT_PATCHES,
        bytes: COUNT_BYTES,
      });
      return {
        left,
        stats: left > 0 ? null : await m.patchStats(a, view, version, paths),
      };
    });
  }

  // Why one version changed (Migrator.why): how the service recorded it,
  // the owner-signed record it reproduces, and the page from `from` of the
  // operations it added on paths the authorization reads that carry a why,
  // each with its provenance claims exactly as stored. The Worker checks
  // every signature itself. The first call for a migration builds the index
  // this reads from the stored evidence.
  async why(
    signed: Signed,
    view: string,
    version: number,
    from: number
  ): Promise<Outcome<VersionWhy>> {
    return this.#read(signed, (m, a) => m.why(a, view, version, from));
  }

  // What a list of versions says of each of `versions`, at most
  // BRIEF_VERSIONS of them: why it changed, from its first BRIEF_WHYS
  // operations with a why (Migrator.why), how many files the authorization
  // reads it changed and how many it does not (Migrator.changes), and the
  // lines stored beside those files' patches (Migrator.patchStats). One
  // authorization covers the whole list, so a page of lines costs one proof
  // and one audit record, not three for every line. Of the changed files
  // only counts leave: their paths stay here. A version the migrator
  // refuses answers null, so the list still shows the others.
  async briefs(
    signed: Signed,
    view: string,
    versions: number[]
  ): Promise<Outcome<(VersionBriefRead | null)[]>> {
    return this.#read(signed, async (m, a) => {
      if (versions.length > BRIEF_VERSIONS) {
        throw new TrustedError(
          'malformed',
          `a list asks about at most ${BRIEF_VERSIONS} versions at a time`
        );
      }
      const briefs: (VersionBriefRead | null)[] = [];
      for (const version of versions) {
        try {
          const why = await m.why(a, view, version, 0, BRIEF_WHYS);
          const { changed, hidden } = await m.changes(a, view, version);
          const stats =
            changed.length === 0
              ? []
              : await m.patchStats(
                  a,
                  view,
                  version,
                  changed.map((c) => c.path)
                );
          briefs.push({
            why,
            files: changed.length,
            hidden,
            lines: stats.map((s) => s?.lines ?? null),
          });
        } catch (error) {
          if (!(error instanceof MigrationError)) throw error;
          briefs.push(null);
        }
      }
      return briefs;
    });
  }

  // One part of a change: the files of `version` that changed, limited to
  // exactly the paths the signed action names, each as one NDJSON line (see
  // changeLines). The lines are streamed as they are built, never returned
  // as one value, since Workers RPC carries at most 32 MiB in one. The
  // first chunk is built before answering, so a part whose first batch
  // cannot be read is refused instead of starting a stream.
  async changePart(
    signed: Signed,
    view: string,
    version: number
  ): Promise<Outcome<ReadableStream<Uint8Array>>> {
    return this.#read(signed, async (m, a) => {
      const named = new Set(a.paths);
      const { changed } = await m.changes(a, view, version);
      const files = changed
        .filter((c) => named.has(c.path))
        .map((c) => ({
          path: c.path,
          kind: kindOf(c),
          before: c.before,
          after: c.after,
        }));
      const chunks = changeLines(m, a, view, version, files);
      return streamOf(await chunks.next(), chunks);
    });
  }

  /**
   * One call of the remote workspace API (`@thaddeus.run/workspace`), as
   * the Worker read it from a signed request. The authority checks the
   * credential and the proof against the action the call's input fixes, and
   * the workspace service does the rest. A call that would store something
   * new is refused at `storageLimit`, as a storing migration step is (see
   * #gate), once it is authorized, so a caller without a credential learns
   * nothing about the organization's storage. A request sent again is
   * answered from what it committed, also at the limit. A create or share
   * sent again also writes its index entries once more, a few dozen bytes
   * each, which belong to the change the limit already let through. The
   * answer is the call's result as a store record, ready to send, and a
   * refusal keeps its `details`.
   */
  async workspace(
    request: WorkspaceRequest,
    storageLimit: number | null
  ): Promise<Outcome<Uint8Array>> {
    this.#maybeFail('workspace');
    return this.#run(async () => {
      const { authority, workspaces, published } = this.#svc();
      const { body, op, ...route } = request;
      const result = await callWorkspace(
        {
          authority,
          workspaces: op === 'propose' ? published : workspaces,
          now: () => Date.now() + this.#clockOffset,
          storing: async (_, auth) => {
            if (storageLimit !== null) await this.#gate(storageLimit);
            if (
              op === 'land' &&
              route.workspace !== undefined &&
              this.#svc().ci !== undefined
            )
              await beforeLand(
                this.#svc(),
                auth,
                route.workspace,
                decodeBody(body)
              );
            if (op === 'write' || op === 'patch') {
              this.#saving.add(request);
              this.#saveEvents.dispatchEvent(
                new Event(`${request.repo}/${request.workspace}`)
              );
            }
          },
        },
        {
          ...route,
          op: op as WorkspaceOp,
          // The Worker signs every action for this object's own tenant.
          tenant: this.#tenant,
          input: decodeBody(body),
        }
      ).catch((error: unknown) => {
        // A stored record that is missing or wrong is a fault in this
        // object's storage, not something the caller did. The caller gets
        // its code with a 500; the log gets what happened.
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' && isFault(code)) {
          console.error(
            `workspace store fault in ${op} on ${request.repo}: ${String((error as Error).message)}`
          );
        }
        throw error;
      });
      return new Uint8Array(encodeRecord(result ?? null));
    }).finally(() => {
      if (this.#saving.delete(request)) {
        this.#saveEvents.dispatchEvent(
          new Event(`${request.repo}/${request.workspace}`)
        );
      }
    });
  }

  /**
   * Authorizes and serves one `/delivery/v1/(manifest|objects)` call inside
   * this tenant object. Storage keys remain inside `KeyCustody`, every path is
   * authorized and rechecked against current policy and revocations, and a
   * corrupt sealed-cache hit is evicted and recovered once from origin.
   */
  async delivery(request: DeliveryRpcRequest): Promise<Outcome<Uint8Array>> {
    this.#maybeFail('delivery');
    return this.#run(async () => {
      const { authority, workspaces, sealedCache, migrator } = this.#svc();
      const { token, proof, digest, input } = request;
      this.#mine(input.tenant);
      const read = await authority.authorize(
        token,
        {
          scope: 'read',
          tenant: this.#tenant,
          repo: input.repo,
          paths: input.paths,
          digest,
        },
        proof
      );
      const generation = await migrator.served(this.#tenant, input.repo);
      if (generation === null)
        throw new TrustedError('wrong_state', 'repository is not served');
      const bytes = await sealedCache
        .runScope(generation, () =>
          workspaces.delivery(
            read,
            input.at,
            proof.nonce,
            'want' in input ? input : undefined
          )
        )
        .catch((error: unknown) => {
          if (error instanceof MissingObjectError) {
            throw new WorkspaceError(
              'invalid_record',
              'referenced object is missing'
            );
          }
          throw error;
        });
      if (bytes.byteLength > DELIVERY_RESPONSE_LIMIT) {
        throw new WorkspaceError(
          'too_large',
          'delivery response exceeds limit'
        );
      }
      return bytes;
    });
  }

  /**
   * Issues a short-lived, read-only, repository- and path-scoped delivery
   * credential after validating the signed issue request, principal membership,
   * repository cutover state and optional workspace access.
   */
  async authorizeDelivery(
    repo: string,
    request: IssueRequest,
    proof: Proof,
    workspace?: string
  ): Promise<Outcome<DeliveryAuthorization>> {
    this.#maybeFail('authorizeDelivery');
    return this.#run(async () => {
      const { authority, agents, backend, migrator } = this.#svc();
      this.#mine(request.tenant);
      const { paths, except } = validateDeliveryIssueRequest(request, {
        service: authority.did,
        tenant: this.#tenant,
        repo,
      });
      const now = Date.now() + this.#clockOffset;
      verifyIssueProofSignature(request, proof);
      if (Math.abs(now - proof.timestamp) > PROOF_SKEW_MS) {
        throw new AuthorityError(
          'stale_proof',
          'the proof is too old or from the future'
        );
      }
      await authority.refresh(this.#tenant);
      const policy = authority.policy(this.#tenant);
      const principalMember = effectiveMembers(policy).find(
        (m) => m.subject === request.principal
      );
      if (principalMember === undefined) {
        throw new AuthorityError(
          'not_a_member',
          'principal is not a tenant member'
        );
      }
      // Check the whole request before revealing workspace membership.
      // Authority.issue checks again against current policy at issuance.
      const reads = principalMember.grants.filter(
        (g) => g.repo === repo && g.scopes.includes('read')
      );
      if (
        !coversDeliveryPaths(
          reads.flatMap((g) => (g.symbols === undefined ? g.paths : [])),
          reads.flatMap((g) => g.except ?? []),
          paths,
          except
        )
      ) {
        throw new AuthorityError(
          'policy_denied',
          'principal cannot read the requested paths'
        );
      }
      const generation = await migrator.served(this.#tenant, repo);
      if (generation === null) {
        throw new TrustedError('wrong_state', 'repository is not served');
      }
      if (workspace !== undefined) {
        if (!WORKSPACE_ID.test(workspace)) {
          throw new WorkspaceError('malformed', 'invalid workspace id');
        }
        const metaBytes = await backend.get(
          metaKey(this.#tenant, repo, workspace)
        );
        if (metaBytes === undefined) {
          throw new WorkspaceError('not_found', 'not found');
        }
        const meta = decodeRecord(metaBytes) as WorkspaceMeta;
        if (
          meta.tenant !== this.#tenant ||
          meta.repo !== repo ||
          meta.id !== workspace ||
          meta.generation !== generation
        ) {
          throw new WorkspaceError('not_found', 'not found');
        }
        if (meta.owner.subject !== request.subject) {
          let members: MembersRecord['members'] = [];
          for (let version = 1; ; version++) {
            const membersBytes = await backend.get(
              membersKey(this.#tenant, repo, workspace, version)
            );
            if (membersBytes === undefined) break;
            const record = decodeRecord(membersBytes) as MembersRecord;
            if (
              record.v !== 1 ||
              record.workspace !== workspace ||
              record.version !== version
            ) {
              throw new WorkspaceError(
                'invalid_record',
                'workspace membership record mismatch'
              );
            }
            members = record.members;
          }
          const member = members.find((m) => m.did === request.subject);
          if (member === undefined) {
            throw new WorkspaceError('not_found', 'not found');
          }
          assertWorkspaceMemberCovers(member, paths, except);
        }
      }
      const issued = await authority.issue(request, proof);
      if (issued.claims.kind !== 'human') agents.issued(issued.claims);
      const [grant] = issued.claims.grants;
      return {
        token: issued.token,
        expiresAt: issued.claims.expiresAt,
        service: authority.did,
        tenant: this.#tenant,
        repo,
        paths: grant.paths,
        except: grant.except ?? [],
      };
    });
  }

  /** Test hook: inspect or inject faults in the sealed-object delivery cache. */
  testDeliveryCache(mode: CacheFaultMode): Promise<SealedCacheStats> {
    if (this.env.HUB_TEST_HOOKS !== '1') {
      throw new AuthorityError(
        'scope_denied',
        'delivery cache control is a test hook, and this stage serves none'
      );
    }
    return Promise.resolve(this.#svc().sealedCache.testControl(mode));
  }

  /**
   * Every workspace of one repository with where it stands, a page at a
   * time, under a read authorization. The Worker has already decided the
   * viewer may see them all: it asks only for an organization's admins.
   * The answer names no path and holds no content.
   */
  async workspaceOverview(
    signed: Signed,
    after: string | null
  ): Promise<
    Outcome<{ workspaces: readonly WorkspaceOverview[]; next: string | null }>
  > {
    return this.#run(async () => {
      if (signed.action.scope !== 'read') {
        throw new AuthorityError('scope_denied', 'reading needs read');
      }
      return this.#svc().workspaces.overview(
        await this.#authorize(signed),
        after === null ? {} : { after }
      );
    });
  }

  async sharedWorkspaces(
    signed: Signed,
    after: string | null
  ): Promise<Outcome<ListResult>> {
    return this.#read(signed, async (_, auth) =>
      this.#svc().workspaces.list(auth, after === null ? {} : { after })
    );
  }

  async workspaceQueue(
    signed: Signed,
    workspace: string,
    after: number,
    limit?: number
  ): Promise<Outcome<ReviewPage>> {
    return this.#read(signed, (_, auth) =>
      reviewPage(this.#svc(), auth, workspace, after, limit)
    );
  }

  // The Worker signs only the paths of a proposal returned by workspaceQueue.
  // The authority checks the separate review or veto grant on every write.
  async decide(
    signed: Signed,
    target: {
      workspace: string;
      checkpoint: number;
      view: string;
      base: string;
    },
    decision: Decision,
    storageLimit: number
  ): Promise<Outcome<{ id: string }>> {
    return this.#run(async () => {
      const { authority, workspaces } = this.#svc();
      const auth = await this.#authorize(signed);
      const { workspace, checkpoint, view, base } = target;
      if (decision.action === 'approve') {
        const { id } = await workspaces.approve(
          auth,
          workspace,
          { checkpoint },
          {
            storing: async () => {
              await this.#gate(storageLimit);
              if (
                authority.policy(auth.tenant).version !== decision.policyVersion
              )
                throw new WorkspaceError('stale_result', 'Review changed');
            },
          }
        );
        return { id };
      }
      await this.#gate(storageLimit);
      if (decision.action === 'withdraw') {
        await authority.withdrawVeto(auth, { view, veto: decision.veto });
        return { id: decision.veto };
      }
      const { id } = await authority.veto(auth, {
        view,
        reason: decision.reason,
        attempt: decision.attempt,
        expected: { base, policyVersion: decision.policyVersion },
      });
      return { id };
    });
  }

  async postLand(
    signed: Signed,
    request: CIRequest,
    proofs: { read: Proof; edit: Proof; integrate: Proof },
    storageLimit: number | null
  ): Promise<Outcome<Uint8Array>> {
    return this.#run(async () => {
      const authorize = (scope: keyof typeof proofs) =>
        this.#authorize({
          ...signed,
          action: { ...signed.action, scope },
          proof: proofs[scope],
        });
      const execute = await this.#authorize(signed);
      if (execute.scope !== 'execute' || !execute.whole)
        throw new WorkspaceError('scope_denied', 'CI needs full access');
      const access = {
        execute,
        read: await authorize('read'),
        edit: await authorize('edit'),
        integrate: await authorize('integrate'),
        proof: proofs.read,
      };
      const next = this.#ciTail.then(async () => {
        if (storageLimit !== null) await this.#gate(storageLimit);
        return new Uint8Array(
          encodeRecord(await ciStep(this.#svc(), access, request))
        );
      });
      this.#ciTail = next.then(
        () => {},
        () => {}
      );
      return next;
    });
  }

  async workspaceCheck(
    signed: Signed,
    workspace: string,
    request: CheckRequest,
    readProof: Proof,
    editProof: Proof,
    storageLimit: number | null
  ): Promise<Outcome<Uint8Array>> {
    return this.#run(async () => {
      const execute = await this.#authorize(signed);
      const read = await this.#authorize({
        ...signed,
        action: { ...signed.action, scope: 'read' },
        proof: readProof,
      });
      const edit = await this.#authorize({
        ...signed,
        action: { ...signed.action, scope: 'edit' },
        proof: editProof,
      });
      if (storageLimit !== null) await this.#gate(storageLimit);
      const service = {
        ...this.#svc(),
        identity: await serviceSigner(this.env),
      };
      const state = await runCheck(
        this.env,
        service,
        workspace,
        read,
        edit,
        execute,
        request
      );
      return new Uint8Array(encodeRecord(state));
    });
  }

  async workspaceOutput(
    signed: Signed,
    request: OutputRequest
  ): Promise<Outcome<ReadableStream<Uint8Array>>> {
    return this.#read(signed, async (_, auth) => {
      const chunks = runOutput(this.#svc(), auth, request);
      return streamOf(await chunks.next(), chunks);
    });
  }

  async workspaceInspection(
    signed: Signed,
    request: InspectionRequest
  ): Promise<Outcome<WorkspaceInspection>> {
    return this.#read(signed, async (_, auth) => {
      const saving = () =>
        [...this.#saving].some(
          (save) => save.repo === auth.repo && save.workspace === request.id
        );
      if (request.pending !== undefined) {
        await this.#svc().workspaces.members(auth, request.id);
        if (request.pending === saving()) {
          await this.#waitForSave(`${auth.repo}/${request.id}`);
        }
      }
      return inspectWorkspace(this.#svc(), auth, request, saving);
    });
  }

  // A polling read would often arrive only after a short save finished.
  // Wake an open reader as the write starts or ends. The notification
  // carries no data and inspectWorkspace rechecks access after the wait.
  #waitForSave(key: string): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timeout);
        this.#saveEvents.removeEventListener(key, wake);
        resolve();
      };
      const timeout = setTimeout(wake, 5000);
      this.#saveEvents.addEventListener(key, wake);
    });
  }

  // One migration step: checks its scope and authorizes it, then, for a
  // step given `storageLimit`, checks the organization may store more, so a
  // caller without a credential learns nothing about its storage.
  async #step<T>(
    signed: Signed,
    step: string,
    run: (migrator: Migrator, authorization: Authorization) => Promise<T>,
    storageLimit?: number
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
      const authorization = await this.#authorize(signed);
      if (storageLimit !== undefined) await this.#gate(storageLimit);
      return run(this.#svc().migrator, authorization);
    });
  }

  /**
   * Refuses a step that would store more, in this order: while rows written
   * before the storage count are still being sized, since the totals are
   * too low then (usage_sizing); once the object's SQLite storage reaches
   * the fixed ceiling, whatever the limit (storage_full); once the
   * organization stores `limit` bytes or more (storage_limit). A step that
   * starts under the limit finishes, so one step's writes can pass it.
   * The refusals say what a rollback frees: it deletes a repository's
   * sealed files, revisions and patches and keeps the evidence, which
   * holds most of its bytes (Migrator.rollback).
   */
  async #gate(limit: number): Promise<void> {
    const backend = this.#svc().backend;
    const usage = backend.usage();
    if (!usage.sized) {
      // The alarm sizes the rows. Should it have stopped, as after an
      // alarm that failed every retry, or wait for its next daily run,
      // this starts it again now.
      const armed = await this.ctx.storage.getAlarm();
      if (
        !backend.sizingIsManual() &&
        (armed === null || armed > Date.now() + 1000)
      ) {
        await this.ctx.storage.setAlarm(Date.now());
      }
      throw new TrustedError(
        'usage_sizing',
        'ThadHub is still counting what this organization stores; try again in a few seconds'
      );
    }
    const ceiling = this.#ceiling ?? STORAGE_CEILING;
    if (this.ctx.storage.sql.databaseSize >= ceiling) {
      throw new TrustedError(
        'storage_full',
        "this organization holds as much as ThadHub can store for one organization. A rollback frees only a repository's sealed files and patches, not its evidence"
      );
    }
    if (usage.bytes >= limit) {
      throw new TrustedError(
        'storage_limit',
        `this organization has reached its storage limit of ${formatBytes(limit)}; ask for a higher limit. A rollback frees only a repository's sealed files and patches, not its evidence`
      );
    }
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

  // Test hook, for the change page measurements: replaces the stored
  // patches of changed paths from `offset` of one version with patches of
  // `seededSides`, `lines` lines on each side, through the migrator and key
  // custody (Migrator.seedPatches). One call seeds at most `seedFiles` of
  // them, within SEED_SIDE_LINES a side. `signed` is an edit over the whole
  // repository.
  async testSeedPatches(
    signed: Signed,
    view: string,
    version: number,
    lines: number,
    slice: { readonly offset: number; readonly limit: number }
  ): Promise<Outcome<{ seeded: number; total: number }>> {
    return this.#run(async () => {
      // The route answers only on test stages; this refuses on its own too.
      if (this.env.HUB_TEST_HOOKS !== '1') {
        throw new AuthorityError(
          'scope_denied',
          'seeding patches is a test hook, and this stage serves none'
        );
      }
      const { action } = signed;
      if (action.scope !== 'edit' || !isWhole(action)) {
        throw new AuthorityError(
          'scope_denied',
          'seeding patches needs edit over the whole repository'
        );
      }
      if (
        !Number.isSafeInteger(lines) ||
        lines < 1 ||
        lines > SEED_SIDE_LINES
      ) {
        throw new AuthorityError(
          'malformed',
          `a seeded side holds 1 to ${SEED_SIDE_LINES} lines`
        );
      }
      return this.#svc().migrator.seedPatches(
        await this.#authorize(signed),
        view,
        version,
        { offset: slice.offset, limit: seedFiles(lines, slice.limit) },
        (change) => seededSides(change, lines)
      );
    });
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

  // Test hook: sets the fixed ceiling to `bytes` of SQLite storage in place
  // of STORAGE_CEILING, or puts it back with null. It lasts until the object
  // is evicted.
  async testCeiling(bytes: number | null): Promise<void> {
    this.#ceiling = bytes ?? undefined;
  }

  // Test hook: runs the alarm now, as Cloudflare would, and answers when
  // the next one is armed.
  async testAlarm(): Promise<{ next: number | null }> {
    await this.alarm();
    return { next: await this.ctx.storage.getAlarm() };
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

  // Test hook: puts the object in the state of one written before the
  // storage count (DurableBackend.testUnsize). Unless `manual`, the alarm
  // sizes it again from a second from now, as when such an object opens;
  // the delay lets a test see it unsized first.
  async testUnsize(manual: boolean): Promise<void> {
    this.#svc().backend.testUnsize(manual);
    if (!manual) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  // Test hook: a recount (storageRecount). With `manual`, the alarm leaves
  // the scan alone, so a test sees the recount under way and drives it a
  // slice at a time.
  async testRecount(manual: boolean): Promise<void> {
    if (!manual) return this.storageRecount();
    const backend = this.#svc().backend;
    backend.recount();
    backend.testHoldSizing();
  }

  // Test hook: deletes one row as a Worker from before the storage count
  // would (DurableBackend.testDropOne). The hook then evicts the object, so
  // it opens again as after a rollback and a new deploy.
  async testDropOne(key: string): Promise<void> {
    await this.#svc().backend.testDropOne(key);
  }

  // Test hook: one slice of the sizing scan, of at most `maxRows` rows.
  // Answers whether sizing is done.
  async testSizeSlice(maxRows: number): Promise<boolean> {
    return this.#svc().backend.sizeSlice(maxRows);
  }

  // Test hook: writes one row as a Worker from before the storage count
  // would (DurableBackend.testUnsizeOne). The hook then evicts the object in
  // a call of its own, since an abort in this one could drop the write
  // before it is stored, so the object opens again as after a rollback and
  // a new deploy.
  async testUnsizeOne(key: string, value?: string): Promise<void> {
    await this.#svc().backend.testUnsizeOne(
      key,
      value === undefined ? undefined : new TextEncoder().encode(value)
    );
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
      const { code, details } = error as { code?: unknown; details?: unknown };
      if (error instanceof Error && typeof code === 'string') {
        return {
          ok: false,
          code,
          message: error.message,
          ...(details !== null && typeof details === 'object'
            ? { details: JSON.stringify(details) }
            : {}),
        };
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
      case 'putIf':
        try {
          return await b.putIf(
            key,
            bytes(),
            probe.absent === true
              ? { absent: true }
              : { version: probe.version ?? '' }
          );
        } catch (error) {
          if (error instanceof BackendError) {
            return { thrown: error.code, message: error.message };
          }
          throw error;
        }
      case 'getVersioned': {
        const versioned = await b.getVersioned(key);
        if (versioned === undefined) return null;
        return {
          value: toBase64(versioned.bytes),
          version: versioned.version,
        };
      }
      case 'conditionalWrites':
        return b.conditionalWrites;
      case 'breakWrites':
        b.testBreakWrites(probe.broken === true);
        return null;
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
      case 'scan': {
        const scan = await b.openScan(probe.prefix ?? '');
        const pages: (readonly string[])[] = [];
        try {
          for (;;) {
            const page = await scan.read(probe.count ?? 1000);
            pages.push(page.keys);
            if (page.done) return pages;
          }
        } finally {
          await scan.close();
        }
      }
      case 'delete':
        await b.delete(key);
        return null;
      case 'consumeNonce':
        if (probe.nonce === undefined) throw new Error('nonce missing');
        return b.consumeNonce(probe.nonce);
      // Simulate a missing R2 object while retaining its SQLite reference.
      case 'dropObject': {
        const { r2 } = this.ctx.storage.sql
          .exec<{ r2: string | null }>('SELECT r2 FROM kv WHERE k = ?', key)
          .one();
        if (r2 === null) throw new Error('expected an R2-backed record');
        await this.env.CONTENT.delete(r2);
        return null;
      }
      case 'inspect': {
        const row = this.ctx.storage.sql
          .exec<{ r2: string | null }>('SELECT r2 FROM kv WHERE k = ?', key)
          .toArray()[0];
        const objects = await this.env.CONTENT.list({
          prefix: `${this.#tenant}/`,
        });
        return { r2: row?.r2 ?? null, r2Objects: objects.objects.length };
      }
      // The names of the kv table's indexes.
      case 'indexes':
        return this.ctx.storage.sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'kv' ORDER BY name"
          )
          .toArray()
          .map((r) => r.name);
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
      case 'watchReads':
        b.watchReads();
        return null;
      case 'reads':
        return b.takeReads();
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

// What a change did to one file.
type Kind = StoredFilePatch['kind'];

// A changed file of one part: its path, its kind and its content id on each
// side, null where the file is absent, as `changes` gives them.
interface PartFile {
  readonly path: string;
  readonly kind: Kind;
  readonly before: string | null;
  readonly after: string | null;
}

// The most files one patchesAt call opens.
const PATCH_BATCH = 50;

// The most bytes of stored patch text one patchesAt call opens, going by
// the sizes stored with the patches.
const BATCH_TEXT_BYTES = 16 * 1024 * 1024;

// The most versions one `briefs` call answers, and how many of a version's
// operations with a why it reads for each, so one line of a list never
// costs a whole page of the why.
export const BRIEF_VERSIONS = 8;
const BRIEF_WHYS = 20;

/** What a list of versions needs of one version (see `briefs`). */
export interface VersionBriefRead {
  readonly why: VersionWhy;
  // The files the authorization reads that the version changed, and how
  // many more it changed that the authorization does not read.
  readonly files: number;
  readonly hidden: number;
  // The lines stored beside each of those files' patches, null where a
  // patch has none.
  readonly lines: (PatchStats['lines'] | null)[];
}

// The most files one countLines call counts, and the bytes of patch text
// and file content after which it ends, so one call's work is bounded
// whatever the size of the change. The file that passes the bytes is still
// opened whole, and a file is at most 16 MiB.
const COUNT_PATCHES = 500;
const COUNT_BYTES = 4 * 1024 * 1024;

// The most characters of patch text in one streamed chunk.
const CHUNK_CHARS = 1024 * 1024;

const encoder = new TextEncoder();

function kindOf(change: FileChange): Kind {
  if (change.before === null) return 'added';
  return change.after === null ? 'deleted' : 'modified';
}

/**
 * The lines of one part of a change, as bytes in chunks. Each line is
 * `{"path","kind","binary","patch"}` and a newline, in the order of `files`.
 * `patch` is the file's patch in git's format, or null for a binary file.
 *
 * A file with a stored patch gets it: its stored text, or for a whole patch
 * the text wholeFilePatch builds from both versions, unless the two sides
 * together pass READ_AT_BUDGET; that one is sent with patch null and binary
 * false, too large to show (see wholePatch). A file without a stored patch,
 * as in a repository migrated before patches were built,
 * gets patchFor of both versions, read under READ_AT_BUDGET per version for
 * the whole part; one that would pass it is sent with patch null and binary
 * false, too large to show. Both sides of a file are opened by the content
 * ids in `files` (Migrator.readContent), so a part reads the version's file
 * list once, in `changes`, however many files it builds. Every read goes
 * through the migrator, so custody records it.
 */
async function* changeLines(
  m: Migrator,
  a: Authorization,
  view: string,
  version: number,
  files: readonly PartFile[]
): AsyncGenerator<Uint8Array> {
  const budget = { before: 0, after: 0 };
  const sizes = await m.patchSizes(
    a,
    view,
    version,
    files.map((f) => f.path)
  );
  const sizeOf = new Map(files.map((f, i) => [f.path, sizes[i] ?? null]));
  for (const batch of batches(files, sizes)) {
    const stored = await m.patchesAt(
      a,
      view,
      version,
      batch.map((f) => f.path)
    );
    for (const [j, file] of batch.entries()) {
      const patch = stored[j] ?? null;
      // Its text is not held past its own line.
      stored[j] = null;
      if (patch === null) {
        const computed = await computedPatch(m, a, file, budget);
        yield* lineOf(
          file,
          computed?.binary ?? false,
          computed === null ? null : computed.text
        );
      } else if (patch.binary || !patch.whole) {
        yield* lineOf(patch, patch.binary, patch.text);
      } else {
        const size = sizeOf.get(file.path) ?? null;
        yield* lineOf(patch, false, await wholePatch(m, a, file, size));
      }
    }
  }
}

// The files of a part in groups for patchesAt, in order: at most
// PATCH_BATCH files and BATCH_TEXT_BYTES of stored size. A file with no
// stored size, such as one whose patch was built before sizes were stored,
// is opened alone, since its text may be as large as a patch gets.
function batches(
  files: readonly PartFile[],
  sizes: readonly (number | null)[]
): PartFile[][] {
  const out: PartFile[][] = [];
  let batch: PartFile[] = [];
  let bytes = 0;
  const close = () => {
    if (batch.length > 0) out.push(batch);
    batch = [];
    bytes = 0;
  };
  for (const [i, file] of files.entries()) {
    const size = sizes[i] ?? null;
    if (
      size === null ||
      batch.length >= PATCH_BATCH ||
      bytes + size > BATCH_TEXT_BYTES
    ) {
      close();
    }
    batch.push(file);
    bytes += size ?? 0;
    if (size === null) close();
  }
  close();
  return out;
}

// A stored whole patch's text, built from both sides of the file, or null
// when the two sides together pass READ_AT_BUDGET: building it holds both
// sides and the text at once, which near 16 MiB a side risks the object's
// 128 MB isolate. `stored` is the patch's size from its patch-size record.
// A whole patch is both sides and more, so one within the budget has sides
// within it and is built at once. Any other is checked against the sides'
// stored facts first, and one they show is over is never opened. A side
// with no facts, uploaded before they were stored, is opened, and checked
// before the text is built. The two sides are released when it returns,
// before the text is streamed.
async function wholePatch(
  m: Migrator,
  a: Authorization,
  file: PartFile,
  stored: number | null
): Promise<string | null> {
  if (stored === null || stored > READ_AT_BUDGET) {
    const refs = (['before', 'after'] as const).flatMap((which) => {
      const contentId = file[which];
      return contentId === null ? [] : [{ path: file.path, contentId }];
    });
    const facts = await m.contentFacts(a, refs);
    const known = facts.reduce((sum, f) => sum + (f?.size ?? 0), 0);
    if (known > READ_AT_BUDGET) return null;
  }
  const before = await sideOf(m, a, file, 'before');
  if ((before?.byteLength ?? 0) > READ_AT_BUDGET) return null;
  const after = await sideOf(m, a, file, 'after');
  const bytes = (before?.byteLength ?? 0) + (after?.byteLength ?? 0);
  if (bytes > READ_AT_BUDGET) return null;
  return wholeFilePatch(file.path, file.kind, before, after);
}

// One side of a changed file, opened by the content id `changes` gave it,
// or null where the file is absent on that side.
function sideOf(
  m: Migrator,
  a: Authorization,
  file: PartFile,
  which: 'before' | 'after'
): Promise<Uint8Array | null> {
  const contentId = file[which];
  return contentId === null
    ? Promise.resolve(null)
    : m.readContent(a, { path: file.path, contentId });
}

// A file's patch worked out from both versions, for a file with no stored
// patch, or null when either version would pass what the part may still
// read of it. Each version is read and counted on its own, as pages did.
async function computedPatch(
  m: Migrator,
  a: Authorization,
  file: PartFile,
  budget: { before: number; after: number }
): Promise<{ binary: boolean; text: string | null } | null> {
  const side = async (
    which: 'before' | 'after'
  ): Promise<Uint8Array | null | undefined> => {
    if (file[which] === null) return null;
    if (budget[which] >= READ_AT_BUDGET) return undefined;
    const bytes = await sideOf(m, a, file, which);
    if (bytes === null) return null;
    if (budget[which] + bytes.byteLength > READ_AT_BUDGET) return undefined;
    budget[which] += bytes.byteLength;
    return bytes;
  };
  const before = await side('before');
  const after = await side('after');
  if (before === undefined || after === undefined) return null;
  const { binary, text } = patchFor(file.path, before, after);
  return { binary, text };
}

// One NDJSON line for a file. The patch text goes out in chunks of at most
// CHUNK_CHARS characters, each escaped on its own, so a 32 MiB patch is
// never also held as one JSON string or one byte array.
function* lineOf(
  file: { readonly path: string; readonly kind: Kind },
  binary: boolean,
  patch: string | null
): Generator<Uint8Array> {
  const head = JSON.stringify({
    path: file.path,
    kind: file.kind,
    binary,
  }).slice(0, -1);
  if (patch === null) {
    yield encoder.encode(`${head},"patch":null}\n`);
    return;
  }
  yield encoder.encode(`${head},"patch":"`);
  for (let at = 0; at < patch.length; ) {
    let end = Math.min(patch.length, at + CHUNK_CHARS);
    // A surrogate pair stays in one chunk.
    const last = patch.charCodeAt(end - 1);
    if (end < patch.length && last >= 0xd8_00 && last <= 0xdb_ff) end -= 1;
    yield encoder.encode(JSON.stringify(patch.slice(at, end)).slice(1, -1));
    at = end;
  }
  yield encoder.encode('"}\n');
}

// A byte stream that starts with `first`, already taken from `chunks`, and
// then takes one chunk each time its reader wants more, so a part is built
// only as fast as it is read. A failure part way ends the stream with an
// error, so the reader gets a part short of its count, never a wrong line;
// it is logged by its code alone, which names no path.
function streamOf(
  first: IteratorResult<Uint8Array>,
  chunks: AsyncGenerator<Uint8Array>
): ReadableStream<Uint8Array> {
  let pending: IteratorResult<Uint8Array> | undefined = first;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = pending ?? (await chunks.next());
        pending = undefined;
        if (next.done === true) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        console.error(
          `a response stream stopped: ${typeof code === 'string' ? code : (error as Error).name}`
        );
        throw error;
      }
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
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

// Base64 of a value of any size. The bytes go to String.fromCharCode in
// slices, since one call with every byte as an argument overflows the stack.
function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(text);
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
