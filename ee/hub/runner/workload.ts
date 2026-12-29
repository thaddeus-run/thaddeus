import { assertPath } from '@thaddeus.run/authority';
import { address, encodeRecord } from '@thaddeus.run/store';
import type { WorkspaceClient } from '@thaddeus.run/workspace';

import { workerRuntime } from './profile';
import { type CheckpointSource, type Execution, startWorker } from './start';

interface Identity extends Pick<Execution, 'workspace' | 'seq' | 'kind'> {
  readonly id: string;
  readonly tenant: string;
  readonly repo: string;
  readonly environment: string;
  readonly checkpoint?: string;
  readonly expiresAt: number;
}

// A provider can fetch a static secret or mint a credential for this exact
// attempt. Abort ends its lease on revocation, expiry, failure or worker exit.
type Provider = (identity: Identity, signal: AbortSignal) => Promise<string>;

interface CacheScope {
  readonly tenant: string;
  readonly repo: string;
  readonly name: string;
  readonly runtime?: string;
  readonly approval: 'automatic' | 'required';
}

interface Environment extends CacheScope {
  readonly secrets: ReadonlyMap<string, Provider>;
  // Trusted, preinstalled files relative to node_modules. Workers never
  // publish to this cache or see the host package manager's directory.
  readonly dependencies?: ReadonlyMap<string, Uint8Array> | DependencyCache;
}

export interface Lease {
  readonly capture: boolean;
  readonly identity: Identity;
  readonly signal: AbortSignal;
  readonly dependencies: Iterable<readonly [string, Uint8Array]>;
  resolve(): Promise<Record<string, string>>;
  execDeadline(): number;
  check(): void;
  finish(): void;
}

export interface Workload {
  readonly identity: Identity;
}

interface Grant {
  readonly execution: Execution;
  readonly inputs: Readonly<Record<string, string>>;
  readonly names: readonly string[];
  readonly lifetime: AbortController;
  state: 'pending' | 'approved' | 'claimed';
}

function denied(): Error {
  return new Error('Worker credentials unavailable');
}

function cacheScope({ tenant, repo, name, approval, runtime }: CacheScope) {
  return address(
    encodeRecord([tenant, repo, name, approval, runtime ?? Bun.revision])
  );
}

// A trusted installer pins the manifest once. Environments in this scope
// can share the backing files across workspaces. Copy and verify each file
// before staging so a changed cache cannot substitute code after approval.
export class DependencyCache {
  readonly #scope: string;
  readonly #files: ReadonlyMap<string, Uint8Array>;
  readonly #manifest: readonly [string, string][];

