import { createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { Hint } from '@/components/hint';
import { PENDING } from '@/components/loading';
import { Page, Scroller } from '@/components/ui';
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
  ...PENDING,
  component: MyUsagePage,
});

function MyUsagePage(): ReactNode {
  const { since, transfer, byOrganization, byKey } = Route.useLoaderData();
  return (
    <Page narrow>
      <div className="bar">
        <h1>Your usage</h1>
        <p className="text-muted">
          {since === null
            ? 'No transfer counted yet. '
            : `Counted since ${utcDay(since)}. `}
          Transfer covers today and the 29 days before it, in UTC, across every
          organization.
        </p>
      </div>
      <Scroller>
        <Meter
          name="Transfer"
          used={transfer.used}
          limit={transfer.limit}
          back={transfer.back}
        />
        {byOrganization.length === 0 ? (
          <p className="text-muted px-4">
            Nothing transferred in the last 30 days.
          </p>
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
      </Scroller>
    </Page>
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
    <table aria-label={props.label} className="panel tbl table-fixed">
      <UsageColumns />
      <thead>
        <tr>
          <th scope="col" className="relative">
            {props.first}
            {props.hint !== undefined && (
              <Hint name={props.first} text={props.hint} />
            )}
          </th>
          <th scope="col" className="text-right">
            Uploaded
          </th>
          <th scope="col" className="text-right">
            Downloaded
          </th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r) => (
          <tr key={r.id}>
            <th scope="row" className="relative wrap-anywhere">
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
