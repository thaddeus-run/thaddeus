import {
  assertPath,
  decodeCredential,
  deliveryReceiptBytes,
  proveAction,
} from '@thaddeus.run/authority';
import { PublicIdentity } from '@thaddeus.run/identity';
import { address } from '@thaddeus.run/store';

import type { FetchLike, WorkspaceClientOptions } from './client';
import {
  boundedBody,
  decode64,
  type DeliveryPin,
  type DeliveryRow,
  type DeliveryTarget,
  fields,
  hash,
  integer,
  invalid,
  type Manifest,
  manifestId,
  type ObjectRequest,
  parseDelivery,
  parseJson,
  pin,
  type RangeRequest,
  REQUEST_LIMIT,
  RESPONSE_LIMIT,
  type Selection,
  selectionRevision,
  staleDelivery,
} from './delivery';
import { statusOf, WorkspaceError, WorkspaceRefusal } from './errors';
import { CALL_BYTES, CALL_FILES } from './limits';
import {
  encodeProof,
  type Projection,
  type ProjectionInput,
  PROOF_HEADER,
  requestDigest,
  TOKEN_HEADER,
} from './protocol';
import { digest } from './records';

export interface DeliveryOptions {
  readonly service: string;
  readonly paths: readonly string[];
  readonly at: DeliveryTarget;
  readonly cache?: DeliveryCache;
}

export interface Delivery {
  readonly at: DeliveryTarget;
  readonly downloaded: number;
  readonly hits: number;
  readonly bytes: number;
  readonly rows: readonly DeliveryRow[];
  read(path: string): Uint8Array | null;
}

// A private cache has one writer per selection. put and promote must be
// atomic. append truncates an uncommitted tail and flushes before returning.
export interface DeliveryCache {
  get(key: string): Uint8Array | undefined;
  put(key: string, bytes: Uint8Array): void;
  remove(key: string): void;
  append(key: string, offset: number, bytes: Uint8Array): void;
  promote(key: string, destination: string): void;
}

export class MemoryDeliveryCache implements DeliveryCache {
  readonly #files = new Map<string, Uint8Array>();
  get(key: string): Uint8Array | undefined {
    return this.#files.get(key);
  }
  put(key: string, bytes: Uint8Array): void {
    this.#files.set(key, bytes);
  }
  remove(key: string): void {
    this.#files.delete(key);
  }
  append(key: string, offset: number, bytes: Uint8Array): void {
    const next = new Uint8Array(offset + bytes.length);
    if (offset !== 0) next.set(this.get(key)?.subarray(0, offset) ?? invalid());
    next.set(bytes, offset);
    this.put(key, next);
  }
  promote(key: string, destination: string): void {
    this.put(destination, this.get(key) ?? invalid());
    this.remove(key);
  }
}

export function trustedURL(url: string): URL {
  const target = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (
    (target.protocol !== 'https:' && !(local && target.protocol === 'http:')) ||
    target.search !== '' ||
    target.hash !== '' ||
    target.username !== '' ||
    target.password !== ''
  )
    invalid();
  return target;
}

// Validate the projection before a listing can influence a local path or
// choose the journal pin for a download. Older servers lack this tag.
export function projectedPage(
  value: unknown,
  request: ProjectionInput
): Projection {
  if (
    !fields(value, ['projection', 'at', 'entries', 'next']) ||
    value.projection !== 'delivery-v1' ||
    !fields(value.at, ['seq', 'entry', 'membersVersion', 'revision']) ||
    !Array.isArray(value.entries)
  )
    invalid();
  const { seq, entry, membersVersion, revision } = value.at;
  if (
    !integer(seq) ||
    !integer(membersVersion) ||
    !hash(revision) ||
    !(entry === null || hash(entry)) ||
    (entry === null) !== (seq === 0)
  )
    invalid();
  const expected = request.at;
  if (
    expected !== 'current' &&
    (expected.seq !== seq ||
      expected.entry !== entry ||
      expected.membersVersion !== membersVersion ||
      expected.revision !== revision)
  )
    staleDelivery();
  let last = request.after ?? '';
  const limit = request.limit ?? CALL_FILES;
  if (value.entries.length > limit) invalid();
  const entries = value.entries.map((row: unknown): [string, string] => {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      typeof row[0] !== 'string' ||
      !hash(row[1]) ||
      row[0] <= last ||
      !row[0].startsWith(request.prefix ?? '')
    )
      invalid();
    try {
      assertPath(row[0]);
    } catch {
      invalid();
    }
    last = row[0];
    return [last, row[1]];
  });
  const next = value.next;
  if (next !== null && (next !== last || entries.length !== limit)) invalid();
  return {
    projection: 'delivery-v1',
    at: { seq, entry, membersVersion, revision },
    entries,
    next,
  };
}

