import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

// The repository's name and its sections. A visitor who is not signed in
// has no dashboard and no settings, so those two links are left out.
export function RepoHeader(props: {
  readonly org: string;
  readonly repo: string;
  readonly current: 'files' | 'changes' | 'settings';
  readonly public?: boolean;
  readonly visitor?: boolean;
}): ReactNode {
  const tab = (active: boolean): string =>
    active ? 'text-ink' : 'text-muted hover:text-ink';
  return (
    <div className="border-rule flex items-center gap-6 border-b px-6 py-3">
      <span>
        {props.visitor === true ? (
          <span className="text-muted">{props.org}</span>
        ) : (
          <Link to="/" className="text-muted hover:text-ink">
            {props.org}
          </Link>
        )}
        <span className="text-muted"> / </span>
        <span className="font-medium">{props.repo}</span>
      </span>
      {props.public === true && (
        <span
          className="border-rule text-muted border px-2"
          data-testid="public"
          title="Anyone can read this repository without signing in"
        >
          public
        </span>
      )}
      <Link
        to="/$org/$repo/tree/$"
        params={{ org: props.org, repo: props.repo, _splat: '' }}
        className={tab(props.current === 'files')}
      >
        Files
      </Link>
      <Link
        to="/$org/$repo/changes"
        params={{ org: props.org, repo: props.repo }}
        className={tab(props.current === 'changes')}
      >
        Changes
      </Link>
      {props.visitor !== true && (
        <Link
          to="/$org/$repo/settings"
          params={{ org: props.org, repo: props.repo }}
          className={tab(props.current === 'settings')}
        >
          Settings
        </Link>
      )}
    </div>
  );
}
