import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import type { Identity } from '@thaddeus.run/identity';
import {
  type Backend,
  decodeRecord,
  encodeRecord,
  type Ref,
  type Store,
} from '@thaddeus.run/store';

import { type Op, signOp, verifyOp } from './op';

// Two concurrent ops on the same path — neither is the other's ancestor. LWW
// still yields a deterministic winner; content merge is deferred (spec §11).
export interface Conflict {
  readonly path: string;
  readonly ops: readonly string[];
  readonly winner: string;
}

// What a public mirror sees for an op. An embargoed op exposes only an opaque
// ordering token (enough to place it in sequence, naming nothing) plus a pointer
// to its capability-gated metadata, released at T via the membrane.
export type PublicOp =
  | { readonly kind: 'open'; readonly op: Op }
  | {
      readonly kind: 'embargoed';
      readonly id: string;
      readonly ordering_token: string;
      readonly sealed_meta: Ref;
    };

// The log's deterministic total order: lamport, then id as a tiebreak.
function compareOps(x: Op, y: Op): number {
  const byLamport = x.lamport - y.lamport;
  if (byLamport !== 0) {
    return byLamport;
  }
  return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
}

// Bitset helpers for conflicts(): bit i of a Uint32Array is word i >>> 5,
// bit i & 31.
function hasBit(bits: Uint32Array, i: number): boolean {
  return ((bits[i >>> 5] ?? 0) & (1 << (i & 31))) !== 0;
}

function popcount(bits: Uint32Array): number {
  let count = 0;
  for (let word of bits) {
    while (word !== 0) {
      word &= word - 1;
      count++;
    }
  }
  return count;
}

function forEachBit(bits: Uint32Array, visit: (i: number) => void): void {
  for (const [w, value] of bits.entries()) {
    let word = value;
    while (word !== 0) {
      const low = word & -word;
      visit(w * 32 + 31 - Math.clz32(low));
      word ^= low;
    }
  }
}

// How many backend reads a cold load keeps in flight at once. Bounded so a
// large repository cannot exhaust file descriptors or sockets.
const LOAD_CONCURRENCY = 64;

// Yields every key with its bytes, in key order, reading LOAD_CONCURRENCY keys
// at a time: a cold load waits on one round of reads per batch instead of one
// per key, and holds at most one batch of undecoded bytes.
async function* readAll(
  backend: Backend,
  keys: readonly string[]
): AsyncGenerator<[string, Uint8Array | undefined]> {
  for (let i = 0; i < keys.length; i += LOAD_CONCURRENCY) {
    const batch = keys.slice(i, i + LOAD_CONCURRENCY);
    const values = await Promise.all(
      batch.map(async (key) => backend.get(key))
    );
    for (const [j, key] of batch.entries()) {
      yield [key, values[j]];
    }
  }
}

// How many head-set projections materialize() keeps. Two covers a workspace
// view and the branch it forked from; each holds one id per reachable op.
const MAX_PROJECTIONS = 2;

// What materialize() derives from one head-set, kept so the next call with the
// same heads, or with heads that descend from them, does not redo the walk.
// `last` holds, per path, the latest op in (lamport, id) order among the
// reachable ops with no embargo record; ops with one are kept in `embargoed`
// and checked per call, because whether they place depends on the reader.
interface Projection {
  heads: readonly string[];
  readonly reachable: Set<string>;
  readonly missing: Set<string>;
  readonly last: Map<string, Op>;
  readonly embargoed: Op[];
}

/** Signals a broken stored frontier without exposing the missing identifier. */
export class MissingReachableOperationError extends Error {
  constructor() {
    super('signed snapshot references a missing operation');
    this.name = 'MissingReachableOperationError';
  }
}

// In-memory operation log. The source of truth is the signed-op DAG; file
// snapshots are derived by materialize(). Durable when constructed with a
// Backend (write-through + static load). Spike — not concurrency-safe,
// single process.
export class OpLog {
  readonly #store: Store;
  readonly #ops: Map<string, Op> = new Map();
  readonly #views: Map<string, string[]> = new Map();
  readonly #embargo: Map<
    string,
    { metaRef: Ref; token: string; revealed: boolean }
  > = new Map();
  readonly #backend: Backend | undefined;
  // ops() in (lamport, id) order, dropped whenever an op is added.
  #sorted: readonly Op[] | undefined;
  // materialize() projections by head-set key, least recently used first.
  readonly #projections: Map<string, Projection> = new Map();

