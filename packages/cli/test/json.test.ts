import { ClientError, ServerRefusal } from '@thaddeus.run/client';
import { ready } from '@thaddeus.run/identity';
import { FileBackend, MemoryBackend } from '@thaddeus.run/persist';
import { createServer } from '@thaddeus.run/server';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { HubRefusal } from '../src/hub-client';
import { IdentityMissingError } from '../src/identity';
import {
  CLI_ERROR_CODES,
  CliError,
  errorBody,
  errorEnvelope,
  wantsJson,
  withoutJsonFlag,
} from '../src/json';
import { type CliEnv, run } from '../src/run';
import { type AgentLaunch, runTriage, type TriageDeps } from '../src/triage';
import { RELEASES_API } from '../src/update';
import { VERSION } from '../src/version';
import { FakeHub } from './fixtures/fake-hub';

// The `--json` contract (docs/cli-json.md): every command prints exactly one
// JSON value on stdout (JSON Lines for the streaming ones), and a failure
// prints the error envelope with a stable code.

beforeAll(async () => {
  await ready();
});

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-cli-json-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Ran {
  code: number;
  out: string[];
  err: string[];
}

// Runs the CLI with captured stdout and stderr.
async function cli(
  argv: string[],
  env: Omit<CliEnv, 'out' | 'err'>
): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    ...env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out, err };
}

// The one JSON value on stdout: exactly one line, and it parses.
function single(ran: Ran): unknown {
  expect(ran.out).toHaveLength(1);
  expect(ran.out[0]).not.toContain('\n');
  return JSON.parse(ran.out[0]) as unknown;
}

// A success: exit 0 and one JSON value.
function ok(ran: Ran): unknown {
  expect({ code: ran.code, out: ran.out }).toMatchObject({ code: 0 });
  return single(ran);
}

// A parsed JSON object, to read its fields.
const rec = (value: unknown): Record<string, unknown> =>
  value as Record<string, unknown>;

// A failure: the given exit code and the envelope with the given code.
function failure(
  ran: Ran,
  code: string,
  exit: number
): { code: string; message: string; status?: number; details?: unknown } {
  expect(ran.code).toBe(exit);
  const value = single(ran) as {
    error: { code: string; message: string; status?: number };
  };
  expect(Object.keys(value)).toEqual(['error']);
  expect(value.error.code).toBe(code);
  expect(typeof value.error.message).toBe('string');
  return value.error;
}

