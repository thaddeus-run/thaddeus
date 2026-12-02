import type { Action, Grant } from '@thaddeus.run/authority';
import type { Snapshot } from '@thaddeus.run/migrate';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';

import { type Outcome, type Signed, tenantOf } from '../trusted/client';
import {
  authorizePublic,
  authorizeWeb,
  forgetPublicCredential,
} from './authorize';
import { db, hubEnv } from './context';
import { organizations, repositories } from './db/schema';
import { HubError, notFound, signInFirst } from './errors';
import { membershipOrMoved } from './orgs';
import { countPublicRead, countVisitor } from './public-limit';
import type { User, WebSession } from './session';

// Reading a migrated repository through the tenant object, for the file and
// change pages. Every read is signed and checked by the authority against
// the current policy; the migrator then filters what the credential may
// see. A member's read is signed for their web session, under their own
// grant. A read of a public repository is signed by the organization's
// public reader, whoever asks. Anything refused becomes the one shared 404,
// so a viewer cannot tell a forbidden path from a missing one.

type SignedIn = { readonly user: User; readonly session: WebSession };

/** Whoever asks: a signed-in user, or null for a visitor with no session. */
export type Viewer = SignedIn | null;

// The view every page shows. Branch views beyond main come later.
export const VIEW = 'main';
// Files whose text the change page sends per request.
export const CHANGE_PAGE = 50;
// Text up to this size goes in the page data; larger files load from the raw
// route in the browser, so a huge file never passes through server rendering.
export const INLINE_TEXT = 256 * 1024;

/**
 * A repository opened for one viewer: where it lives, what a read over
 * everything the viewer may see names and leaves out, and how to sign a
 * read. Open it once per request and pass it to the reads below.
 */
export interface OpenRepo {
  readonly orgId: string;
  readonly repo: string;
  // An admin made the repository public: anyone may read all of it.
  readonly public: boolean;
  readonly paths: readonly string[];
  readonly except: readonly string[];
  sign(paths: readonly string[], except?: readonly string[]): Promise<Signed>;
}

// Refusals that mean the credential itself is spent, not the read.
const SPENT = new Set(['expired', 'revoked', 'bad_credential']);

function value<T>(open: OpenRepo, outcome: Outcome<T>): T {
  if (outcome.ok) return outcome.value;
  // This isolate keeps the public reader's credential in memory. One the
  // tenant no longer takes goes, so the next read issues another.
  if (open.public && SPENT.has(outcome.code)) {
    forgetPublicCredential(open.orgId, open.repo);
  }
  throw notFound();
}

// Runs one signing and turns anything but the hub's own refusals into the
// shared 404.
async function signing(sign: () => Promise<Signed>): Promise<Signed> {
  try {
    return await sign();
  } catch (error) {
    if (error instanceof HubError) throw error;
    throw notFound();
  }
}

// The tenant ID of the organization with this handle if `repo` is one of its
// public repositories, cut over and not withdrawn; otherwise null. One query
// whatever exists, so its cost tells a caller nothing about a handle or a
// private repository.
async function publicRepo(
  handle: string,
  repo: string
): Promise<string | null> {
  const [row] = await db()
    .select({ orgId: repositories.orgId })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(
      and(
        eq(organizations.handle, handle),
        eq(repositories.name, repo),
        isNotNull(repositories.publicAt),
        isNotNull(repositories.cutoverAt),
        isNull(repositories.withdrawnAt)
      )
    );
  return row?.orgId ?? null;
}

// A public repository, read as the organization's public reader.
function asPublic(orgId: string, repo: string): OpenRepo {
  return {
    orgId,
    repo,
    public: true,
    paths: ['**'],
    except: [],
    sign: (paths, except = []) =>
      signing(() =>
        authorizePublic(orgId, repo, { scope: 'read', repo, paths, except })
      ),
  };
}

