import { signDelegation } from '@thaddeus.run/agent';
import {
  Authority,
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
import type { Op } from '@thaddeus.run/log';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import type { Repo } from '@thaddeus.run/platform';
import { type Provenance, ProvenanceLog } from '@thaddeus.run/provenance';
import { createServer } from '@thaddeus.run/server';
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MigrationError,
  type MigrationErrorCode,
  Migrator,
  PATCH_FILES,
  Source,
  transfer,
} from '../src';

await ready();

export const ACME = { tenant: 'acme', repo: 'web' } as const;
export const ALL: Scope[] = ['read', 'edit', 'integrate'];
export const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
export const text = (d: Uint8Array): string => new TextDecoder().decode(d);

export class Clock {
  #now = Date.now();
  now = (): number => this.#now;
  advance(ms: number): void {
    this.#now += ms;
  }
}

/** MemoryBackend that records reads, writes, and prefix scans. */
export class CountingBackend extends MemoryBackend {
  readonly gets: string[] = [];
  readonly scans: string[] = [];
  readonly writes: string[] = [];

  override async get(key: string): Promise<Uint8Array | undefined> {
    this.gets.push(key);
    return super.get(key);
  }
  override async put(key: string, value: Uint8Array): Promise<void> {
    this.writes.push(key);
    return super.put(key, value);
  }
  override async putIfAbsent(key: string, value: Uint8Array): Promise<boolean> {
    this.writes.push(key);
    return super.putIfAbsent(key, value);
  }
  override async openScan(
    prefix: string
  ): ReturnType<MemoryBackend['openScan']> {
    this.scans.push(prefix);
    return super.openScan(prefix);
  }
  forget(): void {
    this.gets.length = this.scans.length = this.writes.length = 0;
  }
}

export interface Keyless {
  readonly url: string;
  readonly fetch: (req: Request) => Promise<Response>;
}

export function keyless(url = 'http://keyless.test'): Keyless {
  const server = createServer({ backend: new MemoryBackend() });
  return { url, fetch: server.fetch.bind(server) };
}

export interface Why {
  readonly intent: string;
  readonly reasoning?: string;
  readonly actorKind?: string;
  readonly task?: string;
  readonly prompt?: Uint8Array;
  readonly actor?: Identity;
}

/** One identity's view of a keyless source repository. */
export class Author {
  #work = 0;
  constructor(
    readonly identity: Identity,
    readonly client: Client,
    readonly name: string,
    public repo: Repo
  ) {}

  static async create(
    srv: Keyless,
    owner: Identity,
    name: string
  ): Promise<Author> {
    const client = new Client(srv.url, owner, srv.fetch);
    await client.createRepo(name);
    const { repo } = await client.clone(name, new MemoryBackend());
    return new Author(owner, client, name, repo);
  }

  static async join(
    srv: Keyless,
    who: Identity,
    name: string
  ): Promise<Author> {
    const client = new Client(srv.url, who, srv.fetch);
    const { repo } = await client.clone(name, new MemoryBackend());
    return new Author(who, client, name, repo);
  }

  async commit(
    files: Record<string, string | null>,
    opts: { base?: string; shareWith?: Identity; why?: Why } = {}
  ): Promise<string[]> {
    const view = `work/${this.#work++}`;
    this.repo.log.fork(view, opts.base ?? 'main');
    const ops: Op[] = [];
    for (const [path, content] of Object.entries(files)) {
      if (content === null) {
        ops.push(await this.repo.log.remove(view, path, this.identity));
        continue;
      }
      const op = await this.repo.log.write(
        view,
        path,
        bytes(content),
        this.identity
      );
      ops.push(op);
      if (opts.shareWith !== undefined && op.payload !== null) {
        await this.repo.store.grant(
          op.payload,
          opts.shareWith.toPublic(),
          this.identity
        );
      }
    }
    const provenance: Provenance[] = [];
    if (opts.why !== undefined) {
      const { why } = opts;
      const log = new ProvenanceLog(this.repo.store);
      for (const op of ops) {
        provenance.push(
          await log.record(
            op,
            {
              intent: why.intent,
              reasoning: why.reasoning ?? why.intent,
              actorKind: why.actorKind ?? 'human',
              ...(why.task === undefined ? {} : { task: why.task }),
              ...(why.prompt === undefined ? {} : { prompt: why.prompt }),
            },
            why.actor ?? this.identity
          )
        );
      }
    }
    const heads = [...this.repo.log.heads(view)];
    await this.client.push(this.name, this.repo, heads, provenance);
    return heads;
  }

  async land(heads: readonly string[], into = 'main'): Promise<void> {
    expect(
      (await this.client.land(this.name, this.repo, heads, into)).landed
    ).toBe(true);
  }

  async publish(
    files: Record<string, string | null>,
    into = 'main',
    why?: Why
  ): Promise<string[]> {
    const heads = await this.commit(files, {
      base: into,
      ...(why === undefined ? {} : { why }),
    });
    await this.land(heads, into);
    await this.client.pull(this.name, this.repo, new MemoryBackend(), into);
    return heads;
  }

  async grant(who: Identity): Promise<void> {
    await this.client.grant(
      this.name,
      signDelegation(
        { agent: who.did, paths: ['**'], maxChanges: 100, maxSpend: 100 },
        this.identity
      )
    );
  }
}

export interface Service {
  readonly clock: Clock;
  readonly identity: Identity;
  readonly backend: MemoryBackend | FileBackend;
  readonly rootBytes: Uint8Array;
  readonly authority: Authority;
  readonly custody: KeyCustody;
  readonly migrator: Migrator;
  reopen(): Promise<Service>;
}

