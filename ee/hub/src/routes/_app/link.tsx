import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { Spinner } from '@/components/loading';
import { Command, Page, Scroller } from '@/components/ui';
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
  const [linking, setLinking] = useState(false);

  if (pending === null) {
    return (
      <Page narrow>
        <div className="bar">
          <h1>Link a machine</h1>
        </div>
        <Scroller>
          <div className="panel p-5">
            <p className="text-muted mb-3">
              That code is not valid any more. Run it again on the machine:
            </p>
            <Command>thaddeus hub login</Command>
          </div>
        </Scroller>
      </Page>
    );
  }

  async function approve(): Promise<void> {
    setLinking(true);
    try {
      const res = await fetch('/api/hub/link/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userCode: pending?.userCode }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      setState(res.ok ? 'linked' : (body.message ?? 'Refused.'));
    } finally {
      setLinking(false);
    }
  }

  return (
    <Page narrow>
      <div className="bar">
        <h1>Link a machine</h1>
      </div>
      <Scroller>
        <div className="panel p-5">
          <dl className="mb-5 grid max-w-md grid-cols-[6rem_1fr] items-baseline gap-y-2.5">
            <dt className="text-muted">Code</dt>
            <dd className="font-mono text-xl font-semibold tracking-[0.14em]">
              {pending.userCode}
            </dd>
            <dt className="text-muted">Machine</dt>
            <dd>{pending.machine}</dd>
            <dt className="text-muted">Key</dt>
            <dd className="font-mono text-[13px]" title={pending.did}>
              {short(pending.did)}
            </dd>
          </dl>
          <p className="text-muted mb-5 max-w-prose">
            Check that the code matches the one on your machine. Once linked,
            what this key does in your organizations counts as yours.
          </p>
          {state === 'ask' && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void approve()}
                disabled={linking}
                className="btn"
              >
                {linking && <Spinner className="size-3.5" />}
                Link this machine
              </button>
              <button
                type="button"
                onClick={() => setState('cancelled')}
                className="btn btn-quiet"
              >
                Cancel
              </button>
            </div>
          )}
          {state === 'linked' && (
            <p>
              Linked. The machine finishes on its own.{' '}
              <Link to="/settings/keys" className="inl">
                Your keys
              </Link>
            </p>
          )}
          {state === 'cancelled' && (
            <p className="text-muted">Nothing was linked.</p>
          )}
          {state !== 'ask' && state !== 'linked' && state !== 'cancelled' && (
            <p className="text-refuse" role="alert">
              {state}
            </p>
          )}
        </div>
      </Scroller>
    </Page>
  );
}
