import { assertPath } from '@thaddeus.run/authority';
import {
  CALL_BYTES,
  CALL_FILES,
  WORKSPACE_ID,
  type WorkspaceClient,
} from '@thaddeus.run/workspace';
import { readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ARTIFACT_BYTES, validateArtifacts } from './output';
import { bootstrap, libraries } from './profile';
import type { Lease } from './workload';

export const WORKER_MIB = 384;

export interface Execution {
  readonly workspace: string;
  readonly seq: number;
  readonly paths: readonly string[];
  readonly kind: 'build' | 'test' | 'development';
  readonly args: readonly string[];
  readonly artifacts?: readonly string[];
}

export interface CheckpointSource {
  readonly tenant: string;
  readonly repo: string;
  readonly checkpointId: string;
  file(path: string): Promise<Uint8Array>;
}

export type WorkerInput =
  | { path: string; offset: number; base64: string }
  | {
      id: string;
      args: readonly string[];
      inputs: Record<string, string>;
      credentials?: { expiresAt: number; secrets: Record<string, string> };
      scheduled?: boolean;
      output?: { names: readonly string[]; limit: number };
    };

// A fixed Bun toolchain is the only host code mounted in the worker. In
// particular, no directory from the host, checkout or package cache is shared.
function sandbox(unit: string, upload: boolean) {
  if (
    process.platform !== 'linux' ||
    process.arch !== 'x64' ||
    process.getuid?.() === 0
  ) {
    throw new Error('Workers require an unprivileged Linux x64 runner');
  }
  const namespaces = ['user', 'pid', 'mnt', 'net', 'ipc', 'uts', 'cgroup'].map(
    (name) => readlinkSync('/proc/self/ns/' + name)
  );
  return Bun.spawn(
    [
      '/usr/bin/systemd-run',
      '--user',
      '--scope',
      '--collect',
      '--quiet',
      '--unit=' + unit,
      '-p',
      'CPUQuota=100%',
      '-p',
      'CPUQuotaPeriodSec=100ms',
      '-p',
      'MemoryMax=' + WORKER_MIB + 'M',
      '-p',
      'MemorySwapMax=0',
      '-p',
      'TasksMax=128',
      '-p',
      'OOMPolicy=kill',
      '--',
      '/usr/bin/prlimit',
      '--core=0',
      '--nofile=512',
      '--',
      '/usr/bin/bwrap',
      '--unshare-user',
      '--unshare-pid',
      // With an artifact pipe, leave no same-uid reaper holding a copy
      // of the writer in the command's /proc.
      ...(upload ? ['--as-pid-1'] : []),
      '--unshare-net',
      '--unshare-ipc',
      '--unshare-uts',
      '--unshare-cgroup',
      '--disable-userns',
      '--assert-userns-disabled',
      '--new-session',
      '--die-with-parent',
      '--cap-drop',
      'ALL',
      '--uid',
      '65534',
      '--gid',
      '65534',
      '--clearenv',
      '--hostname',
      'worker',
      '--ro-bind',
      process.execPath,
      '/bin/bun',
      '--ro-bind',
      bootstrap(),
      '/bootstrap.ts',
      ...libraries.flatMap((path) => ['--ro-bind', path, path]),
      '--dev-bind',
      '/dev/null',
      '/dev/null',
      '--dev-bind',
      '/dev/urandom',
      '/dev/urandom',
      '--proc',
      '/proc',
      '--remount-ro',
      '/proc',
      '--size',
      '67108864',
      '--tmpfs',
      '/tmp',
      '--dir',
      '/tmp/cache',
      '--size',
      '268435456',
      '--tmpfs',
      '/workspace',
      '--remount-ro',
      '/',
      '--chdir',
      '/workspace',
      '--',
      '/bin/bun',
      '/bootstrap.ts',
      ...namespaces,
    ],
    {
      env: { XDG_RUNTIME_DIR: '/run/user/' + process.getuid?.() },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: upload ? 'pipe' : 'ignore',
    }
  );
}

