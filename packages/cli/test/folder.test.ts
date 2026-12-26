import { Identity, ready } from '@thaddeus.run/identity';
import {
  credentialKey,
  issueAgentCredential,
  writeCredential,
} from '@thaddeus.run/mcp';
import { WorkspaceClient } from '@thaddeus.run/workspace';
import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run } from '../src/run';

test('THA-13: resume a sparse folder, expand around local edits and checkpoint only an acknowledged tree', async () => {
  await ready();
  const cwd = mkdtempSync(join(tmpdir(), 'thaddeus-folder-'));
  const fixture = join(
    import.meta.dir,
    '../../workspace/test/fixtures/service-process.ts'
  );
  const setup = Bun.spawnSync(['bun', fixture, 'setup', cwd]);
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${probe.port}/acme`;
  const port = String(probe.port);
  await probe.stop(true);
  const server = Bun.spawn(['bun', fixture, 'serve', cwd, port], {
    stdout: 'pipe',
  });
  try {
    expect(setup.exitCode, setup.stderr.toString()).toBe(0);
    expect((await server.stdout.getReader().read()).done).toBe(false);
    const credential = await issueAgentCredential({
      url,
      tenant: 'acme',
      repo: 'web',
      service: setup.stdout.toString().trim(),
      principal: Identity.fromSeed(readFileSync(join(cwd, 'member.key'))),
      scopes: ['read', 'edit'],
      paths: ['**'],
      except: ['src/private/**'],
    });
    writeCredential(join(cwd, 'agent.json'), credential);
    const client = new WorkspaceClient({
      ...credential,
      key: credentialKey(credential),
      covered: { paths: credential.paths, except: credential.except },
    });
    const { id } = await client.create();
    const file = (path: string) => join(cwd, 'copy', path);
    let reads = 0;
    let duringRead: (() => void) | undefined;
    async function folder(step: string, ...args: string[]) {
      const out: string[] = [];
      const exit = await run(
        [
          'folder',
          step,
          id,
          'copy',
          ...args,
          '--credential',
          'agent.json',
          '--json',
        ],
        {
          home: cwd,
          cwd,
          out: (line) => out.push(line),
          fetchImpl: async (request) => {
            if (request.url.endsWith('/read')) {
              if (++reads === 2) throw new Error('disconnected');
              duringRead?.();
            }
            return fetch(request);
          },
        }
      );
      return { exit, ...(JSON.parse(out.join('')) as Record<string, unknown>) };
    }
    expect(await folder('pull', 'src/**')).toMatchObject({ exit: 1 });
    expect(existsSync(file('src/lib.rs'))).toBe(false);
    expect(await folder('pull', 'src/**')).toMatchObject({
      exit: 0,
      downloaded: 2,
      files: 3,
    });
    expect(existsSync(file('docs/guide.md'))).toBe(false);
    mkdirSync(file('src/private'));
    writeFileSync(file('src/private/excluded'), 'keep local');
    writeFileSync(file('src/main.rs'), 'local');
    rmSync(file('src/lib.rs'));
    renameSync(file('src/util.rs'), file('src/new.rs'));
    await client.write(id, [
      {
        kind: 'write',
        path: 'remote',
        bytes: new TextEncoder().encode('peer'),
      },
    ]);
    expect(await folder('checkpoint', 'ready')).toMatchObject({
      exit: 1,
      error: { code: 'stale_write' },
    });
    expect((await client.checkpoints(id)).checkpoints).toHaveLength(0);
    expect(await folder('pull', 'docs/**')).toMatchObject({
      exit: 0,
      downloaded: 1,
    });
    expect(readFileSync(file('docs/guide.md'), 'utf8')).toBe('guide two\n');
    expect(await folder('checkpoint', 'ready')).toMatchObject({
      exit: 0,
      edits: 4,
    });
    const result = await client.read(id, [
      'src/main.rs',
      'src/lib.rs',
      'src/util.rs',
      'src/new.rs',
      'remote',
    ]);
    expect(
      result.files.map((f) =>
        f.bytes === null ? null : new TextDecoder().decode(f.bytes)
      )
    ).toEqual(['local', null, null, 'pub fn util() {}\n', 'peer']);
    expect((await client.checkpoints(id)).checkpoints[0]?.journal.seq).toBe(
      result.seq
    );
    rmSync(file('src/new.rs'));
    mkdirSync(file('src/new.rs'));
    writeFileSync(file('src/new.rs/nested'), 'nested');
    expect(await folder('checkpoint', 'nested')).toMatchObject({
      exit: 0,
      edits: 2,
    });
    await client.write(id, [
      { kind: 'delete', path: 'src/new.rs/nested' },
      {
        kind: 'write',
        path: 'src/new.rs',
        bytes: new TextEncoder().encode('flat'),
      },
    ]);
    duringRead = () => writeFileSync(file('src/new.rs/draft'), 'draft');
    expect(await folder('pull')).toMatchObject({
      exit: 1,
      error: { code: 'conflict' },
    });
    expect(readFileSync(file('src/new.rs/nested'), 'utf8')).toBe('nested');
    expect(readFileSync(file('src/new.rs/draft'), 'utf8')).toBe('draft');
    duringRead = undefined;
    rmSync(file('src/new.rs/draft'));
    expect(await folder('pull')).toMatchObject({ exit: 0, downloaded: 0 });
    expect(readFileSync(file('src/new.rs'), 'utf8')).toBe('flat');
    writeFileSync(file('src/main.rs'), 'keep');
    await client.write(id, [{ kind: 'delete', path: 'src/main.rs' }]);
    expect(await folder('pull')).toMatchObject({
      exit: 1,
      error: { code: 'conflict' },
    });
    expect(readFileSync(file('src/main.rs'), 'utf8')).toBe('keep');
  } finally {
    server.kill();
    await server.exited;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);
