import {
  canonicalSymbols,
  type Scope,
  SCOPES,
  type SymbolScope,
} from '@thaddeus.run/authority';
import { Identity } from '@thaddeus.run/identity';
import {
  chmodSync,
  linkSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';

// An agent credential file: everything one agent needs to work in one
// repository of a trusted service, and nothing else. It holds the agent's
// own key, the session credential a member opened for that key, and where
// the service is. The credential token does nothing without the key, and
// the key reaches nothing without a credential, so the file is the one
// secret an agent is given; it is written readable by its owner only.
//
// A session is short-lived. When it expires, the member opens a new one for
// the same key and writes the new token into the same file (`thaddeus hub
// agent --renew`). The MCP server reads the file again before every call, so
// the agent goes on in the same workspaces without a restart.

export const CREDENTIAL_TYPE = 'thaddeus.agent-credential';

export interface AgentCredential {
  readonly v: 1;
  readonly type: typeof CREDENTIAL_TYPE;
  // The address of the tenant's routes, as `WorkspaceClient` takes it, such
  // as `https://hub.thaddeus.run/api/trusted/acme`.
  readonly url: string;
  // The tenant as requests sign it: ThadHub's tenant ID of the organization.
  readonly tenant: string;
  readonly repo: string;
  // Older files use the original signed workspace calls for folder pulls.
  readonly folderProtocol?: 'workspace-v1' | 'delivery-v1';
  // The DID of the trusted service the session was issued by.
  readonly service: string;
  // The agent's key: its DID and its 32-byte seed in base64.
  readonly did: string;
  readonly seed: string;
  // The session credential and when the service stops taking it, in
  // milliseconds since the epoch.
  readonly token: string;
  readonly expiresAt: number;
  // What the session was cut for: its scopes and the path patterns they
  // cover. Calls that name no file sign over these patterns.
  readonly scopes: readonly Scope[];
  readonly paths: readonly string[];
  readonly except?: readonly string[];
  readonly symbols?: SymbolScope;
  // The member whose grants the session was cut from.
  readonly principal: string;
}

export class CredentialError extends Error {
  readonly code = 'bad_credential_file';

  constructor(message: string) {
    super(message);
    this.name = 'CredentialError';
  }
}

function fail(path: string, why: string): never {
  throw new CredentialError(`${path} is not an agent credential file: ${why}`);
}

const SCOPE_NAMES: readonly string[] = SCOPES;

function strings(path: string, what: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    fail(path, `${what} must be a list of strings`);
  }
  return value as string[];
}

/** Checks the text of a credential file and returns what it holds. */
export function parseCredential(
  text: string,
  path = 'the credential'
): AgentCredential {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail(path, 'it is not JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(path, 'it is not a JSON object');
  }
  const v = value as Record<string, unknown>;
  if (v.type !== CREDENTIAL_TYPE || v.v !== 1) {
    fail(path, `its type is not ${CREDENTIAL_TYPE} version 1`);
  }
  for (const field of [
    'url',
    'tenant',
    'repo',
    'service',
    'did',
    'seed',
    'token',
    'principal',
  ]) {
    if (typeof v[field] !== 'string' || v[field] === '') {
      fail(path, `${field} is missing`);
    }
  }
  if (typeof v.expiresAt !== 'number' || !Number.isSafeInteger(v.expiresAt)) {
    fail(path, 'expiresAt is missing');
  }
  const { folderProtocol } = v;
  if (
    folderProtocol !== undefined &&
    folderProtocol !== 'workspace-v1' &&
    folderProtocol !== 'delivery-v1'
  )
    fail(path, 'unknown folderProtocol');
  try {
    new URL(v.url as string);
  } catch {
    fail(path, 'url is not a URL');
  }
  const scopes = strings(path, 'scopes', v.scopes);
  if (scopes.some((s) => !SCOPE_NAMES.includes(s))) {
    fail(path, `scopes holds something other than ${SCOPE_NAMES.join(', ')}`);
  }
  let symbols: SymbolScope | undefined;
  if (v.symbols !== undefined) {
    try {
      symbols = canonicalSymbols(v.symbols);
    } catch {
      fail(path, 'invalid symbol scope');
    }
  }
  const paths = strings(path, 'paths', v.paths);
  const except =
    v.except === undefined ? undefined : strings(path, 'except', v.except);
  return {
    v: 1,
    type: CREDENTIAL_TYPE,
    url: v.url as string,
    tenant: v.tenant as string,
    repo: v.repo as string,
    ...(folderProtocol === undefined ? {} : { folderProtocol }),
    service: v.service as string,
    did: v.did as string,
    seed: v.seed as string,
    token: v.token as string,
    expiresAt: v.expiresAt,
    scopes: scopes as Scope[],
    ...(symbols === undefined ? {} : { symbols }),
    paths,
    ...(except === undefined || except.length === 0 ? {} : { except }),
    principal: v.principal as string,
  };
}

/**
 * The agent's key from a credential, checked against the DID the file
 * names, so a file whose seed and DID disagree is refused before it signs.
 */
export function credentialKey(credential: AgentCredential): Identity {
  const seed = Uint8Array.from(Buffer.from(credential.seed, 'base64'));
  if (seed.length !== 32) {
    throw new CredentialError('the credential seed is not 32 bytes');
  }
  const key = Identity.fromSeed(seed);
  if (key.did !== credential.did) {
    throw new CredentialError(
      'the credential seed is not the key its DID names'
    );
  }
  return key;
}

/** A fresh agent key and the seed a credential file stores for it. */
export function newAgentKey(): { key: Identity; seed: string } {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return {
    key: Identity.fromSeed(bytes),
    seed: Buffer.from(bytes).toString('base64'),
  };
}

/** Reads and checks a credential file. */
export function readCredential(path: string): AgentCredential {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new CredentialError(
      `cannot read the credential file ${path}: ${(error as Error).message}`
    );
  }
  return parseCredential(text, path);
}

/**
 * Writes a credential file readable by its owner only. It goes to a file
 * beside it first and is renamed into place, so a reader never sees half a
 * credential, and a running MCP server picks the new one up whole.
 */
export function writeCredential(
  path: string,
  credential: AgentCredential,
  // False installs the file only where none exists: of two writers racing
  // for one new file, one gets EEXIST instead of replacing the other's key.
  options: { readonly replace?: boolean } = {}
): void {
  // A fresh name, created exclusively: an existing file or a link already
  // at that name is refused rather than followed, since this file holds the
  // agent's key.
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(credential, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
  try {
    chmodSync(temporary, 0o600);
    if (options.replace === false) {
      linkSync(temporary, path);
      rmSync(temporary, { force: true });
    } else {
      renameSync(temporary, path);
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * The credential at `path`, read again only when the file changed since
 * the last read. A file that was replaced by a renewal is read whole.
 */
export class CredentialFile {
  readonly path: string;
  #seen: { mtimeMs: number; size: number; ino: number } | null = null;
  #credential: AgentCredential | null = null;

  constructor(path: string) {
    this.path = path;
  }

  current(): AgentCredential {
    const stat = statSync(this.path, { throwIfNoEntry: false });
    if (stat === undefined) {
      throw new CredentialError(`no credential file at ${this.path}`);
    }
    const seen = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
    if (
      this.#credential === null ||
      this.#seen === null ||
      this.#seen.mtimeMs !== seen.mtimeMs ||
      this.#seen.size !== seen.size ||
      this.#seen.ino !== seen.ino
    ) {
      this.#credential = readCredential(this.path);
      this.#seen = seen;
    }
    return this.#credential;
  }
}
