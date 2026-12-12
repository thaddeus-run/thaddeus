import { Identity, ready } from '@thaddeus.run/identity';
import { OpLog } from '@thaddeus.run/log';
import { MemoryBackend } from '@thaddeus.run/persist';
import { MemoryStore } from '@thaddeus.run/store';
import { beforeAll, describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import {
  canonicalProvenance,
  signProvenance,
  verifyProvenance,
} from '../src/provenance';
import { ProvenanceLog } from '../src/provenancelog';

beforeAll(async () => {
  await ready();
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const id = () => Identity.create();
const fields = (op: string) => ({
  op,
  actor_kind: 'agent:claude-code@1.2',
  intent: 'fix race',
  reasoning: 'added a mutex',
  task: 'Thaddeus-417' as string | null,
  prompt_ref: null,
  prompt: null,
});
const anOp = (store: MemoryStore, author: Identity) =>
  new OpLog(store).write('main', 'src/auth.rs', enc('fn refresh() {}'), author);

describe('Provenance record', () => {
  test('signs domain-tagged records, rejects tampering/malformed inputs, and enforces prompt pairing', () => {
    const actor = id();
    const f = fields('opid');
    const p = signProvenance(f, actor);
    expect(p).toMatchObject({
      op: 'opid',
      actor: actor.did,
      actor_kind: f.actor_kind,
    });
    expect(verifyProvenance(p)).toBe(true);
    const noTask = signProvenance({ ...f, task: null }, actor);
    expect(noTask.task).toBeNull();
    expect(verifyProvenance(noTask)).toBe(true);

    const bytes = dec(canonicalProvenance(f, 'did:key:zActor'));
    expect(bytes).toContain('thaddeus.provenance.v1');
    expect(bytes).not.toContain('thaddeus.log.op.v1');

    for (const patch of [
      { op: 'other' },
      { actor_kind: 'human' },
      { intent: 'lie' },
      { reasoning: 'lie' },
      { task: 'Thaddeus-000' },
      { prompt_ref: 'deadbeef' },
      { prompt: { id: 'x', plaintext_id: 'y' } },
      { actor: 'did:key:not-a-real-key' },
      { sig: new Uint8Array([1, 2, 3]) },
    ]) {
      expect(verifyProvenance({ ...p, ...patch })).toBe(false);
    }

    expect(() =>
      signProvenance({ ...f, prompt_ref: 'deadbeef', prompt: null }, actor)
    ).toThrow();
    expect(() =>
      signProvenance(
        { ...f, prompt_ref: null, prompt: { id: 'x', plaintext_id: 'y' } },
        actor
      )
    ).toThrow();
  });
});

describe('ProvenanceLog', () => {
  test('records verified why for distinct actors and capability-gates prompts', async () => {
    const store = new MemoryStore();
    const [human, agent, stranger] = [id(), id(), id()];
    const op = await anOp(store, human);
    const prov = new ProvenanceLog(store);

    const bare = await prov.record(
      op,
      {
        intent: 'fix race',
        reasoning: 'mutex',
        actorKind: 'agent:x@1',
        task: 'T-1',
      },
      agent
    );
    expect(bare).toMatchObject({
      op: op.id,
      actor: agent.did,
      prompt_ref: null,
      prompt: null,
    });
    expect(bare.actor).not.toBe(op.author);
    expect(prov.status(bare)).toBe('verified');

    const withPrompt = await prov.record(
      op,
      {
        intent: 'i',
        reasoning: 'r',
        actorKind: 'human',
        prompt: enc('secret hunter2'),
      },
      human
    );
    expect(withPrompt.prompt_ref).not.toBeNull();
    expect(prov.status(withPrompt)).toBe('verified');
    expect(dec(await store.get(withPrompt.prompt!, human))).toBe(
      'secret hunter2'
    );
    await assert.rejects(store.get(withPrompt.prompt!, stranger));
  });

  test('keeps invalid records labeled unverified, resists same-sig eviction, and dedups deterministically', async () => {
    for (const order of ['good-first', 'forged-first'] as const) {
      const store = new MemoryStore();
      const [actor, other] = [id(), id()];
      const op = await anOp(store, actor);
      const prov = new ProvenanceLog(store);
      const good = signProvenance(
        { ...fields(op.id), reasoning: 'real' },
        actor
      );
      const forged = { ...good, reasoning: 'forged' };
      if (order === 'good-first') {
        prov.append(good);
        prov.append(forged);
      } else {
        expect(() => prov.append(forged)).not.toThrow();
        prov.append(good);
      }
      prov.append(good);
      const recs = prov.forOp(op.id);
      expect(recs).toHaveLength(2);
      expect(
        recs
          .filter((r) => prov.status(r) === 'verified')
          .map((r) => r.reasoning)
      ).toEqual(['real']);
      expect(
        recs
          .filter((r) => prov.status(r) === 'unverified')
          .map((r) => r.reasoning)
      ).toEqual(['forged']);

      prov.append(signProvenance({ ...fields(op.id), intent: 'i2' }, other));
      const actors = prov.forOp(op.id).map((r) => r.actor);
      expect(actors).toHaveLength(3);
      expect(prov.forOp(op.id).map((r) => r.actor)).toEqual(actors);
    }
  });

  test('durably persists record() and ingest() across load() while skipping torn records', async () => {
    const backend = new MemoryBackend();
    const store = new MemoryStore();
    const author = id();
    const op = await anOp(store, author);

    const p = await new ProvenanceLog(store, backend).record(
      op,
      { intent: 'fix race', reasoning: 'mutex', actorKind: 'agent:x@1' },
      author
    );
    await new ProvenanceLog(store, backend).ingest(p);
    await backend.put('prov/torn', enc('{not valid record'));

    const reopened = await ProvenanceLog.load(store, backend);
    const records = reopened.forOp(op.id);
    expect(records).toHaveLength(1);
    expect(records[0]?.intent).toBe('fix race');
    expect(reopened.status(records[0])).toBe('verified');
  });
});
