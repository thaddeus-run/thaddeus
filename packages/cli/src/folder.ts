import {
  assertPath,
  assertPattern,
  patternCovers,
  reaches,
} from '@thaddeus.run/authority';
import { CredentialFile, credentialKey } from '@thaddeus.run/mcp';
import { address } from '@thaddeus.run/store';
import {
  CALL_BYTES,
  CALL_FILES,
  type DeliveryCache,
  type FileEdit,
  type JournalPosition,
  NAME_LENGTH,
  type PageCursor,
  type Snapshot,
  WORKSPACE_ID,
  WorkspaceClient,
  WorkspaceError,
  WorkspaceRefusal,
  type WorkspaceStatus,
} from '@thaddeus.run/workspace';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { HELP } from './help';
import { prepareIgnore } from './ignore';
import { CliError, usageError } from './json';
import type { CliEnv } from './run';
import { listWorkingFiles } from './workcopy';

interface Folder {
  source: string;
  patterns: string[];
  files: [string, string][];
  position?: JournalPosition & { membersVersion: number };
  pending?: [string, string | null][];
}

// Refuse distinct workspace paths that fold to the same local file or
// directory name, so case-insensitive or normalizing filesystems cannot
// alias two tracked paths onto one entry.
function assertDistinctLocalPaths(paths: Iterable<string>) {
  const seen = new Map<string, { exact: string; kind: 'dir' | 'file' }>();
  for (const path of paths) {
    const parts = path.split('/');
    let folded = '';
    let exact = '';
    for (const [i, part] of parts.entries()) {
      const norm = part.normalize('NFC').toLowerCase();
      folded = folded === '' ? norm : `${folded}/${norm}`;
      exact = exact === '' ? part : `${exact}/${part}`;
      const kind = i === parts.length - 1 ? 'file' : 'dir';
      const prev = seen.get(folded);
      if (prev === undefined) {
        seen.set(folded, { exact, kind });
        continue;
      }
      if (prev.exact !== exact || prev.kind !== kind)
        throw new CliError(
          'unsafe_path',
          `local path collision between ${prev.exact} and ${exact}`
        );
    }
  }
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function regular(path: string) {
  const item = stat(path);
  if (item !== undefined && !item.isFile())
    throw new CliError('unsafe_path', `expected a regular file at ${path}`);
  return item !== undefined;
}

interface Replacements {
  removed: Map<string, 'file' | 'directory'>;
  directories: string[];
}

// A directory can give way to a file only if every descendant belongs to
// this pull's deletions. Check before touching even the tracked children.
function retireDirectory(dir: string, plan: Replacements) {
  if (plan.removed.get(dir) !== 'directory')
    throw new CliError('conflict', `untracked directory at ${dir}`);
  for (const child of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, child.name);
    if (child.isDirectory()) retireDirectory(file, plan);
    else if (!child.isFile() || plan.removed.get(file) !== 'file')
      throw new CliError('conflict', `untracked file at ${file}`);
  }
  plan.directories.push(dir);
}

// A regular file where a parent used to be (or the reverse) means the
// tracked file is gone. Never follow a symlink while checking either shape,
// and never mistake a case-aliased entry on disk for this path.
function workingFile(root: string, path: string, plan?: Replacements) {
  assertPath(path);
  const parts = path.split('/');
  if (
    parts.some(
      (part) => /^(\.git|\.thaddeus)$/i.test(part) || /[. ]$|:/.test(part)
    )
  )
    throw new CliError('unsafe_path', `unsafe folder path ${path}`);
  if (stat(root) === undefined) return;
  const realRoot = realpathSync.native(root);
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = join(file, part);
    const item = stat(file);
    if (item === undefined) return;
    if (!item.isDirectory() && !item.isFile())
      throw new CliError('unsafe_path', `unsafe folder path ${path}`);
    const actual = relative(realRoot, realpathSync.native(file))
      .split(sep)
      .join('/');
    const expected = parts.slice(0, i + 1).join('/');
    if (item.isDirectory()) {
      if (actual.normalize('NFC') !== expected.normalize('NFC')) {
        if (plan !== undefined)
          throw new CliError(
            'conflict',
            `local path collision between ${actual} and ${expected}`
          );
        return;
      }
      if (i === parts.length - 1 && plan !== undefined)
        retireDirectory(file, plan);
      continue;
    }
    if (actual.normalize('NFC') !== expected.normalize('NFC')) {
      if (plan !== undefined && plan.removed.get(join(root, actual)) !== 'file')
        throw new CliError(
          'conflict',
          `local path collision between ${actual} and ${expected}`
        );
      return;
    }
    if (i === parts.length - 1) return readFileSync(file);
    if (plan !== undefined && plan.removed.get(file) !== 'file')
      throw new CliError('conflict', `a local file blocks ${path}`);
    return;
  }
  return undefined;
}

