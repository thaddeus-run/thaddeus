// The shapes a language analyzer produces for one revision of a workspace,
// and the repository rules that decide which files it reads. Nothing here
// depends on a parser: an adapter (src/typescript.ts) fills these shapes, and
// the semantic model (src/model.ts) and identity rules (src/identity.ts)
// consume them. See docs/specs/2026-10-18-thaddeus-semantic-authority-design.md,
// sections 5 to 7.

/** The analyzer that produced a result: its language family and exact version. */
export interface AnalyzerVersion {
  readonly family: string;
  readonly version: string;
}

/**
 * What kind of declaration a locator names. Class members carry `static-`
 * when they belong to the class itself, so `C.x` and a static `C.x` are two
 * locators.
 */
export const SYMBOL_KINDS = [
  'function',
  'class',
  'interface',
  'type',
  'enum',
  'enum-member',
  'variable',
  'namespace',
  'module',
  'method',
  'property',
  'accessor',
  'static-method',
  'static-property',
  'static-accessor',
] as const;
export type SymbolKind = (typeof SYMBOL_KINDS)[number];

/**
 * Where a declaration sits at one revision: the file, the declarations that
 * enclose it, its name and its kind. `src/auth.ts#AuthService.refresh` with
 * kind `method` is one. A rename or a move changes it; a symbol id does not.
 */
export interface Locator {
  readonly path: string;
  readonly container: readonly string[];
  readonly name: string;
  readonly kind: SymbolKind;
}

/** A locator as one string, the same on every machine, for maps and hashing. */
export function locatorKey(locator: Locator): string {
  return JSON.stringify([
    locator.path,
    locator.container,
    locator.name,
    locator.kind,
  ]);
}

/** `src/auth.ts#AuthService.refresh`, for people. */
export function formatLocator(locator: Locator): string {
  return `${locator.path}#${[...locator.container, locator.name].join('.')}`;
}

