import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { getLinkedKeys } from '@/server/fns';

export const Route = createFileRoute('/_app/settings/keys')({
  head: () => ({ meta: [{ title: 'Keys · ThadHub' }] }),
  loader: () => getLinkedKeys(),
  component: Keys,
});

function Keys(): ReactNode {
  const keys = Route.useLoaderData();
  const router = useRouter();

  async function remove(did: string): Promise<void> {
    await fetch(`/api/keys/${encodeURIComponent(did)}/remove`, {
      method: 'POST',
    });
    await router.invalidate();
  }

  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <div className="mb-6 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <h1 className="text-lg">Linked machine keys</h1>
        <Link to="/settings/usage" className="text-muted hover:text-ink">
          Usage
        </Link>
      </div>
      <p className="text-muted mb-6">
        Each machine keeps its own key. Link one with{' '}
        <code>thaddeus hub login</code>. Removing a key revokes everything it
        holds at once.
      </p>
      {keys.length === 0 && (
        <p className="text-muted">No machine is linked yet.</p>
      )}
      <ul className="divide-rule border-rule divide-y border-y">
        {keys.map((k) => (
          <li key={k.did} className="flex items-center gap-4 py-3">
            <div className="flex-1">
              <div>{k.machine}</div>
              <div className="text-muted" title={k.did}>
                {k.did.slice(0, 14)}…{k.did.slice(-6)}, linked{' '}
                {new Date(k.createdAt).toLocaleString()}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void remove(k.did)}
              className="border-rule hover:border-refuse hover:text-refuse border px-3 py-1"
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}
