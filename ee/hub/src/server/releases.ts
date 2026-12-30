import type {
  EvidenceRecord,
  Grant,
  PrincipalKind,
} from '@thaddeus.run/authority';
import { ready } from '@thaddeus.run/identity';
import {
  decodeHeadRecord,
  type HeadRecord,
  verifyHeadChain,
} from '@thaddeus.run/log';
import { type Release, verifyRelease } from '@thaddeus.run/platform';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { and, eq } from 'drizzle-orm';

import {
  type Outcome,
  type Signed,
  tenantOf,
  TrustedError,
} from '../trusted/client';
import {
  type CreateReleaseInput,
  parseCreateRelease,
  type ReleaseArtifact,
  type ReleaseCandidate,
  type ServiceReleaseRecord,
  type StoredReleaseSummary,
} from '../trusted/releases';
import { authorizeWeb, forgetPublicCredential } from './authorize';
import { db, hubEnv } from './context';
import { repositories } from './db/schema';
import { errorResponse, HubError, notFound } from './errors';
import { orgLimits } from './limits';
import {
  decodeBody as decodeRecordBody,
  orNone,
  payerOf,
  REPO,
  requireOrg,
  UNAUTHENTICATED,
} from './machine';
import { membership, membershipOrMoved, type Org, withHandles } from './orgs';
import { type OpenRepo, releaseSource, VIEW, type Viewer } from './repo';
import { jsonBody } from './session';
import { boundedBody, requestDigest, signedHeaders } from './signed-request';
import { charge, unauthenticated } from './usage';
import { type KeyName, nameKeys } from './why';

type SignedRelease = Omit<Release, 'sig'> & { sig: string };

export type SourceTag = {
  readonly tag: string;
  readonly origin: 'source';
} & (
  | {
      readonly state: 'verified';
      readonly id: string;
      readonly signer: string;
      readonly at: string;
      readonly view: string;
    }
  | { readonly state: 'unverified' }
);

export type ServiceTag = {
  readonly tag: string;
  readonly origin: 'service';
} & (
  | {
      readonly state: 'verified';
      readonly id: string;
      readonly service: string;
      readonly at: number;
      readonly view: string;
      readonly version: number;
    }
  | { readonly state: 'unverified' }
);

export type Tag = SourceTag | ServiceTag;

export interface PresentedEvidence {
  readonly id: string;
  readonly kind: 'approval' | 'check';
  readonly policyVersion: number;
  readonly at: number;
  readonly check: {
    readonly name: string;
    readonly outcome: 'pass' | 'fail';
    readonly run?: number;
  } | null;
  readonly actorKind: PrincipalKind;
  readonly requestedBy: KeyName;
  readonly onBehalfOf: KeyName | null;
}

export interface PresentedServiceRelease {
  readonly id: string;
  readonly repo: string;
  readonly tag: string;
  readonly view: string;
  readonly version: number;
  readonly head: string;
  readonly revision: string;
  readonly policyVersion: number;
  readonly service: string;
  readonly at: number;
  readonly attempt: string;
  readonly kind: PrincipalKind;
  readonly requestedBy: KeyName;
  readonly onBehalfOf: KeyName | null;
  readonly signedBy: KeyName[];
  readonly evidence: PresentedEvidence[];
  readonly notes: string | null;
  readonly artifacts: readonly ReleaseArtifact[];
}

export interface CreatedServiceRelease extends Omit<
  PresentedServiceRelease,
  'evidence'
> {
  readonly evidence: readonly string[];
}

export type Releases =
  | { readonly kind: 'failed' }
  | {
      readonly kind: 'list';
      readonly tags: Tag[];
      readonly next: string | null;
      readonly sourceFailed: boolean;
      readonly candidate: ReleaseCandidate | null;
    }
  | {
      readonly kind: 'detail';
      readonly entry: SourceTag;
      readonly release: SignedRelease | null;
    }
  | {
      readonly kind: 'service-detail';
      readonly entry: ServiceTag;
      readonly release: PresentedServiceRelease | null;
    };