  constructor(scope: CacheScope, files: ReadonlyMap<string, Uint8Array>) {
    this.#scope = cacheScope(scope);
    this.#files = files;
    this.#manifest = Array.from(files, ([path, bytes]): [string, string] => {
      assertPath(path);
      return [path, address(bytes)];
    }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  fingerprint(scope: CacheScope) {
    if (cacheScope(scope) !== this.#scope) throw denied();
    return address(encodeRecord(this.#manifest));
  }

  *verified(scope: CacheScope & { cache: string }) {
    if (this.fingerprint(scope) !== scope.cache) throw denied();
    for (const [path, digest] of this.#manifest) {
      const file = this.#files.get(path);
      if (file === undefined) throw denied();
      const bytes = new Uint8Array(file);
      if (address(bytes) !== digest) throw denied();
      yield ['node_modules/' + path, bytes] as const;
    }
  }
}

// Only the trusted service holds the environment and grants access. A queued
// run pins the command and secret names without fetching or storing values.
export class WorkerEnvironment {
  readonly #config: Environment;
  readonly #dependencies: DependencyCache;
  readonly definition;
  // A copy of the public identity cannot redeem a grant. Losing the host
  // or recreating the environment invalidates every outstanding handle.
  readonly #grants = new WeakMap<Workload, Grant>();
  readonly #outcomes = new WeakMap<Workload, boolean>();
  readonly #interrupted = new WeakSet<Workload>();

  constructor(config: Environment) {
    this.#config = { ...config, secrets: new Map(config.secrets) };
    const { tenant, repo, name, approval } = config;
    this.#dependencies =
      config.dependencies instanceof DependencyCache
        ? config.dependencies
        : new DependencyCache(
            config,
            new Map(
              Array.from(config.dependencies ?? [], ([path, file]) => [
                path,
                new Uint8Array(file),
              ])
            )
          );
    this.definition = Object.freeze({
      tenant,
      repo,
      name,
      approval,
      runtime:
        config.runtime ??
        (process.platform === 'linux' && process.arch === 'x64'
          ? workerRuntime()
          : Bun.revision),
      cache: this.#dependencies.fingerprint(config),
    });
  }

  validateSecrets(names: readonly string[]) {
    if (
      names.some(
        (key) =>
          !/^[A-Z][A-Z0-9_]*$/.test(key) || !this.#config.secrets.has(key)
      )
    )
      throw denied();
  }

  grant(
    request: Execution & {
      readonly expiresAt: number;
      readonly checkpoint?: string;
      readonly secrets: readonly string[];
      readonly inputs?: Readonly<Record<string, string>>;
    }
  ): Workload {
    const { tenant, repo, name, approval } = this.#config;
    const { workspace, seq, kind, expiresAt } = request;
    const names = [...new Set(request.secrets)];
    const ttl = expiresAt - Date.now();
    if (
      !Number.isSafeInteger(expiresAt) ||
      ttl <= 0 ||
      ttl > 2_147_483_647 // Largest delay a single expiry timer can represent.
    )
      throw denied();
    this.validateSecrets(names);
    const identity = Object.freeze({
      id: crypto.randomUUID(),
      tenant,
      repo,
      environment: name,
      ...(request.checkpoint === undefined
        ? {}
        : { checkpoint: request.checkpoint }),
      workspace,
      seq,
      kind,
      expiresAt,
    });
    const run = Object.freeze({ identity });
    this.#grants.set(run, {
      execution: {
        workspace,
        seq,
        kind,
        paths: [...request.paths],
        args: [...request.args],
        artifacts: [...(request.artifacts ?? [])],
      },
      inputs: { ...request.inputs },
      names,
      lifetime: new AbortController(),
      state: approval === 'automatic' ? 'approved' : 'pending',
    });
    return run;
  }

  approve(run: Workload) {
    const grant = this.#grants.get(run);
    if (grant?.state !== 'pending' || Date.now() >= run.identity.expiresAt)
      throw denied();
    grant.state = 'approved';
  }

  revoke(run: Workload) {
    const grant = this.#grants.get(run);
    if (grant === undefined) return;
    this.#grants.delete(run);
    grant.lifetime.abort();
  }

  // The command controls its exit byte. Keep even the success flag with
  // the trusted service and expose only teardown on the worker handle.
  passed(run: Workload): boolean | undefined {
    return this.#outcomes.get(run);
  }

  interrupted(run: Workload): boolean {
    return this.#interrupted.has(run);
  }

  // Claim synchronously so competing dispatches cannot launch a second
  // worker. The launcher resolves the names only after staging the source.
  async start(
    reader: WorkspaceClient | CheckpointSource,
    run: Workload,
    beforeExec?: () => Promise<number>
  ) {
    const grant = this.#grants.get(run);
    const { identity } = run;
    if (this.definition.runtime !== workerRuntime()) throw denied();
    if (
      grant?.state !== 'approved' ||
      identity.tenant !== reader.tenant ||
      identity.repo !== reader.repo ||
      identity.checkpoint !==
        ('checkpointId' in reader ? reader.checkpointId : undefined) ||
      Date.now() >= identity.expiresAt
    )
      throw denied();
    grant.state = 'claimed';
    const { execution, inputs, names, lifetime } = grant;
    const finish = () => this.revoke(run);
    const timer = setTimeout(finish, identity.expiresAt - Date.now());
    const { signal } = lifetime;
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    const check = () => {
      if (signal.aborted || Date.now() >= identity.expiresAt) throw denied();
    };
    let execDeadline = identity.expiresAt;
    const resolve = async () => {
      const values: Record<string, string> = {};
      for (const name of names) {
        check();
        const provider = this.#config.secrets.get(name);
        if (provider === undefined) throw denied();
        const value = await provider(identity, signal);
        if (
          typeof value !== 'string' ||
          value.length === 0 ||
          value.includes('\0')
        )
          throw denied();
        values[name] = value;
      }
      if (beforeExec !== undefined)
        execDeadline = Math.min(execDeadline, await beforeExec());
      return values;
    };
    try {
      const worker = await startWorker(reader, execution, inputs, {
        identity,
        signal,
        capture: names.length === 0,
        dependencies: this.#dependencies.verified({
          ...this.#config,
          cache: this.definition.cache,
        }),
        check,
        resolve,
        execDeadline: () => execDeadline,
        finish,
      });
      const exited = worker.exited.then(
        (code) => {
          this.#outcomes.set(run, code === 0);
          if (worker.interrupted()) this.#interrupted.add(run);
        },
        () => {
          throw new Error('Worker teardown failed');
        }
      );
      // Revocation stops the sandbox. Share one promise so a caller that
      // awaits only stop() also handles any failure to drain the scope.
      const stop = () => {
        finish();
        return exited;
      };
      return {
        identity,
        stdout: worker.stdout,
        upload: worker.upload,
        exited,
        stop,
      };
    } catch {
      finish();
      // Provider errors and OS diagnostics may contain credentials.
      throw denied();
    }
  }
}
