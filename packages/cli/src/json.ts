// The `--json` contract every CLI command follows (docs/cli-json.md):
//
// - stdout carries exactly one JSON value on one line, and nothing else.
//   Streaming commands (watch, serve, hub login, hub migrate) print JSON Lines
//   instead: one object per line.
// - Text a person would read goes to stderr in JSON mode.
// - A failure prints `{"error":{"code","message","status"?,"details"?}}` on
//   stdout and exits with the code the command uses in text mode.
// - A command never prompts in JSON mode; where it would ask, it fails with
//   `confirmation_required`.
//
// These helpers are shared so that every command, including ones added
// later, prints the same envelope and classifies errors the same way.
import { ClientError } from '@thaddeus.run/client';

import { IdentityMissingError } from './identity';
import { InitConflictError } from './repo-init';

/** Whether the command line asks for JSON: `--json` before any `--`. */
export function wantsJson(args: readonly string[]): boolean {
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).includes('--json');
}

/**
 * The command line without its `--json` flags (before any `--`), so every
 * command accepts `--json` without declaring it to parseArgs.
 */
export function withoutJsonFlag(args: readonly string[]): string[] {
  const end = args.indexOf('--');
  if (end === -1) return args.filter((arg) => arg !== '--json');
  return [
    ...args.slice(0, end).filter((arg) => arg !== '--json'),
    ...args.slice(end),
  ];
}

/** Prints one JSON value on one line. */
export function printJson(out: (line: string) => void, value: unknown): void {
  out(JSON.stringify(value));
}

/**
 * The codes the CLI itself prints, with what each means. A refusal from a
 * server or hub passes its own code through instead (see errorBody), and the
 * client's verification failures keep theirs (wrong_owner, fork, ...).
 */
export const CLI_ERROR_CODES: Readonly<Record<string, string>> = {
  usage:
    'the command line is wrong: an unknown command or flag, a missing argument or a bad value',
  no_identity: "this machine has no identity; run 'thaddeus identity init'",
  not_a_working_copy:
    'the command needs a working copy and the directory is not in one',
  no_server: 'no server was given and no default server is set',
  not_found:
    'something the command names locally does not exist: an operation, symbol, file or branch',
  ambiguous: 'an operation or symbol prefix matches more than one',
  exists: 'the target already exists, such as a workspace directory',
  init_conflict:
    'init found conflicting local state, a nested working copy or a repository name in use',
  dirty_tree: 'the working tree has uncommitted changes',
  unpublished_commits: 'the working copy has commits the server does not have',
  owner_signature_required:
    'only the repository owner can sign this; the details name the uploaded heads to hand over',
  not_owner: 'only the repository owner may do this',
  forbidden:
    'this identity lacks the authority, such as a reviewer grant that covers the operation',
  not_landed:
    'a server older than land codes blocked the land; newer servers send conflict, vetoed, delegation_denied, policy_denied or nothing_to_land',
  confirmation_required:
    'a destructive command needs --yes, and JSON mode never prompts',
  rejected: 'the server accepted the request but not the record it carried',
  recall_incomplete:
    'revoke finished, but some objects could not be rotated or were rejected',
  store_mismatch: 'store-verify found missing, extra or changed records',
  store_in_use: 'another server is running on the same store',
  store_lost: 'another server took the store over while this one served',
  not_logged_in:
    "this machine is not linked to a hub; run 'thaddeus hub login'",
  key_changed: "this machine's key changed since it was linked to the hub",
  not_migrated:
    'hub status and rollback need a migrate to this hub from this machine first',
  expired: 'the hub login code expired',
  cancelled: 'the command was cancelled',
  agent_not_found: 'triage --agent names an agent that is not on PATH',
  agent_failed: 'triage could not start the agent',
  not_updatable:
    'update cannot replace this binary: it was installed with npm or runs from source',
  bad_credential_file:
    'mcp or hub agent --renew was given a file that is not an agent credential file',
  unreachable: 'the network request failed before any server answered',
  failed: 'anything else; the message says what happened',
};

/** The error object of the JSON failure envelope. */
export interface ErrorBody {
  readonly code: string;
  readonly message: string;
  // The HTTP status, only when a server or hub answered.
  readonly status?: number;
  // Extra facts, only when there are any.
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * A failure the CLI reports with a stable code. `exit` is the process exit
 * code (2 for usage, 1 otherwise, as in text mode). In text mode the CLI
 * prints `lines` (default: the message) on `stream` (default: stdout), which
 * is how each command printed it before JSON mode existed.
 */
export class CliError extends Error {
  readonly code: string;
  readonly exit: number;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly lines: readonly string[];
  readonly stream: 'stdout' | 'stderr';

