import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useState } from 'react';

import { getOrgSettings } from '@/server/fns';

// An organization's own settings, for its admins: its handle, and a new one.
export const Route = createFileRoute('/_app/$org/settings/general')({
  head: () => ({ meta: [{ title: 'Organization settings · ThadHub' }] }),
  loader: ({ params }) => getOrgSettings({ data: params.org }),
  component: OrgSettings,
});

function OrgSettings(): ReactNode {
  const { org, name } = Route.useLoaderData();
  const router = useRouter();
  const [handle, setHandle] = useState(org);
  const [error, setError] = useState<string | null>(null);

  // Asks the hub for the new handle, then opens this page under it.
  async function rename(event: FormEvent): Promise<void> {
    event.preventDefault();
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
      await router.navigate({
        to: '/$org/settings/general',
        params: { org: body.handle },
      });
      return;
    }
    setError(body.message ?? `Refused (${res.status}).`);
  }

  return (
    <main className="mx-auto max-w-md px-6 py-10">
      <div className="mb-6 flex items-baseline justify-between">
        <h1 className="text-lg">Organization settings</h1>
        <nav className="flex gap-4">
          <Link
            to="/$org/settings/members"
            params={{ org }}
            className="text-muted hover:text-ink"
          >
            Members
          </Link>
          <Link
            to="/$org/settings/usage"
            params={{ org }}
            className="text-muted hover:text-ink"
          >
            Usage
          </Link>
        </nav>
      </div>
      <div className="mb-6 flex items-baseline gap-3">
        <span className="font-medium">{name}</span>
        <span className="text-muted">{org}</span>
      </div>
      <form onSubmit={(e) => void rename(e)} className="flex flex-col gap-3">
        <label htmlFor="handle" className="text-muted">
          Handle, the first part of every repository address
        </label>
        <input
          id="handle"
          data-testid="rename-handle"
          required
          pattern="[a-z0-9][a-z0-9\-]{0,38}"
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
          className="border-rule bg-surface focus:border-accent border px-3 py-2 outline-none"
        />
        <p className="text-muted">
          The old handle keeps redirecting members here. Nobody else can take
          it.
        </p>
        <button
          type="submit"
          data-testid="rename-submit"
          className="border-ink bg-ink text-paper mt-2 border px-4 py-2"
        >
          Rename
        </button>
        {error !== null && (
          <p className="text-refuse" data-testid="rename-error">
            {error}
          </p>
        )}
      </form>
    </main>
  );
}
