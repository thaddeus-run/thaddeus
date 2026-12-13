import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// TanStack Start runs as a Vite plugin and generates src/routeTree.gen.ts from
// src/routes/. This app only builds through Alchemy (alchemy.run.ts), which
// adds the Cloudflare Vite plugin that bundles the server for workerd, so
// unlike the landing there is no Nitro plugin here.
export default defineConfig({
  plugins: [tailwindcss(), tanstackStart(), react()],
  // The workspace inspector's symbol graph (THA-36) is development surface:
  // `moonx hub:deploy`, the only build with HUB_STATE=cloudflare, leaves the
  // analyzer and the TypeScript compiler out of the Worker entirely.
  define: {
    __HUB_ANALYZER__: JSON.stringify(process.env.HUB_STATE !== 'cloudflare'),
  },
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  // Pierre's highlight worker (src/components/worker-pool.tsx) loads its
  // highlighter with a dynamic import. As an ES module worker it fetches only
  // the one it uses, Highlights; the default iife format inlines every
  // dynamic import, Shiki and all its grammars, into an 11 MB worker script.
  worker: { format: 'es' },
  environments: {
    // The Worker's first import, @thaddeus.run/identity/workerd, must run
    // before libsodium loads (see src/worker.ts). A production build splits
    // the server into chunks and otherwise runs a chunk's imports, libsodium
    // among them, before code inlined above them in the entry; libsodium then
    // falls back to its JavaScript build and fails at startup. This keeps
    // module bodies in source order. `alchemy dev` loads modules one by one,
    // so only the build needs it.
    ssr: {
      build: {
        rolldownOptions: { output: { strictExecutionOrder: true } },
      },
      // The symbol graph analyzer imports the TypeScript compiler only when
      // the first graph is asked for. Bundled at start, so `alchemy dev`
      // never finds it mid-run and reloads the Worker under a request.
      optimizeDeps: { include: ['typescript'] },
    },
  },
});
