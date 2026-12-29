import { type Scope, SCOPES } from '@thaddeus.run/authority';
import {
  CALL_FILES,
  type FileEdit,
  type FilePatchRequest,
  type FileRequest,
  QUEUE_PAGE,
  type ReadResult,
  type TransactionRequest,
  WorkspaceClient,
  type WorkspaceMember,
  WorkspaceRefusal,
} from '@thaddeus.run/workspace';

import {
  type AgentCredential,
  CredentialError,
  type CredentialFile,
  credentialKey,
} from './credential';

// The tools the MCP server offers. Each is one call of the remote workspace
// API with the same name as the HTTP route and the SDK method, so what an
// agent learns from one applies to the others, and the refusal codes are the
// service's own. A tool only translates: file bytes travel as UTF-8 text or
// base64, and everything else passes through as the service answers it.

/**
 * The most bytes of file content one `read` tool answer carries, shared
 * among the files it names. The service answers up to 8 MiB a call, but an
 * MCP client puts a tool's answer into the model's context, and clients cap
 * that (Claude Code at about 25,000 tokens unless configured), so a larger
 * answer would fail there. A file cut short says its whole size, and the
 * agent reads on from `offset`.
 */
export const READ_BYTES: number = 64 * 1024;

/** A JSON Schema, as an MCP tool's `inputSchema` carries it. */
type Schema = Readonly<Record<string, unknown>>;

export interface ToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Schema;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

const workspace: Schema = {
  type: 'string',
  description: 'The workspace id that create or list answered.',
};
const retry: Schema = {
  type: 'string',
  minLength: 1,
  maxLength: 128,
  description:
    'Your own id for this request, unique per request, such as "fix-login-1". If the call fails without an answer (a timeout, a closed connection), send the same call again with the same retry id: the service answers from what it committed and never applies it twice.',
};
const expectSeq: Schema = {
  type: 'object',
  properties: { seq: { type: 'integer', minimum: 0 } },
  required: ['seq'],
  additionalProperties: false,
  description:
    'Refuse unless the workspace is still at this sequence (the seq a call answered).',
};
const contentId: Schema = {
  type: 'string',
  pattern: '^[0-9a-f]{64}$',
  description: 'A content id that a read, files or write answered.',
};
const checkpointRef: Schema = {
  type: ['string', 'integer'],
  description: 'The checkpoint by name, or by its number counted from 1.',
};
// Where the page before ended, passed back as it was answered: a path, or
// an object such as {"position": 12} or {"path": "src/a.ts", "line": 40}.
const cursor: Schema = {
  anyOf: [{ type: 'string' }, { type: 'object' }],
  description: 'The next of the page before, passed back as it was answered.',
};
const page = (most: number): Record<string, Schema> => ({
  limit: { type: 'integer', minimum: 1, maximum: most },
});

function object(
  properties: Record<string, Schema>,
  required: readonly string[] = []
): Schema {
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  };
}

