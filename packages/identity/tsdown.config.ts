import { defineConfig, type UserConfig } from 'tsdown';

const config: UserConfig = defineConfig([
  {
    entry: ['src/**/*.ts', '!src/**/*.d.ts'],
    tsconfig: './tsconfig.json',
    clean: true,
    dts: { sourcemap: true, tsgo: true },
    unbundle: true,
    platform: 'neutral',
    // The workerd entry imports the WebAssembly file that the script below
    // writes next to it, and the Worker's own bundler compiles it.
    external: [/\.wasm\?module$/],
    onSuccess: 'bun scripts/extract-wasm.ts',
  },
]);

export default config;
