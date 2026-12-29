import type { Grant, Scope } from '@thaddeus.run/authority';
import type { ReactNode } from 'react';

import { IconCheck } from './icons';

const SCOPES: readonly Scope[] = [
  'read',
  'edit',
  'execute',
  'review',
  'veto',
  'integrate',
];

// Members and service keys use the same path rules and independent scopes.
export function GrantEditor({
  allowVeto = false,
  repositories,
  grants,
  setGrants,
}: {
  allowVeto?: boolean;
  repositories: readonly string[];
  grants: readonly Grant[];
  setGrants: (next: Grant[]) => void;
}): ReactNode {
  const choices = allowVeto ? SCOPES : SCOPES.filter((s) => s !== 'veto');
  const grantFor = (repo: string): Grant | undefined =>
    grants.find((g) => g.repo === repo);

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
                <span className="pt-1.5 font-medium wrap-anywhere">{repo}</span>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {choices.map((scope) => {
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
  );
}
