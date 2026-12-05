import { createFileRoute, useRouter } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { IconSessions } from '@/components/icons';
import { PENDING, Spinner } from '@/components/loading';
import { Page, Scroller } from '@/components/ui';
import { browserName } from '@/lib/browser-name';
import { getSessions } from '@/server/fns';

export const Route = createFileRoute('/_app/settings/sessions')({
  head: () => ({ meta: [{ title: 'Sessions · ThadHub' }] }),
  loader: () => getSessions(),
  ...PENDING,
  component: Sessions,
});

const when = (d: Date | string | null): string =>
  d === null ? 'never' : new Date(d).toLocaleString();

function Sessions(): ReactNode {
  const sessions = Route.useLoaderData();
  const router = useRouter();
  const [revoking, setRevoking] = useState<string | null>(null);
  async function revoke(id: string, current: boolean): Promise<void> {
    setRevoking(id);
    try {
      await fetch(`/api/sessions/${id}/revoke`, { method: 'POST' });
      if (current) await router.navigate({ to: '/sign-in' });
      else await router.invalidate();
    } finally {
      setRevoking(null);
    }
  }
  return (
    <Page narrow>
      <div className="bar">
        <h1>Web sessions</h1>
        <span className="text-muted">
          {`${sessions.length} ${sessions.length === 1 ? 'browser' : 'browsers'}`}
        </span>
      </div>
      <Scroller>
        <ul className="panel rows">
          {sessions.map((s) => {
            // The name a person would give the browser; the whole user
            // agent stays one hover away.
            const agent = s.userAgent ?? 'Unknown browser';
            return (
              <li key={s.id}>
                <span className="glyph">
                  <IconSessions />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2">
                    <span className="truncate font-medium" title={agent}>
                      {browserName(agent) ?? agent}
                    </span>
                    {s.current && (
                      <span className="tag tag-accent">this browser</span>
                    )}
                  </div>
                  <div className="text-muted text-[13px]">
                    signed in {when(s.createdAt)}, last used{' '}
                    {when(s.lastSeenAt)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void revoke(s.id, s.current)}
                  disabled={revoking !== null}
                  className="btn btn-quiet btn-sm btn-warn"
                >
                  {revoking === s.id && <Spinner className="size-3" />}
                  Sign out
                </button>
              </li>
            );
          })}
        </ul>
        <p className="text-muted px-4 text-[13px]">
          Each browser you signed in from. A session ends 8 hours after sign-in,
          or after an hour without use.
        </p>
      </Scroller>
    </Page>
  );
}
