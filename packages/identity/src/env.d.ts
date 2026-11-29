// A Worker bundler (wrangler, the Cloudflare Vite plugin) resolves a
// `.wasm?module` import to a compiled WebAssembly.Module.
declare module '*.wasm?module' {
  const compiled: WebAssembly.Module;
  export default compiled;
}
