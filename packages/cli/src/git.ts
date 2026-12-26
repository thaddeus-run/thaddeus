import { Client } from '@thaddeus.run/client';
import type { Identity } from '@thaddeus.run/identity';
import type { Op } from '@thaddeus.run/log';
import { copyBackend, FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { INTERNAL_VIEW_PREFIX, type Repo } from '@thaddeus.run/platform';
import { type Provenance, ProvenanceLog } from '@thaddeus.run/provenance';
import { scoped } from '@thaddeus.run/store';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { cliConfigDir } from './config';
import { loadIdentity } from './identity';
import { CliError, usageError } from './json';
import type { CliEnv } from './run';

const marker = '.thaddeus-git/';
const kind = 'git-import-v1';
const scratch = `${INTERNAL_VIEW_PREFIX}git`;
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface History {
  client: Client;
  owner: Identity;
  repo: Repo;
  views: Record<string, string[]>;
  why: ProvenanceLog;
}

// Ignore an enclosing Git hook's repository, index and object directory.
// Pass bytes through pipes, never through a checkout or a shell.
function git(dir: string, args: string[], input?: string | Uint8Array): Buffer {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1',
      GIT_CEILING_DIRECTORIES: dirname(dir),
    },
    stdio: 'pipe',
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
}

// Read every signed view into one temporary store. A pull racing the listing
// must not silently substitute a different snapshot for one of the branches.
async function history(
  client: Client,
  owner: Identity,
  name: string,
  backend = new MemoryBackend()
): Promise<History> {
  const { repo } = await client.clone(name, backend, 'main', {
    expectedOwner: owner.did,
  });
  const views = await client.listViews(name, repo);
  for (const [view, heads] of Object.entries(views)) {
    if (view !== 'main') await client.pull(name, repo, backend, view);
    if (JSON.stringify(heads) !== JSON.stringify(repo.heads(view)))
      throw new CliError('failed', 'branches changed during migration, retry');
  }
  const why = await ProvenanceLog.load(
    repo.store,
    scoped(backend, `repo/${name}/`)
  );
  return { client, owner, repo, views, why };
}

function checkPath(path: string) {
  if (
    /[\p{Cc}\\]/u.test(path) ||
    path
      .split('/')
      .some((part) =>
        ['', '.', '..', '.git', '.thaddeus', '.thaddeus-git'].includes(
          part.toLowerCase()
        )
      )
  )
    throw new CliError(
      'rejected',
      `unsupported Git path ${JSON.stringify(path)}`
    );
}

// Git trees are snapshots. Diff against the combined parent projection, so
// the merge's actual result wins even when it undoes a parent's edit.
async function importCommit(
  { repo, owner, why }: History,
  dir: string,
  oid: string,
  task: string,
  commits: Map<string, string>,
  blobs: Map<string, string>
): Promise<Provenance> {
  const raw = git(dir, ['cat-file', 'commit', oid]);
  const text = raw.toString();
  const headers = text.slice(0, text.indexOf('\n\n'));
  const author = /^author (.*) (\d+) [+-]\d{4}$/m.exec(headers);
  if (author === null)
    throw new CliError('rejected', `invalid Git author in ${oid}`);
  const at = new Date(Number(author[2]) * 1000).toISOString();
  const parents = [...headers.matchAll(/^parent (\w+)$/gm)].map(([, id]) => {
    const head = commits.get(id);
    if (head === undefined)
      throw new CliError('rejected', `missing parent ${id}`);
    return head;
  });
  repo.log.view(scratch, parents);
  const old = repo.log.materialize(scratch);
  const executable: string[] = [];
  const files = decode.decode(git(dir, ['ls-tree', '-rtz', oid])).split('\0');
  for (const file of files) {
    if (file === '') continue;
    if (file.startsWith('040000 tree ')) {
      // Git can encode empty subdirectories. A file-only log cannot.
      if (
        file.startsWith(
          '040000 tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\t'
        )
      )
        throw new CliError('rejected', `empty Git directory in ${oid}`);
      continue;
    }
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.*)$/.exec(file);
    if (match === null)
      throw new CliError(
        'rejected',
        `expected a regular file in ${oid}: ${JSON.stringify(file)}`
      );
    const [, mode, blob, path] = match;
    checkPath(path);
    if (mode === '100755') executable.push(path);
    const previous = old.get(path);
    old.delete(path);
    if (previous?.ref != null) {
      const id = previous.ref.plaintext_id;
      // On a retry the parent may have come from the server.
      if (!blobs.has(id)) {
        const bytes = await repo.store.get(previous.ref, owner);
        blobs.set(
          id,
          git(dir, ['hash-object', '--stdin'], bytes).toString().trim()
        );
      }
      if (blobs.get(id) === blob) continue;
    }
    const op = await repo.log.write(
      scratch,
      path,
      git(dir, ['cat-file', 'blob', blob]),
      owner,
      { at }
    );
    if (op.payload !== null) blobs.set(op.payload.plaintext_id, blob);
  }
  for (const path of old.keys())
    await repo.log.remove(scratch, path, owner, { at });

  // One tombstone names the boundary, even for an empty or mode-only
  // commit. It never adds a file to a clone. Its signed why carries the
  // exact Git headers and message without impersonating the Git author.
  const op = await repo.log.remove(scratch, marker + oid, owner, { at });
  commits.set(oid, op.id);
  const subject = text.slice(headers.length + 2).split('\n')[0];
  return why.record(
    op,
    {
      actorKind: kind,
      intent: `Git ${JSON.stringify(author[1])} ${JSON.stringify(subject)}`,
      reasoning: JSON.stringify({ raw: raw.toString('base64'), executable }),
      task,
    },
    owner
  );
}

