import {
  assertScanBudget,
  type Backend,
  BackendError,
  type BackendScan,
  type ConditionalBackend,
  type ConsumeNonceInput,
  type ConsumeNonceResult,
  type ExpectedValue,
  MAX_REPLAY_NONCE_CAPACITY,
  type PutIfResult,
  type ReplayNonceBackend,
  type VersionedValue,
} from '@thaddeus.run/store';
import { AwsClient } from 'aws4fetch';
import { createHash } from 'node:crypto';

import {
  consumeNonceState,
  type NonceExpiration,
  pushExpiration,
  validateConsumeNonceInput,
} from './replay';

// An S3-compatible Backend: AWS S3, Cloudflare R2 or MinIO. Every record is
// one object. docs/s3-backend.md is the operator's guide, and
// docs/backend-conditional-writes.md is the contract this class implements.
//
// Layout under the configured prefix:
//
//   <prefix>kv/<encoded key>      one object per generic key
//   <prefix>nonce/<64 hex chars>  one object per consumed replay nonce
//
// The key encoding leaves no `/` and no `.` in an encoded key, so a generic key
// can never reach the nonce namespace or another prefix, and S3's `/`
// delimiter and MinIO's path rules never see a key's own slashes.

/** Credentials for SigV4 signing. Temporary ones carry a session token. */
export interface S3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  /** When temporary credentials stop working. */
  readonly expiration?: Date;
}

/** Fixed credentials, or a function the backend calls again before expiry. */
export type S3CredentialSource = S3Credentials | (() => Promise<S3Credentials>);

export interface S3BackendOptions {
  readonly bucket: string;
  /** Signing region. Default `us-east-1`; R2 uses `auto`. */
  readonly region?: string;
  /** Base URL such as `http://127.0.0.1:9000`. Default: AWS for the region. */
  readonly endpoint?: string;
  /** Where in the bucket this store lives, such as `thaddeus/`. Default: the root. */
  readonly prefix?: string;
  /** Put the bucket in the path. Default: true with a custom endpoint. */
  readonly pathStyle?: boolean;
  readonly credentials: S3CredentialSource;
  /** Per-request limit in milliseconds. Default 60,000. */
  readonly requestTimeoutMs?: number;
  /** Sends a signed request. Tests pass a fake in place of fetch. */
  readonly fetch?: (request: Request) => Promise<Response>;
}

// S3's limit on an object key, in bytes. Encoded keys are ASCII.
const MAX_OBJECT_KEY_BYTES = 1_024;
// ListObjectsV2 returns at most this many keys per call.
const MAX_LIST_KEYS = 1_000;
// A 409 ConditionalRequestConflict means another conditional write to the key
// was in flight and this one did not happen. It is retried this many times.
const CONFLICT_RETRIES = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
// Refresh temporary credentials this long before they expire.
const CREDENTIAL_REFRESH_MS = 60_000;
// How many nonce records a restarted process reads at once.
const NONCE_READ_CONCURRENCY = 16;
const REPLAY_NONCE_RECORD_VERSION = 'thaddeus-replay-nonce-v1';
const NONCE_KEY = /^[0-9a-f]{64}$/;
// An ETag as a version: printable ASCII without quotes or spaces, so it can
// go back into an If-Match header unchanged.
const VERSION = /^[\x21\x23-\x7e]{1,256}$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PREFIX = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*$/;

interface ReplayNonceIndex {
  readonly byKey: Map<string, number>;
  readonly expirations: NonceExpiration[];
}

// What every S3Backend over one bucket and prefix shares in this process:
// nonce serialization and the nonce index. It is also the backend's
// coordinationDomain, so quota accounting shares one lock per store.
interface StoreCoordinator {
  index?: ReplayNonceIndex;
  queue: Promise<void>;
}

const coordinators = new Map<string, StoreCoordinator>();

/** Shares one coordinator across S3Backend instances over the same store. */
function coordinatorFor(store: string): StoreCoordinator {
  let coordinator = coordinators.get(store);
  if (coordinator === undefined) {
    coordinator = { queue: Promise.resolve() };
    coordinators.set(store, coordinator);
  }
  return coordinator;
}

