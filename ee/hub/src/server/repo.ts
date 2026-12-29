import type { Action, Grant } from '@thaddeus.run/authority';
import type { FileFacts, Snapshot, VersionWhy } from '@thaddeus.run/migrate';
import type {
  RepositorySearch,
  RepositorySearchPage,
} from '@thaddeus.run/workspace';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';

import { type Outcome, type Signed, tenantOf } from '../trusted/client';
import type { RouteGroup } from '../trusted/usage-meter';
import {
  authorizePublic,
  authorizeWeb,
  forgetPublicCredential,
} from './authorize';
import { db, hubEnv } from './context';
import { organizations, repositories } from './db/schema';
import { HubError, notFound, signInFirst } from './errors';
import { chargeManage, membershipOrMoved } from './orgs';
import { countPublicRead, countVisitor } from './public-limit';
import type { User, WebSession } from './session';
import { charge } from './usage';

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
  // The viewer is a member of the organization, whatever they may read, and
  // whether they are one of its admins.
  readonly member: boolean;
  readonly admin: boolean;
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

// Someone outside the organization: a visitor or another user.
const OUTSIDER = { member: false, admin: false } as const;

// A public repository, read as the organization's public reader.
function asPublic(
  orgId: string,
  repo: string,
  viewer: { readonly member: boolean; readonly admin: boolean }
): OpenRepo {
  return {
    orgId,
    repo,
    public: true,
    ...viewer,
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
 * every file read grant, less the exclusions from all read grants. Under a
 * handle the organization has left, a member gets OrgMoved; nobody else
 * learns where it went, public repositories or not.
 *
 * A visitor with no session is counted first, by address and then per
 * organization, and refused with 429 over either limit. For anything but a
 * public repository the visitor gets the 401 that asks them to sign in,
 * whether the repository is private or does not exist. Once a public
 * repository is open, a path or version it lacks is the shared 404 for them
 * as for anyone.
 *
 * The read is charged in route group `group` once the organization and the
 * viewer's place in it are known (usage.ts): a member's to them, checked
 * against the organization's transfer limit and their own; a signed-in
 * outsider's as a public read, checked against their own limit only; a
 * visitor's as a public read, checked against neither. A visitor's request
 * for a repository that is not public is not counted, since that would take
 * a lookup the 401 is answered without.
 */
export async function openRepo(
  viewer: Viewer,
  handle: string,
  repo: string,
  group: RouteGroup = 'read',
  reader: 'default' | 'member' = 'default'
): Promise<OpenRepo> {
  if (viewer === null) {
    if (reader === 'member') throw signInFirst();
    await countVisitor();
    const orgId = await publicRepo(handle, repo);
    if (orgId === null) throw signInFirst();
    await charge({ orgId, who: 'public', group, limited: false });
    await countPublicRead(orgId);
    return asPublic(orgId, repo, OUTSIDER);
  }
  const userId = viewer.user.id;
  const mine = await membershipOrMoved(handle, userId);
  if (mine === null) {
    if (reader === 'member') throw notFound();
    const orgId = await publicRepo(handle, repo);
    if (orgId === null) throw notFound();
    await charge({ orgId, who: 'public', userId, group, limited: true });
    return asPublic(orgId, repo, OUTSIDER);
  }
  await charge({
    orgId: mine.id,
    who: 'member',
    userId,
    group,
    limited: true,
  });
  const [row] = await db()
    .select()
    .from(repositories)
    .where(and(eq(repositories.orgId, mine.id), eq(repositories.name, repo)));
  if (row === undefined || row.cutoverAt === null || row.withdrawnAt !== null)
    throw notFound();
  // Unlanded workspace edits require the member's own key, even on a
  // public repository. The public reader has no workspace membership.
  if (row.publicAt !== null && reader === 'default') {
    return asPublic(mine.id, repo, { member: true, admin: mine.admin });
  }
  const grants = mine.grants.filter(
    (g: Grant) => g.repo === repo && g.scopes.includes('read')
  );
  // A symbol grant cannot authorize a whole file. Its exclusions still
  // apply to other read grants, just as they do in the authority.
  const patterns = grants.flatMap((g) =>
    g.symbols === undefined ? g.paths : []
  );
  if (patterns.length === 0) throw notFound();
  return {
    orgId: mine.id,
    repo,
    public: row.publicAt !== null,
    member: true,
    admin: mine.admin,
    paths: patterns.includes('**') ? ['**'] : [...new Set(patterns)].sort(),
    except: [...new Set(grants.flatMap((g) => g.except ?? []))].sort(),
    sign: (paths, except = []) => {
      const action: Omit<Action, 'tenant'> = {
        scope: 'read',
        repo,
        paths,
        except,
      };
      if (reader === 'member') return authorizeWeb(viewer, handle, action);
      return signing(() => authorizeWeb(viewer, handle, action));
    },
  };
}

// One signature over everything the viewer may read.
function overAll(open: OpenRepo): Promise<Signed> {
  return open.sign(open.paths, open.except);
}

export async function releaseSource(open: OpenRepo) {
  return value(
    open,
    await tenantOf(hubEnv(), open.orgId).releaseSource(await overAll(open))
  );
}

// Only local stages allow public search. The page and every POST, including
// continuations, must agree on which reader can open the repository.
export async function openSearchRepo(
  viewer: Viewer,
  handle: string,
  repo: string
): Promise<OpenRepo> {
  if (__HUB_LOCAL__) return openRepo(viewer, handle, repo);
  const open = await openRepo(viewer, handle, repo, 'read', 'member');
  if (open.public) throw notFound();
  return open;
}

// Name the scope without sending grant patterns or excluded paths to the browser.
export function searchScope(
  open: OpenRepo
): 'public' | 'repository' | 'restricted' {
  if (open.public) return 'public';
  return open.paths.includes('**') && open.except.length === 0
    ? 'repository'
    : 'restricted';
}

export type SearchPage = RepositorySearchPage & {
  readonly scope: ReturnType<typeof searchScope>;
  readonly index: 'direct' | 'current';
};

/** Every page opens and signs a new read. A continuation grants no access. */
export async function searchRepo(
  open: OpenRepo,
  input: RepositorySearch
): Promise<SearchPage> {
  const outcome = await tenantOf(hubEnv(), open.orgId).search(
    await overAll(open),
    VIEW,
    input
  );
  if (!outcome.ok) {
    switch (outcome.code) {
      case 'malformed':
        throw new HubError(400, outcome.code, 'Invalid search request.');
      case 'stale_result':
        throw new HubError(
          409,
          outcome.code,
          'The revision or your access changed. Search again.'
        );
      case 'index_unavailable':
        throw new HubError(
          503,
          outcome.code,
          'The symbol index is unavailable for this version. Try a code search.'
        );
      case 'invalid_record':
        throw new HubError(
          500,
          outcome.code,
          'ThadHub could not read this version.'
        );
    }
  }
  const page = value(open, outcome);
  return {
    ...page,
    scope: searchScope(open),
    index: page.kind === 'code' ? 'direct' : 'current',
  };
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

/**
 * One file's size, line count and type at one version, the head when `at`
 * is null, from the record stored when it was uploaded, without opening the
 * file. Signed and refused exactly as `readFile` is: a path the viewer may
 * not read, one the grant leaves out and one the version does not hold all
 * get the shared 404.
 */
export async function readFacts(
  open: OpenRepo,
  path: string,
  at: number | null = null
): Promise<FileFacts> {
  if (!isPath(path)) throw notFound();
  const signed = await open.sign([path]);
  const tenant = tenantOf(hubEnv(), open.orgId);
  return value(
    open,
    at === null
      ? await tenant.facts(signed, VIEW, path)
      : await tenant.facts(signed, VIEW, path, at)
  );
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
 * How much a version changed, over the files the viewer may read: the lines
 * their patches add and delete, and the lines the patches hold in all, with
 * the context around each edit.
 */
export interface ChangeLines {
  readonly additions: number;
  readonly deletions: number;
  readonly lines: number;
}

/**
 * What the change page carries: every changed path the viewer may read with
 * its kind, a count of the ones they may not, the parts the patches come
 * in, and the lines of those patches added up. `lines` is null when any
 * readable file's patch was stored without its lines, as in a repository
 * migrated before they were recorded, until `countChange` has counted them.
 * No file text.
 */
export interface ChangePage {
  readonly version: number;
  readonly files: ChangedPath[];
  readonly hidden: number;
  readonly parts: PartRange[];
  readonly lines: ChangeLines | null;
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

// A version's readable changed paths and the count of hidden ones. The
// changes are signed over everything the viewer may read, less what their
// grant leaves out, so a path it leaves out is only counted in `hidden` and
// never named.
async function changedFiles(open: OpenRepo, versionText: string) {
  if (!/^[1-9][0-9]{0,8}$/.test(versionText)) throw notFound();
  const version = Number(versionText);
  const tenant = tenantOf(hubEnv(), open.orgId);
  const changes = value(
    open,
    await tenant.changes(await overAll(open), VIEW, version)
  );
  const files: ChangedPath[] = changes.changed.map((c) => ({
    path: c.path,
    kind:
      c.before === null ? 'added' : c.after === null ? 'deleted' : 'modified',
  }));
  return { tenant, version, files, hidden: changes.hidden };
}

// What `changedFiles` gives, with the version's parts, cut from the stored
// patch sizes, and its lines, added up from the same records. The records
// are signed as the changes are, so a path the grant leaves out is never
// sized or counted.
async function changeParts(open: OpenRepo, versionText: string) {
  const { tenant, version, files, hidden } = await changedFiles(
    open,
    versionText
  );
  const stats =
    files.length === 0
      ? []
      : value(
          open,
          await tenant.patchStats(
            await overAll(open),
            VIEW,
            version,
            files.map((f) => f.path)
          )
        );
  return {
    tenant,
    version,
    files,
    hidden,
    parts: cutParts(stats.map((s) => s?.bytes ?? null)),
    lines: sumLines(stats.map((s) => s?.lines ?? null)),
  };
}

/**
 * The lines of a change's patches added up, or null when any of them has
 * none stored: a total that left files out would read as the whole change.
 */
function sumLines(each: readonly (ChangeLines | null)[]): ChangeLines | null {
  const total = { additions: 0, deletions: 0, lines: 0 };
  for (const lines of each) {
    if (lines === null) return null;
    total.additions += lines.additions;
    total.deletions += lines.deletions;
    total.lines += lines.lines;
  }
  return total;
}

/**
 * What one version changed against the version before it: every changed path
 * the viewer may read with its kind, a count of the ones they may not, the
 * parts its patches come in (`changePart`), and their lines added up.
 */
export async function loadChange(
  open: OpenRepo,
  versionText: string
): Promise<ChangePage> {
  const { version, files, hidden, parts, lines } = await changeParts(
    open,
    versionText
  );
  return { version, files, hidden, parts, lines };
}

/**
 * How much one version changed, for a list of versions: how many files the
 * viewer may read of it changed, how many they may not, and the lines of
 * its patches added up (null while any of them has none stored).
 */
export interface ChangeSize {
  readonly files: number;
  readonly hidden: number;
  readonly lines: ChangeLines | null;
}

/**
 * What a list of versions needs of each of `versions` (the tenant object's
 * `briefs`): its why as stored, unverified, and its `ChangeSize`. All of it
 * comes from one signed read over everything the viewer may read, so a page
 * of the list spends one proof whatever its length. A version the tenant
 * object could not read is null.
 */
export async function readBriefs(
  open: OpenRepo,
  versions: readonly number[]
): Promise<({ why: VersionWhy; size: ChangeSize } | null)[]> {
  const briefs = value(
    open,
    await tenantOf(hubEnv(), open.orgId).briefs(await overAll(open), VIEW, [
      ...versions,
    ])
  );
  return briefs.map((b) =>
    b === null
      ? null
      : {
          why: b.why,
          size: { files: b.files, hidden: b.hidden, lines: sumLines(b.lines) },
        }
  );
}

/**
 * What one slice of counting a change's lines left: `lines` once every
 * readable patch has its lines, and `left`, the files a later slice still
 * has to look at.
 */
export interface ChangeCount {
  readonly lines: ChangeLines | null;
  readonly left: number;
}

/**
 * Counts the lines of a change whose files were stored without them, a
 * bounded slice a call, and stores them, so the change's page data carries
 * `lines` from then on. A slice starts at file `from` of the viewer's
 * changed files: the page calls with 0, then with where the slice before
 * ended, while `left` is above 0. Only lines are stored, never a size, so
 * the parts the page was cut into stay as they are. `lines` stays null
 * with `left` 0 only when a file could not be counted.
 */
export async function countChange(
  open: OpenRepo,
  versionText: string,
  from: number
): Promise<ChangeCount> {
  const { tenant, version, files } = await changedFiles(open, versionText);
  if (files.length === 0) return { lines: sumLines([]), left: 0 };
  const { left, stats } = value(
    open,
    await tenant.countLines(
      await overAll(open),
      VIEW,
      version,
      files.map((f) => f.path),
      Math.min(from, files.length)
    )
  );
  return {
    left,
    lines: stats === null ? null : sumLines(stats.map((s) => s?.lines ?? null)),
  };
}

/**
 * One part of a change as NDJSON bytes, streamed from the tenant object: one
 * line `{"path","kind","binary","patch"}` per file of the part, in order.
 * `patch` is the file's patch text, or null for a binary file, a whole
 * patch whose two sides pass 8 MiB together, or, on a version without
 * stored patches, a file past the read budget. The part is
 * signed for exactly its own paths. A part past the last is the shared 404.
 * A part whose first file the tenant object cannot read is refused with the
 * same 404 before any byte is sent; a failure after that ends the stream
 * with an error, and the page finds the part short of its count.
 */
export async function changePart(
  open: OpenRepo,
  versionText: string,
  part: number
): Promise<ReadableStream<Uint8Array>> {
  const { tenant, version, files, parts } = await changeParts(
    open,
    versionText
  );
  const range = parts[part];
  if (range === undefined) throw notFound();
  const paths = files
    .slice(range.start, range.start + range.count)
    .map((f) => f.path);
  return value(
    open,
    await tenant.changePart(await open.sign(paths), VIEW, version)
  );
}

/**
 * Why one version changed, as the tenant object stores it (Migrator.why):
 * how ThadHub recorded the version, the owner-signed record it reproduces,
 * and the page from `from` of the operations it added on paths the viewer
 * may read that carry a why, each with its provenance claims. Signed over
 * everything the viewer may read, so an operation on a path their grant
 * leaves out is only counted. Nothing is verified here; `presentWhy` checks
 * every signature.
 */
export async function readWhy(
  open: OpenRepo,
  versionText: string,
  from: number
): Promise<VersionWhy> {
  if (!/^[1-9][0-9]{0,8}$/.test(versionText)) throw notFound();
  return value(
    open,
    await tenantOf(hubEnv(), open.orgId).why(
      await overAll(open),
      VIEW,
      Number(versionText),
      from
    )
  );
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
  if (mine !== null) await chargeManage(mine.id, signedIn.user.id);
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