// The JSON Lines on stdout, each parsed.
function lines(ran: Ran): Record<string, unknown>[] {
  return ran.out.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('json helpers', () => {
  test('--json is found and removed before any --', () => {
    expect(wantsJson(['status', '--json'])).toBe(true);
    expect(wantsJson(['status'])).toBe(false);
    expect(wantsJson(['show', '--', '--json'])).toBe(false);
    expect(withoutJsonFlag(['--json', 'push', '-m', 'x', '--json'])).toEqual([
      'push',
      '-m',
      'x',
    ]);
    expect(withoutJsonFlag(['show', '--json', '--', '--json'])).toEqual([
      'show',
      '--',
      '--json',
    ]);
  });

  test('errorBody classifies every kind of failure', () => {
    expect(
      errorBody(new CliError('dirty_tree', 'uncommitted', { exit: 2 }))
    ).toEqual({ code: 'dirty_tree', message: 'uncommitted' });
    expect(
      errorBody(
        new ServerRefusal('repo x already exists', 409, {
          error: 'repo x already exists',
          code: 'exists',
        })
      )
    ).toEqual({
      code: 'exists',
      message: 'repo x already exists',
      status: 409,
    });
    // Extra body fields become details; an older body gets the status code.
    expect(
      errorBody(
        new ServerRefusal('request body too large', 413, {
          error: 'request body too large',
          maxBytes: 4,
        })
      )
    ).toEqual({
      code: 'too_large',
      message: 'request body too large',
      status: 413,
      details: { maxBytes: 4 },
    });
    expect(errorBody(new HubRefusal(426, 'update_cli', 'update'))).toEqual({
      code: 'update_cli',
      message: 'update',
      status: 426,
    });
    // A workspace-style refusal: any object with a status and a code.
    expect(
      errorBody(
        Object.assign(new Error('stale base'), { status: 409, code: 'stale' })
      )
    ).toEqual({ code: 'stale', message: 'stale base', status: 409 });
    expect(
      errorBody(new ClientError('fork', 'fork: it forked', { at: 3 }))
    ).toEqual({ code: 'fork', message: 'fork: it forked', details: { at: 3 } });
    expect(errorBody(new IdentityMissingError()).code).toBe('no_identity');
    let parseError: unknown;
    try {
      parseArgs({ args: ['--nope'], options: {}, strict: true });
    } catch (error) {
      parseError = error;
    }
    expect(errorBody(parseError).code).toBe('usage');
    expect(
      errorBody(
        Object.assign(new Error('Unable to connect'), {
          code: 'ConnectionRefused',
        })
      ).code
    ).toBe('unreachable');
    expect(
      errorBody(
        Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'ECONNREFUSED' },
        })
      ).code
    ).toBe('unreachable');
    expect(errorBody(new Error('boom'))).toEqual({
      code: 'failed',
      message: 'boom',
    });
    expect(
      errorBody(Object.assign(new Error('no file'), { code: 'ENOENT' }))
    ).toEqual({
      code: 'failed',
      message: 'no file',
      details: { cause: 'ENOENT' },
    });
    expect(errorEnvelope('a string')).toEqual({
      error: { code: 'failed', message: 'a string' },
    });
  });

  test('every code the CLI names is documented', () => {
    for (const code of [
      'usage',
      'no_identity',
      'not_a_working_copy',
      'no_server',
      'confirmation_required',
      'unreachable',
      'failed',
    ]) {
      expect(CLI_ERROR_CODES[code]).toBeDefined();
    }
  });
});

describe('the error envelope', () => {
  test('a usage error, a server refusal and an unclassified error', async () => {
    const home = mkdtempSync(join(tmp, 'envelope-'));
    const srv = createServer({ backend: new MemoryBackend() });
    const env = { cwd: home, home, fetchImpl: srv.fetch.bind(srv) };

    const unknown = await cli(['frobnicate', '--json'], env);
    expect(failure(unknown, 'usage', 2).message).toBe(
      'unknown command: frobnicate'
    );
    const badFlag = await cli(['push', '--bogus', '--json'], env);
    // A flag parseArgs rejects keeps the exit code it always had.
    failure(badFlag, 'usage', 1);

    expect(await cli(['identity', 'init'], env)).toMatchObject({ code: 0 });
    expect(
      (await cli(['create', 'dup', '--server', 'http://t', '--json'], env)).code
    ).toBe(0);
    const again = await cli(
      ['create', 'dup', '--server', 'http://t', '--json'],
      env
    );
    expect(failure(again, 'exists', 1)).toEqual({
      code: 'exists',
      message: 'repo dup already exists',
      status: 409,
    });

    // A damaged identity file is no stable failure: `failed`, with its text.
    const damaged = mkdtempSync(join(tmp, 'damaged-'));
    mkdirSync(join(damaged, '.config', 'thaddeus'), { recursive: true });
    writeFileSync(join(damaged, '.config', 'thaddeus', 'identity.json'), '{}');
    const whoami = await cli(['whoami', '--json'], {
      cwd: damaged,
      home: damaged,
    });
    expect(failure(whoami, 'failed', 1).message).toBe(
      'invalid identity: expected seed and DID'
    );

    const noIdentity = mkdtempSync(join(tmp, 'none-'));
    failure(
      await cli(['whoami', '--json'], { cwd: noIdentity, home: noIdentity }),
      'no_identity',
      1
    );
    // Text mode is unchanged: the same failure is a line of text, no JSON.
    const text = await cli(['create', 'dup', '--server', 'http://t'], env);
    expect(text.code).toBe(1);
    expect(text.out).toEqual(['error: repo dup already exists']);
  });
});

