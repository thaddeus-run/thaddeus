import { createFileRoute } from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';

import { IconEmail, IconGithub } from '@/components/icons';
import { Spinner } from '@/components/loading';
import { AnimatePresence, m } from '@/components/motion';
import { ReleaseLink } from '@/components/release-link';
import { authClient } from '@/lib/auth-client';

export const Route = createFileRoute('/sign-in')({
  head: () => ({ meta: [{ title: 'Sign in · ThadHub' }] }),
  component: SignIn,
});

type State =
  | { readonly kind: 'idle' }
  | { readonly kind: 'sending' }
  | { readonly kind: 'github' }
  | { readonly kind: 'sent'; readonly email: string }
  | { readonly kind: 'failed'; readonly message: string };

// The one page outside the frame: a card in the middle of the page, with
// the two ways in. Whichever one was chosen says it is working until the
// hub answers, and the answer shows under the form, where it does not move
// the fields.
// What the page says when a sign-in request got no answer at all.
const UNREACHABLE = 'ThadHub could not be reached. Try again.';

function SignIn(): ReactNode {
  const [email, setEmail] = useState('');
  const [state, setState] = useState<State>({ kind: 'idle' });
  const busy = state.kind === 'sending' || state.kind === 'github';
  // A reader who comes back from GitHub with the Back button may get this
  // page as they left it, still waiting; it is ready again then.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent): void => {
      if (event.persisted) setState({ kind: 'idle' });
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  async function sendLink(event: FormEvent): Promise<void> {
    event.preventDefault();
    setState({ kind: 'sending' });
    try {
      const { error } = await authClient.signIn.magicLink({
        email,
        callbackURL: '/',
      });
      setState(
        error === null
          ? { kind: 'sent', email }
          : { kind: 'failed', message: error.message ?? 'Sign-in failed.' }
      );
    } catch {
      // No answer at all: both ways in are free again, with the reason.
      setState({ kind: 'failed', message: UNREACHABLE });
    }
  }

  async function github(): Promise<void> {
    setState({ kind: 'github' });
    try {
      const { error } = await authClient.signIn.social({
        provider: 'github',
        callbackURL: '/',
      });
      if (error !== null) {
        setState({
          kind: 'failed',
          message: error.message ?? 'GitHub sign-in is not available.',
        });
      }
    } catch {
      setState({ kind: 'failed', message: UNREACHABLE });
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <div className="w-full max-w-[24.5rem]">
        <div className="panel p-7">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
            <p className="text-base font-semibold tracking-tight">ThadHub</p>
            <ReleaseLink />
          </div>
          <h1 className="text-xl font-semibold tracking-tight">
            Sign in to ThadHub
          </h1>
          <button
            type="button"
            onClick={() => void github()}
            disabled={busy}
            className="btn btn-quiet mt-5 h-9 w-full"
          >
            {state.kind === 'github' ? (
              <Spinner className="size-3.5" />
            ) : (
              <IconGithub />
            )}
            Continue with GitHub
          </button>
          <p className="text-muted before:bg-rule after:bg-rule my-4 flex items-center gap-3 text-[13px] before:h-px before:flex-1 after:h-px after:flex-1">
            or
          </p>
          <form onSubmit={(e) => void sendLink(e)}>
            <label htmlFor="email" className="label">
              Email
            </label>
            <input
              id="email"
              name="email"
              type="email"
              required
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="input"
            />
            <button
              type="submit"
              disabled={busy}
              className="btn mt-3 h-9 w-full"
            >
              {state.kind === 'sending' && <Spinner className="size-3.5" />}
              Email me a sign-in link
            </button>
          </form>
        </div>
        {/* The answer keeps its room, so the card never jumps when it comes. */}
        <div role="status" className="min-h-16 px-1 pt-3">
          <AnimatePresence initial={false}>
            {state.kind === 'sent' && (
              <m.p
                key="sent"
                className="text-muted flex gap-2.5"
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
              >
                <IconEmail color="var(--accent)" className="mt-0.5 flex-none" />
                <span>
                  {`If ${state.email} may sign in, a link is on its way. It works once, for 10 minutes.`}
                </span>
              </m.p>
            )}
            {state.kind === 'failed' && (
              <m.p
                key="failed"
                className="text-refuse"
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
              >
                {state.message}
              </m.p>
            )}
          </AnimatePresence>
        </div>
      </div>
    </main>
  );
}
