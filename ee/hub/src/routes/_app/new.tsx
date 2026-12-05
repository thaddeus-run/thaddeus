import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useState } from 'react';

import { Spinner } from '@/components/loading';
import { Page, Scroller } from '@/components/ui';

export const Route = createFileRoute('/_app/new')({
  head: () => ({ meta: [{ title: 'New organization · ThadHub' }] }),
  component: NewOrg,
});

function NewOrg(): ReactNode {
  const router = useRouter();
  const [handle, setHandle] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  async function create(event: FormEvent): Promise<void> {
    event.preventDefault();
    setCreating(true);
    try {
      const res = await fetch('/api/orgs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle, name }),
      });
      if (res.ok) {
        // The rail and the dashboard list organizations from the layout's
        // data, which is kept for a while; this loads it again.
        await router.invalidate();
        await router.navigate({ to: '/' });
        return;
      }
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      setError(body.message ?? `Could not create it (${res.status}).`);
    } finally {
      setCreating(false);
    }
  }

  return (
    <Page narrow>
      <div className="bar">
        <h1>New organization</h1>
      </div>
      <Scroller>
        <form onSubmit={(e) => void create(e)} className="panel p-5">
          <div className="flex max-w-md flex-col gap-4">
            <div>
              <label htmlFor="handle" className="label">
                Handle
              </label>
              <input
                id="handle"
                required
                pattern="[a-z0-9][a-z0-9\-]{0,38}"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                className="input font-mono text-[13px]"
                autoComplete="off"
              />
              <p className="text-muted mt-1.5 text-[13px]">
                The first part of every repository address. Small letters,
                digits and hyphens, up to 39.
              </p>
            </div>
            <div>
              <label htmlFor="name" className="label">
                Name
              </label>
              <input
                id="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="input"
                autoComplete="off"
              />
            </div>
            {error !== null && (
              <p className="text-refuse" role="alert">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <button type="submit" className="btn" disabled={creating}>
                {creating && <Spinner className="size-3.5" />}
                Create
              </button>
              <Link to="/" className="btn btn-quiet">
                Cancel
              </Link>
            </div>
          </div>
        </form>
      </Scroller>
    </Page>
  );
}
