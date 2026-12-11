// A stand-in for one trusted-service process that serves workspaces, for
// the tests where a write must survive the process that took it, and where
// one process must see what another wrote. Every mode opens the same
// FileBackend directory. A workspace's journal and membership are written
// only with atomic creates, which FileBackend makes with a hard link, so
// they hold between processes.
//
//   setup <dir>                  migrates a repository, opens a workspace as
//                                the agent and prints its id
//   write <dir> <ws> <from> <to> [die]
//                                commits writes <from>..<to>, one file each,
//                                with the retry ids w-<n>, and prints one
//                                line per acknowledged write. With `die`
//                                set to journal:<n> it dies by SIGKILL right
//                                after the journal entry of write <n> is
//                                created; with content:<n>, right after
//                                that write's content is sealed.
//   inspect <dir> <ws>           prints the workspace as a fresh process
//                                reads it
//   warm <dir> <ws>              reads the workspace, creates READY_FILE,
//                                waits for GO_FILE, then reads it again and
//                                tries a write that expects what it first
//                                read

import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { editor, holder, migrated, service, text, WallClock } from '../helpers';

await ready();

const [mode, dir = '', workspace = '', ...rest] = process.argv.slice(2);
const secret = (name: string): Uint8Array => {
  const file = join(dir, `${name}.key`);
  try {
    return new Uint8Array(readFileSync(file));
  } catch {
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    writeFileSync(file, fresh);
    return fresh;
  }
};
const agent = Identity.fromSeed(secret('agent'));

// Dies the moment the create of a key that `match` accepts has been made.
function dying(backend: FileBackend, match: (key: string) => boolean) {
  return new Proxy(backend, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = (...args: unknown[]) =>
        (value as (...a: unknown[]) => unknown).apply(target, args);
      if (prop !== 'putIfAbsent') return call;
      return async (...args: unknown[]) => {
        const result = await call(...args);
        if (match(String(args[0]))) process.kill(process.pid, 'SIGKILL');
        return result;
      };
    },
  });
}

const fileOf = (n: number): string => `work/file-${n}.txt`;
const bodyOf = (n: number): string => `write ${n}\n`;
const pad = (n: number): string => String(n).padStart(12, '0');

const die = rest[2] ?? '';
let contentCreates = 0;
const files = new FileBackend(join(dir, 'state'));
const backend =
  die === ''
    ? files
    : dying(files, (key) => {
        const [what, n] = die.split(':');
        if (what === 'journal')
          return key.endsWith(`/journal/${pad(Number(n))}`);
        // The content of write <n> is the (n - from + 1)th content create
        // this process makes.
        if (!key.includes('/content/')) return false;
        contentCreates += 1;
        return contentCreates === Number(n) - Number(rest[0]) + 1;
      });
const s = await service({
  backend: backend,
  clock: new WallClock(),
  identity: Identity.fromSeed(secret('service')),
  rootBytes: secret('root'),
});

async function inspect() {
  const me = await holder(s, agent);
  const read = await me.can('read');
  const status = await s.workspaces.get(read, workspace);
  const { changes } = await s.workspaces.changes(read, workspace);
  const contents: Record<string, string> = {};
  for (const change of changes) {
    if (change.after === null) continue;
    const { files: read1 } = await s.workspaces.read(read, workspace, {
      files: [{ path: change.path }],
    });
    contents[change.path] = text(read1[0]?.bytes);
  }
  return { seq: status.seq, head: status.head, contents };
}

if (mode === 'setup') {
  await migrated(s, [{ who: agent, grants: editor() }]);
  const me = await holder(s, agent);
  const ws = await s.workspaces.create(await me.can('edit'), { retry: 'ws' });
  console.log(ws.id);
} else if (mode === 'write') {
  const me = await holder(s, agent);
  for (let n = Number(rest[0]); n <= Number(rest[1]); n += 1) {
    const result = await s.workspaces.write(
      await me.can('edit', [fileOf(n)]),
      workspace,
      {
        retry: `w-${n}`,
        edits: [
          {
            kind: 'write',
            path: fileOf(n),
            bytes: new TextEncoder().encode(bodyOf(n)),
          },
        ],
      }
    );
    console.log(
      JSON.stringify({ n, seq: result.seq, retried: result.retried })
    );
  }
} else if (mode === 'inspect') {
  console.log(JSON.stringify(await inspect()));
} else if (mode === 'warm') {
  const before = await inspect();
  writeFileSync(process.env.READY_FILE ?? '', '');
  // Not for ever: if the test that started this process failed before it
  // wrote the file, the process ends on its own.
  const deadline = Date.now() + 60_000;
  while (!existsSync(process.env.GO_FILE ?? '')) {
    if (Date.now() > deadline) throw new Error('no GO_FILE within 60 s');
    await Bun.sleep(10);
  }
  const after = await inspect();
  const me = await holder(s, agent);
  let stale: unknown = null;
  try {
    await s.workspaces.write(await me.can('edit', ['warm.txt']), workspace, {
      retry: 'warm',
      expect: { seq: before.seq },
      edits: [
        { kind: 'write', path: 'warm.txt', bytes: new Uint8Array([119]) },
      ],
    });
  } catch (error) {
    const refusal = error as { code?: string; details?: unknown };
    stale = { code: refusal.code, details: refusal.details };
  }
  console.log(JSON.stringify({ before, after, stale }));
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
