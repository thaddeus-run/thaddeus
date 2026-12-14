import type { Analyzer } from '@thaddeus.run/graph';

// The analyzer behind the workspace inspector's symbol graph (THA-36). A
// Worker has no file system, so the TypeScript library declarations the
// analyzer checks against are bundled as text, one chunk per file, and the
// compiler itself is a chunk of its own. Both load on the first graph a
// tenant object builds. Only local stages build this module in: a deploy
// leaves it out (see __HUB_ANALYZER__ in vite.config.ts).

// The ES5 library and the files it references. The full ES-next and DOM
// library the analyzer defaults to does not fit beside the hub in one
// isolate's memory: for this repository's graph and workspace sources the
// analyzer held 55 MB with it and 34 MB with ES5. Built-ins of later
// editions resolve to nothing, so more member accesses are reported as
// ambiguous than with the default library, never resolved wrongly.
const HUB_LIB = 'lib.es5.d.ts';
const LIB = import.meta.glob<string>(
  '../../../../node_modules/typescript/lib/lib.{es5,decorators,decorators.legacy}.d.ts',
  { query: '?raw', import: 'default' }
);

/** The TypeScript and JavaScript analyzer, with its library loaded. */
export async function loadAnalyzer(): Promise<Analyzer> {
  // The compiler picks Node's file system when `process` and `require`
  // exist, as they do under nodejs_compat, and then reads `__filename`,
  // which a Worker module has none of. Marked as a browser while it loads,
  // it skips that; the analyzer never uses the compiler's file system.
  const host = globalThis.process as { browser?: boolean } | undefined;
  const was = host?.browser;
  if (host !== undefined) host.browser = true;
  let compiler: typeof import('@thaddeus.run/graph/typescript');
  try {
    compiler = await import('@thaddeus.run/graph/typescript');
  } finally {
    if (host !== undefined) host.browser = was;
  }
  const { libClosureAsync, TypeScriptAnalyzer } = compiler;
  const files = new Map(
    Object.entries(LIB).map(([path, load]) => [
      path.slice(path.lastIndexOf('/') + 1),
      load,
    ])
  );
  return new TypeScriptAnalyzer({
    lib: await libClosureAsync(HUB_LIB, async (name) => files.get(name)?.()),
    libRoot: HUB_LIB,
    // A tenant object holds few workspaces' files at once.
    cachedFiles: 1_000,
  });
}
