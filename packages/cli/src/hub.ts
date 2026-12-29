import { canonicalSymbols, type SymbolScope } from '@thaddeus.run/authority';
import { Client } from '@thaddeus.run/client';
import type { Identity } from '@thaddeus.run/identity';
import {
  type AgentCredential,
  CredentialError,
  issueAgentCredential,
  readCredential,
  renewAgentCredential,
  writeCredential,
} from '@thaddeus.run/mcp';
import {
  type Consent,
  type Cutover,
  decodeConsent,
  evidenceRecords,
  type MigrationPhase,
  type MigrationState,
  PATCH_FILES,
  type PinnedView,
  type Report,
  Source,
  transferTo,
  VERIFY_FILES,
} from '@thaddeus.run/migrate';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';

import { cliConfigDir, isServerUrl } from './config';
import {
  evidenceParts,
  type FetchLike,
  HubClient,
  type HubMigration,
  HubRefusal,
  type HubTarget,
  type Linked,
} from './hub-client';
import { loadIdentity } from './identity';
import { CliError, errorBody, printCliErrorText, usageError } from './json';
import { abortableSleep, type WatchSleep } from './watch';

// `thaddeus hub`: link this machine's key to an account on a hub, then move
// a repository from a keyless server into one of the hub's organizations and,
// if needed, withdraw it again. The wire protocol is in hub-client.ts; this
// file is the commands and the small hub.json that remembers the link.

/** The hub `thaddeus hub login` links to when no URL is given. */
export const DEFAULT_HUB = 'https://hub.thaddeus.run';

const NOT_LOGGED_IN = 'not logged in to a hub, run thaddeus hub login';

/**
 * How many times in all `thaddeus hub migrate` sends one read to the
 * keyless source when the server closes it before answering, and the pause
 * between two sends.
 */
const SOURCE_ATTEMPTS = 30;
const SOURCE_PAUSE_MS = 1_000;

const USAGE = [
  'usage: thaddeus hub login [url]',
  '       thaddeus hub logout',
  '       thaddeus hub migrate <server-url> <source-repo> --to <org>/<repo>',
  '       thaddeus hub status <org>/<repo>',
  '       thaddeus hub rollback <org>/<repo> [--yes]',
  '       thaddeus hub agent <org>/<repo> --out <file> [--scope read,edit] [--paths a,b] [--except a,b] [--symbols id,... --at targets.json] [--ttl 15m] [--force]',
  '       thaddeus hub agent --renew <file> [--ttl 15m]',
].join('\n');

// How `hub status` words each migration state, followed by its time.
const PHASE: Record<MigrationPhase, string> = {
  receiving: 'receiving evidence since',
  importing: 'importing since',
  verified: 'verified at',
  cutover: 'cut over at',
  rolled_back: 'rolled back at',
};

// An organization or repository name as it may appear in a hub URL path.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface HubEnv {
  readonly home: string;
  readonly fetchImpl?: (request: Request) => Promise<Response>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  // How login waits between polls; tests pass one that returns at once.
  readonly sleep?: WatchSleep;
  readonly signal?: AbortSignal;
  // Asks one question and returns the line typed. The binary passes one so a
  // terminal user only presses Enter; without it the answer is the first
  // line of `stdin`, which reads to the end of input.
  readonly ask?: (question: string) => Promise<string>;
  readonly stdin: () => Promise<string>;
  // Set only with --json: prints one JSON value (a line of JSON Lines for
  // login and migrate) on stdout. Text lines then go to `out`, which the
  // CLI points at stderr.
  readonly emit?: (value: unknown) => void;
  // Where relative paths, such as an agent credential file, are resolved.
  readonly cwd?: string;
}

/** What `~/.config/thaddeus/hub.json` holds once this machine is linked. */
export interface HubLogin {
  readonly url: string;
  readonly email: string;
  // The machine key the hub linked, so a rotated identity is noticed.
  readonly did: string;
  // The DID of the hub's trusted service. A credential request must name it,
  // and only prepare tells it, so the first migrate stores it here for
  // status and rollback.
  readonly service?: string;
}

/** Where the hub link lives under a config home. */
export function hubPath(home: string): string {
  return join(cliConfigDir(home), 'hub.json');
}

/**
 * Where `thaddeus hub migrate` keeps the consent of an unfinished migration
 * into `repo` of the organization with tenant ID `tenant` on the hub at
 * `url`, beside hub.json. Keyed by the tenant ID the consent names, not the
 * handle, so a rerun after the organization's handle changed still finds it.
 */
export function consentPath(
  home: string,
  url: string,
  tenant: string,
  repo: string
): string {
  const key = createHash('sha256')
    .update(`${url}\0${tenant}\0${repo}`)
    .digest('hex')
    .slice(0, 32);
  return join(cliConfigDir(home), 'hub-consents', `${key}.json`);
}

/**
 * The consent of an unfinished migration, saved so a rerun goes on under
 * it: the hub keeps the evidence received, the patches cursor and the
 * verify cursor per consent, so a new consent would start them over.
 */
