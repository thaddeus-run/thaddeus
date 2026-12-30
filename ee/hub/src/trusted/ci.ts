import {
  type Authority,
  AuthorityError,
  type Authorization,
  type CheckEvidence,
  type CheckTarget,
  CLOCK_SKEW_MS,
  type Proof,
  reaches,
  type ServiceHeadRecord,
  verifyCheckEvidence,
} from '@thaddeus.run/authority';
import {
  changedPaths,
  type Migrator,
  revisionId,
  trustedPrefix,
} from '@thaddeus.run/migrate';
import { type Backend, decodeRecord, encodeRecord } from '@thaddeus.run/store';
import {
  CALL_BYTES,
  type CheckpointRecord,
  type LandInput,
  parseInput,
  WORKSPACE_ID,
  WorkspaceError,
  type Workspaces,
} from '@thaddeus.run/workspace';

import {
  type Check,
  ciTarget,
  type OrgCI,
  type RepoCI,
} from '../../runner/ci-policy';
import {
  checkpoint,
  ciFile,
  hash,
  invalidRecord,
  repair,
  trialCheckpoint,
  type Undo,
} from './ci-recovery';

export interface CIService {
  now: () => number;
  authority: Authority;
  backend: Backend;
  migrator: Migrator;
  published: Workspaces;
  ci?: OrgCI;
}

export interface Access {
  read: Authorization;
  edit: Authorization;
  execute: Authorization;
  integrate: Authorization;
  proof: Proof;
}

export type Preflight = { workspace: string; seq: number };
export type CIRequest = { check: string; preflight?: Preflight } & (
  | { action: 'claim'; runtime: string }
  | { action: 'report'; evidence: unknown }
);
export type Job = {
  kind: 'run';
  workspace: string;
  seq: number;
  version: number;
  phase: 'batch' | 'bisect' | 'preflight';
  until: number;
  target: CheckTarget;
  nonce: string;
  args: readonly string[];
  files: { path: string; bytes: Uint8Array }[];
};
export type Alert = {
  kind: 'escalated';
  reviewer: string;
  reason: string;
  version: number;
  workspace?: string;
};
export type CIResult =
  | Job
  | Alert
  | {
      kind: 'reverted';
      version: number;
      revert: number;
      elapsedMs: number;
    }
  | { kind: 'idle' | 'busy' | 'retry' | 'passed' | 'failed'; version: number };

export function parseCI(value: unknown): CIRequest {
  const invalid = () => new WorkspaceError('malformed', 'Invalid CI request');
  if (
    value === null ||
    typeof value !== 'object' ||
    !('check' in value) ||
    typeof value.check !== 'string' ||
    !('action' in value)
  )
    throw invalid();
  const common: { check: string; preflight?: Preflight } = {
    check: value.check,
  };
  if ('preflight' in value) {
    const p = value.preflight;
    if (
      p === null ||
      typeof p !== 'object' ||
      !('workspace' in p) ||
      typeof p.workspace !== 'string' ||
      !WORKSPACE_ID.test(p.workspace) ||
      !('seq' in p) ||
      typeof p.seq !== 'number' ||
      !Number.isSafeInteger(p.seq) ||
      p.seq < 1
    )
      throw invalid();
    common.preflight = { workspace: p.workspace, seq: p.seq };
  }
  if (value.action === 'report' && 'evidence' in value)
    return { ...common, action: 'report', evidence: value.evidence };
  if (
    value.action === 'claim' &&
    'runtime' in value &&
    typeof value.runtime === 'string' &&
    /^[0-9a-f]{64}$/.test(value.runtime)
  )
    return { ...common, action: 'claim', runtime: value.runtime };
  throw invalid();
}

