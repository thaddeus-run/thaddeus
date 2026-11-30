import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

// The repository's name and its sections.
export function RepoHeader(props: {
  readonly org: string;
  readonly repo: string;
  readonly current: 'files' | 'changes' | 'settings';
}): ReactNode {
  const tab = (active: boolean): string =>
    active ? 'text-ink' : 'text-muted hover:text-ink';
  return (
    <div className="border-rule flex items-center gap-6 border-b px-6 py-3">
      <span>
        <Link to="/" className="text-muted hover:text-ink">
          {props.org}
        </Link>
        <span className="text-muted"> / </span>
        <span className="font-medium">{props.repo}</span>
      </span>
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
      <Link
        to="/$org/$repo/settings"
        params={{ org: props.org, repo: props.repo }}
        className={tab(props.current === 'settings')}
      >
        Settings
      </Link>
    </div>
  );
}
