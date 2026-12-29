import { createFileRoute, useRouter } from '@tanstack/react-router';
import type { Grant, Scope } from '@thaddeus.run/authority';
import { type FormEvent, type ReactNode, useState } from 'react';

import { IconCheck } from '@/components/icons';
import { PENDING, Spinner } from '@/components/loading';
import { AnimatePresence, m } from '@/components/motion';
import { OrgHeader } from '@/components/org-header';
import { Confirm, Page } from '@/components/ui';
import { getMembers } from '@/server/fns';

const SCOPES: readonly Scope[] = [
  'read',
  'edit',
  'execute',
  'review',
  'veto',
  'integrate',
];

export const Route = createFileRoute('/_app/$org/settings/members')({
  // A title from params here makes TanStack's loader types circular.
  head: () => ({ meta: [{ title: 'Members · ThadHub' }] }),
  loader: async ({ params }) => getMembers({ data: params.org }),
  ...PENDING,
  component: Members,
});

type Member = Awaited<ReturnType<typeof getMembers>>['members'][number];

// What the page shows for one member while it differs from what the hub
// holds: nothing is sent until Save.
interface Draft {
  readonly admin: boolean;
  readonly grants: Grant[];
}

// A list of patterns the way the hub stores one: each once, in order.
const patterns = (list: readonly string[] | undefined): string[] =>
  [...new Set(list ?? [])].sort();

