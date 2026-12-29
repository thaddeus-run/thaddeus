import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import ts from 'typescript';

import {
  type Ambiguity,
  type AnalysisRequest,
  type AnalysisWork,
  type Analyzer,
  type AnalyzerVersion,
  type Call,
  type Declaration,
  type Diagnostic,
  type FileAnalysis,
  type FileComparison,
  hasGeneratedMarker,
  type Import,
  type Locator,
  locatorKey,
  type Reference,
  type SourceInput,
  type Span,
  type Structure,
  type SymbolKind,
} from './analysis';

// The TypeScript and JavaScript adapter (THA-36), the first language family
// the semantic authority design proposes. It runs the TypeScript compiler's
// parser, binder and checker over the files of one revision plus the
// compiler's own standard library declarations, and nothing else: no
// node_modules, no tsconfig. The library files are hashed into the analyzer
// version, so a result is a function of the revision and that version
// alone, which is what makes identity rebuildable after a restart.
//
// Work per revision is incremental. Parsed files are kept by path and
// content id, so a file is parsed once. References, calls and imports are
// worked out again only for files a change can affect: the changed files,
// every file that imports one of them directly or through other imports,
// and every file when a changed file declares into the global scope.
// Everything else keeps its previous result.
//
// Imported via `@thaddeus.run/graph/typescript`, so code that only needs
// the model's types never loads the compiler.

// Raise when this adapter's output for the same files changes. It is part
// of the analyzer version, which every graph answer carries.
const ADAPTER = 3;

const EXTENSIONS: readonly string[] = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];

// Analyzed files go through the compiler at most this large.
export const MAX_ANALYZED_BYTES: number = 2 * 1024 * 1024;
// At most this many diagnostics are kept per file.
const MAX_DIAGNOSTICS = 20;

// Repository files live under ROOT and library files under LIB, so no
// repository path can stand in for a library file.
const ROOT = '/r/';
const LIB = '/lib/';
// The library the analyzer checks against: ES next with the DOM, whose
// declarations cover the globals most code touches (`console`, `fetch`).
export const DEFAULT_LIB = 'lib.esnext.full.d.ts';

const toName = (path: string): string => `${ROOT}${path}`;
const fromName = (name: string): string | null =>
  name.startsWith(ROOT) ? name.slice(ROOT.length) : null;

// Options for parsing alone, which needs no library.
const OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  checkJs: false,
  noLib: true,
  noResolve: true,
  types: [],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  jsx: ts.JsxEmit.Preserve,
  allowImportingTsExtensions: true,
  allowArbitraryExtensions: false,
  resolveJsonModule: false,
  noEmit: true,
  skipLibCheck: true,
};

// Options for the checked program: the same, with the library.
const PROGRAM_OPTIONS: ts.CompilerOptions = { ...OPTIONS, noLib: false };

// The compiler's binder, which a program runs on every file before checking
// and skips for a file already bound. The adapter runs it as soon as a file
// is parsed, so declarations follow the binder's own decisions: whether a
// JavaScript file is CommonJS, what it exports, and what it adds to the
// global scope. It is not in the compiler's public typings; the version in
// every answer names the compiler that ran.
const bindSourceFile = (
  ts as unknown as {
    bindSourceFile?: (file: ts.SourceFile, options: ts.CompilerOptions) => void;
  }
).bindSourceFile;

// What the binder records on a file: its module symbol, the node that made
// it CommonJS, and the globals its assignments add (`Site.a = …` in a
// JavaScript file that does not declare `Site`).
interface BoundFile {
  readonly locals?: ts.SymbolTable;
  readonly symbol?: ts.Symbol;
  readonly commonJsModuleIndicator?: ts.Node;
  readonly jsGlobalAugmentations?: ReadonlyMap<string, ts.Symbol>;
}

/**
 * The library files the default library needs, read from the installed
 * compiler: a file name such as `lib.es5.d.ts` to its text. Only where the
 * compiler can read files itself (Node, Bun); a host without a file system
 * passes the texts to the analyzer instead.
 */
export function installedLib(root: string = DEFAULT_LIB): Map<string, string> {
  const system = ts.sys as ts.System | undefined;
  if (system === undefined) {
    throw new Error('this runtime cannot read the TypeScript library files');
  }
  const file = ts.getDefaultLibFilePath({});
  const directory = file.slice(0, file.lastIndexOf('/') + 1);
  return libClosure(root, (name) => system.readFile(`${directory}${name}`));
}

/** The library files `root` references, transitively, read through `read`. */
export function libClosure(
  root: string,
  read: (name: string) => string | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  const queue = [root];
  while (queue.length > 0) {
    const name = queue.pop() as string;
    if (out.has(name)) continue;
    const text = read(name);
    if (text === undefined) throw new Error(`missing library file ${name}`);
    out.set(name, text);
    queue.push(...libReferences(text));
  }
  return out;
}

/**
 * As `libClosure`, for a host that loads each file asynchronously, so it
 * loads only the files `root` needs.
 */
export async function libClosureAsync(
  root: string,
  read: (name: string) => Promise<string | undefined>
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const queue = [root];
  while (queue.length > 0) {
    const name = queue.pop() as string;
    if (out.has(name)) continue;
    const text = await read(name);
    if (text === undefined) throw new Error(`missing library file ${name}`);
    out.set(name, text);
    queue.push(...libReferences(text));
  }
  return out;
}

// The library files a library file names with `/// <reference lib>`.
function libReferences(text: string): string[] {
  return ts
    .preProcessFile(text, true, true)
    .libReferenceDirectives.map(
      (ref) => `lib.${ref.fileName.toLowerCase()}.d.ts`
    );
}

function scriptKind(path: string): ts.ScriptKind {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[mc]?js$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

// UTF-16 offsets, as the compiler counts, to byte offsets in the stored
// file. ASCII files need no table.
class ByteOffsets {
  readonly #table: Uint32Array | null;

  constructor(text: string, bytes: number) {
    if (bytes === text.length) {
      this.#table = null;
      return;
    }
    const table = new Uint32Array(text.length + 1);
    let at = 0;
    for (let i = 0; i < text.length; i += 1) {
      table[i] = at;
      const code = text.charCodeAt(i);
      if (code < 0x80) at += 1;
      else if (code < 0x800) at += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        // A surrogate pair is four bytes; its second half maps past them.
        at += 4;
        i += 1;
        if (i < text.length) table[i] = at;
      } else at += 3;
    }
    table[text.length] = at;
    this.#table = table;
  }

  at(offset: number): number {
    return this.#table === null ? offset : (this.#table[offset] ?? offset);
  }
}

// A declaration as parsing finds it, before the checker groups it.
interface Draft {
  readonly node: ts.Node;
  // For a named CommonJS export the binder sees the left side, but the
  // declaration spans the whole assignment, including its value.
  readonly extent: ts.Node;
  readonly locator: Locator;
  readonly name: Span;
  readonly whole: Span;
  readonly body?: Span;
  readonly exported: boolean;
  // Two declarations that both fill one slot at one locator do not merge:
  // two function bodies, two classes, two `let`s. Null for declarations
  // that merge, such as overload signatures, interfaces and `var`s.
  readonly slot: 'impl' | 'get' | 'set' | null;
  // The node the declared name's identifier is, when it has one.
  readonly nameNode: ts.Node | null;
  // Another node the checker declares the same symbol at: the class or
  // function expression a CommonJS export assigns, which `new A()` and
  // `A()` resolve to.
  readonly also?: ts.Node;
}

// An import as parsing finds it, before it is resolved.
interface ImportDraft {
  readonly specifier: string;
  readonly kind: Import['kind'];
  readonly span: Span;
  readonly typeOnly: boolean;
}

// One parsed file. Shared by every revision and workspace of a partition
// that holds the same path with the same content.
interface Parsed {
  readonly path: string;
  readonly contentId: string;
  readonly source: ts.SourceFile;
  readonly offsets: ByteOffsets;
  readonly diagnostics: readonly Diagnostic[];
  readonly drafts: readonly Draft[];
  readonly imports: readonly ImportDraft[];
  // Declares into the global scope: a script with top-level declarations,
  // `declare global`, an ambient module, a module augmentation, or an
  // assignment the binder adds to the globals.
  readonly global: boolean;
  readonly marker: boolean;
}

// What resolving one file found, kept between revisions while the file is
// not affected. Member and import ambiguities keep only their names, since
// their candidates depend on every file and are filled in each run.
interface Resolved {
  readonly references: readonly Reference[];
  readonly calls: readonly Call[];
  readonly imports: readonly Import[];
  readonly ambiguities: readonly Ambiguity[];
  readonly byName: readonly NamedSite[];
  // Group keys of this file's declarations, by declaration index.
  readonly groups: readonly string[];
  // The names another module can import from this file, with the groups
  // each stands for, as the checker reads the module's exports.
  readonly exports: ReadonlyMap<string, readonly string[]>;
}

interface NamedSite extends Span {
  readonly reason: 'unresolved-member' | 'unresolved-import';
  readonly name: string;
}

// What a structure needs from the run before it.
interface Internal {
  readonly partition: string;
  // Every supported path, which module resolution sees.
  readonly paths: ReadonlySet<string>;
  readonly analyzable: ReadonlySet<string>;
  readonly parsed: ReadonlyMap<string, Parsed>;
  readonly resolved: ReadonlyMap<string, Resolved>;
  // Each analyzed file's resolved import targets, for the reverse closure.
  readonly targets: ReadonlyMap<string, readonly string[]>;
  // Locators where the checker found two distinct symbols, per file.
  readonly ambiguous: ReadonlyMap<string, ReadonlySet<string>>;
}

const MEMBER_KINDS: ReadonlySet<SymbolKind> = new Set([
  'method',
  'property',
  'accessor',
  'static-method',
  'static-property',
  'static-accessor',
  'enum-member',
]);

/** A small least-recently-used map. */
class Lru<V> {
  readonly #max: number;
  readonly #map = new Map<string, V>();

  constructor(max: number) {
    this.#max = max;
  }

  get(key: string): V | undefined {
    const value = this.#map.get(key);
    if (value !== undefined) {
      this.#map.delete(key);
      this.#map.set(key, value);
    }
    return value;
  }

  set(key: string, value: V): void {
    this.#map.delete(key);
    this.#map.set(key, value);
    for (const oldest of this.#map.keys()) {
      if (this.#map.size <= this.#max) break;
      this.#map.delete(oldest);
    }
  }
}

export interface TypeScriptAnalyzerOptions {
  // How many parsed files stay cached across revisions and workspaces.
  readonly cachedFiles?: number;
  // The library files by name, `DEFAULT_LIB` and everything it references.
  // Read from the installed compiler when left out.
  readonly lib?: ReadonlyMap<string, string>;
  // The library file the others hang off.
  readonly libRoot?: string;
}

// A typedef can span several @property descriptions. Visit the nested
// types and names without copying any of the prose between them.
function tagSyntax(
  tag: ts.Node,
  source: ts.SourceFile,
  suppressed: ReadonlySet<number>
): string {
  const parts: (number | string | boolean)[] = [];
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.JSDocText || ts.isJSDocLinkLike(node))
      return;
    // A wrapped wildcard can have two star children, the line decoration
    // and the type itself. Only the final star carries the type.
    const wildcard = ts.isJSDocAllType(node);
    if (wildcard || node.kind <= ts.SyntaxKind.LastToken) {
      const start = wildcard ? node.end - 1 : node.getStart(source);
      const { line } = source.getLineAndCharacterOfPosition(start);
      if (
        node.kind === ts.SyntaxKind.AsteriskToken &&
        source.text.slice(source.getLineStarts()[line], start).trim() === ''
      )
        return;
      if (suppressed.has(line)) parts.push(-2);
      parts.push(node.kind, source.text.slice(start, node.end));
      return;
    }
    parts.push(node.kind);
    if (ts.isJSDocPropertyLikeTag(node)) parts.push(node.isBracketed);
    if (ts.isJSDocTypeLiteral(node)) parts.push(node.isArrayType);
    // getChildren includes the syntax tokens (e.g. typeof in import
    // types) that forEachChild leaves in flags on the parent.
    for (const child of node.getChildren(source)) visit(child);
    parts.push(-1);
  };
  visit(tag);
  return JSON.stringify(parts);
}

function significant(tag: ts.JSDocTag): boolean {
  return (
    !ts.isJSDocUnknownTag(tag) &&
    !ts.isJSDocAuthorTag(tag) &&
    !ts.isJSDocSeeTag(tag)
  );
}

// TypeScript looks back from each diagnostic across blank lines and
// single-line comments. Mark every token on a line a suppression can cover,
// even if an earlier token of the same statement is on another line.
function suppressedLines(source: ts.SourceFile): Set<number> {
  const { commentDirectives } = source as ts.SourceFile & {
    readonly commentDirectives?: readonly { range: ts.TextRange }[];
  };
  const lines = new Set<number>();
  if (commentDirectives === undefined) return lines;
  const starts = source.getLineStarts();
  for (const { range } of commentDirectives) {
    let line = source.getLineAndCharacterOfPosition(range.end).line + 1;
    while (line < starts.length && !lines.has(line)) {
      lines.add(line);
      const text = source.text.slice(starts[line], starts[line + 1]).trim();
      if (text !== '' && !text.startsWith('//')) break;
      line++;
    }
  }
  return lines;
}

