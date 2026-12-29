import { Identity, ready } from '@thaddeus.run/identity';
import {
  credentialKey,
  issueAgentCredential,
  writeCredential,
} from '@thaddeus.run/mcp';
import { WorkspaceClient } from '@thaddeus.run/workspace';
import { expect, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
    let intercept:
      | ((request: Request, next: typeof fetch) => Promise<Response>)
      | undefined;
    async function folderAt(
      ws: string,
      dir: string,
      step: string,
      ...args: string[]
    ) {
      const out: string[] = [];
      const exit = await run(
        [
          'folder',
          step,
          ws,
          dir,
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
            if (intercept !== undefined) return intercept(request, fetch);
            if (request.url.endsWith('/files') && ++reads === 2)
              throw new Error('disconnected');
            if (request.url.endsWith('/objects')) duringRead?.();
            return fetch(request);
          },
        }
      );
      return { exit, ...(JSON.parse(out.join('')) as Record<string, unknown>) };
    }
    const folder = (step: string, ...args: string[]) =>
      folderAt(id, 'copy', step, ...args);
    // Both earlier credentials and Hub-issued files use workspace calls.
    // An unavailable delivery route must never switch a v1 pull to read.
    const calls: string[] = [];
    intercept = async (request, next) => {
      const op = request.url.split('/').at(-1) ?? '';
      calls.push(op);
      if (op === 'manifest')
        return Response.json(
          { error: 'not_found', message: 'not found' },
          { status: 404 }
        );
      return next(request);
    };
    for (const folderProtocol of [undefined, 'workspace-v1'] as const) {
      writeCredential(join(cwd, 'agent.json'), {
        ...credential,
        folderProtocol,
      });
      expect(
        await folderAt(id, 'original', 'pull', 'src/lib.rs')
      ).toMatchObject({ exit: 0 });
    }
    expect(calls).toEqual([
      'get',
      'files',
      'read',
      'get',
      'get',
      'files',
      'get',
    ]);
    calls.length = 0;
    writeCredential(join(cwd, 'agent.json'), credential);
    expect(
      await folderAt(id, 'unsupported', 'pull', 'src/lib.rs')
    ).toMatchObject({
      exit: 1,
      error: { code: 'not_found' },
    });
    expect(calls).toEqual(['files', 'manifest']);
    expect(existsSync(join(cwd, 'unsupported/src/lib.rs'))).toBe(false);
    intercept = (request, next) => next(request);
    expect(
      await folder('pull', 'docs/**', '--revision', '0'.repeat(64))
    ).toMatchObject({
      exit: 1,
      error: { code: 'stale_result' },
    });
    expect(existsSync(file(''))).toBe(false);
    intercept = undefined;
    expect(await folder('pull', 'src/**')).toMatchObject({ exit: 1 });
    expect(existsSync(file('src/lib.rs'))).toBe(false);
    expect(existsSync(file('.thaddeus/folder.json'))).toBe(false);
    const cached = readdirSync(join(cwd, 'copy/.thaddeus')).filter((name) =>
      name.endsWith('.object')
    );
    expect(cached).toHaveLength(3);
    writeFileSync(join(cwd, 'copy/.thaddeus', cached[0]), 'damaged');
    expect(await folder('pull', 'src/**')).toMatchObject({
      exit: 0,
      downloaded: 1,
      hits: 2,
      files: 3,
    });
    expect(readFileSync(file('src/lib.rs'), 'utf8')).toBe('pub fn run() {}\n');
    expect(readFileSync(file('src/main.rs'), 'utf8')).toBe(
      'fn main() { run(); }\n'
    );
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

    const { id: ws2 } = await client.create();
    const rec = (path: string) => join(cwd, 'recovery', path);
    const enc = (s: string) => new TextEncoder().encode(s);
    const run2 = (step: string, ...args: string[]) =>
      folderAt(ws2, 'recovery', step, ...args);
    expect(await run2('pull', 'src/**')).toMatchObject({ exit: 0, files: 3 });

    const mainB = enc('main B\n');
    await client.write(ws2, [
      { kind: 'write', path: 'src/lib.rs', bytes: enc('lib B\n') },
      { kind: 'write', path: 'src/main.rs', bytes: mainB },
    ]);
    function damage(bytes: Uint8Array) {
      const dir = rec('.thaddeus');
      const name = readdirSync(dir).find(
        (n) => n.endsWith('.object') && readFileSync(join(dir, n)).equals(bytes)
      );
      if (!name) throw new Error('object not staged');
      writeFileSync(join(dir, name), 'damaged');
    }
    let gets = 0;
    intercept = async (req, next) => {
      if (req.url.endsWith('/files') && ++gets === 2) damage(mainB);
      return next(req);
    };
    expect(await run2('pull')).toMatchObject({
      exit: 1,
      error: { code: 'invalid_record' },
    });
    intercept = undefined;
    expect(readFileSync(rec('src/lib.rs'), 'utf8')).toBe('lib B\n');
    expect(await run2('checkpoint', 'blocked')).toMatchObject({
      exit: 1,
      error: { code: 'stale_write' },
    });
    await client.write(ws2, [
      { kind: 'write', path: 'src/lib.rs', bytes: enc('lib C\n') },
    ]);
    expect(await run2('pull')).toMatchObject({ exit: 0 });
    expect(readFileSync(rec('src/lib.rs'), 'utf8')).toBe('lib C\n');
    expect(readFileSync(rec('src/main.rs'), 'utf8')).toBe('main B\n');

    const mainC = enc('main C\n');
    await client.write(ws2, [
      { kind: 'delete', path: 'src/lib.rs' },
      { kind: 'write', path: 'src/main.rs', bytes: mainC },
    ]);
    gets = 0;
    intercept = async (req, next) => {
      if (req.url.endsWith('/files') && ++gets === 2) damage(mainC);
      return next(req);
    };
    expect(await run2('pull')).toMatchObject({
      exit: 1,
      error: { code: 'invalid_record' },
    });
    intercept = undefined;
    expect(existsSync(rec('src/lib.rs'))).toBe(false);
    await client.write(ws2, [
      { kind: 'write', path: 'src/lib.rs', bytes: enc('lib C\n') },
    ]);
    expect(await run2('pull')).toMatchObject({ exit: 0 });
    expect(readFileSync(rec('src/lib.rs'), 'utf8')).toBe('lib C\n');
    expect(await run2('checkpoint', 'clean')).toMatchObject({
      exit: 0,
      edits: 0,
    });

    writeFileSync(rec('src/main.rs'), 'shared\n');
    intercept = async (req, next) => {
      const res = await next(req);
      if (req.url.endsWith('/checkpoint')) throw new Error('lost reply');
      return res;
    };
    expect(await run2('checkpoint', 'after-share')).toMatchObject({ exit: 1 });
    intercept = undefined;
    await client.share(
      ws2,
      [{ did: Identity.create().did, paths: ['src/**'], scopes: ['read'] }],
      0
    );
    expect(await run2('pull')).toMatchObject({ exit: 0, membersVersion: 1 });
    expect(await run2('checkpoint', 'after-share')).toMatchObject({
      exit: 0,
      edits: 0,
    });

    await client.write(ws2, [
      {
        kind: 'write',
        path: 'src/Case.rs',
        bytes: enc('same\n'),
        expect: null,
      },
      {
        kind: 'write',
        path: 'src/case.rs',
        bytes: enc('same\n'),
        expect: null,
      },
    ]);
    expect(await run2('pull')).toMatchObject({
      exit: 1,
      error: { code: 'unsafe_path' },
    });
    // Prime b, then interrupt the larger selection one byte into z.
    const { id: large } = await client.create();
    await client.write(large, [
      { kind: 'write', path: 'a', bytes: new Uint8Array(8 * 1024 * 1024 - 1) },
    ]);
    await client.write(large, [
      { kind: 'write', path: 'b', bytes: enc('bb') },
      { kind: 'write', path: 'z', bytes: enc('abc') },
    ]);
    reads = 0;
    expect(await folderAt(large, 'resume', 'pull', 'b')).toMatchObject({
      exit: 1,
    });
    const offsets: number[] = [];
    intercept = async (req, next) => {
      if (!req.url.endsWith('/objects')) return next(req);
      const { want } = (await req.clone().json()) as { want: number[][] };
      offsets.push(want[0][1]);
      const response = await next(req);
      if (want[0][1] === 0) return response;
      await response.body?.cancel();
      throw new Error('lost suffix');
    };
    expect(
      await folderAt(large, 'resume', 'pull', 'a', 'b', 'z')
    ).toMatchObject({
      exit: 1,
      error: { code: 'unavailable' },
    });
    expect(offsets).toEqual([0, 1, 1, 1]);
    expect(existsSync(join(cwd, 'resume/z'))).toBe(false);
    const meta = join(cwd, 'resume/.thaddeus');
    const partial = readdirSync(meta).find((n) => n.endsWith('.part'));
    if (partial === undefined) throw new Error('no durable partial file');
    expect(
      await folderAt(
        large,
        'resume',
        'pull',
        'docs/**',
        '--revision',
        '0'.repeat(64)
      )
    ).toMatchObject({
      exit: 1,
      error: { code: 'stale_result' },
    });
    expect(readFileSync(join(meta, partial), 'utf8')).toBe('a');
    writeFileSync(join(meta, partial), 'a extra');
    intercept = undefined;
    const damaged = join(cwd, 'damaged/.thaddeus');
    cpSync(meta, damaged, { recursive: true });
    expect(await folderAt(large, 'resume', 'pull')).toMatchObject({
      exit: 0,
      bytes: 2,
      hits: 2,
    });
    expect(readFileSync(join(cwd, 'resume/z'), 'utf8')).toBe('abc');
    // Fetching a and b again requires staging a second partial. The
    // already flushed byte of z must still count toward the result.
    for (const name of readdirSync(damaged))
      if (name.endsWith('.object')) writeFileSync(join(damaged, name), 'bad');
    expect(await folderAt(large, 'damaged', 'pull')).toMatchObject({
      exit: 0,
      bytes: 8 * 1024 * 1024 + 3,
      hits: 0,
    });
    expect(readFileSync(join(cwd, 'damaged/z'), 'utf8')).toBe('abc');
  } finally {
    server.kill();
    await server.exited;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);
