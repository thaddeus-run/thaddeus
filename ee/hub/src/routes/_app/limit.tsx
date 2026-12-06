import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { IconCaution } from '@/components/icons';
import { Page, Scroller } from '@/components/ui';
import { duration } from '@/lib/bytes';

// Where a repository page sends a signed-in reader whom a transfer limit
// refused: which limit it was, the organization's or their own, and when it
// eases, as days leave the 30-day window. The page reads only its address.
// An organization's handle, as HANDLE in server/orgs.ts, which this page
// does not import: it would bring server code into the browser. Anything
// else in the address is not shown, so a link cannot put other words here.
const HANDLE = /^[a-z0-9][a-z0-9-]{0,38}$/;

interface LimitSearch {
  which: 'organization' | 'user';
  retry: number;
  org?: string;
}

export const Route = createFileRoute('/_app/limit')({
  head: () => ({ meta: [{ title: 'Transfer limit · ThadHub' }] }),
  validateSearch: (search: Record<string, unknown>): LimitSearch => {
    const retry = Number(search.retry);
    return {
      which: search.which === 'organization' ? 'organization' : 'user',
      retry: Number.isSafeInteger(retry) && retry > 0 ? retry : 0,
      ...(typeof search.org === 'string' && HANDLE.test(search.org)
        ? { org: search.org }
        : {}),
    };
  },
  component: Limit,
});

function Limit(): ReactNode {
  const { which, retry, org } = Route.useSearch();
  const reached =
    which === 'organization'
      ? `${org ?? 'This organization'} has reached its transfer limit for the last 30 days.`
      : 'You have reached your transfer limit for the last 30 days.';
  const eases =
    retry > 0
      ? `Reading opens again in ${duration(retry)}, as the oldest days leave the window.`
      : 'Reading opens again as the oldest days leave the window.';
  return (
    <Page narrow>
      <div className="bar">
        <h1>Transfer limit</h1>
      </div>
      <Scroller>
        <div className="panel flex gap-3.5 p-5">
          <IconCaution size={24} color="var(--caution)" className="flex-none" />
          <div>
            <p className="mb-4 max-w-prose">{`${reached} ${eases}`}</p>
            <Link to="/settings/usage" className="btn btn-quiet">
              See your usage
            </Link>
          </div>
        </div>
      </Scroller>
    </Page>
  );
}
