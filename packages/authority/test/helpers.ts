import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type Action,
  type AdvanceInput,
  Authority,
  AuthorityError,
  type AuthorityErrorCode,
  type Authorization,
  type Candidate,
  type CheckResult,
  type Grant,
  type IssueRequest,
  KeyCustody,
  type LandingRule,
  type LandInput,
  LocalRootKey,
  type PolicyBody,
  type PrincipalKind,
  proveAction,
  proveChangePolicy,
  proveIssue,
  proveRevoke,
  type RevokeTarget,
  type Scope,
  type ServiceSigner,
} from '../src';

await ready();

export const TENANT = 'acme';
export const START: number = Date.UTC(2026, 10, 6, 9, 0, 0);
export const MINUTE = 60_000;
export const HOUR: number = 60 * MINUTE;
export const MAIN_RULE: LandingRule = {
  repo: 'app',
  view: 'main',
  approvals: 2,
  checks: ['test'],
};

export class Clock {
  #now: number;
  constructor(start: number = START) {
    this.#now = start;
  }
  now: () => number = (): number => this.#now;
  advance(ms: number): void {
    this.#now += ms;
  }
}

export type Durable = MemoryBackend | FileBackend;

export interface World {
  readonly clock: Clock;
  readonly service: Identity;
  readonly backend: Durable;
  readonly authority: Authority;
  readonly root: LocalRootKey;
  readonly rootBytes: Uint8Array;
  readonly custody: KeyCustody;
  reopen(backend?: Durable): Promise<World>;
}

export const seeded = (n: number): Identity =>
  Identity.fromSeed(new Uint8Array(32).fill(n));

export async function world(
  opts: {
    backend?: Durable;
    clock?: Clock;
    service?: Identity;
    signer?: ServiceSigner;
    rootBytes?: Uint8Array;
    nonceCapacity?: number;
  } = {}
): Promise<World> {
  const clock = opts.clock ?? new Clock();
  const service = opts.service ?? Identity.create();
  const backend = opts.backend ?? new MemoryBackend();
  const rootBytes =
    opts.rootBytes ?? crypto.getRandomValues(new Uint8Array(32));
  const root = LocalRootKey.fromBytes(rootBytes);
  const authority = await Authority.open({
    backend,
    signer: opts.signer ?? service,
    now: clock.now,
    ...(opts.nonceCapacity === undefined
      ? {}
      : { nonceCapacity: opts.nonceCapacity }),
  });
  return {
    clock,
    service,
    backend,
    authority,
    root,
    rootBytes,
    custody: new KeyCustody({ authority, backend, root }),
    reopen: (next?: Durable) =>
      world({ ...opts, backend: next ?? backend, clock, service, rootBytes }),
  };
}

export async function another(
  w: World,
  opts: { backend?: Durable; signer?: ServiceSigner; now?: () => number } = {}
): Promise<World> {
  const backend = opts.backend ?? w.backend;
  const now = opts.now ?? w.clock.now;
  const clock =
    opts.now === undefined ? w.clock : Object.assign(new Clock(now()), { now });
  const authority = await Authority.open({
    backend,
    signer: opts.signer ?? w.service,
    now,
  });
  return {
    ...w,
    clock,
    backend,
    authority,
    custody: new KeyCustody({ authority, backend, root: w.root }),
  };
}

export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'thaddeus-authority-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const fileBackend = (dir: string): FileBackend => new FileBackend(dir);

export const grant = (
  scopes: readonly Scope[],
  paths: readonly string[] = ['**'],
  repo = 'app',
  except?: readonly string[]
): Grant => ({
  repo,
  scopes: [...scopes],
  paths: [...paths],
  ...(except === undefined ? {} : { except: [...except] }),
});

export const act = (
  scope: Scope,
  paths: readonly string[] = ['src/a.ts'],
  repo = 'app',
  tenant: string = TENANT,
  except?: readonly string[]
): Action => ({
  scope,
  tenant,
  repo,
  paths: [...paths],
  ...(except === undefined ? {} : { except: [...except] }),
});

