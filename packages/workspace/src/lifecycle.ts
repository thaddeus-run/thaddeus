import { WorkspaceError } from './errors';
import type { LifecycleInput } from './protocol';
import type {
  JournalEntry,
  Lifecycle,
  SuspendPoint,
  WorkspaceBase,
} from './records';
import { revision } from './transaction';

export type LifecycleResult<S extends Lifecycle['state'] = Lifecycle['state']> =
  Lifecycle & {
    readonly state: S;
    readonly seq: number;
    readonly entry: string;
  };

export interface WorkerTarget {
  readonly tenant: string;
  readonly repo: string;
  readonly workspace: string;
  readonly entry: string;
  /** The host must terminate even an orphaned worker by this deadline. */
  readonly expiresAt: number;
}

/** The host supplies isolated compute. No credentials or commands cross the worker API. */
export interface DevelopmentWorker {
  write(path: string, bytes: Uint8Array): Promise<void>;
  start(environment: SuspendPoint['environment']): Promise<void>;
  alive(): boolean;
  /** Stop all processes and remove the private filesystem. Safe to retry. */
  release(): Promise<void>;
}

// One supervisor per execution host, shared by every service that can serve
// these workers. A failed cleanup stays registered until a retry succeeds.
export class WorkspaceWorkers {
  readonly #allocate: (target: WorkerTarget) => Promise<DevelopmentWorker>;
  readonly #live = new Map<
    string,
    { entry: string | null; worker: DevelopmentWorker }
  >();

  constructor(allocate: (target: WorkerTarget) => Promise<DevelopmentWorker>) {
    this.#allocate = allocate;
  }

  async release(key: string): Promise<void> {
    const current = this.#live.get(key);
    if (current === undefined) return;
    current.entry = null;
    await current.worker.release();
    this.#live.delete(key);
  }

  async restore(
    key: string,
    target: WorkerTarget,
    install: (worker: DevelopmentWorker) => Promise<void>
  ): Promise<void> {
    const current = this.#live.get(key);
    if (current?.entry === target.entry && current.worker.alive()) return;
    await this.release(key);
    const worker = await this.#allocate(target);
    // Never reuse a partially installed worker, even if its cleanup fails.
    const lease: { entry: string | null; worker: DevelopmentWorker } = {
      entry: null,
      worker,
    };
    this.#live.set(key, lease);
    try {
      await install(worker);
      if (!worker.alive())
        throw new WorkspaceError(
          'wrong_state',
          'development worker exited during startup'
        );
      lease.entry = target.entry;
    } catch (error) {
      await this.release(key);
      throw error;
    }
  }
}

interface Position {
  readonly seq: number;
  readonly head: string | null;
  readonly lifecycle?: Lifecycle;
  readonly base: WorkspaceBase;
  readonly meta: { readonly owner: { readonly subject: string } };
}

export function requireActive(state: Position): void {
  if (
    state.lifecycle?.state === 'suspended' ||
    state.lifecycle?.state === 'discarded'
  )
    throw new WorkspaceError(
      'wrong_state',
      'the workspace is ' + state.lifecycle.state
    );
}

// A retry must name either the transition itself or its exact predecessor.
// The caller has already checked the expected entry against the stored chain.
export function nextLifecycle(
  state: Position,
  request: LifecycleInput,
  files: ReadonlyMap<string, string>
): Lifecycle {
  const { expect, op } = request;
  const current = state.lifecycle;
  const atTip = expect.seq === state.seq && expect.entry === state.head;
  if (current?.state === 'discarded' && op !== 'discard') requireActive(state);
  if (atTip || expect.seq === state.seq - 1) {
    if (op === 'discard' && current?.state === 'discarded') return current;
    if (
      op === 'suspend' &&
      current?.state === 'suspended' &&
      (request.environment === undefined ||
        request.environment === (current.checkpoint.environment?.path ?? null))
    )
      return current;
    if (
      op === 'resume' &&
      current?.state === 'active' &&
      state.seq === current.checkpoint.journal.seq + 2
    )
      return current;
  }
  if (!atTip)
    throw new WorkspaceError('stale_write', 'the workspace moved before ' + op);
  if (op === 'discard') return { state: 'discarded' };
  if (op === 'resume') {
    if (current?.state !== 'suspended')
      throw new WorkspaceError(
        'wrong_state',
        'resume requires a suspended workspace'
      );
    return { state: 'active', checkpoint: current.checkpoint };
  }
  requireActive(state);
  // Keep the setup path across suspend cycles, pinning its latest saved bytes.
  const path =
    request.environment === undefined && current?.state === 'active'
      ? current.checkpoint.environment?.path
      : request.environment;
  let environment: SuspendPoint['environment'] = null;
  if (path !== undefined && path !== null) {
    const contentId = files.get(path);
    if (contentId === undefined)
      throw new WorkspaceError(
        'malformed',
        'the environment definition must be a saved file'
      );
    environment = { path, contentId };
  }
  return {
    state: 'suspended',
    checkpoint: {
      journal: expect,
      base: state.base,
      revision: revision(files),
      environment,
    },
  };
}

export function journalVersion(entry: JournalEntry): JournalEntry['v'] {
  if (entry.lifecycle !== undefined) return 3;
  return entry.integration === undefined ? 1 : 2;
}

// Reject invalid transitions on a cold replay too. In particular an older
// writer must never be able to append edits after a suspension or discard.
export function follows(state: Position, entry: JournalEntry): boolean {
  const next = entry.lifecycle;
  const current = state.lifecycle;
  if (current?.state === 'discarded') return false;
  if (next === undefined)
    return entry.kind !== 'lifecycle' && current?.state !== 'suspended';
  if (
    entry.kind !== 'lifecycle' ||
    entry.actor.subject !== state.meta.owner.subject ||
    entry.changes.length !== 0 ||
    entry.transaction !== undefined
  )
    return false;
  switch (next.state) {
    case 'discarded':
      return true;
    case 'active':
      return (
        current?.state === 'suspended' &&
        JSON.stringify(next.checkpoint) === JSON.stringify(current.checkpoint)
      );
    case 'suspended':
      return (
        current?.state !== 'suspended' &&
        next.checkpoint.journal.seq === state.seq &&
        next.checkpoint.journal.entry === state.head &&
        next.checkpoint.base.head === state.base.head
      );
    default:
      return false;
  }
}
