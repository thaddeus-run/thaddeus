import { createFileRoute, redirect } from '@tanstack/react-router';

// A repository's address opens its files.
export const Route = createFileRoute('/_open/$org/$repo/')({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: '/$org/$repo/tree/$',
      params: { org: params.org, repo: params.repo, _splat: '' },
    });
  },
});
