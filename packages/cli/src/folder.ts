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
  type FileEdit,
  type JournalPosition,
  NAME_LENGTH,
  type PageCursor,
  type Snapshot,
  WORKSPACE_ID,
  WorkspaceClient,
  type WorkspaceStatus,
} from '@thaddeus.run/workspace';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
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
// tracked file is gone. Never follow a symlink while checking either shape.
function workingFile(root: string, path: string, plan?: Replacements) {
  assertPath(path);
  const parts = path.split('/');
  if (
    parts.some(
      (part) => /^(\.git|\.thaddeus)$/i.test(part) || /[. ]$|:/.test(part)
    )
  )
    throw new CliError('unsafe_path', `unsafe folder path ${path}`);
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = join(file, part);
    const item = stat(file);
    if (item === undefined) return;
    if (item.isDirectory()) {
      if (i === parts.length - 1 && plan !== undefined)
        retireDirectory(file, plan);
      continue;
    }
    if (!item.isFile())
      throw new CliError('unsafe_path', `unsafe folder path ${path}`);
    if (i === parts.length - 1) return readFileSync(file);
    if (plan !== undefined && plan.removed.get(file) !== 'file')
      throw new CliError('conflict', `a local file blocks ${path}`);
    return;
  }
  return undefined;
}

// Keep interrupted downloads and state writes out of the working files.
function replace(meta: string, path: string, bytes: Uint8Array | string) {
  const tmp = join(meta, `folder-${crypto.randomUUID()}.tmp`);
  writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
}

function local(root: string, path: string, plan?: Replacements) {
  const bytes = workingFile(root, path, plan);
  return bytes === undefined ? undefined : address(bytes);
}

function position(status: WorkspaceStatus) {
  return {
    seq: status.seq,
    entry: status.head,
    membersVersion: status.membersVersion,
  };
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

// The first page pins the readable revision. Use the same signed guard for
// all remaining selectors, pages and object reads, including after a retry.
async function manifest(
  client: WorkspaceClient,
  ws: string,
  status: WorkspaceStatus,
  patterns: string[],
  revision?: string
) {
  const files = new Map<string, string>();
  let snapshot: Snapshot | undefined;
  for (const pattern of patterns) {
    const exact = !pattern.endsWith('**');
    const prefix = exact ? pattern : pattern.slice(0, -2);
    let after: PageCursor | undefined;
    do {
      const page = await client.files(ws, {
        at: snapshot ?? { ...position(status), revision },
        prefix,
        after,
        limit: exact ? 1 : undefined,
      });
      if (
        page.at === undefined ||
        page.at.seq !== status.seq ||
        page.at.entry !== status.head ||
        page.at.membersVersion !== status.membersVersion ||
        (revision !== undefined && revision !== page.at.revision)
      )
        throw new CliError(
          'stale_result',
          'the service did not return the requested revision'
        );
      snapshot = page.at;
      revision = snapshot.revision;
      for (const { path, contentId } of page.entries) {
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

function verified(file: string, id: string) {
  if (!regular(file)) return;
  const bytes = readFileSync(file);
  return address(bytes) === id ? bytes : undefined;
}

async function pull(
  client: WorkspaceClient,
  ws: string,
  status: WorkspaceStatus,
  root: string,
  meta: string,
  saved: Folder,
  revision?: string
) {
  const { files, snapshot } = await manifest(
    client,
    ws,
    status,
    saved.patterns,
    revision
  );
  const previous = new Map(saved.files);
  const updates = new Map<string, string>();
  const deletions = new Set<string>();
  let downloaded = 0;
  let bytes = 0;
  // A local edit survives expansion and unrelated remote changes. Equal
  // results also cover a crash after installing a file but before saving state.
  for (const path of new Set([...previous.keys(), ...files.keys()])) {
    const next = files.get(path);
    const before = previous.get(path);
    if (next === before) continue;
    const disk = local(root, path);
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
    const object = join(meta, next);
    if (verified(object, next) !== undefined) continue;
    const result = await client.readFile(ws, path, snapshot);
    if (result === null || result.contentId !== next)
      throw new CliError(
        'invalid_record',
        `content verification failed for ${path}`
      );
    replace(meta, object, result.bytes);
    downloaded++;
    bytes += result.bytes.length;
  }
  current(snapshot, await client.get(ws, snapshot));
  // An editor can add a file during a download. Inspect whole directories
  // after the last network call, before removing any tracked children.
  const plan: Replacements = { removed: new Map(), directories: [] };
  for (const path of previous.keys()) {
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
  for (const path of deletions) unlinkSync(join(root, path));
  for (const dir of plan.directories) rmdirSync(dir);
  for (const [path, next] of updates) {
    const file = join(root, path);
    if (local(root, path) !== previous.get(path))
      throw new CliError('conflict', `${path} changed during download`);
    const content = verified(join(meta, next), next);
    if (content === undefined)
      throw new CliError('invalid_record', `damaged object for ${path}`);
    mkdirSync(dirname(file), { recursive: true });
    replace(meta, file, content);
  }
  saved.files = [...files];
  saved.position = position(status);
  replace(meta, join(meta, 'folder.json'), JSON.stringify(saved));
  return { files: files.size, downloaded, bytes, ...snapshot };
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
  const edits: FileEdit[] = [];
  let size = 0;
  for (const path of paths) {
    const bytes = workingFile(root, path);
    const before = previous.get(path);
    if (bytes === undefined) {
      if (before !== undefined)
        edits.push({ kind: 'delete', path, expect: before });
    } else {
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
  current(saved.position, status);
  const edits = editsFor(root, saved, selected);
  if (edits.length > 0) {
    const result = await client.write(ws, edits, { expect: saved.position });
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
  const retry = address(
    new TextEncoder().encode(JSON.stringify([name, saved.position]))
  );
  const point = await client.checkpoint(ws, name, {
    expect: saved.position,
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
  const saved: Folder = existing
    ? JSON.parse(readFileSync(state, 'utf8'))
    : { source, patterns: [], files: [] };
  if (saved.source !== source || stat(join(meta, 'config.json')) !== undefined)
    throw new CliError(
      'wrong_state',
      'this folder belongs to another workspace, credential or working copy'
    );
  if (step === 'pull')
    saved.patterns = [...new Set([...saved.patterns, ...paths])];
  if (saved.patterns.length === 0) throw usageError(HELP.folder);
  const status = await client.get(ws, saved.position);
  const access = [c, status.access];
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
  for (const [path] of saved.files) {
    if (!selected(path))
      throw new CliError('scope_denied', `no longer allowed to sync ${path}`);
  }
  if (!existing) {
    // The first pull can die after mkdir or while staging folder.json.
    if (
      (stat(root) !== undefined &&
        readdirSync(root).some((name) => name !== '.thaddeus')) ||
      (stat(meta) !== undefined &&
        readdirSync(meta, { withFileTypes: true }).some(
          (item) =>
            !item.isFile() || !/^folder-[0-9a-f-]{36}\.tmp$/.test(item.name)
        ))
    )
      throw new CliError('wrong_state', 'start in an empty folder');
    mkdirSync(meta, { recursive: true, mode: 0o700 });
    replace(meta, state, JSON.stringify(saved));
  }
  if (step === 'pull') {
    const result = await pull(
      client,
      ws,
      status,
      root,
      meta,
      saved,
      values.revision
    );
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
