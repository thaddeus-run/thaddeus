import { createFileRoute, useRouter } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { PENDING, Spinner } from '@/components/loading';
import { RepoHeader } from '@/components/repo-header';
import { Command, Page, Scroller } from '@/components/ui';
import { When } from '@/components/when';
import { getRepoSettings } from '@/server/fns';

// Where the repository came from, who may read it and how to withdraw it,
// for admins.
export const Route = createFileRoute('/_app/$org/$repo/settings')({
  head: () => ({ meta: [{ title: 'Repository settings · ThadHub' }] }),
  // Read in `beforeLoad` so a second navigation after revocation cannot reuse
  // an in-flight loader authorized under the old grant.
  beforeLoad: async ({ params }) => ({
    settings: await getRepoSettings({
      data: { org: params.org, repo: params.repo },
    }),
  }),
  ...PENDING,
  component: Settings,
});

function Settings(): ReactNode {
  const { settings: s } = Route.useRouteContext();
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
    <Page narrow>
      <RepoHeader
        org={s.org}
        repo={s.repo}
        current="settings"
        public={s.public}
      />
      <div className="bar">
        <h1>Repository settings</h1>
      </div>
      <Scroller>
        <section className="panel p-5">
          <h2 className="mb-3 font-semibold">Where it came from</h2>
          <dl className="grid grid-cols-[10rem_1fr] items-baseline gap-y-2">
            <dt className="text-muted">Source server</dt>
            <dd className="font-mono text-[13px] wrap-anywhere">
              {s.sourceServer}
            </dd>
            <dt className="text-muted">Source repository</dt>
            <dd className="font-mono text-[13px] wrap-anywhere">
              {s.sourceRepo}
            </dd>
            <dt className="text-muted">State</dt>
            <dd>
              {s.withdrawnAt !== null ? (
                'withdrawn'
              ) : s.cutoverAt !== null ? (
                <>
                  cut over <When at={s.cutoverAt} />
                </>
              ) : (
                'being moved in'
              )}
            </dd>
          </dl>
        </section>
        <section className="panel p-5">
          <h2 className="mb-2 font-semibold">Who can read it</h2>
          <p className="mb-2 max-w-prose" data-testid="visibility">
            {s.public
              ? 'Public. Anyone with the address reads every file and every change, without signing in.'
              : 'Private. Only members with a read grant read it, inside their grant.'}
          </p>
          {!s.public && (
            <p className="text-muted mb-3 max-w-prose">
              Making it public opens all of it, including paths a member&apos;s
              grant leaves out.
            </p>
          )}
          {error !== null && (
            <p className="text-refuse mb-3" role="alert">
              {error}
            </p>
          )}
          <button
            type="button"
            disabled={saving || !served}
            onClick={() => void setPublic(!s.public)}
            className="btn btn-quiet mt-1"
          >
            {saving && <Spinner className="size-3.5" />}
            {s.public ? 'Make private' : 'Make public'}
          </button>
        </section>
        <section className="panel p-5">
          <h2 className="mb-2 font-semibold">Withdraw repository</h2>
          <p className="text-muted mb-3 max-w-prose">
            Withdrawing makes the keyless source the only copy again. It needs
            the owner key that signed the source history, which only the
            owner&apos;s machine holds, so run this there:
          </p>
          <Command>{command}</Command>
        </section>
      </Scroller>
    </Page>
  );
}
