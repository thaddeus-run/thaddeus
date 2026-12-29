import { ready } from '@thaddeus.run/identity';
import {
  decodeHeadRecord,
  type HeadRecord,
  verifyHeadChain,
} from '@thaddeus.run/log';
import { type Release, verifyRelease } from '@thaddeus.run/platform';
import { decodeRecord } from '@thaddeus.run/store';

import { hubEnv } from './context';
import { HubError, notFound } from './errors';
import { type OpenRepo, releaseSource } from './repo';

type SignedRelease = Omit<Release, 'sig'> & { sig: string };
type Tag = { tag: string } & (
  | { state: 'verified'; id: string; signer: string; at: string; view: string }
  | { state: 'unverified' }
);

export type Releases =
  | { kind: 'disabled' | 'failed' }
  | { kind: 'list'; tags: Tag[]; next: string | null }
  | { kind: 'detail'; entry: Tag; release: SignedRelease | null };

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

function cursor(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w-]{43}$/.test(value))
    throw new Error('Invalid source cursor');
  return value;
}

function summary(tag: string, release: SignedRelease | null): Tag {
  return release === null
    ? { tag, state: 'unverified' }
    : {
        tag,
        state: 'verified',
        id: release.id,
        signer: release.signed_by,
        at: release.at,
        view: release.view,
      };
}

// The normal list omits damaged tags. Read a bounded page of the audit
// feed instead. Even an empty scan can have a continuation.
async function listTags(
  read: ReadSource,
  repo: string,
  after?: string
): Promise<Releases> {
  const tags = new Map<string, Tag>();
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
      tags.set(tag, summary(tag, signedRecord(item.record, repo, tag)));
    }
    next = body.nextCursor === null ? null : cursor(body.nextCursor);
  } while (tags.size === 0 && next !== null);
  return { kind: 'list', tags: [...tags.values()], next };
}

export async function loadReleases(
  open: OpenRepo,
  tag?: string,
  after?: string
): Promise<Releases> {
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
    if (tag === undefined) return await listTags(read, source.repo, after);
    if (typeof tag !== 'string' || tag === '' || tag === '.' || tag === '..')
      throw notFound();
    const body = await read('/releases/' + encodeURIComponent(tag), tag);
    if (body.release !== null && typeof body.release !== 'string')
      throw new Error('Malformed release');
    const release =
      body.release === null
        ? null
        : signedRecord(body.release, source.repo, tag);
    return { kind: 'detail', entry: summary(tag, release), release };
  } catch (error) {
    if (error instanceof HubError) throw error;
    return { kind: 'failed' };
  }
}