// Keep the parse tree as well as token spelling. A newline after return can
// change the tree without changing a single token. Capture each declaration
// in the same pass so comments in a mixed edit do not change its signature.
function syntaxOf({ source, drafts }: Parsed) {
  const code: (number | string)[] = [];
  const comments: string[] = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false);
  const suppressed = suppressedLines(source);
  const signatures = new Map<string, string[]>();
  const declarations = new Map<ts.Node, Draft[]>();
  for (const draft of drafts) {
    // Destructured bindings share their initializer. Variable declarations
    // also inherit the keyword, modifiers and JSDoc on their statement.
    let node = draft.extent;
    while (ts.isBindingElement(node)) node = node.parent.parent;
    const group = declarations.get(node) ?? [];
    group.push(draft);
    declarations.set(node, group);
  }
  const visit = (node: ts.Node): void => {
    const first = code.length;
    if (ts.isJSDoc(node)) {
      for (const tag of node.tags ?? []) {
        if (significant(tag)) visit(tag);
      }
      return;
    }
    code.push(node.kind);
    if (
      node.kind >= ts.SyntaxKind.FirstJSDocTagNode &&
      node.kind <= ts.SyntaxKind.LastJSDocTagNode
    ) {
      code.push(tagSyntax(node, source, suppressed));
    } else if (node.kind > ts.SyntaxKind.LastToken) {
      for (const child of node.getChildren(source)) visit(child);
      code.push(-1);
    } else {
      const start = ts.isJsxText(node) ? node.pos : node.getStart(source);
      // Directives affect the program. A neighboring comment does not.
      if (start > node.pos) {
        scanner.setText(source.text, node.pos, start - node.pos);
        for (
          let kind = scanner.scan();
          kind !== ts.SyntaxKind.EndOfFileToken;
          kind = scanner.scan()
        ) {
          if (
            kind === ts.SyntaxKind.WhitespaceTrivia ||
            kind === ts.SyntaxKind.NewLineTrivia
          )
            continue;
          const text = scanner.getTokenText();
          if (
            /^#!|^\/\/\/\s*<(?:reference|amd-)|^(?:\/\/\/?|\/\*+|\s*\*)\s*@(?:ts-(?:ignore|expect-error|check|nocheck)|jsx(?:ImportSource|Runtime|Frag)?)\b/m.test(
              text
            )
          )
            code.push(text);
          else comments.push(text);
        }
      }
      if (
        suppressed.size > 0 &&
        suppressed.has(source.getLineAndCharacterOfPosition(start).line)
      )
        code.push(-2);
      code.push(source.text.slice(start, node.end));
    }
    const group = declarations.get(node);
    if (group === undefined) return;
    const binding = ts.isVariableDeclaration(node)
      ? [
          node.parent.flags & ts.NodeFlags.BlockScoped,
          ts.getCombinedModifierFlags(node),
          ts
            .getJSDocTags(node.parent.parent)
            .filter(significant)
            .map((tag) => tagSyntax(tag, source, suppressed)),
        ]
      : null;
    const syntax = JSON.stringify([binding, code.slice(first)]);
    for (const draft of group) {
      const key = locatorKey(draft.locator);
      const list = signatures.get(key) ?? [];
      list.push(draft.exported ? 'export' : 'local', syntax);
      signatures.set(key, list);
    }
  };
  visit(source);
  // The compiler recognizes case-insensitive pragmas such as @JSX even
  // inside prose. Compare its parsed arguments without source positions.
  if (!('pragmas' in source) || !(source.pragmas instanceof Map))
    throw new Error('TypeScript did not report comment pragmas');
  // Pragmas are grouped by name. The effective directive also captures
  // which of @ts-check and @ts-nocheck came last.
  const check = 'checkJsDirective' in source ? source.checkJsDirective : null;
  code.push(
    JSON.stringify([[...source.pragmas], check], (key, value: unknown) =>
      key === 'range' || key === 'pos' || key === 'end' ? undefined : value
    )
  );
  return {
    code: JSON.stringify(code),
    comments: JSON.stringify(comments),
    signatures,
  };
}

/**
 * The TypeScript and JavaScript analyzer: `.ts`, `.tsx`, `.mts`, `.cts`,
 * `.js`, `.jsx`, `.mjs`, `.cjs` and hand-written `.d.ts` files.
 */
export class TypeScriptAnalyzer implements Analyzer {
  readonly version: AnalyzerVersion;
  readonly #parsed: Lru<Parsed>;
  readonly #internal = new WeakMap<Structure, Internal>();
  readonly #libRoot: string;
  readonly #libText: ReadonlyMap<string, string>;
  // Library files parse once per analyzer; they hold no repository data.
  readonly #lib = new Map<string, ts.SourceFile>();

  constructor(options: TypeScriptAnalyzerOptions = {}) {
    if (typeof bindSourceFile !== 'function') {
      throw new Error(
        `typescript ${ts.version} does not expose bindSourceFile, which the analyzer runs`
      );
    }
    this.#parsed = new Lru(Math.max(1, options.cachedFiles ?? 20_000));
    this.#libRoot = options.libRoot ?? DEFAULT_LIB;
    this.#libText = options.lib ?? installedLib(this.#libRoot);
    if (!this.#libText.has(this.#libRoot)) {
      throw new Error(`the library files leave out ${this.#libRoot}`);
    }
    // The library is part of what a result depends on, so its exact text,
    // and which of its files the program starts from, are part of the
    // version.
    const digest = bytesToHex(
      blake3(
        new TextEncoder().encode(
          JSON.stringify([
            this.#libRoot,
            [...this.#libText].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ])
        )
      )
    ).slice(0, 12);
    this.version = {
      family: 'typescript',
      version: `typescript@${ts.version}+thaddeus.${ADAPTER}+lib.${digest}`,
    };
  }

  #libFile(name: string): ts.SourceFile | undefined {
    const file = name.startsWith(LIB) ? name.slice(LIB.length) : null;
    if (file === null) return undefined;
    let source = this.#lib.get(file);
    if (source === undefined) {
      const text = this.#libText.get(file);
      if (text === undefined) return undefined;
      source = ts.createSourceFile(name, text, {
        languageVersion: ts.ScriptTarget.Latest,
        jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
      });
      this.#lib.set(file, source);
    }
    return source;
  }

  supports(path: string): boolean {
    return EXTENSIONS.some((extension) => path.endsWith(extension));
  }

  // Resolve against the revision's paths before opening dependency bytes.
  *dependencies(
    partition: string,
    input: SourceInput,
    exists: (path: string) => boolean
  ): Iterable<string> {
    const host: ts.ModuleResolutionHost = {
      fileExists: (name) => {
        const path = fromName(name);
        return path !== null && this.supports(path) && exists(path);
      },
      readFile: () => undefined,
    };
    for (const draft of this.#parse(partition, input, []).imports) {
      const path = resolveSpecifier(draft, input.path, host);
      if (path !== null) yield path;
    }
  }

  classify(
    before: Structure,
    after: Structure,
    path: string
  ): FileComparison | null {
    const left = this.#internal.get(before)?.parsed.get(path);
    const right = this.#internal.get(after)?.parsed.get(path);
    if (left === undefined || right === undefined) return null;
    const a = syntaxOf(left);
    const b = syntaxOf(right);
    const modified: string[] = [];
    for (const [key, syntax] of a.signatures) {
      const next = b.signatures.get(key);
      if (
        next !== undefined &&
        (syntax.length !== next.length ||
          syntax.some((part, i) => part !== next[i]))
      )
        modified.push(key);
    }
    return {
      classification:
        a.code !== b.code || modified.length > 0
          ? 'logical'
          : a.comments === b.comments
            ? 'formatting'
            : 'comment-only',
      modified,
    };
  }

  // Report comments and literal text independently of semantic references.
  // Visiting token trivia also finds comments between two punctuation tokens.
  mentions(
    structure: Structure,
    name: string,
    limit: number
  ): readonly (Span & { path: string })[] {
    const hits: (Span & { path: string })[] = [];
    const parsed = this.#internal.get(structure)?.parsed;
    for (const [path, file] of structure.files) {
      const input = parsed?.get(path);
      if (
        file.status !== 'analyzed' ||
        input === undefined ||
        !input.source.text.includes(name)
      )
        continue;
      const { source, offsets } = input;
      const find = (pos: number, end: number): void => {
        if (end - pos < name.length || name === '') return;
        const text = source.text.slice(pos, end);
        for (
          let at = text.indexOf(name);
          at >= 0 && hits.length < limit;
          at = text.indexOf(name, at + name.length)
        ) {
          const i = at + pos;
          hits.push({
            path,
            start: offsets.at(i),
            end: offsets.at(i + name.length),
            line: source.getLineAndCharacterOfPosition(i).line + 1,
          });
        }
      };
      const visit = (node: ts.Node): void => {
        if (hits.length >= limit) return;
        if (node.kind > ts.SyntaxKind.LastToken) {
          for (const child of node.getChildren(source)) visit(child);
          return;
        }
        find(node.pos, node.getStart(source));
        if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node))
          find(node.getStart(source), node.end);
      };
      visit(source);
      if (hits.length >= limit) break;
    }
    return hits;
  }

