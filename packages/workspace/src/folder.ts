import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { patternCovers } from '@thaddeus.run/authority';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WorkspaceClient } from './client';
import { WorkspaceError } from './errors';
import { CALL_FILES } from './limits';
import { exactPath, type FileContent } from './protocol';
import { byCodeUnit } from './records';
import {
  snapshotBatchReaderOf,
  snapshotTargetOf,
  type VfsSnapshot,
} from './vfs';

/**
 * POSIX and host filesystem behaviors intentionally unsupported by
 * materialized tool directories. Tool output stays local until an explicit,
 * guarded save through a Workcopy.
 */
export const UNSUPPORTED_FILESYSTEM_BEHAVIOR: readonly [
  'automatic-writeback',
  'device-files',
  'symlinks',
  'hardlinks',
  'permission-tracking',
  'file-locks',
  'file-watching',
  'credential-mounting',
] = [
  'automatic-writeback',
  'device-files',
  'symlinks',
  'hardlinks',
  'permission-tracking',
  'file-locks',
  'file-watching',
  'credential-mounting',
] as const;

export type UnsupportedFilesystemBehavior =
  (typeof UNSUPPORTED_FILESYSTEM_BEHAVIOR)[number];

/** Verified input file written into a materialized tool directory. */
export interface MaterializedFile {
  readonly path: string;
  readonly contentId: string;
  readonly size: number;
}

/** Immutable execution inputs binding a tool run to one checkpoint revision. */
export interface ExecutionBinding {
  readonly tenant?: string;
  readonly repo?: string;
  readonly workspace: string;
  readonly checkpointId: string;
  readonly checkpointName: string;
  readonly revision: string;
  readonly files: readonly MaterializedFile[];
}

/** One private tool directory materialized from an immutable checkpoint snapshot. */
export interface MaterializedFolder {
  readonly root: string;
  readonly revision: string;
  readonly files: readonly MaterializedFile[];
  readonly binding: ExecutionBinding;
  dispose(): Promise<void>;
}

/** Configuration for a worker-side checkpoint folder materializer. */
export interface FolderAdapterOptions {
  /** Base directory where per-run staging and exposed folders are created. */
  readonly baseDir?: string;
  /** Optional worker client used to verify `execute` authority before staging and exposure. */
  readonly client?: WorkspaceClient;
  /** Optional execute-authority check run before staging and right before exposure. */
  readonly authorizeExecute?: () => Promise<unknown>;
  /** Optional tenant/repo target metadata when the snapshot did not come from virtualStore. */
  readonly target?: { readonly tenant: string; readonly repo: string };
  /** Maximum total plaintext bytes allowed in one materialized directory. */
  readonly maxBytes?: number;
}

export interface MaterializeOptions {
  readonly signal?: AbortSignal;
}

/** Materializes requested files from one immutable checkpoint into a private directory. */
export interface FolderAdapter {
  materialize(
    snapshot: VfsSnapshot,
    paths: readonly string[],
    options?: MaterializeOptions
  ): Promise<MaterializedFolder>;
}

// Validate every path and reject duplicates, unsafe host segments, case/Unicode
// folding collisions, and file-versus-directory conflicts before creating any files.
function validatePaths(paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new WorkspaceError(
      'malformed',
      'materialize requires a nonempty list of exact paths'
    );
  }
  const exactSeen = new Set<string>();
  const foldedSeen = new Map<string, { exact: string; kind: 'dir' | 'file' }>();
  const validated: string[] = [];
  for (const raw of paths) {
    const path = exactPath('a materialize path', raw);
    if (exactSeen.has(path)) {
      throw new WorkspaceError(
        'malformed',
        `materialize names ${path} more than once`,
        { path }
      );
    }
    exactSeen.add(path);
    const parts = path.split('/');
    let folded = '';
    let exact = '';
    for (const [i, part] of parts.entries()) {
      if (/^(\.git|\.thaddeus)$/i.test(part) || /[. ]$|:/.test(part)) {
        throw new WorkspaceError(
          'malformed',
          `unsafe local path segment in ${path}`,
          { path }
        );
      }
      const norm = part.normalize('NFC').toLowerCase();
      folded = folded === '' ? norm : `${folded}/${norm}`;
      exact = exact === '' ? part : `${exact}/${part}`;
      const kind = i === parts.length - 1 ? 'file' : 'dir';
      const prev = foldedSeen.get(folded);
      if (prev === undefined) {
        foldedSeen.set(folded, { exact, kind });
        continue;
      }
      if (prev.exact !== exact || prev.kind !== kind) {
        throw new WorkspaceError(
          'conflict',
          `host path collision between ${prev.exact} and ${exact}`,
          { paths: [prev.exact, exact] }
        );
      }
    }
    validated.push(path);
  }
  return validated.sort(byCodeUnit);
}

// Create parent directories inside a freshly created staging root without
// following any symlink or overwriting a non-directory entry.
async function ensureParentDirs(
  root: string,
  segments: readonly string[]
): Promise<string> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (!info.isDirectory()) {
        throw new WorkspaceError(
          'conflict',
          `non-directory entry blocks ${segment}`
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(current, { mode: 0o700 });
    }
  }
  return current;
}