/** Orders locators by their key, the order rule 6 of identity uses. */
export function byLocator(a: Locator, b: Locator): number {
  const x = locatorKey(a);
  const y = locatorKey(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** A byte range in a stored file, with the 1-based line it starts on. */
export interface Span {
  readonly start: number;
  readonly end: number;
  readonly line: number;
}

/**
 * One declaration. Declarations the analyzer merges into one symbol, such as
 * overloads, an interface declared twice, or a const and a type sharing a
 * name, share a `symbol` key: the key of the first of their locators in
 * sorted order. A locator that two declarations claim without merging is
 * `ambiguous` and gets no identity.
 */
export interface Declaration {
  readonly locator: Locator;
  readonly symbol: string;
  // The declared name.
  readonly name: Span;
  // The whole declaration, body included.
  readonly whole: Span;
  // The block, including braces, or the expression of an arrow function.
  readonly body?: Span;
  // In a destructuring declaration the property keeps its old name.
  readonly binding?: boolean;
  readonly exported: boolean;
  readonly ambiguous: boolean;
}

/** An identifier the analyzer resolved to a declared symbol. */
export interface Reference extends Span {
  readonly symbol: string;
  // How the reference reaches the symbol.
  readonly via: 'use' | 'import' | 'export' | 'shorthand';
  // False when the text at the span is another name for the symbol, such as
  // the local name of `import { a as b }`.
  readonly named: boolean;
  // Position in syntax traversal, independent of whitespace or name length.
  readonly syntaxIndex?: number;
  // An explicit alias keeps its local or exported name.
  readonly aliased?: boolean;
  // A shorthand binding reads this property under the old local name.
  readonly binding?: boolean;
}

/** A call, `new`, tagged template, decorator or JSX element whose target resolved. */
export interface Call extends Span {
  // The declared symbol the call sits in, null at a file's top level.
  readonly from: string | null;
  readonly to: string;
}

/** One module a file depends on. */
export interface Import extends Span {
  readonly specifier: string;
  readonly kind:
    | 'import'
    | 'export'
    | 'require'
    | 'dynamic'
    | 'type'
    | 'reference';
  // The workspace path it resolves to, null when it resolves to none.
  readonly resolved: string | null;
  // True for a specifier that names a package rather than a path. Packages
  // are not part of the revision, so the first release never reads them.
  readonly external: boolean;
  readonly typeOnly: boolean;
}

/**
 * Code that parses but cannot be resolved statically. `candidates` are the
 * symbols it may refer to; empty when the analyzer cannot narrow them down.
 */
export interface Ambiguity extends Span {
  readonly reason:
    | 'computed-access'
    | 'unresolved-member'
    | 'unresolved-import'
    | 'unanalyzed-target'
    | 'eval'
    | 'with'
    | 'computed-require'
    | 'computed-import';
  readonly name: string | null;
  readonly candidates: readonly string[];
}

/** A syntax error that makes a file unanalyzed. */
export interface Diagnostic extends Span {
  readonly message: string;
}

/**
 * A supported file is analyzed, unanalyzed or excluded. Unanalyzed means the
 * analyzer reported a syntax error, the bytes are not UTF-8, or the file is
 * over the size an analyzer reads. Excluded means a repository rule keeps it
 * out of analysis. A generated file is analyzed, so references from it count,
 * but no structured edit computes changes inside it.
 */
export type FileStatus = 'analyzed' | 'unanalyzed' | 'excluded';

// `bounds`: the whole workspace is over the bounds of the model that
// analyzes it, so no file is analyzed at this revision.
export type UnanalyzedReason = 'syntax' | 'encoding' | 'too-large' | 'bounds';

/** Everything one analyzer run knows about one supported file. */
export interface FileAnalysis {
  readonly path: string;
  readonly contentId: string;
  readonly status: FileStatus;
  readonly reason: UnanalyzedReason | null;
  readonly generated: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly declarations: readonly Declaration[];
  // Includes unused imports, which have no declaration of their own here.
  readonly bindings?: readonly string[];
  readonly exportNames?: readonly string[];
  readonly references: readonly Reference[];
  readonly calls: readonly Call[];
  readonly imports: readonly Import[];
  readonly ambiguities: readonly Ambiguity[];
  // Member accesses and imports that resolve to nothing and name no
  // declared symbol of the workspace, such as `x.a()` on an untyped `x`
  // when nothing declares `a`. Counted rather than listed, since no
  // symbol of the workspace can be behind them.
  readonly unresolved: number;
}

/** One supported file as the model hands it to an analyzer. */
export interface SourceInput {
  readonly path: string;
  readonly contentId: string;
  // The decoded text, or why there is none.
  readonly text: string | null;
  readonly unreadable: 'encoding' | 'too-large' | null;
  // Bytes in the stored file, so offsets can be given in bytes.
  readonly bytes: number;
}

/** What an analyzer run did, so a caller can see the update was incremental. */
export interface AnalysisWork {
  // Files whose text was parsed in this run, not found parsed in a cache.
  readonly parsed: readonly string[];
  // Files whose references, calls and imports were worked out again.
  readonly resolved: readonly string[];
  // Analyzed files whose results were kept from the previous run.
  readonly reused: number;
}

/** One revision's structure as an analyzer sees it. */
export interface Structure {
  readonly analyzer: AnalyzerVersion;
  readonly files: ReadonlyMap<string, FileAnalysis>;
  readonly work: AnalysisWork;
}

export interface FileComparison {
  readonly classification: 'logical' | 'comment-only' | 'formatting';
  // Locator keys whose declaration syntax changed, including overloads.
  readonly modified: readonly string[];
}

/**
 * A language family's adapter. `analyze` is given every supported file of
 * a revision and the structure it returned for the previous revision of the
 * same workspace, so it can reuse what the changes did not affect. It must
 * answer exactly what a run from nothing would answer.
 */
export interface Analyzer {
  readonly version: AnalyzerVersion;
  supports(path: string): boolean;
  analyze(request: AnalysisRequest): Structure;
  // Find local imports when opening a model rooted at selected paths.
  dependencies?(
    partition: string,
    input: SourceInput,
    exists: (path: string) => boolean
  ): Iterable<string>;
  // Compare parsed files from two positions without guessing at comment
  // boundaries in string literals, templates or regular expressions.
  classify?(
    before: Structure,
    after: Structure,
    path: string
  ): FileComparison | null;
  mentions?(
    structure: Structure,
    name: string,
    limit: number
  ): readonly (Span & { path: string })[];
}

export interface AnalysisRequest {
  // Whose data this is; results are only ever reused within one partition.
  readonly partition: string;
  readonly files: ReadonlyMap<string, SourceInput>;
  readonly rules: RepositoryRules;
  readonly previous: Structure | null;
  // The paths whose content or rules changed since `previous`.
  readonly changed: ReadonlySet<string>;
}

// --- Repository rules -------------------------------------------------------

/**
 * The checked-in rules that decide which files are generated or excluded:
 * the repository's root `.gitattributes`. `linguist-generated` marks a path
 * generated, as GitHub reads it, and `-thaddeus-analyze` (or
 * `thaddeus-analyze=false`) keeps a path out of analysis, for fixtures that
 * are invalid on purpose. A later line wins over an earlier one, as in Git.
 */
export interface RepositoryRules {
  generated(path: string): boolean;
  excluded(path: string): boolean;
}

export const RULES_PATH = '.gitattributes';

/**
 * Parses the root `.gitattributes` from its bytes, which Git reads without
 * decoding them; null means the file is absent.
 */
export function repositoryRules(bytes: Uint8Array | null): RepositoryRules {
  // Lines as Git's attr.c reads a file: one CR before an LF is dropped and
  // a UTF-8 byte order mark opening the file is skipped; blanks are space,
  // tab, CR and LF; a line of 2048 bytes or more, or with an attribute token
  // Git does not accept, is ignored whole; `[attr]name …` defines a macro,
  // and Git defines `binary` itself; a negative pattern is ignored. The text
  // is kept as one character per byte, so lengths and patterns are bytes.
  const lines: { match: (path: string) => boolean; tokens: string[] }[] = [];
  const macros = new Map<string, string[]>([
    ['binary', ['-diff', '-merge', '-text']],
  ]);
  const body = byteString(bytes ?? new Uint8Array()).replace(
    /^\xEF\xBB\xBF/,
    ''
  );
  const all = body.split('\n');
  for (const [i, whole] of all.entries()) {
    // Git reads a line as a C string: it ends at a NUL byte, and its length
    // is measured to there. Only a line an LF ends loses a CR before it.
    const ended =
      i < all.length - 1 && whole.endsWith('\r') ? whole.slice(0, -1) : whole;
    const nul = ended.indexOf('\0');
    const raw = nul === -1 ? ended : ended.slice(0, nul);
    if (raw.length >= 2048) continue;
    const line = raw.replace(BLANK_START, '');
    if (line === '' || line.startsWith('#')) continue;
    const split = splitPattern(line);
    if (split === null) continue;
    const { pattern, attributes } = split;
    if (!attributes.every(validAttribute)) continue;
    if (pattern.length > MACRO.length && pattern.startsWith(MACRO)) {
      const name = pattern.slice(MACRO.length);
      if (validName(name)) macros.set(name, attributes);
      continue;
    }
    if (pattern.startsWith('!')) continue;
    lines.push({ match: attributePattern(pattern), tokens: attributes });
  }
  // A path's attributes as Git's fill works them out: the matching lines,
  // last first; on each line its tokens, last first; an attribute keeps the
  // first value it is given, and a macro given `set` fills in what it stands
  // for the same way. Each attribute is set once, so expansion is bounded.
  const evaluate = (path: string): Map<string, AttributeValue> => {
    const state = new Map<string, AttributeValue>();
    const fill = (tokens: readonly string[]): void => {
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        const { name, value } = parseToken(tokens[i]);
        if (state.has(name)) continue;
        state.set(name, value);
        const macro = macros.get(name);
        if (value === true && macro !== undefined) fill(macro);
      }
    };
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (line.match(path)) fill(line.tokens);
    }
    return state;
  };
  return {
    generated: (path) => {
      const value = evaluate(path).get('linguist-generated');
      return value === true || (typeof value === 'string' && value !== 'false');
    },
    excluded: (path) => {
      const value = evaluate(path).get('thaddeus-analyze');
      return value === false || value === 'false';
    },
  };
}

