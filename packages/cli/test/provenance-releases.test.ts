import { Client } from '@thaddeus.run/client';
import { Workspace } from '@thaddeus.run/fs';
import { Identity, ready } from '@thaddeus.run/identity';
import { copyBackend, FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { Platform } from '@thaddeus.run/platform';
import { signContribution } from '@thaddeus.run/reputation';
import { createServer } from '@thaddeus.run/server';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Readable } from 'node:stream';

import { parseCliActorKind } from '../src/actor-kind';
import { loadIdentity } from '../src/identity';
import { run } from '../src/run';
import { loadConfig, storePath } from '../src/workcopy';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-prov-rel-'));
beforeAll(ready);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Why = {
  verified: boolean;
  records: {
    actor: string;
    actor_kind: string;
    intent: string;
    status: string;
  }[];
};

async function actorFixture(backend = new MemoryBackend()) {
  const root = mkdtempSync(join(tmp, 'act-'));
  const home = join(root, 'home');
  const wc = join(root, 'wc');
  let server = createServer({ backend });
  const restore = async (backup: MemoryBackend) => {
    await server.close();
    server = createServer({ backend: backup });
  };
  let requests = 0;
  const fetchImpl = (req: Request) => {
    requests++;
    return server.fetch(req);
  };
  const invoke = async (
    args: string[],
    cwd = wc,
    expected = 0,
    actorHome = home
  ) => {
    const lines: string[] = [];
    const code = await run(args, {
      cwd,
      home: actorHome,
      fetchImpl,
      out: (l) => lines.push(l),
    });
    expect(code, lines.join('\n')).toBe(expected);
    return lines.join('\n');
  };
  await invoke(['identity', 'init'], root);
  await invoke(['create', 'http://t', 'proj'], root);
  await invoke(['clone', 'http://t', 'proj', wc], root);
  writeFileSync(
    join(wc, 'auth.rs'),
    'fn refresh() {}\nfn login() { refresh(); }\n'
  );
  await invoke(['push', '-m', 'initial']);
  return { root, home, wc, invoke, restore, requests: () => requests };
}

function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const e of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const p = join(e.parentPath, e.name);
    files[relative(root, p)] = readFileSync(p).toString('base64');
  }
  return files;
}

describe('actor-kind attribution', () => {
  test('validates CLI actor kinds and rejects invalid values before touching dirty trees or network', async () => {
    expect(parseCliActorKind(undefined, undefined)).toEqual({ kind: 'human' });
    expect(parseCliActorKind('agent:demo@0.1.10-alpha', 'ok')).toEqual({
      kind: 'agent:demo@0.1.10-alpha',
    });
    for (const bad of ['', 'ci', 'agent:x', 'agent:@1', 'agent:x@', 'human ']) {
      expect(parseCliActorKind(bad, 'ok')).toHaveProperty('error');
    }
    expect(parseCliActorKind('agent:demo@1', '   ')).toHaveProperty('error');

    for (const cmd of ['push', 'rename'] as const) {
      const f = await actorFixture();
      writeFileSync(join(f.wc, 'auth.rs'), 'fn refresh() { /* dirty */ }\n');
      const base =
        cmd === 'push' ? ['push'] : ['rename', 'refresh', 'refresh2'];
      const before = snapshot(f.wc);
      for (const flags of [
        ['--actor-kind', 'ci', '-m', 'x'],
        ['--actor-kind', 'agent:demo@1'],
        ['--actor-kind', 'human', '-m', ' '],
      ]) {
        const count = f.requests();
        expect(await f.invoke([...base, ...flags], f.wc, 2)).toContain(
          '--actor-kind'
        );
        expect(f.requests()).toBe(count);
        expect(snapshot(f.wc)).toEqual(before);
      }
    }
  });

  test('preserves declared agent provenance and human default across push, rename, and ahead retries', async () => {
    for (const cmd of ['push', 'rename'] as const) {
      const f = await actorFixture();
      const base =
        cmd === 'push' ? ['push'] : ['rename', 'refresh', 'refreshToken'];
      if (cmd === 'push')
        writeFileSync(join(f.wc, 'auth.rs'), 'fn refresh() { /* agent */ }\n');
      await f.invoke([
        ...base,
        '-m',
        'agent edit',
        '--actor-kind',
        'agent:demo@1',
      ]);
      const copy = join(f.root, 'copy');
      await f.invoke(['clone', 'http://t', 'proj', copy], f.root);
      const ops = JSON.parse(
        await f.invoke(
          ['query', 'by', loadIdentity(f.home).did, '--json'],
          copy
        )
      ) as { id: string }[];
      const answers = await Promise.all(
        ops.map(
          async (op) =>
            JSON.parse(
              await f.invoke(['query', 'why', op.id, '--json'], copy)
            ) as Why
        )
      );
      expect(
        answers.some(
          (a) =>
            a.verified &&
            a.records.some(
              (r) =>
                r.actor_kind === 'agent:demo@1' && r.intent === 'agent edit'
            )
        )
      ).toBe(true);
    }

    // Retrying an ahead op deduplicates agent claim and appends human follow-up.
    const f = await actorFixture();
    writeFileSync(join(f.wc, 'auth.rs'), 'fn refresh() { /* retry */ }\n');
    const args = [
      'push',
      '--no-land',
      '-m',
      'first',
      '--actor-kind',
      'agent:demo@1',
    ];
    await f.invoke(args);
    const op = (
      JSON.parse(await f.invoke(['log', '--json'])) as { id: string }[]
    )[0];
    const first = JSON.parse(
      await f.invoke(['query', 'why', op.id, '--json'])
    ) as Why;
    await f.invoke(args);
    expect(
      (JSON.parse(await f.invoke(['query', 'why', op.id, '--json'])) as Why)
        .records
    ).toEqual(first.records);
    await f.invoke(['push', '-m', 'human follow-up']);
    const after = JSON.parse(
      await f.invoke(['query', 'why', op.id, '--json'])
    ) as Why;
    expect(after.records).toHaveLength(2);
    expect(after.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actor_kind: 'human',
          intent: 'human follow-up',
        }),
      ])
    );
  });
});

