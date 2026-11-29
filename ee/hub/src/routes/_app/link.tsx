import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { getPendingLink } from '@/server/fns';

// Where `thaddeus hub login` sends the user: approve linking one machine's
// key to this account after checking the code, the machine and the key.
export const Route = createFileRoute('/_app/link')({
  head: () => ({ meta: [{ title: 'Link a machine · ThadHub' }] }),
  validateSearch: (search: Record<string, unknown>) => ({
    code: typeof search.code === 'string' ? search.code : '',
  }),
  loaderDeps: ({ search }) => ({ code: search.code }),
  loader: ({ deps }) => getPendingLink({ data: deps.code }),
  component: LinkMachine,
});

const short = (did: string): string => `${did.slice(0, 14)}…${did.slice(-6)}`;

function LinkMachine(): ReactNode {
  const pending = Route.useLoaderData();
  const [state, setState] = useState<'ask' | 'linked' | 'cancelled' | string>(
    'ask'
  );

  if (pending === null) {
    return (
      <main className="mx-auto max-w-md px-6 py-10">
        <h1 className="mb-4 text-lg">Link a machine</h1>
        <p className="text-muted">
          That code is not valid any more. Run <code>thaddeus hub login</code>{' '}
          again on the machine.
        </p>
      </main>
    );
  }

  async function approve(): Promise<void> {
    const res = await fetch('/api/hub/link/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userCode: pending?.userCode }),
    });
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    setState(res.ok ? 'linked' : (body.message ?? 'Refused.'));
  }

  return (
    <main className="mx-auto max-w-md px-6 py-10">
      <h1 className="mb-6 text-lg">Link a machine</h1>
      <dl className="mb-6 grid grid-cols-[8rem_1fr] gap-y-2">
        <dt className="text-muted">Code</dt>
        <dd className="text-lg tracking-widest">{pending.userCode}</dd>
        <dt className="text-muted">Machine</dt>
        <dd>{pending.machine}</dd>
        <dt className="text-muted">Key</dt>
        <dd title={pending.did}>{short(pending.did)}</dd>
      </dl>
      <p className="text-muted mb-6">
        Check that the code matches the one on your machine. Once linked, what
        this key does in your organizations counts as yours.
      </p>
      {state === 'ask' && (
        <div className="flex gap-3">
          <button
            type="button"
            onClick={() => void approve()}
            className="border-ink bg-ink text-paper border px-4 py-2"
          >
            Link this machine
          </button>
          <button
            type="button"
            onClick={() => setState('cancelled')}
            className="border-rule border px-4 py-2"
          >
            Cancel
          </button>
        </div>
      )}
      {state === 'linked' && (
        <p>
          Linked. The machine finishes on its own.{' '}
          <Link to="/settings/keys" className="text-accent hover:underline">
            Your keys
          </Link>
        </p>
      )}
      {state === 'cancelled' && (
        <p className="text-muted">Nothing was linked.</p>
      )}
      {state !== 'ask' && state !== 'linked' && state !== 'cancelled' && (
        <p className="text-refuse">{state}</p>
      )}
    </main>
  );
}