const SPENT = new Set(['expired', 'revoked', 'bad_credential']);
const WEB_NOT_YOURS = new Set([
  'not_a_member',
  'unknown_tenant',
  'scope_denied',
  'policy_denied',
  'revoked',
  'wrong_tenant',
]);
const RELEASE_BODY_LIMIT = 2 * 1024 * 1024;
const SIZING_RETRY_AFTER = 5;

function tenantValue<T>(open: OpenRepo, outcome: Outcome<T>): T {
  if (outcome.ok) return outcome.value;
  if (open.public && SPENT.has(outcome.code)) {
    forgetPublicCredential(open.orgId, open.repo);
  }
  throw notFound();
}

function releaseStatus(code: string): number {
  switch (code) {
    case 'too_large':
      return 413;
    case 'usage_sizing':
      return 503;
    case 'replay_capacity':
      return 429;
    case 'unknown_tenant':
      return 404;
    case 'stale_head':
    case 'stale_result':
    case 'stale_evidence':
    case 'exists':
    case 'attempt_reused':
    case 'conflict':
    case 'wrong_state':
      return 409;
    case 'malformed':
    case 'invalid_claim':
      return 400;
    case 'invalid_record':
      return 500;
    default:
      return 403;
  }
}

// Only the operator can choose where the Worker connects. Consent alone
// cannot direct a request to an arbitrary host, path or redirect target.
function allowedOrigin(server: string): string | null {
  const origins = hubEnv()
    .HUB_RELEASE_ORIGINS?.split(',')
    .map((s) => s.trim());
  const origin = server.replace(/\/$/, '');
  if (origins?.includes(origin) !== true) return null;
  const url = new URL(origin);
  const local =
    __HUB_LOCAL__ &&
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return url.origin === origin && (url.protocol === 'https:' || local)
    ? origin
    : null;
}

