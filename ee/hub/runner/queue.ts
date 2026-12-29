import {
  assertPath,
  type Authority,
  type Authorization,
  type KeyCustody,
} from '@thaddeus.run/authority';
import { type Migrator, revisionId } from '@thaddeus.run/migrate';
import {
  address,
  type Backend,
  type ConditionalBackend,
  decodeRecord,
  encodeRecord,
} from '@thaddeus.run/store';
import {
  checkpointId,
  type CheckpointInfo,
  checkpointKey,
  type CheckpointRecord,
  WorkspaceError,
  workspacePrefix,
  type Workspaces,
} from '@thaddeus.run/workspace';

import type { NodeGuard } from '../../../packages/server/src/node-guard';
import {
  readRun,
  runKey,
  type RunRecord,
  type RunState,
} from '../src/trusted/run-state';
import { Capture, type receiveArtifacts, validateArtifacts } from './output';
import { type CheckpointSource, type Execution, workerInputs } from './start';
import type { WorkerEnvironment } from './workload';

interface Service {
  readonly authority: Authority;
  readonly backend: Backend & ConditionalBackend;
  readonly custody: KeyCustody;
  readonly workspaces: Pick<Workspaces, 'get' | 'checkpoints'>;
  readonly migrator: Migrator;
  readonly retentionMs?: number;
}

type Request = Pick<Execution, 'paths' | 'args' | 'artifacts'> &
  (
    | { readonly kind: 'development' }
    | { readonly kind: 'build' | 'test'; readonly timeoutMs?: number }
  ) & {
    readonly retry: string;
    readonly checkpoint: Pick<CheckpointInfo, 'seq' | 'id'>;
    readonly inputs?: Readonly<Record<string, string>>;
    readonly secrets?: readonly string[];
  };

interface Definition extends Execution {
  readonly checkpoint: string;
  readonly number: number;
  readonly timeoutMs: number | null;
  readonly revision: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  readonly environment: WorkerEnvironment['definition'];
}

const fingerprint = (value: unknown) => address(encodeRecord(value));

// The service issues fresh authorizations on restart. The queue retains no
// token, reader key, grant, provider value or plaintext command.
export class RunQueue {
  readonly #service: Service;
  readonly #workspace: string;
  readonly #refresh = new Set<() => Promise<void>>();
  #read: Authorization;
  #edit: Authorization;

  constructor(
    service: Service,
    workspace: string,
    read: Authorization,
    edit: Authorization,
    guard?: NodeGuard
  ) {
    // Hub's DurableBackend has shared CAS. FileBackend needs the same
    // single-writer guard as the server, including on each subsequent write.
    const { backend, retentionMs } = service;
    if (
      retentionMs !== undefined &&
      (!Number.isSafeInteger(retentionMs) ||
        retentionMs < 1 ||
        retentionMs > 365 * 86_400_000)
    )
      throw new RangeError('Invalid output retention');
    if (backend.conditionalWrites !== 'shared') {
      if (
        guard === undefined ||
        guard.backend.coordinationDomain !==
          (backend.coordinationDomain ?? backend)
      )
        throw new Error('Local run storage requires its server node guard');
      this.#service = { ...service, backend: guard.backend };
    } else {
      this.#service = service;
    }
    this.#workspace = workspace;
    this.#read = read;
    this.#edit = edit;
  }

