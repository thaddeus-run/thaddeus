import {
  type Backend,
  BackendError,
  type ConditionalBackend,
  type ConditionalWriteDomain,
  decodeRecord,
  encodeRecord,
  type ExpectedValue,
  hasConditionalWrites,
  type PutIfResult,
  type ReplayNonceBackend,
  type VersionedValue,
} from '@thaddeus.run/store';
import { randomBytes } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { hostname } from 'node:os';

// One server per store, enforced by the store itself.
//
// Each server keeps a node record under NODE_KEY_PREFIX and rewrites it every
// heartbeat with a conditional write. A server that starts lists the records,
// and a record that changes while it watches belongs to a running server, so
// it refuses to start. A record that does not change belongs to a server that
// stopped without cleaning up. The new server replaces it with a tombstone by
// a conditional write, so a server that was only paused finds its record
// taken on its next heartbeat and stops. docs/node-guard.md is the contract.

/**
 * How far this server's own ordering of writes reaches. The server orders each
 * repository's writes with a lock and caches in its own process (`withRepoLock`
 * and `repoCache` in server.ts) and writes views with a plain `put`, so two
 * servers on one store would overwrite each other's view updates whatever the
 * backend offers. This stays 'process' until those writes are conditional.
 */
export const SERVER_WRITE_ORDERING: ConditionalWriteDomain = 'process';

/** Where node records live in the store. */
export const NODE_KEY_PREFIX = 'server/node/';

/** How often a node rewrites its record unless told otherwise. */
export const DEFAULT_NODE_HEARTBEAT_MS = 2_000;

// A starting server waits this many of a record's heartbeats to see whether
// it changes. Five leaves room for a slow write or a busy event loop.
const OBSERVED_HEARTBEATS = 5;
// A node confirms its record before a write once this many heartbeats have
// passed without one. It must stay well below OBSERVED_HEARTBEATS: the margin
// is how long a write may take to land after the check.
const FENCE_HEARTBEATS = 2;
// A heartbeat that lands this many heartbeats after the previous one may
// have been held up while another server watched the record, judged it
// stopped and took over. On a backend whose conditional writes are not atomic
// between processes, a write paused after its check can even land on top of
// that server's tombstone. On such a backend the node then looks for other
// records before it trusts the heartbeat; a 'shared' backend's conditional
// write rules that out. It must stay below OBSERVED_HEARTBEATS.
const SUSPECT_HEARTBEATS = 4;
// Bounds on the heartbeat a record claims, so a bad record cannot make a
// starting server wait for hours or not at all.
const MIN_HEARTBEAT_MS = 10;
const MAX_HEARTBEAT_MS = 30_000;

const RECORD_KIND = 'thaddeus-node';

/** Whether servers may share one store, and why not when they may not. */
export type TopologyVerdict =
  | { readonly multiNode: true }
  | { readonly multiNode: false; readonly reason: string };

/**
 * Decides whether more than one server may run on one store. Both the server's
 * own ordering of writes and the backend's conditional writes must reach every
 * node. A backend without conditional writes, or whose conditional writes hold
 * only within one process, would let two servers silently overwrite each
 * other's heads.
 */
export function topologyVerdict(
  serverOrdering: ConditionalWriteDomain,
  backend: Backend
): TopologyVerdict {
  if (serverOrdering !== 'shared') {
    return {
      multiNode: false,
      reason:
        "this server orders each repository's writes in its own process, so two servers on one store would overwrite each other's view updates",
    };
  }
  if (!hasConditionalWrites(backend)) {
    return {
      multiNode: false,
      reason:
        'this backend has no conditional writes, so two servers on it would overwrite each other',
    };
  }
  if (backend.conditionalWrites !== 'shared') {
    return {
      multiNode: false,
      reason:
        "this backend's conditional writes are atomic only within one process, so two servers on it would overwrite each other",
    };
  }
  return { multiNode: true };
}

/** What a node record says about the process that wrote it. */
export interface ProcessFacts {
  readonly host: string;
  readonly pid: number;
  /** The kernel's boot id, on Linux. */
  readonly boot?: string;
  /** The process's pid namespace, on Linux. */
  readonly pidns?: string;
}

/** Another server's node record, as a refusal reports it. */
export interface PeerNode {
  readonly key: string;
  readonly id?: string;
  readonly state?: string;
  readonly host?: string;
  readonly pid?: number;
  readonly version?: string;
  readonly startedAt?: string;
}

