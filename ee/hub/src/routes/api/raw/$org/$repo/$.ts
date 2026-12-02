import { createFileRoute } from '@tanstack/react-router';

import { HubError } from '@/server/errors';
import { readFile, readFileAt } from '@/server/repo';
import { withWebSession } from '@/server/session';

// One file's bytes, at the current head or, with `?version=n`, at version n,
// which the change page reads to expand a diff's context. Never sent with a
// text or HTML content type and always as an attachment, so a repository
// file cannot run as a page on this origin.
export const Route = createFileRoute('/api/raw/$org/$repo/$')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withWebSession(async (signedIn) => {
          const path = params._splat ?? '';
          const version = new URL(request.url).searchParams.get('version');
          // Checked before anything is looked up, so the answer says
          // nothing about the repository.
          if (version !== null && !/^(0|[1-9][0-9]{0,8})$/.test(version)) {
            throw new HubError(
              400,
              'malformed',
              'version is a whole number from 0'
            );
          }
          const bytes =
            version === null
              ? await readFile(signedIn, params.org, params.repo, path)
              : await readFileAt(
                  signedIn,
                  params.org,
                  params.repo,
                  path,
                  Number(version)
                );
          const name = path.split('/').at(-1) ?? 'file';
          return new Response(bytes.slice(), {
            headers: {
              'content-type': 'application/octet-stream',
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
              'x-content-type-options': 'nosniff',
              'cache-control': 'private, no-store',
            },
          });
        }),
    },
  },
});
