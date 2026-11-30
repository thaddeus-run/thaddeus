import {
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
} from '@tanstack/react-router';
import { type ReactNode, useEffect } from 'react';

import appCss from '@/styles.css?url';

// Runs before first paint: applies the OS colour preference as a class on
// <html> so the page never flashes the wrong colours.
const themeInit = `(function(){try{if(window.matchMedia('(prefers-color-scheme: dark)').matches)document.documentElement.classList.add('dark')}catch(e){}})();`;

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'ThadHub' },
    ],
    links: [{ rel: 'stylesheet', href: appCss }],
  }),
  component: RootComponent,
  // One page for everything a viewer may not see or that does not exist.
  notFoundComponent: NotFound,
});

function NotFound(): ReactNode {
  return (
    <main className="mx-auto max-w-md px-6 py-16">
      <h1 className="mb-2 text-lg">Not found</h1>
      <p className="text-muted">
        There is nothing here, or nothing you may see.
      </p>
    </main>
  );
}

function RootComponent(): ReactNode {
  // Marks the page once React has taken it over, so browser tests act on a
  // live page rather than the server's HTML.
  useEffect(() => {
    document.documentElement.dataset.hydrated = '1';
  }, []);
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInit }} />
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <Scripts />
      </body>
    </html>
  );
}