const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Every tool the server lists, in the order an agent uses them. */
export const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'session',
    title: 'What this credential may do',
    description:
      'Says who the credential is for, which repository, paths and symbols it reaches for one scope, and when it expires. Call it first. Refused as `expired` or `revoked` when the credential no longer works.',
    inputSchema: object({
      scope: {
        type: 'string',
        enum: SCOPES,
        description: 'The scope to check, read when left out.',
      },
    }),
    annotations: READ,
  },
  {
    name: 'create',
    title: 'Open a workspace',
    description:
      'Opens a workspace on the newest version of a view (main unless given), or on base.version. It copies nothing: it costs the same for any repository size. You own it, and no other key reaches it until you share it. Sent again with the same retry id, it returns the workspace it opened.',
    inputSchema: object(
      {
        name: { type: 'string', maxLength: 128 },
        base: object({
          view: { type: 'string' },
          version: { type: 'integer', minimum: 0 },
        }),
        retry,
      },
      ['retry']
    ),
    annotations: WRITE,
  },
  {
    name: 'list',
    title: 'List workspaces',
    description:
      'The workspaces your key owns or is a member of, 100 a page. Pass the answered next as after for the next page.',
    inputSchema: object({ after: { type: 'string' }, ...page(100) }),
    annotations: READ,
  },
  {
    name: 'get',
    title: 'A workspace',
    description:
      'One workspace: its base, its sequence (seq), how many paths it changed and what you may do in it.',
    inputSchema: object({ workspace }, ['workspace']),
    annotations: READ,
  },
  {
    name: 'files',
    title: 'List files',
    description:
      'The files of a workspace in path order with their content ids, up to 1000 a page, optionally under a prefix such as "src/". A page can be short or empty and still name a next page: pass next back as after.',
    inputSchema: object(
      {
        workspace,
        prefix: { type: 'string' },
        after: cursor,
        ...page(1000),
      },
      ['workspace']
    ),
    annotations: READ,
  },
  {
    name: 'changes',
    title: 'Changed paths',
    description:
      'The paths whose content differs from the base, with the content id before and after.',
    inputSchema: object(
      {
        workspace,
        after: cursor,
        ...page(1000),
      },
      ['workspace']
    ),
    annotations: READ,
  },
  {
    name: 'read',
    title: 'Read files',
    description: `Reads up to ${CALL_FILES} files, whole or a slice (offset and length in bytes), at most ${READ_BYTES / 1024} KiB of content a call through this tool, shared among the files. Each file comes back as text when it is UTF-8, else as base64, with its contentId: pass that as expect when you write it, so you never overwrite a change you did not see. A file cut short says its whole size and next, the byte offset to read on from. A file with deferred true did not fit and must be read again.`,
    inputSchema: object(
      {
        workspace,
        files: {
          type: 'array',
          minItems: 1,
          maxItems: CALL_FILES,
          items: {
            oneOf: [
              { type: 'string', description: 'A whole file by its path.' },
              object(
                {
                  path: { type: 'string' },
                  offset: { type: 'integer', minimum: 0 },
                  length: { type: 'integer', minimum: 0 },
                },
                ['path']
              ),
            ],
          },
        },
      },
      ['workspace', 'files']
    ),
    annotations: READ,
  },
  {
    name: 'write',
    title: 'Write or delete files',
    description:
      'Writes whole files or deletes them, as one transaction: all of it commits or none. Give each file as text (UTF-8) or base64, or delete: true. expect is the content id you read (null for a new file); the write is refused as stale_write when the path holds something else, and the refusal says what it holds. A shared workspace refuses edits without expect. For a small change to a large file, use patch instead: only the change travels.',
    inputSchema: object(
      {
        workspace,
        retry,
        expect: expectSeq,
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: CALL_FILES,
          items: object(
            {
              path: { type: 'string' },
              text: { type: 'string' },
              base64: { type: 'string' },
              delete: { type: 'boolean' },
              expect: {
                oneOf: [contentId, { type: 'null' }],
                description:
                  'The content id the path must hold, or null for no file.',
              },
            },
            ['path']
          ),
        },
      },
      ['workspace', 'retry', 'edits']
    ),
    annotations: WRITE,
  },
  {
    name: 'edit-targets',
    title: 'Read structured edit targets',
    description:
      'Returns the workspace graph for a file. Repeat while behind. For a structured patch use the ready at as observed, the symbol id as target and its locator and declaration hash as expect.',
    inputSchema: object({ workspace, path: { type: 'string' } }, [
      'workspace',
      'path',
    ]),
    annotations: READ,
  },
  {
    name: 'patch',
    title: 'Edit text or symbols',
    description:
      'For structured edits send observed from edit-targets and ordered steps instead of files. A rename takes target id, expect.locator and to. An edit-function also expects the declaration hash and replaces the body (including braces) or declaration with text. To undo, send observed and revert with the original seq and entry. For files, applies exact text replacements on the service, as one transaction, so only the change travels. Each find must occur exactly once in the file, or at least once with all: true. Up to 50 files and 200 edits a file. Refused as patch_failed (reason no_match, ambiguous, binary or missing) and nothing applies.',
    inputSchema: object(
      {
        workspace,
        retry,
        expect: expectSeq,
        observed: object(
          {
            seq: { type: 'integer' },
            entry: { type: ['string', 'null'] },
            revision: contentId,
          },
          ['seq', 'entry', 'revision']
        ),
        revert: object({ seq: { type: 'integer' }, entry: contentId }, [
          'seq',
          'entry',
        ]),
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: object(
            {
              kind: {
                enum: [
                  'rename-symbol',
                  'edit-function',
                  'write',
                  'delete',
                  'move',
                ],
              },
              target: { type: ['string', 'object'] },
              expect: { type: ['string', 'object', 'null'] },
              path: { type: 'string' },
              from: { type: 'string' },
              to: { type: 'string' },
              text: { type: 'string' },
              part: { enum: ['body', 'declaration'] },
              generated: { type: 'array', items: { type: 'object' } },
            },
            ['kind']
          ),
        },
        generated: { type: 'array', items: { type: 'object' } },
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: object(
            {
              path: { type: 'string' },
              expect: contentId,
              edits: {
                type: 'array',
                minItems: 1,
                maxItems: 200,
                items: object(
                  {
                    find: { type: 'string', minLength: 1 },
                    replace: { type: 'string' },
                    all: { type: 'boolean' },
                  },
                  ['find', 'replace']
                ),
              },
            },
            ['path', 'edits']
          ),
        },
      },
      ['workspace', 'retry']
    ),
    annotations: WRITE,
  },
  {
    name: 'query',
    title: 'Find text',
    description:
      'Finds lines that hold a text as it stands (no pattern syntax), in path order, 200 matches a page. Binary files are skipped; a file too large to search is named under skipped. Pass next back as after for the next page.',
    inputSchema: object(
      {
        workspace,
        text: { type: 'string', minLength: 1, maxLength: 1024 },
        prefix: { type: 'string' },
        ignoreCase: { type: 'boolean' },
        after: cursor,
        ...page(200),
      },
      ['workspace', 'text']
    ),
    annotations: READ,
  },
  {
    name: 'members',
    title: 'Who a workspace is shared with',
    description:
      'The owner, the members and the membership version share needs.',
    inputSchema: object({ workspace }, ['workspace']),
    annotations: READ,
  },
  {
    name: 'share',
    title: 'Share a workspace',
    description:
      'Replaces who the workspace is shared with (owner only). Each member is a did:key with read, edit or both over path patterns such as "src/**". expectedVersion is the membership version members answered.',
    inputSchema: object(
      {
        workspace,
        expectedVersion: { type: 'integer', minimum: 0 },
        members: {
          type: 'array',
          maxItems: 64,
          items: object(
            {
              did: { type: 'string' },
              scopes: {
                type: 'array',
                items: { type: 'string', enum: ['read', 'edit'] },
              },
              paths: { type: 'array', items: { type: 'string' } },
              except: { type: 'array', items: { type: 'string' } },
            },
            ['did', 'scopes', 'paths']
          ),
        },
      },
      ['workspace', 'expectedVersion', 'members']
    ),
    annotations: WRITE,
  },
  {
    name: 'checkpoint',
    title: 'Checkpoint the workspace',
    description:
      'Names what the workspace holds now, on the service: the exact revision of every path, bound to the journal entry that produced it. Nothing to push. Names are used once per workspace. With expect, refused as stale_write unless the workspace is still at that sequence.',
    inputSchema: object(
      {
        workspace,
        name: { type: 'string', minLength: 1, maxLength: 128 },
        retry,
        expect: expectSeq,
      },
      ['workspace', 'name', 'retry']
    ),
    annotations: WRITE,
  },
  {
    name: 'checkpoints',
    title: 'List checkpoints',
    description:
      'The checkpoints of a workspace in order, each with its proposal if it has one.',
    inputSchema: object(
      { workspace, after: { type: 'integer', minimum: 0 }, ...page(100) },
      ['workspace']
    ),
    annotations: READ,
  },
  {
    name: 'queue',
    title: 'Review proposed checkpoints',
    description:
      'List landing attempts and current gates for your key. Pass next as after, or poll the same page with known set to its version. Unchanged pages return null items.',
    inputSchema: object(
      {
        workspace,
        after: { type: 'integer', minimum: 0 },
        known: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        ...page(QUEUE_PAGE),
      },
      ['workspace']
    ),
    annotations: READ,
  },
  {
    name: 'propose',
    title: 'Propose a checkpoint for landing',
    description:
      "Offers a checkpoint for landing on the view the workspace's base came from. Refused as stale_base when that view has moved past the base: then open a new workspace (create) on the newest version, make the change there and propose that. Proposing again answers the same proposal.",
    inputSchema: object({ workspace, checkpoint: checkpointRef }, [
      'workspace',
      'checkpoint',
    ]),
    annotations: WRITE,
  },
  {
    name: 'approve',
    title: 'Approve a proposed checkpoint',
    description:
      'Records a review of this exact proposal and returns signed evidence to cite when landing. Requires approve (formerly review) over every changed path.',
    inputSchema: object({ workspace, checkpoint: checkpointRef }, [
      'workspace',
      'checkpoint',
    ]),
    annotations: { ...WRITE, idempotentHint: false },
  },
  {
    name: 'land',
    title: 'Land a proposed checkpoint',
    description:
      "Lands a proposed checkpoint as the view's next version, if the view is still at the base. Needs a credential with integrate over every changed path; without it, refused as scope_denied: report the workspace and checkpoint, and the member who runs you lands it. Safe to send again after a lost answer: it lands at most once and answers the version it wrote.",
    inputSchema: object(
      {
        workspace,
        checkpoint: checkpointRef,
        evidence: {
          type: 'array',
          items: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          description: 'Approval and check record ids a landing rule asks for.',
        },
      },
      ['workspace', 'checkpoint']
    ),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

/** A tool call's answer: the service's answer as JSON, or its refusal. */
export type ToolOutcome =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly status?: number;
        readonly details?: Readonly<Record<string, unknown>>;
      };
    };