type Lease = Pick<Job, 'target' | 'until' | 'version' | 'phase'> & {
  issued: number;
  from: number;
};
interface Receipt {
  target: CheckTarget;
  observation: CheckEvidence;
  id: string;
}
interface Budget {
  active: { key: string; until: number }[];
  reverts: { head: string; at: number }[];
}
interface Progress {
  runtime?: string;
  green?: { version: number; from: number };
  search?: { good: number; bad: number; steps: number; tested: number };
  undo: Undo[];
  lease?: Lease;
  attempt: number;
  failed?: number;
  blocked?: { at: number; alert: Alert };
  repair?: { version: number; tip: number };
}

async function load<T>(backend: Backend, key: string) {
  const bytes = await backend.get(key);
  return bytes === undefined ? undefined : (decodeRecord(bytes) as T);
}

function prefix(rule: RepoCI, tenant: string, policy: number, check: Check) {
  return (
    trustedPrefix(tenant, rule.repo) +
    'ci/' +
    hash([rule, policy, check.name]) +
    '/'
  );
}

// Only the selected files cross the boundary. A metadata-only check can run
// on ci-input.json alone. Compare the same baseline throughout a bisection.
async function inputs(
  s: CIService,
  read: Authorization,
  cp: CheckpointRecord,
  check: Check,
  from: number
) {
  const { view, version } = cp.base;
  const base = await s.migrator.snapshot(read, view, version);
  const tree = new Map(base.entries.map((e) => [e.path, e.contentId]));
  for (const { path, after } of cp.changes) {
    if (after === null) tree.delete(path);
    else tree.set(path, after);
  }
  const entries = Array.from(tree, ([path, contentId]) => ({
    path,
    contentId,
  }));
  if (base.revision !== cp.base.revision || revisionId(entries) !== cp.revision)
    throw invalidRecord();
  const files: Job['files'] = [];
  let size = 0;
  function add(path: string, bytes: Uint8Array) {
    size += bytes.length;
    if (size > CALL_BYTES)
      throw new WorkspaceError('too_large', 'CI input exceeds 8 MiB');
    files.push({ path, bytes });
  }
  if (check.query) {
    const before =
      from === version ? base : await s.migrator.snapshot(read, view, from);
    const paths = changedPaths(before.entries, entries);
    const old = new Map(before.entries.map((e) => [e.path, e.contentId]));
    const data =
      check.query === 'paths'
        ? paths
        : paths.map((path) => ({
            path,
            before: old.get(path) ?? null,
            after: tree.get(path) ?? null,
          }));
    add('ci-input.json', new TextEncoder().encode(JSON.stringify(data)));
  }
  for (const path of check.files) {
    const contentId = tree.get(path);
    if (contentId === undefined)
      throw new WorkspaceError('not_found', 'Missing CI input');
    add(path, await ciFile(s, read, { path, contentId }, CALL_BYTES - size));
  }
  return files;
}

// A green receipt has two signatures. The runner saw this immutable target,
// and the authority recorded the result under an unrevoked execute grant.
async function passing(
  s: Pick<CIService, 'authority' | 'backend' | 'now'>,
  rule: RepoCI,
  check: Check,
  tenant: string,
  point: string,
  revision: string,
  base: string
) {
  const policy = s.authority.policy(tenant).version;
  const receipt = await load<Receipt>(
    s.backend,
    prefix(rule, tenant, policy, check) + 'pass/' + point
  );
  if (receipt === undefined) return;
  const { target, observation, id } = receipt;
  const verified = verifyCheckEvidence(observation, {
    ...target,
    revision,
    base,
    runner: rule.worker,
    kind: 'attestation',
    now: s.now() + CLOCK_SKEW_MS,
  });
  if (
    (point !== base && target.checkpoint !== point) ||
    verified.kind === 'rejected' ||
    verified.status !== 'pass'
  )
    return;
  const rec = await s.authority.evidence(tenant, id);
  if (
    rec?.repo === rule.repo &&
    rec.view === rule.view &&
    rec.revision === revision &&
    rec.policyVersion === policy &&
    rec.requestedBy.subject === rule.worker &&
    rec.check?.name === 'post-land/' + check.name &&
    rec.check.outcome === 'pass' &&
    (await s.authority.evidenceActive(rec))
  )
    return id;
  return undefined;
}