interface SavedConsent {
  readonly url: string;
  // The organization's tenant ID, as the consent names it.
  readonly tenant: string;
  readonly repo: string;
  readonly source: { readonly server: string; readonly repo: string };
  // The source heads the consent pins.
  readonly views: readonly PinnedView[];
  readonly token: string;
}

// A saved consent with less time than this left is not used again, so it
// cannot expire during the rest of the migration.
const CONSENT_MARGIN_MS = 60 * 60 * 1000;

// The states of a migration that has not been cut over or rolled back.
const PENDING: readonly MigrationPhase[] = [
  'receiving',
  'importing',
  'verified',
];

// The saved consent for `repo` of the organization with tenant ID `tenant`
// on the hub at `url`, or null when there is none or it cannot be read.
function loadConsent(
  home: string,
  url: string,
  tenant: string,
  repo: string
): SavedConsent | null {
  try {
    return JSON.parse(
      readFileSync(consentPath(home, url, tenant, repo), 'utf8')
    ) as SavedConsent;
  } catch {
    return null;
  }
}

// Writes a saved consent readable by this user only, like hub.json.
function saveConsent(home: string, saved: SavedConsent): void {
  const path = consentPath(home, saved.url, saved.tenant, saved.repo);
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

// Removes a saved consent once the hub confirmed the cutover or rollback.
// The hub step already happened, so a file that cannot be removed only
// gets a warning and the command still succeeds.
function forgetConsent(
  env: HubEnv,
  url: string,
  tenant: string,
  repo: string
): void {
  const path = consentPath(env.home, url, tenant, repo);
  try {
    rmSync(path, { force: true });
  } catch (error) {
    env.err(
      `warning: could not remove the saved consent ${path}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** The saved hub link, or null when this machine is not logged in. */
export function loadHubLogin(home: string): HubLogin | null {
  const path = hubPath(home);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON; run thaddeus hub login again`);
  }
  const login = value as Partial<HubLogin> | null;
  if (
    login === null ||
    typeof login !== 'object' ||
    typeof login.url !== 'string' ||
    typeof login.email !== 'string' ||
    typeof login.did !== 'string' ||
    (login.service !== undefined && typeof login.service !== 'string')
  ) {
    throw new Error(
      `${path} needs url, email and did; run thaddeus hub login again`
    );
  }
  return login as HubLogin;
}

// Writes hub.json readable by this user only, in a directory only this user
// may enter, like the identity seed beside it.
function saveHubLogin(home: string, login: HubLogin): void {
  mkdirSync(cliConfigDir(home), { recursive: true, mode: 0o700 });
  const path = hubPath(home);
  writeFileSync(path, `${JSON.stringify(login, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Why `url` cannot be a hub, or null when it can. A hub sees plaintext, so
 * it must be reached over https; plain http is allowed only on this machine,
 * for a hub under local development.
 */
export function hubUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `not a URL: ${url}`;
  }
  if (parsed.protocol === 'https:') return null;
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  ) {
    return null;
  }
  return `refusing ${url}: a hub URL must use https, except on localhost or 127.0.0.1`;
}

// `<org>/<repo>`, or null when it is not one.
function parseTarget(
  value: string | undefined
): { org: string; repo: string } | null {
  const parts = (value ?? '').split('/');
  const [org = '', repo = ''] = parts;
  if (parts.length !== 2 || !NAME.test(org) || !NAME.test(repo)) return null;
  return { org, repo };
}

// parseArgs, with null in place of its throw on an unknown or malformed flag
// so the caller can print usage and exit 2.
function parse<T extends NonNullable<ParseArgsConfig['options']>>(
  args: readonly string[],
  options: T
) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true });
  } catch {
    return null;
  }
}

function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

// The saved link and this machine's key; `not_logged_in` or `key_changed`
// when the command cannot go on.
function signedIn(env: HubEnv): {
  login: HubLogin;
  identity: Identity;
  hub: HubClient;
} {
  const login = loadHubLogin(env.home);
  if (login === null) {
    throw new CliError('not_logged_in', NOT_LOGGED_IN, { stream: 'stderr' });
  }
  const identity = loadIdentity(env.home);
  if (identity.did !== login.did) {
    throw new CliError(
      'key_changed',
      `this machine's key changed since it was linked to ${login.url}; run thaddeus hub login again`,
      { stream: 'stderr' }
    );
  }
  return {
    login,
    identity,
    hub: new HubClient(login.url, identity, env.fetchImpl),
  };
}

// The service DID status and rollback need; `not_migrated`, saying how to
// learn it, when this machine has none yet.
function knownService(login: HubLogin): string {
  if (login.service !== undefined) return login.service;
  throw new CliError(
    'not_migrated',
    `this machine has not moved a repository into ${login.url} yet; run thaddeus hub migrate first`,
    { stream: 'stderr' }
  );
}

