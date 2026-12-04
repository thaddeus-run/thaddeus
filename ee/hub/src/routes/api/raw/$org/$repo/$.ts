import { createFileRoute } from '@tanstack/react-router';

import { openRepo, pinnedVersion, readFile } from '@/server/repo';
import { withViewer } from '@/server/session';

// One file's bytes, at the head or at the version `?at=` names. The file
// page reads a large file at its version here, and the change page reads
// both versions of a file to expand a diff's context. Never sent with a
// text or HTML content type and always as an attachment, so a repository
// file cannot run as a page on this origin.
export const Route = createFileRoute('/api/raw/$org/$repo/$')({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        withViewer(async (viewer) => {
          const path = params._splat ?? '';
          const at = pinnedVersion(new URL(request.url).searchParams.get('at'));
          const open = await openRepo(viewer, params.org, params.repo, 'raw');
          const bytes = await readFile(open, path, at);
          const name = path.split('/').at(-1) ?? 'file';
          return new Response(bytes.slice(), {
            headers: {
              'content-type': 'application/octet-stream',
              // Declared so it is still sent once the transfer count
              // wraps the body (server/usage.ts settle).
              'content-length': String(bytes.byteLength),
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
              'x-content-type-options': 'nosniff',
              'cache-control': 'private, no-store',
            },
          });
        }),
    },
  },
});