// Grants as one string that says what they allow, not how they are written
// down: the hub returns them in its own order of repositories, scopes and
// patterns, and drops a pattern given twice.
const stored = (list: readonly Grant[]): string =>
  JSON.stringify(
    list
      .map((g) => [
        g.repo,
        [...g.scopes].sort(),
        patterns(g.paths),
        patterns(g.except),
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  );

// Whether a draft says something the hub does not hold yet.
const differs = (member: Member, draft: Draft | undefined): boolean =>
  draft !== undefined &&
  (draft.admin !== member.admin ||
    stored(draft.grants) !== stored(member.grants));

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

// The page of one organization. Going from one organization's members to
// another's keeps this route, so the page under it is keyed by the
// organization: what was chosen and changed in one must never be shown, or
// saved, in the other.
function Members(): ReactNode {
  const { org } = Route.useLoaderData();
  return <MembersOf key={org} />;
}

function MembersOf(): ReactNode {
  const { org, members, repositories } = Route.useLoaderData();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [adding, setAdding] = useState(false);
  // The member whose grants the page shows, by email: the one chosen in the
  // list, or the first while none is, or when the chosen one is gone.
  const [chosen, setChosen] = useState<string | null>(null);
  const open = members.find((m) => m.email === chosen) ?? members[0];
  // Each member's unsaved changes, by user id. They live here, not in the
  // pane, so looking at another member does not throw them away.
  const [drafts, setDrafts] = useState<Readonly<Record<string, Draft>>>({});
  const setDraft = (userId: string, draft: Draft | undefined): void =>
    setDrafts(({ [userId]: _before, ...rest }) =>
      draft === undefined ? rest : { ...rest, [userId]: draft }
    );

  async function add(event: FormEvent): Promise<void> {
    event.preventDefault();
    setAdding(true);
    try {
      const refused = await save(org, { email, admin: false, grants: [] });
      setError(refused);
      if (refused === null) {
        // Opens the person just added, whose grants are the next thing to
        // set. The hub stores the address trimmed and in lower case.
        setChosen(email.trim().toLowerCase());
        setEmail('');
        await router.invalidate();
      }
    } finally {
      setAdding(false);
    }
  }

  // The members a save is on its way for, by user id. It is the page's,
  // not the pane's: a pane is made anew when the reader looks at another
  // member and comes back, and a second save for the same member, sent
  // while the first is still out, could land first and then be overwritten.
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const markSaving = (userId: string, on: boolean): void =>
    setSaving((now) => {
      const next = new Set(now);
      if (on) next.add(userId);
      else next.delete(userId);
      return next;
    });
  // The member the page is asking about, and whether their removal is on
  // its way.
  const [asking, setAsking] = useState<Member | null>(null);
  const [removing, setRemoving] = useState(false);
  async function remove(member: Member): Promise<void> {
    setRemoving(true);
    try {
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
      if (res.ok) setDraft(member.userId, undefined);
    } finally {
      setRemoving(false);
      // Closes the question this removal answered, and no other one.
      setAsking((now) => (now?.userId === member.userId ? null : now));
    }
  }

  return (
    <Page>
      <OrgHeader org={org} current="members" />
      <form onSubmit={(e) => void add(e)} className="bar">
        <div className="flex items-baseline gap-x-2.5">
          <h1>Members</h1>
          <span className="text-muted">
            {`${members.length} ${members.length === 1 ? 'person' : 'people'}`}
          </span>
        </div>
        <span className="flex-1" />
        <input
          type="email"
          required
          placeholder="email of the person to add"
          aria-label="Email of the person to add"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="input h-8 max-w-72"
        />
        <button type="submit" className="btn btn-quiet" disabled={adding}>
          {adding && <Spinner className="size-3.5" />}
          Add member
        </button>
      </form>
      {error !== null && (
        <p className="panel text-refuse px-4 py-3" role="alert">
          {error}
        </p>
      )}
      <div className="flex min-h-0 flex-1 gap-2 max-md:flex-col">
        <aside className="panel max-h-full shrink-0 self-start overflow-y-auto p-2 max-md:max-h-52 max-md:self-stretch md:w-80">
          <ul className="flex flex-col gap-0.5">
            {members.map((m) => (
              <li key={m.userId}>
                <button
                  type="button"
                  onClick={() => setChosen(m.email)}
                  aria-current={m.email === open?.email ? 'true' : undefined}
                  className="hover:bg-fill aria-[current=true]:bg-fill flex w-full items-center gap-2.5 rounded-lg p-2 text-left"
                >
                  <span
                    className="avatar size-7 text-[13px]"
                    aria-hidden="true"
                  >
                    {m.email.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      {m.email}
                    </span>
                    <span className="text-muted block text-[12.5px]">
                      {`${m.grants.length} of ${repositories.length} ${repositories.length === 1 ? 'repository' : 'repositories'}`}
                    </span>
                  </span>
                  {differs(m, drafts[m.userId]) && (
                    <span className="tag tag-accent">unsaved</span>
                  )}
                  {m.admin && <span className="tag">admin</span>}
                </button>
              </li>
            ))}
          </ul>
        </aside>
        {open !== undefined && (
          <MemberGrants
            key={open.userId}
            org={org}
            member={open}
            repositories={repositories}
            draft={drafts[open.userId]}
            onDraft={(draft) => setDraft(open.userId, draft)}
            saving={saving.has(open.userId)}
            onSaving={(on) => markSaving(open.userId, on)}
            onSaved={async (refused, sent) => {
              setError(refused);
              await router.invalidate();
              // What was saved is what the hub holds now, so the draft is
              // done, unless it changed again while the save was on its
              // way. A refused save keeps it, to correct and send again.
              if (refused === null) {
                setDrafts(({ [open.userId]: now, ...rest }) =>
                  now === undefined || now === sent
                    ? rest
                    : { ...rest, [open.userId]: now }
                );
              }
            }}
            onRemove={() => setAsking(open)}
          />
        )}
      </div>
      <Confirm
        open={asking !== null}
        title={`Remove ${asking?.email ?? 'this member'}?`}
        action="Remove member"
        busy={removing}
        onConfirm={() => asking !== null && void remove(asking)}
        onCancel={() => setAsking(null)}
      >
        <p>
          They leave the organization and lose every grant in it, at once. To
          bring them back, add them again and set their grants again.
        </p>
      </Confirm>
    </Page>
  );
}

// One member's settings: whether they are an admin, and what they may do on
// which paths of each repository. Nothing is sent until Save, and the bar
// says so while what is shown differs from what is stored. The changes
// themselves are the page's (`draft`), so they outlast this pane.
function MemberGrants(props: {
  readonly org: string;
  readonly member: Member;
  readonly repositories: readonly string[];
  readonly draft: Draft | undefined;
  readonly onDraft: (draft: Draft) => void;
  // Whether a save for this member is on its way, and how to say so.
  readonly saving: boolean;
  readonly onSaving: (on: boolean) => void;
  // `sent` is the draft the save carried, to tell it from a later one.
  readonly onSaved: (
    refused: string | null,
    sent: Draft | undefined
  ) => Promise<void>;
  readonly onRemove: () => void;
}): ReactNode {
  const { member, repositories } = props;
  const admin = props.draft?.admin ?? member.admin;
  const grants = props.draft?.grants ?? member.grants;
  const setAdmin = (next: boolean): void =>
    props.onDraft({ admin: next, grants });
  const setGrants = (next: Grant[]): void =>
    props.onDraft({ admin, grants: next });
  const { saving } = props;
  const setSaving = props.onSaving;
  const grantFor = (repo: string): Grant | undefined =>
    grants.find((g) => g.repo === repo);
  const unsaved = differs(member, props.draft);

  function toggle(repo: string, scope: Scope): void {
    const current = grantFor(repo);
    const scopes =
      current?.scopes.includes(scope) === true
        ? current.scopes.filter((s) => s !== scope)
        : [...(current?.scopes ?? []), scope];
    const rest = grants.filter((g) => g.repo !== repo);
    // The grant keeps its paths and what it leaves out; only an unticked
    // last scope drops it.
    setGrants(
      scopes.length === 0
        ? rest
        : [
            ...rest,
            { ...current, repo, scopes, paths: current?.paths ?? ['**'] },
          ]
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
    <section
      className="panel flex max-h-full min-h-0 max-w-[62rem] min-w-0 flex-1 flex-col self-start overflow-hidden max-md:self-stretch"
      aria-label={member.email}
    >
      <div className="border-rule flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2">
        <span className="avatar size-7 text-[13px]" aria-hidden="true">
          {member.email.slice(0, 1).toUpperCase()}
        </span>
        <span className="min-w-0 truncate font-medium">{member.email}</span>
        <span className="flex-1" />
        <AnimatePresence initial={false}>
          {unsaved && (
            <m.span
              className="text-muted text-[13px]"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
            >
              Unsaved changes
            </m.span>
          )}
        </AnimatePresence>
        <label className="flex cursor-pointer items-center gap-2">
          admin
          <input
            type="checkbox"
            className="sr-only"
            checked={admin}
            onChange={(e) => setAdmin(e.target.checked)}
          />
          <span className="switch" />
        </label>
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            setSaving(true);
            const sent = props.draft;
            void save(props.org, { email: member.email, admin, grants })
              .then((refused) => props.onSaved(refused, sent))
              .finally(() => setSaving(false));
          }}
          // Save is the one thing to do once something changed, and a
          // quiet button until then.
          className={unsaved ? 'btn btn-sm' : 'btn btn-quiet btn-sm'}
        >
          {saving && <Spinner className="size-3" />}
          Save
        </button>
        <button type="button" onClick={props.onRemove} className="lnk lnk-warn">
          Remove
        </button>
      </div>
      <div className="min-h-0 overflow-y-auto">
        {repositories.length === 0 ? (
          <p className="text-muted p-4">No repositories to grant yet.</p>
        ) : (
          <>
            <div className="text-muted border-rule hidden grid-cols-[9rem_minmax(0,1fr)_11rem_11rem] gap-3 border-b px-4 py-2.5 text-[12.5px] font-medium lg:grid">
              <span>Repository</span>
              <span>May</span>
              <span>On these paths</span>
              <span>Except</span>
            </div>
            {repositories.map((repo) => {
              const grant = grantFor(repo);
              return (
                <div
                  key={repo}
                  className="border-rule grid items-start gap-3 border-b px-4 py-3 last:border-b-0 lg:grid-cols-[9rem_minmax(0,1fr)_11rem_11rem]"
                >
                  <span className="pt-1.5 font-medium wrap-anywhere">
                    {repo}
                  </span>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {SCOPES.map((scope) => {
                      const on = grant?.scopes.includes(scope) ?? false;
                      return (
                        <label key={scope} className="chip">
                          <input
                            type="checkbox"
                            className="sr-only"
                            checked={on}
                            onChange={() => toggle(repo, scope)}
                          />
                          {on && <IconCheck size={12} />}
                          {scope}
                        </label>
                      );
                    })}
                  </div>
                  {/* Both fields hold what was typed, not what the page
                      knows. Unticking a grant's last scope drops the grant,
                      and ticking one again makes a new grant over
                      everything; the key makes the fields new then too, so
                      they show what Save will send. The two are siblings,
                      so each needs keys of its own. */}
                  <textarea
                    key={grant === undefined ? 'no-paths' : 'paths'}
                    aria-label={`paths in ${repo}`}
                    disabled={grant === undefined}
                    rows={Math.max(1, grant?.paths.length ?? 1)}
                    defaultValue={(grant?.paths ?? ['**']).join('\n')}
                    onBlur={(e) => setPaths(repo, e.target.value)}
                    className="input"
                  />
                  <textarea
                    key={grant === undefined ? 'no-except' : 'except'}
                    aria-label={`paths left out in ${repo}`}
                    title="Paths this member may not use, one per line: a file, or a folder as dir/**"
                    placeholder="nothing"
                    disabled={grant === undefined}
                    rows={Math.max(1, grant?.except?.length ?? 1)}
                    defaultValue={(grant?.except ?? []).join('\n')}
                    onBlur={(e) => setExcept(repo, e.target.value)}
                    className="input"
                  />
                </div>
              );
            })}
            <p className="text-muted border-rule border-t px-4 py-3 text-[13px]">
              One path per line: <code className="font-mono">**</code> for
              everything, a folder as <code className="font-mono">dir/**</code>,
              or one file. An exception wins over every read grant on that
              repository.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
