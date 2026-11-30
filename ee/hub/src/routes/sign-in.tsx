import { createFileRoute } from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useState } from 'react';

import { authClient } from '@/lib/auth-client';

export const Route = createFileRoute('/sign-in')({
  head: () => ({ meta: [{ title: 'Sign in · ThadHub' }] }),
  component: SignIn,
});

type State =
  | { readonly kind: 'idle' }
  | { readonly kind: 'sending' }
  | { readonly kind: 'sent'; readonly email: string }
  | { readonly kind: 'failed'; readonly message: string };

function SignIn(): ReactNode {
  const [email, setEmail] = useState('');
  const [state, setState] = useState<State>({ kind: 'idle' });

  async function sendLink(event: FormEvent): Promise<void> {
    event.preventDefault();
    setState({ kind: 'sending' });
    const { error } = await authClient.signIn.magicLink({
      email,
      callbackURL: '/',
    });
    setState(
      error === null
        ? { kind: 'sent', email }
        : { kind: 'failed', message: error.message ?? 'Sign-in failed.' }
    );
  }

  async function github(): Promise<void> {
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
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-8 px-6">
      <h1 className="text-lg">Sign in to ThadHub</h1>
      <button
        type="button"
        onClick={() => void github()}
        className="border-rule bg-surface hover:border-ink border px-4 py-2 text-left"
      >
        Continue with GitHub
      </button>
      <form onSubmit={(e) => void sendLink(e)} className="flex flex-col gap-3">
        <label htmlFor="email" className="text-muted">
          Email
        </label>
        <input
          id="email"
          name="email"
          type="email"
          required
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="border-rule bg-surface focus:border-accent border px-3 py-2 outline-none"
        />
        <button
          type="submit"
          disabled={state.kind === 'sending'}
          className="border-ink bg-ink text-paper border px-4 py-2 disabled:opacity-60"
        >
          Email me a sign-in link
        </button>
      </form>
      <p role="status" className="text-muted min-h-6">
        {state.kind === 'sent' &&
          `If ${state.email} may sign in, a link is on its way. It works once, for 10 minutes.`}
        {state.kind === 'failed' && (
          <span className="text-refuse">{state.message}</span>
        )}
      </p>
    </main>
  );
}
