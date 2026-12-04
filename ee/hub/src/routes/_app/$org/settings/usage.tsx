import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { Hint } from '@/components/hint';
import {
  BytesCell,
  Meter,
  UsageColumns,
  utcDay,
} from '@/components/usage-meter';
import { getOrgUsage } from '@/server/fns';
import type { KeyKind, PayerRow, StorageRow } from '@/server/usage-pages';

// An organization's usage, for its admins (spec section 7): storage per
// repository against the storage limit, transfer per member against the
// transfer limit, and requests per kind. Anyone else gets the shared 404.
export const Route = createFileRoute('/_app/$org/settings/usage')({
  head: () => ({ meta: [{ title: 'Usage · ThadHub' }] }),
  loader: ({ params }) => getOrgUsage({ data: params.org }),
  component: OrgUsagePage,
});

// What each route group counts: its name, and what its "?" says.
const GROUPS: Record<string, { name: string; hint: string }> = {
  read: {
    name: 'Repository pages',
    hint: 'Opening a repository: its files, versions, changes and the why of each change.',
  },
  raw: {
    name: 'Raw files',
    hint: 'Whole files sent as they are stored. The file page loads large files this way, and so does a script.',
  },
  migrate: {
    name: 'Migration steps',
    hint: 'Each step of moving a repository into ThadHub with thaddeus hub migrate.',
  },
  machine: {
    name: 'Machine requests',
    hint: 'The CLI or an agent on a linked machine finding this organization, or asking for a credential to work in it.',
  },
  manage: {
    name: 'Settings',
    hint: "Opening or changing this organization's settings, members and usage pages.",
  },
};

// What the "?" of a storage row that is not a repository says.
const STORAGE_HINTS: Partial<Record<StorageRow['kind'], string>> = {
  organization:
    "The organization's own records, such as its audit records and policy versions. They belong to no repository.",
  removed: 'Records of a repository that no longer exists, still stored.',
};

// What the "?" of a payer row that is not a member says.
const PAYER_HINTS: Partial<Record<PayerRow['kind'], string>> = {
  removed:
    'Someone who is no longer a member. What they transferred counts until it leaves the 30-day window.',
  public:
    "Reads of this organization's public repositories by anyone outside it. They count against none of its limits.",
  other:
    "Keys that belong to no member, such as the organization's worker keys.",
};

// What the "?" of a member's key row says. A key of no user has none: the
// row above it says what it is.
const KEY_HINTS: Partial<Record<KeyKind, string>> = {
  browser:
    'What this member transferred while signed in to ThadHub in a browser.',
  machine:
    'What the CLI or an agent transferred with the key this member linked on this machine, under the name it was linked with.',
  removed: 'Keys this member has unlinked since.',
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
        <table
          aria-label="Storage by repository"
          className="w-full table-fixed"
        >
          <UsageColumns />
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
                  className={`relative py-2 text-left font-normal wrap-anywhere ${r.kind === 'repository' ? '' : 'text-muted'}`}
                >
                  {r.name}
                  {r.withdrawn && (
                    <>
                      {' '}
                      <span className="text-muted">withdrawn</span>
                    </>
                  )}
                  {STORAGE_HINTS[r.kind] !== undefined && (
                    <Hint name={r.name} text={STORAGE_HINTS[r.kind] ?? ''} />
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
        <table aria-label="Transfer by member" className="w-full table-fixed">
          <UsageColumns />
          <thead className="text-muted">
            <tr className="border-rule border-b">
              <th scope="col" className="relative py-2 text-left font-normal">
                Member or key
                <Hint
                  name="Member or key"
                  text="Each member's transfer, then the same bytes split by the key they came through: the browser, or each machine the member linked."
                />
              </th>
              <th scope="col" className="py-2 pl-3 text-right font-normal">
                Uploaded
              </th>
              <th scope="col" className="py-2 pl-3 text-right font-normal">
                Downloaded
              </th>
            </tr>
          </thead>
          {/* One body per payer: their row, then their keys under it, each
              key marked as a branch of the row above. A rule runs between
              payers, as between the rows of the other tables, and not
              between a payer and their keys. */}
          {transfer.rows.map((r, at) => (
            <tbody
              key={r.id}
              className={at === 0 ? '' : 'border-rule-soft border-t'}
            >
              <tr>
                <th
                  scope="row"
                  className={`relative py-2 text-left font-normal wrap-anywhere ${r.kind === 'member' ? '' : 'text-muted'}`}
                >
                  {r.name}
                  {PAYER_HINTS[r.kind] !== undefined && (
                    <Hint name={r.name} text={PAYER_HINTS[r.kind] ?? ''} />
                  )}
                </th>
                <BytesCell bytes={r.received} />
                <BytesCell bytes={r.sent} />
              </tr>
              {r.keys.map((k, i) => (
                // By position: two keys may share a name, and a row carries
                // nothing else that tells them apart.
                <tr key={`${i} ${k.name}`} className="text-muted">
                  <td className="relative py-2 pl-2 wrap-anywhere before:mr-2 before:content-['└']">
                    {k.name}
                    {KEY_HINTS[k.kind] !== undefined && (
                      <Hint name={k.name} text={KEY_HINTS[k.kind] ?? ''} />
                    )}
                  </td>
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
        <h2 className="text-lg">Requests</h2>
        <table aria-label="Requests by kind" className="w-full table-fixed">
          <UsageColumns />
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
                <th scope="row" className="relative py-2 text-left font-normal">
                  {GROUPS[g.group]?.name ?? g.group}
                  {GROUPS[g.group] !== undefined && (
                    <Hint
                      name={GROUPS[g.group]?.name ?? g.group}
                      text={GROUPS[g.group]?.hint ?? ''}
                    />
                  )}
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