// An attribute's state on a path: set, unset, a value, or unspecified
// (null, as `!attr` leaves it).
type AttributeValue = boolean | string | null;

// `attr` sets, `-attr` unsets and `!attr` unspecifies (any `=value` after
// either is ignored, as in Git), `attr=value` gives a value.
function parseToken(token: string): { name: string; value: AttributeValue } {
  const prefix = token[0];
  const rest = prefix === '-' || prefix === '!' ? token.slice(1) : token;
  const equals = rest.indexOf('=');
  const name = equals === -1 ? rest : rest.slice(0, equals);
  if (prefix === '-') return { name, value: false };
  if (prefix === '!') return { name, value: null };
  return { name, value: equals === -1 ? true : rest.slice(equals + 1) };
}

const MACRO = '[attr]';
const BLANK = /[ \t\r\n]+/;
const BLANK_START = /^[ \t\r\n]+/;
const BLANK_EDGES = /^[ \t\r\n]+|[ \t\r\n]+$/g;

// An attribute name as Git's attr_name_valid accepts it, without the
// reserved `builtin_` prefix.
function validName(name: string): boolean {
  return (
    /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(name) && !name.startsWith('builtin_')
  );
}

// `attr`, `-attr`, `!attr` or `attr=value`, with a valid name.
function validAttribute(token: string): boolean {
  const body =
    token.startsWith('-') || token.startsWith('!') ? token.slice(1) : token;
  const equals = body.indexOf('=');
  return validName(equals === -1 ? body : body.slice(0, equals));
}

