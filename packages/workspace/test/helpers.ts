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
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { servedBy, WorkspaceError, WorkspaceRefusal, Workspaces } from '../src';

await ready();

export const bytes = (text: string): Uint8Array =>
  new TextEncoder().encode(text);
export const text = (data: Uint8Array | null | undefined): string =>
  new TextDecoder().decode(data ?? new Uint8Array());

// A clock the trusted service reads, so a test can expire a credential.
export class Clock {
  #now: number = Date.now();
  now = (): number => this.#now;
  advance(ms: number): void {
    this.#now += ms;
  }
}

// The machine's own clock, for a service that runs as a process of its own.
export class WallClock extends Clock {
  override now = (): number => Date.now();
}

export type TestBackend = MemoryBackend | FileBackend;

/** The trusted service over one backend, as one process runs it. */
export interface Service {
  readonly clock: Clock;
  readonly identity: Identity;
  readonly backend: TestBackend;
  readonly rootBytes: Uint8Array;
  readonly authority: Authority;
  readonly custody: KeyCustody;
  readonly migrator: Migrator;
  readonly workspaces: Workspaces;
  /** A second service over the same backend, as another process would be. */
  reopen(over?: TestBackend): Promise<Service>;
}

export async function service(
  options: {
    backend?: TestBackend;
    clock?: Clock;
    identity?: Identity;
    rootBytes?: Uint8Array;
    // How many paths one listing page looks at, to reach that bound with a
    // repository of a few files.
    pageInspect?: number;
  } = {}
): Promise<Service> {
  const clock = options.clock ?? new Clock();
  const identity = options.identity ?? Identity.create();
  const backend = options.backend ?? new MemoryBackend();
  const rootBytes =
    options.rootBytes ?? crypto.getRandomValues(new Uint8Array(32));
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
    now: clock.now,
    ...(options.pageInspect === undefined
      ? {}
      : { pageInspect: options.pageInspect }),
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
        backend: over ?? backend,
        clock,
        identity,
        rootBytes,
        ...(options.pageInspect === undefined
          ? {}
          : { pageInspect: options.pageInspect }),
      }),
  };
}