// The organization behind the handle the user typed, as the hub knows it
// now: its tenant ID, which every signed request names, and its current
// handle, which every URL uses. A handle the organization no longer has is
// named once, before anything else the command prints.
async function resolveTarget(
  hub: HubClient,
  typed: { org: string; repo: string },
  say: (line: string) => void
): Promise<HubTarget> {
  const { tenant, handle } = await hub.resolve(typed.org);
  if (handle !== typed.org) say(`${typed.org} is now ${handle}`);
  return { org: handle, tenant, repo: typed.repo };
}

// The scopes an agent session can be cut for: what the workspace calls use.
const AGENT_SCOPES = ['read', 'edit', 'review', 'integrate'] as const;
type AgentScope = (typeof AGENT_SCOPES)[number];

// A duration as `--ttl` takes it: a whole number of ms, s, m or h.
function duration(value: string): number | null {
  const match = /^(\d+)(ms|s|m|h)$/.exec(value);
  if (match === null) return null;
  const units: Readonly<Record<string, number>> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
  };
  const ms = Number(match[1]) * (units[match[2] ?? ''] ?? 0);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

// A comma-separated list as a flag takes it, empty entries dropped.
const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');

// Read the analyzer version and ids together, as edit-targets returned
// them. A missing or ambiguous selection must never issue a file grant.
function selectedSymbols(path: string, ids: string[]): SymbolScope {
  const snapshot: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (
    snapshot !== null &&
    typeof snapshot === 'object' &&
    'state' in snapshot &&
    snapshot.state === 'ready' &&
    'analyzer' in snapshot &&
    snapshot.analyzer !== null &&
    typeof snapshot.analyzer === 'object' &&
    'file' in snapshot &&
    snapshot.file !== null &&
    typeof snapshot.file === 'object' &&
    'symbols' in snapshot.file &&
    Array.isArray(snapshot.file.symbols)
  ) {
    const rows: unknown[] = snapshot.file.symbols;
    if (
      ids.length > 0 &&
      ids.every((id) =>
        rows.some(
          (row) =>
            row !== null &&
            typeof row === 'object' &&
            'id' in row &&
            row.id === id &&
            'ambiguous' in row &&
            row.ambiguous === false &&
            'unverified' in row &&
            row.unverified === false
        )
      )
    )
      return canonicalSymbols({ ...snapshot.analyzer, ids });
  }
  throw usageError(
    '--symbols needs stable ids from a ready edit-targets answer in --at'
  );
}

// What `hub agent` reports about a credential file, in text and as JSON.
function describeCredential(
  file: string,
  credential: AgentCredential,
  org: string,
  env: HubEnv
): void {
  const expiresAt = new Date(credential.expiresAt).toISOString();
  env.emit?.({
    file,
    did: credential.did,
    org,
    repo: credential.repo,
    scopes: credential.scopes,
    paths: credential.paths,
    except: credential.except ?? [],
    ...(credential.symbols === undefined
      ? {}
      : { symbols: credential.symbols }),
    principal: credential.principal,
    expiresAt,
  });
  env.out(`wrote ${file}`);
  env.out(
    `  agent ${credential.did}: ${credential.scopes.join(', ')} over ${credential.paths.join(', ')}${
      credential.except === undefined
        ? ''
        : ` except ${credential.except.join(', ')}`
    } in ${org}/${credential.repo}, until ${expiresAt}`
  );
  if (credential.symbols !== undefined)
    env.out(
      `  symbols ${credential.symbols.ids.join(', ')} under ${credential.symbols.version}`
    );
  env.out(`  serve it to the agent: thaddeus mcp --credential ${file}`);
  env.out(`  renew it before then: thaddeus hub agent --renew ${file}`);
}

/**
 * `thaddeus hub agent`: writes the one file an agent needs to work in a
 * repository on the hub, with no checkout. It makes a new agent key and asks
 * the hub, signed by this machine's linked key, for an agent session cut
 * from the member's own grants; `thaddeus mcp --credential <file>` then
 * serves the workspace tools with it. With `--renew <file>` it opens a new
 * session for the same key and replaces the token in the file, so an agent
 * whose session ran out goes on in the same workspaces.
 */
