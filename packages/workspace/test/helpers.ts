import {
  Authority,
  AuthorityError,
  type Authorization,
  type Grant,
  KeyCustody,
  LocalRootKey,
  proveAction,
  proveIssue,
  type Scope,
} from '@thaddeus.run/authority';
import { Client } from '@thaddeus.run/client';
import type { Analyzer } from '@thaddeus.run/graph';
import { Identity, ready } from '@thaddeus.run/identity';
import {
  MigrationError,
  Migrator,
  PATCH_FILES,
  Source,
  transfer,
} from '@thaddeus.run/migrate';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import { address } from '@thaddeus.run/store';
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type FileEdit,
  type FilePatchRequest,
  servedBy,
  whileServedBy,
  WorkspaceError,
  WorkspaceRefusal,
  Workspaces,
  type WorkspacesOptions,
} from '../src';

await ready();

export const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
export const text = (d: Uint8Array | null | undefined): string =>
  new TextDecoder().decode(d ?? new Uint8Array());
export const id = (s: string): string => address(bytes(s));

export const DUMMY_READ: {
  proof: { timestamp: number; nonce: string; signature: string };
} = { proof: { timestamp: 0, nonce: 'unused', signature: '' } };

export const put = (
  path: string,
  body: string | Uint8Array,
  expectId?: string | null
): FileEdit => ({
  kind: 'write',
  path,
  bytes: typeof body === 'string' ? bytes(body) : body,
  ...(expectId === undefined ? {} : { expect: expectId }),
});

export const del = (path: string, expectId?: string): FileEdit => ({
  kind: 'delete',
  path,
  ...(expectId === undefined ? {} : { expect: expectId }),
});

export const fp = (
  path: string,
  find: string,
  replace: string,
  opts: { all?: boolean; expect?: string } = {}
): FilePatchRequest => ({
  path,
  ...(opts.expect === undefined ? {} : { expect: opts.expect }),
  edits: [{ find, replace, ...(opts.all === true ? { all: true } : {}) }],
});

export class Clock {
  #now: number = Date.now();
  now: () => number = (): number => this.#now;
  advance(ms: number): void {
    this.#now += ms;
  }
}

export class WallClock extends Clock {
  override now: () => number = (): number => Date.now();
}

export type TestBackend = MemoryBackend | FileBackend;

export interface BackendHooks {
  get?: (
    key: string,
    next: () => Promise<Uint8Array | undefined>
  ) => Promise<Uint8Array | undefined>;
  put?: (
    key: string,
    value: Uint8Array,
    next: () => Promise<void>
  ) => Promise<void>;
  putIfAbsent?: (
    key: string,
    value: Uint8Array,
    next: () => Promise<boolean>
  ) => Promise<boolean>;
  delete?: (key: string, next: () => Promise<void>) => Promise<void>;
}

/** Intercepts selected backend methods for fault and race injection. */
export function interceptBackend<T extends TestBackend>(
  inner: T,
  hooks: BackendHooks
): T {
  return new Proxy(inner, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = (...args: unknown[]) =>
        (value as (...a: unknown[]) => unknown).apply(target, args);
      if (prop === 'get' && hooks.get !== undefined) {
        const h = hooks.get;
        return (k: string) =>
          h(k, () => call(k) as Promise<Uint8Array | undefined>);
      }
      if (prop === 'put' && hooks.put !== undefined) {
        const h = hooks.put;
        return (k: string, v: Uint8Array) =>
          h(k, v, () => call(k, v) as Promise<void>);
      }
      if (prop === 'putIfAbsent' && hooks.putIfAbsent !== undefined) {
        const h = hooks.putIfAbsent;
        return (k: string, v: Uint8Array) =>
          h(k, v, () => call(k, v) as Promise<boolean>);
      }
      if (prop === 'delete' && hooks.delete !== undefined) {
        const h = hooks.delete;
        return (k: string) => h(k, () => call(k) as Promise<void>);
      }
      return call;
    },
  });
}

export interface Service {
  readonly clock: Clock;
  readonly identity: Identity;
  readonly backend: TestBackend;
  readonly rootBytes: Uint8Array;
  readonly authority: Authority;
  readonly custody: KeyCustody;
  readonly migrator: Migrator;
  readonly workspaces: Workspaces;
  reopen(over?: TestBackend): Promise<Service>;
}

