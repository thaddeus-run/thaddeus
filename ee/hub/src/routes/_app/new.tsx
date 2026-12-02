import { createFileRoute, useRouter } from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useState } from 'react';

export const Route = createFileRoute('/_app/new')({
  head: () => ({ meta: [{ title: 'New organization · ThadHub' }] }),
  component: NewOrg,
});

function NewOrg(): ReactNode {
  const router = useRouter();
  const [handle, setHandle] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function create(event: FormEvent): Promise<void> {
    event.preventDefault();
    const res = await fetch('/api/orgs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle, name }),
    });
    if (res.ok) {
      await router.navigate({ to: '/' });
      return;
    }
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    setError(body.message ?? `Could not create it (${res.status}).`);
  }

  return (
    <main className="mx-auto max-w-md px-6 py-10">
      <h1 className="mb-6 text-lg">New organization</h1>
      <form onSubmit={(e) => void create(e)} className="flex flex-col gap-3">
        <label htmlFor="handle" className="text-muted">
          Handle, the first part of every repository address
        </label>
        <input
          id="handle"
          required
          pattern="[a-z0-9][a-z0-9\-]{0,38}"
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
          className="border-rule bg-surface focus:border-accent border px-3 py-2 outline-none"
        />
        <label htmlFor="name" className="text-muted">
          Name
        </label>
        <input
          id="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="border-rule bg-surface focus:border-accent border px-3 py-2 outline-none"
        />
        <button
          type="submit"
          className="border-ink bg-ink text-paper mt-2 border px-4 py-2"
        >
          Create
        </button>
        {error !== null && <p className="text-refuse">{error}</p>}
      </form>
    </main>
  );
}
