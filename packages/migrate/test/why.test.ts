import { Identity } from '@thaddeus.run/identity';
import { decodeHeadRecord } from '@thaddeus.run/log';
import { signProvenance, verifyProvenance } from '@thaddeus.run/provenance';
import { decodeRecord, encodeRecord } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import { Migrator, transfer, WHY_PAGE } from '../src';
import {
  Author,
  buildPatches,
  keyless,
  readOnly,
  readSource,
  refused,
  service,
  steps,
  tenant,
} from './helpers';

// A keyless repository with four published versions on main, migrated and
// cut over. Version 0 is the empty tree `createRepo` signs.
//   1. the owner adds README.md, docs/guide.md and src/main.rs, with a why
//      and a task
//   2. an agent the owner delegated to adds src/lib.rs and changes
//      src/main.rs; the agent signs the why as agent:fixer@1
//   3. the owner deletes README.md and changes docs/guide.md, with no why
//   4. the owner changes src/main.rs with a why
async function migrated() {
  const owner = Identity.create();
  const agent = Identity.create();
  const server = keyless();
  const web = await Author.create(server, owner, 'acme/web');
  await web.publish(
    {
      'README.md': 'hello readme',
      'docs/guide.md': 'guide one',
      'src/main.rs': 'fn main() {}',
    },
    'main',
    { intent: 'start the app', task: 'THA-1' }
  );
  await web.publish(
    { 'src/main.rs': 'fn main() { run() }', 'src/lib.rs': 'pub fn run() {}' },
    'main',
    {
      intent: 'split run out of main',
      reasoning: 'main grew too long to test',
      actorKind: 'agent:fixer@1',
      actor: agent,
    }
  );
  await web.publish({ 'README.md': null, 'docs/guide.md': 'guide two' });
  await web.publish({ 'src/main.rs': 'fn main() { run(); }' }, 'main', {
    intent: 'end main with a semicolon',
  });
  const s = await service();
  await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
  const source = await readSource(server, owner, 'acme/web');
  const token = source.consent(owner, {
    service: s.authority.did,
    tenant: 'acme',
    repo: 'web',
  });
  const st = await steps(s, owner, 'acme', 'web');
  await s.migrator.begin(st.edit, token, source.evidence);
  await transfer(source, owner, s.migrator, st.edit, token);
  await buildPatches(s.migrator, st);
  await s.migrator.verify(st.read);
  await s.migrator.cutover(st.integrate, await source.latest());
  return { owner, agent, s, st, source, token };
}

const paths = (why: { ops: readonly { op: { path: string } }[] }) =>
  why.ops.map((o) => o.op.path);