/**
 * Opens a cut-over, not withdrawn repository for a viewer, or throws the
 * shared 404. A public repository opens for anyone, as the organization's
 * public reader, and all of it is readable. Any other opens only for a
 * member who holds a read grant on it, under that grant: the patterns of
 * every read grant on the repository, less every exclusion in them. Under a
 * handle the organization has left, a member gets OrgMoved; nobody else
 * learns where it went, public repositories or not.
 *
 * A visitor with no session is counted first, by address and then per
 * organization, and refused with 429 over either limit. For anything but a
 * public repository the visitor gets the 401 that asks them to sign in,
 * whether the repository is private or does not exist. Once a public
 * repository is open, a path or version it lacks is the shared 404 for them
 * as for anyone.
 */
export async function openRepo(
  viewer: Viewer,
  handle: string,
  repo: string
): Promise<OpenRepo> {
  if (viewer === null) {
    await countVisitor();
    const orgId = await publicRepo(handle, repo);
    if (orgId === null) throw signInFirst();
    await countPublicRead(orgId);
    return asPublic(orgId, repo);
  }
  const mine = await membershipOrMoved(handle, viewer.user.id);
  if (mine === null) {
    const orgId = await publicRepo(handle, repo);
    if (orgId === null) throw notFound();
    return asPublic(orgId, repo);
  }
  const [row] = await db()
    .select()
    .from(repositories)
    .where(and(eq(repositories.orgId, mine.id), eq(repositories.name, repo)));
  if (row === undefined || row.cutoverAt === null || row.withdrawnAt !== null)
    throw notFound();
  if (row.publicAt !== null) return asPublic(mine.id, repo);
  const grants = mine.grants.filter(
    (g: Grant) => g.repo === repo && g.scopes.includes('read')
  );
  const patterns = grants.flatMap((g) => g.paths);
  if (patterns.length === 0) throw notFound();
  return {
    orgId: mine.id,
    repo,
    public: false,
    paths: patterns.includes('**') ? ['**'] : [...new Set(patterns)].sort(),
    except: [...new Set(grants.flatMap((g) => g.except ?? []))].sort(),
    sign: (paths, except = []) => {
      const action: Omit<Action, 'tenant'> = {
        scope: 'read',
        repo,
        paths,
        except,
      };
      return signing(() => authorizeWeb(viewer, handle, action));
    },
  };
}

// One signature over everything the viewer may read.
function overAll(open: OpenRepo): Promise<Signed> {
  return open.sign(open.paths, open.except);
}

/**
 * The version an address pins with `?at=`: null when it names none, which
 * means the head. Anything but a version number from 1 up is the shared
 * 404. Version 0 is the empty tree every keyless repository starts from, so
 * no address shows it.
 */
export function pinnedVersion(at: unknown): number | null {
  if (at === undefined || at === null) return null;
  const text = typeof at === 'number' ? String(at) : at;
  if (typeof text !== 'string' || !/^[1-9][0-9]{0,8}$/.test(text))
    throw notFound();
  return Number(text);
}

/**
 * One version of the repository, the head when `at` is null: what
 * identifies it, the head it was read under, and the files the viewer may
 * read in it.
 */
export async function listTree(
  open: OpenRepo,
  at: number | null = null
): Promise<Snapshot> {
  return value(
    open,
    await tenantOf(hubEnv(), open.orgId).snapshot(await overAll(open), VIEW, at)
  );
}

/** One file at one version, the head when `at` is null, if the viewer may read it. */
export async function readFile(
  open: OpenRepo,
  path: string,
  at: number | null = null
): Promise<Uint8Array> {
  if (!isPath(path)) throw notFound();
  const signed = await open.sign([path]);
  const tenant = tenantOf(hubEnv(), open.orgId);
  return new Uint8Array(
    value(
      open,
      at === null
        ? await tenant.read(signed, VIEW, path)
        : await tenant.read(signed, VIEW, path, at)
    )
  );
}

/** Whether bytes look like a binary file: a NUL byte in the first 8 KiB. */
export function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

/** Whether a string is a relative path the authority accepts. */
function isPath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.endsWith('/')) return false;
  return path.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

export interface VersionSummary {
  readonly version: number;
  readonly at: number;
}

/**
 * The repository's versions, newest first. Version 0 is the empty tree every
 * keyless repository starts from, so it is not listed.
 */
export async function listVersions(open: OpenRepo): Promise<VersionSummary[]> {
  const all = value(
    open,
    await tenantOf(hubEnv(), open.orgId).versions(await overAll(open), VIEW)
  );
  return all
    .filter((v) => v.version > 0)
    .map((v) => ({ version: v.version, at: v.at }))
    .reverse();
}