const SRC = 'fn refresh() {}\nfn login() {\n  refresh();\n}\n';

describe('--json on every command', () => {
  test('a whole session prints one JSON value per command', async () => {
    const srv = createServer({ backend: new MemoryBackend() });
    const fetchImpl = srv.fetch.bind(srv);
    const home = mkdtempSync(join(tmp, 'owner-'));
    const at = (cwd: string) => ({ cwd, home, fetchImpl });

    // Version and help.
    expect(ok(await cli(['--version', '--json'], at(home)))).toEqual({
      version: VERSION,
    });
    expect(ok(await cli(['version', '--json'], at(home)))).toEqual({
      version: VERSION,
    });
    expect(ok(await cli(['help', '--json'], at(home)))).toMatchObject({
      topic: null,
    });
    expect(ok(await cli(['push', '--help', '--json'], at(home)))).toMatchObject(
      { topic: 'push' }
    );

    // Identity and the default server.
    const identity = ok(await cli(['identity', 'init', '--json'], at(home)));
    expect(identity).toMatchObject({ created: true });
    const did = rec(identity).did as string;
    expect(ok(await cli(['identity', 'init', '--json'], at(home)))).toEqual({
      did,
      created: false,
    });
    expect(ok(await cli(['whoami', '--json'], at(home)))).toEqual({ did });
    expect(ok(await cli(['use', '--json'], at(home)))).toEqual({
      defaultServer: null,
    });
    expect(ok(await cli(['use', 'http://t', '--json'], at(home)))).toEqual({
      defaultServer: 'http://t',
    });
    expect(ok(await cli(['use', '--clear', '--json'], at(home)))).toEqual({
      defaultServer: null,
    });
    failure(await cli(['create', 'proj', '--json'], at(home)), 'no_server', 2);
    ok(await cli(['use', 'http://t', '--json'], at(home)));

    // Create, list, clone.
    expect(ok(await cli(['create', 'proj', '--json'], at(home)))).toEqual({
      name: 'proj',
      owner: did,
      server: 'http://t',
    });
    expect(ok(await cli(['repos', '--json'], at(home)))).toEqual([
      { name: 'proj', owner: did },
    ]);
    const a = join(tmp, 'a');
    expect(ok(await cli(['clone', 'proj', a, '--json'], at(home)))).toEqual({
      repo: 'proj',
      server: 'http://t',
      dir: a,
      branch: 'main',
      owner: did,
      heads: [],
    });

    const inspection = failure(
      await cli(['verify', 'proj', '--json'], at(a)),
      'unverifiable_host',
      1
    );
    expect(inspection.details).toMatchObject({
      repo: 'proj',
      counts: { views: 1, ops: 0 },
    });

    // Working tree.
    expect(ok(await cli(['status', '--json'], at(a)))).toMatchObject({
      branch: 'main',
      clean: true,
    });
    writeFileSync(join(a, 'auth.rs'), SRC);
    expect(ok(await cli(['diff', '--json'], at(a)))).toMatchObject([
      { path: 'auth.rs' },
    ]);
    const pushed = ok(await cli(['push', '-m', 'initial', '--json'], at(a)));
    expect(pushed).toMatchObject({
      status: 'landed',
      branch: 'main',
      synced: true,
      rejected: [],
      warnings: [],
    });
    expect((rec(pushed).uploaded as { ops: number }).ops).toBeGreaterThan(0);
    // Nothing to publish asks the server nothing, so it does not claim the
    // copy is in sync.
    expect(ok(await cli(['push', '--json'], at(a)))).toMatchObject({
      status: 'nothing_to_publish',
      synced: null,
    });
    // Only a topic the help names is a topic.
    expect(ok(await cli(['help', 'toString', '--json'], at(a)))).toMatchObject({
      topic: null,
    });
    expect(ok(await cli(['show', '--json'], at(a)))).toMatchObject({
      view: 'main',
      files: [{ path: 'auth.rs', text: SRC }],
    });
    const log = ok(await cli(['log', '--json'], at(a)));
    const op = (log as { id: string }[])[0].id;
    expect(ok(await cli(['query', 'why', op, '--json'], at(a)))).toMatchObject({
      op: { id: op },
    });
    expect(ok(await cli(['why', op, '--json'], at(a)))).toMatchObject({
      op: { id: op },
    });
    expect(
      ok(
        await cli(
          ['query', 'touched-since', '2000-01-01T00:00:00Z', '--json'],
          at(a)
        )
      )
    ).toHaveLength(1);
    expect(ok(await cli(['query', 'by', did, '--json'], at(a)))).toHaveLength(
      1
    );
    expect(
      Array.isArray(
        ok(await cli(['query', 'callers', 'refresh', '--json'], at(a)))
      )
    ).toBe(true);
    expect(
      Array.isArray(
        ok(await cli(['query', 'references', 'refresh', '--json'], at(a)))
      )
    ).toBe(true);
    failure(
      await cli(['query', 'why', 'zzzz', '--json'], at(a)),
      'not_found',
      1
    );
    failure(await cli(['query', 'nope', '--json'], at(a)), 'usage', 2);

    // Rename and its history.
    const renamed = ok(
      await cli(
        ['rename', 'refresh', 'renew', '-m', 'clearer', '--json'],
        at(a)
      )
    );
    expect(renamed).toMatchObject({
      status: 'landed',
      from: 'refresh',
      to: 'renew',
      synced: true,
    });
    expect(ok(await cli(['history', 'renew', '--json'], at(a)))).toMatchObject({
      symbol: rec(renamed).symbol,
      renames: [{ from: 'refresh', to: 'renew' }],
    });
    failure(
      await cli(['rename', 'missing', 'other', '--json'], at(a)),
      'not_found',
      1
    );

    // Branches, a workspace, and landing a branch.
    expect(ok(await cli(['branch', '--json'], at(a)))).toEqual({
      current: 'main',
      branches: ['main'],
    });
    expect(ok(await cli(['branch', 'feature', '--json'], at(a)))).toMatchObject(
      { branch: 'feature' }
    );
    const b = join(tmp, 'b');
    expect(
      ok(await cli(['workspace', 'feature', b, '--json'], at(a)))
    ).toMatchObject({ dir: b, branch: 'feature' });
    failure(
      await cli(['workspace', 'feature', b, '--json'], at(a)),
      'exists',
      2
    );
    writeFileSync(join(b, 'feature.txt'), 'new\n');
    expect(
      ok(await cli(['push', '-m', 'feature', '--json'], at(b)))
    ).toMatchObject({ status: 'landed', branch: 'feature' });
    const preview = ok(
      await cli(['land', 'feature', '--dry-run', '--json'], at(a))
    );
    expect(preview).toMatchObject({
      from: 'feature',
      into: 'main',
      conflicts: [],
    });
    expect(rec(preview).incoming).toHaveLength(1);
    expect(ok(await cli(['land', 'feature', '--json'], at(a)))).toMatchObject({
      status: 'landed',
      from: 'feature',
      into: 'main',
      synced: true,
    });
    // Nothing new: the server's land code comes through.
    const nothing = failure(
      await cli(['land', '--json'], at(a)),
      'nothing_to_land',
      1
    );
    expect(nothing.details).toMatchObject({ conflicts: [] });
    expect(ok(await cli(['pull', '--json'], at(a)))).toMatchObject({
      repo: 'proj',
      branch: 'main',
      bootstrapped: false,
    });
    writeFileSync(join(a, 'dirty.txt'), 'x');
    failure(await cli(['pull', '--json'], at(a)), 'dirty_tree', 2);
    rmSync(join(a, 'dirty.txt'));
    for (const hidden of ['checkout', 'switch', 'merge']) {
      failure(await cli([hidden, '--json'], at(a)), 'usage', 2);
    }

    // Policy and releases.
    expect(ok(await cli(['policy', '--json'], at(a)))).toMatchObject({
      requireVerifiedProvenance: false,
    });
    expect(
      ok(await cli(['policy', 'set', '--require-provenance', '--json'], at(a)))
    ).toMatchObject({ requireVerifiedProvenance: true });
    expect(ok(await cli(['policy', 'clear', '--json'], at(a)))).toMatchObject({
      requireVerifiedProvenance: false,
    });
    expect(ok(await cli(['release', 'v1', '--json'], at(a)))).toMatchObject({
      tag: 'v1',
    });
    expect(ok(await cli(['releases', '--json'], at(a)))).toHaveLength(1);
    expect(ok(await cli(['releases', 'v1', '--json'], at(a)))).toMatchObject({
      tag: 'v1',
    });
    failure(await cli(['release', 'v1', '--json'], at(a)), 'exists', 1);
    expect(
      ok(
        await cli(
          [
            'schedule-reveal',
            'feature.txt',
            '--at',
            '2999-01-01T00:00:00Z',
            '--json',
          ],
          at(a)
        )
      )
    ).toMatchObject({ path: 'feature.txt', scheduled: true });
    expect(
      ok(await cli(['reveal', 'feature.txt', '--json'], at(a)))
    ).toMatchObject({ path: 'feature.txt', public: false });

    // A second identity: grants, review authority, vetoes.
    const guestHome = mkdtempSync(join(tmp, 'guest-'));
    const guest = ok(
      await cli(['identity', 'init', '--json'], {
        cwd: guestHome,
        home: guestHome,
      })
    );
    const guestDid = rec(guest).did as string;
    expect(ok(await cli(['grant', guestDid, '--json'], at(a)))).toMatchObject({
      agent: guestDid,
      paths: ['**'],
      maxChangesPerHour: null,
    });
    expect(ok(await cli(['grants', '--json'], at(a)))).toMatchObject([
      { agent: guestDid },
    ]);
    const reviewer = rec(
      ok(
        await cli(
          ['reviewer', 'grant', guestDid, '--paths', '**', '--json'],
          at(a)
        )
      )
    );
    expect(reviewer).toMatchObject({ reviewer: guestDid, warnings: [] });
    expect(ok(await cli(['reviewer', 'list', '--json'], at(a)))).toMatchObject([
      { id: reviewer.grant },
    ]);
    const veto = rec(ok(await cli(['veto', op, '-m', 'no', '--json'], at(a))));
    expect(veto).toMatchObject({
      op,
      reason: 'no',
      grant: 'owner',
      warnings: [],
    });
    expect(ok(await cli(['vetoes', op, '--json'], at(a)))).toMatchObject({
      op: { id: op },
      vetoes: [{ id: veto.veto }],
    });
    expect(
      ok(await cli(['veto', 'withdraw', veto.veto as string, '--json'], at(a)))
    ).toEqual({ withdrawn: veto.veto, warnings: [] });
    expect(
      ok(
        await cli(
          ['reviewer', 'revoke', reviewer.grant as string, '--json'],
          at(a)
        )
      )
    ).toEqual({ revoked: reviewer.grant, warnings: [] });
    expect(ok(await cli(['revoke', guestDid, '--json'], at(a)))).toMatchObject({
      revoked: guestDid,
      skipped: [],
      rejected: [],
    });

    // Reputation, which needs no working copy.
    expect(
      ok(await cli(['reputation', did, '--json'], at(home)))
    ).toMatchObject({ subject: did });
    const exported = rec(
      ok(await cli(['reputation', 'export', did, '--json'], at(home)))
    );
    expect(exported).toMatchObject({ subject: did, output: null });
    const archive = join(tmp, 'archive.json');
    writeFileSync(archive, JSON.stringify(exported.archive));
    expect(
      ok(await cli(['reputation', 'import', archive, '--json'], at(home)))
    ).toMatchObject({ subject: did });

    // init adopts a directory.
    const adopted = mkdtempSync(join(tmp, 'adopted-'));
    writeFileSync(join(adopted, 'a.txt'), 'a');
    expect(
      ok(await cli(['init', 'adopted', '--json'], at(adopted)))
    ).toMatchObject({
      repo: 'adopted',
      owner: did,
      alreadyInitialized: false,
      includedFiles: 1,
      server: 'http://t',
      warnings: [],
    });

    // Outside a working copy.
    failure(await cli(['status', '--json'], at(home)), 'not_a_working_copy', 2);

    // Delete needs --yes, and JSON mode never prompts.
    failure(
      await cli(['delete', 'proj', '--json'], at(home)),
      'confirmation_required',
      2
    );
    expect(
      ok(await cli(['delete', 'proj', '--yes', '--json'], at(home)))
    ).toEqual({ deleted: 'proj', server: 'http://t' });
  });

  test('watch keeps stdout for events; its failure is the envelope on stderr', async () => {
    const home = mkdtempSync(join(tmp, 'watch-'));
    const ran = await cli(['watch', '--json', '--interval', '99ms'], {
      cwd: home,
      home,
    });
    expect(ran.code).toBe(2);
    expect(ran.out).toEqual([]);
    expect(ran.err.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        error: {
          code: 'usage',
          message: 'watch interval must be at least 100ms',
        },
      },
    ]);
  });

  test('serve prints one listening line; a bad flag is the envelope', async () => {
    const home = mkdtempSync(join(tmp, 'serve-'));
    failure(
      await cli(['serve', '--port', 'nope', '--json'], { cwd: home, home }),
      'usage',
      2
    );

    // serve blocks until a signal, so it runs as its own process here.
    const data = join(home, 'data');
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, '../src/bin.ts'),
        'serve',
        '--port',
        '0',
        '--data',
        data,
        '--json',
      ],
      {
        cwd: home,
        env: { ...process.env, HOME: home },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    try {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let text = '';
      // A server that never prints its line is stopped, which ends the read.
      const deadline = setTimeout(() => child.kill(), 30_000);
      try {
        while (!text.includes('\n')) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value);
        }
      } finally {
        clearTimeout(deadline);
      }
      const listening = JSON.parse(text.split('\n')[0]) as Record<
        string,
        unknown
      >;
      expect(listening).toMatchObject({
        type: 'listening',
        store: data,
        backend: 'file',
        version: VERSION,
        attester: null,
      });
      const url = listening.url as string;
      expect((await fetch(`${url}/version`)).status).toBe(200);
      child.kill('SIGINT');
      expect(await child.exited).toBe(0);
      // Nothing else reached stdout.
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
      expect(text.trimEnd().split('\n')).toHaveLength(1);
    } finally {
      child.kill();
      await child.exited;
    }
  }, 60_000);

  test('update reports what it found', async () => {
    const home = mkdtempSync(join(tmp, 'update-'));
    const newest = (tag: string) => (req: Request) =>
      Promise.resolve(
        req.url === `${RELEASES_API}/latest`
          ? Response.json({ tag_name: tag })
          : new Response('not found', { status: 404 })
      );
    const execPath = join(home, 'thaddeus');
    expect(
      ok(
        await cli(['update', '--check', '--channel', 'release', '--json'], {
          cwd: home,
          home,
          execPath,
          fetchImpl: newest(`v${VERSION}`),
        })
      )
    ).toEqual({
      channel: 'release',
      installed: `v${VERSION}`,
      newest: `v${VERSION}`,
      action: 'up_to_date',
      warnings: [],
      channelChanged: true,
    });
    expect(
      ok(
        await cli(['update', '--check', '--json'], {
          cwd: home,
          home,
          execPath,
          fetchImpl: newest('v99.0.0'),
        })
      )
    ).toMatchObject({
      newest: 'v99.0.0',
      action: 'available',
      channelChanged: false,
    });
    // Running from source: nothing to replace.
    writeFileSync(join(home, 'bin.ts'), '');
    const source = failure(
      await cli(['update', '--json'], {
        cwd: home,
        home,
        execPath: join(home, 'bin.ts'),
        fetchImpl: newest('v99.0.0'),
      }),
      'not_updatable',
      1
    );
    expect(source.details).toEqual({ install: 'source' });
    failure(
      await cli(['update', '--channel', 'bogus', '--json'], {
        cwd: home,
        home,
      }),
      'usage',
      2
    );
  });

  test('store-copy, store-inventory and store-verify', async () => {
    const data = mkdtempSync(join(tmp, 'store-'));
    const backend = new FileBackend(data);
    await backend.put('repo/x/a', new Uint8Array([1, 2, 3]));
    await backend.put('repo/x/b', new Uint8Array([4]));
    const copy = join(tmp, 'store-copy');
    const env = { cwd: tmp, home: tmp };
    expect(
      ok(await cli(['store-copy', '--from', data, '--to', copy, '--json'], env))
    ).toEqual({ from: data, to: copy, keys: 2, bytes: 4 });
    const inventory = rec(
      ok(await cli(['store-inventory', '--store', data, '--json'], env))
    );
    expect(inventory).toMatchObject({
      store: data,
      keys: 2,
      bytes: 4,
      out: null,
    });
    expect(
      ok(
        await cli(
          ['store-verify', '--store', copy, '--against', data, '--json'],
          env
        )
      )
    ).toEqual({
      store: copy,
      against: data,
      match: true,
      keys: 2,
      bytes: 4,
      digest: inventory.digest,
    });
    await new FileBackend(copy).put('repo/x/extra', new Uint8Array([9]));
    const mismatch = failure(
      await cli(
        ['store-verify', '--store', copy, '--against', data, '--json'],
        env
      ),
      'store_mismatch',
      1
    );
    expect(mismatch.details).toMatchObject({
      missing: 0,
      extra: 1,
      changed: 0,
      keys: { extra: ['repo/x/extra'] },
    });
    failure(
      await cli(
        ['store-inventory', '--store', join(tmp, 'absent'), '--json'],
        env
      ),
      'usage',
      2
    );
  });

  test('hub login and migrate stream JSON Lines; the rest print one value', async () => {
    const keyless = createServer({ backend: new MemoryBackend() });
    const hub = await FakeHub.open();
    const fetchImpl = (request: Request): Promise<Response> =>
      new URL(request.url).host === 'keyless.test'
        ? keyless.fetch(request)
        : hub.fetch(request);
    const home = mkdtempSync(join(tmp, 'hub-'));
    const at = (cwd: string) => ({
      cwd,
      home,
      fetchImpl,
      sleep: () => Promise.resolve(),
    });
    await cli(['identity', 'init'], at(home));

    expect(ok(await cli(['hub', 'logout', '--json'], at(home)))).toMatchObject({
      removed: false,
    });
    failure(
      await cli(['hub', 'status', 'acme/web', '--json'], at(home)),
      'not_logged_in',
      1
    );
    failure(await cli(['hub', 'nope', '--json'], at(home)), 'usage', 2);

    const login = await cli(
      ['hub', 'login', 'http://localhost:4455', '--json'],
      at(home)
    );
    expect(login.code).toBe(0);
    const linked = lines(login);
    expect(linked.map((line) => line.type)).toEqual(['code', 'linked']);
    expect(linked[0]).toMatchObject({ userCode: hub.userCode });
    expect(linked[1]).toMatchObject({ url: 'http://localhost:4455' });

    // A small source on the keyless server, made with the CLI itself.
    const src = join(tmp, 'hub-src');
    ok(
      await cli(
        ['create', 'me/small', '--server', 'http://keyless.test', '--json'],
        at(home)
      )
    );
    ok(
      await cli(
        ['clone', 'me/small', src, '--server', 'http://keyless.test', '--json'],
        at(home)
      )
    );
    writeFileSync(join(src, 'readme.md'), '# small\n');
    ok(await cli(['push', '--json'], at(src)));

    const migrate = await cli(
      [
        'hub',
        'migrate',
        'http://keyless.test',
        'me/small',
        '--to',
        'acme/web',
        '--json',
      ],
      at(home)
    );
    expect(migrate.code).toBe(0);
    const steps = lines(migrate);
    expect(steps.length).toBeGreaterThan(1);
    expect(steps.slice(0, -1).every((line) => line.type === 'progress')).toBe(
      true
    );
    expect(steps.at(-1)).toMatchObject({
      type: 'result',
      org: 'acme',
      repo: 'web',
      alreadyCutOver: false,
      files: 1,
    });

    expect(
      ok(await cli(['hub', 'status', 'acme/web', '--json'], at(home)))
    ).toMatchObject({ org: 'acme', repo: 'web', state: 'cutover' });
    failure(
      await cli(['hub', 'rollback', 'acme/web', '--json'], at(home)),
      'confirmation_required',
      1
    );
    expect(
      ok(
        await cli(['hub', 'rollback', 'acme/web', '--yes', '--json'], at(home))
      )
    ).toEqual({
      org: 'acme',
      repo: 'web',
      url: 'http://localhost:4455',
      withdrawn: true,
    });
    expect(ok(await cli(['hub', 'logout', '--json'], at(home)))).toMatchObject({
      removed: true,
      url: 'http://localhost:4455',
    });
  });
});