describe('why a migrated version changed', () => {
  test('a version answers its records and the claims on what it added', async () => {
    const { owner, s, st, source } = await migrated();
    const why = await s.migrator.why(st.read, 'main', 1);
    expect(why.version).toBe(1);
    // The service's own record of the version, requested by the owner's
    // credential, with no actor signature.
    const record = await s.authority.headAt('acme', 'web', 'main', 1);
    expect(why.recorded).toEqual({
      id: record?.id ?? '',
      service: s.authority.did,
      at: record?.at ?? 0,
      requestedBy: {
        principal: owner.did,
        subject: owner.did,
        kind: 'human',
        credential: record?.requestedBy.credential ?? '',
      },
      signedBy: [],
    });
    // The owner-signed head record the version reproduces.
    const main = source.views.find((v) => v.view === 'main');
    expect(why.source?.id).toBe(main?.history[1]?.head);
    expect(why.source?.owner).toBe(owner.did);
    const decoded = why.source === null ? null : decodeHeadRecord(why.source);
    expect(decoded?.version).toBe(1);
    expect(paths(why).sort()).toEqual([
      'README.md',
      'docs/guide.md',
      'src/main.rs',
    ]);
    for (const { op, provenance } of why.ops) {
      expect(op.author).toBe(owner.did);
      expect(provenance).toHaveLength(1);
      const [p] = provenance;
      expect(p?.op).toBe(op.id);
      expect(p?.actor).toBe(owner.did);
      expect(p?.actor_kind).toBe('human');
      expect(p?.intent).toBe('start the app');
      expect(p?.task).toBe('THA-1');
      expect(p !== undefined && verifyProvenance(p)).toBe(true);
    }
    expect(why.total).toBe(3);
    expect(why.unexplained).toBe(0);
    expect(why.hidden).toBe(0);
  });

  test('a claim an agent signed names the agent and its kind', async () => {
    const { owner, agent, s, st } = await migrated();
    const why = await s.migrator.why(st.read, 'main', 2);
    expect(paths(why).sort()).toEqual(['src/lib.rs', 'src/main.rs']);
    for (const { op, provenance } of why.ops) {
      // The owner wrote the operations; the agent signed why.
      expect(op.author).toBe(owner.did);
      expect(provenance.map((p) => p.actor)).toEqual([agent.did]);
      expect(provenance[0]?.actor_kind).toBe('agent:fixer@1');
      expect(provenance[0]?.reasoning).toBe('main grew too long to test');
    }
  });

  test('a version with no why counts what it added and lists nothing', async () => {
    const { s, st } = await migrated();
    const why = await s.migrator.why(st.read, 'main', 3);
    expect(why.ops).toEqual([]);
    expect(why.total).toBe(0);
    // Deleting README.md and changing docs/guide.md: two operations.
    expect(why.unexplained).toBe(2);
    expect(why.hidden).toBe(0);
    expect(why.source?.version).toBe(3);
  });

  test('version 0 is the empty tree and added nothing', async () => {
    const { s, st } = await migrated();
    const why = await s.migrator.why(st.read, 'main', 0);
    expect(why.ops).toEqual([]);
    expect(why.total + why.unexplained + why.hidden).toBe(0);
    expect(why.source?.version).toBe(0);
  });

  test('every operation belongs to exactly one version', async () => {
    const { s, st, source } = await migrated();
    const seen = new Map<string, number>();
    for (let v = 0; v <= 4; v++) {
      const why = await s.migrator.why(st.read, 'main', v);
      for (const { op } of why.ops) {
        expect(seen.has(op.id)).toBe(false);
        seen.set(op.id, v);
      }
    }
    // Every operation with a why, in versions 1, 2 and 4.
    const claimed = new Set(source.evidence.provenance.map((p) => p.op));
    expect(new Set(seen.keys())).toEqual(claimed);
    expect([...seen.values()].sort((a, b) => a - b)).toEqual([
      1, 1, 1, 2, 2, 4,
    ]);
  });

  test('a path the reader may not read is counted, never named', async () => {
    const { owner, s, st } = await migrated();
    const src = await readOnly(s, owner, ['src/**']);
    const one = await s.migrator.why(src, 'main', 1);
    expect(paths(one)).toEqual(['src/main.rs']);
    expect(one.total).toBe(1);
    expect(one.hidden).toBe(2);
    const json = JSON.stringify(one);
    expect(json).not.toContain('README.md');
    expect(json).not.toContain('docs/guide.md');
    // A version that changed only paths outside the grant.
    const three = await s.migrator.why(src, 'main', 3);
    expect(three.ops).toEqual([]);
    expect(three.unexplained).toBe(0);
    expect(three.hidden).toBe(2);
    // An exclusion wins over the grant, as it does for every read.
    const except = await readOnly(s, owner, ['**'], ['src/lib.rs']);
    const two = await s.migrator.why(except, 'main', 2);
    expect(paths(two)).toEqual(['src/main.rs']);
    expect(two.hidden).toBe(1);
    // The full read still sees everything.
    expect((await s.migrator.why(st.read, 'main', 2)).hidden).toBe(0);
  });

  test('the operations with a why come a page at a time', async () => {
    const { s, st } = await migrated();
    const all = await s.migrator.why(st.read, 'main', 1);
    const first = await s.migrator.why(st.read, 'main', 1, 0, 2);
    const rest = await s.migrator.why(st.read, 'main', 1, 2, 2);
    expect(first.ops).toHaveLength(2);
    expect(rest.ops).toHaveLength(1);
    expect(first.total).toBe(3);
    expect(rest.total).toBe(3);
    expect([...first.ops, ...rest.ops]).toEqual([...all.ops]);
    // Past the end is an empty page, not a refusal.
    expect((await s.migrator.why(st.read, 'main', 1, 3)).ops).toEqual([]);
    // A limit over WHY_PAGE answers WHY_PAGE at most.
    expect(
      (await s.migrator.why(st.read, 'main', 1, 0, WHY_PAGE * 10)).ops
    ).toHaveLength(3);
    await refused(s.migrator.why(st.read, 'main', 1, -1), 'malformed');
    await refused(s.migrator.why(st.read, 'main', 1, 0, 0), 'malformed');
  });

  test('a page ends once its claims pass the text budget, and the next goes on', async () => {
    const { s, st } = await migrated();
    // A budget of one byte: every page ends after its first operation.
    const small = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      whyBytes: 1,
    });
    const all = await s.migrator.why(st.read, 'main', 1);
    const read = [];
    for (let from = 0; from < all.total; ) {
      const page = await small.why(st.read, 'main', 1, from);
      expect(page.ops).toHaveLength(1);
      expect(page.total).toBe(3);
      read.push(...page.ops);
      from += page.ops.length;
    }
    expect(read).toEqual([...all.ops]);
  });

  test('a version the view does not have is refused', async () => {
    const { s, st } = await migrated();
    await refused(s.migrator.why(st.read, 'main', 5), 'not_in_evidence');
    await refused(s.migrator.why(st.read, 'main', -1), 'not_in_evidence');
    await refused(s.migrator.why(st.read, 'other', 1), 'wrong_state');
  });

  test('only a read authorization asks why', async () => {
    const { s, st } = await migrated();
    await refused(s.migrator.why(st.edit, 'main', 1), 'scope_denied');
  });

  test('a repository that is not cut over answers no why', async () => {
    const owner = Identity.create();
    const server = keyless();
    const web = await Author.create(server, owner, 'acme/web');
    await web.publish({ 'a.txt': 'a' }, 'main', { intent: 'add a' });
    const s = await service();
    await tenant(s, 'acme', [{ who: owner, repos: ['web'] }]);
    const source = await readSource(server, owner, 'acme/web');
    const token = source.consent(owner, {
      service: s.authority.did,
      tenant: 'acme',
      repo: 'web',
    });
    const st = await steps(s, owner, 'acme', 'web');
    await s.migrator.begin(st.edit, token, source.evidence);
    await refused(s.migrator.why(st.read, 'main', 1), 'wrong_state');
  });

  test('the first read builds the index once; a migration from before it gets one', async () => {
    const { owner, s, st } = await migrated();
    const whyKeys = async () =>
      (await s.backend.list('migrate/')).filter((k) => k.includes('/why/'));
    expect(await whyKeys()).toEqual([]);
    const first = await s.migrator.why(st.read, 'main', 2);
    const keys = await whyKeys();
    // One record per version 0 to 4, and the marker.
    expect(keys).toHaveLength(6);
    const built = keys.find((k) => k.endsWith('/built'));
    expect(built).toBeDefined();
    const before = await s.backend.get(built ?? '');
    await s.migrator.why(st.read, 'main', 3);
    expect(await s.backend.get(built ?? '')).toEqual(before);
    // A repository migrated before the index existed has none; its first
    // read builds the same answer, after the service restarts too.
    for (const key of keys) await s.backend.delete(key);
    const reopened = await s.reopen();
    const again = await steps(reopened, owner, 'acme', 'web');
    expect(await reopened.migrator.why(again.read, 'main', 2)).toEqual(first);
    expect(await whyKeys()).toEqual(keys);
  });

  test('a migration run again under its consent indexes the claims it gained', async () => {
    const { owner, s, st, source, token } = await migrated();
    expect((await s.migrator.why(st.read, 'main', 3)).total).toBe(0);
    await s.migrator.rollback(st.integrate);
    // A claim the source gained since, on the guide version 3 changed.
    const guide = source.evidence.ops
      .filter((op) => op.path === 'docs/guide.md')
      .sort((a, b) => b.lamport - a.lamport)[0];
    if (guide === undefined) throw new Error('no operation on the guide');
    const claim = signProvenance(
      {
        op: guide.id,
        actor_kind: 'human',
        intent: 'explain the guide',
        reasoning: 'explain the guide',
        task: null,
        prompt_ref: null,
        prompt: null,
      },
      owner
    );
    const evidence = {
      ...source.evidence,
      provenance: [...source.evidence.provenance, claim],
    };
    await s.migrator.begin(st.edit, token, evidence);
    await transfer(source, owner, s.migrator, st.edit, token);
    await buildPatches(s.migrator, st);
    await s.migrator.verify(st.read);
    await s.migrator.cutover(st.integrate, await source.latest());
    const three = await s.migrator.why(st.read, 'main', 3);
    expect(paths(three)).toEqual(['docs/guide.md']);
    expect(three.ops[0]?.provenance.map((p) => p.intent)).toEqual([
      'explain the guide',
    ]);
  });

  test('two first reads at once build one index', async () => {
    const { s, st } = await migrated();
    const [a, b] = await Promise.all([
      s.migrator.why(st.read, 'main', 1),
      s.migrator.why(st.read, 'main', 4),
    ]);
    expect(a.total).toBe(3);
    expect(paths(b)).toEqual(['src/main.rs']);
  });

  test('records come back as stored, so a reader sees one that was altered', async () => {
    const { s, st } = await migrated();
    const genuine = await s.migrator.why(st.read, 'main', 4);
    const claim = genuine.ops[0]?.provenance[0];
    expect(claim !== undefined && verifyProvenance(claim)).toBe(true);
    // Rewrite the stored claim's intent in place, as storage tampering would.
    let altered = false;
    for (const k of await s.backend.list('migrate/')) {
      if (!k.includes('/evidence/provenance/')) continue;
      const stored = decodeRecord((await s.backend.get(k)) ?? new Uint8Array());
      const record = (stored as { record: { op: string; intent: string } })
        .record;
      if (record.op !== genuine.ops[0]?.op.id) continue;
      await s.backend.put(
        k,
        encodeRecord({
          ...(stored as object),
          record: { ...record, intent: 'something else' },
        })
      );
      altered = true;
    }
    expect(altered).toBe(true);
    const read = await s.migrator.why(st.read, 'main', 4);
    const p = read.ops[0]?.provenance[0];
    expect(p?.intent).toBe('something else');
    expect(p !== undefined && verifyProvenance(p)).toBe(false);
  });
});
