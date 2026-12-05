import { createFileRoute, useRouter } from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useState } from 'react';

import { PENDING, Spinner } from '@/components/loading';
import { OrgHeader } from '@/components/org-header';
import { Page, Scroller } from '@/components/ui';
import { getOrgSettings } from '@/server/fns';

// An organization's own settings, for its admins: its handle, and a new one.
export const Route = createFileRoute('/_app/$org/settings/general')({
  head: () => ({ meta: [{ title: 'Organization settings · ThadHub' }] }),
  loader: ({ params }) => getOrgSettings({ data: params.org }),
  ...PENDING,
  component: OrgSettings,
});

function OrgSettings(): ReactNode {
  const { org, name } = Route.useLoaderData();
  const router = useRouter();
  const [handle, setHandle] = useState(org);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);

  // Asks the hub for the new handle, then opens this page under it.
  async function rename(event: FormEvent): Promise<void> {
    event.preventDefault();
    setRenaming(true);
    try {
      const res = await fetch(`/api/orgs/${org}/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        handle?: string;
        message?: string;
      };
      if (res.ok && body.handle !== undefined) {
        setError(null);
        // The rail names organizations by handle from the layout's data,
        // which is kept for a while; this loads it again.
        await router.invalidate();
        await router.navigate({
          to: '/$org/settings/general',
          params: { org: body.handle },
        });
        return;
      }
      setError(body.message ?? `Refused (${res.status}).`);
    } finally {
      setRenaming(false);
    }
  }

  return (
    <Page narrow>
      <OrgHeader org={org} current="general" />
      <div className="bar">
        <h1>Organization settings</h1>
      </div>
      <Scroller>
        <form onSubmit={(e) => void rename(e)} className="panel p-5">
          <div className="flex max-w-md flex-col gap-3">
            {name !== '' && (
              <p className="text-[15px] font-semibold tracking-tight">{name}</p>
            )}
            <div>
              <label htmlFor="handle" className="label">
                Handle, the first part of every repository address
              </label>
              <input
                id="handle"
                data-testid="rename-handle"
                required
                pattern="[a-z0-9][a-z0-9\-]{0,38}"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                className="input font-mono text-[13px]"
                autoComplete="off"
              />
              <p className="text-muted mt-1.5 text-[13px]">
                The old handle keeps redirecting members here. Nobody else can
                take it.
              </p>
            </div>
            {error !== null && (
              <p
                className="text-refuse"
                role="alert"
                data-testid="rename-error"
              >
                {error}
              </p>
            )}
            <div>
              <button
                type="submit"
                data-testid="rename-submit"
                disabled={renaming}
                className="btn"
              >
                {renaming && <Spinner className="size-3.5" />}
                Rename
              </button>
            </div>
          </div>
        </form>
      </Scroller>
    </Page>
  );
}
