import { type AnyRedirect, notFound, redirect } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';

import { listAgents } from './agents';
import { HubError, OrgMoved } from './errors';
import { listLinkedKeys, pendingLink } from './link';
import { listMembers, myOrganizations, orgSettings } from './orgs';
import { loadReleases } from './releases';
import {
  INLINE_TEXT,
  listTree,
  listVersions,
  loadChange,
  openRepo,
  openSearchRepo,
  pinnedVersion,
  readFacts,
  readFile,
  repoSettings,
  searchScope,
  type Viewer,
} from './repo';
import { listWebSessions, webSession } from './session';
import { myUsage, orgUsage } from './usage-pages';
import { BRIEF_BATCH, briefVersions, loadWhy } from './why';

// Server functions the pages call. Each runs in the Worker, inside the
// request that asked, so it sees that request's cookie.

// How a page redirects from an old handle: permanently, like the API's 308,
// and never kept by a cache, since only a member is sent on.
const MOVED = {
  statusCode: 308,
  headers: { 'cache-control': 'private, no-store' },
};

/** The signed-in user's web sessions, with the current one marked. */
export const getSessions = createServerFn({ method: 'GET' }).handler(
  async () => {
    const found = await webSession();
    if (found === null) return [];
    const all = await listWebSessions(found.user.id);
    return all.map((s) => ({ ...s, current: s.id === found.session.id }));
  }
);

// Resolve the viewer and the navigation links from the same web session
// on every navigation. A visitor never gets a directory.
export const getNavigation = createServerFn({ method: 'GET' }).handler(
  async () => {
    const found = await webSession();
    if (found === null) return { me: null, orgs: [] };
    const orgs = await myOrganizations(found.user.id);
    return {
      me: found.user,
      orgs: orgs.map(({ repositories, ...org }) => ({
        ...org,
        repositories: repositories.map((r) => r.name),
        workspaceRepos: repositories.filter((r) => r.read).map((r) => r.name),
      })),
    };
  }
);

export const getAgents = createServerFn({ method: 'GET' })
  .validator((data: { org: string; before?: number }) => data)
  .handler(async ({ data }) =>
    asPage(
      (signedIn) => listAgents(signedIn.user.id, data.org, data.before),
      (handle) =>
        redirect({
          to: '/$org/settings/agents',
          params: { org: handle },
          ...MOVED,
        })
    )
  );

/** An organization's members, for its admins; anyone else gets a 404. */
export const getMembers = createServerFn({ method: 'GET' })
  .validator((org: string) => org)
  .handler(async ({ data: org }) =>
    asPage(
      (signedIn) => listMembers(signedIn.user.id, org),
      (handle) =>
        redirect({
          to: '/$org/settings/members',
          params: { org: handle },
          ...MOVED,
        })
    )
  );

/** An organization's handle and name, for its admins; anyone else gets a 404. */
export const getOrgSettings = createServerFn({ method: 'GET' })
  .validator((org: string) => org)
  .handler(async ({ data: org }) =>
    asPage(
      (signedIn) => orgSettings(signedIn.user.id, org),
      (handle) =>
        redirect({
          to: '/$org/settings/general',
          params: { org: handle },
          ...MOVED,
        })
    )
  );

/**
 * An organization's storage, transfer and requests, for its admins; anyone
 * else gets a 404.
 */
export const getOrgUsage = createServerFn({ method: 'GET' })
  .validator((org: string) => org)
  .handler(async ({ data: org }) =>
    asPage(
      (signedIn) => orgUsage(signedIn.user.id, org),
      (handle) =>
        redirect({
          to: '/$org/settings/usage',
          params: { org: handle },
          ...MOVED,
        })
    )
  );

/** The signed-in user's own transfer, against their limit. */
export const getMyUsage = createServerFn({ method: 'GET' }).handler(
  async () => {
    const found = await webSession();
    if (found === null) throw notFound();
    return myUsage(found.user.id);
  }
);

/** The live link request behind a user code, for the approve page. */
export const getPendingLink = createServerFn({ method: 'GET' })
  .validator((code: string) => code)
  .handler(async ({ data: code }) => {
    const found = await webSession();
    if (found === null) return null;
    return pendingLink(code);
  });

/** The signed-in user's linked machine keys. */
export const getLinkedKeys = createServerFn({ method: 'GET' }).handler(
  async () => {
    const found = await webSession();
    return found === null ? [] : listLinkedKeys(found.user.id);
  }
);