function isResponseBody(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Count decoded response bytes across all pages, including chunked replies.
// A truncated or oversized catalog must never look like an empty repository.
function sourceReader(base: string) {
  const signal = AbortSignal.timeout(8_000);
  let requests = 32;
  // The keyless API can pack 16 MiB into a single page. Reserve that
  // much for releases in addition to the signed view and scan overhead.
  let remaining = (16 + 4) * 1024 * 1024;
  let batch = 100;
  return async function read(
    path: string,
    tag?: string
  ): Promise<Record<string, unknown>> {
    if (requests-- === 0) throw new Error('Too many source pages');
    const url = new URL(base + path);
    const limit = path.startsWith('/views') ? batch : Math.min(batch, 16);
    if (tag === undefined) url.searchParams.set('limit', String(limit));
    const response = await fetch(url, { redirect: 'manual', signal });
    if (response.body === null) throw new Error('Release source unavailable');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) {
        await reader.cancel();
        throw new Error('Release catalog too large');
      }
      text += decoder.decode(value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    if (!isResponseBody(body)) throw new Error('Malformed source response');
    if (response.status === 200) return body;
    // The source checks the limit before consuming a cursor. Carry the
    // smaller batch through the rest of this read, including the audit list.
    if (
      tag === undefined &&
      response.status === 400 &&
      body.code === 'invalid_pagination' &&
      limit > 1
    ) {
      batch = Math.floor(limit / 2);
      return read(path);
    }
    if (response.status === 404 && body.error === `no release tag ${tag}`)
      throw notFound();
    // The detail API withholds corrupt records. A generic outage must
    // never turn into a verdict on a release.
    if (
      response.status === 500 &&
      body.error === `stored release ${tag} is invalid`
    )
      return { release: null };
    throw new Error('Release source unavailable');
  };
}

// verifyRelease validates every signed field, the content id and the DID
// signature. Project only those fields, even if the source appended others.
function signedRecord(
  wire: string,
  repo: string,
  tag: string
): SignedRelease | null {
  try {
    const record = decodeRecord(Buffer.from(wire, 'base64')) as Release;
    if (!verifyRelease(record) || record.repo !== repo || record.tag !== tag)
      return null;
    const { id, view, at, heads, commits, notes, artifacts, signed_by, sig } =
      record;
    return {
      repo,
      tag,
      view,
      at,
      heads,
      commits,
      notes,
      artifacts: artifacts.map(({ name, uri, sha256, size, mediaType }) => ({
        name,
        uri,
        sha256,
        size,
        mediaType,
      })),
      id,
      signed_by,
      sig: Buffer.from(sig).toString('base64'),
    };
  } catch {
    return null;
  }
}

type ReadSource = ReturnType<typeof sourceReader>;

// Ask for explicit batches even when the source defaults to one item.
// Drain each one-use cursor so a view read cannot strand a source slot.
async function* viewPages(read: ReadSource, path: string) {
  let next: string | null = null;
  do {
    const page = await read(next === null ? path : path + '?cursor=' + next);
    yield page;
    next = page.nextCursor === null ? null : cursor(page.nextCursor);
  } while (next !== null);
}

// A name can be reused even by the same owner. Read the current signed
// head without opening history unless we need to prove a longer extension
// of the exact view and version pinned by the migration.
async function checkSource(
  read: ReadSource,
  {
    repo,
    owner,
    view,
    head,
    version,
  }: Awaited<ReturnType<typeof releaseSource>>
) {
  let current: HeadRecord | undefined;
  for await (const page of viewPages(read, '/views')) {
    if (!isResponseBody(page.views)) throw new Error('Missing views');
    if (Object.hasOwn(page.views, view))
      current = decodeHeadRecord(page.views[view]);
  }
  if (
    current === undefined ||
    current.owner !== owner ||
    current.repo !== repo ||
    current.view !== view ||
    current.version < version
  )
    throw new Error('Source changed');
  if (current.id === head || current.previous === head) return;

  const chain: HeadRecord[] = [];
  for await (const page of viewPages(
    read,
    '/views/' + encodeURIComponent(view)
  )) {
    if (!Array.isArray(page.chain)) throw new Error('Missing head chain');
    for (const record of page.chain) chain.push(decodeHeadRecord(record));
  }
  if (
    chain[version]?.id !== head ||
    chain.at(-1)?.id !== current.id ||
    !verifyHeadChain(chain, { repo, owner, view }).ok
  )
    throw new Error('Source history changed');
}

const SERVICE_CURSOR_PREFIX = 'svc:';
// oxlint-disable-next-line no-control-regex
const CURSOR_CONTROL = /[\u0000-\u001f\u007f]/;

function encodeServiceCursor(tag: string): string {
  return `${SERVICE_CURSOR_PREFIX}${Buffer.from(tag, 'utf8').toString('base64url')}`;
}

function decodeServiceCursor(value: string): string | null {
  if (!value.startsWith(SERVICE_CURSOR_PREFIX)) return null;
  const encoded = value.slice(SERVICE_CURSOR_PREFIX.length);
  if (encoded === '' || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) return null;
    const tag = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (
      tag.length === 0 ||
      tag.length > 256 ||
      tag.trim() !== tag ||
      tag === '.' ||
      tag === '..' ||
      CURSOR_CONTROL.test(tag)
    ) {
      return null;
    }
    return tag;
  } catch {
    return null;
  }
}

async function filterSourceCollisions(
  open: OpenRepo,
  tenant: ReturnType<typeof tenantOf>,
  tags: readonly SourceTag[]
): Promise<SourceTag[]> {
  if (tags.length === 0) return [];
  const existing = new Set(
    tenantValue(
      open,
      await tenant.existingReleaseTags(
        await open.sign(open.paths, open.except),
        tags.map((t) => t.tag)
      )
    )
  );
  return tags.filter((t) => !existing.has(t.tag));
}

