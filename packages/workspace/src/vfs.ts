import {
  WorkspaceClient,
  type WorkspaceClientOptions,
  WorkspaceRefusal,
} from './client';
import type {
  CheckpointRef,
  CheckpointResult,
  FileEdit,
  FilePatchRequest,
  FileRequest,
  FilesResult,
  JournalPosition,
  PageCursor,
  QueryCursor,
  QueryResult,
  ReadResult,
  SnapshotLookupResult,
  WorkspaceAccess,
  WorkspaceStatus,
  WriteResult,
} from './protocol';
import type { WorkspaceBase } from './records';

/** Base branch and optional published version to open a workcopy from. */
export interface VfsBase {
  readonly view: string;
  readonly version?: number;
}

/** Options for opening an isolated copy-on-write workcopy. */
export interface VfsOpen {
  readonly copyOnWrite: true;
  readonly retry: string;
}

/** Explicit retry and journal-position guard for every VFS mutation. */
export interface VfsGuard {
  readonly retry: string;
  readonly expect: JournalPosition;
}

/** Paging parameters shared by VFS listing and text search calls. */
export interface VfsPage<C> {
  readonly prefix?: string;
  readonly after?: C;
  readonly limit?: number;
}

/** Read-only workspace view pinned to one base and journal position. */
export interface VfsView {
  readonly workspace: string;
  readonly base: WorkspaceBase;
  readonly at: JournalPosition;
  read(file: FileRequest, signal?: AbortSignal): Promise<ReadResult>;
  list(page?: VfsPage<PageCursor>): Promise<FilesResult>;
  grep(text: string, page?: VfsPage<QueryCursor>): Promise<QueryResult>;
}

/** Editable handle pinned to the journal position observed when opened. */
export interface Workcopy extends VfsView {
  write(
    path: string,
    bytes: Uint8Array | null,
    guard: VfsGuard
  ): Promise<WriteResult>;
  patch(
    files: readonly FilePatchRequest[],
    guard: VfsGuard
  ): Promise<WriteResult>;
  snapshot(
    name: string,
    guard: VfsGuard
  ): Promise<{ readonly snapshot: VfsSnapshot; readonly retried: boolean }>;
}

/** Immutable read-only view over a verified named or numbered checkpoint. */
export interface VfsSnapshot extends VfsView {
  readonly checkpoint: Pick<CheckpointResult, 'id' | 'name' | 'revision'>;
}

/** Repository handle opened through a virtual store credential. */
export interface VfsRepository {
  checkout(base: VfsBase, options: VfsOpen): Promise<Workcopy>;
  workcopy(id: string): Promise<Workcopy>;
  snapshot(id: string, checkpoint: CheckpointRef): Promise<VfsSnapshot>;
}

/** Entry point to virtual repositories served by a trusted workspace service. */
export interface VfsStore {
  open(address: string): Promise<VfsRepository>;
}

/** Internal target metadata attached to snapshots so worker adapters can bind runs. */
export const SNAPSHOT_TARGET: unique symbol = Symbol(
  'thaddeus.vfs.snapshotTarget'
);

export interface SnapshotTarget {
  readonly tenant: string;
  readonly repo: string;
}

/** Internal batch reader attached to default snapshots for worker adapters. */
export const SNAPSHOT_BATCH_READ: unique symbol = Symbol(
  'thaddeus.vfs.snapshotBatchRead'
);

export interface SnapshotBatchReader {
  readonly defaultRead: VfsSnapshot['read'];
  readMany(
    files: readonly FileRequest[],
    signal?: AbortSignal
  ): Promise<ReadResult>;
}

export function snapshotTargetOf(
  snapshot: VfsSnapshot
): SnapshotTarget | undefined {
  return (snapshot as { readonly [SNAPSHOT_TARGET]?: SnapshotTarget })[
    SNAPSHOT_TARGET
  ];
}

export function snapshotBatchReaderOf(
  snapshot: VfsSnapshot
): SnapshotBatchReader | undefined {
  return (snapshot as { readonly [SNAPSHOT_BATCH_READ]?: SnapshotBatchReader })[
    SNAPSHOT_BATCH_READ
  ];
}

function canonicalBase(base: WorkspaceBase): string {
  return JSON.stringify([base.view, base.version, base.revision, base.head]);
}

