import { Link, useRouter, useRouterState } from '@tanstack/react-router';
import {
  createContext,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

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
  IconSignIn,
  IconSignOut,
  IconThemeDark,
  IconThemeLight,
  IconUsage,
  IconUsageOn,
  IconX,
} from './icons';
import { GLIDE, m } from './motion';
import { setTheme, useTheme } from '@/lib/theme';
import type { getPlaces } from '@/server/fns';

type Orgs = Awaited<ReturnType<typeof getPlaces>>;

// Both the member and public layouts already load this list for the rail.
export const Places = createContext<Orgs>([]);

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

// How far down the reader had scrolled the rail's repositories. The pages
// that need a signed-in user and the ones anyone may open are two layouts,
// each with its own frame, so going from one to the other builds the rail
// again; this puts it back where it was.
let railScroll = 0;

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
  const theme = useTheme();
  const other = theme === 'dark' ? 'light' : 'dark';
  // Shows the other theme. The button carries what it will do, as a sun or
  // a moon and in words.
  const themeSwitch = (
    <button
      type="button"
      onClick={() => setTheme(other)}
      className="icon-btn"
      aria-label={`Use the ${other} theme`}
      title={`Use the ${other} theme`}
    >
      {other === 'dark' ? <IconThemeDark /> : <IconThemeLight />}
    </button>
  );
  const [drawer, setDrawer] = useState(false);
  const close = (): void => setDrawer(false);
  const menu = useRef<HTMLButtonElement>(null);
  const shut = useRef<HTMLButtonElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const repositories = useRef<HTMLDivElement>(null);
  // The drawer closes once a place in it was chosen (each link also closes
  // it, for the place the reader is already on), and on Escape. While it is
  // open the keyboard is in it and stays in it: Tab past its last stop comes
  // round to its first, and Shift+Tab before the first to the last. The page
  // under it is inert, so the next stop would otherwise be the veil or the
  // browser's own bars. Closing it gives the keyboard back to the button
  // that opened it.
  useEffect(() => setDrawer(false), [path]);
  useEffect(() => {
    if (!drawer) return;
    const opener = menu.current;
    shut.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setDrawer(false);
      if (e.key !== 'Tab' || rail.current === null) return;
      const stops = [
        ...rail.current.querySelectorAll<HTMLElement>(
          'a[href], button:not(:disabled)'
        ),
      ].filter((el) => el.getClientRects().length > 0);
      const first = stops[0];
      const last = stops.at(-1);
      if (first === undefined || last === undefined) return;
      const at = document.activeElement;
      const outside = !rail.current.contains(at);
      if (e.shiftKey ? at === first || outside : at === last || outside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    // Past this width the rail is always there and nothing shows the
    // drawer as open, so it must not keep the page out of reach.
    const wide = window.matchMedia('(width >= 48rem)');
    const onWide = (): void => {
      if (wide.matches) setDrawer(false);
    };
    document.addEventListener('keydown', onKey);
    wide.addEventListener('change', onWide);
    return () => {
      document.removeEventListener('keydown', onKey);
      wide.removeEventListener('change', onWide);
      opener?.focus();
    };
  }, [drawer]);
  useLayoutEffect(() => {
    if (repositories.current !== null)
      repositories.current.scrollTop = railScroll;
  }, []);

  // What the router kept belongs to whoever just left: their repositories
  // must not be there for the next person who signs in on this tab.
  async function signOut(): Promise<void> {
    await fetch('/api/logout', { method: 'POST' });
    await router.navigate({ to: '/sign-in' });
    router.clearCache();
  }

  const under = (prefix: string): boolean =>
    path === prefix || path.startsWith(`${prefix}/`);
  // The hub's own pages are named in full: an organization may be called
  // `limit`, and its pages start with the same letters as /limit.
  const atHome = path === '/' || path === '/new';
  const atMachines = path === '/settings/keys' || path === '/link';
  const atSessions = path === '/settings/sessions';
  const atUsage = path === '/settings/usage' || path === '/limit';
  // An organization's own pages. A repository may be called `settings`, and
  // its pages are under the same prefix, so these three are named too.
  const orgPage = /^\/[^/]+\/settings\/(members|usage|general)$/.test(path);

  return (
    <div className="frame">
      {drawer && (
        <button
          type="button"
          className="rail-veil"
          aria-label="Close the menu"
          // For the pointer: the keyboard closes the drawer with Escape or
          // the button inside it, and does not stop here.
          tabIndex={-1}
          onClick={close}
        />
      )}
      {/* Not an <aside>: the pages' own trees are the asides, and the rail
          is navigation, which its <nav>s say. */}
      <div ref={rail} className="rail" data-open={drawer ? '' : undefined}>
        <div className="flex items-center justify-between pr-1 pb-3 pl-2.5">
          <Link
            to={me === null ? '/sign-in' : '/'}
            className="text-base font-semibold tracking-tight"
            onClick={close}
          >
            ThadHub
          </Link>
          <button
            ref={shut}
            type="button"
            className="icon-btn md:hidden"
            aria-label="Close the menu"
            onClick={close}
          >
            <IconX />
          </button>
        </div>
        {me === null ? (
          <>
            <nav aria-label="ThadHub" className="flex flex-col gap-0.5">
              <Link to="/sign-in" className="rail-link" onClick={close}>
                <IconSignIn />
                Sign in
              </Link>
            </nav>
            <div className="mt-auto flex justify-end pt-3">{themeSwitch}</div>
          </>
        ) : (
          <>
            <nav aria-label="ThadHub" className="flex flex-col gap-0.5">
              <Link
                to="/"
                activeOptions={{ exact: true }}
                className="rail-link"
                onClick={close}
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
                onClick={close}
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
                onClick={close}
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
                onClick={close}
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
            <div
              ref={repositories}
              className="-mr-2 min-h-0 flex-1 overflow-y-auto pr-2"
              onScroll={(e) => {
                railScroll = e.currentTarget.scrollTop;
              }}
            >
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
                          orgPage && under(`/${o.org}/settings`)
                            ? 'text-ink'
                            : 'hover:text-ink'
                        }
                        title="Members, usage and settings"
                        onClick={close}
                      >
                        {o.name === '' ? o.org : o.name}
                      </Link>
                    ) : o.name === '' ? (
                      o.org
                    ) : (
                      o.name
                    )}
                  </div>
                  {o.repositories.map((repo) => {
                    const open = !orgPage && under(`/${o.org}/${repo}`);
                    return (
                      <Link
                        key={repo}
                        to="/$org/$repo/tree/$"
                        params={{ org: o.org, repo, _splat: '' }}
                        className="rail-link"
                        // The rail is on the way to everything else, so a
                        // repository loads ahead only under a pointer that
                        // rests on it, not one passing over.
                        preloadDelay={200}
                        onClick={close}
                        {...here(open)}
                      >
                        <Place
                          here={open}
                          icon={<IconRepo />}
                          iconHere={<IconRepoOn color="var(--accent)" />}
                        >
                          {repo}
                        </Place>
                      </Link>
                    );
                  })}
                </nav>
              ))}
            </div>
            <div className="text-muted flex items-center gap-1.5 pt-3 pl-2.5">
              <span className="avatar mr-0.5" aria-hidden="true">
                {me.email.slice(0, 1).toUpperCase()}
              </span>
              <span className="min-w-0 flex-1 truncate" title={me.email}>
                {me.email}
              </span>
              {themeSwitch}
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
      </div>
      {/* Under the open drawer the page is out of reach, for the keyboard
          and a screen reader as for the pointer. */}
      <div className="main relative" inert={drawer}>
        {loading && (
          <div
            className="progress appear-late"
            role="progressbar"
            aria-label="Loading the page"
          />
        )}
        <header className="flex h-11 flex-none items-center gap-2 md:hidden">
          <button
            ref={menu}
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
          <Places value={orgs}>{props.children}</Places>
        </main>
      </div>
    </div>
  );
}