function cursor(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w-]{43}$/.test(value))
    throw new Error('Invalid source cursor');
  return value;
}

function sourceSummary(tag: string, release: SignedRelease | null): SourceTag {
  return release === null
    ? { tag, origin: 'source', state: 'unverified' }
    : {
        tag,
        origin: 'source',
        state: 'verified',
        id: release.id,
        signer: release.signed_by,
        at: release.at,
        view: release.view,
      };
}

function serviceSummary(entry: StoredReleaseSummary): ServiceTag {
  if (entry.state === 'unverified') {
    return { tag: entry.tag, origin: 'service', state: 'unverified' };
  }
  return {
    tag: entry.tag,
    origin: 'service',
    state: 'verified',
    id: entry.release.id,
    service: entry.release.service,
    at: entry.release.at,
    view: entry.release.view,
    version: entry.release.version,
  };
}

async function presentServiceRelease(
  release: ServiceReleaseRecord,
  evidence: readonly EvidenceRecord[],
  orgId: string,
  viewer: { readonly member: boolean; readonly admin: boolean }
): Promise<PresentedServiceRelease> {
  const dids = [
    release.requestedBy.subject,
    release.requestedBy.principal,
    ...release.actorClaims.map((c) => c.did),
    ...evidence.flatMap((e) => [
      e.requestedBy.subject,
      e.requestedBy.principal,
    ]),
  ];
  const names = await nameKeys(dids, orgId, viewer);
  return {
    id: release.id,
    repo: release.repo,
    tag: release.tag,
    view: release.view,
    version: release.version,
    head: release.head,
    revision: release.revision,
    policyVersion: release.policyVersion,
    service: release.service,
    at: release.at,
    attempt: release.attempt,
    kind: release.requestedBy.kind,
    requestedBy: names(release.requestedBy.subject),
    onBehalfOf:
      release.requestedBy.principal === release.requestedBy.subject
        ? null
        : names(release.requestedBy.principal),
    signedBy: release.actorClaims.map((c) => names(c.did)),
    evidence: evidence.map((rec) => ({
      id: rec.id,
      kind: rec.kind,
      policyVersion: rec.policyVersion,
      at: rec.at,
      check: rec.check,
      actorKind: rec.requestedBy.kind,
      requestedBy: names(rec.requestedBy.subject),
      onBehalfOf:
        rec.requestedBy.principal === rec.requestedBy.subject
          ? null
          : names(rec.requestedBy.principal),
    })),
    notes: release.notes,
    artifacts: release.artifacts,
  };
}

async function presentCreatedRelease(
  release: ServiceReleaseRecord,
  orgId: string,
  viewer: { readonly member: boolean; readonly admin: boolean }
): Promise<CreatedServiceRelease> {
  const presented = await presentServiceRelease(release, [], orgId, viewer);
  return {
    ...presented,
    evidence: release.evidence,
  };
}

// The normal list omits damaged tags. Read a bounded page of the audit
// feed instead. Even an empty scan can have a continuation.
async function listSourceTags(
  read: ReadSource,
  repo: string,
  after?: string
): Promise<{ tags: SourceTag[]; next: string | null }> {
  const tags = new Map<string, SourceTag>();
  let next = after ?? null;
  do {
    const body = await read(
      '/releases?verify=1' + (next === null ? '' : '&cursor=' + cursor(next))
    );
    if (!Array.isArray(body.records) || body.records.length > 16)
      throw new Error('Malformed release page');
    for (const item of body.records) {
      if (typeof item?.key !== 'string' || typeof item.record !== 'string')
        throw new Error('Malformed release entry');
      const tag = decodeURIComponent(item.key);
      if (tag === '' || encodeURIComponent(tag) !== item.key || tags.has(tag))
        throw new Error('Invalid release key');
      tags.set(tag, sourceSummary(tag, signedRecord(item.record, repo, tag)));
    }
    next = body.nextCursor === null ? null : cursor(body.nextCursor);
  } while (tags.size === 0 && next !== null);
  return { tags: [...tags.values()], next };
}

