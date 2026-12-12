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
  test('answers attribution, agent claims, unexplained/empty versions, path redaction, pagination, text budget, and refusals', async () => {
    const { owner, agent, s, st, source } = await migrated();

    // Concurrent first reads build a single index.
    const [v1, v4] = await Promise.all([
      s.migrator.why(st.read, 'main', 1),
      s.migrator.why(st.read, 'main', 4),
    ]);
    const record = await s.authority.headAt('acme', 'web', 'main', 1);
    expect(v1.recorded).toEqual({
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
    const main = source.views.find((v) => v.view === 'main');
    expect(v1.source?.id).toBe(main?.history[1]?.head);
    expect(decodeHeadRecord(v1.source!).version).toBe(1);
    expect(paths(v1).sort()).toEqual([
      'README.md',
      'docs/guide.md',
      'src/main.rs',
    ]);
    for (const { op, provenance } of v1.ops) {
      expect(op.author).toBe(owner.did);
      expect(provenance[0]).toMatchObject({
        op: op.id,
        actor: owner.did,
        actor_kind: 'human',
        intent: 'start the app',
        task: 'THA-1',
      });
      expect(verifyProvenance(provenance[0])).toBe(true);
    }
    expect([v1.total, v1.unexplained, v1.hidden]).toEqual([3, 0, 0]);
    expect(paths(v4)).toEqual(['src/main.rs']);

    // Agent-signed claims, unexplained v3, empty v0, and unique op assignment.
    const v2 = await s.migrator.why(st.read, 'main', 2);
    expect(paths(v2).sort()).toEqual(['src/lib.rs', 'src/main.rs']);
    for (const { op, provenance } of v2.ops) {
      expect(op.author).toBe(owner.did);
      expect(provenance[0]).toMatchObject({
        actor: agent.did,
        actor_kind: 'agent:fixer@1',
        reasoning: 'main grew too long to test',
      });
    }
    const v3 = await s.migrator.why(st.read, 'main', 3);
    expect([v3.ops.length, v3.total, v3.unexplained, v3.hidden]).toEqual([
      0, 0, 2, 0,
    ]);
    const v0 = await s.migrator.why(st.read, 'main', 0);
    expect(v0.total + v0.unexplained + v0.hidden).toBe(0);

    const seen = new Map<string, number>();
    for (const [ver, res] of [
      [0, v0],
      [1, v1],
      [2, v2],
      [3, v3],
      [4, v4],
    ] as const) {
      for (const { op } of res.ops) {
        expect(seen.has(op.id)).toBe(false);
        seen.set(op.id, ver);
      }
    }
    expect(new Set(seen.keys())).toEqual(
      new Set(source.evidence.provenance.map((p) => p.op))
    );

    // Path grants and exclusions hide restricted paths without naming them.
    const src = await readOnly(s, owner, ['src/**']);
    const one = await s.migrator.why(src, 'main', 1);
    expect(paths(one)).toEqual(['src/main.rs']);
    expect([one.total, one.hidden]).toEqual([1, 2]);
    expect(JSON.stringify(one)).not.toContain('README.md');
    expect(JSON.stringify(one)).not.toContain('docs/guide.md');
    const three = await s.migrator.why(src, 'main', 3);
    expect([three.ops.length, three.unexplained, three.hidden]).toEqual([
      0, 0, 2,
    ]);
    const except = await readOnly(s, owner, ['**'], ['src/lib.rs']);
    const two = await s.migrator.why(except, 'main', 2);
    expect(paths(two)).toEqual(['src/main.rs']);
    expect(two.hidden).toBe(1);

    // Pagination, text budget, and refusals.
    const p1 = await s.migrator.why(st.read, 'main', 1, 0, 2);
    const p2 = await s.migrator.why(st.read, 'main', 1, 2, 2);
    expect([...p1.ops, ...p2.ops]).toEqual([...v1.ops]);
    expect((await s.migrator.why(st.read, 'main', 1, 3)).ops).toEqual([]);
    expect(
      (await s.migrator.why(st.read, 'main', 1, 0, WHY_PAGE * 10)).ops
    ).toHaveLength(3);
    await refused(s.migrator.why(st.read, 'main', 1, -1), 'malformed');
    await refused(s.migrator.why(st.read, 'main', 1, 0, 0), 'malformed');

    const small = new Migrator({
      authority: s.authority,
      custody: s.custody,
      backend: s.backend,
      now: s.clock.now,
      whyBytes: 1,
    });
    const paged = [];
    for (let from = 0; from < v1.total; ) {
      const page = await small.why(st.read, 'main', 1, from);
      expect(page.ops).toHaveLength(1);
      paged.push(...page.ops);
      from += page.ops.length;
    }
    expect(paged).toEqual([...v1.ops]);

    await refused(s.migrator.why(st.read, 'main', 5), 'not_in_evidence');
    await refused(s.migrator.why(st.read, 'main', -1), 'not_in_evidence');
    await refused(s.migrator.why(st.read, 'other', 1), 'wrong_state');
    await refused(s.migrator.why(st.edit, 'main', 1), 'scope_denied');
  });

  test('builds index lazily across restart, indexes new claims after rollback/re-migration, refuses pre-cutover, and surfaces tampered claims', async () => {
    const { owner, s, st, source, token } = await migrated();
    const whyKeys = async () =>
      (await s.backend.list('migrate/')).filter((k) => k.includes('/why/'));
    expect(await whyKeys()).toEqual([]);

    const first = await s.migrator.why(st.read, 'main', 2);
    const keys = await whyKeys();
    expect(keys).toHaveLength(6);
    const built = keys.find((k) => k.endsWith('/built')) ?? '';
    const marker = await s.backend.get(built);
    await s.migrator.why(st.read, 'main', 3);
    expect(await s.backend.get(built)).toEqual(marker);

    for (const key of keys) await s.backend.delete(key);
    const reopened = await s.reopen();
    const again = await steps(reopened, owner, 'acme', 'web');
    expect(await reopened.migrator.why(again.read, 'main', 2)).toEqual(first);
    expect(await whyKeys()).toEqual(keys);

    // Tampered stored claim comes back visibly invalid to verifyProvenance.
    const genuine = await s.migrator.why(st.read, 'main', 4);
    for (const k of await s.backend.list('migrate/')) {
      if (!k.includes('/evidence/provenance/')) continue;
      const stored = decodeRecord((await s.backend.get(k)) ?? new Uint8Array());
      const rec = (stored as { record: { op: string; intent: string } }).record;
      if (rec.op !== genuine.ops[0]?.op.id) continue;
      await s.backend.put(
        k,
        encodeRecord({
          ...(stored as object),
          record: { ...rec, intent: 'tampered' },
        })
      );
    }
    const tampered = (await s.migrator.why(st.read, 'main', 4)).ops[0]
      ?.provenance[0];
    expect(tampered?.intent).toBe('tampered');
    expect(tampered !== undefined && verifyProvenance(tampered)).toBe(false);

    // Rollback refuses why, and re-migrating with a new claim indexes it.
    await s.migrator.rollback(st.integrate);
    await refused(s.migrator.why(st.read, 'main', 1), 'wrong_state');
    const guide = source.evidence.ops
      .filter((op) => op.path === 'docs/guide.md')
      .sort((a, b) => b.lamport - a.lamport)[0];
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
    await s.migrator.begin(st.edit, token, {
      ...source.evidence,
      provenance: [...source.evidence.provenance, claim],
    });
    await refused(s.migrator.why(st.read, 'main', 1), 'wrong_state');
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
});
