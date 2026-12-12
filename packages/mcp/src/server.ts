import { type ToolOutcome, TOOLS, type Tools } from './tools';

// The Model Context Protocol server: JSON-RPC 2.0 over stdio, one message
// per line, as the MCP stdio transport defines it. It implements the part of
// the protocol a tool server needs: the initialize handshake, ping,
// tools/list and tools/call. A tool call's answer carries the result twice,
// as structuredContent for clients that read JSON and as text for those
// that do not. A refusal is a tool result with isError set and the
// service's stable code, so the agent sees it and can act on it; a JSON-RPC
// error is only for a message the server cannot take at all.
//
// No MCP SDK is used: the transport is a few dozen lines, and keeping it
// here keeps the CLI binary free of another dependency tree.

/** The protocol versions this server speaks, newest first. */
export const PROTOCOL_VERSIONS: readonly string[] = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

/** What an agent is told when it connects, before it calls a tool. */
export const INSTRUCTIONS = `Thaddeus remote workspaces: change a repository through tool calls, with no checkout and nothing to push.

A change: session (what you may do) -> create (a workspace on the newest version) -> files / query / read -> patch or write -> checkpoint -> propose -> land (or ask someone with integrate to land it).

Rules:
- create, write, patch and checkpoint take a retry id you choose, one per request. If one fails without an answer, send the same call with the same retry id; it never applies twice. propose and land are safe to send again as they are; share names the membership version it replaces.
- Pass the contentId you read as expect when you write a file, so you never overwrite a change you did not see. A stale_write refusal says what the path holds now.
- Prefer patch (exact text replacements) over write for edits to existing files: only the change travels.
- Refusals carry a stable error code. expired: your session ran out; ask for a renewal, then repeat the call. stale_base: the view moved; open a new workspace and redo the change there. conflict: send the same call again.`;

type Id = string | number;

// One JSON-RPC answer, as this server sends it.
type Answer =
  | { readonly jsonrpc: '2.0'; readonly id: Id; readonly result: unknown }
  | {
      readonly jsonrpc: '2.0';
      readonly id: Id | null;
      readonly error: { readonly code: number; readonly message: string };
    };

interface Request {
  readonly jsonrpc: '2.0';
  readonly id?: Id | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface McpServerOptions {
  readonly tools: Tools;
  // The server's own version, as initialize answers it.
  readonly version: string;
  // Called with one JSON-RPC message to send, as one line of text.
  readonly send: (line: string) => void;
  // Where diagnostics go, never stdout.
  readonly log?: (line: string) => void;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A tool outcome as an MCP tools/call result. */
export function toolResult(outcome: ToolOutcome): Record<string, unknown> {
  const body = outcome.ok
    ? isRecord(outcome.value)
      ? outcome.value
      : { value: outcome.value }
    : { error: outcome.error };
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }],
    structuredContent: body,
    isError: !outcome.ok,
  };
}

/** One MCP session: takes messages one line at a time and answers them. */
export class McpServer {
  readonly #options: McpServerOptions;
  #initialized = false;

  constructor(options: McpServerOptions) {
    this.#options = options;
  }

