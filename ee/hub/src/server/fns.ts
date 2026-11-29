import { notFound } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';

import { HubError } from './errors';
import { listLinkedKeys, pendingLink } from './link';
import { listMembers, myOrganizations } from './orgs';
import {
  INLINE_TEXT,
  isBinary,
  listTree,
  listVersions,
  loadChange,
  readFile,
  repoSettings,
} from './repo';
import { listWebSessions, webSession } from './session';

// Server functions the pages call. Each runs in the Worker, inside the
// request that asked, so it sees that request's cookie.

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
  .handler(async ({ data: org }) => {
    const found = await webSession();
    if (found === null) throw notFound();
    try {
      return await listMembers(found.user.id, org);
    } catch (error) {
      if (error instanceof HubError && error.status === 404) throw notFound();
      throw error;
    }
  });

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
// router's not-found page.
async function asPage<T>(
  run: (
    signedIn: NonNullable<Awaited<ReturnType<typeof webSession>>>
  ) => Promise<T>
): Promise<T> {
  const found = await webSession();
  if (found === null) throw notFound();
  try {
    return await run(found);
  } catch (error) {
    if (error instanceof HubError && error.status === 404) throw notFound();
    throw error;
  }
}

/**
 * The tree and, when a file is open, that file: its text when it is small
 * enough to send with the page, otherwise only its size, and the browser loads
 * it from the raw route.
 */
export const getTreePage = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string; path: string }) => input)
  .handler(async ({ data }) =>
    asPage(async (signedIn) => {
      const entries = await listTree(signedIn, data.org, data.repo);
      const paths = entries.map((e) => e.path);
      if (data.path === '') return { paths, file: null };
      if (!paths.includes(data.path)) {
        // A directory shows the tree; anything else is the shared 404.
        if (paths.some((p) => p.startsWith(`${data.path}/`)))
          return { paths, file: null };
        throw new HubError(404, 'not_found', 'not found');
      }
      const bytes = await readFile(signedIn, data.org, data.repo, data.path);
      const binary = isBinary(bytes);
      return {
        paths,
        file: {
          path: data.path,
          size: bytes.byteLength,
          binary,
          text:
            binary || bytes.byteLength > INLINE_TEXT
              ? null
              : new TextDecoder().decode(bytes),
        },
      };
    })
  );

/** The repository's versions, newest first. */
export const getVersions = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string }) => input)
  .handler(async ({ data }) =>
    asPage((signedIn) => listVersions(signedIn, data.org, data.repo))
  );

/** One version's changes and the first page of their text. */
export const getChange = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string; version: string }) => input)
  .handler(async ({ data }) =>
    asPage((signedIn) =>
      loadChange(signedIn, data.org, data.repo, data.version, 0)
    )
  );

/** A repository's source and state, for its admins. */
export const getRepoSettings = createServerFn({ method: 'GET' })
  .validator((input: { org: string; repo: string }) => input)
  .handler(async ({ data }) =>
    asPage((signedIn) => repoSettings(signedIn, data.org, data.repo))
  );