function canIntegrateWholeRepo(
  grants: readonly Grant[],
  repo: string
): boolean {
  const mine = grants.filter(
    (g) => g.repo === repo && g.scopes.includes('integrate')
  );
  return (
    mine.some((g) => g.symbols === undefined && g.paths.includes('**')) &&
    mine.every((g) => (g.except?.length ?? 0) === 0)
  );
}

// Only a signed-in member with whole-repository integrate access sees the
// release candidate. Always sign with the member's own web key, never the
// public reader, even on a public repository.
async function loadReleaseCandidate(
  viewer: Viewer,
  handle: string | undefined,
  open: OpenRepo
): Promise<ReleaseCandidate | null> {
  if (viewer === null || !open.member || handle === undefined) return null;
  const mine = await membership(handle, viewer.user.id);
  if (
    mine === null ||
    mine.id !== open.orgId ||
    !canIntegrateWholeRepo(mine.grants, open.repo)
  ) {
    return null;
  }
  try {
    const signed = await authorizeWeb(viewer, handle, {
      scope: 'integrate',
      repo: open.repo,
      paths: ['**'],
    });
    const outcome = await tenantOf(hubEnv(), open.orgId).releaseCandidate(
      signed,
      VIEW
    );
    return outcome.ok ? outcome.value : null;
  } catch (error) {
    if (error instanceof HubError && error.status === 404) return null;
    if (error instanceof TrustedError) return null;
    throw error;
  }
}

async function readSourcePage(
  open: OpenRepo,
  tag?: string,
  after?: string
): Promise<
  | { kind: 'disabled' }
  | { kind: 'failed' }
  | { kind: 'list'; tags: SourceTag[]; next: string | null }
  | { kind: 'detail'; entry: SourceTag; release: SignedRelease | null }
> {
  const source = await releaseSource(open);
  try {
    const origin = allowedOrigin(source.server);
    if (origin === null) return { kind: 'disabled' };
    if ([source.repo, source.view].some((s) => s === '.' || s === '..'))
      return { kind: 'failed' };
    const read = sourceReader(
      `${origin}/repos/${encodeURIComponent(source.repo)}`
    );
    await ready();
    await checkSource(read, source);
    if (tag === undefined) {
      return {
        kind: 'list',
        ...(await listSourceTags(read, source.repo, after)),
      };
    }
    const body = await read('/releases/' + encodeURIComponent(tag), tag);
    if (body.release !== null && typeof body.release !== 'string')
      throw new Error('Malformed release');
    const release =
      body.release === null
        ? null
        : signedRecord(body.release, source.repo, tag);
    return { kind: 'detail', entry: sourceSummary(tag, release), release };
  } catch (error) {
    if (error instanceof HubError) throw error;
    return { kind: 'failed' };
  }
}

/**
 * Loads the Releases page or `/api/releases` response for a repository:
 * ThadHub's own policy-authorized service releases, the integrator's release
 * candidate when authorized, and any live source releases allowed by
 * `HUB_RELEASE_ORIGINS`.
 */
