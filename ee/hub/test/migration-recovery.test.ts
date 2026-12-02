import { Identity, ready } from '@thaddeus.run/identity';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

import {
  HubClient,
  HubRefusal,
  type HubTarget,
} from '../../../packages/cli/src/hub-client';
import {
  Author,
  keyless,
  type Keyless,
} from '../../../packages/migrate/test/helpers';
import { type CookieJar, signInByMagicLink } from './support/browser';
import { type Dev, startDev } from './support/dev';
import { createOrg, linkKeyByHook, tenantIdOf } from './support/hub';
import {
  evidenceParts,
  migrateSteps,
  type StepOptions,
  type StepRun,
  type Stop,
} from './support/migrate';
import { evidenceRecords, readSource } from './support/source';
import { evict } from './support/trusted';

// Getting out of the states a migration can be left in: a run killed in any
// step, a repository that changed at its source after it moved in, a cutover
// whose own Postgres write failed, and a reservation that no migration ever
// used.

let dev: Dev;
let alice: CookieJar;
let owner: Identity;
const org = `acme-${crypto.randomUUID().slice(0, 6)}`;
let orgId: string;

// A repository of `org`, as HubClient names it.
const at = (repo: string): HubTarget => ({ org, tenant: orgId, repo });

beforeAll(async () => {
  await ready();
  dev = await startDev();
  alice = await signInByMagicLink(dev.base, 'alice@hub.test');
  expect((await createOrg(alice, org)).status).toBe(201);
  orgId = await tenantIdOf(dev, org);
  owner = Identity.create();
  await linkKeyByHook(dev, 'alice@hub.test', owner.did);
}, 300_000);

afterAll(async () => {
  await dev?.stop();
}, 30_000);

// One run of `thaddeus hub migrate` with no saved consent that fits: it
// reads the source, prepares, gets a credential and signs a new consent,
// then runs the steps, up to `stop` when it is given. A rerun under a new
// consent is what a CLI on another machine, or with a moved source, sends.
async function run(
  source: Keyless,
  name: string,
  repo: string,
  options: StepOptions = {}
): Promise<StepRun> {
  const hub = new HubClient(dev.base, owner);
  const service = await hub.prepare(at(repo), {
    server: source.url,
    repo: name,
  });
  const token = await hub.issue(at(repo), service);
  const migration = hub.migration(at(repo), token, service);
  const read = await readSource(source, owner, name);
  const consent = read.consent(owner, { service, tenant: orgId, repo });
  return migrateSteps(migration, read, owner, consent, options);
}

// The version main reached at cutover, or -1 when the run stopped first.
function mainVersion(result: StepRun): number {
  return (
    result.cutover?.views.find((v) => v.view === 'main')?.head.version ?? -1
  );
}

// Runs every step `thaddeus hub migrate` runs, and answers the version main
// reached at cutover.
async function migrate(
  source: Keyless,
  name: string,
  repo = 'web'
): Promise<number> {
  return mainVersion(await run(source, name, repo));
}

async function refusedWith(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    if (error instanceof HubRefusal) return `${error.status} ${error.code}`;
    throw error;
  }
}

// Where a run is killed, and how many of the five files the next run still
// has to upload: the first run uploads three of them in the upload step.
const STOPS: [Stop, number][] = [
  ['open', 5],
  ['evidence', 5],
  ['finish', 5],
  ['upload', 2],
  ['patches', 0],
  ['verify', 0],
];

test.each(STOPS)(
  'a migration killed in %s finishes on the next run, %d files left',
  async (stop, missing) => {
    const name = `acme/kill-${stop}`;
    const repo = `kill-${stop}`;
    const source = keyless(
      `http://keyless-${crypto.randomUUID().slice(0, 6)}.test`
    );
    const author = await Author.create(source, owner, name);
    await author.publish({
      'a.txt': 'one\n',
      'b.txt': 'bee\n',
      'c.txt': 'c\n',
    });
    await author.publish({ 'a.txt': 'two\n', 'd.txt': 'dee\n' });
    // Small evidence parts, so stopping in that step leaves some unsent.
    const read = await readSource(source, owner, name);
    expect(
      evidenceParts(evidenceRecords(read.evidence), 1024).length
    ).toBeGreaterThan(2);
    const first = await run(source, name, repo, { stop, partBytes: 1024 });
    expect(first.cutover).toBeNull();
    // The tenant object starts again from storage, as after a crash.
    await evict(dev, orgId);
    const second = await run(source, name, repo, { partBytes: 1024 });
    expect(mainVersion(second)).toBe(2);
    // Files the first run sealed are not sent again.
    expect(second.finished?.files).toBe(5);
    expect(second.finished?.missing).toBe(missing);
    for (const [path, text] of [
      ['a.txt', 'two\n'],
      ['b.txt', 'bee\n'],
      ['d.txt', 'dee\n'],
    ] as const) {
      const raw = await alice.fetch(`/api/raw/${org}/${repo}/${path}`);
      expect(raw.status).toBe(200);
      expect(await raw.text()).toBe(text);
    }
  },
  240_000
);

