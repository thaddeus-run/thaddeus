import { type AnyRedirect, notFound, redirect } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';

import { HubError, OrgMoved } from './errors';
import { listLinkedKeys, pendingLink } from './link';
import { listMembers, myOrganizations, orgSettings } from './orgs';
import {
  INLINE_TEXT,
  listTree,
  listVersions,
  loadChange,
  readFacts,
  readFile,
  repoSettings,
} from './repo';
import { listWebSessions, webSession } from './session';

// Server functions the pages call. Each runs in the Worker, inside the
// request that asked, so it sees that request's cookie.

// How a page redirects from an old handle: permanently, like the API's 308,
// and never kept by a cache, since only a member is sent on.
const MOVED = {
  statusCode: 308,
  headers: { 'cache-control': 'private, no-store' },
};

/** The signed-in user, or null. */
export const getMe = createServerFn({ method: 'GET' }).handler(async () => {
  const found = await webSession();
  return found === null ? null : found.user;
});

/** The signed-in user's web sessions, with the current one marked. */
export const getSessions = createServerFn({ method: 'GET' }).handler(
  async () => {
    const found = await webSession();
    if (found === null) return [];
    const all = await listWebSessions(found.user.id);
    return all.map((s) => ({ ...s, current: s.id === found.session.id }));
  }
);

/** The signed-in user's organizations and their repositories. */
export const getOrgs = createServerFn({ method: 'GET' }).handler(async () => {
  const found = await webSession();
  return found === null ? [] : myOrganizations(found.user.id);
});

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

/**
 * The tree and, when a file is open, that file: its text when it is small
 * enough to send with the page, otherwise only its size, and the browser loads
 * it from the raw route. Size and type come from the facts stored at upload,
 * so only a file sent with the page is opened here.
 */
export const getTreePage = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string; path: string }) => input)
  .handler(async ({ data }) =>
    asPage(
      async (signedIn) => {
        const entries = await listTree(signedIn, data.org, data.repo);
        const paths = entries.map((e) => e.path);
        if (data.path === '') return { paths, file: null };
        const entry = entries.find((e) => e.path === data.path);
        if (entry === undefined) {
          // A directory shows the tree; anything else is the shared 404.
          if (paths.some((p) => p.startsWith(`${data.path}/`)))
            return { paths, file: null };
          throw new HubError(404, 'not_found', 'not found');
        }
        const facts = await readFacts(signedIn, data.org, data.repo, data.path);
        const inline = !facts.binary && facts.size <= INLINE_TEXT;
        return {
          paths,
          file: {
            path: data.path,
            // Names these bytes: a new version of the path gets a new id.
            contentId: entry.contentId,
            size: facts.size,
            lines: facts.lines,
            binary: facts.binary,
            text: inline
              ? new TextDecoder().decode(
                  await readFile(signedIn, data.org, data.repo, data.path)
                )
              : null,
          },
        };
      },
      (handle) =>
        redirect({
          to: '/$org/$repo/tree/$',
          params: { org: handle, repo: data.repo, _splat: data.path },
          ...MOVED,
        })
    )
  );

/** The repository's versions, newest first. */
export const getVersions = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string }) => input)
  .handler(async ({ data }) =>
    asPage(
      (signedIn) => listVersions(signedIn, data.org, data.repo),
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
    asPage(
      (signedIn) => loadChange(signedIn, data.org, data.repo, data.version),
      (handle) =>
        redirect({
          to: '/$org/$repo/changes/$version',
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
