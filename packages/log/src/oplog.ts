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

// A topological position for every op in `ops` (an ancestor-closed set) and
// each op's children within it. conflicts() builds it once per call.
interface ReachableDag {
  readonly position: Map<string, number>;
  readonly children: Map<string, Op[]>;
}

// Kahn's algorithm over `ops`; parents outside the set are ignored.
function reachableDag(ops: readonly Op[]): ReachableDag {
  const inSet = new Set(ops.map((op) => op.id));
  const children = new Map<string, Op[]>();
  const waiting = new Map<string, number>();
  for (const op of ops) {
    const parents = new Set(op.parents.filter((id) => inSet.has(id)));
    waiting.set(op.id, parents.size);
    for (const parent of parents) {
      const list = children.get(parent);
      if (list === undefined) children.set(parent, [op]);
      else list.push(op);
    }
  }
  const order = ops.filter((op) => waiting.get(op.id) === 0);
  for (let k = 0; k < order.length; k++) {
    const op = order[k];
    for (const child of (op === undefined ? undefined : children.get(op.id)) ??
      []) {
      const left = (waiting.get(child.id) ?? 0) - 1;
      waiting.set(child.id, left);
      if (left === 0) order.push(child);
    }
  }
  return {
    position: new Map(order.map((op, i) => [op.id, i] as const)),
    children,
  };
}

// The first ops on `path` reached from `from` along `next`, one per route.
function nearestOnPath(
  from: Op,
  path: string,
  next: (op: Op) => readonly Op[]
): Op[] {
  const found: Op[] = [];
  const seen = new Set<string>();
  // Neighbours are pushed one at a time: an op can have more children than
  // a spread argument list allows.
  const stack: Op[] = [];
  for (const op of next(from)) stack.push(op);
  while (stack.length > 0) {
    const op = stack.pop();
    if (op === undefined || seen.has(op.id)) {
      continue;
    }
    seen.add(op.id);
    if (op.path === path) {
      found.push(op);
    } else {
      for (const n of next(op)) stack.push(n);
    }
  }
  return found;
}

// `order` lists indexes so that every index comes after the ones `edges`
// leads to from it. Walking it while keeping the maximal indexes seen so far,
// result[i] is true when every earlier index is in i's `edges` closure:
// exactly when every maximal one is among i's direct edges.
function comparableSweep(
  order: readonly number[],
  edges: (i: number) => readonly number[]
): boolean[] {
  const result: boolean[] = [];
  const maximal = new Set<number>();
  for (const i of order) {
    const before = maximal.size;
    let covered = 0;
    for (const e of edges(i)) {
      if (maximal.delete(e)) covered++;
    }
    result[i] = covered === before;
    maximal.add(i);
  }
  return result;
}

// How many nearest same-path neighbours per op conflicts() stores before it
// switches to walking again on every lookup.
const NEIGHBOUR_BUDGET = 32;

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
  // Parents of reachable ops that the log lacks. Kept until they arrive.
  readonly missingParents: Set<string>;
  // Heads the log lacks. Replaced on each extension, since a head the view
  // has moved off no longer bears on the closure.
  absentHeads: Set<string>;
  readonly last: Map<string, Op>;
  readonly embargoed: Op[];
}

// The ops a projection lacks for a head-set, found without changing it.
interface Walk {
  readonly walked: readonly Op[];
  readonly missingParents: readonly string[];
  readonly absentHeads: readonly string[];
}

// A #walk advanced one op per step().
interface Walker {
  step(): Walk | 'more' | 'invalid';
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

