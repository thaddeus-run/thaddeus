import type { Analyzer } from '@thaddeus.run/graph';

// The analyzer behind the workspace inspector's symbol graph (THA-36). A
// Worker has no file system, so the TypeScript library declarations the
// analyzer checks against are bundled as text, one chunk per file, and the
// compiler itself is a chunk of its own. Both load on the first graph a
// tenant object builds. Only local stages build this module in: a deploy
// leaves it out (see __HUB_ANALYZER__ in vite.config.ts).

const LIB = import.meta.glob<string>(
  '../../../../node_modules/typescript/lib/lib.*.d.ts',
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
  const { DEFAULT_LIB, libClosure, TypeScriptAnalyzer } = compiler;
  const texts = new Map<string, string>();
  await Promise.all(
    Object.entries(LIB).map(async ([path, load]) => {
      texts.set(path.slice(path.lastIndexOf('/') + 1), await load());
    })
  );
  return new TypeScriptAnalyzer({
    lib: libClosure(DEFAULT_LIB, (name) => texts.get(name)),
    // A tenant object holds few workspaces' files at once.
    cachedFiles: 2_000,
  });
}
