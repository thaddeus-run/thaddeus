import type { WorkspaceClient } from '@thaddeus.run/workspace';

import { type Execution, startWorker } from './start';

interface Identity extends Pick<Execution, 'workspace' | 'seq' | 'kind'> {
  readonly id: string;
  readonly tenant: string;
  readonly repo: string;
  readonly environment: string;
  readonly expiresAt: number;
}

// A provider can fetch a static secret or mint a credential for this exact
// attempt. Abort ends its lease on revocation, expiry, failure or worker exit.
type Provider = (identity: Identity, signal: AbortSignal) => Promise<string>;

interface Environment {
  readonly tenant: string;
  readonly repo: string;
  readonly name: string;
  readonly approval: 'automatic' | 'required';
  readonly secrets: ReadonlyMap<string, Provider>;
}

export interface Lease {
  readonly identity: Identity;
  readonly signal: AbortSignal;
  resolve(): Promise<Record<string, string>>;
  check(): void;
  finish(): void;
}

interface Workload {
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

// Only the trusted service holds the environment and grants access. A queued
// run pins the command and secret names without fetching or storing values.
export class WorkerEnvironment {
  readonly #config: Environment;
  // A copy of the public identity cannot redeem a grant. Losing the host
  // or recreating the environment invalidates every outstanding handle.
  readonly #grants = new WeakMap<Workload, Grant>();
  readonly #outcomes = new WeakMap<Workload, boolean>();

  constructor(config: Environment) {
    this.#config = { ...config, secrets: new Map(config.secrets) };
  }

  grant(
    request: Execution & {
      readonly expiresAt: number;
      readonly secrets: readonly string[];
      readonly inputs?: Readonly<Record<string, string>>;
    }
  ): Workload {
    const { tenant, repo, name, approval, secrets } = this.#config;
    const { workspace, seq, kind, expiresAt } = request;
    const names = [...new Set(request.secrets)];
    const ttl = expiresAt - Date.now();
    if (
      !Number.isSafeInteger(expiresAt) ||
      ttl <= 0 ||
      ttl > 2_147_483_647 || // Largest delay a single expiry timer can represent.
      names.some((key) => !/^[A-Z][A-Z0-9_]*$/.test(key) || !secrets.has(key))
    )
      throw denied();
    const identity = Object.freeze({
      id: crypto.randomUUID(),
      tenant,
      repo,
      environment: name,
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

  // Claim synchronously so competing dispatches cannot launch a second
  // worker. The launcher resolves the names only after staging the source.
  async start(reader: WorkspaceClient, run: Workload) {
    const grant = this.#grants.get(run);
    const { identity } = run;
    if (
      grant?.state !== 'approved' ||
      identity.tenant !== reader.tenant ||
      identity.repo !== reader.repo ||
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
      return values;
    };
    try {
      const worker = await startWorker(reader, execution, inputs, {
        identity,
        signal,
        check,
        resolve,
        finish,
      });
      const exited = worker.exited.then(
        (code) => {
          this.#outcomes.set(run, code === 0);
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
      return { identity, stdout: worker.stdout, exited, stop };
    } catch {
      finish();
      // Provider errors and OS diagnostics may contain credentials.
      throw denied();
    }
  }
}