export const member = (
  who: Identity,
  kind: PrincipalKind,
  grants: Grant[]
): { subject: string; kind: PrincipalKind; grants: Grant[] } => ({
  subject: who.did,
  kind,
  grants,
});

export const policy = (
  admins: Identity[],
  members: ReturnType<typeof member>[]
): PolicyBody => ({ admins: admins.map((a) => a.did), members });

export async function issue(
  w: Pick<World, 'authority' | 'clock'>,
  principal: Identity,
  opts: {
    readonly tenant?: string;
    readonly subject?: string;
    readonly kind: PrincipalKind;
    readonly grants: readonly Grant[];
    readonly ttlMs?: number;
  }
): Promise<string> {
  const full: IssueRequest = {
    service: w.authority.did,
    tenant: opts.tenant ?? TENANT,
    principal: principal.did,
    subject: opts.subject ?? principal.did,
    kind: opts.kind,
    grants: [...opts.grants],
    ...(opts.ttlMs === undefined ? {} : { ttlMs: opts.ttlMs }),
  };
  return (
    await w.authority.issue(
      full,
      proveIssue(principal, full, { now: w.clock.now() })
    )
  ).token;
}

export const use = (
  w: Pick<World, 'authority' | 'clock'>,
  holder: Identity,
  token: string,
  action: Action
): Promise<Authorization> =>
  w.authority.authorize(
    token,
    action,
    proveAction(holder, token, action, { now: w.clock.now() })
  );

export const revoke = (
  w: Pick<World, 'authority' | 'clock'>,
  tenant: string,
  actor: Identity,
  target: RevokeTarget
): Promise<void> => {
  const req = { service: w.authority.did, tenant, actor: actor.did, target };
  return w.authority.revoke(
    req,
    proveRevoke(actor, req, { now: w.clock.now() })
  );
};

export const changePolicy = (
  w: Pick<World, 'authority' | 'clock'>,
  tenant: string,
  admin: Identity,
  expectedVersion: number,
  body: PolicyBody
): Promise<unknown> => {
  const ch = {
    service: w.authority.did,
    tenant,
    admin: admin.did,
    expectedVersion,
    policy: body,
  };
  return w.authority.changePolicy(
    ch,
    proveChangePolicy(admin, ch, { now: w.clock.now() })
  );
};

export const advInput = (
  revision = 'rev-1',
  expectedVersion: number | null = null,
  changedPaths: string[] = ['src/a.ts'],
  extra: Partial<AdvanceInput> = {}
): AdvanceInput => ({
  view: 'main',
  expectedVersion,
  revision,
  changedPaths,
  ...extra,
});

export const landInput = (
  input: Partial<LandInput> & { readonly attempt: string }
): LandInput => ({
  view: 'main',
  base: null,
  revision: 'rev-1',
  changedPaths: ['src/a.ts'],
  ...input,
});

export const candidate = (
  base: string | null,
  revision = 'rev-1',
  paths: string[] = ['src/a.ts'],
  view = 'main'
): Candidate => ({ view, base, revision, paths });

export async function refused(
  p: Promise<unknown> | (() => unknown),
  code: AuthorityErrorCode
): Promise<AuthorityError> {
  let caught: unknown;
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(AuthorityError);
  expect((caught as AuthorityError).code).toBe(code);
  return caught as AuthorityError;
}

export async function rejectsWith(
  p: Promise<unknown>,
  snippet: string
): Promise<void> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain(snippet);
}

export async function settle<T>(
  promises: Promise<T>[]
): Promise<{ won: T[]; lost: string[] }> {
  const won: T[] = [];
  const lost: string[] = [];
  for (const r of await Promise.allSettled(promises)) {
    if (r.status === 'fulfilled') won.push(r.value);
    else lost.push((r.reason as AuthorityError).code);
  }
  return { won, lost };
}