export async function service(
  opts: {
    workers?: WorkspacesOptions['workers'];
    backend?: TestBackend;
    clock?: Clock;
    identity?: Identity;
    rootBytes?: Uint8Array;
    pageInspect?: number;
    // Builds the analyzer `graph` uses, once per service, so a reopened
    // service starts with nothing parsed, as a restarted process does.
    analyzer?: () => Analyzer;
    graph?: Pick<
      WorkspacesOptions,
      'graphLimits' | 'graphEntries' | 'cachedGraphs' | 'cachedWorkspaces'
    >;
  } = {}
): Promise<Service> {
  const clock = opts.clock ?? new Clock();
  const identity = opts.identity ?? Identity.create();
  const backend = opts.backend ?? new MemoryBackend();
  const rootBytes =
    opts.rootBytes ?? crypto.getRandomValues(new Uint8Array(32));
  const authority = await Authority.open({
    backend,
    signer: identity,
    now: clock.now,
  });
  const custody = new KeyCustody({
    authority,
    backend,
    root: LocalRootKey.fromBytes(rootBytes),
  });
  const migrator = new Migrator({
    authority,
    custody,
    backend,
    now: clock.now,
  });
  const workspaces = new Workspaces({
    authority,
    custody,
    backend,
    served: servedBy(migrator),
    workers: opts.workers,
    whileServed: whileServedBy(migrator),
    now: clock.now,
    ...(opts.pageInspect === undefined
      ? {}
      : { pageInspect: opts.pageInspect }),
    ...(opts.analyzer === undefined ? {} : { analyzer: opts.analyzer() }),
    ...opts.graph,
  });
  return {
    clock,
    identity,
    backend,
    rootBytes,
    authority,
    custody,
    migrator,
    workspaces,
    reopen: (over) =>
      service({
        ...opts,
        backend: over ?? backend,
        clock,
        identity,
        rootBytes,
      }),
  };
}

export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'thaddeus-workspace-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function publish(
  owner: Identity,
  name: string,
  versions: readonly Record<string, string | null>[],
  maxBytes?: number
) {
  const keyless = createServer({
    backend: new MemoryBackend(),
    ...(maxBytes === undefined
      ? {}
      : { maxRequestBodyBytes: maxBytes, maxPageResponseBytes: maxBytes }),
  });
  const url = 'http://keyless.test';
  const fetchImpl = keyless.fetch.bind(keyless);
  const client = new Client(url, owner, fetchImpl);
  await client.createRepo(name);
  const { repo } = await client.clone(name, new MemoryBackend());
  let n = 0;
  for (const files of versions) {
    const view = `work/${n++}`;
    repo.log.fork(view, 'main');
    for (const [p, body] of Object.entries(files)) {
      if (body === null) await repo.log.remove(view, p, owner);
      else await repo.log.write(view, p, bytes(body), owner);
    }
    const heads = [...repo.log.heads(view)];
    await client.push(name, repo, heads, []);
    expect((await client.land(name, repo, heads, 'main')).landed).toBe(true);
    await client.pull(name, repo, new MemoryBackend(), 'main');
  }
  return { url, fetch: fetchImpl };
}

export const VERSIONS: readonly Record<string, string | null>[] = [
  {
    'README.md': 'hello readme\n',
    'docs/guide.md': 'guide one\n',
    'src/main.rs': 'fn main() {}\n',
  },
  { 'src/main.rs': 'fn main() { run() }\n', 'src/lib.rs': 'pub fn run() {}\n' },
  {
    'README.md': null,
    'docs/guide.md': 'guide two\n',
    'src/main.rs': 'fn main() { run(); }\n',
    'src/util.rs': 'pub fn util() {}\n',
  },
];

export const HEAD_FILES: Readonly<Record<string, string>> = {
  'docs/guide.md': 'guide two\n',
  'src/lib.rs': 'pub fn run() {}\n',
  'src/main.rs': 'fn main() { run(); }\n',
  'src/util.rs': 'pub fn util() {}\n',
};

export interface Member {
  readonly who: Identity;
  readonly kind?: 'human' | 'agent' | 'worker';
  readonly grants: readonly Grant[];
}

export const everything = (repo = 'web'): Grant[] => [
  { repo, scopes: ['read', 'edit', 'integrate'], paths: ['**'] },
];
export const editor = (paths: string[] = ['**'], repo = 'web'): Grant[] => [
  { repo, scopes: ['read', 'edit'], paths },
];

export interface Migrated {
  readonly owner: Identity;
  rollback(on?: Service): Promise<void>;
  again(on?: Service): Promise<void>;
}