export interface NodeGuardOptions {
  /** How often this node rewrites its record. Default 2 s. */
  heartbeatMs?: number;
  /** This server's write ordering. Default SERVER_WRITE_ORDERING. */
  serverOrdering?: ConditionalWriteDomain;
  /** The release this server runs, stored in its record. */
  version?: string;
  /** Progress, such as the wait for a server that may have stopped. */
  log?: (line: string) => void;
  /** A monotonic clock in milliseconds. Tests replace it. */
  now?: () => number;
  /** Facts about this process. Tests replace them. */
  self?: ProcessFacts;
  /** Whether a pid on this host is running. Tests replace it. */
  isAlive?: (pid: number) => boolean;
  /** Aborts the start: the record is deleted and the abort reason thrown. */
  signal?: AbortSignal;
}

export interface NodeGuard {
  readonly id: string;
  readonly key: string;
  /**
   * The backend to give the server. Every write first checks that this node
   * still holds its record, and is refused with BackendError 'unavailable'
   * once it does not.
   */
  readonly backend: Backend & ReplayNonceBackend & ConditionalBackend;
  /** Settles with the reason once another server has taken over the store. */
  readonly lost: Promise<string>;
  /** Stops the heartbeat and deletes this node's record. Safe to repeat. */
  release(): Promise<void>;
}

/** Thrown when another running server already uses the store. */
export class NodeRefusedError extends Error {
  readonly peers: readonly PeerNode[];

  constructor(peers: readonly PeerNode[], reason: string) {
    const names = peers.map(describePeer).join('; ');
    super(
      `another thaddeus server is running on this store (${names}), and ${reason}. Stop it first, or give each server its own store`
    );
    this.name = 'NodeRefusedError';
    this.peers = peers;
  }
}

interface NodeRecord {
  readonly kind: typeof RECORD_KIND;
  readonly id: string;
  readonly state: 'starting' | 'serving';
  readonly beat: number;
  readonly heartbeatMs: number;
  readonly host: string;
  readonly pid: number;
  readonly boot?: string;
  readonly pidns?: string;
  readonly version?: string;
  readonly startedAt: string;
}

interface Tombstone {
  readonly kind: typeof RECORD_KIND;
  readonly retiredBy: string;
  readonly host: string;
  readonly pid: number;
}

// Guards running in this process. Two servers in one process on one store
// break each other too, and a pid check cannot tell them apart.
const liveGuards = new Set<string>();

/**
 * Claims a node record in `backend` and returns once this server may serve.
 * Throws NodeRefusedError when another server is running on the store and
 * `topologyVerdict` does not allow more than one. Waits up to five of a
 * record's heartbeats when a record may belong to a server that stopped
 * without cleaning up.
 */
export async function guardNode(
  backend: Backend & ReplayNonceBackend,
  options: NodeGuardOptions = {}
): Promise<NodeGuard> {
  if (!hasConditionalWrites(backend)) {
    throw new TypeError(
      'the node guard needs a backend with conditional writes'
    );
  }
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_NODE_HEARTBEAT_MS;
  if (
    !Number.isSafeInteger(heartbeatMs) ||
    heartbeatMs < MIN_HEARTBEAT_MS ||
    heartbeatMs > MAX_HEARTBEAT_MS
  ) {
    throw new RangeError(
      `heartbeatMs must be an integer from ${MIN_HEARTBEAT_MS} to ${MAX_HEARTBEAT_MS}`
    );
  }
  const now = options.now ?? (() => performance.now());
  const self = options.self ?? processFacts();
  const isAlive = options.isAlive ?? processIsAlive;
  const log = options.log ?? (() => {});
  const verdict = topologyVerdict(
    options.serverOrdering ?? SERVER_WRITE_ORDERING,
    backend
  );
  const id = randomBytes(16).toString('hex');
  const key = `${NODE_KEY_PREFIX}${id}`;
  const node = new HeldNode(
    backend,
    key,
    heartbeatMs,
    now,
    !verdict.multiNode && backend.conditionalWrites !== 'shared',
    (record) => provablyStopped(record, self, isAlive),
    {
      kind: RECORD_KIND,
      id,
      state: 'starting',
      beat: 0,
      heartbeatMs,
      host: self.host,
      pid: self.pid,
      ...(self.boot === undefined ? {} : { boot: self.boot }),
      ...(self.pidns === undefined ? {} : { pidns: self.pidns }),
      ...(options.version === undefined ? {} : { version: options.version }),
      startedAt: new Date().toISOString(),
    }
  );
  await node.create();
  liveGuards.add(id);
  try {
    const live = await livePeers(backend, {
      key,
      heartbeatMs,
      self,
      isAlive,
      log,
      refuseEarly: !verdict.multiNode,
      signal: options.signal,
    });
    if (live.length > 0 && !verdict.multiNode) {
      throw new NodeRefusedError(live, verdict.reason);
    }
    options.signal?.throwIfAborted();
    await node.serve();
    options.signal?.throwIfAborted();
  } catch (error) {
    // The refusal matters more than a failed cleanup, which only leaves a
    // record the next server waits out.
    await node.release().catch(() => {});
    liveGuards.delete(id);
    throw error;
  }
  return {
    id,
    key,
    backend: fencedBackend(backend, () => node.fence()),
    lost: node.lost,
    release: async () => {
      await node.release();
      liveGuards.delete(id);
    },
  };
}

