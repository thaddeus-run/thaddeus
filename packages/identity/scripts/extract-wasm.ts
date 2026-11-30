// Writes libsodium's WebAssembly build to dist/libsodium-sumo.wasm for the
// workerd entry. libsodium ships the module only inlined in its JavaScript, so
// this loads libsodium once and keeps the bytes it compiles.
const original = WebAssembly.instantiate;
let bytes: Uint8Array | undefined;
WebAssembly.instantiate = ((source: unknown, imports?: WebAssembly.Imports) => {
  if (source instanceof Uint8Array) bytes ??= source.slice();
  else if (source instanceof ArrayBuffer)
    bytes ??= new Uint8Array(source.slice(0));
  return original(source as BufferSource, imports);
}) as typeof WebAssembly.instantiate;

const { default: sodium } = await import('libsodium-wrappers-sumo');
await sodium.ready;
WebAssembly.instantiate = original;

if (bytes === undefined || !WebAssembly.validate(bytes)) {
  throw new Error('libsodium did not compile a valid WebAssembly module');
}
await Bun.write(new URL('../dist/libsodium-sumo.wasm', import.meta.url), bytes);
