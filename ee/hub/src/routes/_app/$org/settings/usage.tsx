import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { BytesCell, Meter, utcDay } from '@/components/usage-meter';
import { getOrgUsage } from '@/server/fns';

// An organization's usage, for its admins (spec section 7): storage per
// repository against the storage limit, transfer per member against the
// transfer limit, and requests per kind. Anyone else gets the shared 404.
export const Route = createFileRoute('/_app/$org/settings/usage')({
  head: () => ({ meta: [{ title: 'Usage · ThadHub' }] }),
  loader: ({ params }) => getOrgUsage({ data: params.org }),
  component: OrgUsagePage,
});

// What each route group counts, in plain words.
const GROUP_NAMES: Record<string, string> = {
  read: 'Repository pages',
  raw: 'Raw files',
  migrate: 'Migration steps',
  machine: 'Machine requests',
  manage: 'Settings',
};

function OrgUsagePage(): ReactNode {
  const { org, since, storage, transfer, requests } = Route.useLoaderData();
  const nearCeiling = storage.ceiling.used >= storage.ceiling.limit * 0.75;
  return (
    <main className="mx-auto max-w-4xl px-6 py-10">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <h1 className="text-lg">Usage of {org}</h1>
        <nav className="flex gap-4">
          <Link
            to="/$org/settings/general"
            params={{ org }}
            className="text-muted hover:text-ink"
          >
            Settings
          </Link>
          <Link
            to="/$org/settings/members"
            params={{ org }}
            className="text-muted hover:text-ink"
          >
            Members
          </Link>
        </nav>
      </div>
      <p className="text-muted mb-8">
        {since === null
          ? 'No transfer counted yet. '
          : `Counted since ${utcDay(since)}. `}
        Transfer covers today and the 29 days before it, in UTC.
      </p>
      {!storage.sized && (
        <p className="border-rule bg-surface mb-6 border px-4 py-3">
          Storage is still being counted. Until it is done, the numbers below
          are lower than what is stored, and migrations wait.
        </p>
      )}

      <section className="mb-10 flex flex-col gap-4">
        <Meter name="Storage" used={storage.used} limit={storage.limit} />
        {nearCeiling && (
          <p className="text-refuse">
            This organization is close to the most ThadHub can store for one
            organization. Migrations stop there, whatever the limit.
          </p>
        )}
        <table aria-label="Storage by repository" className="w-full">
          <thead className="text-muted">
            <tr className="border-rule border-b">
              <th scope="col" className="py-2 text-left font-normal">
                Repository
              </th>
              <th scope="col" className="py-2 pl-3 text-right font-normal">
                Stored
              </th>
              <th scope="col" className="py-2 pl-3 text-right font-normal">
                Records
              </th>
            </tr>
          </thead>
          <tbody className="divide-rule-soft divide-y">
            {storage.rows.map((r) => (
              <tr key={r.id}>
                <th
                  scope="row"
                  className={`py-2 text-left font-normal break-all ${r.kind === 'repository' ? '' : 'text-muted'}`}
                >
                  {r.name}
                  {r.withdrawn && (
                    <>
                      {' '}
                      <span className="text-muted">withdrawn</span>
                    </>
                  )}
                </th>
                <BytesCell bytes={r.bytes} />
                <td className="py-2 pl-3 text-right">{r.records}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {storage.rows.length === 0 && (
          <p className="text-muted">Nothing is stored yet.</p>
        )}
      </section>

      <section className="mb-10 flex flex-col gap-4">
        <Meter
          name="Transfer"
          used={transfer.used}
          limit={transfer.limit}
          back={transfer.back}
        />
        <table aria-label="Transfer by member" className="w-full">
          <thead className="text-muted">
            <tr className="border-rule border-b">
              <th scope="col" className="py-2 text-left font-normal">
                Member or key
              </th>
              <th scope="col" className="py-2 pl-3 text-right font-normal">
                Uploaded
              </th>
              <th scope="col" className="py-2 pl-3 text-right font-normal">
                Downloaded
              </th>
            </tr>
          </thead>
          {transfer.rows.map((r) => (
            <tbody key={r.id} className="border-rule-soft border-b">
              <tr>
                <th
                  scope="row"
                  className={`py-2 text-left font-normal break-all ${r.kind === 'member' ? '' : 'text-muted'}`}
                >
                  {r.name}
                </th>
                <BytesCell bytes={r.received} />
                <BytesCell bytes={r.sent} />
              </tr>
              {r.keys.map((k, i) => (
                // By position: two keys may share a name, and a row carries
                // nothing else that tells them apart.
                <tr key={`${i} ${k.name}`} className="text-muted">
                  <td className="py-1 pl-4 break-all">{k.name}</td>
                  <BytesCell bytes={k.received} />
                  <BytesCell bytes={k.sent} />
                </tr>
              ))}
            </tbody>
          ))}
        </table>
        {transfer.rows.some((r) => r.kind === 'public') && (
          <p className="text-muted">
            Public reads are reads of a public repository by anyone outside the
            organization. They count against no limit of the organization.
          </p>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2>Requests</h2>
        <table aria-label="Requests by kind" className="w-full">
          <thead className="text-muted">
            <tr className="border-rule border-b">
              <th scope="col" className="py-2 text-left font-normal">
                Kind
              </th>
              <th scope="col" className="py-2 pl-3 text-right font-normal">
                Requests
              </th>
              <th scope="col" className="py-2 pl-3 text-right font-normal">
                Transfer
              </th>
            </tr>
          </thead>
          <tbody className="divide-rule-soft divide-y">
            {requests.map((g) => (
              <tr key={g.group}>
                <th scope="row" className="py-2 text-left font-normal">
                  {GROUP_NAMES[g.group] ?? g.group}
                </th>
                <td className="py-2 pl-3 text-right">{g.requests}</td>
                <BytesCell bytes={g.received + g.sent} />
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