function canonicalAccess(access: WorkspaceAccess): string {
  return JSON.stringify([
    access.owner,
    access.scopes,
    access.paths,
    access.except,
  ]);
}

function pickPage<C>(page?: VfsPage<C>): VfsPage<C> {
  if (page === undefined) return {};
  return {
    ...(page.prefix === undefined ? {} : { prefix: page.prefix }),
    ...(page.after === undefined ? {} : { after: page.after }),
    ...(page.limit === undefined ? {} : { limit: page.limit }),
  };
}

function checkGuard(guard: VfsGuard): {
  readonly retry: string;
  readonly expect: JournalPosition;
} {
  if (
    typeof guard !== 'object' ||
    guard === null ||
    typeof guard.retry !== 'string' ||
    guard.retry === '' ||
    typeof guard.expect !== 'object' ||
    guard.expect === null ||
    !Number.isSafeInteger(guard.expect.seq) ||
    guard.expect.seq < 0 ||
    (guard.expect.entry !== null && typeof guard.expect.entry !== 'string')
  ) {
    throw new WorkspaceRefusal(
      400,
      'malformed',
      'a VFS mutation requires a retry id and explicit expect { seq, entry } guard'
    );
  }
  return {
    retry: guard.retry,
    expect: { seq: guard.expect.seq, entry: guard.expect.entry },
  };
}

function staleResult(message: string): WorkspaceRefusal {
  return new WorkspaceRefusal(409, 'stale_result', message, {
    reason: 'changed',
  });
}

// Build an immutable checkpoint snapshot handle whose reads, listings and greps
// hit the signed checkpoint snapshot route pinned to the checkpoint's id.
function makeSnapshot(
  client: WorkspaceClient,
  info: SnapshotLookupResult
): VfsSnapshot {
  const workspace = info.workspace;
  const base: WorkspaceBase = Object.freeze({ ...info.base });
  const at: JournalPosition = Object.freeze({ ...info.at });
  const checkpointSeq = info.checkpoint.seq;
  const checkpointId = info.checkpoint.id;
  const checkpoint: VfsSnapshot['checkpoint'] = Object.freeze({
    id: info.checkpoint.id,
    name: info.checkpoint.name,
    revision: info.checkpoint.revision,
  });
  const defaultRead: VfsSnapshot['read'] = (file, signal) =>
    client.snapshot(
      workspace,
      {
        op: 'read',
        checkpoint: checkpointSeq,
        checkpointId,
        files: [file],
      },
      signal
    );
  const batchReader: SnapshotBatchReader = Object.freeze({
    defaultRead,
    readMany(
      files: readonly FileRequest[],
      signal?: AbortSignal
    ): Promise<ReadResult> {
      return client.snapshot(
        workspace,
        {
          op: 'read',
          checkpoint: checkpointSeq,
          checkpointId,
          files,
        },
        signal
      );
    },
  });
  const handle: VfsSnapshot & {
    readonly [SNAPSHOT_TARGET]: SnapshotTarget;
    readonly [SNAPSHOT_BATCH_READ]: SnapshotBatchReader;
  } = {
    workspace,
    base,
    at,
    checkpoint,
    [SNAPSHOT_TARGET]: Object.freeze({
      tenant: client.tenant,
      repo: client.repo,
    }),
    [SNAPSHOT_BATCH_READ]: batchReader,
    read: defaultRead,
    list(page?: VfsPage<PageCursor>): Promise<FilesResult> {
      return client.snapshot(workspace, {
        op: 'list',
        checkpoint: checkpointSeq,
        checkpointId,
        ...pickPage(page),
      });
    },
    grep(text: string, page?: VfsPage<QueryCursor>): Promise<QueryResult> {
      return client.snapshot(workspace, {
        op: 'grep',
        checkpoint: checkpointSeq,
        checkpointId,
        text,
        ...pickPage(page),
      });
    },
  };
  return handle;
}