async function agent(args: readonly string[], env: HubEnv): Promise<number> {
  const parsed = parse(args, {
    out: { type: 'string' },
    scope: { type: 'string' },
    paths: { type: 'string' },
    except: { type: 'string' },
    symbols: { type: 'string' },
    at: { type: 'string' },
    ttl: { type: 'string' },
    renew: { type: 'string' },
    force: { type: 'boolean' },
  });
  if (parsed === null) throw usageError(USAGE);
  const { values, positionals } = parsed;
  const ttlMs = values.ttl === undefined ? undefined : duration(values.ttl);
  if (ttlMs === null) {
    throw usageError(
      `--ttl takes a duration such as 900s, 15m or 1h\n${USAGE}`
    );
  }
  const at = (file: string): string => resolve(env.cwd ?? process.cwd(), file);

  if (values.renew !== undefined) {
    if (
      positionals.length !== 0 ||
      values.out !== undefined ||
      values.scope !== undefined ||
      values.paths !== undefined ||
      values.except !== undefined ||
      values.symbols !== undefined ||
      values.at !== undefined
    ) {
      throw usageError(
        `--renew keeps the repository, scopes, symbols and paths of the session it renews\n${USAGE}`
      );
    }
    const file = at(values.renew);
    const session = signedIn(env);
    const before = readCredential(file);
    if (new URL(before.url).origin !== new URL(session.login.url).origin) {
      throw new CliError(
        'failed',
        `${file} is for ${new URL(before.url).origin}, not the hub this machine is linked to, ${session.login.url}`,
        { stream: 'stderr' }
      );
    }
    const trustedService = session.login.service;
    if (trustedService === undefined) {
      throw new CliError(
        'not_logged_in',
        `this machine's link to ${session.login.url} does not name the hub's service; run thaddeus hub login again`,
        { stream: 'stderr' }
      );
    }
    // The organization may have a new handle since the file was written.
    // The hub resolves the old one to it; the session is asked for under the
    // current one, and the file names it from now on, for the MCP server's
    // calls too. A handle that now names another organization is refused.
    const written = decodeURIComponent(
      new URL(before.url).pathname.split('/').at(-1) ?? ''
    );
    const resolved = await resolveTarget(
      session.hub,
      { org: written, repo: before.repo },
      env.out
    );
    if (resolved.tenant !== before.tenant) {
      throw new CliError(
        'failed',
        `${written} now names another organization than the one ${file} was written for`,
        { stream: 'stderr' }
      );
    }
    let renewed: AgentCredential;
    try {
      renewed = await renewAgentCredential(
        {
          ...before,
          url: `${session.login.url}/api/trusted/${resolved.org}`,
          folderProtocol: 'workspace-v1',
        },
        session.identity,
        {
          // The service this machine linked to, never the file's: the file
          // is the agent's to edit.
          service: trustedService,
          ...(ttlMs === undefined ? {} : { ttlMs }),
          ...(env.fetchImpl === undefined ? {} : { fetch: env.fetchImpl }),
        }
      );
    } catch (error) {
      if (error instanceof CredentialError) {
        throw new CliError('failed', error.message, { stream: 'stderr' });
      }
      throw error;
    }
    writeCredential(file, renewed);
    describeCredential(file, renewed, resolved.org, env);
    return 0;
  }

  const target = parseTarget(positionals[0]);
  if (positionals.length !== 1 || target === null || values.out === undefined) {
    throw usageError(USAGE);
  }
  const scopes = list(values.scope ?? 'read,edit');
  const unknown = scopes.filter(
    (s) => !(AGENT_SCOPES as readonly string[]).includes(s)
  );
  if (scopes.length === 0 || unknown.length > 0) {
    throw usageError(
      `--scope takes ${AGENT_SCOPES.join(', ')}, comma-separated\n${USAGE}`
    );
  }
  const paths = list(values.paths ?? '**');
  const except = list(values.except);
  if ((values.symbols === undefined) !== (values.at === undefined))
    throw usageError('--symbols and --at must be supplied together');
  const symbols =
    values.at === undefined
      ? undefined
      : selectedSymbols(at(values.at), list(values.symbols));
  const file = at(values.out);
  if (existsSync(file) && values.force !== true) {
    throw new CliError(
      'exists',
      `${file} exists; pass --force to replace it, or --renew ${values.out} to renew it`,
      { exit: 2, stream: 'stderr' }
    );
  }
  const session = signedIn(env);
  const service = session.login.service;
  if (service === undefined) {
    throw new CliError(
      'not_logged_in',
      `this machine's link to ${session.login.url} does not name the hub's service; run thaddeus hub login again`,
      { stream: 'stderr' }
    );
  }
  const resolved = await resolveTarget(session.hub, target, env.out);
  const credential = await issueAgentCredential({
    url: `${session.login.url}/api/trusted/${resolved.org}`,
    folderProtocol: 'workspace-v1',
    tenant: resolved.tenant,
    repo: resolved.repo,
    service,
    principal: session.identity,
    scopes: scopes as AgentScope[],
    paths,
    ...(except.length === 0 ? {} : { except }),
    ...(symbols === undefined ? {} : { symbols }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(env.fetchImpl === undefined ? {} : { fetch: env.fetchImpl }),
  });
  try {
    writeCredential(file, credential, { replace: values.force === true });
  } catch (error) {
    // Another run wrote the file since the check above.
    if ((error as { code?: unknown }).code === 'EEXIST') {
      throw new CliError(
        'exists',
        `${file} exists; pass --force to replace it, or --renew ${values.out} to renew it`,
        { exit: 2, stream: 'stderr' }
      );
    }
    throw error;
  }
  describeCredential(file, credential, resolved.org, env);
  return 0;
}

/** Runs `thaddeus hub <action> ...` and returns the exit code. */
export async function runHub(
  args: readonly string[],
  env: HubEnv
): Promise<number> {
  const [action, ...rest] = args;
  // Set once a migration has begun, when rerunning the command resumes it.
  const progress = { resumable: false };
  try {
    switch (action) {
      case 'login':
        return await login(rest, env);
      case 'logout':
        return logout(rest, env);
      case 'migrate':
        return await migrate(rest, env, progress);
      case 'status':
        return await status(rest, env);
      case 'rollback':
        return await rollback(rest, env);
      case 'agent':
        return await agent(rest, env);
      default:
        throw usageError(USAGE);
    }
  } catch (error) {
    const exit = error instanceof CliError ? error.exit : 1;
    if (env.emit !== undefined) {
      // The envelope; a HubRefusal keeps its code and status.
      const body = errorBody(error);
      env.emit({
        error: progress.resumable
          ? { ...body, details: { ...body.details, resumable: true } }
          : body,
      });
      return exit;
    }
    if (error instanceof CliError) {
      printCliErrorText(error, env.out, env.err);
    } else if (error instanceof HubRefusal) {
      env.err(`refused: ${error.message} (${error.code})`);
    } else {
      env.err(
        `error: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (progress.resumable) {
      env.err('Run the same command again to pick up where it stopped.');
    }
    return exit;
  }
}

/**
 * Links this machine's key to a hub account with a device code: print the
 * user code, wait while the user approves it in the browser, then save the
 * link. The hub decides how often to poll and when the code expires.
 */
async function login(args: readonly string[], env: HubEnv): Promise<number> {
  const parsed = parse(args, {});
  if (parsed === null || parsed.positionals.length > 1) {
    throw usageError(USAGE);
  }
  const url = parsed.positionals[0] ?? DEFAULT_HUB;
  const problem = hubUrlProblem(url);
  if (problem !== null) {
    throw usageError(problem, 'stderr');
  }
  const identity = loadIdentity(env.home);
  const hub = new HubClient(url, identity, env.fetchImpl);
  const name = hostname().trim();
  const machine = name === '' ? 'this machine' : name;
  const start = await hub.startLink(machine);
  env.emit?.({
    type: 'code',
    verifyUrl: start.verifyUrl,
    userCode: start.userCode,
    did: identity.did,
    machine,
    expiresIn: start.expiresIn,
  });
  env.out(`Open ${start.verifyUrl} and enter ${start.userCode}`);
  env.out(`This links the key ${identity.did} on ${machine} to your account.`);
  env.out('Waiting for approval...');

  const interval = positive(start.interval, 5);
  const expiresIn = positive(start.expiresIn, 600);
  const sleep = env.sleep ?? abortableSleep;
  const signal = env.signal ?? new AbortController().signal;
  const expired = (): CliError =>
    new CliError('expired', 'the code expired; run thaddeus hub login again', {
      stream: 'stderr',
    });
  let linked: Linked | null = null;
  for (let waited = 0; linked === null; waited += interval) {
    if (waited + interval > expiresIn) throw expired();
    await sleep(interval * 1000, signal);
    if (signal.aborted) {
      throw new CliError('cancelled', 'login cancelled', { stream: 'stderr' });
    }
    try {
      linked = await hub.completeLink(start.deviceCode);
    } catch (error) {
      if (error instanceof HubRefusal && error.code === 'expired_token') {
        throw expired();
      }
      throw error;
    }
  }
  if (linked.did !== identity.did) {
    throw new Error(
      `the hub linked ${linked.did}, not this machine's key ${identity.did}`
    );
  }

  // The hub names its service DID when linking, which status and rollback
  // need for a credential. An older hub that does not keeps the one a migrate
  // learned, if this is the same hub.
  let previous: HubLogin | null = null;
  try {
    previous = loadHubLogin(env.home);
  } catch {
    // An unreadable old link is replaced.
  }
  const service =
    linked.service ??
    (previous?.url === hub.url ? previous.service : undefined);
  saveHubLogin(env.home, {
    url: hub.url,
    email: linked.email,
    did: identity.did,
    ...(service === undefined ? {} : { service }),
  });
  env.emit?.({
    type: 'linked',
    did: identity.did,
    email: linked.email,
    url: hub.url,
    service: service ?? null,
  });
  env.out(`linked ${identity.did} to ${linked.email} on ${hub.url}`);
  return 0;
}

// Forgets the link on this machine. The identity stays, and so does the
// hub's record of the key until the user removes it there.
function logout(args: readonly string[], env: HubEnv): number {
  const parsed = parse(args, {});
  if (parsed === null || parsed.positionals.length !== 0) {
    throw usageError(USAGE);
  }
  const path = hubPath(env.home);
  if (!existsSync(path)) {
    env.emit?.({ removed: false, path, url: null, email: null });
    env.out('not logged in to a hub; nothing to remove');
    return 0;
  }
  let previous: HubLogin | null = null;
  try {
    previous = loadHubLogin(env.home);
  } catch {
    // An unreadable link is still removed.
  }
  rmSync(path, { force: true });
  env.emit?.({
    removed: true,
    path,
    url: previous?.url ?? null,
    email: previous?.email ?? null,
  });
  env.out(
    previous === null
      ? `removed ${path}; your identity is unchanged`
      : `logged out of ${previous.url} (${previous.email}); your identity is unchanged`
  );
  env.out('The hub keeps this key linked until you remove it there.');
  return 0;
}

/**
 * Moves a keyless repository into `<org>/<repo>` on the linked hub: read and
 * verify the source, have the hub prepare the repository, sign the owner's
 * consent for the hub's service, then run the hub's bounded steps in order
 * (see `runSteps`). The consent is saved until the cutover, so a rerun after
 * a failure goes on under it from the step that stopped (see `consentFor`),
 * and a rerun after a cutover whose answer was lost reports the migration
 * done (see `cutOverEarlier`).
 */
async function migrate(
  args: readonly string[],
  env: HubEnv,
  progress: { resumable: boolean }
): Promise<number> {
  const parsed = parse(args, { to: { type: 'string' } });
  const target = parseTarget(parsed?.values.to);
  const [server, sourceRepo] = parsed?.positionals ?? [];
  if (
    parsed === null ||
    parsed.positionals.length !== 2 ||
    !isServerUrl(server) ||
    sourceRepo === undefined ||
    target === null
  ) {
    throw usageError(USAGE);
  }
  // Each line a person reads is also a progress line with --json.
  const say = (line: string): void => {
    env.out(line);
    env.emit?.({ type: 'progress', message: line });
  };
  const { login: saved, identity, hub } = signedIn(env);
  const resolved = await resolveTarget(hub, target, say);
  const { org, repo } = resolved;
  const earlier = await cutOverEarlier(env, hub, resolved, identity, {
    server,
    repo: sourceRepo,
  });
  if (earlier !== null) {
    env.emit?.({
      type: 'result',
      org,
      repo,
      alreadyCutOver: true,
      at: new Date(earlier.at).toISOString(),
      files: null,
      version: null,
    });
    env.out(
      `${org}/${repo} was already cut over at ${new Date(earlier.at).toISOString()}, under the consent this machine signed for it`
    );
    return 0;
  }

  say(`reading ${sourceRepo} from ${server}`);
  const source = await Source.read(
    new Client(
      server,
      identity,
      sourceFetch(env.fetchImpl ?? ((request) => fetch(request)), env)
    ),
    sourceRepo,
    { server }
  );
  // Only the owner can consent; stop before the hub records anything.
  if (source.owner !== identity.did) {
    throw new CliError(
      'not_owner',
      `${sourceRepo} is owned by ${source.owner}, not this machine's key ${identity.did}`,
      { stream: 'stderr' }
    );
  }
  const service = await hub.prepare(resolved, {
    server,
    repo: sourceRepo,
  });
  if (service !== saved.service) saveHubLogin(env.home, { ...saved, service });
  const token = await hub.issue(resolved, service);
  const migration = hub.migration(resolved, token, service);
  const consent = await consentFor(env, migration, {
    url: hub.url,
    tenant: resolved.tenant,
    repo,
    source: { server, repo: sourceRepo },
    views: source.pinned(),
    service,
    identity,
    sign: () =>
      source.consent(identity, { service, tenant: resolved.tenant, repo }),
  });
  const opened = await migration.open(consent.token);
  progress.resumable = true;
  say(`opened the migration into ${org}/${repo}`);
  if (consent.reused !== null) {
    say(
      `continuing under the consent signed at ${new Date(consent.reused.issuedAt).toISOString()}`
    );
  }
  const { files, cutover } = await runSteps(
    migration,
    source,
    identity,
    consent.token,
    consent.receiving ? opened.received : Number.POSITIVE_INFINITY,
    say
  );
  forgetConsent(env, hub.url, resolved.tenant, repo);
  env.emit?.({
    type: 'result',
    org,
    repo,
    alreadyCutOver: false,
    at: null,
    files,
    version: mainVersion(cutover),
  });
  env.out(
    `migrated ${files} files, cut over at version ${mainVersion(cutover)}`
  );
  return 0;
}

/**
 * The hub's state of a migration that an earlier run cut over, or null. A
 * run whose cutover answer was lost keeps its saved consent, and a rerun
 * would sign a new one only to hear that the repository is already in the
 * hub. So before anything else, when this machine saved a consent for the
 * same source and the hub reports the migration cut over under that very
 * consent, the migration is done: the saved consent is forgotten and the
 * state returned. This asks the hub only when a consent is saved, and a
 * refusal here leaves the answer to the steps that follow.
 */
async function cutOverEarlier(
  env: HubEnv,
  hub: HubClient,
  target: HubTarget,
  identity: Identity,
  source: { readonly server: string; readonly repo: string }
): Promise<MigrationState | null> {
  const saved = loadConsent(env.home, hub.url, target.tenant, target.repo);
  if (saved === null) return null;
  let consent: Consent;
  try {
    consent = decodeConsent(saved.token);
  } catch {
    return null;
  }
  if (
    consent.source.owner !== identity.did ||
    consent.tenant !== target.tenant ||
    consent.repo !== target.repo ||
    consent.source.server !== source.server ||
    consent.source.repo !== source.repo
  ) {
    return null;
  }
  let state: MigrationState | null;
  try {
    const token = await hub.issue(target, consent.service);
    state = await hub.migration(target, token, consent.service).status();
  } catch (error) {
    if (error instanceof HubRefusal) return null;
    throw error;
  }
  if (state?.state !== 'cutover' || state.consent !== consent.id) return null;
  forgetConsent(env, hub.url, target.tenant, target.repo);
  return state;
}

/**
 * The consent this run migrates under. The one saved for this hub,
 * organization and repository is used again while it still fits: this key
 * signed it for the same service, source server and repository, it pins
 * the heads the source has now, it has at least CONSENT_MARGIN_MS left, and
 * the hub's pending migration is under it. Otherwise a new one is signed
 * and saved before the hub sees it, so a run stopped from then on goes on
 * under it. `receiving` says whether the hub still takes evidence under it.
 */
async function consentFor(
  env: HubEnv,
  migration: HubMigration,
  want: Omit<SavedConsent, 'token'> & {
    readonly service: string;
    readonly identity: Identity;
    readonly sign: () => string;
  }
): Promise<{ token: string; receiving: boolean; reused: Consent | null }> {
  const saved = loadConsent(env.home, want.url, want.tenant, want.repo);
  const fits = saved === null ? null : fitting(saved, want);
  if (saved !== null && fits !== null) {
    const state = await migration.status();
    if (
      state !== null &&
      PENDING.includes(state.state) &&
      state.consent === fits.id
    ) {
      return {
        token: saved.token,
        receiving: state.state === 'receiving',
        reused: fits,
      };
    }
  }
  const { service: _service, identity: _identity, sign, ...where } = want;
  const token = sign();
  saveConsent(env.home, { ...where, token });
  return { token, receiving: true, reused: null };
}

// The saved consent decoded, when it is the one `want` would sign now apart
// from its time; null otherwise.
function fitting(
  saved: SavedConsent,
  want: Omit<SavedConsent, 'token'> & {
    readonly service: string;
    readonly identity: Identity;
  }
): Consent | null {
  let consent: Consent;
  try {
    consent = decodeConsent(saved.token);
  } catch {
    return null;
  }
  const views = JSON.stringify(want.views);
  const fits =
    consent.source.owner === want.identity.did &&
    consent.service === want.service &&
    consent.tenant === want.tenant &&
    consent.repo === want.repo &&
    consent.source.server === want.source.server &&
    consent.source.repo === want.source.repo &&
    JSON.stringify(consent.views) === views &&
    JSON.stringify(saved.views) === views &&
    consent.expiresAt - Date.now() >= CONSENT_MARGIN_MS;
  return fits ? consent : null;
}

/**
 * The steps after `open`, each repeated until the hub says it is done and
 * each printing a line of progress: the evidence in parts of at most
 * EVIDENCE_PART_BYTES, finish, uploads of what the hub still lacks, patches
 * PATCH_FILES pairs at a time, verify VERIFY_FILES files at a time, then
 * cutover against the source's current heads. Under a consent used again,
 * each step goes on from where the hub's progress for it stands. `received`
 * is how many evidence records the hub has, in the order they are sent
 * here; a count short of the truth only sends some again, which the hub
 * keeps once.
 */
async function runSteps(
  migration: HubMigration,
  source: Source,
  identity: Identity,
  consent: string,
  received: number,
  out: (line: string) => void
): Promise<{ files: number; cutover: Cutover }> {
  const records = evidenceRecords(source.evidence);
  const has = Math.min(received, records.length);
  if (has > 0) {
    out(`the hub already has ${has} of ${records.length} evidence records`);
  }
  const parts = evidenceParts(records.slice(has));
  for (const [i, part] of parts.entries()) {
    await migration.evidence(part);
    out(`sent evidence part ${i + 1} of ${parts.length}`);
  }
  const finished = await migration.finish();
  out(`checked the evidence of ${finished.files} files`);
  if (finished.missing < finished.files) {
    out(
      `resuming: ${finished.files - finished.missing} of ${finished.files} files are already on the hub`
    );
  }

  let sent = 0;
  await transferTo(source, identity, migration, consent, {
    onBatch: (batch) => {
      sent += batch.stored + batch.present;
      out(`uploaded ${sent} of ${finished.missing} files`);
    },
  });

  for (;;) {
    const built = await migration.patches(PATCH_FILES);
    out(`built ${built.built} of ${built.total} patches`);
    if (built.done) break;
  }

  let report: Report;
  for (;;) {
    const checked = await migration.verifyNext(VERIFY_FILES);
    if (checked.done) {
      report = checked.report;
      break;
    }
    out(`verified ${checked.checked} of ${checked.total} files`);
  }
  out(`verified ${report.files} of ${report.files} files`);

  const cutover = await migration.cutover(await source.latest());
  return { files: finished.files, cutover };
}

/**
 * The fetch `thaddeus hub migrate` reads the keyless source with.
 * `thaddeus serve` closes a request after 10 s without traffic, and the
 * first request after the server starts loads the whole repository before
 * it answers. A 15,000-file repository on a disk the page cache did not
 * hold took longer than that, so the read failed with "The socket
 * connection was closed unexpectedly". The server goes on loading after it
 * closes the connection and keeps the repository in memory, so the same
 * read sent again gets its answer once the load is done. Only reads (GET
 * and HEAD) are sent again, only when the connection closed before an
 * answer, and at most SOURCE_ATTEMPTS times in all.
 */
export function sourceFetch(
  fetchImpl: FetchLike,
  env: Pick<HubEnv, 'out' | 'sleep' | 'signal'>
): FetchLike {
  const sleep = env.sleep ?? abortableSleep;
  const signal = env.signal ?? new AbortController().signal;
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return fetchImpl(request);
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        // A copy each time, as a Request may be used once.
        return await fetchImpl(new Request(request));
      } catch (error) {
        if (!closedEarly(error) || attempt >= SOURCE_ATTEMPTS) throw error;
        env.out(
          `the keyless server closed a read before answering; sending it again (attempt ${attempt + 1} of ${SOURCE_ATTEMPTS})`
        );
        await sleep(SOURCE_PAUSE_MS, signal);
        if (signal.aborted) throw error;
      }
    }
  };
}

