import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { IconPublic } from './icons';
import { GLIDE, m } from './motion';

// The raised panel behind the open section of a `seg` track. One element per
// track (`id`), so it glides from the section the reader left to the next.
export function SegHere(props: { readonly id: string }): ReactNode {
  return <m.span layoutId={props.id} className="seg-here" transition={GLIDE} />;
}

// The attributes that mark a section link as the open one.
export const open = (on: boolean) =>
  on ? ({ 'data-here': '', 'aria-current': 'page' } as const) : {};

// The repository's name and its sections. A visitor who is not signed in
// has no dashboard and no settings, so those two links are left out.
export function RepoHeader(props: {
  readonly org: string;
  readonly repo: string;
  readonly current: 'files' | 'changes' | 'settings';
  readonly public?: boolean;
  readonly visitor?: boolean;
}): ReactNode {
  const { current } = props;
  return (
    <div className="ctx">
      <span className="text-[15px] font-semibold tracking-tight">
        {props.visitor === true ? (
          <span className="text-muted font-medium">{props.org}</span>
        ) : (
          <Link to="/" className="text-muted hover:text-ink font-medium">
            {props.org}
          </Link>
        )}
        <span className="text-faint font-normal"> / </span>
        <span>{props.repo}</span>
      </span>
      {props.public === true && (
        <span
          className="tag tag-accent"
          data-testid="public"
          title="Anyone can read this repository without signing in"
        >
          <IconPublic size={12} />
          public
        </span>
      )}
      <nav className="seg" aria-label="Repository">
        <Link
          to="/$org/$repo/tree/$"
          params={{ org: props.org, repo: props.repo, _splat: '' }}
          {...open(current === 'files')}
        >
          {current === 'files' && <SegHere id="seg-repo" />}
          Files
        </Link>
        <Link
          to="/$org/$repo/changes"
          params={{ org: props.org, repo: props.repo }}
          {...open(current === 'changes')}
        >
          {current === 'changes' && <SegHere id="seg-repo" />}
          Changes
        </Link>
        {props.visitor !== true && (
          <Link
            to="/$org/$repo/settings"
            params={{ org: props.org, repo: props.repo }}
            {...open(current === 'settings')}
          >
            {current === 'settings' && <SegHere id="seg-repo" />}
            Settings
          </Link>
        )}
      </nav>
    </div>
  );
}