  // The projection for a head-set: the cached one, else a cached projection
  // extended by the ops it lacks, else a fresh walk. The cached projection
  // needing the fewest new ops is extended in place, so a branch extends its
  // own last projection and leaves the one it forked from cached. Extending is what makes a write followed by
  // a read cost the new ops, not the history.
  #project(heads: readonly string[]): Projection {
    const key = JSON.stringify([...heads].sort());
    const cached = this.#projections.get(key);
    this.#projections.delete(key);
    if (cached !== undefined && !this.#stale(cached)) {
      this.#projections.set(key, cached);
      return cached;
    }
    // Advance one walk per cached projection, one op at a time, and take the
    // first that finishes: it needs the fewest new ops, and the others have
    // walked no more than it has.
    const walks: { key: string; base: Projection; walker: Walker }[] = [];
    for (const [baseKey, base] of [...this.#projections]) {
      if (this.#stale(base)) {
        this.#projections.delete(baseKey);
      } else {
        walks.push({ key: baseKey, base, walker: this.#walker(base, heads) });
      }
    }
    let best: { key: string; base: Projection; walk: Walk } | undefined;
    while (best === undefined && walks.length > 0) {
      for (const [k, candidate] of [...walks.entries()].reverse()) {
        const step = candidate.walker.step();
        if (step === 'invalid') {
          walks.splice(k, 1);
        } else if (step !== 'more') {
          best = { key: candidate.key, base: candidate.base, walk: step };
        }
      }
    }
    let projection: Projection;
    if (best !== undefined) {
      this.#projections.delete(best.key);
      projection = best.base;
      this.#apply(projection, best.walk, heads);
    } else {
      projection = {
        heads: [],
        reachable: new Set(),
        missingParents: new Set(),
        absentHeads: new Set(),
        last: new Map(),
        embargoed: [],
      };
      const walk = this.#walk(projection, heads);
      if (walk !== undefined) this.#apply(projection, walk, heads);
    }
    // An empty projection costs nothing to rebuild and would only take a
    // slot from a live view, so it is never cached.
    if (projection.reachable.size === 0) {
      return projection;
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

  // A projection is stale once an op its walk could not find has arrived,
  // because that op's ancestors were never walked.
  #stale(projection: Projection): boolean {
    for (const ids of [projection.missingParents, projection.absentHeads]) {
      for (const id of ids) {
        if (this.#ops.has(id)) {
          return true;
        }
      }
    }
    return false;
  }

  // The ops outside `base`'s closure that `heads` reach. Undefined when some
  // op-backed head of `base` is not reached from `heads`; otherwise
  // closure(heads) is the walked ops plus base's closure.
  #walk(base: Projection, heads: readonly string[]): Walk | undefined {
    const walker = this.#walker(base, heads);
    for (;;) {
      const step = walker.step();
      if (step === 'invalid') return undefined;
      if (step !== 'more') return step;
    }
  }

  // #walk one op at a time, so #project can advance several walks together.
  // Each step() walks one op not in `base` and returns 'more', or finishes:
  // the Walk, or 'invalid' when an op-backed head of `base` was not reached.
  #walker(base: Projection, heads: readonly string[]): Walker {
    const seen = new Set<string>();
    const reachedBase = new Set<string>();
    const parentRefs = new Set<string>();
    const walked: Op[] = [];
    const missing: string[] = [];
    const stack = [...heads];
    return {
      step: () => {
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
          for (const parent of op.parents) {
            parentRefs.add(parent);
            stack.push(parent);
          }
          return 'more';
        }
        for (const head of base.heads) {
          if (base.reachable.has(head) && !reachedBase.has(head)) {
            return 'invalid';
          }
        }
        return {
          walked,
          missingParents: missing.filter((id) => parentRefs.has(id)),
          absentHeads: missing.filter((id) => !parentRefs.has(id)),
        };
      },
    };
  }