// Whether `error` is a connection the server closed before it answered:
// ECONNRESET as Bun's fetch reports it, UND_ERR_SOCKET as Node's does.
function closedEarly(error: unknown): boolean {
  const { code, cause } = (error ?? {}) as {
    code?: unknown;
    cause?: { code?: unknown };
  };
  const reported = code ?? cause?.code;
  return reported === 'ECONNRESET' || reported === 'UND_ERR_SOCKET';
}

// The version main reached at cutover, or the newest of any view without one.
function mainVersion(cutover: Cutover): number {
  return (
    cutover.views.find((v) => v.view === 'main')?.head.version ??
    Math.max(...cutover.views.map((v) => v.head.version))
  );
}

// Prints where a migration into `<org>/<repo>` stands.
async function status(args: readonly string[], env: HubEnv): Promise<number> {
  const parsed = parse(args, {});
  const target = parseTarget(parsed?.positionals[0]);
  if (parsed === null || parsed.positionals.length !== 1 || target === null) {
    throw usageError(USAGE);
  }
  const session = signedIn(env);
  const service = knownService(session.login);
  const resolved = await resolveTarget(session.hub, target, env.out);
  const { org, repo } = resolved;
  const token = await session.hub.issue(resolved, service);
  const state = await session.hub.migration(resolved, token, service).status();
  env.emit?.({
    org,
    repo,
    state: state?.state ?? null,
    at: state === null ? null : new Date(state.at).toISOString(),
  });
  env.out(
    state === null
      ? `${org}/${repo}: no migration`
      : `${org}/${repo}: ${PHASE[state.state]} ${new Date(state.at).toISOString()}`
  );
  return 0;
}