  constructor(
    code: string,
    message: string | readonly string[],
    options: {
      exit?: number;
      status?: number;
      details?: Readonly<Record<string, unknown>>;
      stream?: 'stdout' | 'stderr';
      // What text mode prints when it differs from the message, such as a
      // usage block after the one-line reason.
      text?: readonly string[];
    } = {}
  ) {
    const lines = typeof message === 'string' ? [message] : [...message];
    super(lines.join('\n'));
    this.name = 'CliError';
    this.code = code;
    this.exit = options.exit ?? 1;
    this.lines = options.text ?? lines;
    this.stream = options.stream ?? 'stdout';
    if (options.status !== undefined) this.status = options.status;
    if (options.details !== undefined) this.details = options.details;
  }
}

/** A usage failure: exit 2, code `usage`. */
export function usageError(
  message: string | readonly string[],
  stream: 'stdout' | 'stderr' = 'stdout'
): CliError {
  return new CliError('usage', message, { exit: 2, stream });
}

// A thrown value as text. Some values, such as an object with no
// prototype, have no text, and the envelope must still be printed.
function textOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    return 'an error with no message';
  }
}

// A plain object's fields, or undefined for anything else.
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// The fields of an error body beyond its message and code, or undefined.
function extraFields(
  value: unknown
): Readonly<Record<string, unknown>> | undefined {
  const fields = record(value);
  if (fields === undefined) return undefined;
  const { error: _error, code: _code, ...rest } = fields;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

// Error codes of failed network requests, as Bun's and Node's fetch report
// them, on the error or on its cause.
const NETWORK_CODES = new Set([
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

// A stable code of this codebase: lower_snake_case. Node's own error codes
// (ENOENT, ERR_PARSE_ARGS_...) are upper case and are classified instead.
const STABLE_CODE = /^[a-z][a-z0-9_]*$/;

/**
 * Classifies any thrown value into the envelope's error object:
 * - a CliError keeps its code, status and details;
 * - a refusal with a numeric `status` and a string `code` (the client's
 *   ServerRefusal, the hub's HubRefusal, a workspace refusal) passes both
 *   through, with the body's extra fields as details;
 * - an error with a lower_snake_case `code` (the client's ClientError, the
 *   review and limit errors) keeps it;
 * - no identity is `no_identity`, an init conflict `init_conflict`, a
 *   rejected flag `usage`, a failed connection `unreachable`;
 * - anything else is `failed` with its message.
 */
export function errorBody(error: unknown): ErrorBody {
  if (error instanceof CliError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  const fields = record(error) ?? {};
  const message =
    error instanceof Error
      ? error.message
      : typeof fields.message === 'string'
        ? fields.message
        : textOf(error);
  const code = typeof fields.code === 'string' ? fields.code : undefined;
  if (typeof fields.status === 'number' && code !== undefined) {
    const details = extraFields(fields.details);
    return {
      code,
      message,
      status: fields.status,
      ...(details === undefined ? {} : { details }),
    };
  }
  if (error instanceof ClientError) {
    return {
      code: error.code,
      message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  if (error instanceof IdentityMissingError) {
    return { code: 'no_identity', message };
  }
  if (error instanceof InitConflictError) {
    return { code: 'init_conflict', message };
  }
  if (code?.startsWith('ERR_PARSE_ARGS') === true) {
    return { code: 'usage', message };
  }
  const causeCode = record(fields.cause)?.code;
  if (
    (code !== undefined && NETWORK_CODES.has(code)) ||
    (typeof causeCode === 'string' && NETWORK_CODES.has(causeCode))
  ) {
    return { code: 'unreachable', message };
  }
  if (code !== undefined && STABLE_CODE.test(code)) {
    return { code, message };
  }
  return {
    code: 'failed',
    message,
    ...(code === undefined ? {} : { details: { cause: code } }),
  };
}

/** The JSON failure envelope for any thrown value. */
export function errorEnvelope(error: unknown): { error: ErrorBody } {
  return { error: errorBody(error) };
}

/**
 * Prints a CliError as text the way its command always has: each line on
 * stdout, or on stderr when it was a diagnostic there.
 */
export function printCliErrorText(
  error: CliError,
  out: (line: string) => void,
  err: (line: string) => void
): void {
  const print = error.stream === 'stderr' ? err : out;
  for (const line of error.lines) print(line);
}