// A line's pattern and its attributes. A pattern may be quoted C-style, as
// Git writes paths with spaces or bytes outside ASCII: `"my file.ts" attr`.
// A quote Git cannot read is part of an unquoted pattern, as in Git.
function splitPattern(
  line: string
): { pattern: string; attributes: string[] } | null {
  if (line.startsWith('"')) {
    const quoted = unquote(line);
    if (quoted !== null) {
      const rest = line.slice(quoted.end).replace(BLANK_EDGES, '');
      return {
        pattern: quoted.text,
        attributes: rest === '' ? [] : rest.split(BLANK),
      };
    }
  }
  const [pattern, ...attributes] = line.replace(BLANK_EDGES, '').split(BLANK);
  return pattern === undefined ? null : { pattern, attributes };
}

// Bytes as a string of one character per byte, which the rules are parsed
// as: Git reads them as bytes, whatever their encoding.
function byteString(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}

// Git's C-style unquoting of a string that opens with `"`, over a byte
// string: the bytes and where the closing quote ends, or null when Git
// would not accept it. Git uses the pattern as a C string, so it ends at an
// escaped NUL.
function unquote(line: string): { text: string; end: number } | null {
  const escapes: Record<string, number> = {
    a: 7,
    b: 8,
    f: 12,
    n: 10,
    r: 13,
    t: 9,
    v: 11,
    '\\': 92,
    '"': 34,
  };
  const bytes: number[] = [];
  let i = 1;
  while (i < line.length) {
    const c = line[i];
    if (c === '"') {
      const nul = bytes.indexOf(0);
      const text = String.fromCharCode(
        ...(nul === -1 ? bytes : bytes.slice(0, nul))
      );
      return { text, end: i + 1 };
    }
    if (c !== '\\') {
      bytes.push(line.charCodeAt(i));
      i += 1;
      continue;
    }
    const next = line[i + 1];
    if (next === undefined) return null;
    const octal = /^[0-3][0-7]{2}/.exec(line.slice(i + 1));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 4;
    } else if (next in escapes) {
      bytes.push(escapes[next]);
      i += 2;
    } else {
      return null;
    }
  }
  return null;
}

