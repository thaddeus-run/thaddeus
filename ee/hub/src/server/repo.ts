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
 * One file at one version, if the viewer may read it, signed and refused
 * exactly as `readFile` is: a path outside the grant, a version that does
 * not hold the file and a version past the head all get the shared 404.
 */
export async function readFileAt(
  signedIn: SignedIn,
  handle: string,
  repo: string,
  path: string,
  version: number
): Promise<Uint8Array> {
  const { orgId } = await readPatterns(signedIn, handle, repo);
  if (!isPath(path)) throw notFound();
  const signed = await signedRead(signedIn, handle, repo, [path]);
  return new Uint8Array(
    value(await tenantOf(hubEnv(), orgId).readAt(signed, VIEW, version, path))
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

export interface ChangedPath {
  readonly path: string;
  readonly kind: 'added' | 'deleted' | 'modified';
}

/**
 * One part of a change: the index in `files` of its first file and how many
 * files it holds. The browser checks a part it reads against it, so a part
 * cut short or a change that moved on since the page loaded shows as an
 * error, never as files silently missing or doubled.
 */
export interface PartRange {
  readonly start: number;
  readonly count: number;
}

/**
 * What the change page carries: every changed path the viewer may read with
 * its kind, a count of the ones they may not, and the parts the patches
 * come in. No file text.
 */
export interface ChangePage {
  readonly version: number;
  readonly files: ChangedPath[];
  readonly hidden: number;
  readonly parts: PartRange[];
}

/** The most bytes of patch text the first part holds, so it arrives fast. */
export const FIRST_PART_BYTES = 256 * 1024;
/** The most bytes of patch text any later part holds. */
export const PART_BYTES = 16 * 1024 * 1024;
/**
 * The most files one part holds, whatever their size: a part is signed for
 * each of its paths, and an action may name at most 10,000.
 */
export const PART_FILES = 1_000;
// A file with no stored patch, as in a repository migrated before patches,
// takes a fiftieth of its part, so such a change is served 50 files at a
// time as its pages were.
const FALLBACK_SHARE = 50;

/**
 * The parts of a change, from the bytes of patch text each file serves
 * (null where no patch is stored). Parts hold whole files in order: the
 * first up to FIRST_PART_BYTES, each later one up to PART_BYTES, and at most
 * PART_FILES files. A file larger than its part's bound goes in a part by
 * itself.
 */
export function cutParts(sizes: readonly (number | null)[]): PartRange[] {
  const starts: number[] = [];
  // How full the open part is, in units of its bound over FALLBACK_SHARE,
  // so a stored size and a fallback file add up in whole numbers.
  let used = 0;
  let files = 0;
  const bound = (part: number) =>
    (part === 0 ? FIRST_PART_BYTES : PART_BYTES) * FALLBACK_SHARE;
  const cost = (size: number | null, part: number) =>
    size === null ? bound(part) / FALLBACK_SHARE : size * FALLBACK_SHARE;
  for (const [i, size] of sizes.entries()) {
    const open = starts.length - 1;
    if (
      open < 0 ||
      (files > 0 &&
        (used + cost(size, open) > bound(open) || files >= PART_FILES))
    ) {
      starts.push(i);
      used = 0;
      files = 0;
    }
    used += cost(size, starts.length - 1);
    files += 1;
  }
  return starts.map((start, i) => ({
    start,
    count: (starts[i + 1] ?? sizes.length) - start,
  }));
}

// A version's readable changed paths, the count of hidden ones, and its
// parts, cut from the stored patch sizes. The changes and the sizes
// are each signed for the viewer's read patterns.
async function changeParts(
  signedIn: SignedIn,
  handle: string,
  repo: string,
  versionText: string
) {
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
  const files: ChangedPath[] = changes.changed.map((c) => ({
    path: c.path,
    kind:
      c.before === null ? 'added' : c.after === null ? 'deleted' : 'modified',
  }));
  const sizes =
    files.length === 0
      ? []
      : value(
          await tenant.patchSizes(
            await signedRead(signedIn, handle, repo, patterns),
            VIEW,
            version,
            files.map((f) => f.path)
          )
        );
  return {
    tenant,
    version,
    files,
    hidden: changes.hidden,
    parts: cutParts(sizes),
  };
}

/**
 * What one version changed against the version before it: every changed path
 * the viewer may read with its kind, a count of the ones they may not, and
 * the parts its patches come in (`changePart`).
 */
export async function loadChange(
  signedIn: SignedIn,
  handle: string,
  repo: string,
  versionText: string
): Promise<ChangePage> {
  const { version, files, hidden, parts } = await changeParts(
    signedIn,
    handle,
    repo,
    versionText
  );
  return { version, files, hidden, parts };
}

/**
 * One part of a change as NDJSON bytes, streamed from the tenant object: one
 * line `{"path","kind","binary","patch"}` per file of the part, in order.
 * `patch` is the file's patch text, or null for a binary file or, on a
 * version without stored patches, a file past the read budget. The part is
 * signed for exactly its own paths. A part past the last is the shared 404.
 * A part whose first file the tenant object cannot read is refused with the
 * same 404 before any byte is sent; a failure after that ends the stream
 * with an error, and the page finds the part short of its count.
 */
export async function changePart(
  signedIn: SignedIn,
  handle: string,
  repo: string,
  versionText: string,
  part: number
): Promise<ReadableStream<Uint8Array>> {
  const { tenant, version, files, parts } = await changeParts(
    signedIn,
    handle,
    repo,
    versionText
  );
  const range = parts[part];
  if (range === undefined) throw notFound();
  const paths = files
    .slice(range.start, range.start + range.count)
    .map((f) => f.path);
  return value(
    await tenant.changePart(
      await signedRead(signedIn, handle, repo, paths),
      VIEW,
      version
    )
  );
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
