// The trusted service as one process that serves the workspace API over
// HTTP, for the tests and runs where agents are other processes.
//
//   setup <dir>            migrates a repository into <dir>/state, writes
//                          the member's key to <dir>/member.key and prints
//                          the service's DID. The member may read, edit and
//                          integrate everywhere.
//   serve <dir> <port> [host]
//                          serves the API on <host>:<port> (127.0.0.1 unless
//                          given) and prints `listening` once it answers.
//                          With DIE_AFTER_JOURNAL=<n> in the environment it
//                          dies by SIGKILL right after it creates the <n>th
//                          journal entry of this process, before it answers.

import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createWorkspaceHandler } from '../../src';
import { everything, migrated, service, WallClock } from '../helpers';

await ready();

const [mode, dir = '', port = '0', host = '127.0.0.1'] = process.argv.slice(2);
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

const dieAfter = Number(process.env.DIE_AFTER_JOURNAL ?? '0');
let journalCreates = 0;
const files = new FileBackend(join(dir, 'state'));
const backend =
  dieAfter === 0
    ? files
    : new Proxy(files, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (typeof value !== 'function') return value;
          const call = (...args: unknown[]) =>
            (value as (...a: unknown[]) => unknown).apply(target, args);
          if (prop !== 'putIfAbsent') return call;
          return async (...args: unknown[]) => {
            const result = await call(...args);
            if (String(args[0]).includes('/journal/')) {
              journalCreates += 1;
              if (journalCreates === dieAfter) {
                process.kill(process.pid, 'SIGKILL');
              }
            }
            return result;
          };
        },
      });
const s = await service({
  backend: backend,
  clock: new WallClock(),
  identity: Identity.fromSeed(secret('service')),
  rootBytes: secret('root'),
});

if (mode === 'setup') {
  const member = Identity.fromSeed(secret('member'));
  // The member holds every scope, so an agent session it opens can be cut
  // for landing too; each session names the scopes it gets.
  await migrated(s, [{ who: member, kind: 'human', grants: everything() }]);
  console.log(s.authority.did);
} else if (mode === 'serve') {
  const handler = createWorkspaceHandler({
    authority: s.authority,
    workspaces: s.workspaces,
    onError: (error) => console.error(error),
  });
  Bun.serve({ hostname: host, port: Number(port), fetch: handler });
  console.log('listening');
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