/** Publishes and migrates a tenant's `web` into `s` and cuts it over. */
export async function migrated(
  s: Service,
  members: readonly Member[] = [],
  versions: readonly Record<string, string | null>[] = VERSIONS,
  maxBytes?: number,
  tenant = 'acme'
): Promise<Migrated> {
  const owner = Identity.create();
  const keyless = await publish(owner, `${tenant}/web`, versions, maxBytes);
  await s.authority.createTenant(tenant, {
    admins: [owner.did],
    members: [
      { subject: owner.did, kind: 'human', grants: everything() },
      ...members.map((m) => ({
        subject: m.who.did,
        kind: m.kind ?? ('agent' as const),
        grants: [...m.grants],
      })),
    ],
  });
  const moveIn = async (on: Service): Promise<void> => {
    const src = await Source.read(
      new Client(keyless.url, owner, keyless.fetch),
      `${tenant}/web`,
      { server: keyless.url }
    );
    const consent = src.consent(owner, {
      service: on.authority.did,
      tenant,
      repo: 'web',
    });
    const ed = await authorize(on, owner, 'edit', { kind: 'human', tenant });
    const rd = await authorize(on, owner, 'read', { kind: 'human', tenant });
    const ig = await authorize(on, owner, 'integrate', {
      kind: 'human',
      tenant,
    });
    await on.migrator.begin(ed, consent, src.evidence);
    await transfer(src, owner, on.migrator, ed, consent);
    while (!(await on.migrator.patches(rd, ed, PATCH_FILES)).done) {
      /* drain */
    }
    await on.migrator.verify(rd);
    await on.migrator.cutover(ig, await src.latest());
  };
  await moveIn(s);
  return {
    owner,
    rollback: async (on = s) => {
      await on.migrator.rollback(
        await authorize(on, owner, 'integrate', { kind: 'human', tenant })
      );
    },
    again: (on = s) => moveIn(on),
  };
}

export async function authorize(
  s: Service,
  who: Identity,
  scope: Scope,
  opts: {
    paths?: string[];
    except?: string[];
    kind?: 'human' | 'agent' | 'worker';
    via?: Identity;
    repo?: string;
    tenant?: string;
    token?: string;
  } = {}
): Promise<Authorization> {
  const repo = opts.repo ?? 'web';
  const paths = opts.paths ?? ['**'];
  const ex = opts.except === undefined ? {} : { except: opts.except };
  const token =
    opts.token ??
    (await session(s, who, {
      tenant: opts.tenant,
      ...(opts.kind === undefined ? {} : { kind: opts.kind }),
      ...(opts.via === undefined ? {} : { via: opts.via }),
      grants: [{ repo, scopes: [scope], paths, ...ex }],
    }));
  const action = { scope, tenant: opts.tenant ?? 'acme', repo, paths, ...ex };
  return s.authority.authorize(
    token,
    action,
    proveAction(who, token, action, { now: s.clock.now() })
  );
}

export async function session(
  s: Service,
  who: Identity,
  opts: {
    grants: readonly Grant[];
    tenant?: string;
    kind?: 'human' | 'agent' | 'worker';
    via?: Identity;
    ttlMs?: number;
  }
): Promise<string> {
  const principal = opts.via ?? who;
  const req = {
    service: s.authority.did,
    tenant: opts.tenant ?? 'acme',
    principal: principal.did,
    subject: who.did,
    kind: opts.kind ?? ('agent' as const),
    grants: opts.grants,
    ...(opts.ttlMs === undefined ? {} : { ttlMs: opts.ttlMs }),
  };
  return (
    await s.authority.issue(
      req,
      proveIssue(principal, req, { now: s.clock.now() })
    )
  ).token;
}

export async function refused(
  run: Promise<unknown> | (() => unknown),
  code: string
): Promise<Error & { code: string; details?: Record<string, unknown> }> {
  let caught: unknown;
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(Error);
  const ok =
    caught instanceof WorkspaceError ||
    caught instanceof AuthorityError ||
    caught instanceof MigrationError ||
    caught instanceof WorkspaceRefusal;
  expect(ok).toBe(true);
  expect((caught as { code: string }).code).toBe(code);
  return caught as Error & { code: string; details?: Record<string, unknown> };
}

export const stored = async (b: TestBackend, p: string): Promise<number> =>
  (await b.list(p)).length;

export interface Holder {
  readonly who: Identity;
  readonly token: string;
  can(
    scope: Scope,
    paths?: string[],
    except?: string[]
  ): Promise<Authorization>;
}

export async function holder(
  s: Service,
  who: Identity,
  grants: readonly Grant[] = editor(),
  opts: {
    kind?: 'human' | 'agent' | 'worker';
    via?: Identity;
    ttlMs?: number;
  } = {}
): Promise<Holder> {
  const token = await session(s, who, { grants, ...opts });
  return {
    who,
    token,
    can: (scope, paths, except) =>
      authorize(s, who, scope, {
        token,
        ...(paths === undefined ? {} : { paths }),
        ...(except === undefined ? {} : { except }),
      }),
  };
}