// The record one node holds: its heartbeat, the version it last wrote, and
// whether another server has taken it over.
class HeldNode {
  readonly lost: Promise<string>;
  #record: NodeRecord;
  #version = '';
  // When the last heartbeat that landed was started, on the monotonic clock
  // and on the wall clock. The monotonic clock may stop while the host
  // sleeps, so a gap counts as the larger of the two.
  #confirmedAt = Number.NEGATIVE_INFINITY;
  #confirmedWall = Number.NEGATIVE_INFINITY;
  // How many heartbeats have landed and been taken, so serve() can tell
  // whether its own one did.
  #confirmations = 0;
  #inFlight: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #lostReason: string | undefined;
  #resolveLost: (reason: string) => void = () => {};
  #released = false;
  #releasing: Promise<void> | undefined;

  constructor(
    readonly backend: Backend & ConditionalBackend,
    readonly key: string,
    readonly heartbeatMs: number,
    readonly now: () => number,
    // Whether a late heartbeat must look for other records: this node must
    // be the only one, and the backend's conditional writes are not shared.
    readonly checkLateBeats: boolean,
    // Whether a record's process is provably gone (see provablyStopped).
    readonly stopped: (record: NodeRecord) => boolean,
    record: NodeRecord
  ) {
    this.#record = record;
    this.lost = new Promise((resolve) => {
      this.#resolveLost = resolve;
    });
  }

  // Writes the record for the first time and starts the heartbeat.
  async create(): Promise<void> {
    const started = this.now();
    let result: PutIfResult;
    try {
      result = await this.backend.putIf(this.key, encodeRecord(this.#record), {
        absent: true,
      });
    } catch (error) {
      // The write may have landed with its answer lost. The key is this
      // node's own random id, so deleting it cannot touch another server.
      await this.backend.delete(this.key).catch(() => {});
      throw error;
    }
    if (result.status !== 'written') {
      throw new Error(`node record ${this.key} already exists`);
    }
    this.#version = result.version;
    this.#confirm(started, Date.now());
    this.#schedule();
  }

  // Marks the record serving. Throws if that write does not land, or if
  // another server took the record over first.
  async serve(): Promise<void> {
    await this.#inFlight;
    this.#record = { ...this.#record, state: 'serving' };
    const before = this.#confirmations;
    await this.#beat();
    if (this.#lostReason !== undefined) {
      throw new Error(
        `another thaddeus server took over this store while this one was starting: ${this.#lostReason}`
      );
    }
    if (this.#confirmations === before) {
      throw new BackendError('unavailable', 'could not write the node record');
    }
  }