export function gate(): { wait: Promise<void>; open: () => void } {
  let open = (): void => {};
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

export function pausing(service: Identity): {
  signer: ServiceSigner;
  signing: () => Promise<void>;
  release: () => void;
} {
  let entered = gate();
  let released = gate();
  return {
    signer: {
      did: service.did,
      sign: async (msg: Uint8Array): Promise<Uint8Array> => {
        entered.open();
        await released.wait;
        return service.sign(msg);
      },
    } satisfies ServiceSigner,
    signing: (): Promise<void> => entered.wait,
    release: (): void => {
      released.open();
      released = { wait: Promise.resolve(), open: () => {} };
      entered = { wait: Promise.resolve(), open: () => {} };
    },
  };
}

export function holdBackend(
  backend: Durable,
  prop: 'get' | 'getVersioned' | 'putIf' | 'putIfAbsent',
  prefix: string,
  timing: 'before' | 'after' = 'before'
): { backend: Durable; entered: Promise<void>; release: () => void } {
  const entered = gate();
  const released = gate();
  let paused = false;
  const wrapped = new Proxy(backend, {
    get(target, key) {
      const fn = Reflect.get(target, key, target) as unknown;
      if (typeof fn !== 'function') return fn;
      const call = (...a: unknown[]) =>
        (fn as (...x: unknown[]) => unknown).apply(target, a);
      if (key !== prop) return call;
      return async (...a: unknown[]) => {
        const hit = !paused && String(a[0]).startsWith(prefix);
        if (hit && timing === 'before') {
          paused = true;
          entered.open();
          await released.wait;
        }
        const res = await call(...a);
        if (hit && timing === 'after') {
          paused = true;
          entered.open();
          await released.wait;
        }
        return res;
      };
    },
  });
  return { backend: wrapped, entered: entered.wait, release: released.open };
}

export class FaultyBackend extends MemoryBackend {
  fault?: { prefix: string; when: 'before' | 'after' };
  arm(prefix: string, when: 'before' | 'after' = 'after'): void {
    this.fault = { prefix, when };
  }
  override async putIfAbsent(key: string, data: Uint8Array): Promise<boolean> {
    const f = this.fault;
    if (f === undefined || !key.startsWith(f.prefix))
      return super.putIfAbsent(key, data);
    this.fault = undefined;
    if (f.when === 'after') await super.putIfAbsent(key, data);
    throw new Error('connection lost');
  }
}

export function kmsSigner(): { signer: ServiceSigner; lengths: number[] } {
  const key = Identity.create();
  const lengths: number[] = [];
  const signer: ServiceSigner = {
    did: key.did,
    sign: (data) => {
      lengths.push(data.length);
      if (data.length > 4096) throw new Error('KMS: message over 4096 bytes');
      return key.sign(data);
    },
  };
  return { signer, lengths };
}

export interface Landing {
  w: World;
  admin: Identity;
  integrator: Identity;
  integrator2: Identity;
  alice: Identity;
  bob: Identity;
  docs: Identity;
  lead: Identity;
  runner: Identity;
  tokens: Map<string, string>;
  body: (rules?: readonly LandingRule[]) => PolicyBody;
  authorize: (
    who: Identity,
    scope: 'integrate' | 'review' | 'execute',
    paths?: string[]
  ) => Promise<Authorization>;
  authOn: (
    on: World,
    who: Identity,
    scope?: 'integrate' | 'review' | 'execute',
    paths?: string[]
  ) => Promise<Authorization>;
  approve: (who: Identity, c: Candidate) => ReturnType<Authority['approve']>;
  check: (
    c: Candidate,
    res?: CheckResult
  ) => ReturnType<Authority['recordCheck']>;
  evidence: (c: Candidate) => Promise<string[]>;
  land: (
    input: Partial<LandInput> & { readonly attempt: string },
    who?: Identity
  ) => ReturnType<Authority['land']>;
  landOn: (
    on: World,
    input: Partial<LandInput> & { readonly attempt: string },
    who?: Identity
  ) => ReturnType<Authority['land']>;
}

export async function landingWorld(
  opts: { backend?: Durable; rules?: readonly LandingRule[] } = {}
): Promise<Landing> {
  const w = await world(
    opts.backend === undefined ? {} : { backend: opts.backend }
  );
  const ids = Array.from({ length: 8 }, () => Identity.create());
  const [admin, integrator, integrator2, alice, bob, docs, lead, runner] =
    ids as [
      Identity,
      Identity,
      Identity,
      Identity,
      Identity,
      Identity,
      Identity,
      Identity,
    ];
  const members = [
    member(integrator, 'worker', [grant(['integrate'])]),
    member(integrator2, 'worker', [grant(['integrate'])]),
    member(alice, 'human', [grant(['review'])]),
    member(bob, 'human', [grant(['review'])]),
    member(docs, 'human', [grant(['review'], ['docs/**'])]),
    member(lead, 'human', [grant(['integrate', 'review'])]),
    member(runner, 'worker', [grant(['execute'])]),
  ];
  const body = (rules: readonly LandingRule[] = opts.rules ?? [MAIN_RULE]) => ({
    ...policy([admin], members),
    landing: rules,
  });
  await w.authority.createTenant(TENANT, body());
  const tokens = new Map<string, string>();
  for (const [i, m] of members.entries()) {
    tokens.set(
      m.subject,
      await issue(w, ids[i + 1], { kind: m.kind, grants: m.grants })
    );
  }
  const authOn = (
    on: World,
    who: Identity,
    scope: 'integrate' | 'review' | 'execute' = 'integrate',
    paths: string[] = ['**']
  ) => use(on, who, tokens.get(who.did) ?? '', act(scope, paths));
  const authorize = (
    who: Identity,
    scope: 'integrate' | 'review' | 'execute',
    paths: string[] = ['**']
  ) => authOn(w, who, scope, paths);
  const approve = async (who: Identity, c: Candidate) =>
    w.authority.approve(await authorize(who, 'review'), c);
  const check = async (
    c: Candidate,
    res: CheckResult = { name: 'test', outcome: 'pass' }
  ) => w.authority.recordCheck(await authorize(runner, 'execute'), c, res);
  return {
    w,
    admin,
    integrator,
    integrator2,
    alice,
    bob,
    docs,
    lead,
    runner,
    tokens,
    body,
    authorize,
    authOn,
    approve,
    check,
    evidence: async (c: Candidate) => [
      (await approve(alice, c)).id,
      (await approve(bob, c)).id,
      (await check(c)).id,
    ],
    land: async (
      input: Partial<LandInput> & { readonly attempt: string },
      who = integrator
    ) => w.authority.land(await authorize(who, 'integrate'), landInput(input)),
    landOn: async (
      on: World,
      input: Partial<LandInput> & { readonly attempt: string },
      who = integrator
    ) => on.authority.land(await authOn(on, who), landInput(input)),
  };
}

export const authorizeOn = (
  l: Landing,
  on: World,
  who: Identity,
  scope: 'integrate' | 'review' | 'execute' = 'integrate',
  paths: string[] = ['**']
): Promise<Authorization> => l.authOn(on, who, scope, paths);

const FIXTURE = join(import.meta.dir, 'fixtures', 'process.ts');

export function runFixture(
  ...args: string[]
): Bun.SyncSubprocess<'pipe', 'pipe'> {
  const res = Bun.spawnSync(['bun', FIXTURE, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(res.stderr.toString()).toBe('');
  return res;
}

export async function waitForFile(file: string): Promise<void> {
  for (let i = 0; !existsSync(file); i++) {
    if (i > 3000) throw new Error(`${file} did not appear within 30 s`);
    await Bun.sleep(10);
  }
}

export async function spawnFixture<T = unknown>(
  env: Record<string, string>,
  ...args: string[]
): Promise<T> {
  const child = Bun.spawn(['bun', FIXTURE, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  expect(err).toBe('');
  return JSON.parse(out) as T;
}

export const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
export const text = (d: Uint8Array): string => new TextDecoder().decode(d);
export { Identity };
