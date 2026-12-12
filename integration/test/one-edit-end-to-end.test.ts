import {
  AgentRegistry,
  delegationPolicy,
  signDelegation,
} from '@thaddeus.run/agent';
import { Workspace } from '@thaddeus.run/fs';
import {
  HeuristicExtractor,
  SymbolGraph,
  verifySymbolOp,
} from '@thaddeus.run/graph';
import { Identity, ready } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';
import {
  blockOnConflict,
  Platform,
  restrictPaths,
} from '@thaddeus.run/platform';
import { ProvenanceLog } from '@thaddeus.run/provenance';
import { CodeDB } from '@thaddeus.run/query';
import { ReputationLog, signContribution } from '@thaddeus.run/reputation';
import { MemoryStore, publicIdentity } from '@thaddeus.run/store';
import { SemanticWatcher } from '@thaddeus.run/watch';
import { beforeAll, describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

beforeAll(async () => {
  await ready();
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

async function commitBranch(
  repo: ReturnType<Platform['createRepo']>,
  who: Identity,
  name: string,
  path: string,
  code: string
) {
  const ws = Workspace.open(repo.log, repo.store, {
    source: 'main',
    reader: who,
    name,
  });
  ws.write(path, enc(code));
  const ops = await ws.commit(who);
  return { ws, ops };
}

describe('north-star: one edit, end to end', () => {
  test('workspace edit lands under policy, persists across reopen, and mints portable attested reputation', async () => {
    const backend = new MemoryBackend();
    const [author, instance] = [Identity.create(), Identity.create()];
    const repo = await new Platform().createDurable('acme/web', backend);
    const {
      ops: [op],
    } = await commitBranch(
      repo,
      author,
      'feat/refresh',
      'src/auth.rs',
      'fn refresh() {}'
    );
    if (op === undefined || op.payload === null) {
      throw new Error('expected committed op with payload');
    }
    expect(op.author).toBe(author.did);

    const landed = await repo.land({
      from: 'feat/refresh',
      into: 'main',
      author,
      policy: blockOnConflict,
    });
    expect(landed.landed).toBe(true);
    expect(repo.log.materialize('main').get('src/auth.rs')?.op.id).toBe(op.id);
    expect(repo.store.verify(op.payload.id)).toBe(true);
    expect(repo.log.publicView(op.id).kind).toBe('open');

    const reopened = await new Platform().openDurable('acme/web', backend);
    const ref = reopened.log
      .materialize('main', author)
      .get('src/auth.rs')?.ref;
    expect(ref).toBeDefined();
    expect(dec(await reopened.store.get(ref!, author))).toBe('fn refresh() {}');

    const contrib = signContribution(
      {
        repo: repo.name,
        ref: op.id,
        kind: 'merge',
        at: '2026-06-24T00:00:00.000Z',
      },
      author,
      instance
    );
    const elsewhere = new ReputationLog();
    elsewhere.append(contrib);
    expect(elsewhere.verify(contrib)).toEqual({
      authentic: true,
      attested: true,
    });
    const profile = elsewhere.profile(author.did, new Set([instance.did]));
    expect(profile.attested.map((c) => c.ref)).toEqual([op.id]);
    expect(profile.byKind.merge).toBe(1);
  });

  test('structural rename emits watch event, binds verified provenance, and joins through CodeDB', async () => {
    const repo = new Platform().createRepo('acme/web');
    const author = Identity.create();
    const prov = new ProvenanceLog(repo.store);
    const { ws } = await commitBranch(
      repo,
      author,
      'feat/graph',
      'src/auth.rs',
      'fn refresh() {}\nfn login() {\n  refresh();\n}\n'
    );
    const graph = SymbolGraph.over(ws, { extractor: new HeuristicExtractor() });
    const id = (await graph.resolve('refresh'))!;
    expect(await graph.referencesTo(id)).toEqual([
      { symbol: id, path: 'src/auth.rs', line: 3 },
    ]);

    const watcher = await SemanticWatcher.over(graph);
    const sub = watcher.watch({ symbol: id, kinds: ['renamed'] });
    const { symbolOp, ops } = await graph.rename(id, 'refreshToken', author);
    await watcher.poll();

    expect(verifySymbolOp(symbolOp)).toBe(true);
    expect(symbolOp.symbol).toBe(id);
    const src = dec((await ws.read('src/auth.rs'))!);
    expect(src).toContain('fn refreshToken()');
    expect(src).toContain('refreshToken();');
    expect(src).not.toContain('refresh(');
    expect(await graph.resolve('refreshToken')).toBe(id);
    expect(sub.take()).toEqual([
      { kind: 'renamed', symbol: id, from: 'refresh', to: 'refreshToken' },
    ]);

    const why = await prov.record(
      ops[0],
      {
        intent: 'rename refresh → refreshToken for clarity',
        reasoning: 'the name shadowed a field; renamed the symbol',
        actorKind: 'agent:claude-code@1.2',
        task: 'Thaddeus-417',
      },
      author
    );
    expect(prov.status(why)).toBe('verified');
    expect(prov.status({ ...why, reasoning: 'lie' })).toBe('unverified');
    expect(prov.status({ ...why, actor_kind: 'human' })).toBe('unverified');

    const db = CodeDB.over({ graph, log: repo.log, provenance: prov });
    const answer = db.why(ops[0].id);
    expect(answer.verified).toBe(true);
    expect(answer.why.map((p) => p.intent)).toContain(
      'rename refresh → refreshToken for clarity'
    );
    expect((await db.callers(id)).map((c) => c.definition?.name)).toContain(
      'login'
    );
    expect(
      db.touchedSince('2000-01-01T00:00:00.000Z').map((o) => o.id)
    ).toEqual(expect.arrayContaining(ops.map((o) => o.id)));
  });

  test('standing path policy and agent delegation/revocation gate landings', async () => {
    const repo = new Platform().createRepo('acme/web');
    const [owner, stranger, agent] = [
      Identity.create(),
      Identity.create(),
      Identity.create(),
    ];
    const pathPolicy = restrictPaths({
      protect: ['src/auth/**'],
      allow: [owner.did],
      name: 'no untrusted agent may modify auth code',
    });

    await commitBranch(
      repo,
      stranger,
      'feat/evil',
      'src/auth/login.rs',
      'fn backdoor() {}'
    );
    const blocked = await repo.land({
      from: 'feat/evil',
      into: 'main',
      author: stranger,
      policy: pathPolicy,
    });
    expect(blocked.landed).toBe(false);
    expect(blocked.reason).toContain('no untrusted agent may modify auth code');
    expect(repo.log.materialize('main').has('src/auth/login.rs')).toBe(false);

    await commitBranch(
      repo,
      owner,
      'feat/fix',
      'src/auth/login.rs',
      'fn login() {}'
    );
    expect(
      (
        await repo.land({
          from: 'feat/fix',
          into: 'main',
          author: owner,
          policy: pathPolicy,
        })
      ).landed
    ).toBe(true);

    const reg = new AgentRegistry();
    reg.register(
      signDelegation(
        { agent: agent.did, paths: ['src/**'], maxChanges: 5, maxSpend: 100 },
        owner
      )
    );
    expect(reg.operatorOf(agent.did)).toBe(owner.did);
    await commitBranch(
      repo,
      agent,
      'agent/feat',
      'src/auth.rs',
      'fn refresh() {}'
    );
    expect(
      (
        await repo.land({
          from: 'agent/feat',
          into: 'main',
          author: agent,
          policy: delegationPolicy(reg),
        })
      ).landed
    ).toBe(true);
    reg.record(agent.did, 1);

    reg.revoke(agent.did);
    await commitBranch(repo, agent, 'agent/feat2', 'src/extra.rs', 'fn x() {}');
    const quarantined = await repo.land({
      from: 'agent/feat2',
      into: 'main',
      author: agent,
      policy: delegationPolicy(reg),
    });
    expect(quarantined.landed).toBe(false);
    expect(quarantined.reason).toContain('revoked');
  });

  test('capability grants and scheduled reveals control ciphertext access across principals', async () => {
    const store = new MemoryStore();
    const [author, reviewer] = [Identity.create(), Identity.create()];
    const ref = await store.put(enc('fn refresh() {}'), author);

    await store.grant(ref, reviewer.toPublic(), author);
    expect(dec(await store.get(ref, reviewer))).toBe('fn refresh() {}');

    const revealAt = '2030-01-01T00:00:00.000Z';
    await store.scheduleReveal(ref, revealAt, author);
    expect(store.verify(ref.id)).toBe(true);
    await assert.rejects(
      store.get(ref, publicIdentity(), '2026-06-23T00:00:00.000Z')
    );
    expect(dec(await store.get(ref, publicIdentity(), revealAt))).toBe(
      'fn refresh() {}'
    );
  });
});