// Build a live workcopy handle pinned to one observed status. Every read
// verifies that the workspace position, base, membership and access stayed
// unchanged before returning results.
function makeWorkcopy(
  client: WorkspaceClient,
  status: WorkspaceStatus
): Workcopy {
  const workspace = status.id;
  const base: WorkspaceBase = Object.freeze({ ...status.base });
  const at: JournalPosition = Object.freeze({
    seq: status.seq,
    entry: status.head,
  });
  const pinnedBase = canonicalBase(status.base);
  const pinnedAccess = canonicalAccess(status.access);
  const pinnedMembers = status.membersVersion;

  const confirmLive = async (responseSeq: number): Promise<void> => {
    if (responseSeq !== at.seq) {
      throw staleResult(
        `workspace moved from sequence ${at.seq} to ${responseSeq}; refresh with workcopy()`
      );
    }
    const current = await client.get(workspace);
    if (
      current.seq !== at.seq ||
      current.head !== at.entry ||
      current.membersVersion !== pinnedMembers ||
      canonicalBase(current.base) !== pinnedBase ||
      canonicalAccess(current.access) !== pinnedAccess
    ) {
      throw staleResult(
        'workspace position, base or access changed during read; refresh with workcopy()'
      );
    }
  };

  return {
    workspace,
    base,
    at,
    async read(file: FileRequest, signal?: AbortSignal): Promise<ReadResult> {
      const result = await client.read(workspace, [file], undefined, signal);
      signal?.throwIfAborted();
      await confirmLive(result.seq);
      return result;
    },
    async list(page?: VfsPage<PageCursor>): Promise<FilesResult> {
      const result = await client.files(workspace, pickPage(page));
      await confirmLive(result.seq);
      return result;
    },
    async grep(
      text: string,
      page?: VfsPage<QueryCursor>
    ): Promise<QueryResult> {
      const result = await client.query(workspace, {
        text,
        ...pickPage(page),
      });
      await confirmLive(result.seq);
      return result;
    },
    write(
      path: string,
      bytes: Uint8Array | null,
      guard: VfsGuard
    ): Promise<WriteResult> {
      const checked = checkGuard(guard);
      const edit: FileEdit =
        bytes === null
          ? { kind: 'delete', path }
          : { kind: 'write', path, bytes };
      return client.write(workspace, [edit], checked);
    },
    patch(
      files: readonly FilePatchRequest[],
      guard: VfsGuard
    ): Promise<WriteResult> {
      return client.patch(workspace, files, checkGuard(guard));
    },
    async snapshot(
      name: string,
      guard: VfsGuard
    ): Promise<{ readonly snapshot: VfsSnapshot; readonly retried: boolean }> {
      const created = await client.checkpoint(
        workspace,
        name,
        checkGuard(guard)
      );
      return {
        snapshot: makeSnapshot(client, {
          workspace,
          base: created.base,
          at: created.journal,
          checkpoint: {
            seq: created.seq,
            id: created.id,
            name: created.name,
            revision: created.revision,
          },
        }),
        retried: created.retried,
      };
    },
  };
}

/**
 * Open a virtual filesystem store over one trusted-service credential.
 * Operations target the configured tenant and repository without copying base
 * files per workspace; writes and checkpoints require explicit journal guards.
 */
export function virtualStore(options: WorkspaceClientOptions): VfsStore {
  const client = new WorkspaceClient(options);
  const expectedAddress = `${client.tenant}/${client.repo}`;
  return {
    async open(address: string): Promise<VfsRepository> {
      if (address !== expectedAddress) {
        throw new WorkspaceRefusal(
          403,
          'scope_denied',
          `store credential is scoped to ${expectedAddress}, not ${address}`
        );
      }
      const session = await client.session('read');
      if (
        session.tenant !== client.tenant ||
        session.repo !== client.repo ||
        session.symbols !== undefined
      ) {
        throw new WorkspaceRefusal(
          403,
          'scope_denied',
          'virtual filesystem access requires file read authority on the configured repository'
        );
      }
      return {
        async checkout(base: VfsBase, open: VfsOpen): Promise<Workcopy> {
          if (open.copyOnWrite !== true) {
            throw new WorkspaceRefusal(
              400,
              'malformed',
              'checkout requires copyOnWrite: true'
            );
          }
          const status = await client.create({
            base: {
              view: base.view,
              ...(base.version === undefined ? {} : { version: base.version }),
            },
            retry: open.retry,
          });
          return makeWorkcopy(client, status);
        },
        async workcopy(id: string): Promise<Workcopy> {
          return makeWorkcopy(client, await client.get(id));
        },
        async snapshot(
          id: string,
          checkpoint: CheckpointRef
        ): Promise<VfsSnapshot> {
          const info = await client.snapshot(id, { op: 'lookup', checkpoint });
          return makeSnapshot(client, info);
        },
      };
    },
  };
}