/** A refusal a tool reports before it reaches the service. */
class ToolInputError extends Error {
  readonly code = 'malformed';
}

/** A request that got no whole answer: the call may or may not have applied. */
class Unreachable extends Error {
  readonly code = 'unreachable';
}

type Fetch = (request: Request) => Promise<Response>;

// The fetch the client uses: it reads each answer whole, so a connection
// that fails before or during the answer is told apart from every other
// failure. Only those are `unreachable`; anything else is a fault that
// sending the same call again would repeat.
function wholeAnswers(fetchImpl: Fetch): Fetch {
  return async (request) => {
    let response: Response;
    let body: ArrayBuffer;
    try {
      response = await fetchImpl(request);
      body = await response.arrayBuffer();
    } catch (error) {
      throw new Unreachable(
        error instanceof Error ? error.message : String(error)
      );
    }
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

// Throws a `malformed` refusal unless `value` is a non-empty list of
// objects, each with a string `path`: the shape the SDK relies on before
// the service checks the rest.
function files(what: string, value: unknown): Record<string, unknown>[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some(
      (entry) =>
        !(
          typeof entry === 'string' ||
          (isRecord(entry) && typeof entry.path === 'string')
        )
    )
  ) {
    throw new ToolInputError(
      `${what} must be a list of at least one file, each with a path`
    );
  }
  return value as Record<string, unknown>[];
}

// A checkpoint as a tool names it: its name or its number.
function checkpointOf(args: Record<string, unknown>): string | number {
  const { checkpoint } = args;
  if (typeof checkpoint === 'string' || typeof checkpoint === 'number') {
    return checkpoint;
  }
  throw new ToolInputError('checkpoint is required: its name or its number');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function given(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value === '') {
    throw new ToolInputError(`${key} is required`);
  }
  return value;
}

// The fields of `args` that are present, for inputs the SDK takes whole.
function some(
  args: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (args[key] !== undefined) out[key] = args[key];
  return out;
}

// A byte order mark is kept as the text's first character, so text written
// back holds the same bytes.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// A read answer with each file's bytes as text when they are UTF-8, and as
// base64 when they are not, so the answer is plain JSON.
// A file cut short also names `next`, the byte offset to read on from;
// null once the answer reaches the file's end.
function readable(result: ReadResult): unknown {
  return {
    seq: result.seq,
    files: result.files.map((file) => {
      const { bytes, ...rest } = file;
      if (bytes === null) return { ...rest, text: null, next: null };
      const end = file.offset + bytes.length;
      const next = file.size !== null && end < file.size ? end : null;
      try {
        return { ...rest, text: decoder.decode(bytes), next };
      } catch {
        return {
          ...rest,
          base64: Buffer.from(bytes).toString('base64'),
          next,
        };
      }
    }),
  };
}

// Standard base64 with its padding, or nothing for an empty file.
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// A write's edits as the SDK takes them: text or base64 to bytes.
function edits(value: unknown): FileEdit[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ToolInputError('edits must list at least one file');
  }
  return value.map((entry: unknown): FileEdit => {
    if (!isRecord(entry) || typeof entry.path !== 'string') {
      throw new ToolInputError('each edit needs a path');
    }
    const { path } = entry;
    const sources = ['text', 'base64', 'delete'].filter(
      (k) => entry[k] !== undefined && entry[k] !== false
    );
    if (sources.length !== 1) {
      throw new ToolInputError(
        `the edit of ${path} needs exactly one of text, base64 or delete: true`
      );
    }
    if (entry.delete === true) {
      // A delete expects the content it removes; null would mean no file,
      // which leaves nothing to delete, so it is refused, not dropped.
      if (entry.expect === null) {
        throw new ToolInputError(
          `the delete of ${path} expects a content id, or no expect; null means no file`
        );
      }
      return {
        kind: 'delete',
        path,
        ...(entry.expect === undefined
          ? {}
          : { expect: entry.expect as string }),
      };
    }
    let bytes: Uint8Array;
    if (typeof entry.text === 'string') {
      bytes = new TextEncoder().encode(entry.text);
    } else if (typeof entry.base64 === 'string') {
      // Node decodes what it can of malformed base64 and drops the rest, so
      // a typo would write an empty or shortened file. It is refused instead.
      if (!BASE64.test(entry.base64)) {
        throw new ToolInputError(`the base64 of ${path} is not valid base64`);
      }
      bytes = Uint8Array.from(Buffer.from(entry.base64, 'base64'));
    } else {
      throw new ToolInputError(`the edit of ${path} has no text or base64`);
    }
    return {
      kind: 'write',
      path,
      bytes,
      ...(entry.expect === undefined
        ? {}
        : { expect: entry.expect as string | null }),
    };
  });
}

