import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import type { Grant } from '@thaddeus.run/authority';
import { type ReactNode, useState } from 'react';

import { GrantEditor } from '@/components/grant-editor';
import { PENDING, Spinner } from '@/components/loading';
import { OrgHeader } from '@/components/org-header';
import { Confirm, Page, Scroller } from '@/components/ui';
import { shortBytes } from '@/lib/bytes';
import { getAgents } from '@/server/fns';

export const Route = createFileRoute('/_app/$org/settings/agents')({
  head: () => ({ meta: [{ title: 'Agent access · ThadHub' }] }),
  validateSearch: ({ before }): { before?: number } =>
    typeof before === 'number' && Number.isSafeInteger(before)
      ? { before }
      : {},
  loaderDeps: ({ search }) => search,
  loader: ({ params, deps }) => getAgents({ data: { ...params, ...deps } }),
  ...PENDING,
  component: Agents,
});

type Access = Awaited<ReturnType<typeof getAgents>>;
type KeyGrant = Access['grants'][number];

function Agents(): ReactNode {
  const data = Route.useLoaderData();
  return <Console key={`${data.org}/${data.version}`} data={data} />;
}

// The grants on a session describe the credential as issued. Every use
// still needs the principal's current policy and workspace membership.
function Permissions({ grants }: { grants: readonly Grant[] }) {
  return grants.map((g, i) => (
    <div
      key={i}
      className="mt-1 flex flex-wrap items-center gap-1.5 text-[13px]"
    >
      <strong>{g.repo}</strong>
      {g.scopes.map((scope) => (
        <span className="tag" key={scope}>
          {scope}
        </span>
      ))}
      <code className="wrap-anywhere">{g.paths.join(', ')}</code>
      {g.except !== undefined && <span>except {g.except.join(', ')}</span>}
      {g.symbols !== undefined && (
        <span>
          Only {g.symbols.family} {g.symbols.version} symbols{' '}
          {g.symbols.ids.join(', ')}
        </span>
      )}
    </div>
  ));
}

const time = (ms: number) =>
  new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

