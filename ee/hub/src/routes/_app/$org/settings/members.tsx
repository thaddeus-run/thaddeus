import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import type { Grant, Scope } from '@thaddeus.run/authority';
import { type FormEvent, type ReactNode, useState } from 'react';

import { getMembers } from '@/server/fns';

const SCOPES: readonly Scope[] = [
  'read',
  'edit',
  'execute',
  'review',
  'integrate',
];

export const Route = createFileRoute('/_app/$org/settings/members')({
  // A title from params here makes TanStack's loader types circular.
  head: () => ({ meta: [{ title: 'Members · ThadHub' }] }),
  loader: async ({ params }) => getMembers({ data: params.org }),
  component: Members,
});

type Member = Awaited<ReturnType<typeof getMembers>>['members'][number];

// Posts one member's settings and reloads the page's data.
async function save(
  org: string,
  body: { email: string; admin: boolean; grants: Grant[] }
): Promise<string | null> {
  const res = await fetch(`/api/orgs/${org}/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return null;
  const out = (await res.json().catch(() => ({}))) as { message?: string };
  return out.message ?? `Refused (${res.status}).`;
}

function Members(): ReactNode {
  const { org, members, repositories } = Route.useLoaderData();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');

  async function add(event: FormEvent): Promise<void> {
    event.preventDefault();
    const refused = await save(org, { email, admin: false, grants: [] });
    setError(refused);
    if (refused === null) {
      setEmail('');
      await router.invalidate();
    }
  }

  async function remove(member: Member): Promise<void> {
    const res = await fetch(
      `/api/orgs/${org}/members/${member.userId}/remove`,
      { method: 'POST' }
    );
    setError(
      res.ok
        ? null
        : (((await res.json().catch(() => ({}))) as { message?: string })
            .message ?? 'Refused.')
    );
    await router.invalidate();
  }

  return (
    <main className="mx-auto max-w-4xl px-6 py-10">
      <div className="mb-6 flex items-baseline justify-between">
        <h1 className="text-lg">Members of {org}</h1>
        <nav className="flex gap-4">
          <Link
            to="/$org/settings/general"
            params={{ org }}
            className="text-muted hover:text-ink"
          >
            Settings
          </Link>
          <Link
            to="/$org/settings/usage"
            params={{ org }}
            className="text-muted hover:text-ink"
          >
            Usage
          </Link>
        </nav>
      </div>
      {error !== null && <p className="text-refuse mb-4">{error}</p>}
      <ul className="mb-10 flex flex-col gap-4">
        {members.map((m) => (
          <MemberRow
            key={m.userId}
            org={org}
            member={m}
            repositories={repositories}
            onSaved={async (refused) => {
              setError(refused);
              await router.invalidate();
            }}
            onRemove={() => void remove(m)}
          />
        ))}
      </ul>
      <form onSubmit={(e) => void add(e)} className="flex gap-3">
        <input
          type="email"
          required
          placeholder="email of the person to add"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="border-rule bg-surface focus:border-accent flex-1 border px-3 py-2 outline-none"
        />
        <button
          type="submit"
          className="border-ink bg-ink text-paper border px-4 py-2"
        >
          Add member
        </button>
      </form>
    </main>
  );
}

function MemberRow(props: {
  readonly org: string;
  readonly member: Member;
  readonly repositories: readonly string[];
  readonly onSaved: (refused: string | null) => Promise<void>;
  readonly onRemove: () => void;
}): ReactNode {
  const { member, repositories } = props;
  const [admin, setAdmin] = useState(member.admin);
  const [grants, setGrants] = useState<Grant[]>(member.grants);

  const grantFor = (repo: string): Grant | undefined =>
    grants.find((g) => g.repo === repo);
  function toggle(repo: string, scope: Scope): void {
    const current = grantFor(repo);
    const scopes =
      current?.scopes.includes(scope) === true
        ? current.scopes.filter((s) => s !== scope)
        : [...(current?.scopes ?? []), scope];
    const rest = grants.filter((g) => g.repo !== repo);
    setGrants(
      scopes.length === 0
        ? rest
        : [...rest, { repo, scopes, paths: current?.paths ?? ['**'] }]
    );
  }
  // One pattern per line, so a path with spaces or commas stays whole. A
  // blank field stays blank, and saving it is refused: it never turns into
  // `**`, which would widen the grant to every path.
  function setPaths(repo: string, text: string): void {
    const current = grantFor(repo);
    if (current === undefined) return;
    const paths = text
      .split(/\r?\n/)
      .map((p) => p.trim())
      .filter((p) => p !== '');
    setGrants([
      ...grants.filter((g) => g.repo !== repo),
      { ...current, paths },
    ]);
  }

  // The patterns a grant leaves out, one per line. A blank field means
  // none, so the grant carries no `except` at all.
  function setExcept(repo: string, text: string): void {
    const current = grantFor(repo);
    if (current === undefined) return;
    const except = text
      .split(/\r?\n/)
      .map((p) => p.trim())
      .filter((p) => p !== '');
    const { except: _before, ...rest } = current;
    setGrants([
      ...grants.filter((g) => g.repo !== repo),
      except.length === 0 ? rest : { ...rest, except },
    ]);
  }

  return (
    <li className="border-rule bg-surface border p-4">
      <div className="mb-3 flex items-center gap-4">
        <span className="flex-1">{member.email}</span>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={admin}
            onChange={(e) => setAdmin(e.target.checked)}
          />
          admin
        </label>
        <button
          type="button"
          onClick={() =>
            void save(props.org, { email: member.email, admin, grants }).then(
              props.onSaved
            )
          }
          className="border-rule hover:border-ink border px-3 py-1"
        >
          Save
        </button>
        <button
          type="button"
          onClick={props.onRemove}
          className="text-muted hover:text-refuse"
        >
          Remove
        </button>
      </div>
      {repositories.length === 0 && (
        <p className="text-muted">No repositories to grant yet.</p>
      )}
      {repositories.map((repo) => {
        const grant = grantFor(repo);
        return (
          <div
            key={repo}
            className="border-rule-soft flex flex-wrap items-center gap-3 border-t py-2"
          >
            <span className="w-40">{repo}</span>
            {SCOPES.map((scope) => (
              <label key={scope} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={grant?.scopes.includes(scope) ?? false}
                  onChange={() => toggle(repo, scope)}
                />
                {scope}
              </label>
            ))}
            <textarea
              aria-label={`paths in ${repo}`}
              disabled={grant === undefined}
              rows={Math.max(1, grant?.paths.length ?? 1)}
              defaultValue={(grant?.paths ?? ['**']).join('\n')}
              onBlur={(e) => setPaths(repo, e.target.value)}
              className="border-rule bg-paper min-w-40 flex-1 border px-2 py-1 disabled:opacity-50"
            />
            <span className="text-muted">except</span>
            <textarea
              aria-label={`paths left out in ${repo}`}
              title="Paths this member may not use, one per line: a file, or a folder as dir/**"
              placeholder="nothing"
              disabled={grant === undefined}
              rows={Math.max(1, grant?.except?.length ?? 1)}
              defaultValue={(grant?.except ?? []).join('\n')}
              onBlur={(e) => setExcept(repo, e.target.value)}
              className="border-rule bg-paper min-w-40 flex-1 border px-2 py-1 disabled:opacity-50"
            />
          </div>
        );
      })}
    </li>
  );
}