type Connection = WorkspaceClientOptions & { fetch: FetchLike };
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const keyOf = (value: unknown) =>
  digest('thaddeus.delivery.private.v1', JSON.stringify(value));
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

class Interrupted extends Error {
  constructor(readonly delay = 0) {
    super('delivery interrupted');
  }
}

// A retry always goes through discovery of the same manifest, even when
// only the response to an objects call was lost.
async function request(client: Connection, input: Selection | ObjectRequest) {
  const url = new URL(
    'delivery/v1/' + ('want' in input ? 'objects' : 'manifest'),
    trustedURL(client.url)
  );
  const body = encode(input);
  if (body.length > REQUEST_LIMIT)
    throw new WorkspaceError('too_large', 'delivery request too large');
  const digest = await requestDigest('POST', url.pathname, body);
  const { tenant, repo, paths } = input;
  const proof = proveAction(client.key, client.token, {
    scope: 'read',
    tenant,
    repo,
    paths,
    digest,
  });
  const req = new Request(url.href, {
    method: 'POST',
    body: body.slice(),
    redirect: 'error',
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'accept-encoding': 'identity',
      [TOKEN_HEADER]: client.token,
      [PROOF_HEADER]: encodeProof(proof),
    },
  });
  let response: Response, bytes: Uint8Array;
  try {
    response = await client.fetch(req);
    bytes = await boundedBody(response, RESPONSE_LIMIT);
  } catch (error) {
    if (error instanceof WorkspaceError) invalid();
    throw new Interrupted();
  }
  if (
    response.redirected ||
    response.headers.has('content-encoding') ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
      response.headers.get('content-type') ?? ''
    )
  )
    invalid();
  let value: unknown;
  try {
    value = parseJson(bytes);
  } catch {
    invalid();
  }
  if (response.status !== 200) {
    if (
      !fields(value, ['error', 'message']) ||
      typeof value.error !== 'string' ||
      typeof value.message !== 'string'
    )
      invalid();
    if (
      (response.status === 429 && value.error === 'replay_capacity') ||
      (response.status === 503 && value.error === 'unavailable')
    ) {
      const after = response.headers.get('retry-after') ?? '0';
      const ms = /^\d+$/.test(after)
        ? Number(after) * 1000
        : Date.parse(after) - Date.now();
      if (ms <= 30000) throw new Interrupted(Math.max(0, ms));
    }
    throw new WorkspaceRefusal(
      response.status,
      value.error,
      value.error.replaceAll('_', ' ')
    );
  }
  return { value, digest, nonce: proof.nonce };
}

async function manifest(
  client: Connection,
  input: Selection,
  service: string,
  principal: string
) {
  const { value, digest, nonce } = await request(client, input);
  if (
    !fields(value, ['id', 'manifest', 'signature']) ||
    !hash(value.id) ||
    !Array.isArray(value.manifest) ||
    value.manifest.length !== 11
  )
    invalid();
  const [
    v,
    issuer,
    tenant,
    repo,
    generation,
    owner,
    subject,
    policy,
    target,
    revision,
    raw,
  ]: unknown[] = value.manifest;
  if (
    v !== 1 ||
    issuer !== service ||
    tenant !== client.tenant ||
    repo !== client.repo ||
    owner !== principal ||
    subject !== client.key.did ||
    !integer(generation) ||
    !integer(policy) ||
    !hash(revision) ||
    !Array.isArray(raw) ||
    raw.length !== input.paths.length
  )
    invalid();
  let at: DeliveryPin;
  try {
    at = pin(target, false);
  } catch {
    invalid();
  }
  const asked = input.at;
  if (
    asked[0] === 'latest' && asked[2] === null
      ? !same(at.slice(0, 2), asked.slice(0, 2))
      : !same(at.slice(0, asked.length), asked)
  )
    invalid();
  const rows = raw.map((row: unknown, i: number): DeliveryRow => {
    const path = input.paths[i];
    if (!Array.isArray(row) || row.length !== 3 || row[0] !== path) invalid();
    if (row[1] === null && row[2] === null) return [path, null, null];
    if (!hash(row[1]) || !integer(row[2])) invalid();
    return [path, row[1], row[2]];
  });
  const context = [
    v,
    issuer,
    tenant,
    repo,
    generation,
    owner,
    subject,
    policy,
    at,
  ] as const;
  const checked: Manifest = [...context, revision, rows];
  if (
    revision !== selectionRevision(rows) ||
    manifestId(checked) !== value.id ||
    !PublicIdentity.fromDid(service).verify(
      deliveryReceiptBytes(value.id, digest, nonce),
      decode64(value.signature, 64)
    )
  )
    invalid();
  const partition = keyOf([
    new URL(client.url).origin,
    service,
    tenant,
    repo,
    generation,
    owner,
    subject,
  ]);
  return {
    context,
    partition,
    rows,
    selection: { ...input, at, id: value.id },
  };
}

