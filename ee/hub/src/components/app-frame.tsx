import { Link, useRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';

// The bar over every page. A signed-in user gets their own links; a visitor
// reading a public repository gets one link, to sign in.
export function AppFrame(props: {
  readonly me: { readonly email: string } | null;
  readonly children: ReactNode;
}): ReactNode {
  const { me } = props;
  const router = useRouter();

  async function signOut(): Promise<void> {
    await fetch('/api/logout', { method: 'POST' });
    await router.navigate({ to: '/sign-in' });
  }

  return (
    <div className="min-h-screen">
      {/* Wraps on a narrow screen instead of making the page scroll sideways. */}
      <header className="border-rule flex flex-wrap items-center gap-x-6 gap-y-1 border-b px-6 py-3">
        <Link to={me === null ? '/sign-in' : '/'} className="font-medium">
          ThadHub
        </Link>
        <span className="flex-1" />
        {me === null ? (
          <Link to="/sign-in" className="text-muted hover:text-ink">
            Sign in
          </Link>
        ) : (
          <>
            <Link to="/settings/keys" className="text-muted hover:text-ink">
              Keys
            </Link>
            <Link to="/settings/sessions" className="text-muted hover:text-ink">
              Sessions
            </Link>
            <Link to="/settings/usage" className="text-muted hover:text-ink">
              Usage
            </Link>
            <span className="text-muted">{me.email}</span>
            <button
              type="button"
              onClick={() => void signOut()}
              className="text-muted hover:text-ink"
            >
              Sign out
            </button>
          </>
        )}
      </header>
      {props.children}
    </div>
  );
}