export async function service(
  opts: {
    backend?: MemoryBackend | FileBackend;
    clock?: Clock;
    identity?: Identity;
    rootBytes?: Uint8Array;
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
  return {
    clock,
    identity,
    backend,
    rootBytes,
    authority,
    custody,
    migrator,
    reopen: () => service({ backend, clock, identity, rootBytes }),
  };
}

export async function tenant(
  s: Service,
  name: string,
  members: { who: Identity; repos: string[]; scopes?: Scope[] }[]
): Promise<void> {
  await s.authority.createTenant(name, {
    admins: [Identity.create().did],
    members: members.map(({ who, repos, scopes }) => ({
      subject: who.did,
      kind: 'human' as const,
      grants: repos.map(
        (repo): Grant => ({ repo, scopes: scopes ?? ALL, paths: ['**'] })
      ),
    })),
  });
}

export interface Steps {
  readonly edit: Authorization;
  readonly read: Authorization;
  readonly integrate: Authorization;
}

/** Issues a session for `who` and returns an authorizer for scopes on `paths`. */
export async function grantAuth(
  s: Service,
  who: Identity,
  scope: Scope,
  paths: string[] = ['**'],
  except: string[] = [],
  target: { tenant: string; repo: string } = ACME
): Promise<Authorization> {
  const ex = except.length === 0 ? {} : { except };
  const req = {
    service: s.authority.did,
    tenant: target.tenant,
    principal: who.did,
    subject: who.did,
    kind: 'human' as const,
    grants: [{ repo: target.repo, scopes: [scope], paths, ...ex }],
  };
  const now = s.clock.now();
  const { token } = await s.authority.issue(req, proveIssue(who, req, { now }));
  const act = { scope, tenant: target.tenant, repo: target.repo, paths, ...ex };
  return s.authority.authorize(
    token,
    act,
    proveAction(who, token, act, { now })
  );
}

export const readOnly = (
  s: Service,
  who: Identity,
  paths: string[],
  except: string[] = [],
  target: { tenant: string; repo: string } = ACME
): Promise<Authorization> => grantAuth(s, who, 'read', paths, except, target);

export async function steps(
  s: Service,
  who: Identity,
  tenantName: string = ACME.tenant,
  repo: string = ACME.repo,
  scopes: Scope[] = ALL
): Promise<Steps> {
  const req = {
    service: s.authority.did,
    tenant: tenantName,
    principal: who.did,
    subject: who.did,
    kind: 'human' as const,
    grants: [{ repo, scopes, paths: ['**'] }],
  };
  const now = s.clock.now();
  const { token } = await s.authority.issue(req, proveIssue(who, req, { now }));
  const use = (scope: Scope) => {
    const act = { scope, tenant: tenantName, repo, paths: ['**'] };
    return s.authority.authorize(
      token,
      act,
      proveAction(who, token, act, { now })
    );
  };
  return {
    edit: await use('edit'),
    read: await use('read'),
    integrate: await use('integrate'),
  };
}

export async function buildPatches(
  migrator: Migrator,
  st: Pick<Steps, 'read' | 'edit'>
): Promise<void> {
  let done = false;
  while (!done)
    done = (await migrator.patches(st.read, st.edit, PATCH_FILES)).done;
}

export const consentFor = (
  source: Source,
  owner: Identity,
  s: Service,
  target: { tenant: string; repo: string } = ACME,
  opts?: { now?: number; lifetimeMs?: number }
): string =>
  source.consent(owner, { service: s.authority.did, ...target }, opts);

/** Runs consent, begin, transfer, patches, verify, and cutover for `source`. */
export async function migrateRepo(
  s: Service,
  source: Source,
  owner: Identity,
  target: { tenant: string; repo: string } = ACME
): Promise<{
  token: string;
  st: Steps;
  report: Awaited<ReturnType<Migrator['verify']>>;
  cut: Awaited<ReturnType<Migrator['cutover']>>;
}> {
  const token = consentFor(source, owner, s, target);
  const st = await steps(s, owner, target.tenant, target.repo);
  await s.migrator.begin(st.edit, token, source.evidence);
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  const report = await s.migrator.verify(st.read);
  const cut = await s.migrator.cutover(st.integrate, await source.latest());
  return { token, st, report, cut };
}

export async function audited(
  s: Service,
  event: 'plaintext.read' | 'plaintext.write'
): Promise<number> {
  return (await s.authority.audit('acme')).filter((r) => r.event === event)
    .length;
}

export const readSource = (
  srv: Keyless,
  owner: Identity,
  name: string
): Promise<Source> =>
  Source.read(new Client(srv.url, owner, srv.fetch), name, { server: srv.url });

export async function refused(
  promise: Promise<unknown> | (() => unknown),
  code: MigrationErrorCode
): Promise<MigrationError> {
  let caught: unknown;
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(MigrationError);
  expect((caught as MigrationError).code).toBe(code);
  return caught as MigrationError;
}

export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'thaddeus-migrate-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function storedBytes(
  backend: MemoryBackend | FileBackend
): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (const key of await backend.list('')) {
    const val = await backend.get(key);
    if (val !== undefined) out.push(val);
  }
  return out;
}

export function contains(
  haystack: readonly Uint8Array[],
  needle: Uint8Array
): boolean {
  const buf = Buffer.from(needle);
  const forms = [
    buf,
    Buffer.from(buf.toString('hex')),
    Buffer.from(buf.toString('base64')),
    Buffer.from(buf.toString('base64url')),
  ];
  return haystack.some((b) => {
    const hay = Buffer.from(b);
    return forms.some((f) => hay.includes(f));
  });
}
