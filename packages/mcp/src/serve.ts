import { ready } from '@thaddeus.run/identity';

import { CredentialFile } from './credential';
import { McpServer, serveLines } from './server';
import { Tools } from './tools';

export interface ServeMcpOptions {
  // The agent credential file. It is read before the first call, to fail
  // fast on a file that is not one, and again whenever it changes.
  readonly credential: string;
  readonly version: string;
  readonly input: AsyncIterable<Uint8Array | string>;
  readonly write: (line: string) => void;
  readonly log?: (line: string) => void;
  readonly fetch?: (request: Request) => Promise<Response>;
}

/**
 * Runs an MCP server for one agent credential over line streams, such as a
 * process's stdin and stdout, until the input ends.
 */
export async function serveMcp(options: ServeMcpOptions): Promise<void> {
  await ready();
  const file = new CredentialFile(options.credential);
  const credential = file.current();
  options.log?.(
    `thaddeus mcp: ${credential.repo} at ${credential.url} as ${credential.did}, session until ${new Date(credential.expiresAt).toISOString()}`
  );
  const server = new McpServer({
    tools: new Tools(file, options.fetch),
    version: options.version,
    send: options.write,
    ...(options.log === undefined ? {} : { log: options.log }),
  });
  await serveLines(options.input, server);
}