  analyze(request: AnalysisRequest): Structure {
    const { partition, files, rules } = request;
    const before =
      request.previous === null
        ? undefined
        : this.#internal.get(request.previous);
    // A previous structure from another partition or analyzer is no base.
    const previous = before?.partition === partition ? before : undefined;
    const parsedNow: string[] = [];
    const parsed = new Map<string, Parsed>();
    const analyzable = new Set<string>();
    for (const input of files.values()) {
      if (input.text === null || rules.excluded(input.path)) continue;
      // The previous structure's parse of unchanged content first: the
      // shared cache may have dropped it for another workspace's files, and
      // a new parse would count as a change to every file importing it.
      const prior = previous?.parsed.get(input.path);
      const file =
        prior !== undefined && prior.contentId === input.contentId
          ? prior
          : this.#parse(partition, input, parsedNow);
      parsed.set(input.path, file);
      if (file.diagnostics.length === 0) analyzable.add(input.path);
    }

    // Every supported path exists for module resolution, so an import of an
    // unanalyzed file resolves to it and can be reported as such.
    const directories = new Set<string>(['/', ROOT.slice(0, -1)]);
    for (const path of files.keys()) {
      const parts = toName(path).split('/');
      for (let i = 2; i < parts.length; i += 1) {
        directories.add(parts.slice(0, i).join('/'));
      }
    }
    const repoPath = (name: string): string | undefined =>
      fromName(name) ?? undefined;
    const host: ts.CompilerHost = {
      getSourceFile: (name) => {
        const path = repoPath(name);
        if (path === undefined) return this.#libFile(name);
        return analyzable.has(path) ? parsed.get(path)?.source : undefined;
      },
      getDefaultLibFileName: () => `${LIB}${this.#libRoot}`,
      getDefaultLibLocation: () => LIB.slice(0, -1),
      writeFile: () => undefined,
      getCurrentDirectory: () => ROOT.slice(0, -1),
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (name) => {
        const path = repoPath(name);
        return path === undefined ? false : files.has(path);
      },
      readFile: (name) => {
        const path = repoPath(name);
        return path === undefined
          ? undefined
          : (files.get(path)?.text ?? undefined);
      },
      directoryExists: (name) => directories.has(name.replace(/\/$/, '')),
      realpath: (name) => name,
    };
    const resolution = ts.createModuleResolutionCache(
      ROOT.slice(0, -1),
      (n) => n,
      OPTIONS
    );
    const targetsOf = (file: Parsed): string[] =>
      file.imports.map(
        (i) => resolveSpecifier(i, file.path, host, resolution) ?? ''
      );

    // Files a change can affect: changed paths, files that started or
    // stopped analyzing, files whose imports now resolve elsewhere, and
    // everything that imports any of them, transitively.
    const changed = new Set<string>();
    for (const path of request.changed) changed.add(path);
    const paths = new Set(files.keys());
    const pathSetChanged =
      previous === undefined ||
      previous.paths.size !== paths.size ||
      [...paths].some((p) => !previous.paths.has(p));
    for (const path of analyzable) {
      if (
        previous?.analyzable.has(path) !== true ||
        previous.parsed.get(path) !== parsed.get(path)
      ) {
        changed.add(path);
      }
    }
    for (const path of previous?.analyzable ?? []) {
      if (!analyzable.has(path)) changed.add(path);
    }
    const targets = new Map<string, readonly string[]>();
    for (const path of analyzable) {
      const file = parsed.get(path) as Parsed;
      const old = previous?.targets.get(path);
      const now =
        old !== undefined && !changed.has(path) && !pathSetChanged
          ? old
          : targetsOf(file);
      targets.set(path, now);
      if (old === undefined || old.join('\n') !== now.join('\n')) {
        changed.add(path);
      }
    }
    const globalChange = [...changed].some(
      (path) =>
        parsed.get(path)?.global === true ||
        previous?.parsed.get(path)?.global === true
    );
    const affected = new Set<string>();
    if (previous === undefined || globalChange) {
      for (const path of analyzable) affected.add(path);
    } else if (changed.size > 0) {
      const importers = new Map<string, string[]>();
      for (const [path, list] of targets) {
        for (const target of list) {
          if (target === '') continue;
          const set = importers.get(target) ?? [];
          set.push(path);
          importers.set(target, set);
        }
      }
      const queue = [...changed];
      while (queue.length > 0) {
        const path = queue.pop() as string;
        if (affected.has(path)) continue;
        if (analyzable.has(path)) affected.add(path);
        for (const importer of importers.get(path) ?? []) queue.push(importer);
      }
      // A file that declares into the global scope or augments a module
      // passes what reached it on to every file, since any file may use
      // what it declares.
      if ([...affected].some((path) => parsed.get(path)?.global === true)) {
        for (const path of analyzable) affected.add(path);
      }
    }

    // One program over the analyzable files whenever anything changed. Group
    // keys and ambiguous locators are worked out for every file, since a
    // merge can change anywhere; references, calls and imports only for the
    // affected files and for files whose results name a group that moved.
    const resolved = new Map<string, Resolved>();
    const resolvedNow: string[] = [];
    let ambiguous =
      previous?.ambiguous ?? new Map<string, ReadonlySet<string>>();
    if (changed.size > 0 || previous === undefined) {
      const program = ts.createProgram({
        rootNames: [...analyzable].sort().map(toName),
        options: PROGRAM_OPTIONS,
        host,
      });
      const checker = program.getTypeChecker();
      const index = new DeclarationIndex(parsed, analyzable);
      const symbols = new Map<ts.Node, ts.Symbol | undefined>();
      const groupCache = new Map<ts.Node, string>();
      const groupFor = (node: ts.Node): string | null => {
        const found = index.byNode.get(node);
        if (found === undefined) return null;
        let group = groupCache.get(node);
        if (group === undefined) {
          group = groupOf(
            found.file.drafts[found.index],
            checker,
            index,
            symbols
          );
          groupCache.set(node, group);
        }
        return group;
      };
      const now = new Map<string, string[]>();
      const ambiguousNow = new Map<string, ReadonlySet<string>>();
      for (const path of analyzable) {
        const file = parsed.get(path) as Parsed;
        now.set(
          path,
          file.drafts.map((d) => groupFor(d.node) as string)
        );
        // Two distinct symbols at one locator, such as `let x` and `var x`
        // or a non-exported interface in two blocks of one namespace.
        const at = new Map<string, Set<ts.Symbol>>();
        for (const draft of file.drafts) {
          const symbol = symbols.get(draft.node);
          if (symbol === undefined) continue;
          const key = locatorKey(draft.locator);
          const set = at.get(key) ?? new Set<ts.Symbol>();
          set.add(symbol);
          at.set(key, set);
        }
        const twice = new Set<string>();
        for (const [key, set] of at) if (set.size > 1) twice.add(key);
        ambiguousNow.set(path, twice);
      }
      ambiguous = ambiguousNow;
      if (previous !== undefined) {
        // Group keys that some declaration no longer carries.
        const before = new Map<string, string>();
        for (const [path, result] of previous.resolved) {
          const file = previous.parsed.get(path);
          file?.drafts.forEach((d, i) => {
            const group = result.groups[i];
            if (group !== undefined) before.set(locatorKey(d.locator), group);
          });
        }
        const moved = new Set<string>();
        for (const path of analyzable) {
          const file = parsed.get(path) as Parsed;
          const groups = now.get(path) as string[];
          let differs = false;
          file.drafts.forEach((d, i) => {
            const old = before.get(locatorKey(d.locator));
            if (old !== undefined && old !== groups[i]) {
              moved.add(old);
              differs = true;
            }
          });
          if (differs) affected.add(path);
        }
        if (moved.size > 0) {
          for (const path of analyzable) {
            if (affected.has(path)) continue;
            const kept = previous.resolved.get(path);
            if (kept !== undefined && names(kept, moved)) affected.add(path);
          }
        }
      }
      for (const path of [...affected].sort()) {
        const file = parsed.get(path) as Parsed;
        resolved.set(
          path,
          resolveFile(file, {
            checker,
            groupFor,
            targets: targets.get(path) ?? [],
            analyzable,
            paths,
            groups: now.get(path) as string[],
          })
        );
        resolvedNow.push(path);
      }
    }
    for (const path of analyzable) {
      if (resolved.has(path)) continue;
      const kept = previous?.resolved.get(path);
      if (kept === undefined) {
        throw new Error(`no previous resolution for ${path}`);
      }
      resolved.set(path, kept);
    }

    const out = assemble(files, parsed, analyzable, resolved, rules, ambiguous);
    const work: AnalysisWork = {
      parsed: parsedNow.sort(),
      resolved: resolvedNow,
      reused: analyzable.size - resolvedNow.length,
    };
    const structure: Structure = {
      analyzer: this.version,
      files: out,
      work,
    };
    this.#internal.set(structure, {
      partition,
      paths,
      analyzable,
      parsed,
      resolved,
      targets,
      ambiguous,
    });
    return structure;
  }

  #parse(partition: string, input: SourceInput, parsedNow: string[]): Parsed {
    const key = `${partition}\0${input.path}\0${input.contentId}`;
    const cached = this.#parsed.get(key);
    if (cached !== undefined) return cached;
    const file = parse(input);
    this.#parsed.set(key, file);
    parsedNow.push(input.path);
    return file;
  }
}

function resolveSpecifier(
  draft: ImportDraft,
  from: string,
  host: ts.ModuleResolutionHost,
  cache?: ts.ModuleResolutionCache
): string | null {
  if (draft.kind === 'reference') {
    const base = from.split('/').slice(0, -1);
    const parts = [...base];
    for (const part of draft.specifier.split('/')) {
      if (part === '..') {
        // A path that climbs out of the repository names nothing in it.
        if (parts.length === 0) return null;
        parts.pop();
      } else if (part !== '.' && part !== '') {
        parts.push(part);
      }
    }
    const path = parts.join('/');
    return host.fileExists(toName(path)) ? path : null;
  }
  const result = ts.resolveModuleName(
    draft.specifier,
    toName(from),
    OPTIONS,
    host,
    cache
  );
  const name = result.resolvedModule?.resolvedFileName;
  return name === undefined ? null : fromName(name);
}

function isExternal(specifier: string): boolean {
  return !specifier.startsWith('.') && !specifier.startsWith('/');
}

// --- Parsing ------------------------------------------------------------------

function parse(input: SourceInput): Parsed {
  const text = input.text as string;
  const source = ts.createSourceFile(
    toName(input.path),
    text,
    {
      languageVersion: ts.ScriptTarget.Latest,
      jsDocParsingMode: ts.JSDocParsingMode.ParseForTypeInfo,
    },
    true,
    scriptKind(input.path)
  );
  bindSourceFile?.(source, PROGRAM_OPTIONS);
  const offsets = new ByteOffsets(text, input.bytes);
  const span = (start: number, end: number): Span => ({
    start: offsets.at(start),
    end: offsets.at(end),
    line: source.getLineAndCharacterOfPosition(start).line + 1,
  });
  // The compiler's syntactic diagnostics, which for JavaScript include
  // TypeScript-only syntax. A single-file program costs no checker.
  const single = ts.createProgram({
    rootNames: [source.fileName],
    options: OPTIONS,
    host: {
      getSourceFile: (name) => (name === source.fileName ? source : undefined),
      getDefaultLibFileName: () => `${LIB}${DEFAULT_LIB}`,
      writeFile: () => undefined,
      getCurrentDirectory: () => ROOT.slice(0, -1),
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (name) => name === source.fileName,
      readFile: () => undefined,
    },
  });
  const diagnostics = single
    .getSyntacticDiagnostics(source)
    .slice(0, MAX_DIAGNOSTICS)
    .map((d) => {
      const start = d.start ?? 0;
      return {
        ...span(start, start + (d.length ?? 0)),
        message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
      };
    });
  const { drafts, global } = declarationsOf(source, input.path, span);
  return {
    path: input.path,
    contentId: input.contentId,
    source,
    offsets,
    diagnostics,
    drafts,
    imports: importsOf(source, span),
    global,
    marker: hasGeneratedMarker(text),
  };
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === kind)
  );
}

// The JSDoc comments attached to a node. Types and links in them are code
// in JavaScript files.
function jsDocOf(node: ts.Node): readonly ts.Node[] {
  return (node as { jsDoc?: readonly ts.Node[] }).jsDoc ?? [];
}

