import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

import { startService, type TestService } from './support';

// The MCP server as a child process an agent host starts: requests on its
// stdin, answers on its stdout, one JSON-RPC message a line and nothing
// else, diagnostics on stderr. It exits when its stdin ends.

let service: TestService;

beforeAll(async () => {
  service = await startService();
});

afterAll(async () => {
  await service.stop();
});

test('a host speaks MCP to it over stdio, and stdout holds only JSON-RPC answers', async () => {
  const { file } = await service.agent();
  const child = Bun.spawn(
    ['bun', join(import.meta.dir, 'fixtures', 'stdio.ts'), file],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }
  );
  const send = (message: unknown): void => {
    void child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {} },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'create', arguments: { retry: 'over-stdio' } },
  });
  await child.stdin.end();
  const out = await new Response(child.stdout).text();
  const err = await new Response(child.stderr).text();
  expect(await child.exited).toBe(0);
  const lines = out.trim().split('\n');
  const answers = lines.map((line) => JSON.parse(line) as { id: number });
  expect(answers.map((a) => a.id).sort((a, b) => a - b)).toEqual([1, 2, 3]);
  for (const answer of answers) {
    expect(answer).toHaveProperty('jsonrpc', '2.0');
  }
  const created = answers.find((a) => a.id === 3) as unknown as {
    result: { isError: boolean; structuredContent: { id: string } };
  };
  expect(created.result.isError).toBe(false);
  expect(created.result.structuredContent.id).toMatch(/^[0-9a-f]{32}$/);
  expect(err).toContain('thaddeus mcp: web at');
  expect(err).toContain('create ok');
});