// Runs a page loader for a signed-in viewer and turns the shared 404 into the
// router's not-found page. A member who opened the page under a handle their
// organization has left is sent to the redirect `moved` builds from the
// current handle: the same page under it.
async function asPage<T>(
  run: (
    signedIn: NonNullable<Awaited<ReturnType<typeof webSession>>>
  ) => Promise<T>,
  moved: (handle: string) => AnyRedirect
): Promise<T> {
  const found = await webSession();
  if (found === null) throw notFound();
  try {
    return await run(found);
  } catch (error) {
    if (error instanceof OrgMoved) throw moved(error.handle);
    if (error instanceof HubError && error.status === 404) throw notFound();
    throw error;
  }
}

// Runs the loader of a page that reads a repository of the organization
// `org`, for whoever asks. A public repository answers a visitor with no
// session. For anything else that visitor is sent to sign in, as every page
// sent them before a repository could be public, so a private repository
// and a missing one look the same from outside. The shared 404 becomes the
// not-found page, and a member whose organization left the handle gets the
// redirect `moved` builds. A signed-in reader over a transfer limit goes
// to /limit, which names the limit and when it eases.
async function asReader<T>(
  org: string,
  run: (viewer: Viewer) => Promise<T>,
  moved: (handle: string) => AnyRedirect
): Promise<T> {
  const viewer = await webSession();
  try {
    return await run(viewer);
  } catch (error) {
    if (error instanceof OrgMoved) throw moved(error.handle);
    if (error instanceof HubError && error.status === 404) throw notFound();
    if (
      viewer !== null &&
      error instanceof HubError &&
      (error.code === 'transfer_limit' || error.code === 'user_transfer_limit')
    ) {
      throw redirect({
        to: '/limit',
        search: {
          which: error.code === 'transfer_limit' ? 'organization' : 'user',
          retry: error.retryAfter ?? 0,
          org,
        },
      });
    }
    // A visitor who must sign in, or who is over the request limit: signing
    // in lifts that limit too. The web API answers them 401 and 429.
    if (
      viewer === null &&
      ((error instanceof Response && error.status === 401) ||
        (error instanceof HubError && error.status === 429))
    ) {
      throw redirect({ to: '/sign-in' });
    }
    throw error;
  }
}

export const getReleases = createServerFn({ method: 'GET' })
  .validator(
    (input: { org: string; repo: string; tag?: string; cursor?: string }) =>
      input
  )
  .handler(async ({ data }) =>
    asReader(
      data.org,
      async (viewer) => {
        const open = await openRepo(viewer, data.org, data.repo);
        return {
          public: open.public,
          page: await loadReleases(
            open,
            data.tag,
            data.cursor,
            viewer,
            data.org
          ),
        };
      },
      (org) =>
        redirect({
          to: '/$org/$repo/releases',
          params: { org, repo: data.repo },
          search: { tag: data.tag },
          ...MOVED,
        })
    )
  );

// Open the search page without sending the repository's tree to the browser.
// The search itself checks the viewer again on every request.
export const getSearchScope = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string; at?: number }) => input)
  .handler(async ({ data }) =>
    asReader(
      data.org,
      async (viewer) => {
        pinnedVersion(data.at);
        return searchScope(await openSearchRepo(viewer, data.org, data.repo));
      },
      (handle) =>
        redirect({
          to: '/$org/$repo/search',
          params: { org: handle, repo: data.repo },
          search: { at: data.at },
          ...MOVED,
        })
    )
  );

/**
 * The tree of one version and, when a file is open, that file: its text
 * when it is small enough to send with the page, otherwise only its size,
 * and the browser loads it from the raw route. `at` pins a version; without
 * it the page shows the head. The file's size and type come from the facts
 * stored at upload, read at the version the tree came from, so the two
 * always agree and only a file sent with the page is opened here.
 */
export const getTreePage = createServerFn({ method: 'GET' })
  .validator(
    (input: { org: string; repo: string; path: string; at?: number }) => input
  )
  .handler(async ({ data }) =>
    asReader(
      data.org,
      async (viewer) => {
        const open = await openRepo(viewer, data.org, data.repo);
        const tree = await listTree(open, pinnedVersion(data.at));
        const paths = tree.entries.map((e) => e.path);
        const shown = {
          public: open.public,
          version: tree.version,
          revision: tree.revision,
          at: tree.at,
          head: tree.head,
          paths,
        };
        if (data.path === '') return { ...shown, file: null };
        const entry = tree.entries.find((e) => e.path === data.path);
        if (entry === undefined) {
          // A directory shows the tree; anything else is the shared 404.
          if (paths.some((p) => p.startsWith(`${data.path}/`)))
            return { ...shown, file: null };
          throw new HubError(404, 'not_found', 'not found');
        }
        const facts = await readFacts(open, data.path, tree.version);
        const inline = !facts.binary && facts.size <= INLINE_TEXT;
        return {
          ...shown,
          file: {
            path: data.path,
            // Names these bytes: a new version of the path gets a new id.
            contentId: entry.contentId,
            size: facts.size,
            lines: facts.lines,
            binary: facts.binary,
            text: inline
              ? new TextDecoder().decode(
                  await readFile(open, data.path, tree.version)
                )
              : null,
          },
        };
      },
      (handle) =>
        redirect({
          to: '/$org/$repo/tree/$',
          params: { org: handle, repo: data.repo, _splat: data.path },
          search: data.at === undefined ? {} : { at: data.at },
          ...MOVED,
        })
    )
  );