// The text of a declared name, or null for a computed one.
function nameText(name: ts.Node | undefined): string | null {
  if (name === undefined) return null;
  // `['open']() {}` and `[0]() {}` name their members statically.
  if (ts.isComputedPropertyName(name)) {
    const inner = name.expression;
    return ts.isStringLiteralLike(inner) || ts.isNumericLiteral(inner)
      ? inner.text
      : null;
  }
  if (
    ts.isIdentifier(name) ||
    ts.isPrivateIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

function bindingNames(name: ts.BindingName, out: ts.Identifier[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) bindingNames(element.name, out);
  }
}

// The declarations identity covers: top-level declarations, class and
// interface members, enum members and namespace members (section 6).
// Declarations inside function bodies are locals and have no locator.
function declarationsOf(
  source: ts.SourceFile,
  path: string,
  span: (start: number, end: number) => Span
): {
  drafts: Draft[];
  global: boolean;
} {
  const drafts: Draft[] = [];
  const bound = source as unknown as BoundFile;
  const commonJs = bound.commonJsModuleIndicator !== undefined;
  const isModule = ts.isExternalModule(source) || commonJs;
  let global = false;
  // Local names a module exports by `export { a }` or `export default a`.
  const exportedNames = new Set<string>();
  for (const statement of source.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier === undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        exportedNames.add((element.propertyName ?? element.name).text);
      }
    }
    if (ts.isExportAssignment(statement) && statement.isExportEquals !== true) {
      const expression = bare(statement.expression);
      if (ts.isIdentifier(expression)) exportedNames.add(expression.text);
    }
  }
  const add = (
    node: ts.Node,
    nameNode: ts.Node | null,
    name: string,
    kind: SymbolKind,
    container: readonly string[],
    exported: boolean,
    slot: Draft['slot'],
    extent: ts.Node = node,
    also?: ts.Node
  ): void => {
    const start = node.getStart(source);
    const at = nameNode ?? node;
    const value =
      ts.isVariableDeclaration(node) && node.initializer !== undefined
        ? bare(node.initializer)
        : (also ?? node);
    const body =
      ts.isFunctionDeclaration(value) ||
      ts.isMethodDeclaration(value) ||
      ts.isFunctionExpression(value) ||
      ts.isArrowFunction(value)
        ? value.body
        : undefined;
    drafts.push({
      ...(also === undefined ? {} : { also }),
      node,
      extent,
      nameNode,
      locator: { path, container, name, kind },
      name: span(at.getStart(source), nameNode === null ? start : at.end),
      whole: span(extent.getStart(source), extent.end),
      ...(body === undefined
        ? {}
        : { body: span(body.getStart(source), body.end) }),
      exported,
      slot,
    });
  };

  const members = (
    list: ts.NodeArray<ts.ClassElement | ts.TypeElement>,
    container: readonly string[]
  ): void => {
    for (const member of list) {
      const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
      const prefix = isStatic ? 'static-' : '';
      if (ts.isConstructorDeclaration(member)) {
        for (const parameter of member.parameters) {
          if (
            ts.isParameterPropertyDeclaration(parameter, member) &&
            ts.isIdentifier(parameter.name)
          ) {
            add(
              parameter,
              parameter.name,
              parameter.name.text,
              'property',
              container,
              false,
              'impl'
            );
          }
        }
        continue;
      }
      const name = nameText(member.name);
      if (name === null || member.name === undefined) continue;
      if (ts.isMethodDeclaration(member) || ts.isMethodSignature(member)) {
        const body =
          ts.isMethodDeclaration(member) && member.body !== undefined;
        add(
          member,
          member.name,
          name,
          `${prefix}method` as SymbolKind,
          container,
          false,
          body ? 'impl' : null
        );
      } else if (
        ts.isPropertyDeclaration(member) ||
        ts.isPropertySignature(member)
      ) {
        add(
          member,
          member.name,
          name,
          `${prefix}property` as SymbolKind,
          container,
          false,
          ts.isPropertyDeclaration(member) ? 'impl' : null
        );
      } else if (
        ts.isGetAccessorDeclaration(member) ||
        ts.isSetAccessorDeclaration(member)
      ) {
        add(
          member,
          member.name,
          name,
          `${prefix}accessor` as SymbolKind,
          container,
          false,
          member.body === undefined
            ? null
            : ts.isGetAccessorDeclaration(member)
              ? 'get'
              : 'set'
        );
      }
    }
  };

  // `module.exports = class { … }` or `= function () {}`, also in a chain
  // such as `exports = module.exports = function app() {}`: the module's own
  // value, declared at the assignment as the binder declares it, like
  // `export =` of an expression. Assigned again, it is the same symbol, as
  // `exports.x` is.
  const moduleValue = (start: ts.Expression): void => {
    if (!commonJs) return;
    let at: ts.Expression = start;
    while (
      ts.isBinaryExpression(at) &&
      at.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const assignment = at as {
        symbol?: ts.Symbol & { parent?: ts.Symbol };
      };
      if (
        assignment.symbol?.parent !== undefined &&
        assignment.symbol.parent === bound.symbol &&
        isModuleExports(at.left)
      ) {
        let value: ts.Expression = bare(at.right);
        while (
          ts.isBinaryExpression(value) &&
          value.operatorToken.kind === ts.SyntaxKind.EqualsToken
        ) {
          value = bare(value.right);
        }
        const kind: SymbolKind | null =
          ts.isArrowFunction(value) || ts.isFunctionExpression(value)
            ? 'function'
            : ts.isClassExpression(value)
              ? 'class'
              : null;
        if (kind !== null) {
          add(at, null, 'export=', kind, [], true, null, at, value);
          if (ts.isClassExpression(value)) {
            members(value.members, ['export=']);
          }
        }
        return;
      }
      at = bare(at.right);
    }
  };

  // The variables of a `var`, `let` or `const` list: a statement's, or a
  // `var` in a `for` head, which no export can carry.
  const variables = (
    statement: ts.VariableStatement | ts.VariableDeclarationList,
    container: readonly string[],
    top: boolean
  ): void => {
    const list = ts.isVariableStatement(statement)
      ? statement.declarationList
      : statement;
    const flags = list.flags;
    const scoped =
      (flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !==
      0;
    const exported =
      ts.isVariableStatement(statement) &&
      hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    for (const declaration of list.declarations) {
      const names: ts.Identifier[] = [];
      bindingNames(declaration.name, names);
      for (const id of names) {
        const node = ts.isIdentifier(declaration.name)
          ? declaration
          : id.parent;
        add(
          node,
          id,
          id.text,
          'variable',
          container,
          exported || (top && exportedNames.has(id.text)),
          scoped ? 'impl' : null
        );
      }
      // `const A = class { foo() {} }` declares A's members too, also in
      // parentheses or under `as`.
      const initializer =
        declaration.initializer === undefined
          ? undefined
          : bare(declaration.initializer);
      if (
        ts.isIdentifier(declaration.name) &&
        initializer !== undefined &&
        ts.isClassExpression(initializer)
      ) {
        members(initializer.members, [...container, declaration.name.text]);
      }
    }
  };

  // `/** @typedef {…} Name */` and `@callback` in JavaScript declare a type
  // at the top of the file, as a type alias does: exported from a module,
  // global in a script. A qualified name such as `A.Item` is left out.
  const javaScript = /\.[cm]?jsx?$/.test(path);
  const jsDocTypes = (node: ts.Node): void => {
    if (!javaScript) return;
    for (const doc of jsDocOf(node)) {
      for (const tag of (doc as ts.JSDoc).tags ?? []) {
        if (
          (ts.isJSDocTypedefTag(tag) || ts.isJSDocCallbackTag(tag)) &&
          tag.name !== undefined &&
          (tag.fullName === undefined || ts.isIdentifier(tag.fullName))
        ) {
          add(tag, tag.name, tag.name.text, 'type', [], isModule, 'impl');
        }
      }
    }
  };

  const statements = (
    list: ts.NodeArray<ts.Statement>,
    container: readonly string[],
    top: boolean
  ): void => {
    for (const statement of list) {
      if (top) jsDocTypes(statement);
      const exported =
        hasModifier(statement, ts.SyntaxKind.ExportKeyword) ||
        (top && isModule && 'name' in statement
          ? exportedNames.has(nameText(statement.name as ts.Node) ?? '')
          : false);
      const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
      if (ts.isFunctionDeclaration(statement)) {
        const name = statement.name?.text ?? (isDefault ? 'default' : null);
        if (name === null) continue;
        add(
          statement,
          statement.name ?? null,
          name,
          'function',
          container,
          exported,
          statement.body === undefined ? null : 'impl'
        );
        if (top && !isModule) global = true;
      } else if (ts.isClassDeclaration(statement)) {
        const name = statement.name?.text ?? (isDefault ? 'default' : null);
        if (name === null) continue;
        add(
          statement,
          statement.name ?? null,
          name,
          'class',
          container,
          exported,
          'impl'
        );
        members(statement.members, [...container, name]);
        if (top && !isModule) global = true;
      } else if (ts.isInterfaceDeclaration(statement)) {
        const name = statement.name.text;
        add(
          statement,
          statement.name,
          name,
          'interface',
          container,
          exported,
          null
        );
        members(statement.members, [...container, name]);
        if (top && !isModule) global = true;
      } else if (ts.isTypeAliasDeclaration(statement)) {
        add(
          statement,
          statement.name,
          statement.name.text,
          'type',
          container,
          exported,
          'impl'
        );
        if (top && !isModule) global = true;
      } else if (ts.isEnumDeclaration(statement)) {
        const name = statement.name.text;
        add(statement, statement.name, name, 'enum', container, exported, null);
        for (const member of statement.members) {
          const text = nameText(member.name);
          if (text === null) continue;
          add(
            member,
            member.name,
            text,
            'enum-member',
            [...container, name],
            false,
            'impl'
          );
        }
        if (top && !isModule) global = true;
      } else if (ts.isModuleDeclaration(statement)) {
        if (
          ts.isStringLiteral(statement.name) ||
          (statement.flags & ts.NodeFlags.GlobalAugmentation) !== 0
        ) {
          // An ambient module, a module augmentation or `declare global`
          // changes what other files resolve to.
          global = true;
        }
        let node: ts.ModuleDeclaration = statement;
        let inner: readonly string[] = container;
        for (;;) {
          const name = ts.isIdentifier(node.name)
            ? node.name.text
            : node.name.getText(source);
          const kind: SymbolKind = ts.isIdentifier(node.name)
            ? 'namespace'
            : 'module';
          add(node, node.name, name, kind, inner, exported, null);
          inner = [...inner, name];
          const body = node.body;
          if (body !== undefined && ts.isModuleDeclaration(body)) {
            node = body;
            continue;
          }
          if (body !== undefined && ts.isModuleBlock(body)) {
            statements(body.statements, inner, false);
          }
          break;
        }
        if (top && !isModule) global = true;
      } else if (ts.isVariableStatement(statement)) {
        variables(statement, container, top);
      } else if (
        ts.isBlock(statement) ||
        ts.isIfStatement(statement) ||
        ts.isIterationStatement(statement, false) ||
        ts.isTryStatement(statement) ||
        ts.isSwitchStatement(statement) ||
        ts.isLabeledStatement(statement)
      ) {
        // A `var` in a block belongs to the enclosing scope: the module, the
        // namespace or, in a script, the global scope.
        for (const nested of blockVars(statement)) {
          variables(nested, container, top);
        }
      } else if (top && ts.isExportAssignment(statement)) {
        // `export default () => …`, and a function or class expression
        // exported the same way or by `export =`: the binder declares the
        // export at the statement, as it declares `export default function
        // () {}` at the function.
        const value = bare(statement.expression);
        const kind: SymbolKind | null =
          ts.isArrowFunction(value) || ts.isFunctionExpression(value)
            ? 'function'
            : ts.isClassExpression(value)
              ? 'class'
              : null;
        // `export =` is the module's own value, which the compiler names
        // `export=`; `export default` is its `default`.
        const name = statement.isExportEquals === true ? 'export=' : 'default';
        if (kind !== null) {
          add(
            statement,
            null,
            name,
            kind,
            container,
            true,
            'impl',
            statement,
            value
          );
          if (ts.isClassExpression(value)) {
            members(value.members, [...container, name]);
          }
        }
      } else if (
        top &&
        ts.isExpressionStatement(statement) &&
        ts.isBinaryExpression(statement.expression) &&
        statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        // CommonJS: an assignment the binder declared as an export of the
        // file, such as `exports.x = …`, `module.exports['x'] = …` or
        // `ex.x = …` after `const ex = module.exports`. Anywhere else, such
        // as a module with a local `exports`, or `exports.x = void 0`, it
        // is an ordinary assignment.
        const left = statement.expression.left;
        const declared = (
          left as { symbol?: ts.Symbol & { parent?: ts.Symbol } }
        ).symbol;
        const key = ts.isPropertyAccessExpression(left)
          ? ts.isIdentifier(left.name)
            ? left.name
            : null
          : ts.isElementAccessExpression(left) &&
              (ts.isStringLiteralLike(left.argumentExpression) ||
                ts.isNumericLiteral(left.argumentExpression))
            ? left.argumentExpression
            : null;
        if (
          commonJs &&
          key !== null &&
          declared?.parent !== undefined &&
          declared.parent === bound.symbol
        ) {
          const right = bare(statement.expression.right);
          const kind: SymbolKind =
            ts.isFunctionExpression(right) || ts.isArrowFunction(right)
              ? 'function'
              : ts.isClassExpression(right)
                ? 'class'
                : 'variable';
          // Another assignment to the same export writes the same
          // property: one symbol, not two bodies at one locator. The
          // declaration spans the whole assignment, and its node stays
          // `exports.x`, which is what the binder declares.
          add(
            left,
            key,
            key.text,
            kind,
            container,
            true,
            null,
            statement.expression,
            kind === 'variable' ? undefined : right
          );
          // `exports.A = class { foo() {} }` declares A's members too.
          if (ts.isClassExpression(right)) {
            members(right.members, [...container, key.text]);
          }
          // `exports.A = module.exports = class { … }` also sets the
          // module's own value.
          if (top) moduleValue(statement.expression.right);
        } else if (commonJs && top) {
          moduleValue(statement.expression);
        }
      }
    }
  };
  statements(source.statements, [], true);
  jsDocTypes(source.endOfFileToken);
  // A script shares the global scope with every other script, through
  // whatever it declares: a `var` in a block, a JSDoc typedef, a function
  // declared in a statement. `export as namespace` makes a module a global.
  // Directives that change the library of the whole program, and
  // assignments to the global object, reach every file too.
  if (!isModule) global = true;
  if (source.statements.some(ts.isNamespaceExportDeclaration)) global = true;
  if (
    source.hasNoDefaultLib ||
    source.libReferenceDirectives.length > 0 ||
    source.typeReferenceDirectives.length > 0 ||
    bound.jsGlobalAugmentations !== undefined ||
    writesGlobalObject(source)
  ) {
    global = true;
  }
  return { drafts, global };
}