// A request that never reached S3: credentials could not be loaded, or the
// connection was refused. Nothing changed, so a write may be retried as is.
class RequestNotSent extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'RequestNotSent';
  }
}

// Codes Bun and Node give a fetch that could not open a connection.
const NOT_CONNECTED = new Set([
  'ConnectionRefused',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'FailedToOpenSocket',
]);

/** Whether a fetch error says the request never left this process. */
function neverConnected(error: unknown): boolean {
  for (let current = error, depth = 0; depth < 3; depth++) {
    const code = (current as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string' && NOT_CONNECTED.has(code)) return true;
    current = (current as { cause?: unknown } | undefined)?.cause;
    if (current === undefined) return false;
  }
  return false;
}

// One S3 response, read to the end, with S3's error code when it failed.
interface S3Response {
  readonly status: number;
  readonly etag: string | null;
  readonly body: Uint8Array;
  readonly code?: string;
}

/**
 * Encodes a key into an object key segment with no `/`, no `.` and nothing
 * S3 or MinIO treat specially. It is encodeURIComponent with `.`, `!`, `'`,
 * `(`, `)` and `*` also escaped. Each character maps to its own token, so the
 * encoding keeps prefixes: a key starts with `p` exactly when its encoding
 * starts with the encoding of `p`, which is what prefix listing needs.
 */
export function encodeS3Key(key: string): string {
  let encoded: string;
  try {
    encoded = encodeURIComponent(key);
  } catch {
    throw new TypeError('backend key is not well-formed UTF-16');
  }
  return encoded.replace(
    /[.!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** The inverse of encodeS3Key, or undefined for a name it never produced. */
export function decodeS3Key(segment: string): string | undefined {
  if (!/^[A-Za-z0-9_~%-]*$/.test(segment)) return undefined;
  try {
    const key = decodeURIComponent(segment);
    return encodeS3Key(key) === segment ? key : undefined;
  } catch {
    return undefined;
  }
}

// Decodes the five XML entities and numeric references in ListObjectsV2 text.
function xmlText(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g,
    (_m, dec: string | undefined, hex: string | undefined, name?: string) => {
      if (dec !== undefined) return String.fromCodePoint(Number(dec));
      if (hex !== undefined) return String.fromCodePoint(parseInt(hex, 16));
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name!]!;
    }
  );
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * A Backend on an S3-compatible bucket. Conditional writes use S3's own
 * If-Match and If-None-Match checks on PutObject, so they are atomic for
 * every client of the bucket: the domain is 'shared'. The version is the
 * object's ETag, which for a plain upload is the MD5 of its bytes.
 *
 * Replay nonces are created with If-None-Match, so two processes that both
 * see a nonce as new cannot both consume it. The capacity bound and cleanup
 * run on an index held in this process, as FileBackend's do, so a store
 * prefix has one server.
 */
export class S3Backend
  implements Backend, ConditionalBackend, ReplayNonceBackend
{
  readonly conditionalWrites = 'shared' as const;
  readonly #bucketUrl: URL;
  readonly #pathStyle: boolean;
  readonly #region: string;
  readonly #prefix: string;
  readonly #credentials: S3CredentialSource;
  readonly #timeoutMs: number;
  readonly #fetch: (request: Request) => Promise<Response>;
  readonly #coordinator: StoreCoordinator;
  readonly #location: string;
  #client?: Promise<{ client: AwsClient; expiration?: Date }>;

  constructor(options: S3BackendOptions) {
    if (!BUCKET.test(options.bucket)) {
      throw new TypeError(`invalid S3 bucket name: ${options.bucket}`);
    }
    const region = options.region ?? 'us-east-1';
    if (!/^[a-z0-9-]+$/.test(region)) {
      throw new TypeError(`invalid S3 region: ${region}`);
    }
    let prefix = options.prefix ?? '';
    if (prefix !== '' && !prefix.endsWith('/')) prefix += '/';
    // The longest key the backend writes itself is a nonce record.
    if (prefix.length + 'nonce/'.length + 64 > MAX_OBJECT_KEY_BYTES) {
      throw new TypeError('S3 prefix is too long to leave room for keys');
    }
    if (!PREFIX.test(prefix)) {
      throw new TypeError(
        'S3 prefix must be path segments of letters, digits, ., _ and -, such as thaddeus/prod/'
      );
    }
    const endpoint = new URL(
      options.endpoint ?? `https://s3.${region}.amazonaws.com`
    );
    if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
      throw new TypeError('S3 endpoint must be an http or https URL');
    }
    if (endpoint.pathname !== '/' || endpoint.search !== '') {
      throw new TypeError('S3 endpoint must not have a path or query');
    }
    const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError('requestTimeoutMs must be a positive integer');
    }
    // AWS's certificate for <bucket>.s3.<region> does not cover a bucket
    // name with a dot, so such a bucket goes in the path.
    this.#pathStyle =
      options.pathStyle ??
      (options.endpoint !== undefined || options.bucket.includes('.'));
    this.#bucketUrl = this.#pathStyle
      ? new URL(`/${options.bucket}/`, endpoint)
      : new URL(`${endpoint.protocol}//${options.bucket}.${endpoint.host}/`);
    this.#region = region;
    this.#prefix = prefix;
    this.#credentials = options.credentials;
    this.#timeoutMs = timeoutMs;
    this.#fetch = options.fetch ?? ((request) => fetch(request));
    this.#location = `s3://${options.bucket}/${prefix}`;
    this.#coordinator = coordinatorFor(
      `${endpoint.origin}|${options.bucket}|${prefix}`
    );
  }

  /** Where the store lives, as s3://bucket/prefix, for logs and banners. */
  get location(): string {
    return this.#location;
  }

  get coordinationDomain(): object {
    return this.#coordinator;
  }

  /** Replaces the object for a key. Any error leaves the outcome unknown. */
  async put(key: string, bytes: Uint8Array): Promise<void> {
    const response = await this.#write(this.#recordKey(key), bytes, {});
    if (response.status !== 200) throw this.#failure('put', key, response);
  }

  /** Creates the object for a key only when the key has none. */
  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    return this.#create(this.#recordKey(key), key, bytes);
  }

  /** Reads a key's bytes with the object's ETag as the version. */
  async getVersioned(key: string): Promise<VersionedValue | undefined> {
    const response = await this.#read(this.#recordKey(key), key);
    if (response === undefined) return undefined;
    return { bytes: response.body, version: this.#version(response, key) };
  }

  /**
   * Writes only when the key is absent or its object still has the expected
   * ETag. S3 checks and writes in one step. BackendError 'unavailable' means
   * S3 refused the request or it never reached S3, so nothing changed.
   */
  async putIf(
    key: string,
    bytes: Uint8Array,
    expected: ExpectedValue
  ): Promise<PutIfResult> {
    const objectKey = this.#recordKey(key);
    let condition: Record<string, string>;
    if ('absent' in expected) {
      condition = { 'if-none-match': '*' };
    } else {
      // A version this backend never issued cannot match any object.
      if (!VERSION.test(expected.version)) return { status: 'conflict' };
      condition = { 'if-match': `"${expected.version}"` };
    }
    for (let attempt = 0; ; attempt++) {
      let response: S3Response;
      try {
        response = await this.#write(objectKey, bytes, condition);
      } catch (error) {
        throw error instanceof RequestNotSent
          ? unavailable(key, error.cause)
          : error;
      }
      if (response.status === 200) {
        return { status: 'written', version: this.#version(response, key) };
      }
      if (response.status === 412) return { status: 'conflict' };
      // If-Match on a key with no object.
      if (response.status === 404 && response.code === 'NoSuchKey') {
        return { status: 'conflict' };
      }
      if (response.status === 409 && attempt < CONFLICT_RETRIES) {
        await sleep(10 * 2 ** attempt);
        continue;
      }
      throw refused(response.status)
        ? unavailable(key, this.#failure('putIf', key, response))
        : this.#failure('putIf', key, response);
    }
  }

  /** Reads a byte copy for a key when present. */
  async get(key: string): Promise<Uint8Array | undefined> {
    return (await this.#read(this.#recordKey(key), key))?.body;
  }

  /** Deletes a key's object. Deleting an absent key succeeds. */
  async delete(key: string): Promise<void> {
    const response = await this.#request('DELETE', this.#recordKey(key));
    if (
      response.status !== 204 &&
      response.status !== 200 &&
      !(response.status === 404 && response.code === 'NoSuchKey')
    ) {
      throw this.#failure('delete', key, response);
    }
  }

  /** Lists keys a page at a time; each read is one ListObjectsV2 call. */
  async openScan(prefix: string): Promise<BackendScan> {
    const kv = `${this.#prefix}kv/`;
    const listPrefix = kv + encodeS3Key(prefix);
    let token: string | undefined;
    let done = false;
    return {
      read: async (maxEntries) => {
        assertScanBudget(maxEntries);
        if (done) return { keys: [], done: true };
        const page = await this.#list(
          listPrefix,
          Math.min(maxEntries, MAX_LIST_KEYS),
          token
        );
        token = page.next;
        done = page.next === undefined;
        const keys: string[] = [];
        for (const objectKey of page.keys) {
          // An object some other tool put under kv/ is not a record.
          const key = decodeS3Key(objectKey.slice(kv.length));
          if (key !== undefined && key.startsWith(prefix)) keys.push(key);
        }
        return { keys, done };
      },
      close: async () => {
        done = true;
      },
    };
  }

  /** Lists every key that begins with the prefix. */
  async list(prefix: string): Promise<readonly string[]> {
    const scan = await this.openScan(prefix);
    const keys: string[] = [];
    try {
      while (true) {
        const page = await scan.read(MAX_LIST_KEYS);
        keys.push(...page.keys);
        if (page.done) return keys;
      }
    } finally {
      await scan.close();
    }
  }

  /**
   * Consumes one nonce. Serialized across S3Backend instances over this store
   * in this process; the If-None-Match create also refuses a nonce another
   * process already consumed.
   */
  consumeNonce(input: ConsumeNonceInput): Promise<ConsumeNonceResult> {
    const consume = this.#coordinator.queue.then(() =>
      this.#consumeNonce(input)
    );
    this.#coordinator.queue = consume.then(
      () => undefined,
      () => undefined
    );
    return consume;
  }

  // Applies the shared replay state machine, then makes its decision durable:
  // deletes the nonces it cleaned and creates the one it accepted.
  async #consumeNonce(input: ConsumeNonceInput): Promise<ConsumeNonceResult> {
    validateConsumeNonceInput(input);
    const index = await this.#nonceIndex();
    const decision = consumeNonceState(index, input);
    try {
      for (const expired of decision.cleaned) {
        const response = await this.#request(
          'DELETE',
          this.#nonceKey(expired.key)
        );
        if (response.status >= 300 && response.status !== 404) {
          throw this.#failure('nonce cleanup', expired.key, response);
        }
      }
      if (decision.record === undefined) return decision.result;
      const record = new TextEncoder().encode(
        JSON.stringify({
          v: REPLAY_NONCE_RECORD_VERSION,
          expiresAt: decision.record.expiresAt,
        })
      );
      const nonceKey = this.#nonceKey(decision.record.key);
      if (await this.#create(nonceKey, 'replay nonce', record)) {
        return decision.result;
      }
      // Another process consumed it first. Check its record, drop the cached
      // index, and refuse the envelope as a replay.
      await this.#readNonceRecord(decision.record.key);
      this.#coordinator.index = undefined;
      return {
        status: 'replayed',
        activeCount: decision.result.activeCount,
        cleanedCount: decision.result.cleanedCount,
      };
    } catch (error) {
      // consumeNonceState changed the cached index first. Rebuild it from S3
      // after any failure so memory never runs ahead of the bucket.
      this.#coordinator.index = undefined;
      throw error;
    }
  }

  // Rebuilds the nonce index from the bucket on first use after a start, a
  // failure or a lost race.
  async #nonceIndex(): Promise<ReplayNonceIndex> {
    if (this.#coordinator.index !== undefined) return this.#coordinator.index;
    const prefix = `${this.#prefix}nonce/`;
    const names: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.#list(prefix, MAX_LIST_KEYS, token);
      for (const objectKey of page.keys) {
        const name = objectKey.slice(prefix.length);
        // A store nested under this one's nonce/ path owns that subtree.
        if (name.includes('/')) continue;
        if (!NONCE_KEY.test(name)) {
          throw new Error('replay nonce store contains a malformed record');
        }
        names.push(name);
        if (names.length > MAX_REPLAY_NONCE_CAPACITY) {
          throw new Error('replay nonce store exceeds its hard maximum');
        }
      }
      token = page.next;
    } while (token !== undefined);
    const byKey = new Map<string, number>();
    const expirations: NonceExpiration[] = [];
    for (let i = 0; i < names.length; i += NONCE_READ_CONCURRENCY) {
      const batch = names.slice(i, i + NONCE_READ_CONCURRENCY);
      const records = await Promise.all(
        batch.map((name) => this.#readNonceRecord(name, true))
      );
      batch.forEach((name, j) => {
        const expiresAt = records[j];
        if (expiresAt === undefined) return;
        byKey.set(name, expiresAt);
        pushExpiration(expirations, { key: name, expiresAt });
      });
    }
    this.#coordinator.index = { byKey, expirations };
    return this.#coordinator.index;
  }

  // Reads one nonce record's expiry. A record deleted since the listing is
  // undefined when `mayBeGone`, and an error otherwise.
  async #readNonceRecord(
    name: string,
    mayBeGone = false
  ): Promise<number | undefined> {
    const response = await this.#read(this.#nonceKey(name), 'replay nonce');
    if (response === undefined) {
      if (mayBeGone) return undefined;
      throw new Error('replay nonce store lost a record it reported');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(response.body));
    } catch {
      throw new Error('replay nonce store contains a malformed record');
    }
    const record = parsed as { v?: unknown; expiresAt?: unknown } | null;
    if (
      record === null ||
      typeof record !== 'object' ||
      Object.keys(record).sort().join(',') !== 'expiresAt,v' ||
      record.v !== REPLAY_NONCE_RECORD_VERSION ||
      !Number.isSafeInteger(record.expiresAt) ||
      (record.expiresAt as number) < 0
    ) {
      throw new Error('replay nonce store contains a malformed record');
    }
    return record.expiresAt as number;
  }

  // PUT with If-None-Match: *. True when this call created the object.
  async #create(
    objectKey: string,
    label: string,
    bytes: Uint8Array
  ): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.#write(objectKey, bytes, {
        'if-none-match': '*',
      });
      if (response.status === 200) return true;
      if (response.status === 412) return false;
      if (response.status === 409 && attempt < CONFLICT_RETRIES) {
        await sleep(10 * 2 ** attempt);
        continue;
      }
      throw this.#failure('create', label, response);
    }
  }

  // GET one object. Undefined when the key has none.
  async #read(
    objectKey: string,
    label: string
  ): Promise<S3Response | undefined> {
    const response = await this.#request('GET', objectKey);
    if (response.status === 404 && response.code === 'NoSuchKey') {
      return undefined;
    }
    if (response.status !== 200) throw this.#failure('get', label, response);
    return response;
  }

  // PUT one object with a signed payload hash, so S3 rejects a body that
  // arrives short or changed instead of storing it.
  #write(
    objectKey: string,
    bytes: Uint8Array,
    headers: Record<string, string>
  ): Promise<S3Response> {
    const body = bytes.slice();
    return this.#request(
      'PUT',
      objectKey,
      {
        ...headers,
        'content-type': 'application/octet-stream',
        // fetch leaves the length out of an empty body, and S3 refuses a PUT
        // without one.
        'content-length': String(body.byteLength),
        'x-amz-content-sha256': sha256Hex(body),
      },
      body
    );
  }

  // One ListObjectsV2 page under an object key prefix.
  async #list(
    prefix: string,
    maxKeys: number,
    token: string | undefined
  ): Promise<{ keys: string[]; next?: string }> {
    const query = new URLSearchParams({
      'list-type': '2',
      prefix,
      'max-keys': String(maxKeys),
    });
    if (token !== undefined) query.set('continuation-token', token);
    const response = await this.#request(
      'GET',
      '',
      undefined,
      undefined,
      query
    );
    if (response.status !== 200) throw this.#failure('list', prefix, response);
    const xml = new TextDecoder().decode(response.body);
    const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) =>
      xmlText(m[1])
    );
    // S3 can answer 200 with a body that ends early. Without the closing
    // tag a missing <IsTruncated> would read as a last page.
    if (!/<\/ListBucketResult>\s*$/.test(xml)) {
      throw new Error(`S3 list ${prefix} returned an incomplete response`);
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(
      xml
    )?.[1];
    if (truncated && next === undefined) {
      throw new Error('S3 list was truncated without a continuation token');
    }
    return truncated ? { keys, next: xmlText(next!) } : { keys };
  }

  // Signs and sends one request and reads its whole body. Throws
  // RequestNotSent when the request could not have reached S3, and the fetch
  // error itself when it may have.
  async #request(
    method: 'GET' | 'PUT' | 'DELETE',
    objectKey: string,
    headers?: Record<string, string>,
    body?: Uint8Array,
    query?: URLSearchParams
  ): Promise<S3Response> {
    let client: AwsClient;
    try {
      client = await this.#signer();
    } catch (error) {
      throw new RequestNotSent(error);
    }
    const url = new URL(
      objectKey
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/'),
      this.#bucketUrl
    );
    if (query !== undefined) url.search = query.toString();
    const signed = await client.sign(url.toString(), {
      method,
      headers,
      body: body as RequestInit['body'],
    });
    let response: Response;
    try {
      response = await this.#fetch(
        new Request(signed, { signal: AbortSignal.timeout(this.#timeoutMs) })
      );
    } catch (error) {
      throw neverConnected(error) ? new RequestNotSent(error) : error;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const code =
      response.status >= 300
        ? /<Code>([^<]*)<\/Code>/.exec(new TextDecoder().decode(bytes))?.[1]
        : undefined;
    return {
      status: response.status,
      etag: response.headers.get('etag'),
      body: bytes,
      ...(code === undefined ? {} : { code }),
    };
  }

  // A signing client for the current credentials, loaded again shortly
  // before temporary ones expire.
  async #signer(): Promise<AwsClient> {
    const cached = this.#client;
    if (cached !== undefined) {
      try {
        const { client, expiration } = await cached;
        if (
          expiration === undefined ||
          expiration.getTime() - Date.now() > CREDENTIAL_REFRESH_MS
        ) {
          return client;
        }
      } catch {
        // A failed load is tried again below.
      }
    }
    const source = this.#credentials;
    const loading = (async () => {
      const credentials =
        typeof source === 'function' ? await source() : source;
      return {
        client: new AwsClient({
          accessKeyId: credentials.accessKeyId,
          secretAccessKey: credentials.secretAccessKey,
          sessionToken: credentials.sessionToken,
          service: 's3',
          region: this.#region,
        }),
        expiration: credentials.expiration,
      };
    })();
    this.#client = loading;
    return (await loading).client;
  }

  // The version S3 gave a response: its ETag without quotes.
  #version(response: S3Response, key: string): string {
    const version = response.etag?.replace(/^W\//, '').replace(/^"|"$/g, '');
    if (version === undefined || !VERSION.test(version)) {
      throw new Error(`S3 answered for ${key} without a usable ETag`);
    }
    return version;
  }

  #failure(operation: string, key: string, response: S3Response): Error {
    return new Error(
      `S3 ${operation} ${key} failed: HTTP ${response.status}${
        response.code === undefined ? '' : ` ${response.code}`
      }`
    );
  }

  #recordKey(key: string): string {
    const objectKey = `${this.#prefix}kv/${encodeS3Key(key)}`;
    if (objectKey.length > MAX_OBJECT_KEY_BYTES) {
      throw new RangeError(
        `backend key is too long for S3 once encoded (${objectKey.length} of ${MAX_OBJECT_KEY_BYTES} bytes)`
      );
    }
    return objectKey;
  }

  #nonceKey(name: string): string {
    return `${this.#prefix}nonce/${name}`;
  }
}

// S3 answered and did not store anything: a client error other than those
// putIf handles itself, or 503 and 429, which S3 uses to shed load.
function refused(status: number): boolean {
  return (status >= 400 && status < 500) || status === 503;
}

// Marks a conditional write that did not change the key.
function unavailable(key: string, cause: unknown): BackendError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new BackendError('unavailable', `could not write ${key}: ${reason}`, {
    cause,
  });
}