// A gitattributes pattern, matched as Git matches it against a file path.
// One with a slash other than a trailing one matches the whole path, from
// the root; one without matches the file name. One that ends with a slash
// names directories only, and attributes never reach the files below a
// directory, so it matches no file: `dir/**` covers a directory's files.
// The pattern is a byte string; a path is matched as its UTF-8 bytes.
function attributePattern(pattern: string): (path: string) => boolean {
  if (pattern.endsWith('/')) return () => false;
  const encoder = new TextEncoder();
  const whole = pattern.includes('/');
  const rooted = whole && pattern.startsWith('/') ? pattern.slice(1) : pattern;
  const glob = Uint8Array.from(rooted, (c) => c.charCodeAt(0));
  return (path) => {
    const text = whole ? path : path.slice(path.lastIndexOf('/') + 1);
    return wildmatch(glob, 0, encoder.encode(text), 0, whole) === MATCH;
  };
}

const MATCH = 0;
const NO_MATCH = 1;
const ABORT_ALL = -1;
const ABORT_TO_STARSTAR = -2;
const SLASH = 0x2f;
const STAR = 0x2a;
const BACKSLASH = 0x5c;

// The character classes `[[:name:]]` names, over ASCII bytes.
const CLASSES: Record<string, (c: number) => boolean> = {
  alnum: (c) => isAlpha(c) || isDigit(c),
  alpha: (c) => isAlpha(c),
  blank: (c) => c === 0x20 || c === 0x09,
  cntrl: (c) => c < 0x20 || c === 0x7f,
  digit: (c) => isDigit(c),
  graph: (c) => c > 0x20 && c < 0x7f,
  lower: (c) => c >= 0x61 && c <= 0x7a,
  print: (c) => c >= 0x20 && c < 0x7f,
  punct: (c) => c > 0x20 && c < 0x7f && !isAlpha(c) && !isDigit(c),
  space: (c) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d,
  upper: (c) => c >= 0x41 && c <= 0x5a,
  xdigit: (c) =>
    isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66),
};
function isAlpha(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}
function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