type Batch = Awaited<ReturnType<typeof manifest>>;
interface Missing {
  row: number;
  key: string;
  size: number;
  id: string;
  path: string;
  offset: number;
}

function verified(cache: DeliveryCache, key: string, id: string, size: number) {
  const bytes = cache.get(key);
  if (bytes === undefined) return;
  if (bytes.length === size && address(bytes) === id) return bytes;
  cache.remove(key);
  return undefined;
}

// Validate all tuples before committing any of this response to disk.
async function parts(client: Connection, input: ObjectRequest) {
  const { value } = await request(client, input);
  if (
    !fields(value, ['id', 'parts']) ||
    value.id !== input.id ||
    !Array.isArray(value.parts) ||
    value.parts.length !== input.want.length
  )
    invalid();
  return value.parts.map((part: unknown, i: number) => {
    const [row, offset, length] = input.want[i];
    if (
      !Array.isArray(part) ||
      part.length !== 3 ||
      part[0] !== row ||
      part[1] !== offset
    )
      invalid();
    return decode64(part[2], length);
  });
}

// Greedy ranges leave at most one unfinished file. Its progress binds the
// offset to the exact reader, manifest and row, never to a bearer token.
async function transfer(
  client: Connection,
  cache: DeliveryCache,
  batch: Batch,
  missing: Missing[],
  stage: string,
  stats: { bytes: number }
) {
  const progress = stage + '.progress',
    part = stage + '.part';
  const binding = (item: Missing) => [
    batch.partition,
    batch.selection.id,
    item.row,
    item.path,
    item.id,
    item.size,
  ];
  const finish = (item: Missing) => {
    if (verified(cache, part, item.id, item.size) === undefined) invalid();
    cache.promote(part, item.key);
    cache.remove(progress);
  };
  let resumed: Missing | undefined;
  const saved = cache.get(progress);
  if (saved !== undefined) {
    let record: unknown;
    try {
      record = parseJson(saved);
    } catch {
      record = null;
    }
    if (Array.isArray(record) && record.length === 7) {
      const item = missing.find((m) => m.row === record[2]);
      if (record[1] !== batch.selection.id) staleDelivery();
      const offset: unknown = record[6];
      if (
        item !== undefined &&
        same(record.slice(0, 6), binding(item)) &&
        integer(offset) &&
        offset > 0 &&
        offset <= item.size &&
        (cache.get(part)?.length ?? 0) >= offset
      ) {
        cache.append(part, offset, new Uint8Array());
        item.offset = offset;
        if (offset === item.size) finish(item);
        else if (item !== missing[0]) resumed = item;
      } else {
        cache.remove(part);
        cache.remove(progress);
      }
    } else {
      cache.remove(part);
      cache.remove(progress);
    }
  }
  for (;;) {
    const want: RangeRequest[] = [];
    const pending: Missing[] = [];
    let remaining = CALL_BYTES;
    // An earlier cache hit may now be missing. Finish the saved row alone
    // before another row can take over the shared partial file.
    for (const item of resumed === undefined ? missing : [resumed]) {
      if (item.offset === item.size) continue;
      const length = Math.min(remaining, item.size - item.offset);
      want.push([item.row, item.offset, length]);
      pending.push(item);
      remaining -= length;
      if (remaining === 0) break;
    }
    if (want.length === 0) return;
    const slices = await parts(client, { ...batch.selection, want });
    for (const [i, bytes] of slices.entries()) {
      const item = pending[i];
      stats.bytes += bytes.length;
      if (item.offset === 0 && bytes.length === item.size) {
        if (address(bytes) !== item.id) invalid();
        cache.put(item.key, bytes);
        item.offset = item.size;
      } else {
        cache.append(part, item.offset, bytes);
        item.offset += bytes.length;
        cache.put(progress, encode([...binding(item), item.offset]));
        if (item.offset === item.size) {
          finish(item);
          resumed = undefined;
        }
      }
    }
  }
}

