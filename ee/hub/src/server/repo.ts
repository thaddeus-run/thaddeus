import type { Action, Grant } from '@thaddeus.run/authority';
import type { Entry, FileFacts } from '@thaddeus.run/migrate';
import { and, eq } from 'drizzle-orm';

import { type Outcome, tenantOf } from '../trusted/client';
import { authorizeWeb } from './authorize';
import { db, hubEnv } from './context';
import { repositories } from './db/schema';
import { HubError, notFound } from './errors';
import { membershipOrMoved } from './orgs';
import type { User, WebSession } from './session';

// Reading a migrated repository through the tenant object, for the file and
// change pages. Every read is signed for the viewer's session and checked by
// the authority against the current policy; the migrator then filters what
// the credential may see. Anything refused becomes the one shared 404, so a
// viewer cannot tell a forbidden path from a missing one.

type SignedIn = { readonly user: User; readonly session: WebSession };

// The view every page shows. Branch views beyond main come later.
export const VIEW = 'main';
// Files whose text the change page sends per request.
export const CHANGE_PAGE = 50;
// Text up to this size goes in the page data; larger files load from the raw
// route in the browser, so a huge file never passes through server rendering.
export const INLINE_TEXT = 256 * 1024;

function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw notFound();
  return outcome.value;
}

// The member's read patterns in one repository of a cut-over, not withdrawn
// repository, with the organization's tenant ID, or the shared 404. Under a
// handle the organization has left, a member gets OrgMoved.
async function readPatterns(
  signedIn: SignedIn,
  handle: string,
  repo: string
): Promise<{ orgId: string; patterns: string[] }> {
  const mine = await membershipOrMoved(handle, signedIn.user.id);
  if (mine === null) throw notFound();
  const [row] = await db()
    .select()
    .from(repositories)
    .where(and(eq(repositories.orgId, mine.id), eq(repositories.name, repo)));
  if (row === undefined || row.cutoverAt === null || row.withdrawnAt !== null)
    throw notFound();
  const patterns = mine.grants
    .filter((g: Grant) => g.repo === repo && g.scopes.includes('read'))
    .flatMap((g) => g.paths);
  if (patterns.length === 0) throw notFound();
  return {
    orgId: mine.id,
    patterns: patterns.includes('**') ? ['**'] : [...new Set(patterns)].sort(),
  };
}

async function signedRead(
  signedIn: SignedIn,
  handle: string,
  repo: string,
  paths: string[]
) {
  const action: Omit<Action, 'tenant'> = { scope: 'read', repo, paths };
  try {
    return await authorizeWeb(signedIn, handle, action);
  } catch (error) {
    if (error instanceof HubError) throw error;
    throw notFound();
  }
}

/** The files the viewer may read at the repository's current head. */
export async function listTree(
  signedIn: SignedIn,
  handle: string,
  repo: string
): Promise<Entry[]> {
  const { orgId, patterns } = await readPatterns(signedIn, handle, repo);
  const signed = await signedRead(signedIn, handle, repo, patterns);
  return value(await tenantOf(hubEnv(), orgId).tree(signed, VIEW));
}

/** One file at the current head, if the viewer may read it. */
export async function readFile(
  signedIn: SignedIn,
  handle: string,
  repo: string,
  path: string
): Promise<Uint8Array> {
  const { orgId } = await readPatterns(signedIn, handle, repo);
  if (!isPath(path)) throw notFound();
  const signed = await signedRead(signedIn, handle, repo, [path]);
  return new Uint8Array(
    value(await tenantOf(hubEnv(), orgId).read(signed, VIEW, path))
  );
}

/**
 * One file's size, line count and type at the current head, from the record
 * stored when it was uploaded, without opening the file. A path the viewer
 * may not read gets the same 404 as one that does not exist.
 */
export async function readFacts(
  signedIn: SignedIn,
  handle: string,
  repo: string,
  path: string
): Promise<FileFacts> {
  const { orgId } = await readPatterns(signedIn, handle, repo);
  if (!isPath(path)) throw notFound();
  const signed = await signedRead(signedIn, handle, repo, [path]);
  return value(await tenantOf(hubEnv(), orgId).facts(signed, VIEW, path));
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
export async function listVersions(
  signedIn: SignedIn,
  handle: string,
  repo: string
): Promise<VersionSummary[]> {
  const { orgId, patterns } = await readPatterns(signedIn, handle, repo);
  const signed = await signedRead(signedIn, handle, repo, patterns);
  const all = value(await tenantOf(hubEnv(), orgId).versions(signed, VIEW));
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
  signedIn: SignedIn,
  handle: string,
  repo: string,
  versionText: string,
  page = 0
): Promise<ChangePage> {
  if (!/^[1-9][0-9]{0,8}$/.test(versionText)) throw notFound();
  const version = Number(versionText);
  const { orgId, patterns } = await readPatterns(signedIn, handle, repo);
  const tenant = tenantOf(hubEnv(), orgId);
  const changes = value(
    await tenant.changes(
      await signedRead(signedIn, handle, repo, patterns),
      VIEW,
      version
    )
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
        await tenant.readAt(
          await signedRead(signedIn, handle, repo, wanted),
          VIEW,
          at,
          wanted
        )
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

/** The repository's settings for its admins: where it came from and its state. */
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
  };
}