/**
 * The repository's versions, newest first, whether it is public, and what
 * the list says of the newest few (`briefs`), so the first screen of the
 * list arrives whole. The page asks for the rest as the reader scrolls
 * (`getVersionBriefs`).
 */
export const getVersions = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string }) => input)
  .handler(async ({ data }) =>
    asReader(
      data.org,
      async (viewer) => {
        const open = await openRepo(viewer, data.org, data.repo);
        const versions = await listVersions(open);
        // The list is worth showing without what it says of each version,
        // so a read of that the tenant object refuses leaves the lines
        // bare. A spent limit is still the reader's to hear about.
        let briefs: Awaited<ReturnType<typeof briefVersions>> = [];
        try {
          briefs = await briefVersions(
            open,
            versions.slice(0, BRIEF_BATCH).map((v) => v.version)
          );
        } catch (error) {
          if (!(error instanceof HubError && error.status === 404)) throw error;
        }
        return { public: open.public, versions, briefs };
      },
      (handle) =>
        redirect({
          to: '/$org/$repo/changes',
          params: { org: handle, repo: data.repo },
          ...MOVED,
        })
    )
  );

/**
 * What the list of versions says of up to `BRIEF_BATCH` of them: the first
 * why, who it is by, and how much each changed. Anything that is not a
 * version number is dropped, and so is anything past the batch.
 */
export const getVersionBriefs = createServerFn({ method: 'GET' })
  .validator(
    (input: { org: string; repo: string; versions: number[] }) => input
  )
  .handler(async ({ data }) =>
    asReader(
      data.org,
      async (viewer) => {
        const open = await openRepo(viewer, data.org, data.repo);
        const asked: unknown = data.versions;
        const versions = [...new Set(Array.isArray(asked) ? asked : [])]
          .filter((v): v is number => Number.isSafeInteger(v) && v > 0)
          .slice(0, BRIEF_BATCH);
        return briefVersions(open, versions);
      },
      (handle) =>
        redirect({
          to: '/$org/$repo/changes',
          params: { org: handle, repo: data.repo },
          ...MOVED,
        })
    )
  );

/**
 * One version's changed paths, the count of hidden ones and how many parts
 * its patches come in. The browser reads the parts from the change route.
 */
export const getChange = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string; version: string }) => input)
  .handler(async ({ data }) =>
    asReader(
      data.org,
      async (viewer) => {
        const open = await openRepo(viewer, data.org, data.repo);
        return {
          public: open.public,
          ...(await loadChange(open, data.version)),
        };
      },
      (handle) =>
        redirect({
          to: '/$org/$repo/changes/$version',
          params: { org: handle, repo: data.repo, version: data.version },
          ...MOVED,
        })
    )
  );

/**
 * Why one version changed, the first page of it: how ThadHub recorded the
 * version, the owner-signed record it reproduces and the operations it added
 * that carry a signed why. The browser reads later pages from the why route.
 */
export const getWhy = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string; version: string }) => input)
  .handler(async ({ data }) =>
    asReader(
      data.org,
      async (viewer) => {
        const open = await openRepo(viewer, data.org, data.repo);
        return {
          public: open.public,
          ...(await loadWhy(open, data.version, 0)),
        };
      },
      (handle) =>
        redirect({
          to: '/$org/$repo/why/$version',
          params: { org: handle, repo: data.repo, version: data.version },
          ...MOVED,
        })
    )
  );

/** A repository's source and state, for its admins. */
export const getRepoSettings = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string }) => input)
  .handler(async ({ data }) =>
    asPage(
      (signedIn) => repoSettings(signedIn, data.org, data.repo),
      (handle) =>
        redirect({
          to: '/$org/$repo/settings',
          params: { org: handle, repo: data.repo },
          ...MOVED,
        })
    )
  );

// Resolve access and handle moves on entry. Live workspace data stays out
// of the router cache and is authorized again on each refresh.
export const getWorkspaceAccess = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string }) => input)
  .handler(async ({ data }) =>
    asReader(
      data.org,
      async (viewer) => {
        const open = await openRepo(
          viewer,
          data.org,
          data.repo,
          'read',
          'member'
        );
        return { public: open.public };
      },
      (handle) =>
        redirect({
          to: '/$org/$repo/workspaces',
          params: { org: handle, repo: data.repo },
          search: true,
          ...MOVED,
        })
    )
  );
