import { Identity, ready } from '@thaddeus.run/identity';
import { address } from '@thaddeus.run/store';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { openSession } from '../src';
import { editor, tempDir } from './helpers';

// The path an external agent takes, with nothing shared in memory: the
// service is one process over a directory, each agent is its own process
// with its own key in its own directory, and they meet over HTTP. A member
// opens a session for each agent, as a person's machine would for an agent
// it starts. The service is killed and started again partway.
const SERVICE = join(import.meta.dir, 'fixtures', 'service-process.ts');
const AGENT = join(import.meta.dir, 'fixtures', 'agent-process.ts');

await ready();
const id = (text: string): string => address(new TextEncoder().encode(text));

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

// Starts the service on `port` and waits until it listens.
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
  // Registered before the wait, so a service that never says it listens is
  // stopped too.
  const end = async () => {
    child.kill('SIGKILL');
    await child.exited;
  };
  stop.push(end);
  // The line may arrive in more than one chunk.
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
  const result = Bun.spawnSync(['bun', AGENT, 'did', home]);
  return result.stdout.toString().trim();
}

// Runs steps as the agent whose key is in `home`, in a process of its own.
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

describe('agents as separate processes over HTTP', () => {
  test('two agents work in their own workspaces, share one, and go on after the service is killed', async () => {
    const { dir, cleanup } = tempDir();
    try {
      const setup = Bun.spawnSync(['bun', SERVICE, 'setup', dir]);
      const service = setup.stdout.toString().trim();
      expect(service).toMatch(/^did:key:/);
      const member = Identity.fromSeed(
        new Uint8Array(readFileSync(join(dir, 'member.key')))
      );
      const port = freePort();
      const url = `http://127.0.0.1:${port}/acme`;
      let running = await serve(dir, port);

      // Two agents, each with a key the service has never seen, and a
      // session the member opens for each.
      const homes = [join(dir, 'agent-one'), join(dir, 'agent-two')];
      const dids = homes.map(agentDid);
      expect(dids[0]).not.toBe(dids[1]);
      const session = async (did: string) =>
        (
          await openSession({
            url,
            tenant: 'acme',
            service,
            principal: member,
            subject: did,
            grants: editor(),
          })
        ).token;
      const one = { url, token: await session(dids[0]) };
      const two = { url, token: await session(dids[1]) };
      const [h1, h2] = homes as [string, string];

      const [who, made] = act(h1, one, [
        { call: 'session', scope: 'edit' },
        { call: 'create', name: 'agent one', retry: 'ws-one' },
      ]);
      expect(who?.value).toMatchObject({
        principal: member.did,
        subject: dids[0],
        kind: 'agent',
      });
      const ws1 = (made?.value as { id: string }).id;
      const ws2 = (
        act(h2, two, [{ call: 'create', name: 'agent two' }])[0]?.value as {
          id: string;
        }
      ).id;

      // Each edits its own workspace.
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

      // The second agent sees none of it, and cannot reach it.
      const second = act(h2, two, [
        { call: 'read', workspace: ws2, path: 'src/main.rs' },
        { call: 'read', workspace: ws2, path: 'src/one.rs' },
        { call: 'get', workspace: ws1 },
        { call: 'read', workspace: ws1, path: 'src/one.rs' },
        {
          call: 'write',
          workspace: ws1,
          edits: [{ path: 'src/one.rs', text: 'two was here\n' }],
        },
        { call: 'list' },
      ]);
      expect((second[0]?.value as { text: string }).text).toBe(
        'fn main() { run(); }\n'
      );
      expect(second[1]?.value).toBeNull();
      expect(second.slice(2, 5).map((a) => [a.status, a.code])).toEqual([
        [404, 'not_found'],
        [404, 'not_found'],
        [404, 'not_found'],
      ]);
      expect(second[5]?.value).toEqual([ws2]);

      // The first shares its workspace; both edit one file.
      const main = id('fn main() { run(); one(); }\n');
      expect(
        act(h1, one, [
          {
            call: 'share',
            workspace: ws1,
            expectedVersion: 0,
            members: [
              { did: dids[1], scopes: ['read', 'edit'], paths: ['src/**'] },
            ],
          },
        ])[0]?.ok
      ).toBe(true);
      const stale = act(h2, two, [
        { call: 'read', workspace: ws1, path: 'src/main.rs' },
        {
          call: 'write',
          workspace: ws1,
          edits: [
            {
              path: 'src/main.rs',
              text: 'fn main() { two(); }\n',
              expect: id('fn main() { run(); }\n'),
            },
          ],
        },
        {
          call: 'patch',
          workspace: ws1,
          path: 'src/main.rs',
          expect: main,
          find: 'one();',
          replace: 'one(); two();',
        },
      ]);
      expect((stale[0]?.value as { contentId: string }).contentId).toBe(main);
      expect(stale[1]).toEqual({
        ok: false,
        status: 409,
        code: 'stale_write',
        details: {
          seq: 2,
          conflicts: [
            {
              path: 'src/main.rs',
              expected: id('fn main() { run(); }\n'),
              actual: main,
            },
          ],
        },
      });
      expect(stale[2]?.ok).toBe(true);

      // The service is killed and started again on the same directory.
      await running.end();
      expect(act(h1, one, [{ call: 'get', workspace: ws1 }])[0]?.code).toBe(
        'no_answer'
      );
      running = await serve(dir, port);
      const after = act(h1, one, [
        { call: 'get', workspace: ws1 },
        { call: 'read', workspace: ws1, path: 'src/main.rs' },
        {
          call: 'write',
          workspace: ws1,
          retry: 'one-1',
          edits: [{ path: 'src/one.rs', text: 'fn one() {}\n' }],
        },
      ]);
      expect(after[0]?.value).toMatchObject({ seq: 3, changed: 2 });
      expect((after[1]?.value as { text: string }).text).toBe(
        'fn main() { run(); one(); two(); }\n'
      );
      // The first write, sent again after the restart, is not made twice.
      expect(after[2]?.value).toMatchObject({ seq: 1, retried: true });

      // The service dies in the middle of a write: after the journal entry
      // exists and before it answers.
      await running.end();
      running = await serve(dir, port, { DIE_AFTER_JOURNAL: '1' });
      const cut = act(h2, two, [
        {
          call: 'write',
          workspace: ws2,
          retry: 'two-cut',
          edits: [{ path: 'notes/cut.md', text: 'written as it died\n' }],
        },
      ]);
      expect(cut[0]).toEqual({ ok: false, status: 0, code: 'no_answer' });
      await running.child.exited;
      expect(running.child.signalCode).toBe('SIGKILL');
      running = await serve(dir, port);
      const resent = act(h2, two, [
        {
          call: 'write',
          workspace: ws2,
          retry: 'two-cut',
          edits: [{ path: 'notes/cut.md', text: 'written as it died\n' }],
        },
        { call: 'get', workspace: ws2 },
        { call: 'read', workspace: ws2, path: 'notes/cut.md' },
      ]);
      expect(resent[0]?.value).toMatchObject({ seq: 1, retried: true });
      expect(resent[1]?.value).toMatchObject({ seq: 1, changed: 1 });
      expect((resent[2]?.value as { text: string }).text).toBe(
        'written as it died\n'
      );
    } finally {
      for (const one of stop) await one();
      stop = [];
      cleanup();
    }
  }, 120_000);
});
