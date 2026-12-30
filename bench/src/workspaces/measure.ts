import {
  Authority,
  type Authorization,
  KeyCustody,
  LocalRootKey,
  proveAction,
  proveIssue,
} from '@thaddeus.run/authority';
import { Client } from '@thaddeus.run/client';
import { Identity, ready } from '@thaddeus.run/identity';
import { Migrator, PATCH_FILES, Source, transfer } from '@thaddeus.run/migrate';
import { MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import type {
  Backend,
  ConditionalBackend,
  ReplayNonceBackend,
} from '@thaddeus.run/store';
import {
  CALL_BYTES,
  createWorkspaceHandler,
  openSession,
  servedBy,
  whileServedBy,
  WorkspaceClient,
  Workspaces,
} from '@thaddeus.run/workspace';

import { percentile } from '../stats';

// The remote workspace measurement (THA-152): what it costs an agent to
// open a workspace on a migrated repository and to read and edit in it,
// over real HTTP on this machine, at several repository sizes. Every call
// goes through the workspace client; the measurement counts what each call
// sends and receives and what it reads from and writes to the backend, and
// times it. Each call is measured warm, on a service that has served the
// repository before, and cold, as the first call of a fresh service: a new
// authority, migrator and workspace service with nothing cached, in this
// process and over the same backend object. A backend keeps its index of
// spent replay nonces for the life of the process, so a cold call here does
// not pay to rebuild that index, which the first signed call of a new
// process does.
//
// The backend counts are the service's reads, writes and listings. Each
// proof a call carries also spends one replay nonce, which the authority
// stores through the backend's `consumeNonce`. Those are counted apart, as
// `nonces`: one a call, and two for a patch, which carries two proofs.

export type Origin = Backend & ReplayNonceBackend;

export interface WorkspaceMeasureOptions {
  /** How many files the repository holds. */
  readonly files: number;
  /** The bytes of each file. */
  readonly size: number;
  /** How many times each warm call is made. */
  readonly repeats: number;
  /** How many fresh services each cold call is made on, one after another. */
  readonly coldRepeats: number;
  /** A fresh origin: a FileBackend directory or an S3Backend prefix. */
  readonly origin: Origin;
  /** Private retry store on the agent's machine. */
  readonly local?: ConditionalBackend;
  readonly originName: string;
  readonly log: (line: string) => void;
}

export interface OriginCount {
  readonly gets: number;
  readonly getBytes: number;
  readonly puts: number;
  readonly putBytes: number;
  readonly lists: number;
  // Replay nonces spent, each one record the backend stores. Not part of
  // `puts`.
  readonly nonces: number;
}

export interface CallResult {
  readonly name: string;
  readonly state: 'warm' | 'cold';
  readonly calls: number;
  readonly ms: { p50: number; p95: number; max: number; mean: number };
  // Mean bytes of one request body and one response body.
  readonly wire: { requestBytes: number; responseBytes: number };
  // Mean backend traffic of one call.
  readonly origin: OriginCount;
}

export interface WorkspaceMeasureResult {
  // The repository's newest version holds this many files of `size` bytes.
  // It has two versions: one that adds every file and one that changes one.
  readonly files: number;
  readonly size: number;
  readonly origin: string;
  readonly startedAt: string;
  // What the backend holds for the repository before any workspace exists.
  readonly repository: { records: number; bytes: number };
  // The base revision record every first use of the base loads.
  readonly revisionBytes: number;
  // Mean local writes per batch. The service traffic is in calls, as for
  // ordinary writes. Divide each byte count by size for write amplification
  // relative to the final file.
  readonly autosave: { localWrites: number; localBytes: number };
  readonly calls: CallResult[];
}

// Counts every call the service makes on the origin, and the bytes moved.
export class Counted {
  gets = 0;
  getBytes = 0;
  puts = 0;
  putBytes = 0;
  lists = 0;
  nonces = 0;
  readonly backend: Origin;

  constructor(origin: Origin) {
    this.backend = new Proxy(origin, {
      get: (target, prop) => {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        const method = value as (...args: unknown[]) => unknown;
        if (prop === 'get' || prop === 'getVersioned') {
          return async (...args: unknown[]) => {
            const result = (await method.apply(target, args)) as
              | Uint8Array
              | { bytes: Uint8Array }
              | undefined;
            this.gets += 1;
            this.getBytes +=
              result === undefined
                ? 0
                : result instanceof Uint8Array
                  ? result.byteLength
                  : result.bytes.byteLength;
            return result;
          };
        }
        if (prop === 'put' || prop === 'putIfAbsent' || prop === 'putIf') {
          return (...args: unknown[]) => {
            this.puts += 1;
            this.putBytes += (args[1] as Uint8Array).byteLength;
            return method.apply(target, args);
          };
        }
        if (prop === 'list' || prop === 'openScan') {
          return (...args: unknown[]) => {
            this.lists += 1;
            return method.apply(target, args);
          };
        }
        if (prop === 'consumeNonce') {
          return (...args: unknown[]) => {
            this.nonces += 1;
            return method.apply(target, args);
          };
        }
        return method.bind(target);
      },
    });
  }

  snapshot(): OriginCount {
    return {
      gets: this.gets,
      getBytes: this.getBytes,
      puts: this.puts,
      putBytes: this.putBytes,
      lists: this.lists,
      nonces: this.nonces,
    };
  }
}

const round = (n: number): number => Math.round(n * 1000) / 1000;
const whole = (n: number): number => Math.round(n * 10) / 10;

// A file's text: its index on the first line, then filler lines up to
// `size` bytes, so every file differs and each has a line to patch.
export function fileText(i: number, size: number): string {
  const head = `export const f${i} = ${i};\n`;
  const filler = '// filler filler filler filler filler\n';
  return (head + filler.repeat(Math.ceil(size / filler.length))).slice(0, size);
}

/** The file the `i`th patch call edits, of `files`. */
export const patchedFile = (i: number, files: number): number =>
  (i * 11 + 3) % files;

/**
 * The edit a patch call makes to file `file`: it adds 1 to the number on
 * the file's first line. `done` is how many patch calls edited that file
 * before, so a run that comes back to a file finds the line as its last
 * patch left it.
 */
export function patchEdit(
  file: number,
  done: number
): { find: string; replace: string } {
  const now = `= ${file}${' + 1'.repeat(done)}`;
  return { find: `${now};`, replace: `${now} + 1;` };
}

/** The fewest bytes a file needs to hold the line a patch call edits. */
export const MIN_FILE_BYTES = 64;

/**
 * The most bytes a file may have: one measured write carries three files,
 * each a few bytes longer than `size` for its name, and a write carries at
 * most CALL_BYTES.
 */
export const MAX_FILE_BYTES: number = Math.floor(CALL_BYTES / 3) - 64;

/**
 * Why the measured calls cannot run on files of `size` bytes, or null when
 * they can. Checked before a repository is published and migrated, so a run
 * that cannot finish refuses at once and not minutes in.
 */
export function unusableSize(size: number): string | null {
  if (size < MIN_FILE_BYTES) {
    return `a file takes at least ${MIN_FILE_BYTES} bytes, so every file holds the line a patch call edits`;
  }
  if (size > MAX_FILE_BYTES) {
    return `a file takes at most ${MAX_FILE_BYTES} bytes, so one write can carry three of them`;
  }
  return null;
}

export const pathOf = (i: number): string =>
  `src/d${String(Math.floor(i / 100)).padStart(4, '0')}/f${String(i).padStart(6, '0')}.ts`;

export interface SeededWorkspaceService {
  readonly owner: Identity;
  readonly counted: Counted;
  readonly authorityDid: string;
  readonly repository: { readonly records: number; readonly bytes: number };
  readonly revisionBytes: number;
  open(): Promise<{
    readonly authority: Authority;
    readonly custody: KeyCustody;
    readonly migrator: Migrator;
    readonly workspaces: Workspaces;
  }>;
}

/**
 * Publishes a keyless repository of `files` files of `size` bytes with two
 * versions and migrates it into a fresh trusted service over `origin`.
 */
export async function seedMigratedRepo(options: {
  readonly files: number;
  readonly size: number;
  readonly origin: Origin;
  readonly originName: string;
  readonly log: (line: string) => void;
  readonly scopes?: readonly ('read' | 'edit' | 'execute' | 'integrate')[];
}): Promise<SeededWorkspaceService> {
  const { log, files, size } = options;
  await ready();
  const counted = new Counted(options.origin);
  const encoder = new TextEncoder();

  log(`workspaces: publishing ${files} files of ${size} bytes`);
  const owner = Identity.create();
  const unlimited = Math.floor(Number.MAX_SAFE_INTEGER / 4);
  const keyless = createServer({
    backend: new MemoryBackend(),
    maxRequestBodyBytes: 1024 * 1024 * 1024,
    maxPageResponseBytes: 1024 * 1024 * 1024,
    quotas: {
      maxRepositories: unlimited,
      maxObjects: unlimited,
      maxObjectBytes: unlimited,
      repositoryCreationLimit: unlimited,
      objectCreationLimit: unlimited,
      creationWindowMs: unlimited,
    },
  });
  const keylessUrl = 'http://keyless.bench';
  const source = new Client(keylessUrl, owner, keyless.fetch.bind(keyless));
  await source.createRepo('acme/web');
  const { repo } = await source.clone('acme/web', new MemoryBackend());
  repo.log.fork('work', 'main');
  for (let i = 0; i < files; i += 1) {
    await repo.log.write(
      'work',
      pathOf(i),
      encoder.encode(fileText(i, size)),
      owner
    );
  }
  const heads = [...repo.log.heads('work')];
  await source.push('acme/web', repo, heads, []);
  const landed = await source.land('acme/web', repo, heads, 'main');
  if (!landed.landed) throw new Error('the owner could not land the files');
  await source.pull('acme/web', repo, new MemoryBackend(), 'main');
  repo.log.fork('second', 'main');
  await repo.log.write(
    'second',
    pathOf(files - 1),
    encoder.encode(`${fileText(files - 1, size)}// second version\n`),
    owner
  );
  const second = [...repo.log.heads('second')];
  await source.push('acme/web', repo, second, []);
  if (!(await source.land('acme/web', repo, second, 'main')).landed) {
    throw new Error('the owner could not land the second version');
  }

  const serviceKey = Identity.create();
  const rootKey = crypto.getRandomValues(new Uint8Array(32));
  const open = async () => {
    const authority = await Authority.open({
      backend: counted.backend,
      signer: serviceKey,
    });
    const custody = new KeyCustody({
      authority,
      backend: counted.backend,
      root: LocalRootKey.fromBytes(rootKey),
    });
    const migrator = new Migrator({
      authority,
      custody,
      backend: counted.backend,
    });
    const workspaces = new Workspaces({
      authority,
      custody,
      backend: counted.backend,
      served: servedBy(migrator),
      whileServed: whileServedBy(migrator),
    });
    return { authority, custody, migrator, workspaces };
  };

  log(
    `workspaces: migrating into the trusted service on ${options.originName}`
  );
  const first = await open();
  const all = options.scopes ?? (['read', 'edit', 'integrate'] as const);
  await first.authority.createTenant('acme', {
    admins: [owner.did],
    members: [
      {
        subject: owner.did,
        kind: 'human',
        grants: [{ repo: 'web', scopes: [...all], paths: ['**'] }],
      },
    ],
  });
  const authorize = async (
    scope: 'read' | 'edit' | 'integrate'
  ): Promise<Authorization> => {
    const request = {
      service: first.authority.did,
      tenant: 'acme',
      principal: owner.did,
      subject: owner.did,
      kind: 'human' as const,
      grants: [{ repo: 'web', scopes: [...all], paths: ['**'] }],
    };
    const { token } = await first.authority.issue(
      request,
      proveIssue(owner, request)
    );
    const action = { scope, tenant: 'acme', repo: 'web', paths: ['**'] };
    return first.authority.authorize(
      token,
      action,
      proveAction(owner, token, action)
    );
  };
  const edit = await authorize('edit');
  const read = await authorize('read');
  const integrate = await authorize('integrate');
  const read1 = await Source.read(source, 'acme/web', { server: keylessUrl });
  const consent = read1.consent(owner, {
    service: first.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  await first.migrator.begin(edit, consent, read1.evidence);
  await transfer(read1, owner, first.migrator, edit, consent);
  while (!(await first.migrator.patches(read, edit, PATCH_FILES)).done) {
    // Each call builds the next slice of patches.
  }
  await first.migrator.verify(read);
  await first.migrator.cutover(integrate, await read1.latest());

  const trusted = await options.origin.list('trusted/');
  let repositoryBytes = 0;
  let revisionBytes = 0;
  for (const key of trusted) {
    const bytes = (await options.origin.get(key))?.byteLength ?? 0;
    repositoryBytes += bytes;
    if (key.includes('/revision/'))
      revisionBytes = Math.max(revisionBytes, bytes);
  }
  return {
    owner,
    counted,
    authorityDid: first.authority.did,
    repository: { records: trusted.length, bytes: repositoryBytes },
    revisionBytes,
    open,
  };
}

export async function measureWorkspaces(
  options: WorkspaceMeasureOptions
): Promise<WorkspaceMeasureResult> {
  const { log, files, size } = options;
  const unusable = unusableSize(size);
  if (unusable !== null) throw new Error(unusable);
  const startedAt = new Date().toISOString();
  const encoder = new TextEncoder();
  const seeded = await seedMigratedRepo({
    files,
    size,
    origin: options.origin,
    originName: options.originName,
    log,
  });
  const { owner, counted, authorityDid, open } = seeded;

  // The workspace API over HTTP on a local port. `current` is the service
  // behind it; a cold measurement swaps in a fresh one.
  let current = await open();
  let handler = createWorkspaceHandler({
    authority: current.authority,
    workspaces: current.workspaces,
  });
  const wire = { requestBytes: 0, responseBytes: 0 };
  const server = Bun.serve({
    port: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    fetch: async (request) => {
      const body = new Uint8Array(await request.arrayBuffer());
      wire.requestBytes += body.byteLength;
      const response = await handler(
        new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body,
        })
      );
      const answer = new Uint8Array(await response.arrayBuffer());
      wire.responseBytes += answer.byteLength;
      return new Response(answer, {
        status: response.status,
        headers: response.headers,
      });
    },
  });
  const restart = async () => {
    current = await open();
    handler = createWorkspaceHandler({
      authority: current.authority,
      workspaces: current.workspaces,
    });
  };
  const url = `http://localhost:${server.port}/acme`;

  try {
    // One agent: its own key, and a session the owner opens for it.
    const agentKey = Identity.create();
    const session = await openSession({
      url,
      tenant: 'acme',
      service: authorityDid,
      principal: owner,
      subject: agentKey.did,
      grants: [
        { repo: 'web', scopes: ['read', 'edit', 'integrate'], paths: ['**'] },
      ],
      ttlMs: 60 * 60 * 1000,
    });
    const agent = new WorkspaceClient({
      url,
      tenant: 'acme',
      repo: 'web',
      key: agentKey,
      token: session.token,
    });

    const calls: CallResult[] = [];
    // One call's time and what it moved.
    interface Sample {
      readonly ms: number;
      readonly wire: { requestBytes: number; responseBytes: number };
      readonly origin: OriginCount;
    }
    // Runs `one` once and returns its time and what it moved.
    const sample = async (one: () => Promise<unknown>): Promise<Sample> => {
      const wireBefore = { ...wire };
      const originBefore = counted.snapshot();
      const started = performance.now();
      await one();
      const ms = performance.now() - started;
      const after = counted.snapshot();
      return {
        ms,
        wire: {
          requestBytes: wire.requestBytes - wireBefore.requestBytes,
          responseBytes: wire.responseBytes - wireBefore.responseBytes,
        },
        origin: {
          gets: after.gets - originBefore.gets,
          getBytes: after.getBytes - originBefore.getBytes,
          puts: after.puts - originBefore.puts,
          putBytes: after.putBytes - originBefore.putBytes,
          lists: after.lists - originBefore.lists,
          nonces: after.nonces - originBefore.nonces,
        },
      };
    };
    // Averages samples of one call into a result and logs it.
    const summarize = (
      name: string,
      state: CallResult['state'],
      samples: readonly Sample[]
    ): void => {
      const count = samples.length;
      const mean = (pick: (s: Sample) => number): number =>
        whole(samples.reduce((sum, s) => sum + pick(s), 0) / count);
      const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
      const result: CallResult = {
        name,
        state,
        calls: count,
        ms: {
          p50: round(percentile(sorted, 50)),
          p95: round(percentile(sorted, 95)),
          max: round(sorted.at(-1) ?? 0),
          mean: round(sorted.reduce((a, b) => a + b, 0) / count),
        },
        wire: {
          requestBytes: mean((s) => s.wire.requestBytes),
          responseBytes: mean((s) => s.wire.responseBytes),
        },
        origin: {
          gets: mean((s) => s.origin.gets),
          getBytes: mean((s) => s.origin.getBytes),
          puts: mean((s) => s.origin.puts),
          putBytes: mean((s) => s.origin.putBytes),
          lists: mean((s) => s.origin.lists),
          nonces: mean((s) => s.origin.nonces),
        },
      };
      calls.push(result);
      log(
        `workspaces: ${`${name} (${state})`.padEnd(30)} p50 ${String(result.ms.p50).padStart(8)} ms  ` +
          `wire ${result.wire.requestBytes}/${result.wire.responseBytes} B  ` +
          `origin ${result.origin.gets} gets ${result.origin.getBytes} B, ${result.origin.puts} puts ${result.origin.putBytes} B, ${result.origin.nonces} nonces`
      );
    };
    // Times `one` `count` times and averages what each call moved. For a
    // cold measurement, `before` runs untimed ahead of every call.
    const measure = async (
      name: string,
      state: CallResult['state'],
      count: number,
      one: (i: number) => Promise<unknown>,
      before?: (i: number) => Promise<void>
    ): Promise<void> => {
      const samples: Sample[] = [];
      for (let i = 0; i < count; i += 1) {
        await before?.(i);
        samples.push(await sample(() => one(i)));
      }
      summarize(name, state, samples);
    };

    const { repeats, coldRepeats } = options;
    const body = (tag: string): Uint8Array =>
      encoder.encode(fileText(0, size).replace('f0', tag));
    const mid = Math.floor(files / 2);

    // Cold: the first call a fresh service takes. The workspace a cold
    // read or write uses was made by an earlier one.
    const prepared = await agent.create({ name: 'prepared' });
    await agent.write(prepared.id, [
      { kind: 'write', path: 'notes/prepared.md', bytes: body('prepared') },
    ]);
    await measure('create', 'cold', coldRepeats, () => agent.create(), restart);
    await measure(
      'read 1 base file',
      'cold',
      coldRepeats,
      (i) => agent.read(prepared.id, [pathOf((mid + i) % files)]),
      restart
    );
    await measure(
      'write 1 file',
      'cold',
      coldRepeats,
      (i) =>
        agent.write(prepared.id, [
          { kind: 'write', path: `cold/w${i}.ts`, bytes: body(`cold${i}`) },
        ]),
      restart
    );

    // Warm: the service has this base and this workspace in memory.
    await restart();
    const ws = await agent.create({ name: 'measured' });
    await agent.read(ws.id, [pathOf(0)]);
    await measure('create', 'warm', repeats, () => agent.create());
    await measure('get', 'warm', repeats, () => agent.get(ws.id));
    await measure('read 1 base file', 'warm', repeats, (i) =>
      agent.read(ws.id, [pathOf((i * 7 + 1) % files)])
    );
    await measure('write 1 file', 'warm', repeats, (i) =>
      agent.write(ws.id, [
        { kind: 'write', path: `new/w${i}.ts`, bytes: body(`w${i}`) },
      ])
    );
    await measure('write 3 files', 'warm', repeats, (i) =>
      agent.write(ws.id, [
        { kind: 'write', path: `new/a${i}.ts`, bytes: body(`a${i}`) },
        { kind: 'write', path: `new/b${i}.ts`, bytes: body(`b${i}`) },
        { kind: 'write', path: `new/c${i}.ts`, bytes: body(`c${i}`) },
      ])
    );
    await measure('read 1 changed file', 'warm', repeats, (i) =>
      agent.read(ws.id, [`new/w${i}.ts`])
    );
    // How many patch calls have edited each file so far.
    const patched = new Map<number, number>();
    await measure('patch 1 line', 'warm', repeats, (i) => {
      const file = patchedFile(i, files);
      const done = patched.get(file) ?? 0;
      patched.set(file, done + 1);
      return agent.patch(ws.id, [
        {
          path: pathOf(file),
          edits: [patchEdit(file, done)],
        },
      ]);
    });
    await measure('files page of 100', 'warm', repeats, () =>
      agent.files(ws.id, { limit: 100 })
    );
    await measure('changes', 'warm', repeats, () => agent.changes(ws.id));
    await measure('query 100 files', 'warm', Math.min(repeats, 5), () =>
      agent.query(ws.id, { text: 'export const', prefix: 'src/d0000/' })
    );

    // Eight successive versions of one file, first as separate writes,
    // then as one autosave. Time the entire burst, including local storage
    // and the acknowledgment but no idle delay. Separate workspaces and
    // paths keep the two runs from reusing each other's sealed content.
    const direct = await agent.create();
    const batched = await agent.create();
    const local = options.local ?? new MemoryBackend();
    let localWrites = 0;
    let localBytes = 0;
    const saves = await agent.autosave(batched.id, {
      delayMs: 60_000,
      store: {
        conditionalWrites: local.conditionalWrites,
        getVersioned: (key) => local.getVersioned(key),
        putIf(key, bytes, expected) {
          localWrites++;
          localBytes += bytes.byteLength;
          return local.putIf(key, bytes, expected);
        },
      },
    });
    const version = (i: number, j: number) => {
      const bytes = encoder.encode(fileText(0, size));
      bytes.set(encoder.encode(`// edit ${i}.${j}\n`));
      return bytes;
    };
    await measure('write 8 edits', 'warm', repeats, async (i) => {
      for (let j = 0; j < 8; j++) {
        await agent.write(
          direct.id,
          [{ kind: 'write', path: 'a.ts', bytes: version(i, j) }],
          { expect: { seq: i * 8 + j } }
        );
      }
    });
    await measure('autosave 8 edits', 'warm', repeats, async (i) => {
      for (let j = 0; j < 8; j++) {
        await saves.edit('b.ts', version(i, j));
      }
      await saves.flush();
    });

    // A whole change, as an agent makes it with no checkout: a workspace on
    // the newest version, three files read and then patched, a checkpoint,
    // a proposal and a landing. Each landing moves main, so the next change
    // opens on the version the one before wrote. The landing writes that
    // version's revision record, which lists every path: the one cost of a
    // change that grows with the repository.
    const changes = Math.min(repeats, 10);
    const steps = [
      'change: create',
      'change: read 3 files',
      'change: patch 3 files',
      'change: checkpoint',
      'change: propose',
      'change: land',
    ] as const;
    const taken = new Map<string, Sample[]>(steps.map((n) => [n, []]));
    const take = async (
      name: (typeof steps)[number],
      one: () => Promise<unknown>
    ): Promise<void> => {
      taken.get(name)?.push(await sample(one));
    };
    // How many landed changes have edited each file so far.
    const landedEdits = new Map<number, number>();
    for (let i = 0; i < changes; i += 1) {
      const chosen = [0, 1, 2]
        .map((j) => (i * 3 + j) * 13 + 5)
        .map((n) => n % files);
      const picked = [...new Set(chosen)];
      let opened = '';
      await take('change: create', async () => {
        opened = (await agent.create({ name: `change ${i}` })).id;
      });
      await take('change: read 3 files', () =>
        agent.read(
          opened,
          picked.map((f) => pathOf(f))
        )
      );
      await take('change: patch 3 files', () =>
        agent.patch(
          opened,
          picked.map((f) => ({
            path: pathOf(f),
            edits: [patchEdit(f, landedEdits.get(f) ?? 0)],
          }))
        )
      );
      for (const f of picked) landedEdits.set(f, (landedEdits.get(f) ?? 0) + 1);
      await take('change: checkpoint', () =>
        agent.checkpoint(opened, `change ${i}`)
      );
      await take('change: propose', () => agent.propose(opened, `change ${i}`));
      await take('change: land', () => agent.land(opened, `change ${i}`));
    }
    for (const name of steps) summarize(name, 'warm', taken.get(name) ?? []);

    return {
      files,
      size,
      origin: options.originName,
      startedAt,
      repository: seeded.repository,
      revisionBytes: seeded.revisionBytes,
      autosave: {
        localWrites: whole(localWrites / repeats),
        localBytes: whole(localBytes / repeats),
      },
      calls,
    };
  } finally {
    await server.stop(true);
  }
}
