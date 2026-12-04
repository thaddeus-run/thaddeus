import { createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { Hint } from '@/components/hint';
import {
  BytesCell,
  Meter,
  UsageColumns,
  utcDay,
} from '@/components/usage-meter';
import { getMyUsage } from '@/server/fns';
import type { MyRow } from '@/server/usage-pages';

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
          <MyTable
            label="Transfer by key"
            first="Key"
            hint="Where your transfer came from: the browser, or each machine you linked with thaddeus hub login. The same bytes as the table above, split by key instead of by organization."
            rows={byKey}
          />
        </>
      )}
    </main>
  );
}

// What the "?" of a row says. An organization the user belongs to needs
// none: it is named by its handle.
const ROW_HINTS: Partial<Record<MyRow['kind'], string>> = {
  another:
    'Organizations you are not a member of, such as one whose public repository you read.',
  browser: 'What you transferred while signed in to ThadHub in a browser.',
  machine:
    'What the CLI or an agent transferred with the key you linked on this machine, under the name it was linked with.',
  removed: 'Keys you have unlinked since.',
};

// One of the two tables: a row per organization or per key, with what the
// user uploaded and downloaded through it. Both share their columns, so
// their numbers line up.
function MyTable(props: {
  readonly label: string;
  readonly first: string;
  readonly hint?: string;
  readonly rows: readonly MyRow[];
}): ReactNode {
  return (
    <table aria-label={props.label} className="mb-10 w-full table-fixed">
      <UsageColumns />
      <thead className="text-muted">
        <tr className="border-rule border-b">
          <th scope="col" className="relative py-2 text-left font-normal">
            {props.first}
            {props.hint !== undefined && (
              <Hint name={props.first} text={props.hint} />
            )}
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
            <th
              scope="row"
              className="relative py-2 text-left font-normal wrap-anywhere"
            >
              {r.name}
              {ROW_HINTS[r.kind] !== undefined && (
                <Hint name={r.name} text={ROW_HINTS[r.kind] ?? ''} />
              )}
            </th>
            <BytesCell bytes={r.received} />
            <BytesCell bytes={r.sent} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}
