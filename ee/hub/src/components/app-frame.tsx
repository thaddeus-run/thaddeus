import { Link, useRouter, useRouterState } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';

import {
  IconHome,
  IconHomeOn,
  IconMachines,
  IconMachinesOn,
  IconMenu,
  IconRepo,
  IconRepoOn,
  IconSessions,
  IconSessionsOn,
  IconSignOut,
  IconUsage,
  IconUsageOn,
  IconX,
} from './icons';
import { GLIDE, m } from './motion';
import type { getOrgs } from '@/server/fns';

type Orgs = Awaited<ReturnType<typeof getOrgs>>;

// What one place in the rail holds. The current one sits on a white panel,
// and that panel is one element shared by every link (`layoutId`), so it
// glides from the place the reader left to the one they opened. A link shows
// as current from the click, before the page's data is here: the rail
// answers at once and the page's own loading takes it from there.
function Place(props: {
  readonly here: boolean;
  readonly icon: ReactNode;
  readonly iconHere: ReactNode;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <>
      {props.here && (
        <m.span layoutId="rail-here" className="rail-here" transition={GLIDE} />
      )}
      {props.here ? props.iconHere : props.icon}
      <span className="truncate">{props.children}</span>
    </>
  );
}

// The attributes that mark a rail link as the current place.
const here = (on: boolean) =>
  on ? ({ 'data-here': '', 'aria-current': 'page' } as const) : {};

// The frame around every page: the places down the left, the page beside
// them. A signed-in user gets their own places and every repository they may
// read; a visitor reading a public repository gets one link, to sign in. On
// a narrow screen the places are a drawer that a button in a bar opens.
export function AppFrame(props: {
  readonly me: { readonly email: string } | null;
  readonly orgs: Orgs;
  readonly children: ReactNode;
}): ReactNode {
  const { me, orgs } = props;
  const router = useRouter();
  // The page being opened, from the click on, so the rail never lags.
  const path = useRouterState({ select: (s) => s.location.pathname });
  const loading = useRouterState({ select: (s) => s.status === 'pending' });
  const [drawer, setDrawer] = useState(false);
  // The drawer closes once a place in it was chosen, and on Escape.
  useEffect(() => setDrawer(false), [path]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setDrawer(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawer]);

  async function signOut(): Promise<void> {
    await fetch('/api/logout', { method: 'POST' });
    await router.navigate({ to: '/sign-in' });
  }

  const under = (prefix: string): boolean =>
    path === prefix || path.startsWith(`${prefix}/`);
  const atHome = path === '/' || under('/new');
  const atMachines = under('/settings/keys') || under('/link');
  const atSessions = under('/settings/sessions');
  const atUsage = under('/settings/usage') || under('/limit');

  return (
    <div className="frame">
      {drawer && (
        <button
          type="button"
          className="rail-veil"
          aria-label="Close the menu"
          onClick={() => setDrawer(false)}
        />
      )}
      <aside className="rail" data-open={drawer ? '' : undefined}>
        <div className="flex items-center justify-between pr-1 pb-3 pl-2.5">
          <Link
            to={me === null ? '/sign-in' : '/'}
            className="text-base font-semibold tracking-tight"
          >
            ThadHub
          </Link>
          <button
            type="button"
            className="icon-btn md:hidden"
            aria-label="Close the menu"
            onClick={() => setDrawer(false)}
          >
            <IconX />
          </button>
        </div>
        {me === null ? (
          <nav aria-label="ThadHub" className="flex flex-col gap-0.5">
            <Link to="/sign-in" className="rail-link">
              <IconSignOut />
              Sign in
            </Link>
          </nav>
        ) : (
          <>
            <nav aria-label="ThadHub" className="flex flex-col gap-0.5">
              <Link
                to="/"
                activeOptions={{ exact: true }}
                className="rail-link"
                {...here(atHome)}
              >
                <Place
                  here={atHome}
                  icon={<IconHome />}
                  iconHere={<IconHomeOn color="var(--accent)" />}
                >
                  Repositories
                </Place>
              </Link>
              <Link
                to="/settings/keys"
                className="rail-link"
                {...here(atMachines)}
              >
                <Place
                  here={atMachines}
                  icon={<IconMachines />}
                  iconHere={<IconMachinesOn color="var(--accent)" />}
                >
                  Machines
                </Place>
              </Link>
              <Link
                to="/settings/sessions"
                className="rail-link"
                {...here(atSessions)}
              >
                <Place
                  here={atSessions}
                  icon={<IconSessions />}
                  iconHere={<IconSessionsOn color="var(--accent)" />}
                >
                  Sessions
                </Place>
              </Link>
              <Link
                to="/settings/usage"
                className="rail-link"
                {...here(atUsage)}
              >
                <Place
                  here={atUsage}
                  icon={<IconUsage />}
                  iconHere={<IconUsageOn color="var(--accent)" />}
                >
                  Usage
                </Place>
              </Link>
            </nav>
            <div className="-mr-2 min-h-0 flex-1 overflow-y-auto pr-2">
              {orgs.map((o) => (
                <nav
                  key={o.org}
                  aria-label={o.name === '' ? o.org : o.name}
                  className="mt-5 flex flex-col gap-0.5"
                >
                  <div className="text-muted px-2.5 pb-1 text-[12.5px] font-medium">
                    {o.admin ? (
                      <Link
                        to="/$org/settings/members"
                        params={{ org: o.org }}
                        className={
                          under(`/${o.org}/settings`)
                            ? 'text-ink'
                            : 'hover:text-ink'
                        }
                        title="Members, usage and settings"
                      >
                        {o.name === '' ? o.org : o.name}
                      </Link>
                    ) : o.name === '' ? (
                      o.org
                    ) : (
                      o.name
                    )}
                  </div>
                  {o.repositories.map((r) => {
                    const open = under(`/${o.org}/${r.name}`);
                    return (
                      <Link
                        key={r.name}
                        to="/$org/$repo/tree/$"
                        params={{ org: o.org, repo: r.name, _splat: '' }}
                        className="rail-link"
                        {...here(open)}
                      >
                        <Place
                          here={open}
                          icon={<IconRepo />}
                          iconHere={<IconRepoOn color="var(--accent)" />}
                        >
                          {r.name}
                        </Place>
                      </Link>
                    );
                  })}
                </nav>
              ))}
            </div>
            <div className="text-muted flex items-center gap-2 pt-3 pl-2.5">
              <span className="avatar" aria-hidden="true">
                {me.email.slice(0, 1).toUpperCase()}
              </span>
              <span className="min-w-0 flex-1 truncate" title={me.email}>
                {me.email}
              </span>
              <button
                type="button"
                onClick={() => void signOut()}
                className="icon-btn"
                aria-label="Sign out"
                title="Sign out"
              >
                <IconSignOut />
              </button>
            </div>
          </>
        )}
      </aside>
      <div className="main relative">
        {loading && (
          <div
            className="progress appear-late"
            role="progressbar"
            aria-label="Loading the page"
          />
        )}
        <header className="flex h-11 flex-none items-center gap-2 md:hidden">
          <button
            type="button"
            className="icon-btn"
            aria-label="Open the menu"
            aria-expanded={drawer}
            onClick={() => setDrawer(true)}
          >
            <IconMenu />
          </button>
          <Link
            to={me === null ? '/sign-in' : '/'}
            className="text-base font-semibold tracking-tight"
          >
            ThadHub
          </Link>
        </header>
        <main className="flex min-h-0 flex-1 flex-col gap-2">
          {props.children}
        </main>
      </div>
    </div>
  );
}