// Withdraws `<org>/<repo>` from the hub after the user confirms. The keyless
// source was never changed by the migration, so nothing there needs undoing.
async function rollback(args: readonly string[], env: HubEnv): Promise<number> {
  const parsed = parse(args, { yes: { type: 'boolean' } });
  const target = parseTarget(parsed?.positionals[0]);
  if (parsed === null || parsed.positionals.length !== 1 || target === null) {
    throw usageError(USAGE);
  }
  const session = signedIn(env);
  const service = knownService(session.login);
  const resolved = await resolveTarget(session.hub, target, env.out);
  const { org, repo } = resolved;
  if (parsed.values.yes !== true && env.emit !== undefined) {
    // JSON mode never prompts.
    throw new CliError(
      'confirmation_required',
      `rollback withdraws ${org}/${repo} from ${session.login.url}; pass --yes to confirm`,
      { stream: 'stderr' }
    );
  }
  if (parsed.values.yes !== true) {
    const question = `Withdraw ${org}/${repo} from ${session.login.url}? The keyless source stays as it is. [y/N] `;
    let answer: string;
    if (env.ask === undefined) {
      env.out(question);
      answer = (await env.stdin()).trim().split('\n')[0] ?? '';
    } else {
      answer = await env.ask(question);
    }
    if (!['y', 'yes'].includes(answer.trim().toLowerCase())) {
      throw new CliError('cancelled', 'rollback cancelled', {
        stream: 'stderr',
      });
    }
  }
  const token = await session.hub.issue(resolved, service);
  await session.hub.migration(resolved, token, service).rollback();
  forgetConsent(env, session.hub.url, resolved.tenant, repo);
  env.emit?.({ org, repo, url: session.login.url, withdrawn: true });
  env.out(
    `withdrew ${org}/${repo} from ${session.login.url}; the keyless source is the only copy again`
  );
  return 0;
}