// A private cgroup namespace alone imposes no limits. Check the actual
// kernel controls on this scope before handing any source to the worker.
function qualifiedScope(pid: number, unit: string) {
  const match = /^0::(\/[^\n]+)$/m.exec(
    readFileSync(`/proc/${pid}/cgroup`, 'utf8')
  );
  if (match === null || !match[1].endsWith('/' + unit + '.scope')) {
    throw new Error('Missing worker cgroup');
  }
  const scope = join('/sys/fs/cgroup', match[1]);
  const read = (file: string) => readFileSync(join(scope, file), 'utf8').trim();
  if (
    read('cpu.max') !== '100000 100000' ||
    read('memory.max') !== String(WORKER_MIB * 1024 * 1024) ||
    read('memory.swap.max') !== '0' ||
    read('memory.oom.group') !== '1' ||
    read('pids.max') !== '128'
  ) {
    throw new Error('Worker resource limits unavailable');
  }
  return scope;
}

// Bubblewrap exits before Linux finishes killing the PID namespace. Wait
// until the entire scope is empty or systemd collects it.
async function waitForTeardown(scope: string) {
  // The non-dumpable PID 1 that owns the result pipe can outlive the
  // launcher on cancellation. Kill the qualified scope, including children.
  try {
    writeFileSync(join(scope, 'cgroup.kill'), '1');
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENODEV')
      )
    )
      throw error;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      if (
        /^populated 0$/m.test(
          readFileSync(join(scope, 'cgroup.events'), 'utf8')
        )
      )
        return;
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENODEV')
      )
        return;
      throw error;
    }
    await Bun.sleep(5);
  }
  throw new Error('Worker teardown did not finish');
}

// Checkpoint files and cached modules pass through the same private pipe
// as live reads. Bound each line, including for large migrated files.
async function stageFile(
  stdin: Bun.FileSink,
  path: string,
  bytes: Uint8Array,
  signal: AbortSignal
) {
  let offset = 0;
  do {
    signal.throwIfAborted();
    const part = bytes.subarray(offset, offset + CALL_BYTES);
    const chunk: WorkerInput = {
      path,
      offset,
      base64: Buffer.from(part).toString('base64'),
    };
    await stdin.write(JSON.stringify(chunk) + '\n');
    await stdin.flush();
    offset += part.length;
  } while (offset < bytes.length);
}

// Each signed call can return a partial file and defer the rest. Stage
// one page at a time and withhold the command until every page matches.
async function stageSource(
  reader: WorkspaceClient,
  target: Pick<Execution, 'workspace' | 'seq' | 'paths'>,
  stdin: Bun.FileSink,
  signal: AbortSignal
) {
  const { workspace, seq, paths } = target;
  let index = 0;
  let offset = 0;
  while (index < paths.length) {
    const batch = paths.slice(index, index + CALL_FILES).map((path, i) => ({
      path,
      offset: i === 0 ? offset : 0,
    }));
    // An in-flight signed request can finish after the sandbox exits.
    signal.throwIfAborted();
    const source = await reader.read(workspace, batch, undefined, signal);
    signal.throwIfAborted();
    if (source.seq !== seq)
      throw new Error('Workspace changed before execution');
    if (source.files.length !== batch.length || source.files[0]?.deferred) {
      throw new Error('Incomplete workspace read');
    }
    for (const file of source.files) {
      if (file.deferred) break;
      const { path, bytes, size } = file;
      if (
        path !== paths[index] ||
        bytes === null ||
        size === null ||
        file.offset !== offset ||
        offset + bytes.length > size ||
        (bytes.length === 0 && offset < size)
      ) {
        throw new Error('Incomplete workspace read');
      }
      const chunk: WorkerInput = {
        path,
        offset,
        base64: Buffer.from(bytes).toString('base64'),
      };
      await stdin.write(JSON.stringify(chunk) + '\n');
      offset += bytes.length;
      if (offset < size) break;
      index++;
      offset = 0;
    }
    await stdin.flush();
  }
}