export async function releaseChecks(
  s: Pick<CIService, 'ci' | 'authority' | 'backend' | 'now'>,
  head: ServiceHeadRecord
) {
  const rule = s.ci?.repositories.find(
    (r) => r.repo === head.repo && r.view === head.view
  );
  if (rule === undefined) return [];
  return Promise.all(
    rule.checks.map(async (check) => ({
      name: 'post-land/' + check.name,
      id: await passing(
        s,
        rule,
        check,
        head.tenant,
        head.id,
        head.revision,
        head.id
      ),
    }))
  );
}

// The storage callback runs after the workspace has authorized every path
// and resolved the checkpoint, and never on an already committed retry.
export async function beforeLand(
  s: CIService,
  auth: Authorization,
  workspace: string,
  input: unknown
) {
  const rule = s.ci?.repositories.find((r) => r.repo === auth.repo);
  if (rule === undefined || rule.beforeLand.length === 0) return;
  const { checkpoint: ref } = parseInput('land', input) as LandInput;
  let seq = typeof ref === 'number' ? ref : 1;
  let cp = await checkpoint(s.backend, auth, { workspace, seq });
  if (cp.base.view !== rule.view) return;
  while (typeof ref === 'string' && cp.name !== ref)
    cp = await checkpoint(s.backend, auth, { workspace, seq: ++seq });
  if (!cp.changes.some((c) => reaches(rule.beforeLand, [], c.path))) return;
  for (const check of rule.checks) {
    if (
      !(await passing(
        s,
        rule,
        check,
        auth.tenant,
        cp.id,
        cp.revision,
        cp.base.head
      ))
    )
      throw new AuthorityError(
        'requirements_unmet',
        'Missing preflight check ' + check.name
      );
  }
}

