import { Identity, ready } from '@thaddeus.run/identity';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { openSession, WorkspaceClient } from '../src';
import { editor, everything, id, put, refused, tempDir, text } from './helpers';

const SERVICE = join(import.meta.dir, 'fixtures', 'service-process.ts');
const AGENT = join(import.meta.dir, 'fixtures', 'agent-process.ts');

await ready();

interface Answer {
  ok: boolean;
  value?: unknown;
  status?: number;
  code?: string;
  details?: unknown;
}

let stop: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const one of stop) await one();
  stop = [];
});

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
  const { port } = probe;
  void probe.stop(true);
  return port as number;
};

async function serve(
  dir: string,
  port: number,
  env: Record<string, string> = {}
) {
  const child = Bun.spawn(['bun', SERVICE, 'serve', dir, String(port)], {
    stdout: 'pipe',
    stderr: 'inherit',
    env: { ...process.env, ...env },
  });
  const end = async () => {
    child.kill('SIGKILL');
    await child.exited;
  };
  stop.push(end);
  const reader = child.stdout.getReader();
  let said = '';
  try {
    while (!said.includes('listening')) {
      const { value, done } = await reader.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
  } finally {
    reader.releaseLock();
  }
  expect(said).toContain('listening');
  return { child, end };
}

function agentDid(home: string): string {
  mkdirSync(home, { recursive: true });
  return Bun.spawnSync(['bun', AGENT, 'did', home]).stdout.toString().trim();
}

function act(
  home: string,
  target: { url: string; token: string },
  steps: Record<string, unknown>[]
): Answer[] {
  const result = Bun.spawnSync(['bun', AGENT, 'run', home], {
    stdin: new TextEncoder().encode(
      JSON.stringify({ ...target, tenant: 'acme', repo: 'web', steps })
    ),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.stderr.toString()).toBe('');
  return result.stdout
    .toString()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Answer);
}

describe('separate service and agent processes over HTTP and FileBackend', () => {
  test('THA-11: a landing waits for an explicit boundary, even across a lost reply and restart', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const service = Bun.spawnSync(['bun', SERVICE, 'setup', dir])
        .stdout.toString()
        .trim();
      const principal = Identity.fromSeed(
        new Uint8Array(readFileSync(join(dir, 'member.key')))
      );
      const port = freePort();
      const target = {
        url: `http://127.0.0.1:${port}/acme`,
        tenant: 'acme',
        repo: 'web',
      };
      let running = await serve(dir, port);
      const connect = async () => {
        const key = Identity.create();
        const { token } = await openSession({
          ...target,
          service,
          principal,
          subject: key.did,
          grants: everything(),
        });
        return new WorkspaceClient({ ...target, key, token });
      };
      const owner = await connect();
      const other = await connect();
      const ws = await owner.create();
      const read = async (path: string) =>
        text((await owner.readFile(ws.id, path))?.bytes);
      const land = async (path: string, value: string) => {
        const { id } = await other.create();
        await other.write(id, [put(path, value), put('sibling', value)]);
        await other.checkpoint(id, 'shared');
        await other.propose(id, 'shared');
        return other.land(id, 'shared');
      };
      await owner.write(ws.id, [put('draft', 'first')]);
      await owner.checkpoint(ws.id, 'tested');
      const original = await owner.checkpoints(ws.id);
      const [edit, landed] = await Promise.all([
        owner.write(ws.id, [put('draft', 'dirty')]),
        land('incoming', 'one'),
      ]);
      expect(await owner.get(ws.id)).toMatchObject({
        base: ws.base,
        seq: edit.seq,
      });
      expect(await owner.readFile(ws.id, 'incoming')).toBeNull();
      await refused(
        owner.updateBase(ws.id, { expect: { seq: 1 }, retry: 'old' }),
        'stale_write'
      );
      const signal = { expect: { seq: edit.seq }, retry: 'safe' };
      await refused(other.updateBase(ws.id, signal), 'not_found');
      await running.end();
      running = await serve(dir, port, { DIE_AFTER_JOURNAL: '1' });
      expect((await owner.get(ws.id)).base).toEqual(ws.base);
      expect(
        await owner.updateBase(ws.id, signal).catch((error: unknown) => error)
      ).toBeInstanceOf(Error);
      await running.child.exited;
      expect(running.child.signalCode).toBe('SIGKILL');
      running = await serve(dir, port);
      const next = await land('draft', 'two');
      const advanced = await owner.updateBase(ws.id, signal);
      expect(advanced).toMatchObject({
        state: 'advanced',
        from: ws.base,
        to: { head: landed.head },
        retried: true,
        seq: edit.seq + 1,
      });
      expect(await read('incoming')).toBe('one');
      expect(await read('draft')).toBe('dirty');
      expect(await owner.checkpoints(ws.id)).toEqual(original);
      await refused(owner.propose(ws.id, 'tested'), 'stale_base');
      const paused = await owner.updateBase(ws.id, {
        expect: { seq: advanced.seq },
        retry: 'next',
      });
      expect(paused).toMatchObject({
        state: 'paused',
        from: advanced.to,
        to: { head: next.head },
      });
      await running.end();
      await serve(dir, port);
      const replay = await owner.sync(ws.id, { after: edit });
      expect(replay.entries).toMatchObject([
        {
          seq: advanced.seq,
          changes: null,
          baseUpdate: { state: 'advanced', to: advanced.to },
        },
      ]);
      expect(replay.more).toBe(true);
      const rest = await owner.sync(ws.id, { after: replay.through });
      expect(rest.entries).toMatchObject([
        { seq: paused.seq, changes: [], baseUpdate: { state: 'paused' } },
      ]);
      expect(rest.more).toBe(false);
      expect(await owner.get(ws.id)).toMatchObject({
        base: advanced.to,
        baseUpdate: { state: 'paused', from: advanced.to, to: paused.to },
      });
      expect(await read('sibling')).toBe('one');
      expect(await read('draft')).toBe('dirty');
      expect((await owner.changes(ws.id)).changes.map((c) => c.path)).toEqual([
        'draft',
      ]);
    } finally {
      for (const one of stop) await one();
      stop = [];
      cleanup();
    }
  }, 30_000);

  test('agents isolate, share, recover from SIGKILL restart and deduplicate mid-write crash retries', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const serviceDid = Bun.spawnSync(['bun', SERVICE, 'setup', dir])
        .stdout.toString()
        .trim();
      expect(serviceDid).toMatch(/^did:key:/);
      const member = Identity.fromSeed(
        new Uint8Array(readFileSync(join(dir, 'member.key')))
      );
      const port = freePort();
      const url = `http://127.0.0.1:${port}/acme`;
      let running = await serve(dir, port);

      const h1 = join(dir, 'agent-one');
      const h2 = join(dir, 'agent-two');
      const [d1, d2] = [agentDid(h1), agentDid(h2)];
      const tokenFor = async (did: string) =>
        (
          await openSession({
            url,
            tenant: 'acme',
            service: serviceDid,
            principal: member,
            subject: did,
            grants: editor(),
          })
        ).token;
      const one = { url, token: await tokenFor(d1) };
      const two = { url, token: await tokenFor(d2) };

      const [who, made] = act(h1, one, [
        { call: 'session', scope: 'edit' },
        { call: 'create', name: 'agent one', retry: 'ws-one' },
      ]);
      expect(who?.value).toMatchObject({
        principal: member.did,
        subject: d1,
        kind: 'agent',
      });
      const ws1 = (made?.value as { id: string }).id;
      const ws2 = (
        act(h2, two, [{ call: 'create', name: 'agent two' }])[0]?.value as {
          id: string;
        }
      ).id;

      const first = act(h1, one, [
        {
          call: 'write',
          workspace: ws1,
          retry: 'one-1',
          edits: [{ path: 'src/one.rs', text: 'fn one() {}\n' }],
        },
        {
          call: 'patch',
          workspace: ws1,
          path: 'src/main.rs',
          find: 'run();',
          replace: 'run(); one();',
        },
        { call: 'read', workspace: ws1, path: 'src/main.rs' },
        { call: 'changes', workspace: ws1 },
      ]);
      expect(first.map((a) => a.ok)).toEqual([true, true, true, true]);
      expect((first[2]?.value as { text: string }).text).toBe(
        'fn main() { run(); one(); }\n'
      );
      expect(first[3]?.value).toEqual(['src/main.rs', 'src/one.rs']);

      const isolated = act(h2, two, [
        { call: 'read', workspace: ws2, path: 'src/one.rs' },
        { call: 'get', workspace: ws1 },
        {
          call: 'write',
          workspace: ws1,
          edits: [{ path: 'src/one.rs', text: 'two\n' }],
        },
        { call: 'list' },
      ]);
      expect(isolated[0]?.value).toBeNull();
      expect(isolated.slice(1, 3).map((a) => [a.status, a.code])).toEqual([
        [404, 'not_found'],
        [404, 'not_found'],
      ]);
      expect(isolated[3]?.value).toEqual([ws2]);

      // Share ws1 with agent two; stale write gets 409, patch on top succeeds.
      const mainId = id('fn main() { run(); one(); }\n');
      expect(
        act(h1, one, [
          {
            call: 'share',
            workspace: ws1,
            expectedVersion: 0,
            members: [{ did: d2, scopes: ['read', 'edit'], paths: ['src/**'] }],
          },
        ])[0]?.ok
      ).toBe(true);
      const shared = act(h2, two, [
        {
          call: 'write',
          workspace: ws1,
          edits: [
            {
              path: 'src/main.rs',
              text: 'two\n',
              expect: id('fn main() { run(); }\n'),
            },
          ],
        },
        {
          call: 'patch',
          workspace: ws1,
          path: 'src/main.rs',
          expect: mainId,
          find: 'one();',
          replace: 'one(); two();',
        },
      ]);
      expect(shared[0]).toMatchObject({
        ok: false,
        status: 409,
        code: 'stale_write',
      });
      expect(shared[1]?.ok).toBe(true);

      // SIGKILL service -> no_answer -> restart preserves state and retry idempotency.
      await running.end();
      expect(act(h1, one, [{ call: 'get', workspace: ws1 }])[0]?.code).toBe(
        'no_answer'
      );
      running = await serve(dir, port);
      const afterRestart = act(h1, one, [
        { call: 'get', workspace: ws1 },
        { call: 'read', workspace: ws1, path: 'src/main.rs' },
        {
          call: 'write',
          workspace: ws1,
          retry: 'one-1',
          edits: [{ path: 'src/one.rs', text: 'fn one() {}\n' }],
        },
      ]);
      expect(afterRestart[0]?.value).toMatchObject({ seq: 3, changed: 2 });
      expect((afterRestart[1]?.value as { text: string }).text).toBe(
        'fn main() { run(); one(); two(); }\n'
      );
      expect(afterRestart[2]?.value).toMatchObject({ seq: 1, retried: true });

      // Kill the service immediately after journal creation. A fresh agent
      // has only its local store, not the original bytes, retry id or name.
      await running.end();
      running = await serve(dir, port, { DIE_AFTER_JOURNAL: '1' });
      const cut = act(h2, two, [
        {
          call: 'autosave',
          workspace: ws2,
          path: 'notes/cut.md',
          text: 'cut\n',
          name: 'cut',
        },
      ]);
      expect(cut[0]).toEqual({ ok: false, status: 0, code: 'no_answer' });
      await running.child.exited;
      expect(running.child.signalCode).toBe('SIGKILL');
      running = await serve(dir, port);
      const resent = act(h2, two, [
        { call: 'resume', workspace: ws2 },
        { call: 'read', workspace: ws2, path: 'notes/cut.md' },
      ]);
      expect(resent[0]?.value).toMatchObject({
        state: 'checkpointed',
        checkpoint: 'cut',
        seq: 1,
        clientSeq: 1,
      });
      expect(resent[1]?.value).toMatchObject({ text: 'cut\n' });

      // Kill the agent before the timer fires. On restart it sends the
      // unsent draft as the next batch in the same stream.
      const killed = Bun.spawnSync(['bun', AGENT, 'run', h2], {
        stdin: new TextEncoder().encode(
          JSON.stringify({
            ...two,
            tenant: 'acme',
            repo: 'web',
            steps: [
              {
                call: 'autosave',
                workspace: ws2,
                path: 'notes/cut.md',
                text: 'next',
                dieAfterEdit: true,
              },
            ],
          })
        ),
      });
      expect(killed.signalCode).toBe('SIGKILL');
      const recovered = act(h2, two, [
        { call: 'get', workspace: ws2 },
        { call: 'resume', workspace: ws2 },
        { call: 'read', workspace: ws2, path: 'notes/cut.md' },
      ]);
      expect(recovered[0]?.value).toMatchObject({ seq: 1 });
      expect(recovered[1]?.value).toMatchObject({
        state: 'saved',
        seq: 2,
        clientSeq: 2,
      });
      expect(recovered[2]?.value).toMatchObject({ text: 'next' });
    } finally {
      for (const one of stop) await one();
      stop = [];
      cleanup();
    }
  }, 120_000);
});