function evidence({ owner, why }: History, op: Op) {
  const record = why
    .forOp(op.id)
    .find(
      (p) => p.actor_kind === kind && p.actor === owner.did && why.verify(p)
    );
  if (record === undefined || op.author !== owner.did || op.payload !== null)
    throw new CliError(
      'rejected',
      `missing signed Git metadata for ${op.path}`
    );
  return record;
}

// Capture the branch tips once. Only these object IDs drive the walk.
function sourceRefs(dir: string) {
  const format = git(dir, [
    'rev-parse',
    '--show-object-format',
    '--is-shallow-repository',
    '--show-prefix',
  ]);
  if (format.toString() !== 'sha1\nfalse\n\n')
    throw new CliError(
      'rejected',
      'use the root of a complete SHA-1 Git repository'
    );
  const refs = decode.decode(
    git(dir, [
      'for-each-ref',
      '--sort=refname',
      '--format=%(objectname) %(refname:strip=2)',
      'refs/heads/',
    ])
  );
  if (refs === '') throw new CliError('rejected', 'no local Git branches');
  const tips = new Map<string, string>();
  for (const line of refs.slice(0, -1).split('\n')) {
    const [oid, name] = line.split(' ');
    if (name.startsWith(INTERNAL_VIEW_PREFIX))
      throw new CliError('rejected', `reserved branch ${name}`);
    tips.set(name, oid);
  }
  const task = createHash('sha256').update(refs).digest('hex');
  return { tips, task };
}