  // One answer: a result or an error for the request with `id`.
  static #result(id: Id, result: unknown): Answer {
    return { jsonrpc: '2.0', id, result };
  }

  static #error(id: Id | null, code: number, message: string): Answer {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  /**
   * Handles one line of input. Requests are answered when their work is
   * done, so several tool calls can run at once and answer in any order;
   * each answer names its request's id. A batch, which the 2025-03-26
   * revision allowed, is answered with one array once all of it is done.
   */
  async receive(line: string): Promise<void> {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.#send(McpServer.#error(null, PARSE_ERROR, 'not JSON'));
      return;
    }
    if (Array.isArray(message)) {
      // An empty batch is no request at all (JSON-RPC 2.0, section 6).
      if (message.length === 0) {
        this.#send(McpServer.#error(null, INVALID_REQUEST, 'an empty batch'));
        return;
      }
      const answers = (
        await Promise.all(message.map((m) => this.#handle(m)))
      ).filter((a): a is Answer => a !== null);
      if (answers.length > 0) this.#send(answers);
      return;
    }
    const answer = await this.#handle(message);
    if (answer !== null) this.#send(answer);
  }

  #send(message: Answer | readonly Answer[]): void {
    this.#options.send(JSON.stringify(message));
  }

  // The answer to one message, or null for a notification or an answer to
  // a request this server never sends.
  async #handle(message: unknown): Promise<Answer | null> {
    if (
      !isRecord(message) ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string'
    ) {
      if (isRecord(message) && ('result' in message || 'error' in message)) {
        return null;
      }
      return McpServer.#error(
        null,
        INVALID_REQUEST,
        'not a JSON-RPC 2.0 request'
      );
    }
    const request = message as unknown as Request;
    const id = request.id;
    // An id is a string or a number; anything else is no request.
    if (
      id !== undefined &&
      id !== null &&
      typeof id !== 'string' &&
      typeof id !== 'number'
    ) {
      return McpServer.#error(
        null,
        INVALID_REQUEST,
        'an id is a string or a number'
      );
    }
    // A notification has no id and gets no answer.
    if (id === undefined || id === null) {
      if (request.method === 'notifications/initialized') {
        this.#initialized = true;
      }
      return null;
    }
    switch (request.method) {
      case 'initialize': {
        const params = isRecord(request.params) ? request.params : {};
        const asked =
          typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : '';
        return McpServer.#result(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked)
            ? asked
            : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: 'thaddeus',
            title: 'Thaddeus remote workspaces',
            version: this.#options.version,
          },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return McpServer.#result(id, {});
      case 'tools/list':
        return McpServer.#result(id, { tools: TOOLS });
      case 'tools/call': {
        const params = isRecord(request.params) ? request.params : null;
        if (params === null || typeof params.name !== 'string') {
          return McpServer.#error(
            id,
            INVALID_PARAMS,
            'tools/call needs a tool name'
          );
        }
        if (!TOOLS.some((tool) => tool.name === params.name)) {
          return McpServer.#error(
            id,
            INVALID_PARAMS,
            `no tool named ${params.name}`
          );
        }
        const started = Date.now();
        const outcome = await this.#options.tools.run(
          params.name,
          params.arguments
        );
        this.#options.log?.(
          `${params.name} ${outcome.ok ? 'ok' : outcome.error.code} ${Date.now() - started}ms`
        );
        return McpServer.#result(id, toolResult(outcome));
      }
      default:
        return McpServer.#error(
          id,
          METHOD_NOT_FOUND,
          `no method ${request.method}`
        );
    }
  }

  /** True once the client sent notifications/initialized. */
  get initialized(): boolean {
    return this.#initialized;
  }
}

/**
 * Serves MCP over a stream of input lines, such as a process's stdin,
 * until the stream ends. Answers go to `send` one line each.
 */
export async function serveLines(
  input: AsyncIterable<Uint8Array | string>,
  server: McpServer
): Promise<void> {
  const decoder = new TextDecoder();
  let buffered = '';
  const running = new Set<Promise<void>>();
  // The first request that failed in the host's own callbacks, such as a
  // `send` to a closed stdout. It ends the session once the input ends.
  let failed: { readonly error: unknown } | null = null;
  const start = (line: string): void => {
    const work = server
      .receive(line)
      .catch((error: unknown) => {
        failed ??= { error };
      })
      .finally(() => running.delete(work));
    running.add(work);
  };
  for await (const chunk of input) {
    buffered +=
      typeof chunk === 'string'
        ? chunk
        : decoder.decode(chunk, { stream: true });
    let newline = buffered.indexOf('\n');
    while (newline !== -1) {
      start(buffered.slice(0, newline).replace(/\r$/, ''));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf('\n');
    }
  }
  if (buffered.trim() !== '') start(buffered);
  // Requests still running when the input ended get their answers.
  await Promise.all(running);
  if (failed !== null) throw (failed as { readonly error: unknown }).error;
}