export async function deliver(
  client: Connection,
  options: DeliveryOptions,
  cache: DeliveryCache
): Promise<Delivery> {
  const { tenant, repo } = client;
  const { service } = options;
  const paths = [...new Set(options.paths)].sort();
  const claims = decodeCredential(client.token, service);
  if (claims.subject !== client.key.did || claims.tenant !== tenant) invalid();
  const reader = [
    trustedURL(client.url).origin,
    service,
    tenant,
    repo,
    claims.principal,
    claims.subject,
  ];
  const batches: Batch[] = [];
  const files = new Map<string, Missing | null>();
  // A denial in the first batch also invalidates partials left by later
  // batches on a previous run.
  const chunks = [];
  for (let i = 0; i < paths.length; i += CALL_FILES) {
    const chunk = paths.slice(i, i + CALL_FILES);
    const stage = keyOf([...reader, options.at, chunk]);
    chunks.push({ paths: chunk, stage });
  }
  const fetched = new Set<string>(),
    hits = new Set<string>(),
    sizes = new Map<string, number>();
  const stats = { bytes: 0 };
  let at = options.at;
  // Keep the first resolved pin and every verified id across retries.
  for (let attempt = 0; ; attempt++) {
    try {
      for (const [index, { paths, stage }] of chunks.entries()) {
        const input = { tenant, repo, paths, at };
        parseDelivery(input, false);
        const batch = await manifest(client, input, service, claims.principal);
        if (batches.length > 0 && !same(batch.context, batches[0].context))
          staleDelivery();
        if (
          index < batches.length &&
          batch.selection.id !== batches[index].selection.id
        )
          staleDelivery();
        at = batch.selection.at;
        batches[index] = batch;
        const missing: Missing[] = [];
        const seen = new Set<string>();
        for (const [row, [path, id, size]] of batch.rows.entries()) {
          if (id === null) {
            files.set(path, null);
            continue;
          }
          if (sizes.has(id) && sizes.get(id) !== size) invalid();
          sizes.set(id, size);
          const key = keyOf([batch.partition, id, size]) + '.object';
          const item = { row, path, id, size, key, offset: 0 };
          files.set(path, item);
          if (seen.has(id)) continue;
          seen.add(id);
          if (verified(cache, key, id, size) !== undefined) {
            if (!fetched.has(id)) hits.add(id);
          } else if (size === 0) {
            const empty = new Uint8Array();
            if (address(empty) !== id) invalid();
            cache.put(key, empty);
          } else {
            fetched.add(id);
            missing.push(item);
          }
        }
        await transfer(client, cache, batch, missing, stage, stats);
      }
      for (const batch of batches) {
        const { tenant, repo, paths, at } = batch.selection;
        const final = await manifest(
          client,
          { tenant, repo, paths, at },
          service,
          claims.principal
        );
        if (final.selection.id !== batch.selection.id) staleDelivery();
      }
      return {
        at,
        rows: batches.flatMap((b) => b.rows),
        downloaded: fetched.size,
        hits: hits.size,
        bytes: stats.bytes,
        read(path) {
          const item = files.get(path);
          if (item === null) return null;
          if (item === undefined)
            throw new WorkspaceError('scope_denied', 'path outside selection');
          return (
            verified(cache, item.key, item.id, item.size)?.slice() ?? invalid()
          );
        },
      };
    } catch (error) {
      if (error instanceof Interrupted) {
        if (attempt >= 2)
          throw new WorkspaceRefusal(
            503,
            'unavailable',
            'delivery interrupted'
          );
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(100 * 2 ** attempt, error.delay))
        );
        continue;
      }
      if (
        error instanceof WorkspaceError ||
        (error instanceof WorkspaceRefusal &&
          [
            'revoked',
            'scope_denied',
            'policy_denied',
            'not_found',
            'stale_result',
            'invalid_record',
            'wrong_state',
          ].includes(error.code))
      ) {
        for (const { stage } of chunks) {
          cache.remove(stage + '.part');
          cache.remove(stage + '.progress');
        }
      }
      if (error instanceof WorkspaceError)
        throw new WorkspaceRefusal(
          statusOf(error.code),
          error.code,
          error.message
        );
      throw error;
    }
  }
}