// True for an object or array literal that is the target of a
// destructuring assignment, directly or nested in one.
function isAssignmentPattern(node: ts.Expression): boolean {
  const parent = node.parent;
  if (
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    return true;
  }
  if (
    (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
    parent.initializer === node
  ) {
    return true;
  }
  if (ts.isPropertyAssignment(parent) && parent.initializer === node) {
    return (
      ts.isObjectLiteralExpression(parent.parent) &&
      isAssignmentPattern(parent.parent)
    );
  }
  if (ts.isArrayLiteralExpression(parent)) return isAssignmentPattern(parent);
  return false;
}

// The `var` statements nested in a block statement, and `var` lists in
// `for` heads, outside any function or class, which hoist to the scope
// around the block.
function blockVars(
  statement: ts.Statement
): (ts.VariableStatement | ts.VariableDeclarationList)[] {
  const out: (ts.VariableStatement | ts.VariableDeclarationList)[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableStatement(node) || ts.isVariableDeclarationList(node)) {
      const flags = ts.isVariableStatement(node)
        ? node.declarationList.flags
        : node.flags;
      if (
        (flags &
          (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) ===
        0
      ) {
        out.push(node);
      }
      return;
    }
    if (
      ts.isFunctionLike(node) ||
      ts.isClassLike(node) ||
      ts.isModuleDeclaration(node)
    ) {
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(statement, visit);
  return out;
}

// An expression without the parentheses around it.
function unwrap(node: ts.Expression): ts.Expression {
  let at = node;
  while (ts.isParenthesizedExpression(at)) at = at.expression;
  return at;
}

// The module a declaration takes as a namespace: `import * as ns from 'm'`,
// `export * as ns from 'm'`, `import ns = require('m')` and, in JavaScript,
// `const ns = require('m')`.
function namespaceModule(declaration: ts.Declaration): string | null {
  if (
    ts.isNamespaceImport(declaration) &&
    ts.isStringLiteral(declaration.parent.parent.moduleSpecifier)
  ) {
    return declaration.parent.parent.moduleSpecifier.text;
  }
  if (
    ts.isNamespaceExport(declaration) &&
    declaration.parent.moduleSpecifier !== undefined &&
    ts.isStringLiteral(declaration.parent.moduleSpecifier)
  ) {
    return declaration.parent.moduleSpecifier.text;
  }
  if (
    ts.isImportEqualsDeclaration(declaration) &&
    ts.isExternalModuleReference(declaration.moduleReference) &&
    ts.isStringLiteral(declaration.moduleReference.expression)
  ) {
    return declaration.moduleReference.expression.text;
  }
  if (
    ts.isVariableDeclaration(declaration) &&
    declaration.initializer !== undefined
  ) {
    return requiredModule(declaration.initializer);
  }
  return null;
}

// `module.exports` or `module['exports']`, the left side of an assignment
// of the module's value.
function isModuleExports(node: ts.Expression): boolean {
  const receiver =
    ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
      ? node.expression
      : null;
  const name = ts.isPropertyAccessExpression(node)
    ? ts.isIdentifier(node.name)
      ? node.name.text
      : null
    : ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : null;
  return (
    receiver !== null &&
    ts.isIdentifier(receiver) &&
    receiver.text === 'module' &&
    name === 'exports'
  );
}

// The module `await import('m')` names, with a string literal.
function awaitedImport(expression: ts.Expression): string | null {
  const value = bare(expression);
  if (!ts.isAwaitExpression(value)) return null;
  const call = bare(value.expression);
  return ts.isCallExpression(call) &&
    call.expression.kind === ts.SyntaxKind.ImportKeyword &&
    call.arguments.length >= 1 &&
    ts.isStringLiteralLike(call.arguments[0])
    ? call.arguments[0].text
    : null;
}

// The module `require('m')` names: a call of `require` with one string.
function requiredModule(expression: ts.Expression): string | null {
  const value = bare(expression);
  return ts.isCallExpression(value) &&
    ts.isIdentifier(value.expression) &&
    value.expression.text === 'require' &&
    value.arguments.length === 1 &&
    ts.isStringLiteralLike(value.arguments[0])
    ? value.arguments[0].text
    : null;
}

// An expression without what leaves its value as it is: parentheses, `!`,
// `as`, `satisfies` and `<T>` assertions.
function bare(node: ts.Expression): ts.Expression {
  let at = node;
  while (
    ts.isParenthesizedExpression(at) ||
    ts.isNonNullExpression(at) ||
    ts.isAsExpression(at) ||
    ts.isTypeAssertionExpression(at) ||
    ts.isSatisfiesExpression(at)
  ) {
    at = at.expression;
  }
  return at;
}

// The names of the global object a file can write through.
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'self', 'global']);

// The identifier a property chain such as `globalThis.a.b` starts from.
function chainRoot(node: ts.Expression): ts.Identifier | null {
  let at: ts.Expression = node;
  for (;;) {
    if (ts.isIdentifier(at)) return at;
    if (
      ts.isPropertyAccessExpression(at) ||
      ts.isElementAccessExpression(at) ||
      ts.isParenthesizedExpression(at) ||
      ts.isNonNullExpression(at)
    ) {
      at = at.expression;
    } else {
      return null;
    }
  }
}

// True when the file writes a property of the global object, which declares
// a global other files may use: `globalThis.a = …`, `window.a.b = …`, or
// `Object.defineProperty(globalThis, 'a', …)` and its relatives. A local
// variable named `self` counts too; that only costs a wider refresh.
function writesGlobalObject(source: ts.SourceFile): boolean {
  const global = (node: ts.Expression | undefined): boolean => {
    if (node === undefined) return false;
    const root = chainRoot(node);
    return root !== null && GLOBAL_OBJECTS.has(root.text);
  };
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      !ts.isIdentifier(unwrap(node.left)) &&
      global(node.left)
    ) {
      found = true;
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        ((callee.expression.text === 'Object' &&
          ['defineProperty', 'defineProperties', 'assign'].includes(
            callee.name.text
          )) ||
          (callee.expression.text === 'Reflect' &&
            ['defineProperty', 'set'].includes(callee.name.text))) &&
        global(node.arguments[0])
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

// The import source the compiler gives JSX in a file, read as its parser
// reads pragmas: from the block comments that open the file, one pragma per
// line (the first `@name` on it, in any case), its first word as the value.
// The last `@jsxImportSource` counts, unless the last `@jsxRuntime` says
// `classic`.
function jsxImportSource(
  source: ts.SourceFile
): { value: string; start: number; end: number } | null {
  let found: { value: string; start: number; end: number } | null = null;
  let runtime: string | null = null;
  for (const range of ts.getLeadingCommentRanges(source.text, 0) ?? []) {
    if (range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const comment = source.text.slice(range.pos, range.end);
    for (const match of comment.matchAll(/@(\S+)(\s+(?:\S.*)?)?$/gm)) {
      const name = match[1].toLowerCase();
      if (name !== 'jsximportsource' && name !== 'jsxruntime') continue;
      const value = (match[2] ?? '').trim().split(/\s+/)[0] ?? '';
      if (value === '') continue;
      if (name === 'jsxruntime') {
        runtime = value;
        continue;
      }
      const start = range.pos + (match.index ?? 0);
      // The compiler takes the word as it is, a closing `*/` included.
      found = { value, start, end: start + match[0].length };
    }
  }
  return runtime === 'classic' ? null : found;
}

function importsOf(
  source: ts.SourceFile,
  span: (start: number, end: number) => Span
): ImportDraft[] {
  const out: ImportDraft[] = [];
  const at = (literal: ts.Node): Span =>
    span(literal.getStart(source), literal.end);
  for (const ref of source.referencedFiles) {
    out.push({
      specifier: ref.fileName,
      kind: 'reference',
      span: span(ref.pos, ref.end),
      typeOnly: true,
    });
  }
  // `/** @jsxImportSource ./a */` makes JSX in the file resolve through
  // `./a/jsx-runtime`, an import no statement names.
  const pragma = jsxImportSource(source);
  if (pragma !== null) {
    for (const runtime of ['jsx-runtime', 'jsx-dev-runtime']) {
      out.push({
        specifier: `${pragma.value}/${runtime}`,
        kind: 'type',
        span: span(pragma.start, pragma.end),
        typeOnly: true,
      });
    }
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      out.push({
        specifier: node.moduleSpecifier.text,
        kind: 'import',
        span: at(node.moduleSpecifier),
        typeOnly: node.importClause?.isTypeOnly === true,
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      out.push({
        specifier: node.moduleSpecifier.text,
        kind: 'export',
        span: at(node.moduleSpecifier),
        typeOnly: node.isTypeOnly,
      });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      out.push({
        specifier: node.moduleReference.expression.text,
        kind: 'require',
        span: at(node.moduleReference.expression),
        typeOnly: node.isTypeOnly,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      out.push({
        specifier: node.argument.literal.text,
        kind: 'type',
        span: at(node.argument.literal),
        typeOnly: true,
      });
    } else if (
      ts.isJSDocImportTag(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      // `/** @import { A } from './a' */` in JavaScript.
      out.push({
        specifier: node.moduleSpecifier.text,
        kind: 'type',
        span: at(node.moduleSpecifier),
        typeOnly: true,
      });
    } else if (
      ts.isModuleDeclaration(node) &&
      ts.isStringLiteral(node.name) &&
      ts.isSourceFile(node.parent) &&
      ts.isExternalModule(node.parent)
    ) {
      // `declare module './a' { … }` in a module augments './a'.
      out.push({
        specifier: node.name.text,
        kind: 'type',
        span: at(node.name),
        typeOnly: true,
      });
    } else if (ts.isCallExpression(node)) {
      const [argument] = node.arguments;
      const literal =
        argument !== undefined && ts.isStringLiteralLike(argument)
          ? argument
          : null;
      if (literal !== null) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          out.push({
            specifier: literal.text,
            kind: 'dynamic',
            span: at(literal),
            typeOnly: false,
          });
        } else if (
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'
        ) {
          out.push({
            specifier: literal.text,
            kind: 'require',
            span: at(literal),
            typeOnly: false,
          });
        }
      }
    }
    for (const doc of jsDocOf(node)) visit(doc);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

// --- Resolution ---------------------------------------------------------------

// Every tracked declaration of the analyzable files, by its node, so a
// symbol the checker returns can be mapped back to locators.
class DeclarationIndex {
  readonly byNode = new Map<ts.Node, { file: Parsed; index: number }>();

  constructor(
    parsed: ReadonlyMap<string, Parsed>,
    analyzable: ReadonlySet<string>
  ) {
    for (const path of analyzable) {
      const file = parsed.get(path) as Parsed;
      file.drafts.forEach((draft, index) => {
        this.byNode.set(draft.node, { file, index });
        if (draft.also !== undefined) {
          this.byNode.set(draft.also, { file, index });
        }
      });
    }
  }
}

// True when a file's kept results name one of `groups`.
function names(result: Resolved, groups: ReadonlySet<string>): boolean {
  return (
    result.references.some((r) => groups.has(r.symbol)) ||
    result.calls.some(
      (c) => groups.has(c.to) || (c.from !== null && groups.has(c.from))
    ) ||
    result.ambiguities.some((a) => a.candidates.some((c) => groups.has(c))) ||
    [...result.exports.values()].some((list) => list.some((g) => groups.has(g)))
  );
}

// The group key of a declaration: the key of the first locator, in sorted
// order, among the declarations the checker merged with it. The symbol it
// found is kept in `symbols`.
function groupOf(
  draft: Draft,
  checker: ts.TypeChecker,
  index: DeclarationIndex,
  symbols: Map<ts.Node, ts.Symbol | undefined>
): string {
  // A nameless default export has no name to ask about; the binder's own
  // symbol for the node stands in.
  const found =
    (draft.nameNode === null
      ? undefined
      : checker.getSymbolAtLocation(draft.nameNode)) ??
    (draft.node as { symbol?: ts.Symbol }).symbol;
  const symbol =
    found === undefined ? undefined : checker.getExportSymbolOfSymbol(found);
  symbols.set(draft.node, symbol);
  const keys = [locatorKey(draft.locator)];
  for (const node of symbol?.declarations ?? []) {
    const found = index.byNode.get(node);
    if (found !== undefined) {
      keys.push(locatorKey(found.file.drafts[found.index].locator));
    }
  }
  return keys.sort()[0];
}

// The groups a checker symbol resolves to, following aliases.
function groupsOf(
  symbol: ts.Symbol | undefined,
  checker: ts.TypeChecker,
  groupFor: (node: ts.Node) => string | null,
  seen: Set<ts.Symbol> = new Set()
): string[] {
  if (symbol === undefined || seen.has(symbol)) return [];
  seen.add(symbol);
  // The groups of one symbol's own declarations. `export default (A)`: the
  // binder makes the default export no alias of A, yet it stands for A,
  // through re-exports too.
  const own = (of: ts.Symbol): string[] => {
    const out = new Set<string>();
    for (const node of of.declarations ?? []) {
      const group = groupFor(node);
      if (group !== null) {
        out.add(group);
      } else if (ts.isExportAssignment(node)) {
        for (const found of groupsOf(
          symbolOfValue(node.expression, checker),
          checker,
          groupFor,
          seen
        )) {
          out.add(found);
        }
      }
    }
    return [...out].sort();
  };
  // A module that assigns `module.exports` more than once exports its last
  // value; the checker may follow an earlier name instead.
  const last = lastModuleValue(symbol, checker, groupFor, seen);
  if (last !== null) return last;
  if ((symbol.flags & ts.SymbolFlags.Alias) === 0) return own(symbol);
  // A CommonJS export assigned more than once
  // (`exports.X = first; exports.X = () => 2`) stands for itself, however
  // the name reaches it: the checker resolves it to its first value from
  // some places and to itself from others.
  const steps = new Set<ts.Symbol>();
  for (
    let at: ts.Symbol | undefined = symbol;
    at !== undefined && !steps.has(at);
    at =
      (at.flags & ts.SymbolFlags.Alias) === 0
        ? undefined
        : checker.getImmediateAliasedSymbol(at)
  ) {
    steps.add(at);
    if (reassignedExport(at)) {
      const mine = own(at);
      if (mine.length > 0) return mine;
    }
    // An import of such a module: the checker goes straight past its
    // `module.exports` to the value it follows.
    const imported = importedModuleValue(at, checker);
    if (imported !== undefined) {
      const value = lastModuleValue(imported, checker, groupFor, seen);
      if (value !== null) return value;
    }
  }
  // What the checker resolves the name to, when the revision declares it.
  const target = checker.getAliasedSymbol(symbol);
  const found = own(target);
  if (found.length > 0) return found;
  // A target only the library declares, or nothing does, such as
  // `exports.B = Array` or an export of a missing module: the name stands
  // for the first step on its way there that the revision declares, the
  // one closest to the name the code used.
  const walked = new Set<ts.Symbol>();
  for (
    let at: ts.Symbol | undefined = symbol;
    at !== undefined && at !== target && !walked.has(at);
    at =
      (at.flags & ts.SymbolFlags.Alias) === 0
        ? undefined
        : checker.getImmediateAliasedSymbol(at)
  ) {
    walked.add(at);
    const step = own(at);
    if (step.length > 0) return step;
  }
  return [];
}

// True for a declaration in the global scope: at the top of a script (not a
// module, nor a file the compiler reads as CommonJS), or in
// `declare global { … }`; a loop's binding is the loop's.
function inGlobalScope(node: ts.Node): boolean {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if (ts.isSourceFile(at)) {
      return (
        !ts.isExternalModule(at) &&
        (at as unknown as BoundFile).commonJsModuleIndicator === undefined
      );
    }
    if (ts.isModuleBlock(at)) {
      const declaration = at.parent;
      return (
        (declaration.flags & ts.NodeFlags.GlobalAugmentation) !== 0 ||
        declaration.name.text === 'global'
      );
    }
    if (
      ts.isFunctionLike(at) ||
      ts.isClassLike(at) ||
      ts.isBlock(at) ||
      ts.isCatchClause(at) ||
      ts.isIterationStatement(at, false)
    ) {
      return false;
    }
  }
  return false;
}

// True for a declaration with no value at run time.
function typeOnlyDeclaration(node: ts.Node): boolean {
  if (
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isJSDocTypedefTag(node) ||
    ts.isJSDocCallbackTag(node) ||
    (ts.isEnumDeclaration(node) &&
      hasModifier(node, ts.SyntaxKind.ConstKeyword))
  ) {
    return true;
  }
  if (ts.isModuleDeclaration(node)) {
    const body = node.body;
    if (body === undefined) return true;
    if (ts.isModuleDeclaration(body)) return typeOnlyDeclaration(body);
    if (!ts.isModuleBlock(body)) return false;
    return body.statements.every(
      (statement) =>
        typeOnlyDeclaration(statement) ||
        (ts.isImportDeclaration(statement) &&
          statement.importClause?.isTypeOnly === true)
    );
  }
  return false;
}

// The groups of the value a module assigns to `module.exports` last, when
// it assigns it more than once at its top level; null otherwise. A name
// assigned last stands for what it names, a class or function the
// declaration `export=`.
function lastModuleValue(
  symbol: ts.Symbol,
  checker: ts.TypeChecker,
  groupFor: (node: ts.Node) => string | null,
  seen: Set<ts.Symbol>
): string[] | null {
  const assignments = (symbol.declarations ?? []).filter(
    (d): d is ts.BinaryExpression =>
      ts.isBinaryExpression(d) && isModuleExports(d.left)
  );
  // Only assignments that run as the module loads, at its top level, in
  // order: one in a function or a branch may never run.
  if (assignments.length < 2 || !assignments.every(atTopLevel)) return null;
  const last = assignments.reduce((a, b) => (b.pos > a.pos ? b : a));
  let value = bare(last.right);
  while (
    ts.isBinaryExpression(value) &&
    value.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    value = bare(value.right);
  }
  if (
    ts.isIdentifier(value) ||
    ts.isPropertyAccessExpression(value) ||
    ts.isElementAccessExpression(value)
  ) {
    return groupsOf(symbolOfValue(value, checker), checker, groupFor, seen);
  }
  // Another expression, such as `Object.assign(a, { b })`, says nothing
  // the checker does not; it is left to the checker.
  const group = groupFor(last);
  return group === null ? null : [group];
}

// True for an assignment that is a top-level statement of its file, alone or
// in a chain such as `exports = module.exports = …`.
function atTopLevel(node: ts.Node): boolean {
  let at = node;
  while (
    ts.isBinaryExpression(at.parent) &&
    at.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    at = at.parent;
  }
  return (
    ts.isExpressionStatement(at.parent) && ts.isSourceFile(at.parent.parent)
  );
}

// The `export=` symbol of the module an import or `require` names.
function importedModuleValue(
  symbol: ts.Symbol,
  checker: ts.TypeChecker
): ts.Symbol | undefined {
  for (const declaration of symbol.declarations ?? []) {
    let specifier: ts.Expression | undefined;
    if (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined
    ) {
      const call = bare(declaration.initializer);
      if (ts.isCallExpression(call) && requiredModule(call) !== null) {
        specifier = call.arguments[0];
      }
    } else if (
      ts.isImportEqualsDeclaration(declaration) &&
      ts.isExternalModuleReference(declaration.moduleReference)
    ) {
      specifier = declaration.moduleReference.expression;
    } else if (ts.isImportClause(declaration)) {
      specifier = declaration.parent.moduleSpecifier;
    } else if (
      // `import { default as d }` and `export { default as d } from` too.
      (ts.isImportSpecifier(declaration) ||
        ts.isExportSpecifier(declaration)) &&
      (declaration.propertyName ?? declaration.name).text === 'default'
    ) {
      specifier = ts.isImportSpecifier(declaration)
        ? declaration.parent.parent.parent.moduleSpecifier
        : declaration.parent.parent.moduleSpecifier;
    }
    if (specifier === undefined) continue;
    const target = checker.getSymbolAtLocation(specifier);
    const value = target?.exports?.get('export=' as ts.__String);
    if (value !== undefined) return value;
  }
  return undefined;
}

// True for a CommonJS export the file assigns more than once, such as
// `exports.X = first; exports.X = () => 2`. `module.exports` assigned more
// than once is left to the checker, which follows its last value.
function reassignedExport(symbol: ts.Symbol): boolean {
  let assignments = 0;
  for (const node of symbol.declarations ?? []) {
    if (
      (ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)) &&
      ts.isBinaryExpression(node.parent) &&
      node.parent.left === node &&
      node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      assignments += 1;
    }
  }
  return assignments > 1;
}

// The symbol an expression names, through what leaves its value as it is:
// `A`, `(A as T)`, `X.run` and `X['run']`.
function symbolOfValue(
  expression: ts.Expression,
  checker: ts.TypeChecker
): ts.Symbol | undefined {
  const value = bare(expression);
  if (
    ts.isElementAccessExpression(value) &&
    (ts.isStringLiteralLike(value.argumentExpression) ||
      ts.isNumericLiteral(value.argumentExpression))
  ) {
    return checker.getSymbolAtLocation(value.argumentExpression);
  }
  return checker.getSymbolAtLocation(value);
}

// True when an alias symbol resolves to nothing the program holds.
function unresolvedAlias(
  symbol: ts.Symbol | undefined,
  checker: ts.TypeChecker
): boolean {
  if (symbol === undefined || (symbol.flags & ts.SymbolFlags.Alias) === 0) {
    return false;
  }
  const target = checker.getAliasedSymbol(symbol);
  return (target.declarations ?? []).length === 0;
}

// The import, re-export or JSDoc `@import` an alias symbol comes from: its
// module specifier and the name it takes from that module. Null for a namespace, and for
// `export { a }` without a module, which names a local binding.
function importOfAlias(
  symbol: ts.Symbol
): { specifier: string; name: string } | null {
  for (const node of symbol.declarations ?? []) {
    let name: string | null = null;
    let at: ts.Node = node;
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      name = (node.propertyName ?? node.name).text;
    } else if (ts.isImportClause(node)) {
      name = 'default';
    } else if (ts.isNamespaceImport(node)) {
      name = null;
    } else {
      continue;
    }
    while (
      !ts.isImportDeclaration(at) &&
      !ts.isExportDeclaration(at) &&
      !ts.isJSDocImportTag(at) &&
      at.parent !== undefined
    ) {
      at = at.parent;
    }
    if (
      (ts.isImportDeclaration(at) ||
        ts.isExportDeclaration(at) ||
        ts.isJSDocImportTag(at)) &&
      at.moduleSpecifier !== undefined &&
      ts.isStringLiteral(at.moduleSpecifier)
    ) {
      return name === null
        ? null
        : { specifier: at.moduleSpecifier.text, name };
    }
  }
  return null;
}

// The name node a call-like expression calls, or null.
function calleeName(node: ts.Node): ts.Node | null {
  let expression: ts.Node | undefined;
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    expression = node.expression;
  } else if (ts.isTaggedTemplateExpression(node)) {
    expression = node.tag;
  } else if (ts.isDecorator(node)) {
    expression = ts.isCallExpression(node.expression)
      ? node.expression.expression
      : node.expression;
  } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    expression = node.tagName;
  }
  if (expression === undefined) return null;
  // `(x.open)()`, `x.open!()`, `(x.open as F)()` call what they wrap.
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isNonNullExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) ||
    ts.isSatisfiesExpression(expression)
  ) {
    expression = expression.expression;
  }
  if (ts.isIdentifier(expression) || ts.isPrivateIdentifier(expression)) {
    return expression;
  }
  if (ts.isPropertyAccessExpression(expression)) return expression.name;
  if (
    ts.isElementAccessExpression(expression) &&
    (ts.isStringLiteralLike(expression.argumentExpression) ||
      ts.isNumericLiteral(expression.argumentExpression))
  ) {
    return expression.argumentExpression;
  }
  return null;
}