// Runs one tool against the service with the client for the credential as
// it stands now.
async function call(
  client: WorkspaceClient,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (name) {
    case 'session':
      return client.session((args.scope as Scope | undefined) ?? 'read');
    case 'create':
      return client.create({
        ...(some(args, ['name', 'base']) as {
          name?: string;
          base?: { view?: string; version?: number };
        }),
        retry: given(args, 'retry'),
      });
    case 'list':
      return client.list(some(args, ['after', 'limit']));
    case 'get':
      return client.get(given(args, 'workspace'));
    case 'files':
      return client.files(
        given(args, 'workspace'),
        some(args, ['prefix', 'after', 'limit'])
      );
    case 'changes':
      return client.changes(
        given(args, 'workspace'),
        some(args, ['after', 'limit'])
      );
    case 'read': {
      const asked = files('files', args.files);
      // Each file gets an equal share of what one answer carries.
      const share = Math.max(1, Math.floor(READ_BYTES / asked.length));
      const requests = asked.map((entry): FileRequest => {
        const request =
          typeof entry === 'string'
            ? { path: entry }
            : (entry as unknown as FileRequest);
        return {
          ...request,
          length: Math.min(request.length ?? share, share),
        };
      });
      return readable(await client.read(given(args, 'workspace'), requests));
    }
    case 'write':
      return client.write(given(args, 'workspace'), edits(args.edits), {
        retry: given(args, 'retry'),
        ...(args.expect === undefined
          ? {}
          : { expect: args.expect as { seq: number } }),
      });
    case 'edit-targets':
      return client.editTargets(given(args, 'workspace'), given(args, 'path'));
    case 'patch':
      if ('steps' in args || 'revert' in args || 'observed' in args) {
        if ('files' in args || 'expect' in args)
          throw new ToolInputError('use either files or structured steps');
        return client.transaction(given(args, 'workspace'), {
          retry: given(args, 'retry'),
          ...some(args, ['observed', 'steps', 'revert', 'generated']),
        } as TransactionRequest);
      }
      for (const file of files('files', args.files)) {
        if (typeof file === 'string' || !Array.isArray(file.edits)) {
          throw new ToolInputError(
            'each file of a patch is {path, edits: [{find, replace}]}'
          );
        }
      }
      return client.patch(
        given(args, 'workspace'),
        args.files as FilePatchRequest[],
        {
          retry: given(args, 'retry'),
          ...(args.expect === undefined
            ? {}
            : { expect: args.expect as { seq: number } }),
        }
      );
    case 'query':
      return client.query(given(args, 'workspace'), {
        text: given(args, 'text'),
        ...some(args, ['prefix', 'ignoreCase', 'after', 'limit']),
      });
    case 'members':
      return client.members(given(args, 'workspace'));
    case 'share':
      if (!Array.isArray(args.members)) {
        throw new ToolInputError(
          'members must be a list, empty to share with nobody'
        );
      }
      if (typeof args.expectedVersion !== 'number') {
        throw new ToolInputError(
          'expectedVersion is required: the version members answered'
        );
      }
      return client.share(
        given(args, 'workspace'),
        args.members as WorkspaceMember[],
        args.expectedVersion
      );
    case 'checkpoint':
      return client.checkpoint(given(args, 'workspace'), given(args, 'name'), {
        retry: given(args, 'retry'),
        ...(args.expect === undefined
          ? {}
          : { expect: args.expect as { seq: number } }),
      });
    case 'checkpoints':
      return client.checkpoints(
        given(args, 'workspace'),
        some(args, ['after', 'limit'])
      );
    case 'queue':
      return client.queue(
        given(args, 'workspace'),
        some(args, ['after', 'limit', 'known'])
      );
    case 'propose':
      return client.propose(given(args, 'workspace'), checkpointOf(args));
    case 'approve':
      return client.approve(given(args, 'workspace'), checkpointOf(args));
    case 'land':
      if (args.evidence !== undefined && !Array.isArray(args.evidence)) {
        throw new ToolInputError('evidence must be a list of record ids');
      }
      return client.land(
        given(args, 'workspace'),
        checkpointOf(args),
        args.evidence === undefined
          ? {}
          : { evidence: args.evidence as string[] }
      );
    default:
      throw new ToolInputError(`no tool named ${name}`);
  }
}