export async function loadReleases(
  open: OpenRepo,
  tag?: string,
  after?: string,
  viewer: Viewer = null,
  handle?: string
): Promise<Releases> {
  const tenant = tenantOf(hubEnv(), open.orgId);

  if (tag !== undefined) {
    if (typeof tag !== 'string' || tag === '' || tag === '.' || tag === '..')
      throw notFound();
    const detail = tenantValue(
      open,
      await tenant.getRelease(await open.sign(open.paths, open.except), tag)
    );
    if (detail !== null) {
      if (detail.state === 'unverified') {
        return {
          kind: 'service-detail',
          entry: { tag: detail.tag, origin: 'service', state: 'unverified' },
          release: null,
        };
      }
      const presented = await presentServiceRelease(
        detail.release,
        detail.evidence,
        open.orgId,
        open
      );
      return {
        kind: 'service-detail',
        entry: serviceSummary(detail),
        release: presented,
      };
    }
    const fromSource = await readSourcePage(open, tag);
    if (fromSource.kind === 'detail') return fromSource;
    if (fromSource.kind === 'disabled') throw notFound();
    return { kind: 'failed' };
  }

  if (after !== undefined) {
    if (after.startsWith(SERVICE_CURSOR_PREFIX)) {
      const afterTag = decodeServiceCursor(after);
      if (afterTag === null) return { kind: 'failed' };
      const stored = tenantValue(
        open,
        await tenant.listReleases(
          await open.sign(open.paths, open.except),
          afterTag
        )
      );
      const serviceTags: Tag[] = stored.releases.map(serviceSummary);
      if (stored.next !== null) {
        return {
          kind: 'list',
          tags: serviceTags,
          next: encodeServiceCursor(stored.next),
          sourceFailed: false,
          candidate: null,
        };
      }
      const fromSource = await readSourcePage(open);
      if (fromSource.kind === 'list') {
        const sourceTags = await filterSourceCollisions(
          open,
          tenant,
          fromSource.tags
        );
        return {
          kind: 'list',
          tags: [...serviceTags, ...sourceTags],
          next: fromSource.next,
          sourceFailed: false,
          candidate: null,
        };
      }
      return {
        kind: 'list',
        tags: serviceTags,
        next: null,
        sourceFailed: fromSource.kind === 'failed',
        candidate: null,
      };
    }
    const page = await readSourcePage(open, undefined, after);
    if (page.kind !== 'list') return { kind: 'failed' };
    const tags = await filterSourceCollisions(open, tenant, page.tags);
    return {
      kind: 'list',
      tags,
      next: page.next,
      sourceFailed: false,
      candidate: null,
    };
  }

  const stored = tenantValue(
    open,
    await tenant.listReleases(await open.sign(open.paths, open.except))
  );
  const serviceTags: Tag[] = stored.releases.map(serviceSummary);
  const candidate = await loadReleaseCandidate(viewer, handle, open);
  if (stored.next !== null) {
    return {
      kind: 'list',
      tags: serviceTags,
      next: encodeServiceCursor(stored.next),
      sourceFailed: false,
      candidate,
    };
  }
  const seen = new Set(serviceTags.map((t) => t.tag));
  const fromSource = await readSourcePage(open);

  if (fromSource.kind === 'list') {
    return {
      kind: 'list',
      tags: [
        ...serviceTags,
        ...fromSource.tags.filter((t) => !seen.has(t.tag)),
      ],
      next: fromSource.next,
      sourceFailed: false,
      candidate,
    };
  }

  return {
    kind: 'list',
    tags: serviceTags,
    next: null,
    sourceFailed: fromSource.kind === 'failed',
    candidate,
  };
}

/**
 * POST /api/releases/:org/:repo: creates a policy-authorized release for a
 * signed-in member using their web session key without requiring browser key
 * custody. Returns 201 when newly created and 200 on an idempotent repeat.
 */
