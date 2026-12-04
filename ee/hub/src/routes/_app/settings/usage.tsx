import { createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { BytesCell, Meter, utcDay } from '@/components/usage-meter';
import { getMyUsage } from '@/server/fns';

// The signed-in user's own transfer (spec section 7): one meter against
// their limit, which covers everything they transfer in every organization,
// and their bytes by organization and by key. Nobody else's numbers are on
// it.
export const Route = createFileRoute('/_app/settings/usage')({
  head: () => ({ meta: [{ title: 'Your usage · ThadHub' }] }),
  loader: () => getMyUsage(),
  component: MyUsagePage,
});

function MyUsagePage(): ReactNode {
  const { since, transfer, byOrganization, byKey } = Route.useLoaderData();
  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <h1 className="mb-2 text-lg">Your usage</h1>
      <p className="text-muted mb-8">
        {since === null
          ? 'No transfer counted yet. '
          : `Counted since ${utcDay(since)}. `}
        Transfer covers today and the 29 days before it, in UTC, across every
        organization.
      </p>
      <section className="mb-10 flex flex-col gap-4">
        <Meter
          name="Transfer"
          used={transfer.used}
          limit={transfer.limit}
          back={transfer.back}
        />
      </section>
      {byOrganization.length === 0 ? (
        <p className="text-muted">Nothing transferred in the last 30 days.</p>
      ) : (
        <>
          <MyTable
            label="Transfer by organization"
            first="Organization"
            rows={byOrganization}
          />
          <MyTable label="Transfer by key" first="Key" rows={byKey} />
        </>
      )}
    </main>
  );
}

// One of the two tables: a row per organization or per key, with what the
// user uploaded and downloaded through it.
function MyTable(props: {
  readonly label: string;
  readonly first: string;
  readonly rows: readonly {
    id: string;
    name: string;
    received: number;
    sent: number;
  }[];
}): ReactNode {
  return (
    <table aria-label={props.label} className="mb-10 w-full">
      <thead className="text-muted">
        <tr className="border-rule border-b">
          <th scope="col" className="py-2 text-left font-normal">
            {props.first}
          </th>
          <th scope="col" className="py-2 pl-3 text-right font-normal">
            Uploaded
          </th>
          <th scope="col" className="py-2 pl-3 text-right font-normal">
            Downloaded
          </th>
        </tr>
      </thead>
      <tbody className="divide-rule-soft divide-y">
        {props.rows.map((r) => (
          <tr key={r.id}>
            <th scope="row" className="py-2 text-left font-normal break-all">
              {r.name}
            </th>
            <BytesCell bytes={r.received} />
            <BytesCell bytes={r.sent} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}
