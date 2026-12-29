import {
  assertPath,
  type Authority,
  type Authorization,
  type CheckStatus,
  checkTarget,
  type KeyCustody,
  type ServiceSigner,
  signCheckEvidence,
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
  CALL_BYTES,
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
  attemptKey,
  readRun,
  runKey,
  type RunRecord,
  type RunState,
} from '../src/trusted/run-state';
import { enqueue } from './admission';
import { Capture, type receiveArtifacts, validateArtifacts } from './output';
import { type CheckpointSource, type Execution, workerInputs } from './start';
import type { WorkerEnvironment } from './workload';

interface Service {
  readonly authority: Authority;
  readonly identity: ServiceSigner;
  readonly runner?: string;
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
  readonly base: string;
  readonly timeoutMs: number | null;
  readonly revision: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  readonly environment: WorkerEnvironment['definition'];
}

const fingerprint = (value: unknown) => address(encodeRecord(value));

// A selected subset of files, a different artifact requirement, or a
// different run must never verify as the same attempt of the same check.
function manifest(id: string, def: Definition) {
  return fingerprint([
    'linux-x64-bwrap-v1',
    id,
    def.environment,
    def.inputs,
    def.secrets,
    def.paths,
    def.artifacts ?? [],
    def.timeoutMs,
    def.kind,
  ]);
}

// The service issues fresh authorizations on restart. The queue retains no
// token, reader key, grant, provider value or plaintext command.
export class RunQueue {
  readonly #service: Service;
  readonly #workspace: string;
  readonly #refresh = new Set<() => Promise<void>>();
  #read: Authorization;
  #edit: Authorization;
  #execute: Authorization;

  constructor(
    service: Service,
    workspace: string,
    read: Authorization,
    edit: Authorization,
    execute: Authorization,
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
    this.#execute = execute;
  }

