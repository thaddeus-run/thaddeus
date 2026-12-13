import type { Authorization } from '@thaddeus.run/authority';
import {
  type Symbol as GraphSymbol,
  HeuristicExtractor,
  SymbolLedger,
} from '@thaddeus.run/graph';
import {
  type FileFacts,
  fileFacts,
  type Migrator,
  patchFor,
} from '@thaddeus.run/migrate';
import type { PathChange } from '@thaddeus.run/workspace';

// Bound both the response and the work of the heuristic extractor, which
// scans the prefix of a line again at each call site.
export const INSPECT_BYTES = 512 * 1024;
const OUTLINE_LINE_CHARS = 1_000;
export const OUTLINE_SYMBOLS = 500;

export interface OutlineSymbol {
  readonly id: string;
  readonly name: string;
  // 1-based, counting '\n' as the extractor splits lines.
  readonly line: number;
  readonly kind: GraphSymbol['kind'];
}

interface FileOutline {
  readonly analyzer: string;
  readonly before: readonly OutlineSymbol[];
  readonly after: readonly OutlineSymbol[];
  readonly truncated: boolean;
}

export type WorkspaceFile = PathChange &
  (
    | {
        readonly status: 'text';
        readonly patch: string;
        readonly symbols: FileOutline | null;
      }
    | { readonly status: 'binary' }
    | { readonly status: 'too-large' }
  );

// Decodes as patchFor does, keeping a byte order mark as text, but throws
// on bytes that are not UTF-8 where patchFor would put U+FFFD.
const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Only open IDs from authorized changes. Check both stored sizes before
// opening either side, and check again for old files without stored facts.
export async function inspectWorkspaceFile(
  migrator: Migrator,
  authorization: Authorization,
  change: PathChange
): Promise<WorkspaceFile> {
  const { path } = change;
  const file = { path, before: change.before, after: change.after };
  const ids = [change.before, change.after] as const;
  const stored = await migrator.contentFacts(
    authorization,
    ids.flatMap((contentId) =>
      contentId === null ? [] : [{ path, contentId }]
    )
  );
  // [before, after]: null where the file is absent or no facts were stored.
  const facts = ids.map((contentId) =>
    contentId === null ? null : (stored.shift() ?? null)
  );
  const bytes: (Uint8Array | null)[] = [null, null];
  let status = refusal(facts);
  for (const [i, contentId] of ids.entries()) {
    if (status !== null || contentId === null) continue;
    const read = await migrator.readContent(authorization, { path, contentId });
    bytes[i] = read;
    facts[i] = fileFacts(read);
    status = refusal(facts);
  }
  if (status !== null) return { ...file, status };

  const [before = null, after = null] = bytes;
  const oldText = before === null ? '' : textOf(before);
  const newText = after === null ? '' : textOf(after);
  if (oldText === undefined || newText === undefined) {
    return { ...file, status: 'binary' };
  }
  const patch = patchFor(path, before, after);
  if (patch.binary || patch.text === null) {
    return { ...file, status: 'binary' };
  }
  return {
    ...file,
    status: 'text',
    patch: patch.text,
    symbols: path.endsWith('.rs') ? outline(path, oldText, newText) : null,
  };
}

function refusal(
  facts: readonly (FileFacts | null)[]
): 'binary' | 'too-large' | null {
  if (facts.some((f) => f?.binary === true)) return 'binary';
  const size = facts.reduce((sum, f) => sum + (f?.size ?? 0), 0);
  return size > INSPECT_BYTES ? 'too-large' : null;
}

// A side's text, or undefined when its bytes are not UTF-8.
function textOf(bytes: Uint8Array): string | undefined {
  try {
    return strict.decode(bytes);
  } catch {
    return undefined;
  }
}

// The ledger projects a file-local binding. It has no history across
// renames and cannot distinguish two definitions with the same name.
function outline(
  path: string,
  before: string,
  after: string
): FileOutline | null {
  if (
    [before, after].some((text) =>
      text.split('\n').some((line) => line.length > OUTLINE_LINE_CHARS)
    )
  ) {
    return null;
  }
  const extractor = new HeuristicExtractor();
  const ledger = new SymbolLedger();
  let truncated = false;
  const side = (text: string): OutlineSymbol[] => {
    const { defs } = extractor.extract(path, text);
    if (defs.length > OUTLINE_SYMBOLS) truncated = true;
    return defs.slice(0, OUTLINE_SYMBOLS).map((d) => ({
      id: ledger.project({ path, name: d.name, kind: d.kind }),
      name: d.name,
      line: d.line,
      kind: d.kind,
    }));
  };
  return {
    analyzer: extractor.language,
    before: side(before),
    after: side(after),
    truncated,
  };
}
