import { createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';

export const Route = createFileRoute('/')({
  component: Home,
});

function Home(): ReactNode {
  return (
    <main className="mx-auto max-w-3xl px-6 py-16">
      <h1 className="text-lg">ThadHub</h1>
    </main>
  );
}