// What an agent should do about a refusal, for the codes it can act on.
const NEXT: Readonly<Record<string, string>> = {
  expired:
    'The session expired. Ask the member who runs you for a new session for the same key (thaddeus hub agent --renew <file>); this server reads the credential file again before every call, so then send the same call again. Your workspaces are unchanged.',
  revoked:
    'The credential was revoked. Stop and tell the person who runs you; a new session is theirs to give.',
  stale_write:
    'The path or workspace changed since you read it. Read it again, decide, and write with the new content id or sequence.',
  expectation_required:
    'This workspace is shared: give expect on every edit (the content id you read, or null for a new file).',
  stale_base:
    "The view moved past this workspace's base. Open a new workspace (create) on the newest version, make the change there, checkpoint and propose it.",
  conflict:
    'The workspace or view kept moving. Send the same call again with the same retry id.',
  retry_reused:
    'That retry id already went with a different request. Use a new retry id for a new request.',
  scope_denied:
    'Your credential or membership does not reach this path or call. Work inside what session says you may do.',
  not_found:
    'No workspace with that id that your key may reach. Use list to find yours.',
  patch_failed:
    'A text edit did not apply; nothing changed. Read the file and send edits whose find text occurs exactly once.',
  name_taken: 'That checkpoint name is used. Choose another name.',
  not_proposed: 'Propose the checkpoint before landing it.',
  no_changes:
    'The checkpoint holds what its base holds. Make a change before proposing.',
  too_large:
    'Over a bound of one call. Split the request, or read the file in slices.',
};

