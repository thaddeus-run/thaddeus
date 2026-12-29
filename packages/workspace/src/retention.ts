import { type Analyzer, RULES_PATH } from '@thaddeus.run/graph';
import {
  contentKey,
  repositoryHistory,
  type StoredRevision,
  trustedPrefix,
  verifyTrustedObject,
} from '@thaddeus.run/migrate';
import {
  type Backend,
  decodeRecord,
  hasConditionalWrites,
} from '@thaddeus.run/store';

import { WorkspaceError } from './errors';
import { type JournalEntry, WORKSPACE_ID } from './records';
import type { Workspaces } from './workspaces';

export interface RetentionPolicy {
  readonly tenant: string;
  readonly repo: string;
  /** Number of latest autosave batches per live workspace, in addition to durable roots. */
  readonly keepAutosaves: number;
}

export interface CompactionReport {
  readonly workspaces: number;
  readonly checkpoints: number;
  readonly retained: number;
  readonly removed: number;
  /** Encoded backend bytes removed, including file facts. */
  readonly bytes: number;
}

/** All users of a shared store must take the same host-wide lock, including backups. */
export interface WorkspaceGate {
  shared<T>(work: () => Promise<T>): Promise<T>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
}

export interface ManagedWorkspaces {
  run<T>(work: (workspaces: Workspaces) => Promise<T>): Promise<T>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  compact(policy: RetentionPolicy): Promise<CompactionReport>;
}

const local = new WeakMap<object, WorkspaceGate>();

// Take a snapshot of earlier requests when maintenance queues. Later requests
// wait for that pass, including after a failed delete. Normal saves still race.
export function localGate(backend: Backend): WorkspaceGate {
  if (!hasConditionalWrites(backend) || backend.conditionalWrites !== 'process')
    throw new TypeError('a shared backend needs a host-wide workspace gate');
  const domain = backend.coordinationDomain ?? backend;
  const existing = local.get(domain);
  if (existing !== undefined) return existing;
  let tail = Promise.resolve();
  const active = new Set<Promise<void>>();
  const gate: WorkspaceGate = {
    shared(work) {
      const result = tail.then(work);
      const release = () => {
        active.delete(done);
      };
      const done = result.then(release, release);
      active.add(done);
      return result;
    },
    exclusive(work) {
      const result = Promise.all([tail, ...active]).then(() => work());
      tail = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    },
  };
  local.set(domain, gate);
  return gate;
}

export function damaged(): never {
  throw new WorkspaceError(
    'invalid_record',
    'incomplete or invalid retention roots'
  );
}

interface Logs {
  journal: number;
  checkpoint: number;
  proposal: number;
  parent: number;
  reviews: Set<string>;
}

// A repository scan also supplies the high water marks. Stopping at the first
// missing journal or checkpoint key could turn a gap into permission to delete.
export class Retention {
  readonly logs: Map<string, Logs> = new Map();
  readonly revisions: Set<string> = new Set();
  readonly #prefix: string;
  readonly #store: Backend;
  readonly #policy: RetentionPolicy;
  readonly #objects = new Set<string>();
  readonly #facts = new Map<string, string>();
  readonly #roots = new Set<string>();

  constructor(store: Backend, policy: RetentionPolicy) {
    this.#store = store;
    this.#policy = policy;
    this.#prefix = trustedPrefix(policy.tenant, policy.repo);
  }

  async scan(service: string): Promise<void> {
    const { tenant, repo } = this.#policy;
    for (const key of await this.#store.list(this.#prefix)) {
      if (!key.startsWith(this.#prefix)) damaged();
      const name = key.slice(this.#prefix.length);
      const parts = name.split('/');
      const [kind, id, log, seq] = parts;
      if (kind === 'revision') {
        const bytes = await this.#store.get(key);
        if (bytes === undefined || !verifyTrustedObject(key, bytes)) damaged();
        const record = decodeRecord(bytes) as StoredRevision;
        this.revisions.add(record.id);
        for (const [path, contentId] of record.entries)
          this.keep(path, contentId);
      } else if (kind === 'workspace') {
        if (!WORKSPACE_ID.test(id)) damaged();
        const counts = this.logs.get(id) ?? {
          journal: 0,
          checkpoint: 0,
          proposal: 0,
          parent: 0,
          reviews: new Set(),
        };
        this.logs.set(id, counts);
        if (log === 'journal' || log === 'checkpoint' || log === 'proposal')
          counts[log]++;
        if (log === 'journal-parent') {
          const n = Number(seq);
          if (
            parts.length !== 4 ||
            !/^[1-9]\d*$/.test(seq) ||
            !Number.isSafeInteger(n)
          )
            damaged();
          counts.parent = Math.max(counts.parent, n);
        }
        if (log === 'review') {
          if (parts.length !== 5 || seq === '') damaged();
          counts.reviews.add(seq);
        }
      } else if (/^content(-facts)?\/[0-9a-f]{64}\/[0-9a-f]{64}$/.test(name)) {
        const content = this.#prefix + 'content/' + id + '/' + log;
        if (kind === 'content') this.#objects.add(content);
        else this.#facts.set(content, key);
      }
    }
    const views = await repositoryHistory(this.#store, service, tenant, repo);
    if (views.size === 0) damaged();
    for (const chain of views.values())
      for (const head of chain)
        if (!this.revisions.has(head.revision)) damaged();
  }

  keep(path: string, contentId: string | null): void {
    const { tenant, repo } = this.#policy;
    if (contentId !== null)
      this.#roots.add(contentKey(tenant, repo, { path, contentId }));
  }

  // The graph rebuilds stable identities from earlier source, even from a
  // half-written file. Structured inverses can also open intermediate steps.
  history(
    entry: JournalEntry,
    {
      analyzer,
      discarded,
      through,
    }: { analyzer: Analyzer | undefined; discarded: boolean; through: number }
  ): void {
    const replay =
      analyzer !== undefined && (!discarded || entry.seq <= through);
    for (const { path, after } of entry.changes) {
      if (
        (!discarded && entry.batch === undefined) ||
        (replay && (path === RULES_PATH || analyzer.supports(path)))
      )
        this.keep(path, after);
    }
    for (const step of entry.transaction?.steps ?? [])
      for (const { path, before, after } of step.changes) {
        this.keep(path, before);
        this.keep(path, after);
      }
    for (const file of entry.integration?.files ?? []) {
      for (const hash of [
        file.base,
        file.ours,
        file.theirs,
        file.result?.contentId ?? null,
      ])
        this.keep(file.path, hash);
    }
  }

  // Delete the seal before its facts. An interrupted pair is still visible
  // on the next scan. Never resume from an obsolete list of deletion targets.
  async sweep(): Promise<CompactionReport> {
    let removed = 0;
    let bytes = 0;
    let checkpoints = 0;
    for (const counts of this.logs.values()) checkpoints += counts.checkpoint;
    const remove = async (key: string) => {
      const value = await this.#store.get(key);
      if (value === undefined) damaged();
      await this.#store.delete(key);
      bytes += value.byteLength;
    };
    for (const key of this.#objects) {
      if (this.#roots.has(key)) continue;
      await remove(key);
      removed++;
    }
    for (const [content, facts] of this.#facts)
      if (!this.#roots.has(content)) await remove(facts);
    return {
      workspaces: this.logs.size,
      checkpoints,
      retained: this.#objects.size - removed,
      removed,
      bytes,
    };
  }
}