/** A FileBackend directory, removed by `cleanup`. */
export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'thaddeus-workspace-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// Publishes each tree in turn as one version of `main` on a keyless server
// in this process, as its owner's CLI would. A null deletes the file.
async function publish(
  owner: Identity,
  name: string,
  versions: readonly Record<string, string | null>[],
  maxRequestBodyBytes?: number
): Promise<{ url: string; fetch: (req: Request) => Promise<Response> }> {
  const keyless = createServer({
    backend: new MemoryBackend(),
    // One limit for a push and for a page the server answers.
    ...(maxRequestBodyBytes === undefined
      ? {}
      : { maxRequestBodyBytes, maxPageResponseBytes: maxRequestBodyBytes }),
  });
  const url = 'http://keyless.test';
  const fetchImpl = keyless.fetch.bind(keyless);
  const client = new Client(url, owner, fetchImpl);
  await client.createRepo(name);
  const { repo } = await client.clone(name, new MemoryBackend());
  let work = 0;
  for (const files of versions) {
    const view = `work/${work++}`;
    repo.log.fork(view, 'main');
    for (const [path, content] of Object.entries(files)) {
      if (content === null) await repo.log.remove(view, path, owner);
      else await repo.log.write(view, path, bytes(content), owner);
    }
    const heads = [...repo.log.heads(view)];
    await client.push(name, repo, heads, []);
    const outcome = await client.land(name, repo, heads, 'main');
    expect(outcome.landed).toBe(true);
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
  {
    'src/main.rs': 'fn main() { run() }\n',
    'src/lib.rs': 'pub fn run() {}\n',
  },
  {
    'README.md': null,
    'docs/guide.md': 'guide two\n',
    'src/main.rs': 'fn main() { run(); }\n',
    'src/util.rs': 'pub fn util() {}\n',
  },
];

/** The files of `main` at its newest version, 3. */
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

/** A repository moved into tenant `acme` as `web`, and its owner's steps. */
export interface Migrated {
  readonly owner: Identity;
  /** Withdraws the trusted copy, as its owner does, on `on` or the first service. */
  rollback(on?: Service): Promise<void>;
  /** Moves the same source in again and cuts it over. */
  again(on?: Service): Promise<void>;
}

/**
 * Moves a keyless repository with `versions` into tenant `acme` as `web`
 * and cuts it over, the way a real repository gets there: published by its
 * owner, read and checked by the migrator, sealed, verified, cut over.
 * `members` join the tenant's policy beside the owner.
 */
export async function migrated(
  s: Service,
  members: readonly Member[] = [],
  versions: readonly Record<string, string | null>[] = VERSIONS,
  // The keyless server's body limit, for a version that holds a large file.
  maxRequestBodyBytes?: number
): Promise<Migrated> {
  const owner = Identity.create();
  const keyless = await publish(
    owner,
    'acme/web',
    versions,
    maxRequestBodyBytes
  );
  await s.authority.createTenant('acme', {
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
  // Moves the source in and cuts it over, on whichever service is asked:
  // the first time, and again after a rollback.
  const moveIn = async (on: Service): Promise<void> => {
    const source = await Source.read(
      new Client(keyless.url, owner, keyless.fetch),
      'acme/web',
      { server: keyless.url }
    );
    const consent = source.consent(owner, {
      service: on.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const edit = await authorize(on, owner, 'edit', { kind: 'human' });
    const read = await authorize(on, owner, 'read', { kind: 'human' });
    const integrate = await authorize(on, owner, 'integrate', {
      kind: 'human',
    });
    await on.migrator.begin(edit, consent, source.evidence);
    await transfer(source, owner, on.migrator, edit, consent);
    let done = false;
    while (!done) {
      done = (await on.migrator.patches(read, edit, PATCH_FILES)).done;
    }
    await on.migrator.verify(read);
    await on.migrator.cutover(integrate, await source.latest());
  };
  await moveIn(s);
  return {
    owner,
    rollback: async (on = s) => {
      await on.migrator.rollback(
        await authorize(on, owner, 'integrate', { kind: 'human' })
      );
    },
    again: (on = s) => moveIn(on),
  };
}

/**
 * A credential for `who` and one authorization from it: `scope` over
 * `paths` in acme/web. `via` makes it an agent session a member issues to
 * `who`.
 */
export async function authorize(
  s: Service,
  who: Identity,
  scope: Scope,
  options: {
    paths?: string[];
    except?: string[];
    kind?: 'human' | 'agent' | 'worker';
    via?: Identity;
    repo?: string;
    token?: string;
  } = {}
): Promise<Authorization> {
  const repo = options.repo ?? 'web';
  const paths = options.paths ?? ['**'];
  const left = options.except === undefined ? {} : { except: options.except };
  const token =
    options.token ??
    (await session(s, who, {
      ...(options.kind === undefined ? {} : { kind: options.kind }),
      ...(options.via === undefined ? {} : { via: options.via }),
      grants: [{ repo, scopes: [scope], paths, ...left }],
    }));
  const action = { scope, tenant: 'acme', repo, paths, ...left };
  return s.authority.authorize(
    token,
    action,
    proveAction(who, token, action, { now: s.clock.now() })
  );
}

/** A credential token for `who` in acme with `grants`. */
export async function session(
  s: Service,
  who: Identity,
  options: {
    grants: readonly Grant[];
    kind?: 'human' | 'agent' | 'worker';
    via?: Identity;
    ttlMs?: number;
  }
): Promise<string> {
  const principal = options.via ?? who;
  const request = {
    service: s.authority.did,
    tenant: 'acme',
    principal: principal.did,
    subject: who.did,
    kind: options.kind ?? ('agent' as const),
    grants: options.grants,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  };
  const { token } = await s.authority.issue(
    request,
    proveIssue(principal, request, { now: s.clock.now() })
  );
  return token;
}

/** Asserts that `run` is refused with `code`, and returns the refusal. */
export async function refused(
  run: Promise<unknown> | (() => unknown),
  code: string
): Promise<Error & { code: string; details?: Record<string, unknown> }> {
  let caught: unknown;
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  const known =
    caught instanceof WorkspaceError ||
    caught instanceof AuthorityError ||
    caught instanceof MigrationError ||
    caught instanceof WorkspaceRefusal;
  expect(known).toBe(true);
  expect((caught as { code: string }).code).toBe(code);
  return caught as Error & { code: string; details?: Record<string, unknown> };
}

/** How many keys the backend holds under `prefix`. */
export async function stored(
  backend: TestBackend,
  prefix: string
): Promise<number> {
  return (await backend.list(prefix)).length;
}

/** One key with one credential, and authorizations cut from it. */
export interface Holder {
  readonly who: Identity;
  readonly token: string;
  /** One use of the credential: `scope` over `paths` in acme/web. */
  can(
    scope: Scope,
    paths?: string[],
    except?: string[]
  ): Promise<Authorization>;
}

/**
 * A credential for `who` with `grants`, as an agent holds one for a whole
 * task, and a way to authorize uses of it.
 */
export async function holder(
  s: Service,
  who: Identity,
  grants: readonly Grant[] = editor(),
  options: {
    kind?: 'human' | 'agent' | 'worker';
    via?: Identity;
    ttlMs?: number;
  } = {}
): Promise<Holder> {
  const token = await session(s, who, { grants, ...options });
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