describe('triage --json', () => {
  // TriageDeps with no network, a fixed clock and the given agents on PATH.
  function deps(
    agents: string[],
    emitted: unknown[],
    launches: AgentLaunch[],
    exitCode = 3
  ): TriageDeps {
    const home = mkdtempSync(join(tmp, 'triage-'));
    return {
      home,
      cwd: home,
      now: new Date('2026-12-12T00:00:00Z'),
      version: VERSION,
      platform: 'linux',
      arch: 'x64',
      runtime: 'Bun test',
      execPath: '/bin/thaddeus',
      fetchImpl: () => Promise.reject(new Error('offline')),
      probeTimeoutMs: 10,
      out: () => {},
      err: () => {},
      isTTY: true,
      findCommand: (name) =>
        agents.includes(name) ? `/bin/${name}` : undefined,
      ask: () => Promise.reject(new Error('JSON mode must not ask')),
      spawnAgent: (launch) => {
        launches.push(launch);
        return Promise.resolve(exitCode);
      },
      emit: (value) => emitted.push(value),
    };
  }

  test('prints the paths, and the agent and its exit code when one ran', async () => {
    const emitted: unknown[] = [];
    const launches: AgentLaunch[] = [];
    expect(await runTriage([], deps([], emitted, launches))).toBe(0);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ agent: null, exitCode: null });

    emitted.length = 0;
    expect(await runTriage([], deps(['claude'], emitted, launches))).toBe(3);
    expect(emitted).toEqual([
      expect.objectContaining({ agent: 'claude', exitCode: 3 }),
    ]);
    // The agent's own output goes to stderr, so stdout stays JSON.
    expect(launches[0].stdoutToStderr).toBe(true);
  });

  test('never asks which agent to use', async () => {
    const emitted: unknown[] = [];
    expect(await runTriage([], deps(['claude', 'codex'], emitted, []))).toBe(2);
    expect(emitted).toEqual([
      { error: expect.objectContaining({ code: 'usage' }) },
    ]);
    emitted.length = 0;
    expect(
      await runTriage(['--agent', 'codex'], deps(['claude'], emitted, []))
    ).toBe(1);
    expect(emitted).toEqual([
      { error: expect.objectContaining({ code: 'agent_not_found' }) },
    ]);
  });
});
