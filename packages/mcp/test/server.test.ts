import { OPS } from '@thaddeus.run/workspace';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CredentialFile,
  INSTRUCTIONS,
  McpServer,
  PROTOCOL_VERSIONS,
  READ_BYTES,
  readCredential,
  serveLines,
  Tools,
  TOOLS,
} from '../src';
import { FILES, startService, type TestService } from './support';

// The MCP server in this process, spoken to line by line as a client over
// stdio would, against a trusted service over HTTP.

let service: TestService;

beforeAll(async () => {
  service = await startService();
});

afterAll(async () => {
  await service.stop();
});

interface Answer {
  readonly id: number | null;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

// A client of one MCP server: sends a request line and waits for the
// answer with its id.
function connect(
  file: string,
  fetchImpl?: (request: Request) => Promise<Response>
) {
  const answers = new Map<number | null, Answer>();
  const server = new McpServer({
    tools: new Tools(new CredentialFile(file), fetchImpl),
    version: '0.0.0-test',
    send: (line) => {
      const answer = JSON.parse(line) as Answer;
      answers.set(answer.id, answer);
    },
  });
  let next = 1;
  const request = async (method: string, params?: unknown): Promise<Answer> => {
    const id = next++;
    await server.receive(
      JSON.stringify({ jsonrpc: '2.0', id, method, params })
    );
    const answer = answers.get(id);
    if (answer === undefined) throw new Error(`no answer to ${method}`);
    return answer;
  };
  // One tool call: its structured answer, and whether it was a refusal.
  const tool = async (
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<{ isError: boolean; body: Record<string, unknown> }> => {
    const answer = await request('tools/call', { name, arguments: args });
    const result = answer.result as {
      isError: boolean;
      structuredContent: Record<string, unknown>;
      content: { type: string; text: string }[];
    };
    // The text a client without structured output reads says the same.
    expect(JSON.parse(result.content[0]?.text ?? '')).toEqual(
      result.structuredContent
    );
    return { isError: result.isError, body: result.structuredContent };
  };
  return { server, request, tool, answers };
}

describe('the protocol', () => {
  test('initialize answers the version asked for, the tools capability and how to use them', async () => {
    const { file } = await service.agent();
    const { request, server } = connect(file);
    const init = await request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(init.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'thaddeus', version: '0.0.0-test' },
      instructions: INSTRUCTIONS,
    });
    const newer = await request('initialize', {
      protocolVersion: '2099-01-01',
    });
    expect(newer.result?.protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
    await server.receive(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    );
    expect(server.initialized).toBe(true);
    expect((await request('ping')).result).toEqual({});
  });

  test('the tools are the workspace calls, by the names the SDK and HTTP routes use', async () => {
    const { file } = await service.agent();
    const { request } = connect(file);
    const listed = (await request('tools/list')).result as {
      tools: { name: string; inputSchema: { type: string } }[];
    };
    expect(listed.tools.map((t) => t.name).sort()).toEqual([...OPS].sort());
    for (const tool of listed.tools) {
      expect(tool.inputSchema.type).toBe('object');
    }
    expect(TOOLS).toHaveLength(OPS.length);
  });

  test('a message it cannot take is a JSON-RPC error; a notification gets no answer', async () => {
    const { file } = await service.agent();
    const { request, server, answers } = connect(file);
    expect((await request('resources/list')).error?.code).toBe(-32601);
    expect((await request('tools/call', { name: 'nope' })).error?.code).toBe(
      -32602
    );
    await server.receive('{not json');
    expect(answers.get(null)?.error?.code).toBe(-32700);
    const before = answers.size;
    await server.receive(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' })
    );
    expect(answers.size).toBe(before);
  });
});

describe('a whole change through tools', () => {
  test('session, create, files, query, read, patch, write, checkpoint, propose and land', async () => {
    const { file, credential } = await service.agent();
    const { tool } = connect(file);
    const session = await tool('session', { scope: 'edit' });
    expect(session).toMatchObject({
      isError: false,
      body: { repo: 'web', subject: credential.did, scope: 'edit' },
    });
    const created = await tool('create', { name: 'tooling', retry: 'ws-1' });
    expect(created.isError).toBe(false);
    const ws = created.body.id as string;
    const files = await tool('files', { workspace: ws, prefix: 'src/' });
    expect(
      (files.body.entries as { path: string }[]).map((e) => e.path)
    ).toEqual(['src/lib.rs', 'src/main.rs']);
    const found = await tool('query', { workspace: ws, text: 'run' });
    expect((found.body.matches as unknown[]).length).toBe(2);
    const read = await tool('read', {
      workspace: ws,
      files: ['src/lib.rs', { path: 'README.md', offset: 1 }],
    });
    const [lib, readme] = read.body.files as {
      path: string;
      text: string;
      contentId: string;
    }[];
    expect(lib?.text).toBe(FILES['src/lib.rs']);
    expect(readme?.text).toBe('ello\n');
    const patched = await tool('patch', {
      workspace: ws,
      retry: 'p-1',
      files: [
        {
          path: 'src/lib.rs',
          expect: lib?.contentId,
          edits: [{ find: 'run', replace: 'start' }],
        },
        { path: 'src/main.rs', edits: [{ find: 'run', replace: 'start' }] },
      ],
    });
    expect(patched.body).toMatchObject({ seq: 1, retried: false });
    const written = await tool('write', {
      workspace: ws,
      retry: 'w-1',
      edits: [
        { path: 'src/new.rs', text: 'pub fn new() {}\n', expect: null },
        { path: 'assets/logo.bin', base64: 'AAEC/w==' },
        { path: 'docs/guide.md', delete: true },
      ],
    });
    expect(written.body).toMatchObject({ seq: 2 });
    const binary = await tool('read', {
      workspace: ws,
      files: ['assets/logo.bin'],
    });
    expect((binary.body.files as { base64: string }[])[0]?.base64).toBe(
      'AAEC/w=='
    );
    const checkpoint = await tool('checkpoint', {
      workspace: ws,
      name: 'ready',
      retry: 'c-1',
      expect: { seq: 2 },
    });
    expect(checkpoint.body).toMatchObject({ seq: 1, changed: 5 });
    const proposed = await tool('propose', {
      workspace: ws,
      checkpoint: 'ready',
    });
    expect(proposed.isError).toBe(false);
    expect((await tool('queue', { workspace: ws })).body.items).toMatchObject([
      {
        proposal: { revision: checkpoint.body.revision },
        state: { kind: 'ready' },
      },
    ]);
    const landed = await tool('land', { workspace: ws, checkpoint: 'ready' });
    const base = created.body.base as { version: number };
    expect(landed.body).toMatchObject({
      view: 'main',
      version: base.version + 1,
      revision: checkpoint.body.revision,
    });
    const next = await tool('create', { retry: 'ws-2' });
    const after = await tool('read', {
      workspace: next.body.id as string,
      files: ['src/lib.rs', 'src/new.rs', 'docs/guide.md'],
    });
    expect(
      (after.body.files as { text: string | null }[]).map((f) => f.text)
    ).toEqual(['pub fn start() {}\n', 'pub fn new() {}\n', null]);
    const listed = await tool('checkpoints', { workspace: ws });
    expect(
      (listed.body.checkpoints as { proposal: { id: string } }[])[0]?.proposal
        .id
    ).toBe(landed.body.attempt as string);
  });
});

describe('refusals an agent acts on', () => {
  test('a stale write says what the path holds now, with what to do', async () => {
    const { file } = await service.agent();
    const { tool } = connect(file);
    const ws = (await tool('create', { retry: 'stale' })).body.id;
    const refused = await tool('write', {
      workspace: ws,
      retry: 'stale-1',
      edits: [{ path: 'README.md', text: 'x\n', expect: '0'.repeat(64) }],
    });
    expect(refused.isError).toBe(true);
    const error = refused.body.error as {
      code: string;
      status: number;
      message: string;
      details: { conflicts: { path: string; actual: string }[] };
    };
    expect(error.code).toBe('stale_write');
    expect(error.status).toBe(409);
    expect(error.message).toContain('Read it again');
    expect(error.details.conflicts[0]?.path).toBe('README.md');
  });

  test('an expired session is refused as expired, and a renewed file goes on in the same workspace', async () => {
    const { file, credential } = await service.agent({ ttlMs: 60_000 });
    const { tool } = connect(file);
    const ws = (await tool('create', { retry: 'expiring' })).body.id;
    await tool('write', {
      workspace: ws,
      retry: 'e-1',
      edits: [{ path: 'src/half.rs', text: 'half\n' }],
    });
    service.clock.advance(61_000);
    const expired = await tool('write', {
      workspace: ws,
      retry: 'e-2',
      edits: [{ path: 'src/half.rs', text: 'done\n' }],
    });
    expect((expired.body.error as { code: string }).code).toBe('expired');
    expect((expired.body.error as { message: string }).message).toContain(
      '--renew'
    );
    // The member renews; the same server reads the new token.
    await service.renew(file, credential);
    expect(readCredential(file).token).not.toBe(credential.token);
    const done = await tool('write', {
      workspace: ws,
      retry: 'e-2',
      edits: [{ path: 'src/half.rs', text: 'done\n' }],
    });
    expect(done.body).toMatchObject({ seq: 2, retried: false });
  });

  test('a lost answer is reported as unreachable, and the same call with the same retry id answers once', async () => {
    let drop = 0;
    const lossy = async (request: Request): Promise<Response> => {
      const response = await fetch(request);
      if (drop > 0) {
        drop -= 1;
        throw new TypeError('socket closed');
      }
      return response;
    };
    const { file } = await service.agent();
    const { tool } = connect(file, lossy);
    const ws = (await tool('create', { retry: 'lossy' })).body.id;
    drop = 1;
    const lost = await tool('write', {
      workspace: ws,
      retry: 'l-1',
      edits: [{ path: 'src/l.rs', text: 'l\n' }],
    });
    expect((lost.body.error as { code: string }).code).toBe('unreachable');
    const again = await tool('write', {
      workspace: ws,
      retry: 'l-1',
      edits: [{ path: 'src/l.rs', text: 'l\n' }],
    });
    expect(again.body).toMatchObject({ seq: 1, retried: true });
  });

  test('a credential file that is not one, and arguments that are not an object, are refused without a call', async () => {
    const bad = join(service.dir, 'bad.json');
    writeFileSync(bad, '{"type":"something else"}');
    const { tool } = connect(bad);
    const refused = await tool('session');
    expect(refused.body.error).toMatchObject({ code: 'bad_credential_file' });
    const { file } = await service.agent();
    const ok = connect(file);
    const missing = await ok.tool('write', { workspace: 'x' });
    expect((missing.body.error as { code: string }).code).toBe('malformed');
  });
});

describe('what a client sends that the service never sees', () => {
  test('arguments of the wrong shape are malformed, not unreachable, and nothing is sent', async () => {
    const { file } = await service.agent();
    const { tool } = connect(file);
    const ws = (await tool('create', { retry: 'shapes' })).body.id;
    const sent = service.wire.length;
    for (const [name, args] of [
      ['patch', { workspace: ws, retry: 'p' }],
      ['patch', { workspace: ws, retry: 'p', files: '[{"path":"a"}]' }],
      ['patch', { workspace: ws, retry: 'p', files: [{ path: 'README.md' }] }],
      ['read', { workspace: ws, files: [] }],
      ['share', { workspace: ws, expectedVersion: 0 }],
      ['land', { workspace: ws }],
      [
        'write',
        {
          workspace: ws,
          retry: 'd',
          edits: [{ path: 'README.md', delete: true, expect: null }],
        },
      ],
      [
        'write',
        {
          workspace: ws,
          retry: 'b',
          edits: [{ path: 'README.md', base64: '!!!!' }],
        },
      ],
      ['land', { workspace: ws, checkpoint: 'x', evidence: 'abc' }],
    ] as const) {
      const refused = await tool(name, args);
      expect([name, (refused.body.error as { code: string }).code]).toEqual([
        name,
        'malformed',
      ]);
    }
    expect(service.wire.length).toBe(sent);
  });

  test('a batch is answered with one array', async () => {
    const { file } = await service.agent();
    const { server } = connect(file);
    const lines: string[] = [];
    const batched = new McpServer({
      tools: new Tools(new CredentialFile(file)),
      version: '0',
      send: (line) => lines.push(line),
    });
    await batched.receive(
      JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      ])
    );
    expect(lines).toHaveLength(1);
    const answers = JSON.parse(lines[0] ?? '') as { id: number }[];
    expect(answers.map((a) => a.id)).toEqual([1, 2]);
    expect(server.initialized).toBe(false);
    // An empty batch, and an id that is neither a string nor a number (null
    // included, which MCP forbids), are invalid requests, answered with id
    // null and never run.
    await batched.receive('[]');
    await batched.receive(
      JSON.stringify({ jsonrpc: '2.0', id: true, method: 'ping' })
    );
    await batched.receive(
      JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' })
    );
    expect(lines.slice(1).map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'an empty batch' },
      },
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'an id is a string or a number' },
      },
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'an id is a string or a number' },
      },
    ]);
  });

  test('a send that fails is not lost: serveLines rejects with it once the input ends', async () => {
    const { file } = await service.agent();
    const broken = new McpServer({
      tools: new Tools(new CredentialFile(file)),
      version: '0',
      send: () => {
        throw new Error('stdout is closed');
      },
    });
    let caught: unknown;
    try {
      await serveLines(
        new Response('{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
          .body as unknown as AsyncIterable<Uint8Array>,
        broken
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('stdout is closed');
  });
});

describe('file content through tools', () => {
  test('a read answers at most READ_BYTES, says the whole size, and reads on from offset', async () => {
    const { file } = await service.agent();
    const { tool } = connect(file);
    const ws = (await tool('create', { retry: 'large' })).body.id;
    const big = 'x'.repeat(READ_BYTES + 1000);
    await tool('write', {
      workspace: ws,
      retry: 'large-w',
      edits: [{ path: 'big.txt', text: big }],
    });
    const first = await tool('read', { workspace: ws, files: ['big.txt'] });
    const [part] = first.body.files as {
      text: string;
      size: number;
      offset: number;
    }[];
    expect(part?.size).toBe(big.length);
    expect(part?.text.length).toBe(READ_BYTES);
    expect((part as unknown as { next: number }).next).toBe(READ_BYTES);
    const rest = await tool('read', {
      workspace: ws,
      files: [{ path: 'big.txt', offset: READ_BYTES }],
    });
    expect((rest.body.files as { text: string }[])[0]?.text.length).toBe(1000);
    expect((rest.body.files as { next: number | null }[])[0]?.next).toBeNull();
    // Two files share one answer's bytes.
    const both = await tool('read', {
      workspace: ws,
      files: ['big.txt', 'README.md'],
    });
    const [a, b] = both.body.files as { text: string }[];
    expect(a?.text.length).toBe(READ_BYTES / 2);
    expect(b?.text).toBe(FILES['README.md']);
  });

  test('a byte order mark is kept, so text read and written back is the same bytes', async () => {
    const { file } = await service.agent();
    const { tool } = connect(file);
    const ws = (await tool('create', { retry: 'bom' })).body.id;
    const written = await tool('write', {
      workspace: ws,
      retry: 'bom-w',
      edits: [
        {
          path: 'bom.txt',
          base64: Buffer.from('\ufeffa\n').toString('base64'),
        },
      ],
    });
    const [read] = (await tool('read', { workspace: ws, files: ['bom.txt'] }))
      .body.files as { text: string; contentId: string }[];
    expect(read?.text).toBe('\ufeffa\n');
    const again = await tool('write', {
      workspace: ws,
      retry: 'bom-w2',
      edits: [{ path: 'bom.txt', text: read?.text, expect: read?.contentId }],
    });
    // The same bytes: the write changes nothing.
    expect(again.body.changed).toEqual([]);
    expect((written.body.files as { contentId: string }[])[0]?.contentId).toBe(
      read?.contentId
    );
  });
});
