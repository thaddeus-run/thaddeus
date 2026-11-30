// Cloudflare Workers refuse to compile WebAssembly from bytes at runtime, and
// that is how libsodium loads its build, so in a Worker it falls back to its
// much slower JavaScript build. A Worker bundler turns the import below into a
// precompiled WebAssembly.Module, and the patched libsodium
// (patches/libsodium-sumo@0.7.16.patch) instantiates it through the
// instantiateWasm option it reads from globalThis.libsodium_mod.
//
// Import it as `@thaddeus.run/identity/workerd` on the first line of the
// Worker's entry module, before anything that loads libsodium. Module
// evaluation follows import order, so a later import would be too late, and
// @thaddeus.run/store and @thaddeus.run/authority load libsodium themselves.
import wasm from './libsodium-sumo.wasm?module';

type Imports = Parameters<typeof WebAssembly.instantiate>[1];

interface LibsodiumLoader {
  onAbort(error: unknown): void;
}

// libsodium draws random bytes while it initializes, and workerd refuses that
// outside a request. So the module is instantiated only when identity's
// ready() calls start(), which a Worker does inside a handler.
let begin: (() => void) | undefined;
let started = false;

async function instantiate(imports: Imports): Promise<WebAssembly.Instance> {
  return WebAssembly.instantiate(wasm, imports);
}

(globalThis as { libsodium_mod?: object }).libsodium_mod = {
  instantiateWasm(
    this: LibsodiumLoader,
    imports: Imports,
    done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
  ): object {
    begin = () => {
      // libsodium hands over a callback, so the promise ends in one.
      void instantiate(imports).then(
        (instance) => {
          done(instance, wasm);
        },
        // Rejecting through onAbort makes libsodium use its JavaScript build.
        (error: unknown) => {
          this.onAbort(error);
        }
      );
    };
    if (started) begin();
    return {};
  },
  start(): void {
    if (started) return;
    started = true;
    begin?.();
  },
};
