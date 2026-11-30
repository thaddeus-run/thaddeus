import { createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { RepoHeader } from '@/components/repo-header';
import { getRepoSettings } from '@/server/fns';

// Where the repository came from and how to withdraw it, for admins.
export const Route = createFileRoute('/_app/$org/$repo/settings')({
  head: () => ({ meta: [{ title: 'Repository settings · ThadHub' }] }),
  loader: ({ params }) =>
    getRepoSettings({ data: { org: params.org, repo: params.repo } }),
  component: Settings,
});

function Settings(): ReactNode {
  const s = Route.useLoaderData();
  const command = `thaddeus hub rollback ${s.org}/${s.repo}`;
  return (
    <div>
      <RepoHeader org={s.org} repo={s.repo} current="settings" />
      <main className="mx-auto max-w-3xl px-6 py-8">
        <dl className="mb-8 grid grid-cols-[10rem_1fr] gap-y-2">
          <dt className="text-muted">Source server</dt>
          <dd>{s.sourceServer}</dd>
          <dt className="text-muted">Source repository</dt>
          <dd>{s.sourceRepo}</dd>
          <dt className="text-muted">State</dt>
          <dd>
            {s.withdrawnAt !== null
              ? 'withdrawn'
              : s.cutoverAt !== null
                ? `cut over ${new Date(s.cutoverAt).toLocaleString()}`
                : 'being moved in'}
          </dd>
        </dl>
        <h2 className="mb-2">Withdraw repository</h2>
        <p className="text-muted mb-3">
          Withdrawing makes the keyless source the only copy again. It needs the
          owner key that signed the source history, which only the owner&apos;s
          machine holds, so run this there:
        </p>
        <pre className="border-rule bg-surface border p-3">{command}</pre>
      </main>
    </div>
  );
}