export async function createReleaseFromWeb(
  viewer: NonNullable<Viewer>,
  handle: string,
  repo: string,
  request: Request
): Promise<Response> {
  if (!REPO.test(repo)) throw notFound();
  const mine = await membershipOrMoved(handle, viewer.user.id);
  if (mine === null) throw notFound();
  const limits = await charge({
    orgId: mine.id,
    who: 'member',
    userId: viewer.user.id,
    group: 'manage',
    limited: true,
  });
  const [row] = await db()
    .select({
      cutoverAt: repositories.cutoverAt,
      withdrawnAt: repositories.withdrawnAt,
    })
    .from(repositories)
    .where(and(eq(repositories.orgId, mine.id), eq(repositories.name, repo)));
  if (
    row === undefined ||
    row.cutoverAt === null ||
    row.withdrawnAt !== null ||
    !canIntegrateWholeRepo(mine.grants, repo)
  ) {
    throw notFound();
  }
  const storage = (limits ?? (await orgLimits(mine.id))).storage;
  const raw = await jsonBody<Record<string, unknown>>(request);
  let input: CreateReleaseInput;
  try {
    input = parseCreateRelease(raw);
  } catch (error) {
    if (error instanceof TrustedError) {
      throw new HubError(400, error.code, error.message);
    }
    throw error;
  }
  const signed = await authorizeWeb(viewer, mine.org, {
    scope: 'integrate',
    repo,
    paths: ['**'],
    digest: await requestDigest('POST', request.url, encodeRecord(input)),
  });
  const outcome = await tenantOf(hubEnv(), mine.id).createRelease(
    signed,
    input,
    storage
  );
  if (!outcome.ok) {
    if (WEB_NOT_YOURS.has(outcome.code)) throw notFound();
    const org: Pick<Org, 'id' | 'handle'> = { id: mine.id, handle: mine.org };
    const message =
      outcome.code === 'invalid_record'
        ? 'Stored release record is invalid.'
        : withHandles(outcome.message, [org]);
    throw new HubError(
      releaseStatus(outcome.code),
      outcome.code,
      message,
      outcome.code === 'usage_sizing' ? SIZING_RETRY_AFTER : undefined
    );
  }
  const presented = await presentCreatedRelease(
    outcome.value.release,
    mine.id,
    { member: true, admin: mine.admin }
  );
  return Response.json(
    { created: outcome.value.created, release: presented },
    { status: outcome.value.created ? 201 : 200 }
  );
}

/**
 * POST /api/trusted/:org/:repo/releases: creates a policy-authorized release
 * for a signed machine or agent credential and returns the full verifiable
 * `ServiceReleaseRecord`.
 */
export async function createReleaseFromMachine(
  handle: string,
  repo: string,
  request: Request
): Promise<Response> {
  const org = await requireOrg(handle);
  const orgId = org.id;
  if (!REPO.test(repo)) throw notFound();
  const url = new URL(request.url);
  const path = url.pathname + url.search;
  const prepared = await orNone(orgId, 'machine', async () => {
    const body = await boundedBody(request, RELEASE_BODY_LIMIT);
    const { token, proof } = signedHeaders(request);
    const digest = await requestDigest(request.method, path, body);
    let input: CreateReleaseInput;
    try {
      input = parseCreateRelease(decodeRecordBody(body));
    } catch (error) {
      if (error instanceof TrustedError) {
        throw new HubError(400, error.code, error.message);
      }
      throw error;
    }
    return {
      input,
      signed: {
        token,
        proof,
        action: {
          scope: 'integrate',
          tenant: orgId,
          repo,
          paths: ['**'],
          digest,
        },
      } satisfies Signed,
    };
  });
  const payer = await payerOf(orgId, prepared.signed);
  const limits = await charge({
    orgId,
    ...payer,
    group: 'machine',
    limited: payer.who !== 'none',
  });
  const storage = (limits ?? (await orgLimits(orgId))).storage;
  let outcome: Outcome<{
    readonly release: ServiceReleaseRecord;
    readonly created: boolean;
  }>;
  try {
    outcome = await tenantOf(hubEnv(), orgId).createRelease(
      prepared.signed,
      prepared.input,
      storage
    );
  } catch (error) {
    unauthenticated();
    throw error;
  }
  if (!outcome.ok) {
    if (UNAUTHENTICATED.has(outcome.code)) unauthenticated();
    return errorResponse(
      new HubError(
        releaseStatus(outcome.code),
        outcome.code,
        withHandles(outcome.message, [org]),
        outcome.code === 'usage_sizing' ? SIZING_RETRY_AFTER : undefined
      )
    );
  }
  return new Response(new Uint8Array(encodeRecord(outcome.value)), {
    status: outcome.value.created ? 201 : 200,
    headers: { 'content-type': 'application/json' },
  });
}
