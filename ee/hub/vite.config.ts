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
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
});