  // Runs before every write the server makes. A node that has gone too long
  // without a heartbeat landing confirms its record first, so a server that
  // was paused while another took over cannot write when it resumes.
  async fence(): Promise<void> {
    this.#refuseIfDone();
    const limit = this.heartbeatMs * FENCE_HEARTBEATS;
    if (this.#sinceConfirmed() <= limit) return;
    await this.#beat();
    this.#refuseIfDone();
    if (this.#sinceConfirmed() > limit) {
      throw new BackendError(
        'unavailable',
        'this server could not confirm its node record, so it does not write'
      );
    }
  }

  // Stops writes at once, then deletes the record. Calls during a release
  // share it; after a failed delete the next call tries again.
  release(): Promise<void> {
    this.#released = true;
    clearTimeout(this.#timer);
    this.#releasing ??= (async () => {
      await this.#inFlight;
      // A lost record now belongs to the server that took it over.
      if (this.#lostReason === undefined) await this.backend.delete(this.key);
    })().catch((error: unknown) => {
      this.#releasing = undefined;
      throw error;
    });
    return this.#releasing;
  }

  #refuseIfDone(): void {
    if (this.#released) {
      throw new BackendError(
        'unavailable',
        'this server released its node record, so it does not write'
      );
    }
    if (this.#lostReason !== undefined) throw this.#refusal();
  }

  #schedule(): void {
    if (this.#released || this.#lostReason !== undefined) return;
    this.#timer = setTimeout(() => {
      void this.#beat().finally(() => this.#schedule());
    }, this.heartbeatMs);
    this.#timer.unref();
  }

  // One heartbeat at a time; callers that arrive during one share it.
  #beat(): Promise<void> {
    this.#inFlight ??= this.#write().finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  #confirm(monotonic: number, wall: number): void {
    this.#confirmedAt = monotonic;
    this.#confirmedWall = wall;
    this.#confirmations += 1;
  }

  #sinceConfirmed(): number {
    return Math.max(
      this.now() - this.#confirmedAt,
      Date.now() - this.#confirmedWall
    );
  }

  async #write(): Promise<void> {
    if (this.#released || this.#lostReason !== undefined) return;
    for (let attempt = 0; ; attempt++) {
      const started = this.now();
      const startedWall = Date.now();
      const next = { ...this.#record, beat: this.#record.beat + 1 };
      let result: PutIfResult;
      try {
        result = await this.backend.putIf(this.key, encodeRecord(next), {
          version: this.#version,
        });
      } catch {
        // The store may be down, or the write landed and its answer was
        // lost. The fence refuses writes until a heartbeat lands again.
        return;
      }
      if (result.status === 'written') {
        await this.#landed(next, result.version, started, startedWall);
        return;
      }
      let current: VersionedValue | undefined;
      try {
        current = await this.backend.getVersioned(this.key);
      } catch {
        return;
      }
      // An earlier heartbeat whose call failed may have landed after all:
      // the key then still holds this node's record under a newer version.
      const mine = current === undefined ? undefined : parseNode(current.bytes);
      if (
        attempt > 0 ||
        current === undefined ||
        mine === undefined ||
        mine.id !== this.#record.id
      ) {
        this.#lose(lossReason(current?.bytes));
        return;
      }
      this.#version = current.version;
      this.#record = { ...this.#record, beat: mine.beat };
    }
  }

  // Takes a heartbeat that landed, unless it landed so late that another
  // server may have taken over meanwhile and is now on the store.
  async #landed(
    next: NodeRecord,
    version: string,
    started: number,
    startedWall: number
  ): Promise<void> {
    this.#record = next;
    this.#version = version;
    const gapMs = this.#sinceConfirmed();
    if (this.checkLateBeats && gapMs > SUSPECT_HEARTBEATS * this.heartbeatMs) {
      let other: PeerNode | undefined;
      try {
        other = await this.#anotherRecord();
      } catch {
        // Unconfirmed: the fence refuses writes until a heartbeat lands.
        return;
      }
      if (other !== undefined) {
        this.#lose(
          `this server's heartbeat took ${(gapMs / 1_000).toFixed(1)} s, long enough for another server to judge it stopped, and the store now holds ${describePeer(other)}`
        );
        return;
      }
    }
    this.#confirm(started, startedWall);
  }

  // The first other node record that is neither a tombstone nor left by a
  // process provably gone, if any.
  async #anotherRecord(): Promise<PeerNode | undefined> {
    for (const key of await this.backend.list(NODE_KEY_PREFIX)) {
      if (key === this.key) continue;
      const bytes = await this.backend.get(key);
      if (bytes === undefined || parseTombstone(bytes) !== undefined) continue;
      const record = parseNode(bytes);
      if (record !== undefined && this.stopped(record)) continue;
      return peerOf(key, record);
    }
    return undefined;
  }

  #lose(reason: string): void {
    if (this.#lostReason !== undefined) return;
    this.#lostReason = reason;
    clearTimeout(this.#timer);
    this.#resolveLost(reason);
  }

  #refusal(): BackendError {
    return new BackendError(
      'unavailable',
      `this server no longer holds its node record: ${this.#lostReason}`
    );
  }
}