interface ResolveContext {
  readonly checker: ts.TypeChecker;
  // The group key of a tracked declaration node, null for any other node.
  readonly groupFor: (node: ts.Node) => string | null;
  // This file's group keys, by declaration index.
  readonly groups: readonly string[];
  // This file's import targets, in the order of its import drafts.
  readonly targets: readonly string[];
  readonly analyzable: ReadonlySet<string>;
  readonly paths: ReadonlySet<string>;
}

// The name a group's symbol is declared under: the name in its key.
function groupName(group: string): string {
  return (JSON.parse(group) as [string, string[], string, string])[2];
}

// A name explicitly chosen with `as` stays local even if it matches the
// declaration. Follow each re-export to find that choice. The imported
// side of the alias itself still names the upstream symbol.
function followsAlias(
  symbol: ts.Symbol | undefined,
  node: ts.Node,
  checker: ts.TypeChecker
): boolean {
  const seen = new Set<ts.Symbol>();
  while (
    symbol !== undefined &&
    (symbol.flags & ts.SymbolFlags.Alias) !== 0 &&
    !seen.has(symbol)
  ) {
    seen.add(symbol);
    if (
      symbol.declarations?.some(
        (d) =>
          (ts.isImportSpecifier(d) || ts.isExportSpecifier(d)) &&
          d.propertyName !== undefined &&
          d.propertyName !== node
      ) === true
    )
      return true;
    symbol = checker.getImmediateAliasedSymbol(symbol);
  }
  return false;
}