function Console({ data }: { data: Access }): ReactNode {
  const {
    org,
    version,
    repositories,
    grants,
    sessions,
    revocations,
    budget,
    ttl,
    next,
  } = data;
  const router = useRouter();
  const [edit, setEdit] = useState<KeyGrant | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(
    change:
      | { action: 'revoke'; subject: string }
      | ({ action: 'grant' | 'edit' } & KeyGrant)
  ) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/orgs/${org}/agents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...change, version }),
      });
      if (!res.ok) {
        const body = await res.json<{ message?: string }>().catch(() => null);
        setError(body?.message ?? `Refused (${res.status}).`);
        return;
      }
      setEdit(null);
      setAsking(null);
      await router.invalidate();
    } catch {
      setError('Could not confirm the change. Refresh to check access.');
    } finally {
      setBusy(false);
    }
  }

  const revoke = (subject: string) => (
    <button
      type="button"
      className="lnk lnk-warn"
      disabled={busy}
      onClick={() => {
        setError(null);
        setAsking(subject);
      }}
    >
      Revoke
    </button>
  );
  return (
    <Page>
      <OrgHeader org={org} current="agents" />
      <div className="bar">
        <h1>Agent access</h1>
        <span className="flex-1" />
        <button
          type="button"
          className="btn btn-quiet"
          disabled={busy}
          onClick={() => void router.invalidate()}
        >
          Refresh
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            setError(null);
            setEdit({ kind: 'agent', subject: '', grants: [] });
          }}
        >
          Add key
        </button>
      </div>
      {error !== null && asking === null && (
        <p className="panel text-refuse px-4 py-3" role="alert">
          {error}
        </p>
      )}
      <Scroller>
        {edit !== null && (
          <form
            key={edit.subject}
            className="panel"
            onSubmit={(e) => {
              e.preventDefault();
              const fields = new FormData(e.currentTarget);
              const subject = fields.get('subject');
              if (typeof subject !== 'string') return;
              void send({
                action: edit.subject === '' ? 'grant' : 'edit',
                kind: fields.get('kind') === 'worker' ? 'worker' : 'agent',
                subject: subject.trim(),
                grants: edit.grants,
              });
            }}
          >
            <div className="border-rule flex flex-wrap items-center gap-2 border-b p-4">
              <select
                aria-label="Key type"
                name="kind"
                className="input w-auto"
                defaultValue={edit.kind}
              >
                <option value="agent">Agent</option>
                <option value="worker">Worker</option>
              </select>
              <input
                required
                name="subject"
                aria-label="Public key DID"
                placeholder="did:key:…"
                className="input min-w-48 flex-1 font-mono"
                defaultValue={edit.subject}
                readOnly={edit.subject !== ''}
              />
              <button
                type="button"
                disabled={busy}
                className="btn btn-quiet"
                onClick={() => {
                  setError(null);
                  setEdit(null);
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn"
                disabled={busy || edit.grants.length === 0}
              >
                {busy && <Spinner className="size-3" />}Save access
              </button>
            </div>
            <GrantEditor
              repositories={repositories}
              grants={edit.grants}
              setGrants={(gs) => setEdit({ ...edit, grants: gs })}
            />
            {edit.subject !== '' && (
              <p className="text-muted px-4 pb-3">
                Saving ends this key&apos;s existing sessions and cancels its
                pending and running checks. It also removes grants for withdrawn
                repositories.
              </p>
            )}
          </form>
        )}
        <div className="panel space-y-1 px-4 py-3 text-[13px]">
          <h2 className="font-semibold">Shared organization budgets</h2>
          <p>
            Storage {shortBytes(budget.storage.used)} of{' '}
            {shortBytes(budget.storage.limit)} · Transfer{' '}
            {shortBytes(budget.transfer.used)} of{' '}
            {shortBytes(budget.transfer.limit)} over 30 days · Up to{' '}
            {budget.outstanding} outstanding checks
          </p>
        </div>
        <h2 className="font-semibold">Keys in policy</h2>
        <p className="text-muted text-[13px]">
          Keys keep their grants until revoked. Credentials last{' '}
          {ttl.defaultMs / 60000} minutes by default, up to {ttl.maxMs / 60000}{' '}
          minutes.
        </p>
        <ul className="panel rows">
          {grants.length === 0 && <li>No agent or worker keys in policy.</li>}
          {grants.map((g) => (
            <li key={g.subject}>
              <div className="min-w-0 flex-1 wrap-anywhere">
                <span className="tag">{g.kind}</span> <code>{g.subject}</code>
                <Permissions grants={g.grants} />
              </div>
              <button
                type="button"
                className="lnk"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setEdit({
                    ...g,
                    grants: g.grants.filter((grant) =>
                      repositories.includes(grant.repo)
                    ),
                  });
                }}
              >
                Edit
              </button>
              {revoke(g.subject)}
            </li>
          ))}
        </ul>
        <h2 className="font-semibold">Unexpired credentials</h2>
        <p className="text-muted text-[13px]">
          Permissions at issue. Each request also needs the issuer&apos;s
          current access.
        </p>
        <ul className="panel rows">
          {sessions.length === 0 && <li>No unexpired credentials.</li>}
          {sessions.map((s) => (
            <li key={s.id}>
              <div className="min-w-0 flex-1 wrap-anywhere">
                <span className="tag">{s.kind}</span> <code>{s.subject}</code>
                {s.principal !== s.subject && (
                  <p className="text-muted text-[13px]">
                    Issued by <code>{s.principal}</code>
                  </p>
                )}
                <Permissions grants={s.grants} />
                <p className="text-muted mt-1 text-[13px]">
                  Expires {time(s.expiresAt)}
                </p>
              </div>
              {!s.protected && revoke(s.subject)}
            </li>
          ))}
        </ul>
        {next !== null && (
          <Link
            className="lnk"
            to="/$org/settings/agents"
            params={{ org }}
            search={{ before: next }}
          >
            Older credentials
          </Link>
        )}
        {revocations.length > 0 && (
          <>
            <h2 className="font-semibold">Recent revocations</h2>
            <ul className="panel rows">
              {revocations.map((r, i) => (
                <li key={i}>
                  <div className="min-w-0 wrap-anywhere">
                    <code>{r.subject}</code>
                    <p>
                      Revoked by <code>{r.actor}</code>
                    </p>
                    <p className="text-muted text-[13px]">{time(r.at)}</p>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </Scroller>
      <Confirm
        open={asking !== null}
        title="Revoke key access?"
        action="Revoke access"
        busy={busy}
        error={error}
        onCancel={() => {
          setAsking(null);
          setError(null);
        }}
        onConfirm={() =>
          asking !== null && void send({ action: 'revoke', subject: asking })
        }
      >
        <p className="wrap-anywhere">{asking}</p>
        <p>
          This removes the key from policy, ends all credentials issued to or
          through it and cancels their queued and running checks. Members can
          still delegate a new session.
        </p>
      </Confirm>
    </Page>
  );
}