// Encrypting again creates new objects that count against server quotas.
// Save the complete upload atomically before sending the first batch.
async function stageUpload(backend: MemoryBackend, path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(path + '-');
  try {
    await copyBackend(backend, new FileBackend(temp));
    renameSync(temp, path);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// A retry reuses staged ciphertext and any tips that already reached the
// server. A different owner, destination or set of source refs starts fresh.
async function importGit(
  client: Client,
  owner: Identity,
  name: string,
  dir: string,
  home: string,
  url: string
) {
  const { tips, task } = sourceRefs(dir);
  const key = createHash('sha256')
    .update(JSON.stringify([url, owner.did, name, task]))
    .digest('hex');
  const stage = join(cliConfigDir(home), 'git-imports', key);
  const backend = new MemoryBackend();
  const resumed = existsSync(stage);
  if (resumed) await copyBackend(new FileBackend(stage), backend);
  const h = await history(client, owner, name, backend);
  const { repo, views } = h;
  const commits = new Map<string, string>();
  for (const [name, heads] of Object.entries(views)) {
    if (name === 'main' && heads.length === 0) continue;
    const op = repo.log.get(heads[0]);
    if (
      heads.length !== 1 ||
      op === undefined ||
      op.path !== marker + tips.get(name) ||
      evidence(h, op).task !== task
    )
      throw new CliError(
        'exists',
        `branch ${name} differs, use a new repository`
      );
  }
  if ((await client.members(repo.name, repo)).length !== 1)
    throw new CliError(
      'rejected',
      'import before granting access to other identities'
    );
  const proofs: Provenance[] = [];
  for (const op of repo.log.ops()) {
    if (op.path.startsWith(marker)) {
      proofs.push(evidence(h, op));
      commits.set(op.path.slice(marker.length), op.id);
    }
  }
  const order = git(
    dir,
    ['rev-list', '--reverse', '--topo-order', '--stdin'],
    [...tips.values()].join('\n') + '\n'
  );
  const blobs = new Map<string, string>();
  for (const oid of order.toString().trim().split('\n')) {
    if (!commits.has(oid))
      proofs.push(await importCommit(h, dir, oid, task, commits, blobs));
  }
  const pending = new Map<string, string>();
  for (const [branch, oid] of tips) {
    const id = commits.get(oid);
    if (id === undefined)
      throw new CliError('rejected', `missing commit ${oid}`);
    if (repo.heads(branch).length === 0) pending.set(branch, id);
  }
  if (pending.size > 0) {
    if (!resumed) await stageUpload(backend, stage);
    const result = await client.push(
      repo.name,
      repo,
      [...pending.values()],
      proofs
    );
    if (result.rejected.length > 0)
      throw new CliError('rejected', result.rejected[0].reason);
    const main = pending.get('main');
    if (main !== undefined) {
      const landed = await client.land(repo.name, repo, [main]);
      if (!landed.landed)
        throw new CliError(
          landed.code ?? 'not_landed',
          landed.reason ?? 'import refused'
        );
      pending.delete('main');
    }
    for (const [branch, id] of pending)
      await client.createView(repo.name, repo, branch, [id]);
  }
  rmSync(stage, { recursive: true, force: true });
  return { commits: commits.size, branches: tips.size };
}

// Landed head sets retain ancestors. Only the remaining tips are parents
// of a Git merge. A fast-forward needs no additional merge commit.
function frontier(repo: Repo, heads: readonly string[]) {
  if (heads.length < 2) return [...heads];
  const tips = new Set(heads);
  for (const op of repo.log.reachable(heads)) {
    for (const parent of op.parents) tips.delete(parent);
  }
  return [...tips].sort();
}

interface Revision {
  oid: string;
  executable: Set<string>;
}

// Rebuild the tree exclusively from readable Thaddeus file versions. Use
// a temporary Git index so neither filters nor a working tree touch bytes.
async function treeOf(
  h: History,
  dir: string,
  heads: string[],
  executable: Set<string>,
  blobs: Map<string, string>,
  intermediate = false
) {
  h.repo.log.view(scratch, heads);
  const files = h.repo.log.materialize(scratch);
  const index: string[] = [];
  paths: for (const [path, { ref, op }] of files) {
    checkPath(path);
    // A native push writes a replacement file before deleting its former
    // children. Reflect the replacement immediately, then keep each delete
    // as its own commit. Never hide an overlap in a published snapshot.
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const parent = files.get(path.slice(0, i));
      if (parent === undefined) continue;
      if (intermediate && parent.op.lamport > op.lamport) continue paths;
      throw new CliError('rejected', `file and directory overlap at ${path}`);
    }
    if (ref === null) continue;
    let oid = blobs.get(ref.plaintext_id);
    if (oid === undefined) {
      const bytes = await h.repo.store.get(ref, h.owner);
      oid = git(dir, ['hash-object', '-w', '--stdin'], bytes).toString().trim();
      blobs.set(ref.plaintext_id, oid);
    }
    index.push(
      `${executable.has(path) ? '100755' : '100644'} ${oid}\t${path}\0`
    );
  }
  for (const path of executable) if (!files.has(path)) executable.delete(path);
  // An empty index can return the empty tree id without storing its object.
  if (index.length === 0) return git(dir, ['mktree'], '').toString().trim();
  git(dir, ['read-tree', '--empty']);
  git(dir, ['update-index', '-z', '--index-info'], index.join(''));
  return git(dir, ['write-tree']).toString().trim();
}

async function writeGit(h: History, dir: string) {
  const { repo, views, why } = h;
  git(dir, [
    'init',
    '--bare',
    '--template=',
    '--object-format=sha1',
    '-b',
    'main',
  ]);
  const ops = repo.log.ops();
  const published = new Set(Object.values(views).flat());
  const markers = ops.filter((op) => op.path.startsWith(marker));
  const imported = new Set<string>();
  for (const op of repo.log.reachable(markers.map((op) => op.id)))
    imported.add(op.id);
  const revisions = new Map<string, Revision>();
  const blobs = new Map<string, string>();
  let commits = 0;
  const write = (raw: Uint8Array | string) => {
    commits++;
    return git(dir, ['hash-object', '-w', '-t', 'commit', '--stdin'], raw)
      .toString()
      .trim();
  };
  const revision = (id: string) => {
    const found = revisions.get(id);
    if (found === undefined)
      throw new CliError('rejected', `missing parent operation ${id}`);
    return found;
  };
  // Native changes have a DID and a signed instant, but no Git mailbox.
  // Concurrent heads at a branch tip need one final commit to name the join.
  const native = async (parents: string[], op?: Op) => {
    const base = parents.map(revision);
    const executable = new Set(base.flatMap((p) => [...p.executable]));
    const tree = await treeOf(
      h,
      dir,
      op === undefined ? parents : [op.id],
      executable,
      blobs,
      op !== undefined && !published.has(op.id)
    );
    const actor = op?.author ?? h.owner.did;
    const time = Math.floor(
      Date.parse(op?.at ?? repo.log.get(parents[0])!.at) / 1000
    );
    const person = `${actor} <${actor.slice(8)}@thaddeus.invalid> ${time} +0000`;
    const message =
      op === undefined
        ? 'Merge Thaddeus heads'
        : (why.forOp(op.id).find((p) => p.actor === actor && why.verify(p))
            ?.intent ?? `Thaddeus ${op.path}`);
    const oid = write(
      [
        `tree ${tree}`,
        ...base.map((p) => `parent ${p.oid}`),
        `author ${person}`,
        `committer ${person}`,
        ...(op === undefined ? [] : [`thaddeus-op ${op.id}`]),
        '',
        message,
        '',
      ].join('\n')
    );
    return { oid, executable };
  };
  for (const op of ops) {
    if (!imported.has(op.id)) {
      revisions.set(op.id, await native(frontier(repo, op.parents), op));
    } else if (op.path.startsWith(marker)) {
      const record = evidence(h, op);
      const data = JSON.parse(record.reasoning) as {
        raw: string;
        executable: string[];
      };
      const raw = Buffer.from(data.raw, 'base64');
      const executable = new Set(data.executable);
      const tree = await treeOf(h, dir, [op.id], executable, blobs);
      const oid = write(raw);
      if (
        marker + oid !== op.path ||
        !raw.toString().startsWith(`tree ${tree}\n`)
      )
        throw new CliError(
          'store_mismatch',
          `Git commit or tree differs for ${op.path}`
        );
      revisions.set(op.id, { oid, executable });
    }
  }
  let branches = 0;
  for (const [name, heads] of Object.entries(views)) {
    const tips = frontier(repo, heads);
    if (tips.length === 0) continue;
    const tip = tips.length === 1 ? revision(tips[0]) : await native(tips);
    const ref = 'refs/heads/' + name;
    git(dir, ['check-ref-format', ref]);
    git(dir, ['update-ref', ref, tip.oid]);
    if (branches === 0 || name === 'main')
      git(dir, ['symbolic-ref', 'HEAD', ref]);
    branches++;
  }
  if (branches === 0) throw new CliError('rejected', 'no published history');
  rmSync(join(dir, 'index'), { force: true });
  git(dir, ['fsck', '--strict']);
  return { commits, branches };
}

// Publish only after Git has checked all objects. An interrupted writer
// can leave a private sibling, never a partial repository at the target.
async function exportGit(h: History, dir: string) {
  const check = () => {
    if (lstatSync(dir, { throwIfNoEntry: false }) !== undefined)
      throw new CliError('exists', `destination already exists: ${dir}`);
  };
  check();
  const temp = mkdtempSync(join(dirname(dir), '.thaddeus-git-'));
  try {
    const result = await writeGit(h, temp);
    check();
    renameSync(temp, dir);
    return result;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function runGit(
  args: string[],
  env: CliEnv,
  io: {
    json: boolean;
    emit: (value: unknown) => void;
    out: (line: string) => void;
  },
  server: (url?: string) => string
): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { server: { type: 'string' } },
  });
  const [step, name, path] = positionals;
  if (
    positionals.length !== 3 ||
    (step !== 'import' && step !== 'export') ||
    name === '' ||
    path === ''
  )
    throw usageError("see 'thaddeus help git' for usage");
  const owner = loadIdentity(env.home);
  const url = server(values.server).replace(/\/+$/, '');
  const client = new Client(url, owner, env.fetchImpl);
  const dir = resolve(env.cwd, path);
  const result =
    step === 'import'
      ? await importGit(client, owner, name, dir, env.home, url)
      : await exportGit(await history(client, owner, name), dir);
  if (io.json) io.emit({ repo: name, ...result });
  else {
    const { commits, branches } = result;
    io.out(
      `${step}ed ${commits} commit${commits === 1 ? '' : 's'}, ${branches} branch${branches === 1 ? '' : 'es'}`
    );
  }
  return 0;
}