  // Refresh from a new session of the same workspace owner. A grant
  // with secrets keeps its original expiry even when the owner renews.
  async renew(
    read: Authorization,
    edit: Authorization,
    execute: Authorization
  ) {
    if (
      read.tenant !== this.#read.tenant ||
      read.repo !== this.#read.repo ||
      read.subject !== this.#read.subject ||
      read.principal !== this.#read.principal
    )
      throw new WorkspaceError('scope_denied', 'Run owner changed');
    await this.#authorize(read, edit, execute);
    this.#read = read;
    this.#edit = edit;
    this.#execute = execute;
    // The old session may end before the next periodic heartbeat.
    await Promise.all(Array.from(this.#refresh, (refresh) => refresh()));
  }

  async #authorize(
    read = this.#read,
    edit = this.#edit,
    execute = this.#execute
  ) {
    const { authority, workspaces } = this.#service;
    await authority.recheck(edit);
    await authority.recheck(execute);
    if (
      !read.whole ||
      read.scope !== 'read' ||
      !execute.whole ||
      execute.scope !== 'execute' ||
      execute.credential !== read.credential ||
      execute.tenant !== read.tenant ||
      execute.repo !== read.repo ||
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

  // Attribute the attempt to the holder and the member behind it, so
  // revoking either key also frees the tenant's outstanding slot.
  get #owner() {
    const { principal, subject } = this.#execute;
    return { principal, subject };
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
      base: target.base.head,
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
    await this.#source(definition, this.#service.runner !== undefined);
    const id = fingerprint([workspace, retry]);
    const key = runKey(this.#read, workspace, id);
    const state: RunState = {
      id,
      checkpoint: target.id,
      revision: target.revision,
      kind,
      ...(this.#service.runner ? { runner: this.#service.runner } : {}),
      environment: manifest(id, definition),
      attempt: 0,
      execution: null,
      status: 'queued',
    };
    const record: RunRecord = {
      owner: this.#owner,
      state,
      leaseUntil: null,
      definition: await custody.seal(this.#edit, key, encodeRecord(definition)),
    };
    const result = await enqueue(
      backend,
      tenant,
      key,
      record,
      {
        absent: true,
      },
      () => this.#service.authority.check(this.#execute)
    );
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
      state.runner !== this.#service.runner ||
      def.workspace !== this.#workspace ||
      def.checkpoint !== state.checkpoint ||
      def.revision !== state.revision ||
      def.kind !== state.kind ||
      manifest(state.id, def) !== state.environment
    )
      throw new WorkspaceError('invalid_record', 'Run definition changed');
    return def;
  }

  get tenant() {
    return this.#read.tenant;
  }

  attemptKey(state: RunState) {
    return runKey(this.#read, this.#workspace, state.id) + '/' + state.attempt;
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

  // Requeue the sealed job exactly once for a particular finished attempt.
  // A delayed retry must never restart a newer attempt or publish old output.
  async retry(id: string, attempt: number): Promise<RunState> {
    const { key, record, version } = await this.#load(id);
    const { state: prior, definition } = record;
    if (
      prior.attempt !== attempt ||
      !['passed', 'failed', 'cancelled', 'timed_out', 'lost'].includes(
        prior.status
      )
    )
      throw new WorkspaceError('conflict', 'Check attempt changed');
    // Only completed attempts are immutable. A lost lease can still be
    // cancelled or reclaimed, so a losing retry must not archive it.
    if (
      prior.status !== 'lost' &&
      prior.execution !== null &&
      record.output !== undefined &&
      record.output.expiresAt > Date.now()
    )
      await this.#service.backend.putIf(
        attemptKey(this.#read, this.#workspace, id, prior.execution),
        encodeRecord({ state: prior, output: record.output }),
        { absent: true }
      );
    const {
      evidence: _evidence,
      exitCode: _exit,
      queueMs: _delay,
      ...target
    } = prior;
    // Reserve the next attempt now so a late cancel cannot stop this retry.
    const state: RunState = {
      ...target,
      attempt: attempt + 1,
      execution: null,
      status: 'queued',
    };
    const result = await enqueue(
      this.#service.backend,
      this.#read.tenant,
      key,
      { state, definition, leaseUntil: null, owner: this.#owner },
      { version },
      () => this.#service.authority.check(this.#execute)
    );
    if (result.status === 'conflict')
      throw new WorkspaceError('conflict', 'Check attempt changed');
    return state;
  }

  // A service observation names its runner separately. Only the public
  // THA-132 fields leave custody. The signature and outputs commit together.
  async #observe(
    def: Definition,
    state: RunState,
    startedAt: number,
    status: CheckStatus,
    result?: Awaited<ReturnType<typeof receiveArtifacts>>,
    expiresAt?: number
  ): Promise<RunState> {
    if (
      def.kind === 'development' ||
      def.secrets.length > 0 ||
      state.attempt === 0
    )
      return state;
    const signer = this.#service.identity;
    const finishedAt = Date.now();
    const evidence = await signCheckEvidence(
      {
        ...checkTarget({
          checkpoint: {
            id: def.checkpoint,
            revision: def.revision,
            base: { head: def.base },
          },
          command: { cwd: '.', argv: ['bun', ...def.args] },
          runner: this.#service.runner ?? signer.did,
          environment: state.environment,
          attempt: state.attempt,
        }),
        startedAt,
        finishedAt,
        expiresAt: expiresAt ?? finishedAt + 7 * 86_400_000,
        status,
        artifacts: result?.files?.map((file) => address(file.bytes)) ?? [],
      },
      { kind: 'service', signer }
    );
    return {
      ...state,
      evidence,
      ...(result?.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    };
  }

  // Compete with completion and renewals on the same version. A cancelled
  // attempt cannot subsequently publish a result or be reclaimed.
  async cancel(id: string, attempt?: number): Promise<RunState> {
    for (;;) {
      const { record, version, key } = await this.#load(id);
      if (attempt !== undefined && record.state.attempt !== attempt)
        throw new WorkspaceError('conflict', 'Check attempt changed');
      if (
        !['queued', 'starting', 'running', 'lost'].includes(record.state.status)
      )
        return record.state;
      const cancelled: RunState = { ...record.state, status: 'cancelled' };
      const state =
        record.startedAt === undefined
          ? cancelled
          : await this.#observe(
              await this.#open(key, record),
              cancelled,
              record.startedAt,
              'cancelled'
            );
      // A runner can disappear before its first heartbeat. Give the signed
      // cancellation the same retention and download path as a finished job.
      let { output } = record;
      if (
        state.evidence !== undefined &&
        (output === undefined || output.expiresAt <= Date.now())
      )
        output = await new Capture().save(
          this.#service,
          this.#edit,
          this.#workspace,
          key,
          state
        );
      const bytes = encodeRecord({
        ...record,
        state,
        output,
        leaseUntil: null,
      });
      const result = await this.#service.backend.putIf(key, bytes, { version });
      if (result.status === 'written') return state;
    }
  }

  // A single CAS wins the attempt. Every later write must extend exactly
  // its preceding version, including across cancellation and reclamation.
  async claim(
    id: string,
    environment: WorkerEnvironment,
    leaseMs: number,
    expectedState?: RunState
  ) {
    const { key, record, version } = await this.#load(id);
    const { state } = record;
    if (
      expectedState !== undefined &&
      (expectedState.attempt !== state.attempt ||
        expectedState.status !== state.status)
    )
      return null;
    if (state.status !== 'queued' && state.status !== 'lost') return null;
    const definition = await this.#open(key, record);
    if (
      fingerprint(definition.environment) !==
      fingerprint(environment.definition)
    )
      throw new WorkspaceError('conflict', 'Worker environment changed');
    const sessionEnd = () =>
      Math.min(
        this.#read.expiresAt,
        this.#edit.expiresAt,
        this.#execute.expiresAt
      );
    // Only automatic dev sessions without credentials can renew beyond
    // this session. Their shorter durable lease still stops at sessionEnd.
    const renewable =
      definition.kind === 'development' &&
      definition.secrets.length === 0 &&
      definition.environment.approval === 'automatic';
    const originalEnd = sessionEnd();
    const expiresAt = renewable ? Date.now() + 2_147_483_647 : originalEnd;
    const grant = environment.grant({ ...definition, expiresAt });
    const startedAt = Date.now();
    const {
      evidence: _evidence,
      exitCode: _exit,
      queueMs: _delay,
      ...target
    } = state;
    const attempt = {
      ...target,
      attempt:
        state.status === 'lost'
          ? state.attempt + 1
          : Math.max(1, state.attempt),
      execution: grant.identity.id,
    };
    const capture = definition.secrets.length === 0 ? new Capture() : undefined;
    const stage = (
      files?: NonNullable<Awaited<ReturnType<typeof receiveArtifacts>>['files']>
    ) =>
      capture?.save(
        this.#service,
        this.#edit,
        this.#workspace,
        key,
        attempt,
        files
      );
    let runningAt: number | undefined;
    let expected = version;
    let until = expiresAt;
    const update = async (
      status: Exclude<RunState['status'], 'queued' | 'cancelled'>,
      staged?: RunRecord['output'],
      observation?: Awaited<ReturnType<typeof receiveArtifacts>>
    ) => {
      await this.#authorize();
      if (Date.now() >= until) return false;
      const output =
        status === 'starting'
          ? undefined
          : (status === 'passed' || status === 'failed') && staged !== undefined
            ? staged
            : await stage();
      const active = status === 'starting' || status === 'running';
      if (status === 'running') runningAt ??= Date.now();
      const current: RunState = {
        ...attempt,
        status,
        ...(status === 'lost' ? { losses: (state.losses ?? 0) + 1 } : {}),
        ...(runningAt === undefined
          ? {}
          : {
              queueMs: Math.max(0, runningAt - (record.queuedAt ?? startedAt)),
            }),
      };
      const nextState =
        active || status === 'lost' || status === 'finished'
          ? current
          : await this.#observe(
              definition,
              current,
              startedAt,
              status === 'timed_out'
                ? 'expired'
                : observation?.files == null
                  ? 'partial'
                  : status === 'passed'
                    ? 'pass'
                    : 'fail',
              observation,
              output?.expiresAt
            );
      const now = Date.now();
      if (now >= until || (output !== undefined && output.expiresAt <= now))
        return false;
      const next: RunRecord = {
        owner: record.owner ?? this.#owner,
        dispatchedBy: this.#execute.principal,
        queuedAt: status === 'lost' ? now : record.queuedAt,
        startedAt,
        definition: record.definition,
        ...(output !== undefined ? { output } : {}),
        state: nextState,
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
      // An authenticated capacity refusal means no worker started. Even if the
      // session has expired, this CAS can only undo our own claim.
      release: async () => {
        await this.#service.backend.putIf(key, encodeRecord(record), {
          version: expected,
        });
      },
      deadline: () => until,
      source: () => this.#source(definition),
    };
  }

  // Only ids from the checkpoint and its signed base may reach readContent.
  // The workspace can advance or delete files while this run waits.
  async #source(def: Definition, bounded = false): Promise<CheckpointSource> {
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
      cp.base.head !== def.base ||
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
    const selected = def.paths.map((path) => {
      const contentId = files.get(path);
      if (contentId === undefined)
        throw new WorkspaceError('not_found', 'Missing checkpoint file');
      return { path, contentId };
    });
    if (bounded) {
      // Reject over-sized selections before reserving this checkpoint. Older
      // migrations have no stored size and require an authorized read.
      const facts = await migrator.contentFacts(this.#read, selected);
      let total = 0;
      for (const [i, file] of selected.entries()) {
        total +=
          facts[i]?.size ??
          (await migrator.readContent(this.#read, file)).length;
        if (total > CALL_BYTES)
          throw new WorkspaceError('too_large', 'Check source exceeds 8 MiB');
      }
    }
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