  // Refresh from a new session of the same workspace owner. A grant
  // with secrets keeps its original expiry even when the owner renews.
  async renew(read: Authorization, edit: Authorization) {
    if (
      read.tenant !== this.#read.tenant ||
      read.repo !== this.#read.repo ||
      read.subject !== this.#read.subject ||
      read.principal !== this.#read.principal
    )
      throw new WorkspaceError('scope_denied', 'Run owner changed');
    await this.#authorize(read, edit);
    this.#read = read;
    this.#edit = edit;
    // The old session may end before the next periodic heartbeat.
    await Promise.all(Array.from(this.#refresh, (refresh) => refresh()));
  }

  async #authorize(read = this.#read, edit = this.#edit) {
    const { authority, workspaces } = this.#service;
    await authority.recheck(edit);
    if (
      !read.whole ||
      !edit.whole ||
      edit.scope !== 'edit' ||
      edit.credential !== read.credential ||
      edit.repo !== read.repo ||
      edit.tenant !== read.tenant ||
      !(await workspaces.get(read, this.#workspace)).access.owner
    )
      throw new WorkspaceError(
        'scope_denied',
        'Run requires workspace owner access'
      );
  }

  async schedule(
    request: Request,
    environment: WorkerEnvironment
  ): Promise<RunState> {
    const { tenant, repo } = this.#read;
    const workspace = this.#workspace;
    const { retry, kind, paths, args, inputs, secrets, artifacts } =
      structuredClone(request);
    const checkpoint = {
      seq: request.checkpoint.seq,
      id: request.checkpoint.id,
    };
    const timeoutMs =
      request.kind === 'development' ? null : (request.timeoutMs ?? 600_000);
    if (
      (timeoutMs !== null &&
        (!Number.isSafeInteger(timeoutMs) ||
          timeoutMs < 1 ||
          timeoutMs > 2_147_483_647)) ||
      retry.length === 0 ||
      paths.length === 0 ||
      new Set(paths).size !== paths.length ||
      args.some((arg) => typeof arg !== 'string' || arg.includes('\0')) ||
      args.length === 0 ||
      !['build', 'test', 'development'].includes(kind) ||
      !Number.isSafeInteger(checkpoint.seq) ||
      checkpoint.seq < 1
    )
      throw new WorkspaceError('malformed', 'Invalid run');
    for (const path of paths) assertPath(path);
    const profile = environment.definition;
    if (profile.tenant !== tenant || profile.repo !== repo)
      throw new WorkspaceError('scope_denied', 'Wrong worker environment');
    await this.#authorize();
    workerInputs(inputs ?? {});
    environment.validateSecrets(secrets ?? []);
    validateArtifacts(artifacts ?? [], secrets ?? []);
    const { backend, workspaces, custody } = this.#service;
    const page = await workspaces.checkpoints(this.#read, workspace, {
      after: checkpoint.seq - 1,
      limit: 1,
    });
    const target = page.checkpoints[0];
    if (target === undefined || target.id !== checkpoint.id)
      throw new WorkspaceError('unknown_checkpoint', 'Unknown run checkpoint');
    const definition: Definition = {
      workspace,
      checkpoint: target.id,
      number: target.seq,
      timeoutMs,
      seq: target.journal.seq,
      revision: target.revision,
      kind,
      paths,
      args,
      ...((artifacts?.length ?? 0) > 0 ? { artifacts } : {}),
      inputs: inputs ?? {},
      secrets: secrets ?? [],
      environment: profile,
    };
    await this.#source(definition);
    const id = fingerprint([workspace, retry]);
    const key = runKey(this.#read, workspace, id);
    const state: RunState = {
      id,
      checkpoint: target.id,
      revision: target.revision,
      kind,
      environment: fingerprint([
        profile,
        definition.inputs,
        definition.secrets,
      ]),
      attempt: 0,
      execution: null,
      status: 'queued',
    };
    const record: RunRecord = {
      state,
      leaseUntil: null,
      definition: await custody.seal(this.#edit, key, encodeRecord(definition)),
    };
    const result = await backend.putIf(key, encodeRecord(record), {
      absent: true,
    });
    if (result.status === 'written') return state;
    const prior = await this.#load(id);
    if (
      fingerprint(await this.#open(key, prior.record)) !==
      fingerprint(definition)
    )
      throw new WorkspaceError(
        'retry_reused',
        'Run already scheduled with other inputs'
      );
    return prior.record.state;
  }

  async #load(id: string) {
    await this.#authorize();
    const key = runKey(this.#read, this.#workspace, id);
    const stored = await this.#service.backend.getVersioned(key);
    if (stored === undefined)
      throw new WorkspaceError('not_found', 'Unknown run');
    return { key, version: stored.version, record: readRun(stored.bytes, id) };
  }

  async #open(key: string, record: RunRecord): Promise<Definition> {
    const bytes = await this.#service.custody.open(
      this.#read,
      key,
      record.definition
    );
    const def = decodeRecord(bytes) as Definition;
    const { state } = record;
    if (
      def.workspace !== this.#workspace ||
      def.checkpoint !== state.checkpoint ||
      def.revision !== state.revision ||
      def.kind !== state.kind ||
      fingerprint([def.environment, def.inputs, def.secrets]) !==
        state.environment
    )
      throw new WorkspaceError('invalid_record', 'Run definition changed');
    return def;
  }

  async status(id: string): Promise<RunState> {
    return (await this.#load(id)).record.state;
  }

  // A restarted supervisor can find work without a surviving delivery or
  // a saved in-memory handle. Claim still arbitrates competing discoveries.
  async *pending() {
    await this.#authorize();
    const { tenant, repo } = this.#read;
    const prefix = workspacePrefix(tenant, repo, this.#workspace) + 'runs/';
    const scan = await this.#service.backend.openScan(prefix);
    try {
      for (;;) {
        const { keys, done } = await scan.read(100);
        for (const key of keys) {
          const state = await this.status(key.slice(prefix.length));
          if (state.status === 'queued' || state.status === 'lost') yield state;
        }
        if (done) return;
      }
    } finally {
      await scan.close();
    }
  }

  // Compete with completion and renewals on the same version. A cancelled
  // attempt cannot subsequently publish a result or be reclaimed.
  async cancel(id: string): Promise<RunState> {
    for (;;) {
      const { record, version, key } = await this.#load(id);
      if (
        !['queued', 'starting', 'running', 'lost'].includes(record.state.status)
      )
        return record.state;
      const state: RunState = { ...record.state, status: 'cancelled' };
      const bytes = encodeRecord({ ...record, state, leaseUntil: null });
      const result = await this.#service.backend.putIf(key, bytes, { version });
      if (result.status === 'written') return state;
    }
  }

  // A single CAS wins the attempt. Every later write must extend exactly
  // its preceding version, including across cancellation and reclamation.
  async claim(id: string, environment: WorkerEnvironment, leaseMs: number) {
    const { key, record, version } = await this.#load(id);
    const { state } = record;
    if (state.status !== 'queued' && state.status !== 'lost') return null;
    const definition = await this.#open(key, record);
    if (
      fingerprint(definition.environment) !==
      fingerprint(environment.definition)
    )
      throw new WorkspaceError('conflict', 'Worker environment changed');
    const sessionEnd = () =>
      Math.min(this.#read.expiresAt, this.#edit.expiresAt);
    // Only automatic dev sessions without credentials can renew beyond
    // this session. Their shorter durable lease still stops at sessionEnd.
    const renewable =
      definition.kind === 'development' &&
      definition.secrets.length === 0 &&
      definition.environment.approval === 'automatic';
    const originalEnd = sessionEnd();
    const expiresAt = renewable ? Date.now() + 2_147_483_647 : originalEnd;
    const grant = environment.grant({ ...definition, expiresAt });
    const attempt = {
      ...state,
      attempt: state.attempt + 1,
      execution: grant.identity.id,
    };
    const capture = definition.secrets.length === 0 ? new Capture() : undefined;
    const stage = (
      files?: NonNullable<Awaited<ReturnType<typeof receiveArtifacts>>>
    ) =>
      capture?.save(
        this.#service,
        this.#edit,
        this.#workspace,
        key,
        attempt,
        files
      );
    let expected = version;
    let until = expiresAt;
    const update = async (
      status: Exclude<RunState['status'], 'queued' | 'cancelled'>,
      staged?: RunRecord['output']
    ) => {
      await this.#authorize();
      if (Date.now() >= until) return false;
      const output =
        status === 'starting'
          ? undefined
          : (status === 'passed' || status === 'failed') && staged !== undefined
            ? staged
            : await stage();
      const now = Date.now();
      if (now >= until || (output !== undefined && output.expiresAt <= now))
        return false;
      const active = status === 'starting' || status === 'running';
      const next: RunRecord = {
        definition: record.definition,
        ...(output !== undefined ? { output } : {}),
        state: { ...attempt, status },
        leaseUntil: active
          ? Math.min(now + leaseMs, expiresAt, sessionEnd())
          : null,
      };
      const result = await this.#service.backend.putIf(
        key,
        encodeRecord(next),
        { version: expected }
      );
      if (result.status === 'conflict') return false;
      expected = result.version;
      until = next.leaseUntil ?? 0;
      return !active || Date.now() < until;
    };
    if (!(await update('starting'))) {
      environment.revoke(grant);
      return null;
    }
    return {
      grant,
      capture,
      stage,
      definition,
      update,
      onRenew: (refresh: () => Promise<void>) => {
        if (renewable) {
          this.#refresh.add(refresh);
          // A renewal can race the initial conditional write.
          if (sessionEnd() !== originalEnd) void refresh();
        }
        return () => this.#refresh.delete(refresh);
      },
      deadline: () => until,
      source: () => this.#source(definition),
    };
  }

  // Only ids from the checkpoint and its signed base may reach readContent.
  // The workspace can advance or delete files while this run waits.
  async #source(def: Definition): Promise<CheckpointSource> {
    const { tenant, repo } = this.#read;
    const { backend, migrator } = this.#service;
    const bytes = await backend.get(
      checkpointKey(tenant, repo, def.workspace, def.number)
    );
    const cp =
      bytes === undefined
        ? undefined
        : (decodeRecord(bytes) as CheckpointRecord);
    if (
      cp === undefined ||
      cp.id !== def.checkpoint ||
      checkpointId(cp) !== def.checkpoint ||
      cp.workspace !== def.workspace ||
      cp.revision !== def.revision ||
      cp.journal.seq !== def.seq
    )
      throw new WorkspaceError('invalid_record', 'Checkpoint changed');
    const base = await migrator.snapshot(
      this.#read,
      cp.base.view,
      cp.base.version
    );
    const files = new Map(
      base.entries.map(({ path, contentId }) => [path, contentId])
    );
    for (const { path, after } of cp.changes) {
      if (after === null) files.delete(path);
      else files.set(path, after);
    }
    if (
      base.revision !== cp.base.revision ||
      revisionId(
        Array.from(files, ([path, contentId]) => ({ path, contentId }))
      ) !== cp.revision
    )
      throw new WorkspaceError(
        'invalid_record',
        'Checkpoint revision mismatch'
      );
    if (def.paths.some((path) => !files.has(path)))
      throw new WorkspaceError('not_found', 'Missing checkpoint file');
    return {
      tenant,
      repo,
      checkpointId: def.checkpoint,
      file: async (path) => {
        const contentId = files.get(path);
        if (contentId === undefined)
          throw new WorkspaceError('not_found', 'Missing checkpoint file');
        return migrator.readContent(this.#read, { path, contentId });
      },
    };
  }
}