/** The outcome of one refusal or failure, as a tool reports it. */
export function outcomeOf(error: unknown): ToolOutcome {
  if (error instanceof WorkspaceRefusal) {
    const next = NEXT[error.code];
    return {
      ok: false,
      error: {
        code: error.code,
        message:
          next === undefined ? error.message : `${error.message}. ${next}`,
        status: error.status,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  if (error instanceof ToolInputError || error instanceof CredentialError) {
    return { ok: false, error: { code: error.code, message: error.message } };
  }
  const message = error instanceof Error ? error.message : String(error);
  // The service could not be reached, or its answer broke off on the way
  // (an answer cut short does not decode). A change sent with a retry id is
  // safe to send again.
  if (error instanceof Unreachable || error instanceof SyntaxError) {
    return {
      ok: false,
      error: {
        code: 'unreachable',
        message: `${message}. The service did not answer; the call may or may not have applied. Send the same call again (with the same retry id, where it takes one).`,
      },
    };
  }
  return {
    ok: false,
    error: {
      code: 'failed',
      message: `${message}. The thaddeus MCP server could not run this call; sending it again unchanged fails the same way. Check the arguments against the tool's schema.`,
    },
  };
}

/**
 * Runs tools for one agent: a client built from the credential file, and
 * built again when the file names another key or service. A new token alone
 * is handed to the same client.
 */
export class Tools {
  readonly #file: CredentialFile;
  readonly #fetch: ((request: Request) => Promise<Response>) | undefined;
  #client: WorkspaceClient | null = null;
  #for: AgentCredential | null = null;

  constructor(
    file: CredentialFile,
    fetchImpl?: (request: Request) => Promise<Response>
  ) {
    this.#file = file;
    this.#fetch = fetchImpl;
  }

  #clientNow(): WorkspaceClient {
    const credential = this.#file.current();
    const previous = this.#for;
    if (
      this.#client === null ||
      previous === null ||
      previous.url !== credential.url ||
      previous.tenant !== credential.tenant ||
      previous.repo !== credential.repo ||
      previous.did !== credential.did ||
      previous.seed !== credential.seed ||
      JSON.stringify(previous.symbols) !== JSON.stringify(credential.symbols) ||
      JSON.stringify(previous.paths) !== JSON.stringify(credential.paths) ||
      JSON.stringify(previous.except ?? []) !==
        JSON.stringify(credential.except ?? [])
    ) {
      this.#client = new WorkspaceClient({
        url: credential.url,
        tenant: credential.tenant,
        repo: credential.repo,
        key: credentialKey(credential),
        token: credential.token,
        covered: {
          paths: credential.paths,
          ...(credential.symbols === undefined
            ? {}
            : { symbols: credential.symbols }),
          ...(credential.except === undefined
            ? {}
            : { except: credential.except }),
        },
        fetch: wholeAnswers(this.#fetch ?? ((request) => fetch(request))),
      });
    } else if (previous.token !== credential.token) {
      this.#client.renew(credential.token);
    }
    this.#for = credential;
    return this.#client;
  }

  /** Runs one tool and reports its answer or refusal; it never throws. */
  async run(name: string, args: unknown): Promise<ToolOutcome> {
    try {
      if (!TOOLS.some((tool) => tool.name === name)) {
        throw new ToolInputError(`no tool named ${name}`);
      }
      const input = args === undefined ? {} : args;
      if (!isRecord(input)) {
        throw new ToolInputError('the arguments must be an object');
      }
      return { ok: true, value: await call(this.#clientNow(), name, input) };
    } catch (error) {
      return outcomeOf(error);
    }
  }
}