// Reject invalid names or values before persisting a job or starting a worker.
export function workerInputs(inputs: Readonly<Record<string, string>>) {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(inputs)) {
    if (
      !/^[A-Z][A-Z0-9_]*$/.test(name) ||
      typeof value !== 'string' ||
      value.includes('\0')
    ) {
      throw new Error('Invalid worker input');
    }
    env['THAD_INPUT_' + name] = value;
  }
  return env;
}

// The trusted caller supplies the reader and any explicit inputs separately.
// The command gets neither the reader's key nor a channel back to the service.
export async function startWorker(
  reader: WorkspaceClient | CheckpointSource,
  { workspace, seq, paths, kind, args, artifacts = [] }: Execution,
  inputs: Readonly<Record<string, string>> = {},
  lease?: Lease
) {
  if (!WORKSPACE_ID.test(workspace) || paths.length === 0) {
    throw new Error('Expected a workspace and source paths');
  }
  const selected = [...paths];
  for (const path of selected) assertPath(path);
  const env = workerInputs(inputs);
  const identity = lease?.identity ?? {
    id: crypto.randomUUID(),
    tenant: reader.tenant,
    repo: reader.repo,
    workspace,
    seq,
    kind,
  };
  const unit = 'thad-worker-' + identity.id;
  const scheduled = lease?.identity.checkpoint !== undefined;
  const capture = scheduled && lease.capture;
  const names = [...artifacts];
  validateArtifacts(names, []);
  const child = sandbox(unit, capture);
  const lifetime = new AbortController();
  let scope: string | undefined;
  const cancel = () => {
    lifetime.abort();
    child.kill('SIGKILL');
  };
  lease?.signal.addEventListener('abort', cancel, { once: true });
  const exited = child.exited.then(async (code) => {
    lease?.signal.removeEventListener('abort', cancel);
    lease?.finish();
    lifetime.abort();
    if (scope !== undefined) await waitForTeardown(scope);
    return code;
  });
  const stop = async () => {
    child.kill('SIGKILL');
    await exited;
  };
  const timer = setTimeout(cancel, 30_000);
  try {
    // Only the trusted bootstrap runs before this byte. Qualify this very
    // namespace before asking Hub for any source, even on a retry.
    const stream = child.stdout.getReader();
    const { value } = await stream.read();
    stream.releaseLock();
    if (value?.length !== 1 || value[0] !== 1) {
      throw new Error('Worker isolation qualification failed');
    }
    scope = qualifiedScope(child.pid, unit);
    const prepare = async () => {
      const { signal } = lifetime;
      if ('checkpointId' in reader) {
        for (const path of selected) {
          signal.throwIfAborted();
          await stageFile(child.stdin, path, await reader.file(path), signal);
        }
      } else {
        await stageSource(
          reader,
          { workspace, seq, paths: selected },
          child.stdin,
          signal
        );
      }
      if (lease === undefined) return undefined;
      for (const [path, bytes] of lease.dependencies)
        await stageFile(child.stdin, path, bytes, signal);
      return {
        secrets: await lease.resolve(),
        expiresAt: lease.execDeadline(),
      };
    };
    const credentials = await Promise.race([
      prepare(),
      child.exited.then(() => {
        throw new Error('Worker exited before receiving source');
      }),
    ]);
    // Never expose the qualification pipe to a credentialed command.
    if (lease !== undefined && !capture) await child.stdout.cancel();
    const input: WorkerInput = {
      id: identity.id,
      args,
      inputs: env,
      credentials,
      scheduled,
      ...(capture ? { output: { names, limit: ARTIFACT_BYTES } } : {}),
    };
    const line = JSON.stringify(input) + '\n';
    lifetime.signal.throwIfAborted();
    lease?.check();
    await child.stdin.write(line);
    if (capture) await child.stdin.flush();
    else await child.stdin.end();
    const stdout = child.stdout.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>()
    );
    return {
      identity,
      stdout,
      upload: child.stderr,
      exited,
      stop,
      interrupted: () =>
        child.signalCode !== null ||
        (input.scheduled === true &&
          child.exitCode !== 0 &&
          child.exitCode !== 1),
    };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
