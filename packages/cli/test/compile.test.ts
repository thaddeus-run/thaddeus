import { Identity, ready } from '@thaddeus.run/identity';
import { encodeHeadRecord, signHead } from '@thaddeus.run/log';
import { FileBackend } from '@thaddeus.run/persist';
import { encodeBundle, signRequest } from '@thaddeus.run/server';
import { encodeRecord, MemoryStore } from '@thaddeus.run/store';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { VERSION } from '../src/version';

const root = mkdtempSync(join(tmpdir(), 'thaddeus-cli-compile-'));
const binary = join(root, 'thaddeus');
const processes = new Set<ReturnType<typeof Bun.spawn>>();
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

beforeAll(async () => {
  await ready();
  const build = Bun.spawnSync({
    cmd: ['bun', 'build', '--compile', '--outfile', binary, 'src/bin.ts'],
    cwd: resolve(import.meta.dir, '..'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(build.exitCode, dec(build.stderr)).toBe(0);
}, 120_000);

afterAll(async () => {
  for (const child of processes) {
    child.kill();
    await child.exited;
  }
  rmSync(root, { recursive: true, force: true });
});

async function cli(args: string[], cwd: string, home: string, expected = 0) {
  const child = Bun.spawn({
    cmd: [binary, ...args],
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  processes.add(child);
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  processes.delete(child);
  expect(exit, `${args.join(' ')}\n${stdout}\n${stderr}`).toBe(expected);
  return stdout;
}

async function serve(data: string, flags: string[] = [], port = 0) {
  const child = Bun.spawn({
    cmd: [binary, 'serve', '--data', data, '--port', String(port), ...flags],
    stdout: 'pipe',
    stderr: 'pipe',
  });
  processes.add(child);
  const reader = child.stdout.getReader();
  let output = '';
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error(
          `server exited: ${output}\n${await new Response(child.stderr).text()}`
        );
      }
      output += dec(chunk.value);
      const match = /http:\/\/localhost:\d+/.exec(output);
      if (match !== null) {
        return {
          url: match[0],
          stop: async () => {
            child.kill();
            await child.exited;
            processes.delete(child);
          },
        };
      }
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

async function signedPost(
  url: string,
  signer: Identity,
  method: string,
  path: string,
  value?: unknown
): Promise<Response> {
  const body = new TextEncoder().encode(
    value === undefined ? '' : JSON.stringify(value)
  );
  const h = signRequest(method, path, body, signer, new Date().toISOString());
  return fetch(`${url}${path}`, {
    method,
    ...(method === 'DELETE' ? {} : { body }),
    headers: {
      'content-type': 'application/json',
      'x-thaddeus-did': h.did,
      'x-thaddeus-timestamp': h.timestamp,
      'x-thaddeus-nonce': h.nonce,
      'x-thaddeus-signature': h.signature,
    },
  });
}

const genesis = (name: string, owner: Identity) => ({
  name,
  head: encodeHeadRecord(
    signHead(
      { repo: name, view: 'main', version: 0, previous: null, heads: [] },
      owner
    )
  ),
});

describe('compiled standalone binary', () => {
  test('runs --version and --help without Bun on PATH', () => {
    const version = Bun.spawnSync({ cmd: [binary, '--version'] });
    expect(version.exitCode).toBe(0);
    expect(dec(version.stdout).trim()).toBe(VERSION);

    const help = Bun.spawnSync({ cmd: [binary, '--help'] });
    expect(help.exitCode).toBe(0);
    expect(dec(help.stdout)).toContain('the Thaddeus CLI');
  });

  test('runs init, push, clone, pull, collision check, and server restart end to end', async () => {
    const home = mkdtempSync(join(root, 'home-'));
    const source = mkdtempSync(join(root, 'source-'));
    const data = mkdtempSync(join(root, 'data-'));
    let server = await serve(data);
    try {
      mkdirSync(join(source, 'src'));
      writeFileSync(join(source, 'src', 'main.ts'), 'export const v = 1;\n');
      writeFileSync(join(source, 'bin.dat'), new Uint8Array([0, 255, 13, 10]));
      writeFileSync(join(source, 'run.sh'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });
      const mode = statSync(join(source, 'run.sh')).mode;
      writeFileSync(join(source, '.env'), 'secret');
      writeFileSync(join(source, '.gitignore'), '.env\ndist/\n');
      mkdirSync(join(source, 'dist'));
      writeFileSync(join(source, 'dist', 'out.js'), 'ignored');

      expect(await cli(['init'], source, home, 2)).toContain('identity init');
      expect(await cli(['identity', 'init'], source, home)).toContain(
        'did:key:'
      );
      await cli(['use', server.url], source, home);
      expect(await cli(['init', 'acme/web'], source, home)).toContain(
        'No file contents were uploaded'
      );
      expect(statSync(join(source, 'run.sh')).mode).toBe(mode);
      const st = JSON.parse(await cli(['status', '--json'], source, home)) as {
        added: string[];
      };
      expect(st.added).toContain('src/main.ts');
      expect(st.added).not.toContain('.env');

      await cli(['push', '-m', 'initial'], source, home);
      const clone = join(root, 'clone');
      await cli(
        ['clone', 'acme/web', clone, '--server', server.url],
        root,
        home
      );
      expect(readFileSync(join(clone, 'src', 'main.ts'), 'utf8')).toBe(
        'export const v = 1;\n'
      );
      expect(readFileSync(join(clone, 'bin.dat'))).toEqual(
        Buffer.from([0, 255, 13, 10])
      );
      expect(existsSync(join(clone, '.env'))).toBe(false);
      expect(existsSync(join(clone, 'dist'))).toBe(false);

      writeFileSync(join(source, 'src', 'main.ts'), 'export const v = 2;\n');
      await cli(['push', '-m', 'second'], source, home);
      await cli(['pull'], clone, home);
      expect(readFileSync(join(clone, 'src', 'main.ts'), 'utf8')).toBe(
        'export const v = 2;\n'
      );

      const otherHome = mkdtempSync(join(root, 'other-'));
      await cli(['identity', 'init'], source, otherHome);
      await cli(
        ['init', 'acme/web', '--server', server.url],
        mkdtempSync(join(root, 'collision-')),
        otherHome,
        1
      );

      const port = Number(new URL(server.url).port);
      await server.stop();
      server = await serve(data, [], port);
      const after = join(root, 'after-restart');
      await cli(['clone', 'acme/web', after], root, home);
      expect(readFileSync(join(after, 'src', 'main.ts'), 'utf8')).toBe(
        'export const v = 2;\n'
      );
    } finally {
      await server.stop();
    }
  }, 60_000);

  test('serve enforces repository, object, byte quotas and rate limits durably across restarts', async () => {
    const data = mkdtempSync(join(root, 'quota-'));
    const owner = Identity.create();
    const other = Identity.create();
    const store = new MemoryStore();
    const putBundle = async (text: string) => {
      const ref = await store.put(new TextEncoder().encode(text), owner);
      const obj = store.current(ref.plaintext_id)!;
      return {
        bytes: encodeRecord(obj).byteLength,
        bundle: encodeBundle([], [obj], [...store.caps(ref.plaintext_id)]),
      };
    };
    const b1 = await putBundle('one');
    const bExact = await putBundle('two');
    const bOver = await putBundle('x'.repeat(600));
    const bThird = await putBundle('3');
    expect(bOver.bytes).toBeGreaterThan(bExact.bytes);
    const flags = [
      '--max-repositories',
      '1',
      '--max-objects',
      '2',
      '--max-object-bytes',
      String(b1.bytes + bExact.bytes),
      '--repository-creation-limit',
      '2',
    ];
    let server = await serve(data, flags);
    try {
      expect(
        (
          await signedPost(
            server.url,
            owner,
            'POST',
            '/repos',
            genesis('r1', owner)
          )
        ).status
      ).toBe(201);
      const repoOver = await signedPost(
        server.url,
        owner,
        'POST',
        '/repos',
        genesis('r2', owner)
      );
      expect(repoOver.status).toBe(403);
      expect(await repoOver.json()).toMatchObject({
        code: 'repository_quota_exceeded',
      });
      expect(
        (
          await signedPost(
            server.url,
            other,
            'POST',
            '/repos',
            genesis('other', other)
          )
        ).status
      ).toBe(201);

      expect(
        (
          await signedPost(
            server.url,
            owner,
            'POST',
            '/repos/r1/push',
            b1.bundle
          )
        ).status
      ).toBe(200);
      // One byte over --max-object-bytes fails while object count has spare capacity.
      const byteOver = await signedPost(
        server.url,
        owner,
        'POST',
        '/repos/r1/push',
        bOver.bundle
      );
      expect(byteOver.status).toBe(403);
      expect(await byteOver.json()).toMatchObject({
        code: 'object_bytes_quota_exceeded',
      });
      // Exact --max-object-bytes boundary is accepted, then a 3rd object hits --max-objects.
      expect(
        (
          await signedPost(
            server.url,
            owner,
            'POST',
            '/repos/r1/push',
            bExact.bundle
          )
        ).status
      ).toBe(200);
      const countOver = await signedPost(
        server.url,
        owner,
        'POST',
        '/repos/r1/push',
        bThird.bundle
      );
      expect(countOver.status).toBe(403);
      expect(await countOver.json()).toMatchObject({
        code: 'object_quota_exceeded',
      });

      await server.stop();
      server = await serve(data, flags);
      expect(
        (
          await signedPost(
            server.url,
            owner,
            'POST',
            '/repos',
            genesis('r3', owner)
          )
        ).status
      ).toBe(403);
      expect(
        (await signedPost(server.url, owner, 'DELETE', '/repos/r1')).status
      ).toBe(200);
      expect(
        (
          await signedPost(
            server.url,
            owner,
            'POST',
            '/repos',
            genesis('r4', owner)
          )
        ).status
      ).toBe(201);
      expect(
        (await signedPost(server.url, owner, 'DELETE', '/repos/r4')).status
      ).toBe(200);
      const rateOver = await signedPost(
        server.url,
        owner,
        'POST',
        '/repos',
        genesis('r5', owner)
      );
      expect(rateOver.status).toBe(429);
      expect(rateOver.headers.get('retry-after')).not.toBeNull();
      expect(await new FileBackend(data).list('repo/r1/')).toEqual([]);
    } finally {
      await server.stop();
    }

    // One byte under an object's encoded size is refused independently of object count.
    const tight = await serve(mkdtempSync(join(root, 'byte-tight-')), [
      '--max-object-bytes',
      String(b1.bytes - 1),
    ]);
    try {
      expect(
        (
          await signedPost(
            tight.url,
            owner,
            'POST',
            '/repos',
            genesis('bytes', owner)
          )
        ).status
      ).toBe(201);
      const oneByteOver = await signedPost(
        tight.url,
        owner,
        'POST',
        '/repos/bytes/push',
        b1.bundle
      );
      expect(oneByteOver.status).toBe(403);
      expect(await oneByteOver.json()).toMatchObject({
        code: 'object_bytes_quota_exceeded',
      });
    } finally {
      await tight.stop();
    }
  }, 60_000);
});