// References, calls, imports and ambiguities of one analyzable file.
function resolveFile(file: Parsed, context: ResolveContext): Resolved {
  const { checker, groupFor, groups } = context;
  const { source, offsets } = file;
  const span = (start: number, end: number): Span => ({
    start: offsets.at(start),
    end: offsets.at(end),
    line: source.getLineAndCharacterOfPosition(start).line + 1,
  });
  const nodeSpan = (node: ts.Node): Span =>
    span(node.getStart(source), node.end);

  const ownGroups = [...new Set(groups)].sort();

  // What evaluated code may use: the file's declarations and the values
  // imported where it runs, in scope there. Globals from other files are
  // left out, since a script with thousands of them would list them at
  // every `eval`; so are imports of types only. Worked out once per
  // enclosing block.
  const evaluated = new Map<ts.Node, string[]>();
  const evalCandidates = (site: ts.Node): string[] => {
    let scope: ts.Node = site;
    while (
      !ts.isFunctionLike(scope) &&
      !ts.isSourceFile(scope) &&
      !ts.isBlock(scope) &&
      !ts.isModuleBlock(scope) &&
      !ts.isCaseBlock(scope) &&
      !ts.isCatchClause(scope) &&
      !ts.isIterationStatement(scope, false)
    ) {
      scope = scope.parent;
    }
    const known = evaluated.get(scope);
    if (known !== undefined) return known;
    const visible = new Set(ownGroups);
    // Values too, so a parameter or local hides an import of its name.
    for (const symbol of checker.getSymbolsInScope(
      site,
      ts.SymbolFlags.Value | ts.SymbolFlags.Alias
    )) {
      if ((symbol.flags & ts.SymbolFlags.Alias) === 0) continue;
      if (
        !(symbol.declarations ?? []).some(
          (d) =>
            d.getSourceFile() === source &&
            !(ts.isImportSpecifier(d) && d.isTypeOnly) &&
            !(ts.isImportClause(d) && d.isTypeOnly) &&
            !(ts.isImportSpecifier(d) && d.parent.parent.isTypeOnly)
        )
      ) {
        continue;
      }
      if (
        (checker.getAliasedSymbol(symbol).flags & ts.SymbolFlags.Value) ===
        0
      ) {
        continue;
      }
      for (const group of groupsOf(symbol, checker, groupFor)) {
        visible.add(group);
      }
    }
    const candidates = [...visible].sort();
    evaluated.set(scope, candidates);
    return candidates;
  };

  const imports: Import[] = file.imports.map((draft, i) => {
    const resolved = context.targets[i] ?? '';
    return {
      ...draft.span,
      specifier: draft.specifier,
      kind: draft.kind,
      resolved: resolved === '' ? null : resolved,
      external:
        resolved === '' &&
        draft.kind !== 'reference' &&
        isExternal(draft.specifier),
      typeOnly: draft.typeOnly,
    };
  });
  const resolvedBySpecifier = new Map<string, string | null>();
  for (const i of imports) resolvedBySpecifier.set(i.specifier, i.resolved);

  const references: Reference[] = [];
  const calls: Call[] = [];
  const ambiguities: Ambiguity[] = [];
  const byName: NamedSite[] = [];
  const definitionNames = new Set<ts.Node>();
  const skip = new Set<ts.Node>();
  for (const draft of file.drafts) {
    if (draft.nameNode !== null) definitionNames.add(draft.nameNode);
    // `exports.A = class Inner {}`: `Inner` names the declaration too.
    const named = draft.also as { name?: ts.Node } | undefined;
    if (named?.name !== undefined) definitionNames.add(named.name);
    // `exports.x = …` declares x, and `module.exports = …` the module's
    // value; nothing in their left side is a reference.
    if (
      ts.isPropertyAccessExpression(draft.node) ||
      ts.isElementAccessExpression(draft.node)
    ) {
      skip.add(draft.node);
    } else if (ts.isBinaryExpression(draft.node)) {
      skip.add(draft.node.left);
    }
  }
  const calleeNodes = new Set<ts.Node>();

  // The declared symbol a node sits in, null at the top level.
  const own = new Set(file.drafts.map((d) => d.node));
  const enclosing = (node: ts.Node): string | null => {
    for (let at = node.parent; at !== undefined; at = at.parent) {
      if (own.has(at)) return groupFor(at);
      // `exports.f = () => g()`: the right side belongs to `exports.f`.
      if (ts.isBinaryExpression(at) && own.has(at.left)) {
        return groupFor(at.left);
      }
    }
    return null;
  };
  let insideWith = 0;
  // Property names of destructuring assignments, resolved where the pattern
  // is visited.
  const patternKeys = new Set<ts.Node>();

  // An import whose module did not give the program the name: an unanalyzed
  // file, or a module the revision does not hold, such as a package.
  // `foreign`: the module is named in another file, so this file's imports
  // say nothing of where it resolves; the alias already showed it missing.
  const unresolvedImport = (
    node: ts.Node,
    origin: { specifier: string; name: string; foreign?: boolean } | null
  ): void => {
    if (origin === null || origin.specifier.startsWith('node:')) return;
    const target =
      origin.foreign === true
        ? null
        : (resolvedBySpecifier.get(origin.specifier) ?? null);
    if (target === null) {
      byName.push({
        ...nodeSpan(node),
        reason: 'unresolved-import',
        name: origin.name,
      });
    } else if (!context.analyzable.has(target) && context.paths.has(target)) {
      ambiguities.push({
        ...nodeSpan(node),
        reason: 'unanalyzed-target',
        name: origin.name,
        candidates: [],
      });
    }
    // An analyzable target without that export is a type error, not an
    // unknown: the import names nothing.
  };

  // `import type { Fn }` beside a local `const Fn` is one symbol: the type
  // through the import, the value here. A use as a value is the local
  // value; a type position (an interface's `extends` included, not a
  // class's), or an import or export of the name, follows the import.
  const localValueUse = (
    node: ts.Node,
    symbol: ts.Symbol | undefined
  ): string[] | null => {
    if (symbol === undefined || (symbol.flags & ts.SymbolFlags.Alias) === 0) {
      return null;
    }
    // Only a symbol that merges an import with another declaration: a
    // JavaScript `const x = require('m')` is an alias declared by the
    // variable itself.
    let imported = false;
    const values = new Set<string>();
    for (const declaration of symbol.declarations ?? []) {
      if (
        ts.isImportSpecifier(declaration) ||
        ts.isImportClause(declaration) ||
        ts.isNamespaceImport(declaration) ||
        ts.isImportEqualsDeclaration(declaration)
      ) {
        imported = true;
        continue;
      }
      // Only a declaration with a value at run time: an interface, a type
      // alias, a const enum or a namespace of types only beside a value
      // import leaves the value to the import.
      if (typeOnlyDeclaration(declaration)) continue;
      const group = groupFor(declaration);
      if (group !== null) values.add(group);
    }
    if (!imported || values.size === 0) return null;
    let at: ts.Node = node;
    while (ts.isQualifiedName(at.parent)) at = at.parent;
    const parent = at.parent;
    const typeUse =
      ts.isTypeReferenceNode(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      (ts.isExpressionWithTypeArguments(parent) &&
        ts.isHeritageClause(parent.parent) &&
        (parent.parent.token === ts.SyntaxKind.ImplementsKeyword ||
          ts.isInterfaceDeclaration(parent.parent.parent)));
    return typeUse ? null : [...values].sort();
  };

  let syntaxIndex = 0;
  const reference = (
    node: ts.Node,
    symbol: ts.Symbol | undefined,
    via: Reference['via']
  ): void => {
    const found =
      localValueUse(node, symbol) ?? groupsOf(symbol, checker, groupFor);
    if (found.length === 0) {
      // An alias that names nothing the revision declares is reported once,
      // where the import or re-export binds the name: every use of the
      // binding, and `export { b }` of it, is bound to that one unknown.
      if (
        unresolvedAlias(symbol, checker) &&
        (via === 'import' ||
          (via === 'export' &&
            (symbol?.declarations ?? []).some(ts.isExportSpecifier)))
      ) {
        unresolvedImport(node, importOfAlias(symbol as ts.Symbol));
      }
      return;
    }
    const text = nameText(node);
    if (insideWith > 0) {
      ambiguities.push({
        ...nodeSpan(node),
        reason: 'with',
        name: text,
        candidates: found,
      });
      return;
    }
    const localAlias = followsAlias(symbol, node, checker);
    for (const group of found) {
      references.push({
        ...nodeSpan(node),
        symbol: group,
        syntaxIndex,
        via,
        named: !localAlias && text === groupName(group),
        ...((ts.isImportSpecifier(node.parent) ||
          ts.isExportSpecifier(node.parent)) &&
        node.parent.propertyName !== undefined
          ? { aliased: true }
          : {}),
        ...(ts.isBindingElement(node.parent) &&
        node.parent.name === node &&
        node.parent.propertyName === undefined &&
        ts.isObjectBindingPattern(node.parent.parent)
          ? { binding: true }
          : {}),
      });
    }
    if (calleeNodes.has(node)) {
      const from = enclosing(node);
      for (const group of found) {
        calls.push({ ...nodeSpan(node), from, to: group });
      }
    }
  };

  // A module this file imports that the program does not hold, or holds
  // without analyzing it.
  const missingModule = (specifier: string): boolean => {
    if (!resolvedBySpecifier.has(specifier)) return false;
    const target = resolvedBySpecifier.get(specifier) ?? null;
    return target === null || !context.analyzable.has(target);
  };

  // The module `receiver` stands for when it is a namespace of a module the
  // program does not hold: `ns` in `ns.name`, `ns['name']` or
  // `const { name } = ns`, and `require('m')` itself.
  const unresolvedNamespace = (
    expression: ts.Expression
  ): { specifier: string; foreign: boolean } | null => {
    // `require('m')` with the global `require`, not a parameter or local
    // of that name.
    const required = requiredModule(expression);
    const call = bare(expression);
    if (required !== null && ts.isCallExpression(call)) {
      return globalName(call.expression) && missingModule(required)
        ? { specifier: required, foreign: false }
        : null;
    }
    // `await import('m')`, and a variable it initializes that nothing
    // assigns again.
    const imported = awaitedImport(expression);
    if (imported !== null) {
      return missingModule(imported)
        ? { specifier: imported, foreign: false }
        : null;
    }
    const receiver = bare(expression);
    if (!ts.isIdentifier(receiver)) return null;
    const symbol = checker.getSymbolAtLocation(receiver);
    // The initializer is checked first: looking for reassignments costs a
    // walk of the scope, which only an awaited import needs.
    const declaration = symbol?.valueDeclaration;
    if (
      declaration !== undefined &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined
    ) {
      const awaited = awaitedImport(declaration.initializer);
      if (
        awaited !== null &&
        ts.isVariableDeclarationList(declaration.parent) &&
        ((declaration.parent.flags & ts.NodeFlags.Const) !== 0 ||
          neverReassigned(declaration))
      ) {
        return missingModule(awaited)
          ? { specifier: awaited, foreign: false }
          : null;
      }
    }
    if (!unresolvedAlias(symbol, checker)) return null;
    // The namespace may come through imports and re-exports of it
    // (`export * as ns from 'm'` in another file), and a package may itself
    // forward another module: the missing module is the last one taken as
    // a namespace on the way. A relative module named in another file means
    // another path here, so only a package name counts from there.
    let found: { specifier: string; foreign: boolean } | null = null;
    const walked = new Set<ts.Symbol>();
    for (
      let at: ts.Symbol | undefined = symbol;
      at !== undefined && !walked.has(at);
      at =
        (at.flags & ts.SymbolFlags.Alias) === 0
          ? undefined
          : checker.getImmediateAliasedSymbol(at)
    ) {
      walked.add(at);
      for (const declaration of at.declarations ?? []) {
        const specifier = namespaceModule(declaration);
        if (specifier === null) continue;
        if (at === symbol) found = { specifier, foreign: false };
        else if (isExternal(specifier)) found = { specifier, foreign: true };
        else found = null;
      }
    }
    return found;
  };

  // True when nothing assigns the variable again after its declaration,
  // looked for where it is in scope.
  const reassigned = new Map<ts.Node, boolean>();
  const neverReassigned = (declaration: ts.VariableDeclaration): boolean => {
    if (!ts.isIdentifier(declaration.name)) return false;
    const known = reassigned.get(declaration);
    if (known !== undefined) return !known;
    const symbol = checker.getSymbolAtLocation(declaration.name);
    let scope: ts.Node = declaration;
    while (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) {
      scope = scope.parent;
    }
    const same = (node: ts.Expression): boolean => {
      const target = bare(node);
      return (
        ts.isIdentifier(target) &&
        target.text === (declaration.name as ts.Identifier).text &&
        checker.getSymbolAtLocation(target) === symbol
      );
    };
    // A destructuring assignment reassigns it only when the variable is one
    // of the pattern's targets: `[ns] = …` or `({ ns } = …)`.
    const assigns = (target: ts.Expression): boolean => {
      const value = bare(target);
      if (same(value)) return true;
      const element = (e: ts.Expression): ts.Expression =>
        ts.isSpreadElement(e)
          ? e.expression
          : ts.isBinaryExpression(e) &&
              e.operatorToken.kind === ts.SyntaxKind.EqualsToken
            ? e.left
            : e;
      if (ts.isArrayLiteralExpression(value)) {
        return value.elements.some((e) => assigns(element(e)));
      }
      if (ts.isObjectLiteralExpression(value)) {
        return value.properties.some((p) =>
          ts.isPropertyAssignment(p)
            ? assigns(element(p.initializer))
            : ts.isShorthandPropertyAssignment(p)
              ? same(p.name)
              : ts.isSpreadAssignment(p) && assigns(p.expression)
        );
      }
      return false;
    };
    let found = false;
    const look = (node: ts.Node): void => {
      if (found) return;
      if (
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          (node.operatorToken.kind === ts.SyntaxKind.EqualsToken
            ? assigns(node.left)
            : same(node.left))) ||
        ((ts.isPrefixUnaryExpression(node) ||
          ts.isPostfixUnaryExpression(node)) &&
          (node.operator === ts.SyntaxKind.PlusPlusToken ||
            node.operator === ts.SyntaxKind.MinusMinusToken) &&
          same(node.operand)) ||
        // `for (mod of xs)` and `for (mod in o)` assign it each time round.
        ((ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
          !ts.isVariableDeclarationList(node.initializer) &&
          assigns(node.initializer)) ||
        // `var mod = …` again.
        (ts.isVariableDeclaration(node) &&
          node !== declaration &&
          node.initializer !== undefined &&
          ts.isIdentifier(node.name) &&
          same(node.name))
      ) {
        found = true;
        return;
      }
      ts.forEachChild(node, look);
    };
    look(scope);
    reassigned.set(declaration, found);
    return !found;
  };

  // The name an `import('m').A.B` type takes from its module: its first.
  const importTypeOrigin = (
    node: ts.Identifier
  ): { specifier: string; name: string } | null => {
    let at: ts.Node = node;
    while (ts.isQualifiedName(at.parent) && at.parent.left === at) {
      at = at.parent;
    }
    const typeNode = at.parent;
    if (
      !ts.isImportTypeNode(typeNode) ||
      typeNode.qualifier !== at ||
      !ts.isLiteralTypeNode(typeNode.argument) ||
      !ts.isStringLiteral(typeNode.argument.literal)
    ) {
      return null;
    }
    return { specifier: typeNode.argument.literal.text, name: node.text };
  };

  // `ns.name`, `ns['name']`, `ns[1]`, `require('m').name` or the type
  // `ns.Name` where `ns` stands for a module the program does not hold.
  const namespaceOrigin = (
    node:
      | ts.Identifier
      | ts.PrivateIdentifier
      | ts.StringLiteralLike
      | ts.NumericLiteral
  ): { specifier: string; name: string; foreign: boolean } | null => {
    const parent = node.parent;
    const receiverNode =
      ts.isPropertyAccessExpression(parent) && parent.name === node
        ? parent.expression
        : ts.isElementAccessExpression(parent) &&
            parent.argumentExpression === node
          ? parent.expression
          : ts.isQualifiedName(parent) &&
              parent.right === node &&
              ts.isIdentifier(parent.left)
            ? parent.left
            : null;
    if (receiverNode === null) return null;
    const source = unresolvedNamespace(receiverNode);
    return source === null ? null : { ...source, name: node.text };
  };

  // A name that means the global of that name, not a parameter or a local:
  // declared nowhere, in the compiler's library, or in the global scope, as
  // a checked-in `declare var require` is.
  const globalName = (expression: ts.Expression): boolean =>
    (checker.getSymbolAtLocation(expression)?.declarations ?? []).every(
      (d) =>
        d.getSourceFile().fileName.startsWith(LIB) ||
        (!ts.isParameter(d) && inGlobalScope(d))
    );

  // A global the revision does not declare, such as `eval` or `require`:
  // declared nowhere or only in the compiler's library.
  const builtin = (expression: ts.Expression): boolean =>
    (checker.getSymbolAtLocation(expression)?.declarations ?? []).every((d) =>
      d.getSourceFile().fileName.startsWith(LIB)
    );

  const visit = (node: ts.Node): void => {
    syntaxIndex++;
    if (skip.has(node)) {
      // `ex.x = …` after `const ex = module.exports` still uses `ex`.
      const receiver = (node as ts.AccessExpression).expression;
      if (
        ts.isIdentifier(receiver) &&
        receiver.text !== 'exports' &&
        receiver.text !== 'module'
      ) {
        visit(receiver);
      }
      return;
    }
    const callee = calleeName(node);
    if (callee !== null) calleeNodes.add(callee);

    if (ts.isWithStatement(node)) {
      visit(node.expression);
      insideWith += 1;
      visit(node.statement);
      insideWith -= 1;
      return;
    }
    if (ts.isImportSpecifier(node)) {
      // `import { a as b }`: `a` names the export; `b` is a local name.
      const target = node.propertyName ?? node.name;
      reference(target, checker.getSymbolAtLocation(node.name), 'import');
      return;
    }
    if (ts.isImportClause(node)) {
      if (node.name !== undefined) {
        reference(node.name, checker.getSymbolAtLocation(node.name), 'import');
      }
      if (node.namedBindings !== undefined) visit(node.namedBindings);
      return;
    }
    if (ts.isNamespaceImport(node)) return;
    if (ts.isImportEqualsDeclaration(node)) {
      // `import B = A.B` names its target. `import a = require('./a')` is
      // an import, listed with the others, and of what the module exports
      // with `export =` when that is a declaration of the revision.
      if (ts.isExternalModuleReference(node.moduleReference)) {
        reference(node.name, checker.getSymbolAtLocation(node.name), 'import');
      } else {
        visit(node.moduleReference);
      }
      return;
    }
    if (ts.isExportSpecifier(node)) {
      // `export { a as b }`, and a string name: `export { 'a-b' as c }`.
      const target = node.propertyName ?? node.name;
      if (ts.isIdentifier(target) || ts.isStringLiteral(target)) {
        // A re-export's own name is the alias; the name it takes from the
        // module has no symbol when that module is not in the program.
        reference(
          target,
          node.parent.parent.moduleSpecifier === undefined
            ? checker.getExportSpecifierLocalTargetSymbol(node)
            : checker.getSymbolAtLocation(node.name),
          'export'
        );
      }
      return;
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      reference(
        node.name,
        checker.getShorthandAssignmentValueSymbol(node),
        'shorthand'
      );
      if (node.objectAssignmentInitializer !== undefined) {
        visit(node.objectAssignmentInitializer);
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      const [argument] = node.arguments;
      const computed =
        argument !== undefined && !ts.isStringLiteralLike(argument);
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (computed) {
          ambiguities.push({
            ...nodeSpan(node),
            reason: 'computed-import',
            name: null,
            candidates: [],
          });
        }
      } else if (ts.isIdentifier(node.expression) && builtin(node.expression)) {
        if (node.expression.text === 'require' && computed) {
          ambiguities.push({
            ...nodeSpan(node),
            reason: 'computed-require',
            name: null,
            candidates: [],
          });
        } else if (node.expression.text === 'eval') {
          ambiguities.push({
            ...nodeSpan(node),
            reason: 'eval',
            name: null,
            candidates: evalCandidates(node),
          });
        }
      }
    }
    if (
      ts.isElementAccessExpression(node) &&
      !ts.isStringLiteralLike(node.argumentExpression) &&
      !ts.isNumericLiteral(node.argumentExpression)
    ) {
      const type = checker.getTypeAtLocation(node.expression);
      const candidates =
        (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0
          ? []
          : [
              ...new Set(
                type
                  .getProperties()
                  .flatMap((p) => groupsOf(p, checker, groupFor))
              ),
            ].sort();
      ambiguities.push({
        ...nodeSpan(node),
        reason: 'computed-access',
        name: null,
        candidates,
      });
    }
    if (
      (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) &&
      ts.isElementAccessExpression(node.parent) &&
      node.parent.argumentExpression === node
    ) {
      const symbol = checker.getSymbolAtLocation(node);
      // `list[0]` on a typed array reads an index signature, not a member;
      // only an untyped receiver leaves a numeric key unresolved.
      const untyped =
        ts.isStringLiteralLike(node) ||
        (checker.getTypeAtLocation(node.parent.expression).flags &
          (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !==
          0;
      const origin = namespaceOrigin(node);
      if (symbol === undefined && origin !== null) {
        unresolvedImport(node, origin);
      } else if (symbol === undefined) {
        if (untyped) {
          byName.push({
            ...nodeSpan(node),
            reason: 'unresolved-member',
            name: node.text,
          });
        }
      } else {
        reference(node, symbol, 'use');
      }
    }
    // `({ open: o } = box)` names the property `open` of the box's type,
    // as a binding pattern does below, and so does a nested pattern such as
    // `({ lid: { open: o } } = box)`.
    if (ts.isObjectLiteralExpression(node) && isAssignmentPattern(node)) {
      const type = checker.getTypeOfAssignmentPattern(node);
      for (const property of node.properties) {
        if (
          !ts.isPropertyAssignment(property) &&
          !ts.isShorthandPropertyAssignment(property)
        ) {
          continue;
        }
        const key = property.name;
        const name = nameText(key);
        if (name === null) {
          ambiguities.push({
            ...nodeSpan(key),
            reason: 'computed-access',
            name: null,
            candidates:
              (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0
                ? []
                : [
                    ...new Set(
                      type
                        .getProperties()
                        .flatMap((p) => groupsOf(p, checker, groupFor))
                    ),
                  ].sort(),
          });
          continue;
        }
        if (ts.isPropertyAssignment(property)) patternKeys.add(key);
        const target = type.getProperty(name);
        // `({ name } = ns)` names what `ns.name` names.
        const source =
          target === undefined &&
          ts.isBinaryExpression(node.parent) &&
          node.parent.left === node
            ? unresolvedNamespace(node.parent.right)
            : null;
        if (source !== null) {
          unresolvedImport(key, { ...source, name });
        } else if (target === undefined) {
          byName.push({ ...nodeSpan(key), reason: 'unresolved-member', name });
        } else {
          reference(key, target, 'use');
        }
      }
    }
    // `const { open } = box` names the property `open` of the box's type.
    if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      node.dotDotDotToken === undefined
    ) {
      const key = node.propertyName ?? node.name;
      const name = nameText(key);
      if (ts.isComputedPropertyName(key) && name === null) {
        // `const { [k]: v } = box` may take any member of the box's type;
        // `const { ['open']: v } = box` names `open` as plainly as `open`.
        const type = checker.getTypeAtLocation(node.parent);
        ambiguities.push({
          ...nodeSpan(key),
          reason: 'computed-access',
          name: null,
          candidates:
            (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0
              ? []
              : [
                  ...new Set(
                    type
                      .getProperties()
                      .flatMap((p) => groupsOf(p, checker, groupFor))
                  ),
                ].sort(),
        });
      } else if (name !== null) {
        const property = checker
          .getTypeAtLocation(node.parent)
          .getProperty(name);
        // `const { name } = ns` names what `ns.name` names.
        const holder = node.parent.parent;
        const source =
          property === undefined &&
          ts.isVariableDeclaration(holder) &&
          holder.initializer !== undefined
            ? unresolvedNamespace(holder.initializer)
            : null;
        if (source !== null) {
          unresolvedImport(key, { ...source, name });
        } else if (property === undefined) {
          byName.push({ ...nodeSpan(key), reason: 'unresolved-member', name });
        } else {
          reference(key, property, 'use');
        }
      }
    }
    const bindingKey =
      (node.parent as ts.Node | undefined) !== undefined &&
      ts.isBindingElement(node.parent) &&
      ts.isObjectBindingPattern(node.parent.parent) &&
      node.parent.propertyName === node;
    if (
      (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) &&
      !definitionNames.has(node) &&
      !bindingKey &&
      !patternKeys.has(node)
    ) {
      const symbol = checker.getSymbolAtLocation(node);
      const parent = node.parent;
      const member =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isQualifiedName(parent) && parent.right === node) ||
        (ts.isJsxAttribute(parent) && parent.name === node);
      // A name through a namespace import of a missing module has no symbol
      // as a value, and the checker's unknown symbol as a type.
      const origin =
        symbol === undefined || (symbol.declarations ?? []).length === 0
          ? (namespaceOrigin(node) ??
            (ts.isIdentifier(node) ? importTypeOrigin(node) : null))
          : null;
      if (origin !== null) {
        unresolvedImport(node, origin);
      } else if (symbol !== undefined) {
        reference(node, symbol, 'use');
      } else if (insideWith > 0 && !member) {
        // The checker leaves names inside `with` unresolved on purpose: the
        // object may hold any of them.
        ambiguities.push({
          ...nodeSpan(node),
          reason: 'with',
          name: node.text,
          candidates: ownGroups.filter((g) => groupName(g) === node.text),
        });
      } else if (member) {
        byName.push({
          ...nodeSpan(node),
          reason: 'unresolved-member',
          name: node.text,
        });
      }
    }
    for (const doc of jsDocOf(node)) visit(doc);
    ts.forEachChild(node, visit);
  };
  visit(source);
  // What the module exports under each name, as an import of it resolves:
  // its own exports, `export { a as b }`, `export default a`, re-exports,
  // `export *` and the CommonJS exports the binder declared.
  const exports = new Map<string, readonly string[]>();
  const moduleSymbol =
    checker.getSymbolAtLocation(source) ?? (source as BoundFile).symbol;
  if (moduleSymbol !== undefined) {
    for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
      const found = groupsOf(symbol, checker, groupFor);
      if (found.length > 0) exports.set(symbol.getName(), found);
    }
  }
  return {
    references,
    calls,
    imports,
    ambiguities,
    byName,
    groups,
    exports,
  };
}

// --- Assembly -----------------------------------------------------------------

// The structure's files: every supported path, with name-based candidates
// filled in from the declarations of this revision.
function assemble(
  files: ReadonlyMap<string, SourceInput>,
  parsed: ReadonlyMap<string, Parsed>,
  analyzable: ReadonlySet<string>,
  resolved: ReadonlyMap<string, Resolved>,
  rules: AnalysisRequest['rules'],
  twice: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, FileAnalysis> {
  const members = new Map<string, Set<string>>();
  const exportsByName = new Map<string, Set<string>>();
  const declarations = new Map<string, Declaration[]>();
  for (const path of analyzable) {
    const file = parsed.get(path) as Parsed;
    const { groups, exports } = resolved.get(path) as Resolved;
    for (const [name, list] of exports) {
      const set = exportsByName.get(name) ?? new Set<string>();
      for (const group of list) set.add(group);
      exportsByName.set(name, set);
    }
    // Locators that two declarations claim without merging.
    const slots = new Map<string, number>();
    for (const draft of file.drafts) {
      if (draft.slot === null) continue;
      const key = `${locatorKey(draft.locator)}\0${draft.slot}`;
      slots.set(key, (slots.get(key) ?? 0) + 1);
    }
    const ambiguous = new Set<string>(twice.get(path) ?? []);
    for (const [key, count] of slots) {
      if (count > 1) ambiguous.add(key.split('\0')[0]);
    }
    // Two default exports, such as an arrow function and a class, named or
    // not, claim one export: neither is the default an import gets.
    const defaults = new Set(
      file.drafts
        .filter(
          (d) =>
            d.slot !== null &&
            d.locator.container.length === 0 &&
            (ts.isExportAssignment(d.node) ||
              hasModifier(d.node, ts.SyntaxKind.DefaultKeyword))
        )
        .map((d) => locatorKey(d.locator))
    );
    if (defaults.size > 1) for (const key of defaults) ambiguous.add(key);
    const list = file.drafts.map((draft, i) => {
      const group = groups[i];
      const { locator } = draft;
      if (MEMBER_KINDS.has(locator.kind)) {
        const set = members.get(locator.name) ?? new Set<string>();
        set.add(group);
        members.set(locator.name, set);
      }
      return {
        locator,
        symbol: group,
        name: draft.name,
        whole: draft.whole,
        ...(draft.body === undefined ? {} : { body: draft.body }),
        ...(ts.isBindingElement(draft.node) &&
        draft.node.propertyName === undefined &&
        ts.isObjectBindingPattern(draft.node.parent)
          ? { binding: true }
          : {}),
        exported: draft.exported,
        ambiguous: ambiguous.has(locatorKey(locator)),
      } satisfies Declaration;
    });
    declarations.set(path, list);
  }
  const out = new Map<string, FileAnalysis>();
  for (const input of [...files.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  )) {
    const { path, contentId } = input;
    const generated =
      rules.generated(path) || parsed.get(path)?.marker === true;
    const base = {
      path,
      contentId,
      generated,
      unresolved: 0,
      references: [],
      calls: [],
      imports: [],
      ambiguities: [],
      declarations: [],
    };
    if (rules.excluded(path)) {
      out.set(path, {
        ...base,
        status: 'excluded',
        reason: null,
        diagnostics: [],
      });
      continue;
    }
    if (input.text === null) {
      out.set(path, {
        ...base,
        status: 'unanalyzed',
        reason: input.unreadable ?? 'encoding',
        diagnostics: [],
      });
      continue;
    }
    const file = parsed.get(path) as Parsed;
    if (!analyzable.has(path)) {
      out.set(path, {
        ...base,
        status: 'unanalyzed',
        reason: 'syntax',
        diagnostics: file.diagnostics,
      });
      continue;
    }
    const result = resolved.get(path) as Resolved;
    const named: Ambiguity[] = result.byName.map((site) => ({
      start: site.start,
      end: site.end,
      line: site.line,
      reason: site.reason,
      name: site.name,
      candidates: [
        ...((site.reason === 'unresolved-member' ? members : exportsByName).get(
          site.name
        ) ?? []),
      ].sort(),
    }));
    const bound = file.source as BoundFile;
    out.set(path, {
      ...base,
      status: 'analyzed',
      bindings: Array.from(bound.locals?.values() ?? [], (s) => s.getName()),
      exportNames: Array.from(bound.symbol?.exports?.values() ?? [], (s) =>
        s.getName()
      ),
      reason: null,
      diagnostics: [],
      declarations: declarations.get(path) ?? [],
      references: result.references,
      calls: result.calls,
      imports: result.imports,
      // A name that matches no declaration cannot refer to a symbol of the
      // workspace: it is counted, not listed.
      ambiguities: [
        ...result.ambiguities,
        ...named.filter((a) => a.candidates.length > 0),
      ].sort((a, b) => a.start - b.start),
      unresolved: named.filter((a) => a.candidates.length === 0).length,
    });
  }
  return out;
}
