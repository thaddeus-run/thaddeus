import { createFileRoute, useRouter } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { RepoHeader } from '@/components/repo-header';
import { getRepoSettings } from '@/server/fns';

// Where the repository came from, who may read it and how to withdraw it,
// for admins.
export const Route = createFileRoute('/_app/$org/$repo/settings')({
  head: () => ({ meta: [{ title: 'Repository settings · ThadHub' }] }),
  loader: ({ params }) =>
    getRepoSettings({ data: { org: params.org, repo: params.repo } }),
  component: Settings,
});

function Settings(): ReactNode {
  const s = Route.useLoaderData();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const command = `thaddeus hub rollback ${s.org}/${s.repo}`;
  const served = s.cutoverAt !== null && s.withdrawnAt === null;

  // Makes the repository public or private and reloads the page's data.
  async function setPublic(next: boolean): Promise<void> {
    setSaving(true);
    try {
      const res = await fetch(`/api/orgs/${s.org}/repos/${s.repo}/visibility`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ public: next }),
      });
      const out = res.ok
        ? {}
        : ((await res.json().catch(() => ({}))) as { message?: string });
      setError(res.ok ? null : (out.message ?? `Refused (${res.status}).`));
      await router.invalidate();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <RepoHeader
        org={s.org}
        repo={s.repo}
        current="settings"
        public={s.public}
      />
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
        <h2 className="mb-2">Who can read it</h2>
        <p className="mb-2" data-testid="visibility">
          {s.public
            ? 'Public. Anyone with the address reads every file and every change, without signing in.'
            : 'Private. Only members with a read grant read it, inside their grant.'}
        </p>
        {!s.public && (
          <p className="text-muted mb-3">
            Making it public opens all of it, including paths a member&apos;s
            grant leaves out.
          </p>
        )}
        {error !== null && <p className="text-refuse mb-3">{error}</p>}
        <button
          type="button"
          disabled={saving || !served}
          onClick={() => void setPublic(!s.public)}
          className="border-rule hover:border-ink mb-8 border px-3 py-1 disabled:opacity-50"
        >
          {s.public ? 'Make private' : 'Make public'}
        </button>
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