function flushDir(path: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Keep interrupted downloads and state writes out of the working files.
function replace(meta: string, path: string, bytes: Uint8Array | string) {
  const tmp = join(meta, `folder-${crypto.randomUUID()}.tmp`);
  writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
  renameSync(tmp, path);
  flushDir(dirname(path));
}

function local(root: string, path: string, plan?: Replacements) {
  const bytes = workingFile(root, path, plan);
  return bytes === undefined ? undefined : address(bytes);
}

// Keys are partitioned by the signed reader and cutover. Keep staging
// private, and flush bytes before the progress file can name a new offset.
function folderCache(meta: string): DeliveryCache {
  return {
    get(key) {
      const path = join(meta, key);
      return regular(path) ? readFileSync(path) : undefined;
    },
    put(key, bytes) {
      replace(meta, join(meta, key), bytes);
    },
    remove(key) {
      const path = join(meta, key);
      if (regular(path)) unlinkSync(path);
    },
    append(key, offset, bytes) {
      const path = join(meta, key);
      const exists = regular(path);
      if (offset !== 0 && !exists)
        throw new CliError('invalid_record', 'missing partial file');
      const fd = openSync(
        path,
        constants.O_WRONLY |
          constants.O_NOFOLLOW |
          (exists ? 0 : constants.O_CREAT | constants.O_EXCL),
        0o600
      );
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.nlink !== 1 || info.size < offset)
          throw new CliError('invalid_record', 'invalid partial file');
        ftruncateSync(fd, offset);
        // Bun can preallocate past EOF for writeFileSync in append mode.
        for (let done = 0; done < bytes.length; ) {
          const n = writeSync(
            fd,
            bytes,
            done,
            bytes.length - done,
            offset + done
          );
          if (n === 0) throw new CliError('invalid_record', 'short write');
          done += n;
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
    promote(key, destination) {
      renameSync(join(meta, key), join(meta, destination));
      flushDir(meta);
    },
  };
}

// A folder has one active pull. Completing a different pin or selection
// abandons any partials that the new transfer did not consume.
function clearStaging(meta: string) {
  if (stat(meta)?.isDirectory() !== true) return;
  for (const name of readdirSync(meta))
    if (
      name === 'folder-resume.json' ||
      /^[0-9a-f]{64}\.(part|progress)$/.test(name)
    )
      unlinkSync(join(meta, name));
}

function current(
  saved: NonNullable<Folder['position']>,
  status: WorkspaceStatus
) {
  if (
    saved.seq !== status.seq ||
    saved.entry !== status.head ||
    saved.membersVersion !== status.membersVersion
  )
    throw new CliError(
      'stale_write',
      'workspace changed. Pull the folder again before checkpointing'
    );
}

// Hosts with only the original workspace API use a status-bound listing.
// Normalize its entries here and keep its opaque cursor between pages.
async function workspacePage(
  client: WorkspaceClient,
  ws: string,
  status: WorkspaceStatus,
  snapshot: Snapshot | undefined,
  revision: string | undefined,
  page: { prefix: string; after?: PageCursor; limit?: number }
) {
  const { seq, head: entry, membersVersion } = status;
  const { at, entries, next } = await client.files(ws, {
    ...page,
    at: snapshot ?? { seq, entry, membersVersion, revision },
  });
  if (
    at === undefined ||
    at.seq !== seq ||
    at.entry !== entry ||
    at.membersVersion !== membersVersion
  )
    throw new CliError('stale_result', 'workspace changed during listing');
  return {
    at,
    entries: entries.map(({ path, contentId }) => [path, contentId] as const),
    next,
  };
}

// The first page pins the readable revision. Use the same signed guard for
// all remaining selectors, pages and object reads, including after a retry.
async function manifest(
  client: WorkspaceClient,
  ws: string,
  { patterns, position }: Folder,
  status: WorkspaceStatus | undefined,
  revision?: string
) {
  const files = new Map<string, string>();
  let snapshot: Snapshot | undefined;
  for (const pattern of patterns) {
    const exact = !pattern.endsWith('**');
    const prefix = exact ? pattern : pattern.slice(0, -2);
    let after: PageCursor | undefined;
    do {
      const limit = exact ? 1 : undefined;
      const page =
        status !== undefined
          ? await workspacePage(client, ws, status, snapshot, revision, {
              prefix,
              after,
              limit,
            })
          : await client.files(ws, {
              projection: 'delivery-v1',
              at: snapshot ?? 'current',
              acknowledged:
                snapshot === undefined && position !== undefined
                  ? { seq: position.seq, entry: position.entry }
                  : undefined,
              prefix,
              after: typeof after === 'string' ? after : undefined,
              limit,
            });
      if (revision !== undefined && revision !== page.at.revision)
        throw new CliError(
          'stale_result',
          'the service did not return the requested revision'
        );
      snapshot = page.at;
      revision = snapshot.revision;
      for (const [path, contentId] of page.entries) {
        if (exact && path !== pattern) continue;
        if (
          !reaches([pattern], [], path) ||
          typeof contentId !== 'string' ||
          !/^[0-9a-f]{64}$/.test(contentId)
        )
          throw new CliError('invalid_record', 'invalid folder listing');
        files.set(path, contentId);
      }
      after = page.next ?? undefined;
    } while (!exact && after !== undefined);
  }
  if (snapshot === undefined) throw usageError(HELP.folder);
  return { files, snapshot };
}

// Preserve the original signed file reads for workspace-only hosts. A
// refused delivery request never enters this path.
async function workspaceObjects(
  client: WorkspaceClient,
  ws: string,
  meta: string,
  snapshot: Snapshot,
  updates: ReadonlyMap<string, string>
) {
  const read = (path: string) => {
    const id = updates.get(path);
    if (id === undefined) return null;
    const file = join(meta, id);
    if (!regular(file)) return null;
    const bytes = readFileSync(file);
    return address(bytes) === id ? bytes : null;
  };
  let downloaded = 0,
    bytes = 0,
    hits = 0;
  for (const [path, id] of updates) {
    if (read(path) !== null) {
      hits++;
      continue;
    }
    const file = await client.readFile(ws, path, snapshot);
    if (file?.contentId !== id)
      throw new CliError(
        'invalid_record',
        `content verification failed for ${path}`
      );
    replace(meta, join(meta, id), file.bytes);
    downloaded++;
    bytes += file.bytes.length;
  }
  current(snapshot, await client.get(ws, snapshot));
  return { downloaded, bytes, hits, read };
}

async function pull(
  client: WorkspaceClient,
  ws: string,
  service: string,
  root: string,
  meta: string,
  saved: Folder,
  status: WorkspaceStatus | undefined,
  revision?: string
) {
  const { files, snapshot } = await manifest(
    client,
    ws,
    saved,
    status,
    revision
  );
  const prior = saved.position;
  if (
    prior !== undefined &&
    (snapshot.seq < prior.seq ||
      snapshot.membersVersion < prior.membersVersion ||
      (snapshot.seq === prior.seq && snapshot.entry !== prior.entry))
  )
    throw new CliError('missing_state', 'workspace lost the saved position');
  assertDistinctLocalPaths(files.keys());
  const previous = new Map(saved.files);
  const retired = new Set<string>();
  // An interrupted pull may have applied some files before saving folder.json.
  // Advance the baseline for pending paths whose disk state matches the planned
  // result, leaving untouched paths and user edits at their prior baseline.
  for (const [path, after] of saved.pending ?? []) {
    const disk = local(root, path);
    if (disk !== (after ?? undefined)) continue;
    if (after === null) {
      previous.delete(path);
      retired.add(path);
    } else {
      previous.set(path, after);
    }
  }
  const updates = new Map<string, string>();
  const deletions = new Set<string>();

  // A local edit survives expansion and unrelated remote changes. Equal
  // results also cover a crash after installing a file but before saving state.
  for (const path of new Set([...previous.keys(), ...files.keys()])) {
    const next = files.get(path);
    const before = previous.get(path);
    const disk = local(root, path);
    if (next === before) continue;
    if (disk === next) continue;
    if (disk !== before)
      throw new CliError(
        'conflict',
        `both sides changed ${path}. Save your edit before pulling again`
      );
    if (next === undefined) {
      deletions.add(path);
      continue;
    }
    updates.set(path, next);
  }
  const { seq, entry, membersVersion } = snapshot;
  mkdirSync(meta, { recursive: true, mode: 0o700 });
  // An interrupted first download can resume without repeating its arguments.
  // Only the final authorization can commit selectors to the folder baseline.
  if (prior === undefined && saved.pending === undefined)
    replace(
      meta,
      join(meta, 'folder-resume.json'),
      JSON.stringify({
        source: saved.source,
        patterns: saved.patterns,
        revision,
      })
    );
  const result =
    status !== undefined
      ? await workspaceObjects(client, ws, meta, snapshot, updates)
      : await client.deliver({
          service,
          at: ['workspace', ws, seq, entry, membersVersion],
          paths: [
            ...previous.keys(),
            ...files.keys(),
            ...saved.patterns.filter((p) => !p.endsWith('**')),
          ],
          cache: folderCache(meta),
        });
  if ('rows' in result) {
    // Only an explicit, authorized absence can retire a tracked file.
    for (const [path, id] of result.rows)
      if ((files.get(path) ?? null) !== id)
        throw new CliError(
          'invalid_record',
          'listing differs from the signed manifest'
        );
    await client.files(ws, {
      projection: 'delivery-v1',
      at: snapshot,
      limit: 1,
    });
  }
  // An editor can add a file during a download. Inspect whole directories
  // after the last network call, before removing any tracked children.
  const plan: Replacements = { removed: new Map(), directories: [] };
  for (const path of new Set([...previous.keys(), ...retired])) {
    if (files.has(path)) continue;
    const file = join(root, path);
    if (deletions.has(path)) plan.removed.set(file, 'file');
    for (let dir = dirname(file); dir !== root; dir = dirname(dir))
      plan.removed.set(dir, 'directory');
  }
  for (const path of [...deletions, ...updates.keys()]) {
    const disk = local(root, path, updates.has(path) ? plan : undefined);
    if (disk !== previous.get(path))
      throw new CliError('conflict', `${path} changed during download`);
  }
  const pending: [string, string | null][] = [
    ...[...deletions].map((path): [string, null] => [path, null]),
    ...[...updates],
  ];
  for (const path of retired) {
    if (plan.directories.some((dir) => join(root, path).startsWith(dir + sep)))
      pending.push([path, null]);
  }
  if (pending.length > 0) {
    saved.files = [...previous];
    saved.pending = pending;
    replace(meta, join(meta, 'folder.json'), JSON.stringify(saved));
  }
  for (const path of deletions) {
    if (local(root, path) !== previous.get(path))
      throw new CliError('conflict', 'local file changed');
    unlinkSync(join(root, path));
    flushDir(dirname(join(root, path)));
  }
  for (const dir of plan.directories) {
    rmdirSync(dir);
    flushDir(dirname(dir));
  }
  const emptyPlan: Replacements = { removed: new Map(), directories: [] };
  for (const path of updates.keys()) {
    const file = join(root, path);
    if (local(root, path, emptyPlan) !== previous.get(path))
      throw new CliError('conflict', `${path} changed during download`);
    const content = result.read(path);
    if (content === null)
      throw new CliError('invalid_record', `damaged object for ${path}`);
    mkdirSync(dirname(file), { recursive: true });
    replace(meta, file, content);
  }
  saved.files = [...files];
  saved.position = { seq, entry, membersVersion };
  delete saved.pending;
  replace(meta, join(meta, 'folder.json'), JSON.stringify(saved));
  return {
    files: files.size,
    downloaded: result.downloaded,
    bytes: result.bytes,
    hits: result.hits,
    ...snapshot,
  };
}

// Only tracked paths can become deletions. Ignore rules apply to new files,
// never to the saved side of a rename or a tracked file now ignored.
function editsFor(
  root: string,
  saved: Folder,
  selected: (path: string) => boolean
) {
  const previous = new Map(saved.files);
  const paths = new Set(previous.keys());
  for (const path of listWorkingFiles(root, prepareIgnore(root).ignore))
    if (selected(path)) paths.add(path);
  const surviving: string[] = [];
  const edits: FileEdit[] = [];
  let size = 0;
  for (const path of paths) {
    const bytes = workingFile(root, path);
    const before = previous.get(path);
    if (bytes === undefined) {
      if (before !== undefined)
        edits.push({ kind: 'delete', path, expect: before });
    } else {
      surviving.push(path);
      if (address(bytes) === before) continue;
      size += bytes.length;
      edits.push({
        kind: 'write',
        path,
        bytes: new Uint8Array(bytes),
        expect: before ?? null,
      });
    }
    if (edits.length > CALL_FILES || size > CALL_BYTES)
      throw new CliError(
        'too_large',
        `a folder save is limited to ${CALL_FILES} edits and ${CALL_BYTES} bytes`
      );
  }
  assertDistinctLocalPaths(surviving);
  return edits;
}

async function checkpoint(
  client: WorkspaceClient,
  ws: string,
  status: WorkspaceStatus,
  root: string,
  meta: string,
  saved: Folder,
  name: string,
  selected: (path: string) => boolean
) {
  if (saved.position === undefined)
    throw new CliError(
      'missing_state',
      'finish the first pull before checkpointing'
    );
  if (saved.pending !== undefined && saved.pending.length > 0)
    throw new CliError(
      'stale_write',
      'previous pull did not finish. Pull the folder again before checkpointing'
    );
  current(saved.position, status);
  const edits = editsFor(root, saved, selected);
  if (edits.length > 0) {
    const result = await client.write(ws, edits, {
      expect: { seq: saved.position.seq, entry: saved.position.entry },
    });
    const files = new Map(saved.files);
    for (const { path, contentId } of result.files) {
      if (contentId === null) files.delete(path);
      else files.set(path, contentId);
    }
    saved.files = [...files];
    saved.position = {
      seq: result.seq,
      entry: result.entry,
      membersVersion: status.membersVersion,
    };
    replace(meta, join(meta, 'folder.json'), JSON.stringify(saved));
  }
  // Another writer may land between saving and naming. Never name their tip.
  // Keep retry material independent of membership so sharing changes do not
  // break recovery of a lost checkpoint reply at the same journal entry.
  const retry = address(
    new TextEncoder().encode(
      JSON.stringify([name, saved.position.seq, saved.position.entry])
    )
  );
  const point = await client.checkpoint(ws, name, {
    expect: { seq: saved.position.seq, entry: saved.position.entry },
    retry,
  });
  return {
    name,
    edits: edits.length,
    revision: point.revision,
    ...point.journal,
  };
}

export async function runFolder(
  args: string[],
  env: CliEnv,
  io: {
    json: boolean;
    emit: (value: unknown) => void;
    out: (line: string) => void;
  }
): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      credential: { type: 'string' },
      revision: { type: 'string' },
    },
  });
  const [step, ws, dir, ...paths] = positionals;
  if (
    !values.credential ||
    ws === undefined ||
    !WORKSPACE_ID.test(ws) ||
    dir === undefined ||
    dir === '' ||
    (step !== 'pull' && step !== 'checkpoint') ||
    (step === 'checkpoint' &&
      (paths.length !== 1 || paths[0] === '' || values.revision !== undefined))
  )
    throw usageError(HELP.folder);
  if (
    step === 'checkpoint' &&
    (paths[0].length > NAME_LENGTH || /[\p{Cc}]/u.test(paths[0]))
  )
    throw usageError(HELP.folder);
  const root = resolve(env.cwd, dir);
  const meta = join(root, '.thaddeus');
  const state = join(meta, 'folder.json');
  const credential = resolve(env.cwd, values.credential);
  if (credential.startsWith(root + sep))
    throw usageError('keep the credential outside the folder');
  const c = new CredentialFile(credential).current();
  const delivery = c.folderProtocol === 'delivery-v1';
  const client = new WorkspaceClient({
    ...c,
    key: credentialKey(c),
    covered: { paths: c.paths, except: c.except, symbols: c.symbols },
    fetch: env.fetchImpl,
  });
  const source = JSON.stringify([
    client.url,
    c.service,
    c.tenant,
    c.repo,
    ws,
    c.principal,
    c.did,
    c.paths,
    c.except,
    ...(delivery ? [c.folderProtocol] : []),
  ]);
  if (
    stat(root)?.isDirectory() === false ||
    stat(meta)?.isDirectory() === false
  )
    throw new CliError(
      'unsafe_path',
      'expected a local folder and metadata directory'
    );
  const existing = regular(state);
  const resume = join(meta, 'folder-resume.json');
  let revision = values.revision;
  const saved: Folder = existing
    ? JSON.parse(readFileSync(state, 'utf8'))
    : { source, patterns: [], files: [] };
  if (!existing && step === 'pull' && paths.length === 0 && regular(resume)) {
    const interrupted: Pick<Folder, 'source' | 'patterns'> & {
      revision?: string;
    } = JSON.parse(readFileSync(resume, 'utf8'));
    saved.source = interrupted.source;
    saved.patterns = interrupted.patterns;
    revision ??= interrupted.revision;
  }
  if (saved.source !== source || stat(join(meta, 'config.json')) !== undefined)
    throw new CliError(
      'wrong_state',
      'this folder belongs to another workspace, credential or working copy'
    );
  if (step === 'pull')
    saved.patterns = [...new Set([...saved.patterns, ...paths])];
  if (saved.patterns.length === 0) throw usageError(HELP.folder);
  const status =
    step === 'checkpoint' || !delivery
      ? await client.get(ws, saved.position)
      : undefined;
  const access = status === undefined ? [c] : [c, status.access];
  for (const pattern of saved.patterns) {
    assertPattern(pattern);
    // A selector can contain both readable and excluded files. Only refuse
    // it outright when the grant and selector have no overlap.
    for (const { paths, except = [] } of access) {
      if (
        !paths.some(
          (p) => patternCovers(p, pattern) || patternCovers(pattern, p)
        ) ||
        except.some((p) => patternCovers(p, pattern))
      )
        throw new CliError('scope_denied', `cannot read ${pattern}`);
    }
  }
  const selected = (path: string) =>
    reaches(saved.patterns, [], path) &&
    access.every((grant) => reaches(grant.paths, grant.except ?? [], path));
  for (const path of new Set([
    ...saved.files.map(([p]) => p),
    ...(saved.pending ?? []).map(([p]) => p),
  ])) {
    if (!selected(path))
      throw new CliError('scope_denied', `no longer allowed to sync ${path}`);
  }
  if (!existing) {
    // The first pull can die at any point before installing folder.json.
    if (
      (stat(root) !== undefined &&
        readdirSync(root).some((name) => name !== '.thaddeus')) ||
      (stat(meta) !== undefined &&
        readdirSync(meta, { withFileTypes: true }).some(
          (item) =>
            !item.isFile() ||
            !/^(?:folder-[0-9a-f-]{36}\.tmp|folder-resume\.json|[0-9a-f]{64}(?:\.(?:object|part|progress))?)$/.test(
              item.name
            )
        ))
    )
      throw new CliError('wrong_state', 'start in an empty folder');
  }
  if (step === 'pull' || status === undefined) {
    const result = await pull(
      client,
      ws,
      c.service,
      root,
      meta,
      saved,
      status,
      revision
    ).catch((error: unknown) => {
      // Rejecting a new --revision during discovery says nothing about an
      // interrupted transfer. Server refusals still invalidate its staging.
      if (
        values.revision !== undefined &&
        error instanceof CliError &&
        error.code === 'stale_result'
      )
        throw error;
      if (
        error instanceof WorkspaceRefusal ||
        error instanceof WorkspaceError ||
        error instanceof CliError
      ) {
        if (
          [
            'revoked',
            'scope_denied',
            'policy_denied',
            'stale_result',
            'not_found',
            'wrong_state',
            'invalid_record',
            'missing_state',
          ].includes(error.code)
        )
          clearStaging(meta);
        if (error instanceof WorkspaceError)
          throw new CliError(error.code, error.message);
      }
      throw error;
    });
    clearStaging(meta);
    if (io.json) io.emit(result);
    else
      io.out(
        `${result.files} files at ${result.revision}, downloaded ${result.downloaded} objects (${result.bytes} bytes)`
      );
  } else {
    const result = await checkpoint(
      client,
      ws,
      status,
      root,
      meta,
      saved,
      paths[0],
      selected
    );
    if (io.json) io.emit(result);
    else
      io.out(
        `checkpoint ${result.name} at ${result.revision}, ${result.edits} edits`
      );
  }
  return 0;
}
