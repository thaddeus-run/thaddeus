import { createFileRoute } from '@tanstack/react-router';

import { readFile } from '@/server/repo';
import { withWebSession } from '@/server/session';

// One file's bytes. Never sent with a text or HTML content type and always as
// an attachment, so a repository file cannot run as a page on this origin.
export const Route = createFileRoute('/api/raw/$org/$repo/$')({
  server: {
    handlers: {
      GET: ({ params }) =>
        withWebSession(async (signedIn) => {
          const path = params._splat ?? '';
          const bytes = await readFile(signedIn, params.org, params.repo, path);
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