describe('releases, reputation, and timed reveal', () => {
  test('THA-38: path history stays local and tag queries leave a stale checkout intact', async () => {
    const backend = new MemoryBackend();
    const { invoke, root, wc, restore } = await actorFixture(backend);
    const tag = '__proto__';
    await invoke(['release', tag]);
    const copy = join(root, 'copy');
    await invoke(['clone', 'http://t', 'proj', copy], root);
    writeFileSync(join(copy, 'auth.rs'), 'dirty');
    const backup = new MemoryBackend();
    await copyBackend(backend, backup);

    rmSync(join(wc, 'auth.rs'));
    await invoke(['push', '-m', 'remove login']);
    await invoke(['release', 'v2']);
    writeFileSync(join(wc, 'other.rs'), 'later');
    await invoke(['push', '-m', 'unrelated']);
    await invoke(['release', 'v3']);

    const log = ['log', '--path', 'auth.rs'];
    const history = JSON.parse(await invoke([...log, '--json']));
    expect(history).toMatchObject([
      { why: [{ intent: 'remove login' }] },
      { why: [{ intent: 'initial' }] },
    ]);
    const day = history[0].at.slice(0, 10);
    expect(await invoke([...log, '--since', day, '--until', day])).toContain(
      'remove login'
    );
    expect(
      await invoke(['log', '--path', '../auth.rs', '--json'], wc, 2)
    ).toContain('"usage"');

    const diff = ['diff', '--from', tag, '--to', 'v2'];
    expect(await invoke(diff, copy)).toContain('diff auth.rs (deleted)');
    expect(
      JSON.parse(await invoke(['next', tag, '--json'], copy))
    ).toMatchObject([{ id: history[0].id, path: 'auth.rs', kind: 'delete' }]);
    expect(await invoke(['next', 'v3', '--json'], copy)).toBe('[]');
    for (const args of [
      ['diff', '--from', 'main', '--to', 'missing'],
      ['next', 'missing'],
    ]) {
      expect(
        JSON.parse(await invoke([...args, '--json'], copy, 1))
      ).toMatchObject({
        error: { code: 'not_found' },
      });
    }
    expect(
      await invoke(['diff', '--from', 'main', '--to', 'v2'], copy)
    ).toContain('diff other.rs (deleted)');
    const guest = join(root, 'guest');
    await invoke(['identity', 'init'], root, 0, guest);
    expect(await invoke([...diff, '--json'], copy, 0, guest)).toBe('[]');
    await invoke(['grant', loadIdentity(guest).did]);
    expect(await invoke(['diff', '--to', 'main'], copy, 0, guest)).toContain(
      '-fn login()'
    );
    expect(readFileSync(join(copy, 'auth.rs'), 'utf8')).toBe('dirty');
    expect(JSON.parse(await invoke(['log', '--json'], copy))).toMatchObject([
      { why: [{ intent: 'initial' }] },
    ]);

    await invoke(['branch', tag]);
    expect(await invoke(diff)).toContain('diff other.rs (deleted)');
    expect(await invoke([...diff, '--tags'])).toContain(
      'diff auth.rs (deleted)'
    );
    await restore(backup);
    for (const args of [
      ['diff', '--to', 'main'],
      ['next', tag],
      ['show', '--view', 'main'],
    ]) {
      expect(await invoke([...args, '--json'], copy, 1)).toContain(
        '"rollback"'
      );
    }
  });

  test('release uses server history only, hashes local + URI artifacts, and enforces tag/view checks', async () => {
    const server = createServer({ backend: new MemoryBackend() });
    const fetchImpl = server.fetch.bind(server);
    const home = mkdtempSync(join(tmp, 'rel-h-'));
    const wc = mkdtempSync(join(tmp, 'rel-wc-'));
    const out: string[] = [];
    const env = (cwd: string) => ({
      cwd,
      home,
      fetchImpl,
      out: (l: string) => out.push(l),
    });

    await run(['identity', 'init'], env(home));
    await run(['create', 'http://t', 'r'], env(home));
    await run(['clone', 'http://t', 'r', wc], env(wc));
    writeFileSync(join(wc, 'README.md'), 'server');
    expect(await run(['push'], env(wc))).toBe(0);

    const cfg = loadConfig(wc);
    const id = loadIdentity(home);
    const local = await new Platform().openDurable(
      cfg.repo,
      new FileBackend(storePath(wc, cfg))
    );
    const work = Workspace.open(local.log, local.store, {
      source: 'main',
      reader: id,
      name: 'local-only',
    });
    work.write('local.txt', new TextEncoder().encode('unpushed'));
    const localOps = await work.commit(id);
    await local.log.repoint('main', local.log.heads('local-only'));
    writeFileSync(join(wc, 'artifact.bin'), 'hello');

    out.length = 0;
    const sha =
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
    expect(
      await run(
        [
          'release',
          'v1',
          '--notes',
          'First',
          '--artifact',
          'artifact.bin',
          '--artifact-uri',
          `remote=https://cdn.example/app,sha256=${sha}`,
          '--json',
        ],
        env(wc)
      )
    ).toBe(0);
    const created = JSON.parse(out.join('\n')) as {
      tag: string;
      commits: string[];
      artifacts: { name: string; sha256: string }[];
    };
    expect(created.tag).toBe('v1');
    expect(created.commits).not.toContain(localOps[0].id);
    expect(created.artifacts.map((a) => a.name)).toEqual([
      'artifact.bin',
      'remote',
    ]);

    out.length = 0;
    expect(await run(['releases', 'v1'], env(wc))).toBe(0);
    expect(out.join('\n')).toContain('tag: v1');
    out.length = 0;
    expect(await run(['release', 'v1'], env(wc))).toBe(1);
    expect(out.join('\n')).toContain('already exists');
    out.length = 0;
    expect(await run(['release', 'v2', '--view', 'ghost'], env(wc))).toBe(1);
    expect(out.join('\n')).toContain('no branch ghost');
  });

  test('reputation mints 0 on self-push, exports stdout/file, and imports via stdin, Node stdin, and --from', async () => {
    const host = Identity.create();
    const source = createServer({ backend: new MemoryBackend(), host });
    const dest = createServer({ backend: new MemoryBackend() });
    const direct = createServer({ backend: new MemoryBackend() });
    const fetchImpl = (req: Request) => {
      const h = new URL(req.url).hostname;
      if (h === 'source') return source.fetch(req);
      if (h === 'destination') return dest.fetch(req);
      return direct.fetch(req);
    };
    const home = mkdtempSync(join(tmp, 'rep-h-'));
    const wc = mkdtempSync(join(tmp, 'rep-wc-'));
    const out: string[] = [];
    const env = (cwd: string, stdin?: () => Promise<string>) => ({
      cwd,
      home,
      fetchImpl,
      stdin,
      out: (l: string) => out.push(l),
    });
    await run(['identity', 'init'], env(home));
    const identity = loadIdentity(home);
    await run(['create', 'proj', '--server', 'http://source'], env(home));
    await run(['clone', 'proj', wc, '--server', 'http://source'], env(wc));
    writeFileSync(join(wc, 'a.rs'), 'fn a() {}');
    await run(['push', '-m', 'self'], env(wc));
    out.length = 0;
    expect(await run(['reputation', identity.did], env(wc))).toBe(0);
    expect(out.join('\n')).toContain('attested: 0');

    await new Client('http://source', identity, fetchImpl).importReputation({
      format: 'thaddeus.reputation.v1',
      subject: identity.did,
      contributions: [
        signContribution(
          {
            repo: 'independent/project',
            ref: 'merge-proof',
            kind: 'merge',
            at: '2026-07-14T00:00:00.000Z',
          },
          identity,
          host
        ),
      ],
    });
    out.length = 0;
    expect(
      await run(
        ['reputation', 'export', identity.did, '--server', 'http://source'],
        env(home)
      )
    ).toBe(0);
    const archive = out.join('\n');
    const file = join(home, 'rep.json');
    expect(
      await run(
        [
          'reputation',
          'export',
          identity.did,
          '--server',
          'http://source',
          '--output',
          file,
        ],
        env(home)
      )
    ).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(`${archive}\n`);

    out.length = 0;
    expect(
      await run(
        ['reputation', 'import', '-', '--server', 'http://destination'],
        env(home, () => Promise.resolve(archive))
      )
    ).toBe(0);
    expect(out.join('\n')).toContain('imported 1 contribution(s)');

    // Verify Node process.stdin fallback works without touching Bun.stdin.
    const stdinDesc = Object.getOwnPropertyDescriptor(process, 'stdin');
    const bunStdin = Bun.stdin as { text: () => Promise<string> };
    const origBunText = bunStdin.text;
    Object.defineProperty(process, 'stdin', {
      configurable: true,
      enumerable: true,
      value: Readable.from([archive]),
      writable: true,
    });
    bunStdin.text = () => Promise.reject(new Error('Bun.stdin used'));
    try {
      out.length = 0;
      expect(
        await run(
          ['reputation', 'import', '-', '--server', 'http://destination'],
          env(home)
        )
      ).toBe(0);
      expect(out.join('\n')).toContain('already present');
    } finally {
      bunStdin.text = origBunText;
      if (stdinDesc !== undefined) {
        Object.defineProperty(process, 'stdin', stdinDesc);
      }
    }

    out.length = 0;
    expect(
      await run(
        [
          'reputation',
          'import',
          '--from',
          'http://source',
          '--server',
          'http://direct',
          '--json',
        ],
        env(home)
      )
    ).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ imported: 1, total: 1 });
  });

  test('schedule-reveal schedules committed content, reports early reveal, and rejects invalid --at', async () => {
    const server = createServer({ backend: new MemoryBackend() });
    const home = mkdtempSync(join(tmp, 'rev-h-'));
    const work = mkdtempSync(join(tmp, 'rev-w-'));
    const out: string[] = [];
    const env = (cwd: string) => ({
      cwd,
      home,
      fetchImpl: server.fetch.bind(server),
      out: (l: string) => out.push(l),
    });
    expect(await run(['schedule-reveal', 'x', '--at', 'bad'], env(home))).toBe(
      2
    );
    expect(out.join('\n')).toContain('invalid --at');

    await run(['identity', 'init'], env(home));
    await run(['create', 'http://t', 'r'], env(home));
    await run(['clone', 'http://t', 'r', work], env(home));
    writeFileSync(join(work, 'news.md'), 'not yet');
    await run(['push'], env(work));

    out.length = 0;
    const at = '2099-01-01T00:00:00.000Z';
    expect(
      await run(['schedule-reveal', 'news.md', '--at', at, '--json'], env(work))
    ).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({
      path: 'news.md',
      at,
      scheduled: true,
      public: false,
    });
    out.length = 0;
    expect(await run(['reveal', 'news.md', '--json'], env(work))).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({
      path: 'news.md',
      released: false,
      public: false,
    });
  });
});