// One TenantObject serializes claim and report mutations. No lock is held
// during execution or by the normal landing and release paths.
export async function ciStep(
  s: CIService,
  a: Access,
  request: CIRequest
): Promise<CIResult> {
  const { authority, backend, published } = s;
  const { tenant, repo, subject } = a.execute;
  const org = s.ci;
  const rule = org?.repositories.find(
    (r) => r.repo === repo && r.worker === subject
  );
  const check = rule?.checks.find((c) => c.name === request.check);
  if (org === undefined || rule === undefined || check === undefined)
    throw new WorkspaceError('not_found', 'Unknown CI check');
  const { view, reviewer } = rule;
  const policy = authority.policy(tenant).version;
  const root = prefix(rule, tenant, policy, check);
  const tip = await authority.head(tenant, repo, view);
  if (tip === null || (await s.migrator.served(tenant, repo)) === null)
    throw new WorkspaceError('wrong_state', 'No published head');
  const pre = request.preflight;
  if (pre !== undefined) {
    const { access } = await published.get(a.read, pre.workspace);
    if (!access.paths.includes('**') || access.except.length > 0)
      throw new WorkspaceError('scope_denied', 'Share the checkpoint with CI');
  }
  const candidate =
    pre !== undefined ? await checkpoint(backend, a.read, pre) : undefined;
  if (
    candidate !== undefined &&
    (candidate.base.head !== tip.id || candidate.base.view !== view)
  )
    throw new WorkspaceError('stale_base', 'Preflight base moved');
  const key = root + (candidate?.id ?? 'cursor');
  const p = (await load<Progress>(backend, key)) ?? { attempt: 0, undo: [] };
  const bkey = 'runner/' + tenant + '/ci-budget';
  const budget = (await load<Budget>(backend, bkey)) ?? {
    active: [],
    reverts: [],
  };
  const now = s.now();
  budget.active = budget.active.filter((l) => l.until > now && l.key !== key);
  budget.reverts = budget.reverts.filter((l) => l.at > now - 3600000);
  const saveBudget = () => backend.put(bkey, encodeRecord(budget));
  const save = async (result: CIResult) => {
    await authority.recheck(a.execute);
    await authority.recheck(a.read);
    if (authority.policy(tenant).version !== policy)
      throw new WorkspaceError('stale_result', 'CI policy changed');
    await backend.put(key, encodeRecord(p));
    if (p.lease === undefined) await saveBudget();
    return result;
  };
  const alert = (
    reason: string,
    version: number,
    workspace?: string
  ): Alert => ({
    kind: 'escalated',
    reason,
    reviewer,
    version,
    ...(workspace ? { workspace } : {}),
  });
  const block = (event: Alert) => {
    p.blocked = { at: p.search?.tested ?? event.version, alert: event };
    delete p.search;
    delete p.repair;
    delete p.failed;
    delete p.lease;
    p.attempt = 0;
    return save(event);
  };

  if (request.action === 'report') {
    const lease = p.lease;
    const stale = () =>
      new WorkspaceError(
        'stale_result',
        'Missing, expired or superseded CI attempt'
      );
    if (lease === undefined || lease.until <= now) throw stale();
    const { target, version, phase } = lease;
    // Give the signed timestamps one clock-skew window. The lease above
    // still expires strictly on Hub's clock.
    const verdict = verifyCheckEvidence(request.evidence, {
      ...target,
      kind: 'attestation',
      now: now + CLOCK_SKEW_MS,
    });
    if (
      verdict.kind !== 'attestation' ||
      (verdict.status !== 'pass' && verdict.status !== 'fail')
    )
      throw stale();
    const observation = request.evidence as CheckEvidence;
    if (
      observation.startedAt < lease.issued - CLOCK_SKEW_MS ||
      observation.expiresAt > observation.finishedAt + 7 * 86400000
    )
      throw stale();
    const head = await authority.headAt(tenant, repo, view, version);
    if (head === null || head.id !== target.base) throw invalidRecord();
    const rec = await authority.recordCheck(
      a.execute,
      {
        view,
        base: candidate?.base.head ?? head.previous,
        revision: target.revision,
        paths: candidate?.changes.map((c) => c.path) ?? head.paths,
      },
      { name: 'post-land/' + check.name, outcome: verdict.status }
    );
    const receipt: Receipt = { target, observation, id: rec.id };
    await backend.put(root + 'result/' + rec.id, encodeRecord(receipt));
    delete p.lease;
    const passed = verdict.status === 'pass';
    if (!passed && p.failed === undefined) {
      p.failed = version;
      return save({ kind: 'retry', version });
    }
    p.attempt = 0;
    if (passed && p.failed !== undefined) return block(alert('flaky', version));
    delete p.failed;
    if (phase === 'bisect') {
      if (p.search === undefined) throw invalidRecord();
      if (passed) p.search.good = version;
      else p.search.bad = version;
      p.search.steps++;
    } else if (passed) {
      if (candidate === undefined && head.revision !== target.revision)
        throw invalidRecord();
      await backend.put(
        root + 'pass/' + (candidate?.id ?? head.id),
        encodeRecord(receipt)
      );
      p.green = { version, from: lease.from };
      p.undo = [];
      delete p.search;
    } else if (p.search !== undefined) {
      p.search.tested = version;
    } else if (
      candidate !== undefined ||
      p.green === undefined ||
      p.green.version >= version
    ) {
      return block(
        alert(
          candidate !== undefined ? 'preflight_failed' : 'no_green_base',
          version
        )
      );
    } else
      p.search = {
        good: p.green.version,
        bad: version,
        steps: 0,
        tested: version,
      };
    return save({ kind: passed ? 'passed' : 'failed', version });
  }

  if (p.blocked !== undefined) {
    if (p.blocked.at === tip.version) return p.blocked.alert;
    delete p.blocked;
  }
  if (p.lease !== undefined && p.lease.until > now)
    return { kind: 'busy', version: p.lease.version };
  // A later landing may have fixed the failure during the search. Check
  // the new batch before preparing an inverse, keeping the bisect boundary.
  const probing = p.search !== undefined && p.search.bad > p.search.good + 1;
  if (p.runtime !== request.runtime && p.repair === undefined) {
    if (
      p.search !== undefined ||
      p.failed !== undefined ||
      p.lease !== undefined
    )
      return block(alert('runtime_changed', tip.version));
    if (p.green?.version !== tip.version) delete p.green;
    p.undo = [];
    p.runtime = request.runtime;
  }
  if (
    p.search !== undefined &&
    !probing &&
    (p.repair !== undefined || p.search.tested === tip.version)
  ) {
    p.repair ??= { version: p.search.bad, tip: tip.version };
    await save({ kind: 'busy', version: p.search.bad });
    const outcome = await repair(s, a, rule, p.repair, async (head) => {
      if (budget.reverts.some((r) => r.head === head)) return true;
      if (budget.reverts.length >= org.revertsPerHour) return false;
      budget.reverts.push({ head, at: s.now() });
      await saveBudget();
      return true;
    });
    if (outcome.kind === 'escalated') return block(outcome);
    p.undo.push({ version: outcome.version, revert: outcome.revert });
    delete p.search;
    delete p.repair;
    return save(outcome);
  }
  if (probing && p.search !== undefined && p.search.steps >= rule.bisectSteps)
    return block(alert('bisect_limit', p.search.bad));
  if (
    p.search === undefined &&
    p.green?.version === tip.version &&
    (await passing(
      s,
      rule,
      check,
      tenant,
      candidate?.id ?? tip.id,
      candidate?.revision ?? tip.revision,
      tip.id
    ))
  )
    return { kind: 'idle', version: tip.version };
  if (budget.active.length >= org.concurrency)
    return alert('concurrency_limit', tip.version);
  const version =
    p.lease?.version ??
    p.failed ??
    (probing && p.search !== undefined
      ? Math.floor((p.search.good + p.search.bad) / 2)
      : tip.version);
  if (p.attempt >= (p.failed === undefined ? 3 : 4))
    return block(alert('runner_lost', version));
  const head = await authority.headAt(tenant, repo, view, version);
  if (head === null) throw invalidRecord();
  const phase =
    candidate !== undefined ? 'preflight' : probing ? 'bisect' : 'batch';
  // Renew a revoked or expired pass against the same batch, including
  // changes before its last landing.
  const from =
    candidate !== undefined
      ? version
      : p.green?.version === version
        ? p.green.from
        : (p.green?.version ?? Math.max(0, version - 1));
  let cp: CheckpointRecord;
  let files: Job['files'];
  try {
    cp =
      candidate ?? (await trialCheckpoint(s, a, head, probing ? p.undo : []));
    files = await inputs(s, a.read, cp, check, from);
  } catch (error) {
    if (
      error instanceof WorkspaceError &&
      ['too_large', 'not_found', 'stale_write', 'stale_precondition'].includes(
        error.code
      )
    )
      return block(alert('inputs_unavailable', version));
    throw error;
  }
  const nonce = crypto.randomUUID();
  const target = ciTarget(
    {
      checkpoint: cp.id,
      revision: cp.revision,
      base: cp.base.head,
      runner: subject,
      attempt: ++p.attempt,
    },
    request.runtime,
    nonce,
    check.args,
    files
  );
  const issued = s.now();
  const until = issued + rule.leaseMs;
  p.lease = { issued, until, target, version, phase, from };
  budget.active.push({ key, until });
  await saveBudget();
  return save({
    kind: 'run',
    workspace: cp.workspace,
    seq: cp.journal.seq,
    phase,
    version,
    nonce,
    target,
    until,
    args: check.args,
    files,
  });
}