// A port of Git's wildmatch (wildmatch.c) over bytes, without case
// folding. `pathname` is WM_PATHNAME: `*` and `?` stop at slashes, and `**`
// crosses them only as a whole path segment; elsewhere `**` is `*`.
function wildmatch(
  p: Uint8Array,
  pi: number,
  text: Uint8Array,
  ti: number,
  pathname: boolean
): number {
  for (; pi < p.length; ti += 1, pi += 1) {
    let pc = p[pi];
    const tc = ti < text.length ? text[ti] : -1;
    if (tc === -1 && pc !== STAR) return ABORT_ALL;
    if (pc === BACKSLASH) {
      pi += 1;
      pc = pi < p.length ? p[pi] : -1;
      if (tc !== pc) return NO_MATCH;
      continue;
    }
    if (pc === 0x3f) {
      if (pathname && tc === SLASH) return NO_MATCH;
      continue;
    }
    if (pc === STAR) {
      let matchSlash: boolean;
      pi += 1;
      if (p[pi] === STAR) {
        const before = pi - 2;
        while (p[pi + 1] === STAR) pi += 1;
        pi += 1;
        if (
          (before < 0 || p[before] === SLASH) &&
          (pi >= p.length ||
            p[pi] === SLASH ||
            (p[pi] === BACKSLASH && p[pi + 1] === SLASH))
        ) {
          if (
            p[pi] === SLASH &&
            wildmatch(p, pi + 1, text, ti, pathname) === MATCH
          ) {
            return MATCH;
          }
          matchSlash = true;
        } else {
          matchSlash = !pathname;
        }
      } else {
        matchSlash = !pathname;
      }
      if (pi >= p.length) {
        if (!matchSlash && text.indexOf(SLASH, ti) !== -1) return NO_MATCH;
        return MATCH;
      }
      if (!matchSlash && p[pi] === SLASH) {
        const slash = text.indexOf(SLASH, ti);
        if (slash === -1) return NO_MATCH;
        ti = slash;
        continue;
      }
      for (;;) {
        if (ti >= text.length) break;
        const next = p[pi];
        if (
          next !== STAR &&
          next !== 0x3f &&
          next !== 0x5b &&
          next !== BACKSLASH
        ) {
          while (
            ti < text.length &&
            (matchSlash || text[ti] !== SLASH) &&
            text[ti] !== next
          ) {
            ti += 1;
          }
          if (ti >= text.length || text[ti] !== next) {
            return matchSlash ? ABORT_ALL : ABORT_TO_STARSTAR;
          }
        }
        const matched = wildmatch(p, pi, text, ti, pathname);
        if (matched !== NO_MATCH) {
          if (!matchSlash || matched !== ABORT_TO_STARSTAR) return matched;
        } else if (!matchSlash && text[ti] === SLASH) {
          return ABORT_TO_STARSTAR;
        }
        ti += 1;
      }
      return ABORT_ALL;
    }
    if (pc === 0x5b) {
      pi += 1;
      pc = pi < p.length ? p[pi] : -1;
      const negated = pc === 0x21 || pc === 0x5e;
      if (negated) {
        pi += 1;
        pc = pi < p.length ? p[pi] : -1;
      }
      let previous = -1;
      let matched = false;
      do {
        if (pc === -1) return ABORT_ALL;
        if (pc === BACKSLASH) {
          pi += 1;
          pc = pi < p.length ? p[pi] : -1;
          if (pc === -1) return ABORT_ALL;
          if (tc === pc) matched = true;
        } else if (
          pc === 0x2d &&
          previous > 0 &&
          pi + 1 < p.length &&
          p[pi + 1] !== 0x5d
        ) {
          pi += 1;
          pc = p[pi];
          if (pc === BACKSLASH) {
            pi += 1;
            pc = pi < p.length ? p[pi] : -1;
            if (pc === -1) return ABORT_ALL;
          }
          if (tc <= pc && tc >= previous) matched = true;
          pc = 0;
        } else if (pc === 0x5b && p[pi + 1] === 0x3a) {
          const start = pi + 2;
          let end = start;
          while (end < p.length && p[end] !== 0x5d) end += 1;
          if (end >= p.length) return ABORT_ALL;
          if (end - start - 1 < 0 || p[end - 1] !== 0x3a) {
            // No `:]`: an ordinary `[` in the set.
            pi = start - 2;
            pc = 0x5b;
            if (tc === pc) matched = true;
          } else {
            const name = String.fromCharCode(...p.subarray(start, end - 1));
            // Only the classes Git knows: `[[:constructor:]]` is no class.
            const test = Object.hasOwn(CLASSES, name)
              ? CLASSES[name]
              : undefined;
            if (test === undefined) return ABORT_ALL;
            if (tc !== -1 && test(tc)) matched = true;
            pi = end;
            pc = 0;
          }
        } else if (tc === pc) {
          matched = true;
        }
        previous = pc;
        pi += 1;
        pc = pi < p.length ? p[pi] : -1;
      } while (pc !== 0x5d);
      if (matched === negated || (pathname && tc === SLASH)) return NO_MATCH;
      continue;
    }
    if (tc !== pc) return NO_MATCH;
  }
  return ti < text.length ? NO_MATCH : MATCH;
}

// A generated marker in the first lines of a file: `@generated`, as Meta's
// tools and many generators write it, or Go's `Code generated … DO NOT EDIT.`
const MARKER_BYTES = 2048;

/** True when the start of a file carries a generated marker. */
export function hasGeneratedMarker(text: string): boolean {
  // The first 2 KiB of the file's bytes, not of its UTF-16 code units.
  const start = new TextEncoder().encode(text.slice(0, MARKER_BYTES));
  const head =
    start.length <= MARKER_BYTES
      ? text.slice(0, MARKER_BYTES)
      : new TextDecoder().decode(start.subarray(0, MARKER_BYTES));
  return (
    /@generated\b/.test(head) ||
    /^\s*(?:\/\/|\/\*|\*|#)?\s*Code generated .* DO NOT EDIT\.\s*(?:\*\/)?\s*$/m.test(
      head
    )
  );
}
