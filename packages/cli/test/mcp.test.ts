import { ready } from '@thaddeus.run/identity';
import {
  type AgentCredential,
  newAgentKey,
  TOOLS,
  writeCredential,
} from '@thaddeus.run/mcp';
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run } from '../src/run';
import { VERSION } from '../src/version';

// `thaddeus mcp`: the MCP server the CLI runs for one credential file. The
// tool calls themselves are tested in packages/mcp against a service over
// HTTP; here, that the command speaks the protocol on stdout and nothing
// else, and that every failure stays off stdout.

await ready();

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-mcp-cli-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// A well-formed credential file for a service nobody runs: enough for the
// handshake and the tool list, which make no request.
function credentialFile(name: string): string {
  const { key, seed } = newAgentKey();
  const credential: AgentCredential = {
    v: 1,
    type: 'thaddeus.agent-credential',
    url: 'http://127.0.0.1:9/api/trusted/acme',
    tenant: 'acme',
    repo: 'web',
    service: key.did,
    did: key.did,
    seed,
    token: 'not-a-real-token',
    expiresAt: Date.now() + 60_000,
    scopes: ['read', 'edit'],
    paths: ['**'],
    principal: key.did,
  };
  const file = join(tmp, name);
  writeCredential(file, credential);
  return file;
}

// The messages as standard input: one JSON line each, as a stream.
function lines(messages: unknown[]): AsyncIterable<Uint8Array> {
  return new Response(
    messages.map((message) => `${JSON.stringify(message)}\n`).join('')
  ).body as unknown as AsyncIterable<Uint8Array>;
}

async function mcp(argv: string[], messages: unknown[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(['mcp', ...argv], {
    cwd: tmp,
    home: tmp,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    input: lines(messages),
  });
  return { code, out, err };
}

test('it answers the MCP handshake and lists one tool per workspace call, on stdout only', async () => {
  const file = credentialFile('agent.json');
  for (const json of [[], ['--json']]) {
    const { code, out, err } = await mcp(
      ['--credential', 'agent.json', ...json],
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {} },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      ]
    );
    expect(code).toBe(0);
    const answers = out.map(
      (line) =>
        JSON.parse(line) as { id: number; result: Record<string, unknown> }
    );
    expect(answers.map((a) => a.id)).toEqual([1, 2]);
    expect(answers[0]?.result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'thaddeus', version: VERSION },
    });
    const tools = ((answers[1]?.result.tools ?? []) as { name: string }[]).map(
      (t) => t.name
    );
    expect(tools).toEqual(TOOLS.map((t) => t.name));
    expect(err.join('\n')).toContain(
      `web at http://127.0.0.1:9/api/trusted/acme`
    );
    expect(file).toBe(join(tmp, 'agent.json'));
  }
});

test('a missing credential, or no --credential, fails on stderr with a code and leaves stdout empty', async () => {
  for (const [argv, code, said] of [
    [['--credential', 'nowhere.json'], 1, 'no credential file'],
    [['--credential', 'nowhere.json', '--json'], 1, 'no credential file'],
    [[], 2, 'usage: thaddeus mcp --credential <file>'],
    [['--json'], 2, 'usage: thaddeus mcp --credential <file>'],
  ] as const) {
    const result = await mcp([...argv]);
    expect([argv.join(' '), result.code]).toEqual([argv.join(' '), code]);
    expect(result.out).toEqual([]);
    expect(result.err.join('\n')).toContain(said);
    // With --json the failure is the envelope on one stderr line.
    if ((argv as readonly string[]).includes('--json')) {
      expect(JSON.parse(result.err.at(-1) ?? '')).toMatchObject({
        error: { code: code === 2 ? 'usage' : 'bad_credential_file' },
      });
    }
  }
});