// Write a complete buffer to an open file handle without partial writes.
async function writeAll(
  handle: Awaited<ReturnType<typeof open>>,
  bytes: Uint8Array
): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    const result = await handle.write(
      bytes,
      written,
      bytes.byteLength - written
    );
    if (result.bytesWritten === 0) {
      throw new WorkspaceError(
        'invalid_record',
        'short write while materializing file'
      );
    }
    written += result.bytesWritten;
  }
}

/**
 * Creates a worker-side adapter that materializes selected files from an
 * immutable checkpoint snapshot into a fresh, private directory per run.
 *
 * Files stream one bounded reply at a time into a hidden staging directory,
 * are verified against their declared byte counts and BLAKE3 content IDs, and
 * are exposed only after every requested file and authority check succeeds.
 */
export function createFolderAdapter(
  options: FolderAdapterOptions = {}
): FolderAdapter {
  const baseDir = options.baseDir ?? tmpdir();
  const maxBytes = options.maxBytes;
  if (
    maxBytes !== undefined &&
    (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
  ) {
    throw new WorkspaceError(
      'malformed',
      'maxBytes must be a non-negative safe integer'
    );
  }

  const resolveTarget = (
    snapshot: VfsSnapshot
  ): { readonly tenant: string; readonly repo: string } | undefined => {
    const snapTarget = snapshotTargetOf(snapshot);
    if (
      snapTarget !== undefined &&
      options.target !== undefined &&
      (snapTarget.tenant !== options.target.tenant ||
        snapTarget.repo !== options.target.repo)
    ) {
      throw new WorkspaceError(
        'scope_denied',
        `adapter target ${options.target.tenant}/${options.target.repo} does not match snapshot target ${snapTarget.tenant}/${snapTarget.repo}`
      );
    }
    return snapTarget ?? options.target;
  };

  const checkExecute = async (
    snapshot: VfsSnapshot,
    requestedPaths: readonly string[]
  ): Promise<void> => {
    const expectedTarget = resolveTarget(snapshot);
    if (options.client !== undefined) {
      const session = await options.client.session('execute');
      if (session.symbols !== undefined) {
        throw new WorkspaceError(
          'scope_denied',
          'symbol-only credentials cannot materialize workspace files'
        );
      }
      if (
        expectedTarget !== undefined &&
        (session.tenant !== expectedTarget.tenant ||
          session.repo !== expectedTarget.repo)
      ) {
        throw new WorkspaceError(
          'scope_denied',
          `execute credential is scoped to ${session.tenant}/${session.repo}, not ${expectedTarget.tenant}/${expectedTarget.repo}`
        );
      }
      for (const path of requestedPaths) {
        const covered =
          session.paths.some((pattern) => patternCovers(pattern, path)) &&
          !session.except.some((pattern) => patternCovers(pattern, path));
        if (!covered) {
          throw new WorkspaceError(
            'scope_denied',
            `${path} is outside the paths this execute credential covers`,
            { path }
          );
        }
      }
    }
    if (options.authorizeExecute !== undefined) {
      await options.authorizeExecute();
    }
  };

  return {
    async materialize(
      snapshot: VfsSnapshot,
      paths: readonly string[],
      materializeOptions?: MaterializeOptions
    ): Promise<MaterializedFolder> {
      const signal = materializeOptions?.signal;
      signal?.throwIfAborted();
      const sortedPaths = validatePaths(paths);
      await checkExecute(snapshot, sortedPaths);
      signal?.throwIfAborted();

      const realBase = await realpath(baseDir);
      const baseInfo = await lstat(realBase);
      if (!baseInfo.isDirectory()) {
        throw new WorkspaceError(
          'malformed',
          'materialization baseDir must be an existing directory'
        );
      }

      const stageDir = await mkdtemp(join(realBase, 'thaddeus-stage-'));
      await chmod(stageDir, 0o700);
      const files: MaterializedFile[] = [];
      let totalWritten = 0;

      try {
        const flags =
          constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          (constants.O_NOFOLLOW ?? 0);

        const materializeOne = async (
          path: string,
          initialEntry?: FileContent
        ): Promise<void> => {
          signal?.throwIfAborted();
          const parts = path.split('/');
          const fileName = parts[parts.length - 1];
          const parentDir = await ensureParentDirs(
            stageDir,
            parts.slice(0, -1)
          );
          const targetPath = join(parentDir, fileName);

          const hasher = blake3.create();
          let offset = 0;
          let expectedContentId: string | null = null;
          let expectedSize: number | null = null;
          let pending = initialEntry;

          const handle = await open(targetPath, flags, 0o600);
          try {
            for (;;) {
              signal?.throwIfAborted();
              let entry: FileContent | undefined;
              if (pending !== undefined) {
                entry = pending;
                pending = undefined;
              } else {
                const reply = await snapshot.read({ path, offset }, signal);
                signal?.throwIfAborted();
                entry = reply.files[0];
              }
              if (
                entry === undefined ||
                entry.path !== path ||
                entry.offset !== offset
              ) {
                throw new WorkspaceError(
                  'invalid_record',
                  `unexpected read response for ${path}`,
                  { path }
                );
              }
              if (
                entry.contentId === null ||
                entry.size === null ||
                entry.bytes === null
              ) {
                if (offset === 0 && entry.contentId === null) {
                  throw new WorkspaceError(
                    'not_found',
                    `${path} is missing from checkpoint ${snapshot.checkpoint.name}`,
                    { path }
                  );
                }
                throw new WorkspaceError(
                  'invalid_record',
                  `incomplete checkpoint read for ${path}`,
                  { path }
                );
              }
              if (expectedContentId === null) {
                expectedContentId = entry.contentId;
                expectedSize = entry.size;
              } else if (
                entry.contentId !== expectedContentId ||
                entry.size !== expectedSize
              ) {
                throw new WorkspaceError(
                  'invalid_record',
                  `checkpoint content changed while reading ${path}`,
                  { path }
                );
              }
              const chunk = entry.bytes;
              if (
                maxBytes !== undefined &&
                totalWritten + chunk.byteLength > maxBytes
              ) {
                throw new WorkspaceError(
                  'too_large',
                  `materialized files exceed ${maxBytes} bytes`,
                  { limit: maxBytes, path }
                );
              }
              if (chunk.byteLength > 0) {
                await writeAll(handle, chunk);
                hasher.update(chunk);
                offset += chunk.byteLength;
                totalWritten += chunk.byteLength;
              }
              if (expectedSize === null || offset > expectedSize) {
                throw new WorkspaceError(
                  'invalid_record',
                  `received more bytes than declared for ${path}`,
                  { path }
                );
              }
              if (offset === expectedSize) break;
              if (chunk.byteLength === 0) {
                throw new WorkspaceError(
                  'invalid_record',
                  `truncated transfer for ${path}`,
                  { path }
                );
              }
            }
          } finally {
            await handle.close();
          }

          if (
            expectedContentId === null ||
            expectedSize === null ||
            offset !== expectedSize ||
            bytesToHex(hasher.digest()) !== expectedContentId
          ) {
            throw new WorkspaceError(
              'invalid_record',
              `content verification failed for ${path}`,
              { path }
            );
          }

          files.push({
            path,
            contentId: expectedContentId,
            size: expectedSize,
          });
        };

        const batchReader = snapshotBatchReaderOf(snapshot);
        const canBatch =
          batchReader !== undefined &&
          snapshot.read === batchReader.defaultRead;

        if (canBatch) {
          let cursor = 0;
          while (cursor < sortedPaths.length) {
            signal?.throwIfAborted();
            const batchPaths = sortedPaths.slice(cursor, cursor + CALL_FILES);
            const reply = await batchReader.readMany(
              batchPaths.map((path) => ({ path, offset: 0 })),
              signal
            );
            signal?.throwIfAborted();
            if (reply.files.length !== batchPaths.length) {
              throw new WorkspaceError(
                'invalid_record',
                'unexpected batch read response length'
              );
            }
            let consumed = 0;
            for (let i = 0; i < batchPaths.length; i += 1) {
              const entry = reply.files[i];
              const path = batchPaths[i];
              if (entry.deferred) {
                if (i === 0) {
                  throw new WorkspaceError(
                    'invalid_record',
                    `unexpected deferred first file ${path}`,
                    { path }
                  );
                }
                break;
              }
              await materializeOne(path, entry);
              consumed += 1;
            }
            cursor += consumed;
          }
        } else {
          for (const path of sortedPaths) {
            await materializeOne(path);
          }
        }

        signal?.throwIfAborted();
        await checkExecute(snapshot, sortedPaths);
        signal?.throwIfAborted();

        const root = join(realBase, `thaddeus-run-${crypto.randomUUID()}`);
        await rename(stageDir, root);

        const target =
          resolveTarget(snapshot) ??
          (options.client === undefined
            ? undefined
            : { tenant: options.client.tenant, repo: options.client.repo });
        const frozenFiles = Object.freeze(files.map((f) => Object.freeze(f)));
        const binding: ExecutionBinding = Object.freeze({
          ...(target === undefined
            ? {}
            : { tenant: target.tenant, repo: target.repo }),
          workspace: snapshot.workspace,
          checkpointId: snapshot.checkpoint.id,
          checkpointName: snapshot.checkpoint.name,
          revision: snapshot.checkpoint.revision,
          files: frozenFiles,
        });

        let disposing: Promise<void> | null = null;
        return {
          root,
          revision: snapshot.checkpoint.revision,
          files: frozenFiles,
          binding,
          dispose(): Promise<void> {
            disposing ??= rm(root, { recursive: true, force: true }).catch(
              (error: unknown) => {
                disposing = null;
                throw error;
              }
            );
            return disposing;
          },
        };
      } catch (error) {
        await rm(stageDir, { recursive: true, force: true }).catch(
          () => undefined
        );
        throw error;
      }
    },
  };
}