test('a repository changed after its migration comes over again after a rollback', async () => {
  const source = keyless(
    `http://keyless-${crypto.randomUUID().slice(0, 6)}.test`
  );
  const author = await Author.create(source, owner, 'acme/web');
  await author.publish({ 'a.txt': 'one\n' });
  expect(await migrate(source, 'acme/web')).toBe(1);

  // Work goes on at the keyless server.
  await author.publish({ 'a.txt': 'two\n', 'b.txt': 'new\n' });
  const hub = new HubClient(dev.base, owner);
  expect(
    await refusedWith(
      hub.prepare(at('web'), { server: source.url, repo: 'acme/web' })
    )
  ).toBe('409 exists');
  expect((await alice.fetch(`/api/raw/${org}/web/b.txt`)).status).toBe(404);

  // Rolling back and migrating the same source again brings version 2 over.
  const service = await hub.prepare(at('other'), {
    server: source.url,
    repo: 'acme/web',
  });
  const token = await hub.issue(at('web'), service);
  await hub.migration(at('web'), token, service).rollback();
  expect(await migrate(source, 'acme/web')).toBe(2);
  const raw = await alice.fetch(`/api/raw/${org}/web/b.txt`);
  expect(raw.status).toBe(200);
  expect(await raw.text()).toBe('new\n');
  expect(await (await alice.fetch(`/api/raw/${org}/web/a.txt`)).text()).toBe(
    'two\n'
  );
}, 240_000);

async function newSource(name: string, files: Record<string, string>) {
  const source = keyless(
    `http://keyless-${crypto.randomUUID().slice(0, 6)}.test`
  );
  const author = await Author.create(source, owner, name);
  await author.publish(files);
  return source;
}

async function sql<T>(run: (db: postgres.Sql) => Promise<T>): Promise<T> {
  const db = postgres(dev.postgres.url, { max: 1 });
  try {
    return await run(db);
  } finally {
    await db.end();
  }
}

test('a cutover whose Postgres write failed is recorded by the next prepare', async () => {
  const source = await newSource('acme/docs', { 'readme.md': '# docs\n' });
  expect(await migrate(source, 'acme/docs', 'docs')).toBe(1);
  // As if the tenant cut over but the hub's own write was lost.
  await sql(
    (db) =>
      db`update repository set cutover_at = null where org = ${orgId} and name = 'docs'`
  );
  const hub = new HubClient(dev.base, owner);
  expect(
    await refusedWith(
      hub.prepare(at('docs'), { server: source.url, repo: 'acme/docs' })
    )
  ).toBe('409 exists');
  const [row] = await sql(
    (db) => db<{ cutover_at: Date | null }[]>`
    select cutover_at from repository where org = ${orgId} and name = 'docs'`
  );
  expect(row?.cutover_at).not.toBeNull();
}, 240_000);

test('rolling back a reservation no migration used frees the name for any source', async () => {
  const first = await newSource('acme/one', { 'a.txt': 'one\n' });
  const second = await newSource('acme/two', { 'b.txt': 'two\n' });
  const hub = new HubClient(dev.base, owner);
  const service = await hub.prepare(at('spare'), {
    server: first.url,
    repo: 'acme/one',
  });
  // Another source cannot take the name while it is reserved.
  expect(
    await refusedWith(
      hub.prepare(at('spare'), { server: second.url, repo: 'acme/two' })
    )
  ).toBe('409 pending');
  const token = await hub.issue(at('spare'), service);
  expect(
    await refusedWith(hub.migration(at('spare'), token, service).rollback())
  ).toBe('ok');
  const rows = await sql(
    (db) => db`
    select 1 from repository where org = ${orgId} and name = 'spare'`
  );
  expect(rows).toHaveLength(0);
  expect(await migrate(second, 'acme/two', 'spare')).toBe(1);
}, 240_000);