export interface ChangedFile {
  readonly path: string;
  readonly kind: 'added' | 'deleted' | 'modified';
  readonly before: string | null;
  readonly after: string | null;
  readonly binary: boolean;
  // Past the bytes one page may load (READ_AT_BUDGET); shown without text.
  readonly tooLarge: boolean;
}

export interface ChangePage {
  readonly version: number;
  readonly files: {
    readonly path: string;
    readonly kind: ChangedFile['kind'];
  }[];
  readonly hidden: number;
  readonly page: number;
  readonly pages: number;
  readonly texts: ChangedFile[];
}

/**
 * What one version changed against the version before it: every changed path
 * the viewer may read with its kind, a count of the ones they may not, and
 * the before and after text of one page of files. Each page of text is
 * authorized for exactly the paths on it.
 */
export async function loadChange(
  open: OpenRepo,
  versionText: string,
  page = 0
): Promise<ChangePage> {
  if (!/^[1-9][0-9]{0,8}$/.test(versionText)) throw notFound();
  const version = Number(versionText);
  const tenant = tenantOf(hubEnv(), open.orgId);
  const changes = value(
    open,
    await tenant.changes(await overAll(open), VIEW, version)
  );
  const files = changes.changed.map((c) => ({
    path: c.path,
    kind:
      c.before === null
        ? ('added' as const)
        : c.after === null
          ? ('deleted' as const)
          : ('modified' as const),
    before: c.before,
    after: c.after,
  }));
  const pages = Math.max(1, Math.ceil(files.length / CHANGE_PAGE));
  if (!Number.isSafeInteger(page) || page < 0 || page >= pages)
    throw notFound();
  const slice = files.slice(page * CHANGE_PAGE, (page + 1) * CHANGE_PAGE);
  const texts: ChangedFile[] = [];
  if (slice.length > 0) {
    const tooLarge = new Set<string>();
    const read = async (at: number, wanted: string[]) => {
      const found = new Map<string, Uint8Array>();
      if (wanted.length === 0) return found;
      const files = value(
        open,
        await tenant.readAt(await open.sign(wanted), VIEW, at, wanted)
      );
      for (const r of files) {
        if (r.bytes === null) tooLarge.add(r.path);
        else found.set(r.path, new Uint8Array(r.bytes));
      }
      return found;
    };
    const before = await read(
      version - 1,
      slice.filter((f) => f.before !== null).map((f) => f.path)
    );
    const after = await read(
      version,
      slice.filter((f) => f.after !== null).map((f) => f.path)
    );
    const decoder = new TextDecoder();
    for (const f of slice) {
      const large = tooLarge.has(f.path);
      const b = large ? undefined : before.get(f.path);
      const a = large ? undefined : after.get(f.path);
      const binary =
        (b !== undefined && isBinary(b)) || (a !== undefined && isBinary(a));
      texts.push({
        path: f.path,
        kind: f.kind,
        binary,
        tooLarge: large,
        before: b === undefined || binary ? null : decoder.decode(b),
        after: a === undefined || binary ? null : decoder.decode(a),
      });
    }
  }
  return {
    version,
    files: files.map((f) => ({ path: f.path, kind: f.kind })),
    hidden: changes.hidden,
    page,
    pages,
    texts,
  };
}

/**
 * The repository's settings for its admins: where it came from, its state
 * and whether it is public.
 */
export async function repoSettings(
  signedIn: SignedIn,
  handle: string,
  repo: string
) {
  const mine = await membershipOrMoved(handle, signedIn.user.id);
  if (mine === null || !mine.admin) throw notFound();
  const [row] = await db()
    .select()
    .from(repositories)
    .where(and(eq(repositories.orgId, mine.id), eq(repositories.name, repo)));
  if (row === undefined) throw notFound();
  return {
    org: mine.org,
    repo,
    sourceServer: row.sourceServer,
    sourceRepo: row.sourceRepo,
    cutoverAt: row.cutoverAt,
    withdrawnAt: row.withdrawnAt,
    public: row.publicAt !== null,
  };
}