  // Extend `base` in place by a walk #walk accepted for `heads`.
  #apply(base: Projection, walk: Walk, heads: readonly string[]): void {
    for (const op of walk.walked) {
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
    for (const id of walk.missingParents) {
      base.missingParents.add(id);
    }
    base.absentHeads = new Set(walk.absentHeads);
    base.heads = [...heads];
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
    this.#sorted ??= [...this.#ops.values()].sort(compareOps);
    const ordered = this.#sorted.filter((o) => reachable.has(o.id));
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
    let dag: ReachableDag | undefined;
    for (const [path, ops] of byPath) {
      if (ops.length < 2) {
        continue; // one op cannot collide with itself
      }
      // An op is comparable to every other op on the path exactly when, in a
      // topological order, all ops before it are its ancestors and all ops
      // after it its descendants. Sweeping forward and keeping the maximal ops
      // seen so far, the earlier ops are all ancestors exactly when every
      // maximal one is among the op's nearest same-path ancestors; sweeping
      // backward checks descendants the same way. Then drop concurrent ops that
      // have a concurrent descendant, so the reported set is the minimal
      // concurrent frontier — not the ancestors a later op already won over.
      // (A chain a1→a2 plus a concurrent d must report {a2, d}, never
      // {a1, a2, d}.)
      dag ??= reachableDag(ordered);
      const neighbours = this.#samePathNeighbours(path, ops, dag);
      const { sorted, below, above } = neighbours;
      const reversed = [...sorted.keys()].reverse();
      const allBefore = comparableSweep([...sorted.keys()], below);
      const allAfter = comparableSweep(reversed, above);
      const isConcurrent = sorted.map(
        (_op, i) => !(allBefore[i] === true && allAfter[i] === true)
      );
      const hasConcurrentDescendant = new Array<boolean>(sorted.length).fill(
        false
      );
      for (const i of reversed) {
        hasConcurrentDescendant[i] = above(i).some(
          (c) => isConcurrent[c] === true || hasConcurrentDescendant[c] === true
        );
      }
      const keep = new Set(
        sorted
          .filter((_op, i) => isConcurrent[i] && !hasConcurrentDescendant[i])
          .map((op) => op.id)
      );
      const concurrent = ops.filter((op) => keep.has(op.id));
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

  // The path's ops in topological order, with each op's nearest same-path
  // ancestors (`below`) and descendants (`above`) as indexes into that order.
  // Normally one upward walk per op is stored and inverted. When those lists
  // would hold more than NEIGHBOUR_BUDGET edges per op (a crafted DAG can make
  // every op on a path a neighbour of every other), nothing is stored and each
  // call walks again, so memory stays linear and only time grows. Walks skip
  // ops placed outside the path's first and last op: no route through them
  // can reach a path op.
  #samePathNeighbours(
    path: string,
    ops: readonly Op[],
    dag: ReachableDag
  ): {
    sorted: Op[];
    below: (i: number) => readonly number[];
    above: (i: number) => readonly number[];
  } {
    const { position, children } = dag;
    const sorted = [...ops].sort(
      (a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0)
    );
    const index = new Map(sorted.map((op, i) => [op.id, i] as const));
    const lo = position.get(sorted[0]?.id ?? '') ?? 0;
    const hi = position.get(sorted.at(-1)?.id ?? '') ?? 0;
    const inWindow = (op: Op): boolean => {
      const at = position.get(op.id);
      return at !== undefined && at >= lo && at <= hi;
    };
    const up = (op: Op): Op[] =>
      op.parents.flatMap((id) => {
        const parent = this.#ops.get(id);
        return parent !== undefined && inWindow(parent) ? [parent] : [];
      });
    const down = (op: Op): Op[] => (children.get(op.id) ?? []).filter(inWindow);
    const walk = (i: number, next: (op: Op) => Op[]): number[] => {
      const from = sorted[i];
      return from === undefined
        ? []
        : nearestOnPath(from, path, next).flatMap((op) => {
            const at = index.get(op.id);
            return at === undefined ? [] : [at];
          });
    };
    const stored: number[][] = [];
    let edges = 0;
    for (const i of sorted.keys()) {
      const found = walk(i, up);
      edges += found.length;
      if (edges > NEIGHBOUR_BUDGET * sorted.length) {
        return {
          sorted,
          below: (k) => walk(k, up),
          above: (k) => walk(k, down),
        };
      }
      stored.push(found);
    }
    const inverted: number[][] = sorted.map(() => []);
    for (const [i, parents] of stored.entries()) {
      for (const p of parents) inverted[p]?.push(i);
    }
    return {
      sorted,
      below: (k) => stored[k] ?? [],
      above: (k) => inverted[k] ?? [],
    };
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