// Says who took a node's record over, from what its key holds now.
function lossReason(current: Uint8Array | undefined): string {
  const tombstone = current === undefined ? undefined : parseTombstone(current);
  if (tombstone !== undefined) {
    return `another thaddeus server (node ${short(tombstone.retiredBy)} on ${tombstone.host}, pid ${tombstone.pid}) found this server's node record unchanged, judged it stopped and took over the store`;
  }
  return current === undefined
    ? "this server's node record was removed, so another thaddeus server may have taken over the store"
    : "this server's node record was overwritten, so another thaddeus server may have taken over the store";
}

// Lists the other node records and returns the ones whose servers are running.
// Records of servers that stopped are retired along the way.
async function livePeers(
  backend: Backend & ConditionalBackend,
  context: {
    key: string;
    heartbeatMs: number;
    self: ProcessFacts;
    isAlive: (pid: number) => boolean;
    log: (line: string) => void;
    refuseEarly: boolean;
    signal: AbortSignal | undefined;
  }
): Promise<PeerNode[]> {
  const live: PeerNode[] = [];
  const watched: {
    key: string;
    first: VersionedValue;
    record: NodeRecord | undefined;
  }[] = [];
  for (const key of await backend.list(NODE_KEY_PREFIX)) {
    if (key === context.key) continue;
    const first = await backend.getVersioned(key);
    if (first === undefined) continue;
    const tombstone = parseTombstone(first.bytes);
    const record = parseNode(first.bytes);
    if (tombstone !== undefined) {
      // A record another server retired. It stays until the next server
      // starts, so its owner can say who took over; its owner's conditional
      // writes fail whether it is there or not.
      await backend.delete(key);
      continue;
    }
    if (record !== undefined && liveGuards.has(record.id)) {
      live.push(peerOf(key, record));
      continue;
    }
    if (
      record !== undefined &&
      provablyStopped(record, context.self, context.isAlive)
    ) {
      if (!(await retire(backend, key, first, context))) {
        live.push(peerOf(key, record));
      }
      continue;
    }
    watched.push({ key, first, record });
  }
  if (watched.length === 0 || (live.length > 0 && context.refuseEarly)) {
    return live;
  }
  // A record says how often its server writes it. An unreadable one is
  // watched for this server's own heartbeats.
  const waitMs = Math.max(
    ...watched.map(
      ({ record }) =>
        OBSERVED_HEARTBEATS *
        clampHeartbeat(record?.heartbeatMs ?? context.heartbeatMs)
    )
  );
  const others = watched
    .map(({ key, record }) => describePeer(peerOf(key, record)))
    .join('; ');
  context.log(
    `waiting ${(waitMs / 1_000).toFixed(1)} s to see whether ${
      watched.length === 1
        ? "this store's other server is"
        : "this store's other servers are"
    } still running (${others})`
  );
  await sleep(waitMs, context.signal);
  for (const { key, first, record } of watched) {
    const second = await backend.getVersioned(key);
    // Gone, or retired by another starting server: not running.
    if (second === undefined || parseTombstone(second.bytes) !== undefined) {
      continue;
    }
    if (second.version !== first.version) {
      live.push(peerOf(key, parseNode(second.bytes) ?? record));
      continue;
    }
    if (await retire(backend, key, second, context)) continue;
    // The record changed after the second read. Count it unless it is now
    // gone or retired.
    const third = await backend.getVersioned(key);
    if (third !== undefined && parseTombstone(third.bytes) === undefined) {
      live.push(peerOf(key, parseNode(third.bytes) ?? record));
    }
  }
  return live;
}

// Waits `ms`, or rejects with the abort reason once `signal` aborts.
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Replaces a stopped server's record with a tombstone naming this server.
// The conditional write fails if the record changed since it was read, which
// means its server is running after all: the caller then counts it as live.
async function retire(
  backend: Backend & ConditionalBackend,
  key: string,
  seen: VersionedValue,
  by: { key: string; self: ProcessFacts }
): Promise<boolean> {
  const tombstone: Tombstone = {
    kind: RECORD_KIND,
    retiredBy: by.key.slice(NODE_KEY_PREFIX.length),
    host: by.self.host,
    pid: by.self.pid,
  };
  const expected: ExpectedValue = { version: seen.version };
  const result = await backend.putIf(key, encodeRecord(tombstone), expected);
  return result.status === 'written';
}

