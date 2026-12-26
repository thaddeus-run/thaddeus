import { assertPath } from '@thaddeus.run/authority';
import { CredentialFile, credentialKey } from '@thaddeus.run/mcp';
import {
  type BisectResult,
  type SnapshotCursor,
  type Trial,
  WORKSPACE_ID,
  WorkspaceClient,
} from '@thaddeus.run/workspace';
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { HELP } from './help';
import { CliError, usageError } from './json';
import type { CliEnv } from './run';

// Keep diagnostics from both pipes when the result is too long. Either
// stream can use the space the other leaves free.
function testResult(status: number, stdout: string, stderr: string): string {
  const prefix = 'exit ' + status + '\n';
  if (prefix.length + stdout.length + stderr.length <= 4096)
    return prefix + stdout + stderr;
  const marker = '\n[truncated]';
  const room = 4096 - prefix.length - marker.length;
  const out = stdout.slice(
    0,
    Math.max(Math.floor(room / 2), room - stderr.length)
  );
  return prefix + out + stderr.slice(0, room - out.length) + marker;
}

// Only the caller supplies the executable. Never run a command from a
// stored trial, or put credentials or the user's working tree in the snapshot.
async function localTrial(
  point: string,
  argv: string[],
  page: (snapshot: string | SnapshotCursor) => Promise<BisectResult>
): Promise<Trial> {
  const command = JSON.stringify(argv);
  if (command.length > 1024)
    throw usageError('bisect command exceeds 1024 characters');
  const cwd = mkdtempSync(resolve(tmpdir(), 'thaddeus-bisect-'));
  try {
    let cursor: string | SnapshotCursor | null = point;
    while (cursor !== null) {
      const { files, nextFile } = await page(cursor);
      if (files === undefined || nextFile === undefined)
        throw new CliError('rejected', 'missing checkpoint snapshot');
      for (const { path, offset, bytes } of files) {
        assertPath(path);
        const file = resolve(cwd, path);
        if (!file.startsWith(cwd + sep))
          throw new CliError('rejected', 'unsafe snapshot path');
        mkdirSync(dirname(file), { recursive: true });
        if (offset > 0 && statSync(file).size !== offset)
          throw new CliError('rejected', 'incomplete checkpoint file');
        writeFileSync(file, bytes, { flag: offset === 0 ? 'wx' : 'a' });
      }
      cursor = nextFile;
    }

    // Drain both pipes. Keep stdout before stderr so callback timing cannot
    // turn a retry of the same result into a different observation.
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: { PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const logs = ['', ''];
    for (const [i, stream] of [child.stdout, child.stderr].entries()) {
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        if (logs[i].length < 4096)
          logs[i] += chunk.slice(0, 4096 - logs[i].length);
      });
    }
    const status = await new Promise<number | null>((accept, reject) => {
      child.once('error', reject);
      child.once('close', accept);
    });
    if (status === null || status > 125)
      throw new CliError('failed', 'test did not return a bisect outcome');
    return {
      point,
      command,
      outcome: status === 0 ? 'good' : status === 125 ? 'skip' : 'bad',
      result: testResult(status, logs[0], logs[1]),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function runRecovery(
  command: 'bisect' | 'revert',
  args: string[],
  env: CliEnv,
  io: {
    json: boolean;
    out: (line: string) => void;
    emit: (value: unknown) => void;
  }
): Promise<number> {
  const split = args.indexOf('--');
  const argv = split === -1 ? [] : args.slice(split + 1);
  const { values, positionals } = parseArgs({
    args: split === -1 ? args : args.slice(0, split),
    allowPositionals: true,
    options: {
      credential: { type: 'string' },
      run: { type: 'string' },
      from: { type: 'string' },
      at: { type: 'string' },
      retry: { type: 'string' },
    },
  });
  const [workspace, version, head] = positionals;
  if (
    !values.credential ||
    !WORKSPACE_ID.test(workspace) ||
    (command === 'revert'
      ? split !== -1 ||
        positionals.length !== 3 ||
        !values.retry ||
        values.run !== undefined ||
        values.from !== undefined ||
        values.at !== undefined
      : positionals.length !== 1 ||
        !values.run ||
        values.retry !== undefined ||
        (argv.length === 0 && (split !== -1 || values.at !== undefined)))
  )
    throw usageError(HELP[command]);
  const c = new CredentialFile(resolve(env.cwd, values.credential)).current();
  const client = new WorkspaceClient({
    url: c.url,
    tenant: c.tenant,
    repo: c.repo,
    key: credentialKey(c),
    token: c.token,
    ...(env.fetchImpl === undefined ? {} : { fetch: env.fetchImpl }),
  });
  if (command === 'revert') {
    const saved = await client.revert(workspace, {
      version: Number(version),
      head,
      retry: values.retry!,
    });
    if (io.json) io.emit(saved);
    else
      io.out(
        `staged inverse of ${saved.reverts} at ${saved.seq} (${saved.entry}) by ${saved.actor.subject}`
      );
    return 0;
  }
  const input = {
    run: values.run!,
    ...(values.from === undefined ? {} : { from: Number(values.from) }),
  };
  let report = await client.bisect(workspace, input);
  const point = values.at ?? report.next;
  if (argv.length > 0 && point !== null) {
    const trial = await localTrial(point, argv, (snapshot) =>
      client.bisect(workspace, { ...input, snapshot })
    );
    report = await client.bisect(workspace, { ...input, trial });
  }
  if (io.json) io.emit(report);
  else {
    for (const p of report.points) {
      const name =
        'version' in p.source
          ? 'version ' + p.source.version
          : p.source.checkpoint;
      io.out(`${p.id} ${name} ${p.trial?.outcome ?? 'untested'}`);
      if (p.trial !== null)
        io.out(
          `  ${JSON.stringify(p.trial.command)} ${JSON.stringify(p.trial.result)}`
        );
    }
    for (const id of report.introductions)
      io.out('failure introduced at ' + id);
    if (report.next !== null) io.out('next ' + report.next);
  }
  return 0;
}
