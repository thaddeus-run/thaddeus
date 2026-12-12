import { serveMcp } from '../../src';

// The MCP server as its own process over stdin and stdout, as `thaddeus mcp`
// runs it: `bun test/fixtures/stdio.ts <credential file>`.
const file = process.argv[2];
if (file === undefined) throw new Error('usage: stdio.ts <credential file>');
await serveMcp({
  credential: file,
  version: '0.0.0-test',
  input: process.stdin,
  write: (line) => process.stdout.write(`${line}\n`),
  log: (line) => process.stderr.write(`${line}\n`),
});