/**
 * True only when this process can prove the record's server is not running:
 * it ran on this kernel in this pid namespace, and its pid is now free or
 * is this process's own. Anything else, such as another container or host,
 * waits and watches instead.
 */
function provablyStopped(
  record: NodeRecord,
  self: ProcessFacts,
  isAlive: (pid: number) => boolean
): boolean {
  if (self.boot === undefined || self.pidns === undefined) return false;
  if (record.boot !== self.boot || record.pidns !== self.pidns) return false;
  return record.pid === self.pid || !isAlive(record.pid);
}

// Reads what a node record says about this process. The boot id and pid
// namespace exist only on Linux; without them no record is provably stopped.
function processFacts(): ProcessFacts {
  const boot = readFact(() =>
    readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
  );
  const pidns = readFact(() => readlinkSync('/proc/self/ns/pid'));
  return {
    host: hostname(),
    pid: process.pid,
    ...(boot === undefined ? {} : { boot }),
    ...(pidns === undefined ? {} : { pidns }),
  };
}

function readFact(read: () => string): string | undefined {
  try {
    const value = read().trim();
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means a process with that pid exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// Wraps a backend so every write waits for `fence` first. Reads pass straight
// through; a stale read is harmless because the writes that would act on it
// are fenced.
function fencedBackend(
  backend: Backend & ReplayNonceBackend & ConditionalBackend,
  fence: () => Promise<void>
): Backend & ReplayNonceBackend & ConditionalBackend {
  const wrapped: Backend & ReplayNonceBackend & ConditionalBackend = {
    get coordinationDomain(): object {
      return backend.coordinationDomain ?? backend;
    },
    conditionalWrites: backend.conditionalWrites,
    get: (key) => backend.get(key),
    getVersioned: (key) => backend.getVersioned(key),
    list: (prefix) => backend.list(prefix),
    openScan: (prefix) => backend.openScan(prefix),
    put: async (key, bytes) => {
      await fence();
      await backend.put(key, bytes);
    },
    putIf: async (key, bytes, expected) => {
      await fence();
      return backend.putIf(key, bytes, expected);
    },
    delete: async (key) => {
      await fence();
      await backend.delete(key);
    },
    consumeNonce: async (input) => {
      await fence();
      return backend.consumeNonce(input);
    },
  };
  const putIfAbsent = backend.putIfAbsent?.bind(backend);
  if (putIfAbsent !== undefined) {
    wrapped.putIfAbsent = async (key, bytes) => {
      await fence();
      return putIfAbsent(key, bytes);
    };
  }
  return wrapped;
}

function parseNode(bytes: Uint8Array): NodeRecord | undefined {
  const value = decodeSafely(bytes);
  if (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === RECORD_KIND &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { pid?: unknown }).pid === 'number'
  ) {
    return value as NodeRecord;
  }
  return undefined;
}

function parseTombstone(bytes: Uint8Array): Tombstone | undefined {
  const value = decodeSafely(bytes);
  if (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === RECORD_KIND &&
    typeof (value as { retiredBy?: unknown }).retiredBy === 'string'
  ) {
    return value as Tombstone;
  }
  return undefined;
}

function decodeSafely(bytes: Uint8Array): unknown {
  try {
    return decodeRecord(bytes);
  } catch {
    return undefined;
  }
}

function clampHeartbeat(ms: unknown): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    return MAX_HEARTBEAT_MS;
  }
  return Math.min(MAX_HEARTBEAT_MS, Math.max(MIN_HEARTBEAT_MS, ms));
}

function peerOf(key: string, record: NodeRecord | undefined): PeerNode {
  if (record === undefined) return { key };
  return {
    key,
    id: record.id,
    state: record.state,
    host: record.host,
    pid: record.pid,
    ...(record.version === undefined ? {} : { version: record.version }),
    startedAt: record.startedAt,
  };
}

function describePeer(peer: PeerNode): string {
  if (peer.id === undefined) return `an unreadable node record at ${peer.key}`;
  const version =
    peer.version === undefined ? '' : `, thaddeus ${peer.version}`;
  return `node ${short(peer.id)} on ${peer.host}, pid ${peer.pid}${version}, ${peer.state} since ${peer.startedAt}`;
}

function short(id: string): string {
  return id.slice(0, 8);
}
