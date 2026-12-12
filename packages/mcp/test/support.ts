import {
  Authority,
  type Authorization,
  KeyCustody,
  LocalRootKey,
  proveAction,
  proveIssue,
  type Scope,
} from '@thaddeus.run/authority';
import { Client } from '@thaddeus.run/client';
import { Identity, ready } from '@thaddeus.run/identity';
import { Migrator, PATCH_FILES, Source, transfer } from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import {
  BODY_LIMIT,
  createWorkspaceHandler,
  servedBy,
  whileServedBy,
  Workspaces,
} from '@thaddeus.run/workspace';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type AgentCredential,
  credentialKey,
  issueAgentCredential,
  renewAgentCredential,
  writeCredential,
} from '../src';

// A trusted service over HTTP with one migrated repository, `acme/web`, and
// a member who opens sessions for agent keys, as ThadHub or a self-hosted
// service would. The MCP tests reach it only the way an agent does: through
// a credential file and HTTP.

await ready();

const encoder = new TextEncoder();

export const FILES: Readonly<Record<string, string>> = {
  'README.md': 'hello\n',
  'docs/guide.md': 'the guide\n',
  'src/lib.rs': 'pub fn run() {}\n',
  'src/main.rs': 'fn main() { run(); }\n',
};

export class Clock {
  #now: number = Date.now();
  now = (): number => this.#now;
  advance(ms: number): void {
    this.#now += ms;
  }
}

export interface TestService {
  readonly url: string;
  readonly clock: Clock;
  readonly authority: Authority;
  readonly member: Identity;
  readonly dir: string;
  // Every request the service answered: its call and the bytes each way.
  readonly wire: { call: string; sent: number; received: number }[];
  /** A new agent key with a session, written to a credential file. */
  agent(options?: {
    scopes?: Scope[];
    ttlMs?: number;
  }): Promise<{ key: Identity; file: string; credential: AgentCredential }>;
  /** A new session for the agent key in `file`, written into the file. */
  renew(
    file: string,
    credential: AgentCredential,
    ttlMs?: number
  ): Promise<void>;
  stop(): Promise<void>;
}

const ALL: Scope[] = ['read', 'edit', 'integrate'];

// One authorization for `who` over all of acme/web, from a fresh session.
async function authorize(
  authority: Authority,
  clock: Clock,
  who: Identity,
  scope: Scope
): Promise<Authorization> {
  const request = {
    service: authority.did,
    tenant: 'acme',
    principal: who.did,
    subject: who.did,
    kind: 'human' as const,
    grants: [{ repo: 'web', scopes: [scope], paths: ['**'] }],
  };
  const { token } = await authority.issue(
    request,
    proveIssue(who, request, { now: clock.now() })
  );
  const action = { scope, tenant: 'acme', repo: 'web', paths: ['**'] };
  return authority.authorize(
    token,
    action,
    proveAction(who, token, action, { now: clock.now() })
  );
}

// Publishes FILES as main's one version on a keyless server in this
// process, as the repository's owner would, and moves it into `acme/web`
// with `member` in the tenant's policy beside the owner.
async function moveIn(
  authority: Authority,
  migrator: Migrator,
  clock: Clock,
  member: Identity
): Promise<void> {
  const owner = Identity.create();
  const keyless = createServer({ backend: new MemoryBackend() });
  const url = 'http://keyless.test';
  const fetchImpl = keyless.fetch.bind(keyless);
  const client = new Client(url, owner, fetchImpl);
  await client.createRepo('acme/web');
  const { repo } = await client.clone('acme/web', new MemoryBackend());
  repo.log.fork('work', 'main');
  for (const [path, body] of Object.entries(FILES)) {
    await repo.log.write('work', path, encoder.encode(body), owner);
  }
  const heads = [...repo.log.heads('work')];
  await client.push('acme/web', repo, heads, []);
  await client.land('acme/web', repo, heads, 'main');
  await authority.createTenant('acme', {
    admins: [owner.did],
    members: [owner, member].map((who) => ({
      subject: who.did,
      kind: 'human' as const,
      grants: [{ repo: 'web', scopes: ALL, paths: ['**'] }],
    })),
  });
  const source = await Source.read(
    new Client(url, owner, fetchImpl),
    'acme/web',
    { server: url }
  );
  const consent = source.consent(owner, {
    service: authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const edit = await authorize(authority, clock, owner, 'edit');
  const read = await authorize(authority, clock, owner, 'read');
  await migrator.begin(edit, consent, source.evidence);
  await transfer(source, owner, migrator, edit, consent);
  let done = false;
  while (!done) done = (await migrator.patches(read, edit, PATCH_FILES)).done;
  await migrator.verify(read);
  await migrator.cutover(
    await authorize(authority, clock, owner, 'integrate'),
    await source.latest()
  );
}

/** Starts a trusted service on a local port with `acme/web` moved in. */
export async function startService(): Promise<TestService> {
  const clock = new Clock();
  const backend = new MemoryBackend();
  const authority = await Authority.open({
    backend,
    signer: Identity.create(),
    now: clock.now,
  });
  const custody = new KeyCustody({
    authority,
    backend,
    root: LocalRootKey.fromBytes(crypto.getRandomValues(new Uint8Array(32))),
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
    whileServed: whileServedBy(migrator),
    now: clock.now,
  });
  // The member who runs agents and opens their sessions.
  const member = Identity.create();
  await moveIn(authority, migrator, clock, member);
  const handler = createWorkspaceHandler({
    authority,
    workspaces,
    prefix: '/api/trusted',
    now: clock.now,
  });
  const wire: TestService['wire'] = [];
  const server = Bun.serve({
    port: 0,
    maxRequestBodySize: BODY_LIMIT * 2,
    fetch: async (request) => {
      const sent = (await request.clone().arrayBuffer()).byteLength;
      const response = await handler(request);
      const received = (await response.clone().arrayBuffer()).byteLength;
      wire.push({
        call: new URL(request.url).pathname.split('/').at(-1) ?? '',
        sent,
        received,
      });
      return response;
    },
  });
  const url = `http://127.0.0.1:${server.port}/api/trusted/acme`;
  const dir = mkdtempSync(join(tmpdir(), 'thaddeus-mcp-'));
  let files = 0;

  return {
    url,
    clock,
    authority,
    member,
    dir,
    wire,
    async agent(options = {}) {
      const credential = await issueAgentCredential({
        url,
        tenant: 'acme',
        repo: 'web',
        service: authority.did,
        principal: member,
        scopes: options.scopes ?? ALL,
        paths: ['**'],
        ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      });
      const file = join(dir, `agent-${files++}.json`);
      writeCredential(file, credential);
      return { key: credentialKey(credential), file, credential };
    },
    async renew(file, credential, ttlMs) {
      writeCredential(
        file,
        await renewAgentCredential(credential, member, {
          service: authority.did,
          ...(ttlMs === undefined ? {} : { ttlMs }),
        })
      );
    },
    async stop() {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
