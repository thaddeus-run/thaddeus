// An external agent as its own process: its key lives in its own directory,
// and it reaches the service only over HTTP through the workspace client.
//
//   did <home>             prints the agent's DID, making its key on first use
//   run <home>             runs the steps given as JSON on stdin and prints
//                          one JSON line per step: its answer, or the
//                          refusal's status, code and details. The steps
//                          come with `url`, `tenant`, `repo` and `token`.
//
// A step is `{ call, workspace?, ... }`. File bytes travel as text here:
// `write` takes `{ path, text, expect? }` edits and `read` answers text.

import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type FileEdit, WorkspaceClient, WorkspaceRefusal } from '../../src';

await ready();

const [mode, home = ''] = process.argv.slice(2);
const file = join(home, 'agent.key');
let seed: Uint8Array;
try {
  seed = new Uint8Array(readFileSync(file));
} catch {
  seed = crypto.getRandomValues(new Uint8Array(32));
  writeFileSync(file, seed);
}
const key = Identity.fromSeed(seed);

interface Step {
  call: string;
  workspace?: string;
  [more: string]: unknown;
}

async function run(client: WorkspaceClient, step: Step): Promise<unknown> {
  const ws = step.workspace ?? '';
  switch (step.call) {
    case 'session':
      return client.session(step.scope as 'read');
    case 'create':
      return client.create({
        ...(step.name === undefined ? {} : { name: step.name as string }),
        ...(step.retry === undefined ? {} : { retry: step.retry as string }),
      });
    case 'list':
      return (await client.list()).workspaces.map((w) => w.id);
    case 'get':
      return client.get(ws);
    case 'files':
      return (await client.files(ws)).entries.map((e) => e.path);
    case 'changes':
      return (await client.changes(ws)).changes.map((c) => c.path);
    case 'read': {
      const read = await client.readFile(ws, step.path as string);
      return read === null
        ? null
        : {
            contentId: read.contentId,
            text: new TextDecoder().decode(read.bytes),
          };
    }
    case 'autosave':
    case 'resume': {
      const saves = await client.autosave(ws, {
        store: new FileBackend(join(home, 'pending')),
        delayMs: 60_000,
      });
      if (step.call === 'autosave') {
        await saves.edit(
          step.path as string,
          new TextEncoder().encode(step.text as string)
        );
        if (step.dieAfterEdit === true) process.kill(process.pid, 'SIGKILL');
        await saves.checkpoint(step.name as string);
      } else {
        await saves.flush();
      }
      return { state: saves.state, ...saves.saved };
    }
    case 'write':
      return client.write(
        ws,
        (
          step.edits as {
            path: string;
            text?: string;
            expect?: string | null;
          }[]
        ).map(
          (edit): FileEdit =>
            edit.text === undefined
              ? { kind: 'delete', path: edit.path }
              : {
                  kind: 'write',
                  path: edit.path,
                  bytes: new TextEncoder().encode(edit.text),
                  ...(edit.expect === undefined ? {} : { expect: edit.expect }),
                }
        ),
        step.retry === undefined ? {} : { retry: step.retry as string }
      );
    case 'patch':
      return client.patch(
        ws,
        [
          {
            path: step.path as string,
            ...(step.expect === undefined
              ? {}
              : { expect: step.expect as string }),
            edits: [
              { find: step.find as string, replace: step.replace as string },
            ],
          },
        ],
        step.retry === undefined ? {} : { retry: step.retry as string }
      );
    case 'query':
      return (await client.query(ws, { text: step.text as string })).matches;
    case 'share':
      return client.share(
        ws,
        step.members as never,
        step.expectedVersion as number
      );
    default:
      throw new Error(`unknown call ${step.call}`);
  }
}

if (mode === 'did') {
  console.log(key.did);
} else if (mode === 'run') {
  const input = JSON.parse(await Bun.stdin.text()) as {
    url: string;
    tenant: string;
    repo: string;
    token: string;
    steps: Step[];
  };
  const client = new WorkspaceClient({
    url: input.url,
    tenant: input.tenant,
    repo: input.repo,
    key,
    token: input.token,
  });
  for (const step of input.steps) {
    try {
      console.log(JSON.stringify({ ok: true, value: await run(client, step) }));
    } catch (error) {
      if (error instanceof WorkspaceRefusal) {
        console.log(
          JSON.stringify({
            ok: false,
            status: error.status,
            code: error.code,
            details: error.details ?? null,
          })
        );
      } else {
        // The service did not answer: the connection failed or was cut.
        console.log(
          JSON.stringify({ ok: false, status: 0, code: 'no_answer' })
        );
      }
    }
  }
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
