import { Link } from '@tanstack/react-router';
import { type ReactNode, useContext } from 'react';

import { Places } from './app-frame';
import { IconPublic } from './icons';
import { GLIDE, m } from './motion';

// The raised panel behind the open section of a `seg` track. One element per
// track (`id`), so it glides from the section the reader left to the next.
// The id names the thing the track belongs to, such as one repository: the
// track of another repository sits somewhere else on the page, and a marker
// that travelled there would slide across the names between the two. The
// key makes it a new element then, which has nowhere to come from.
export function SegHere(props: { readonly id: string }): ReactNode {
  return (
    <m.span
      key={props.id}
      layoutId={props.id}
      className="seg-here"
      transition={GLIDE}
    />
  );
}

// The attributes that mark a section link as the open one.
export const open = (on: boolean) =>
  on ? ({ 'data-here': '', 'aria-current': 'page' } as const) : {};

// The two views of one version: what it changed and why. They sit in the
// version's bar on both pages, so the reader sees the two as one thing.
export function VersionViews(props: {
  readonly org: string;
  readonly repo: string;
  readonly version: number;
  readonly current: 'diff' | 'why';
}): ReactNode {
  const params = {
    org: props.org,
    repo: props.repo,
    version: String(props.version),
  };
  const track = `seg-version:${props.org}/${props.repo}/${props.version}`;
  return (
    <nav className="seg" aria-label={`Version ${props.version}`}>
      <Link
        to="/$org/$repo/changes/$version"
        params={params}
        {...open(props.current === 'diff')}
      >
        {props.current === 'diff' && <SegHere id={track} />}
        Diff
      </Link>
      <Link
        to="/$org/$repo/why/$version"
        params={params}
        {...open(props.current === 'why')}
      >
        {props.current === 'why' && <SegHere id={track} />}
        Why
      </Link>
    </nav>
  );
}

// The repository's name and its sections. A visitor who is not signed in
// has no dashboard and no settings, so those two links are left out.
export function RepoHeader(props: {
  readonly org: string;
  readonly repo: string;
  readonly current:
    | 'files'
    | 'changes'
    | 'releases'
    | 'search'
    | 'workspaces'
    | 'settings';
  readonly at?: number;
  readonly public?: boolean;
  readonly visitor?: boolean;
}): ReactNode {
  const { current } = props;
  const canInspect = useContext(Places).some(
    (o) => o.org === props.org && o.workspaceRepos.includes(props.repo)
  );
  const track = `seg-repo:${props.org}/${props.repo}`;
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
      <nav className="seg flex-wrap" aria-label="Repository">
        <Link
          to="/$org/$repo/tree/$"
          params={{ org: props.org, repo: props.repo, _splat: '' }}
          search={current === 'search' ? { at: props.at } : {}}
          {...open(current === 'files')}
        >
          {current === 'files' && <SegHere id={track} />}
          Files
        </Link>
        <Link
          to="/$org/$repo/changes"
          params={{ org: props.org, repo: props.repo }}
          {...open(current === 'changes')}
        >
          {current === 'changes' && <SegHere id={track} />}
          Changes
        </Link>
        <Link
          to="/$org/$repo/releases"
          params={{ org: props.org, repo: props.repo }}
          search={{}}
          {...open(current === 'releases')}
        >
          {current === 'releases' && <SegHere id={track} />}
          Releases
        </Link>
        {(__HUB_LOCAL__ || (canInspect && props.public === false)) && (
          <Link
            to="/$org/$repo/search"
            params={{ org: props.org, repo: props.repo }}
            search={{ at: props.at }}
            {...open(current === 'search')}
          >
            {current === 'search' && <SegHere id={track} />}
            Search
          </Link>
        )}
        {canInspect && (
          <Link
            to="/$org/$repo/workspaces"
            params={{ org: props.org, repo: props.repo }}
            {...open(current === 'workspaces')}
          >
            {current === 'workspaces' && <SegHere id={track} />}
            Workspaces
          </Link>
        )}
        {props.visitor !== true && (
          <Link
            to="/$org/$repo/settings"
            params={{ org: props.org, repo: props.repo }}
            {...open(current === 'settings')}
          >
            {current === 'settings' && <SegHere id={track} />}
            Settings
          </Link>
        )}
      </nav>
    </div>
  );
}