  constructor(store: Store, backend?: Backend) {
    this.#store = store;
    this.#backend = backend;
  }

  // Rebuild the op-DAG + views + embargo from a backend. Call AFTER
  // MemoryStore.open over the same scope (ops reference content the store holds).
  // A torn/old-version/corrupt record that fails to decode is skipped, never
  // surfaced as truth.
  static async load(store: Store, backend: Backend): Promise<OpLog> {
    const log = new OpLog(store, backend);
    for await (const [, bytes] of readAll(backend, await backend.list('op/'))) {
      if (bytes === undefined) {
        continue;
      }
      let op: Op;
      try {
        op = decodeRecord(bytes) as Op;
      } catch {
        continue; // torn/old-version/corrupt record — skip, never surface as truth
      }
      if (!verifyOp(op)) {
        continue; // torn or tampered — never surface as truth
      }
      log.#addOp(Object.freeze(op));
    }
    for await (const [key, bytes] of readAll(
      backend,
      await backend.list('view/')
    )) {
      if (bytes === undefined) {
        continue;
      }
      try {
        log.#views.set(
          key.slice('view/'.length),
          decodeRecord(bytes) as string[]
        );
      } catch {
        continue; // torn/old-version/corrupt record — skip, never surface as truth
      }
    }
    for await (const [key, bytes] of readAll(
      backend,
      await backend.list('embargo/')
    )) {
      if (bytes === undefined) {
        continue;
      }
      try {
        log.#embargo.set(
          key.slice('embargo/'.length),
          decodeRecord(bytes) as {
            metaRef: Ref;
            token: string;
            revealed: boolean;
          }
        );
      } catch {
        continue; // torn/old-version/corrupt record — skip, never surface as truth
      }
    }
    return log;
  }

  // Durable view re-point: in-memory set + write-through. Use this (not view())
  // for re-points that must survive a restart (e.g. landing onto `main`).
  // Without a backend it is exactly view().
  async repoint(name: string, heads: readonly string[]): Promise<void> {
    this.#views.set(name, [...heads]);
    if (this.#backend !== undefined) {
      await this.#backend.put(`view/${name}`, encodeRecord([...heads]));
    }
  }

  // Remove a named view from memory and durable storage. Ops and objects remain;
  // this only drops the branch/inspect name over a head-set.
  async dropView(name: string): Promise<void> {
    this.#views.delete(name);
    if (this.#backend !== undefined) {
      await this.#backend.delete(`view/${name}`);
    }
  }

  // Write-through for an op + its view (no-op without a backend).
  // NOTE: the two writes (op then view) are NOT atomic — a crash between them
  // leaves the op present in the backend but the view not yet advanced, which
  // load() surfaces as a recoverable trailing view (non-corrupting), per the
  // persistence spec's best-effort crash-consistency guarantee.
  async #persistCommit(view: string, op: Op): Promise<void> {
    if (this.#backend !== undefined) {
      await this.#backend.put(`op/${op.id}`, encodeRecord(op));
      await this.#backend.put(
        `view/${view}`,
        encodeRecord(this.#views.get(view) ?? [])
      );
    }
  }

  // Record an edit. Build → seal → commit: the op is signed but NOT placed in
  // the log until any embargo registration succeeds. So if #embargoOp throws —
  // a bad timestamp, or any future fallible store op — the op never enters the
  // log and can never be served as an open, public op. Fail-closed by
  // construction (no rollback to get wrong).
  async write(
    view: string,
    path: string,
    bytes: Uint8Array,
    author: Identity,
    opts?: { embargoUntil?: string; at?: string }
  ): Promise<Op> {
    const ref = await this.#store.put(bytes, author);
    const op = this.#sign(view, path, ref, author, opts?.at);
    if (opts?.embargoUntil !== undefined) {
      await this.#embargoOp(op, opts.embargoUntil, author);
    }
    this.#commit(view, op);
    await this.#persistCommit(view, op);
    return op;
  }

  // Seal an op's metadata as a second capability-gated object and schedule its
  // reveal at T. Only an opaque token + the sealed-meta pointer go public.
  async #embargoOp(op: Op, at: string, by: Identity): Promise<void> {
    const meta = new TextEncoder().encode(
      JSON.stringify({ ...op, sig: bytesToHex(op.sig) })
    );
    const metaRef = await this.#store.put(meta, by);
    await this.#store.scheduleReveal(metaRef, at, by);
    const token = bytesToHex(
      blake3(new TextEncoder().encode(`token:${op.id}`))
    );
    this.#embargo.set(op.id, { metaRef, token, revealed: false });
    // A projection classified its ops by embargo when it took them in.
    this.#projections.clear();
    if (this.#backend !== undefined) {
      await this.#backend.put(
        `embargo/${op.id}`,
        encodeRecord({ metaRef, token, revealed: false })
      );
    }
  }

  // Durably ingest a peer/pushed op (the server's verify-don't-trust path):
  // verifyOp (reject on failure), write through op/<id>, then append frozen.
  // Persist-first so a failed backend write leaves the op absent from the hot
  // map — no visible-but-non-durable state. Touches no view — views move only
  // via repoint/land.
  async ingest(op: Op): Promise<void> {
    if (!verifyOp(op)) {
      throw new TypeError(`refusing to ingest an unverifiable op: ${op.id}`);
    }
    if (this.#backend !== undefined) {
      await this.#backend.put(`op/${op.id}`, encodeRecord(op));
    }
    this.#addOp(Object.freeze(op));
  }

  // Ingest a signed op from a peer — the convergence entry point. Verifies the
  // signature/id, links it into the DAG, idempotent on op id. Views are NOT
  // moved: peer ops land in the graph; a view advances only on write/re-point.
  // NOTE: append (peer ingest) is in-memory only; durably persisting
  // peer-delivered ops lands with the federation wire (deferred). Local writes
  // (write/remove) and re-points (repoint) are the persisted paths.
  // `verified` is for a caller that already ran verifyOp on this exact op, so
  // rebuilding a log from many checked ops does not verify each one again.
  append(op: Op, options: { readonly verified?: boolean } = {}): void {
    if (options.verified !== true && !verifyOp(op)) {
      throw new Error(`refusing unverifiable op ${op.id}`);
    }
    if (!this.#ops.has(op.id)) {
      this.#addOp(op);
    }
  }

  // Build + sign an op extending `view`'s heads — no mutation, not yet placed.
  // `at` defaults to the current wall-clock; callers pin it for deterministic
  // tests. It is descriptive only — `lamport` + the DAG remain the ordering key.
  #sign(
    view: string,
    path: string,
    payload: Ref | null,
    author: Identity,
    at?: string
  ): Op {
    const parents = this.heads(view);
    const lamport = this.#nextLamport(parents);
    return signOp(
      { path, parents, lamport, at: at ?? new Date().toISOString(), payload },
      author
    );
  }

  // Place a built op into the DAG and advance its view. The commit step that
  // write() defers until after a successful embargo registration.
  #commit(view: string, op: Op): void {
    this.#addOp(Object.freeze(op));
    this.#views.set(view, [op.id]);
  }

  // Every op enters the log here, so the cached ops() order is dropped with it.
  // Projections stay valid for a new id: an op's id fixes its parents, so it
  // cannot change an existing head-set's closure, except by filling a missing
  // parent, which #stale checks.
  #addOp(op: Op): void {
    const previous = this.#ops.get(op.id);
    if (previous !== undefined && previous !== op) {
      // A re-ingested op replaces the stored record; projections hold the old.
      this.#projections.clear();
    }
    this.#ops.set(op.id, op);
    this.#sorted = undefined;
  }

  // The shared builder for write/remove: build then immediately place.
  #appendLocal(
    view: string,
    path: string,
    payload: Ref | null,
    author: Identity,
    at?: string
  ): Op {
    const op = this.#sign(view, path, payload, author, at);
    this.#commit(view, op);
    return op;
  }

  // Root op (no parents) is lamport 0; otherwise 1 + max(parents.lamport).
  #nextLamport(parents: readonly string[]): number {
    if (parents.length === 0) {
      return 0;
    }
    return (
      1 + Math.max(...parents.map((id) => this.#ops.get(id)?.lamport ?? 0))
    );
  }

  // Create or re-point a named view. A view is just a name over a head-set —
  // not a copy of the tree.
  view(name: string, heads: readonly string[] = []): void {
    this.#views.set(name, [...heads]);
  }

  // Zero-copy branch: a new view whose heads start equal to fromView's heads.
  // Copies a handful of ids, never ops — so every agent can have its own view
  // for free (P6).
  fork(name: string, fromView: string): void {
    this.#views.set(name, [...this.heads(fromView)]);
  }

  // Every named view, sorted. A view is a name over a head-set, so this is the
  // branch list — callers filter any names they treat as internal.
  views(): readonly string[] {
    return [...this.#views.keys()].sort();
  }

  // Whether a view name is known (distinguishes "no such view" from a view that
  // exists but is empty — `heads()` returns [] for both).
  hasView(name: string): boolean {
    return this.#views.has(name);
  }

  // A view's heads, or — with no view — the global frontier: every op that is
  // no other known op's parent (the DAG's sink nodes), deterministic given the
  // op set.
  heads(view?: string): readonly string[] {
    if (view !== undefined) {
      return this.#views.get(view) ?? [];
    }
    const parented = new Set<string>();
    for (const op of this.#ops.values()) {
      for (const p of op.parents) {
        parented.add(p);
      }
    }
    return [...this.#ops.keys()].filter((id) => !parented.has(id));
  }

  // All ops in a deterministic total order: by lamport, then id as a tiebreak.
  // The order is cached until the next op arrives; each call returns a copy.
  ops(): readonly Op[] {
    this.#sorted ??= [...this.#ops.values()].sort(compareOps);
    return [...this.#sorted];
  }

  // One op by id, or undefined when the log does not hold it.
  get(id: string): Op | undefined {
    return this.#ops.get(id);
  }

  /**
   * Walks a signed frontier's ancestor closure without copying or sorting the
   * whole operation map. Cursor consumers restore their preferred order after
   * collecting the complete stream.
   */
  *reachable(heads: readonly string[]): IterableIterator<Op> {
    const seen = new Set<string>();
    const stack = [...heads];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      const op = this.#ops.get(id);
      if (op === undefined) {
        throw new MissingReachableOperationError();
      }
      yield op;
      stack.push(...op.parents);
    }
  }

  /** Checks payload references without allocating an all-operations array. */
  referencesPlaintext(plaintextId: string): boolean {
    for (const op of this.#ops.values()) {
      if (op.payload?.plaintext_id === plaintextId) return true;
    }
    return false;
  }

  // Project the log to a path → { ref, op } tree by LWW over the ancestor-
  // closure of the view's heads. Cleartext metadata only — the map holds Refs,
  // never plaintext, so it cannot leak a payload; read content via store.get.
  // The winner per path is the placeable op that sorts last in (lamport, id)
  // order; a tombstone winner leaves the path out. Iteration order of the
  // returned map is not part of the contract.
  materialize(
    view?: string,
    as?: Identity
  ): Map<string, { ref: Ref | null; op: Op }> {
    const projection = this.#project(this.heads(view));
    let winners: ReadonlyMap<string, Op> = projection.last;
    if (projection.embargoed.length > 0) {
      const placed = new Map(projection.last);
      for (const op of projection.embargoed) {
        if (!this.#placeable(op, as)) {
          continue;
        }
        const current = placed.get(op.path);
        if (current === undefined || compareOps(op, current) > 0) {
          placed.set(op.path, op);
        }
      }
      winners = placed;
    }
    const tree = new Map<string, { ref: Ref | null; op: Op }>();
    for (const [path, op] of winners) {
      if (op.payload !== null) {
        tree.set(path, { ref: op.payload, op });
      }
    }
    return tree;
  }

  // The projection for a head-set: the cached one, else the most recently used
  // projection extended by the ops it lacks, else a fresh walk. Extending is
  // what makes a write followed by a read cost the new ops, not the history.
  #project(heads: readonly string[]): Projection {
    const key = JSON.stringify([...heads].sort());
    const cached = this.#projections.get(key);
    this.#projections.delete(key);
    if (cached !== undefined && !this.#stale(cached)) {
      this.#projections.set(key, cached);
      return cached;
    }
    let projection: Projection | undefined;
    const recent = [...this.#projections].at(-1);
    if (recent !== undefined && !this.#stale(recent[1])) {
      if (this.#extend(recent[1], heads)) {
        this.#projections.delete(recent[0]);
        projection = recent[1];
      }
    }
    if (projection === undefined) {
      projection = {
        heads: [],
        reachable: new Set(),
        missing: new Set(),
        last: new Map(),
        embargoed: [],
      };
      this.#extend(projection, heads);
    }
    this.#projections.set(key, projection);
    for (const old of this.#projections.keys()) {
      if (this.#projections.size <= MAX_PROJECTIONS) {
        break;
      }
      this.#projections.delete(old);
    }
    return projection;
  }

  // A projection is stale once a parent its walk could not find has arrived,
  // because that parent's ancestors were never walked.
  #stale(projection: Projection): boolean {
    for (const id of projection.missing) {
      if (this.#ops.has(id)) {
        return true;
      }
    }
    return false;
  }

  // Extend `base` in place to cover `heads`, walking only ops outside its
  // closure. Valid only when every op-backed head of `base` is reached from
  // `heads`: then closure(heads) is the walked ops plus base's closure. When
  // that fails, `base` is left untouched and the caller starts fresh.
  #extend(base: Projection, heads: readonly string[]): boolean {
    const seen = new Set<string>();
    const reachedBase = new Set<string>();
    const walked: Op[] = [];
    const missing: string[] = [];
    const stack = [...heads];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || seen.has(id)) {
        continue;
      }
      seen.add(id);
      if (base.reachable.has(id)) {
        reachedBase.add(id);
        continue;
      }
      const op = this.#ops.get(id);
      if (op === undefined) {
        missing.push(id);
        continue;
      }
      walked.push(op);
      stack.push(...op.parents);
    }
    for (const head of base.heads) {
      if (base.reachable.has(head) && !reachedBase.has(head)) {
        return false;
      }
    }
    for (const op of walked) {
      base.reachable.add(op.id);
      if (this.#embargo.has(op.id)) {
        base.embargoed.push(op);
        continue;
      }
      const current = base.last.get(op.path);
      if (current === undefined || compareOps(op, current) > 0) {
        base.last.set(op.path, op);
      }
    }
    for (const id of missing) {
      base.missing.add(id);
    }
    base.heads = [...heads];
    return true;
  }

  // An op is placeable if it is not embargoed/unrevealed, or if `as` holds a
  // served capability for its sealed metadata (checked synchronously via caps).
  #placeable(op: Op, as?: Identity): boolean {
    const e = this.#embargo.get(op.id);
    if (e === undefined || e.revealed) {
      return true;
    }
    if (as === undefined) {
      return false;
    }
    return this.#store
      .caps(e.metaRef.plaintext_id)
      .some((c) => c.grantee === as.did);
  }

  // Record a delete: a payload:null tombstone op extending the view's heads.
  async remove(
    view: string,
    path: string,
    author: Identity,
    opts?: { at?: string }
  ): Promise<Op> {
    const op = this.#appendLocal(view, path, null, author, opts?.at);
    await this.#persistCommit(view, op);
    return op;
  }

  // Surface same-path collisions among concurrent ops in a view's reachable set.
  // Two ops conflict when they share a path and neither is the other's ancestor.
  conflicts(view?: string): readonly Conflict[] {
    const reachable = this.#project(this.heads(view)).reachable;
    const ordered = this.ops().filter((o) => reachable.has(o.id));
    const byPath = new Map<string, Op[]>();
    for (const op of ordered) {
      const ops = byPath.get(op.path);
      if (ops === undefined) {
        byPath.set(op.path, [op]);
      } else {
        ops.push(op);
      }
    }
    const out: Conflict[] = [];
    for (const [path, ops] of byPath) {
      if (ops.length < 2) {
        continue; // one op cannot collide with itself
      }
      // `ancestors[i]` is a bitset over `ops` of the ops in ops[i]'s strict
      // ancestor closure. An op is concurrent with some other op exactly when
      // its ancestors plus its descendants on this path number fewer than the
      // P - 1 other ops. Then drop concurrent ops that are an ancestor of
      // another concurrent op, so the reported set is the minimal concurrent
      // frontier — not the ancestors a later op already won over. (A chain
      // a1→a2 plus a concurrent d must report {a2, d}, never {a1, a2, d}.)
      const ancestors = this.#samePathAncestors(path, ops);
      const descendants = new Int32Array(ops.length);
      for (const bits of ancestors) {
        forEachBit(bits, (i) => descendants[i]++);
      }
      const words = Math.ceil(ops.length / 32);
      const isConcurrent = new Uint32Array(words);
      for (const [i, bits] of ancestors.entries()) {
        if (popcount(bits) + (descendants[i] ?? 0) < ops.length - 1) {
          isConcurrent[i >>> 5] |= 1 << (i & 31);
        }
      }
      const superseded = new Uint32Array(words);
      forEachBit(isConcurrent, (i) => {
        const bits = ancestors[i];
        for (let w = 0; bits !== undefined && w < words; w++) {
          superseded[w] |= (bits[w] ?? 0) & (isConcurrent[w] ?? 0);
        }
      });
      const concurrent = ops.filter(
        (_op, i) => hasBit(isConcurrent, i) && !hasBit(superseded, i)
      );
      if (concurrent.length > 1) {
        // The LWW winner is the last in (lamport, id) order — `ordered` already
        // sorts that way, so the max-index concurrent op wins.
        const winner = concurrent.at(-1);
        if (winner !== undefined) {
          out.push({
            path,
            ops: concurrent.map((o) => o.id),
            winner: winner.id,
          });
        }
      }
    }
    return out;
  }

  // For each op in `ops` (every reachable op on `path`), a bitset over `ops`
  // of the ones in its strict ancestor closure: P²/32 words for P ops. A walk
  // from an op stops at the first `path` op on each route, because that op's
  // own bitset already covers everything behind it.
  #samePathAncestors(path: string, ops: readonly Op[]): Uint32Array[] {
    const index = new Map(ops.map((op, i) => [op.id, i] as const));
    const words = Math.ceil(ops.length / 32);
    const memo = new Map<string, Uint32Array>();
    const nearestOf = new Map<string, Op[]>();
    const nearest = (op: Op): Op[] => {
      let found = nearestOf.get(op.id);
      if (found !== undefined) {
        return found;
      }
      found = [];
      const seen = new Set<string>();
      const stack = [...op.parents];
      while (stack.length > 0) {
        const id = stack.pop();
        if (id === undefined || seen.has(id)) {
          continue;
        }
        seen.add(id);
        const parent = this.#ops.get(id);
        if (parent === undefined) {
          continue;
        }
        if (parent.path === path) {
          found.push(parent);
        } else {
          stack.push(...parent.parents);
        }
      }
      nearestOf.set(op.id, found);
      return found;
    };
    for (const root of ops) {
      const pending = [root];
      while (pending.length > 0) {
        const op = pending.at(-1);
        if (op === undefined) {
          break;
        }
        if (memo.has(op.id)) {
          pending.pop();
          continue;
        }
        const near = nearest(op);
        const unresolved = near.filter((n) => !memo.has(n.id));
        if (unresolved.length > 0) {
          pending.push(...unresolved);
          continue;
        }
        const bits = new Uint32Array(words);
        for (const n of near) {
          const at = index.get(n.id);
          if (at !== undefined) {
            bits[at >>> 5] |= 1 << (at & 31);
          }
          const inherited = memo.get(n.id);
          for (let w = 0; inherited !== undefined && w < words; w++) {
            bits[w] |= inherited[w] ?? 0;
          }
        }
        memo.set(op.id, bits);
        pending.pop();
      }
    }
    return ops.map((op) => memo.get(op.id) ?? new Uint32Array(words));
  }

  // Verify a stored op's signature + id integrity. False if the id is unknown.
  verify(opId: string): boolean {
    const op = this.#ops.get(opId);
    return op !== undefined && verifyOp(op);
  }

  // The mirror's view of an op: the full op once open, else an opaque token.
  publicView(opId: string): PublicOp {
    const op = this.#ops.get(opId);
    if (op === undefined) {
      throw new Error(`unknown op ${opId}`);
    }
    const e = this.#embargo.get(opId);
    if (e === undefined || e.revealed) {
      return { kind: 'open', op };
    }
    return {
      kind: 'embargoed',
      id: op.id,
      ordering_token: e.token,
      sealed_meta: e.metaRef,
    };
  }

  // Fire the membrane key-release for an embargoed op at/after T. Returns true
  // if the metadata was released — after which public materialize places the op.
  async reveal(opId: string, now?: string): Promise<boolean> {
    const e = this.#embargo.get(opId);
    if (e === undefined) {
      return false;
    }
    const released = await this.#store.reveal(e.metaRef, now);
    if (released) {
      e.revealed = true;
      if (this.#backend !== undefined) {
        await this.#backend.put(`embargo/${opId}`, encodeRecord(e));
      }
    }
    return released;
  }
}
