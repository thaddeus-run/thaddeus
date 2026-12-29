import { address } from '@thaddeus.run/store';
import { describe, expect, test } from 'bun:test';

import { formatLocator, type Locator, repositoryRules } from '../src/analysis';
import { nextIdentity, symbolId, type SymbolShape } from '../src/identity';
import { type ModelEntry, ModelLimitError, SemanticModel } from '../src/model';
import { installedLib, TypeScriptAnalyzer } from '../src/typescript';

// THA-36: the TypeScript and JavaScript analyzer, the incremental model and
// the identity rules of the semantic authority design, sections 5 to 7.

const analyzer = new TypeScriptAnalyzer();
const blobs = new Map<string, Uint8Array>();

function put(content: string | Uint8Array): string {
  const bytes =
    typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const id = address(bytes);
  blobs.set(id, bytes);
  return id;
}

function open(
  files: Record<string, string | Uint8Array>,
  head = 'base-head',
  partition = 'tenant'
): Promise<SemanticModel> {
  return SemanticModel.open(
    {
      analyzer,
      partition,
      load: (_path, id, max) => {
        const bytes = blobs.get(id) ?? null;
        return Promise.resolve(
          bytes !== null && bytes.length > max ? null : bytes
        );
      },
      limits: { fileBytes: 64 * 1024 },
    },
    {
      head,
      files: Object.entries(files).map(([path, c]) => [path, put(c)] as const),
    }
  );
}

let entries = 0;
function entry(
  model: SemanticModel,
  changes: Record<string, string | null>,
  declared: ModelEntry['declared'] = []
): ModelEntry {
  entries += 1;
  return {
    seq: model.at.seq + 1,
    id: `entry-${entries}`,
    changes: Object.entries(changes).map(([path, text]) => ({
      path,
      after: text === null ? null : put(text),
    })),
    declared,
  };
}

// A structure's files without their content ids, to compare two runs.
const strip = (m: SemanticModel) =>
  [...m.structure.files.values()].map(({ contentId: _c, ...rest }) => rest);

// `path#name` for each id-carrying symbol of a file.
function ids(model: SemanticModel, path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of model.symbolsIn(path)) {
    if (s.id !== null) out[s.display] = s.id;
  }
  return out;
}

// Where references to a display name are, as `path:line`.
function referencesTo(model: SemanticModel, display: string): string[] {
  const symbol = [...model.identity.symbols.values()].find((s) =>
    s.locators.some((l) => formatLocator(l) === display)
  );
  if (symbol === undefined) return [];
  return model
    .references(symbol.id)
    .map((r) => `${r.path}:${r.line}${r.named ? '' : ' (alias)'}`)
    .sort();
}

const AUTH = `export class AuthService {
  refresh(): void {}
  static make(): AuthService { return new AuthService(); }
}
export function refresh(): number;
export function refresh(n?: number): number { return n ?? 1; }
export interface Session { token: string }
export interface Session { expires: number }
export enum Mode { Fast, Safe }
export namespace Keys { export const size = 32; }
export default function () { return refresh(); }
`;

const USE = `import fallback, { refresh as renew, AuthService, Mode, Keys, type Session } from './auth';
import * as auth from './auth.js';
export { refresh } from './auth';

export function login(s: AuthService, session: Session): number {
  renew();
  auth.refresh();
  s.refresh();
  AuthService.make().refresh();
  const options = { renew };
  return Keys.size + Mode.Safe + session.expires + fallback() + options.renew();
}
`;

const PLAIN = `exports.rotate = function () { return 1; };
const auth = require('./legacy');
auth.rotate();
exports.rotate = () => auth.rotate();
exports.Box = class Inner { open() {} };
new auth.Box().open();
`;

describe('THA-36 TypeScript and JavaScript analyzer', () => {
  test('resolves definitions, references, calls and imports across files, bound to the analyzer version', async () => {
    const model = await open({
      'src/auth.ts': AUTH,
      'src/use.ts': USE,
      'src/legacy.js': PLAIN.replace(
        "require('./legacy')",
        "require('./legacy.js')"
      ),
      'README.md': '# not code\n',
    });
    expect(model.analyzer.family).toBe('typescript');
    expect(model.analyzer.version).toMatch(
      /^typescript@5\.\d+\.\d+\+thaddeus\.\d+\+lib\.[0-9a-f]{12}$/
    );
    // The library file a program starts from is part of the version, not
    // only the library files it is given.
    const full = installedLib('lib.esnext.full.d.ts');
    expect(
      new TypeScriptAnalyzer({ lib: full, libRoot: 'lib.es5.d.ts' }).version
        .version
    ).not.toBe(
      new TypeScriptAnalyzer({ lib: full, libRoot: 'lib.esnext.full.d.ts' })
        .version.version
    );
    expect(model.at).toEqual({ seq: 0, entry: 'base-head' });

    // Overloads and the two interface declarations merge into one symbol
    // each; members, enum members and namespace members have locators.
    const auth = ids(model, 'src/auth.ts');
    expect(Object.keys(auth).sort()).toEqual([
      'src/auth.ts#AuthService',
      'src/auth.ts#AuthService.make',
      'src/auth.ts#AuthService.refresh',
      'src/auth.ts#Keys',
      'src/auth.ts#Keys.size',
      'src/auth.ts#Mode',
      'src/auth.ts#Mode.Fast',
      'src/auth.ts#Mode.Safe',
      'src/auth.ts#Session',
      'src/auth.ts#Session.expires',
      'src/auth.ts#Session.token',
      'src/auth.ts#default',
      'src/auth.ts#refresh',
    ]);
    const sessions = model
      .symbolsIn('src/auth.ts')
      .filter((s) => s.display === 'src/auth.ts#Session');
    expect(sessions).toHaveLength(2);
    expect(sessions[0]?.id).toBe(sessions[1]?.id as string);

    // Aliased, namespace, re-exported and shorthand uses resolve to the
    // function; typed receivers and a return type resolve to the method.
    expect(referencesTo(model, 'src/auth.ts#refresh')).toEqual([
      'src/auth.ts:11',
      'src/use.ts:1',
      'src/use.ts:10 (alias)',
      'src/use.ts:3',
      'src/use.ts:6 (alias)',
      'src/use.ts:7',
    ]);
    expect(referencesTo(model, 'src/auth.ts#AuthService.refresh')).toEqual([
      'src/use.ts:8',
      'src/use.ts:9',
    ]);
    expect(referencesTo(model, 'src/auth.ts#Session')).toEqual([
      'src/use.ts:1',
      'src/use.ts:5',
    ]);
    expect(referencesTo(model, 'src/legacy.js#rotate')).toEqual([
      'src/legacy.js:3',
      'src/legacy.js:4',
    ]);
    // A class assigned to an export declares its members, and `new` of it
    // is a reference and a call to the export.
    expect(referencesTo(model, 'src/legacy.js#Box.open')).toEqual([
      'src/legacy.js:6',
    ]);
    expect(referencesTo(model, 'src/legacy.js#Box')).toEqual([
      'src/legacy.js:6',
    ]);

    const use = model.structure.files.get('src/use.ts');
    const display = (group: string | null): string =>
      group === null
        ? '(top level)'
        : formatLocator({
            path: (JSON.parse(group) as string[])[0],
            container: (JSON.parse(group) as string[][])[1],
            name: (JSON.parse(group) as string[])[2],
            kind: 'function',
          });
    expect(
      [
        ...new Set(
          use?.calls.map((c) => `${display(c.from)} -> ${display(c.to)}`)
        ),
      ].sort()
    ).toEqual([
      'src/use.ts#login -> src/auth.ts#AuthService.make',
      'src/use.ts#login -> src/auth.ts#AuthService.refresh',
      'src/use.ts#login -> src/auth.ts#default',
      'src/use.ts#login -> src/auth.ts#refresh',
    ]);
    expect(
      use?.imports.map((i) => [i.specifier, i.kind, i.resolved, i.external])
    ).toEqual([
      ['./auth', 'import', 'src/auth.ts', false],
      ['./auth.js', 'import', 'src/auth.ts', false],
      ['./auth', 'export', 'src/auth.ts', false],
    ]);
    expect(
      model.structure.files.get('src/legacy.js')?.imports.map((i) => i.kind)
    ).toEqual(['require']);
    // Assigning a CommonJS export again writes the same symbol, and a call
    // in the assigned function comes from it.
    const rotates = model
      .symbolsIn('src/legacy.js')
      .filter((s) => s.display === 'src/legacy.js#rotate');
    expect(rotates.map((s) => s.ambiguous)).toEqual([false, false]);
    expect(rotates[0]?.id).toBe(rotates[1]?.id as string);
    expect(
      model.structure.files
        .get('src/legacy.js')
        ?.calls.map((c) => `${display(c.from)} -> ${display(c.to)}`)
    ).toEqual([
      '(top level) -> src/legacy.js#rotate',
      'src/legacy.js#rotate -> src/legacy.js#rotate',
      '(top level) -> src/legacy.js#Box',
      '(top level) -> src/legacy.js#Box.open',
    ]);
    expect(model.coverage()).toMatchObject({
      supported: 3,
      analyzed: 3,
      unsupported: 1,
      unanalyzed: [],
    });
  });

  test('reports ambiguous, generated, excluded and unparseable files instead of guessing', async () => {
    // Fixture text is parsed, never run: `eval` and `with` here are code
    // the analyzer must report as unresolvable.
    const model = await open({
      // As in Git: `src` names a file called src, not the directory's files;
      // `[z-a]` matches `z`; a class Git does not know matches nothing; a
      // macro sets what it stands for; a line with a token that is no
      // attribute, such as a trailing comment, is ignored whole.
      // A byte order mark opens the file; a macro unset on a later line sets
      // nothing it stands for.
      // Git's own `binary` macro unsets `text` before a macro of that name
      // can fill in; one CR before the LF is not part of a line's 2048
      // bytes; an escaped byte order mark is part of a quoted pattern; and
      // Git reads the file as bytes, so one that is not UTF-8 counts.
      '.gitattributes': new Uint8Array([
        ...new TextEncoder().encode(
          `\ufeffgen/** linguist-generated\nfixtures/** -thaddeus-analyze\nsrc -thaddeus-analyze\n[z-a].ts -thaddeus-analyze\n[[:__proto__:]].ts -thaddeus-analyze\n[attr]made linguist-generated\nsrc/macro.ts made\nsrc/unmade.ts made\nsrc/unmade.ts -made\nsrc/late.ts linguist-generated # not an attribute\nsrc/nb\u00a0sp.ts -thaddeus-analyze\n[attr]text linguist-generated -thaddeus-analyze\nsrc/bin.ts text binary\n${'src/long.ts -thaddeus-analyze'.padEnd(2047, ' ')}\r\n"\\357\\273\\277bom.ts" -thaddeus-analyze\n`
        ),
        ...[0x23, 0xff, 0x0a],
      ]),
      'src/bin.ts': 'export const bin = 1;\n',
      'src/long.ts': 'this is ( not code\n',
      '\ufeffbom.ts': 'this is ( not code\n',
      'z.ts': 'export const z = 1;\n',
      'src/unmade.ts': 'export const unmade = 1;\n',
      // A declaration exported only by `export default` is a candidate for a
      // default import a package would answer.
      'src/dflt.ts': 'class Kept {}\nexport default Kept;\n',
      // ... and so is one exported by `export default (A)`, and one a module
      // re-exports under another name.
      'src/paren.ts': 'class Wrapped {}\nexport default (Wrapped);\n',
      // An arrow function exported as the default is a declaration, which
      // an import of it references and calls.
      'src/arrow.ts': 'export default () => 1;\n',
      'src/arrowuse.ts': "import f from './arrow';\nexport const g = f();\n",
      'src/barrel.ts': "export { Box as Boxed } from './box';\n",
      // `export default (Wrapped)` stands for Wrapped through a re-export
      // and `export *`, for candidates and for resolved uses alike.
      'src/pbarrel.ts': "export { default as Wrapper } from './paren';\n",
      'src/pstar.ts': "export * from './pbarrel';\n",
      'src/puse.ts':
        "import { Wrapper } from './pstar';\nexport const w = new Wrapper();\n",
      // A CommonJS export of a value the revision does not declare is still
      // a candidate under its name.
      'src/shim.js': 'exports.Shimmed = Array;\n',
      'src/shimuse.ts':
        "import { Shimmed } from './shim';\nShimmed();\nexport { Shimmed as Reshimmed } from './shim';\n",
      // A call through an export assigned again goes to the export; one
      // through a module that forwards an export of a library value goes to
      // the export the caller named; one of a value nothing declares, too.
      'src/over.js':
        'function first() { return 1; }\nexports.X = first;\nexports.X = () => 2;\n',
      'src/fwd.js':
        "const B = require('./shim').Shimmed;\nexports.Alias = B;\nexports.Buf = Buffer;\n",
      'src/calls.ts':
        "import { X } from './over';\nimport { Alias, Buf } from './fwd';\nimport * as overNs from './over';\nimport { Y } from './over2';\nimport * as o2 from './over2';\nX(); Alias(); Buf(); overNs.X(); Y(); o2.Y();\n",
      // An export assigned once, with a property added to it, stays an
      // alias of its value however it is reached.
      'src/over2.js':
        'function first2() { return 1; }\nexports.Y = first2;\nexports.Y.extra = 1;\n',
      // An imported type keeps its references beside a value of its name.
      'src/fnty.ts': 'export type Fn = () => void;\nexport interface Base {}\n',
      'src/fnuse.ts':
        "import type { Fn, Base } from './fnty';\nconst Fn: Fn = () => {};\nexport { Fn };\nFn();\nconst Base = 0;\nexport interface Derived extends Base {}\nexport const b = Base;\n",
      // A JSDoc typedef is a type of its JavaScript module.
      'src/jsdoctype.js':
        '/** @typedef {string} Name */\nexport const n = 1;\n',
      'src/jsdocuse.ts':
        "import type { Name } from './jsdoctype';\nexport function use(value: Name) { return value; }\n",
      // A package that forwards a module the revision does not hold is no
      // missing package itself; a parameter named `require` is no import.
      'node_modules/fwdpkg/index.d.ts':
        "import fs = require('node:fs');\nexport = fs;\n",
      'src/fbarrel.ts': "export * as fp from 'fwdpkg';\n",
      'src/fuse.ts':
        "import { fp } from './fbarrel';\nexport const r = fp.readFile;\n",
      'src/rf.ts': 'export function readFile() {}\n',
      'src/loader.ts':
        "export function execute(require: (name: string) => any) { return require('@acme/box').close; }\n",
      // A require of a module the revision analyzes leaves its names to the
      // checker; one the compiler types as `any` is a member it cannot find.
      'src/dynuse.ts':
        "export function f() { const { close } = require('./box'); return close; }\n",
      // Names a JavaScript file takes from a missing module by `require`,
      // JSDoc `@import` and an `import()` type.
      'src/req.js':
        "const { Box: reqBox } = require('@acme/box');\nconst req = require('@acme/box');\n/** @import { Crate } from '@acme/box' */\n/** @type {import('@acme/box').Box} */\nlet typed;\nconst direct = require('@acme/box').Box;\nmodule.exports = [reqBox, req.Crate, typed, direct];\n",
      // The binder declares these CommonJS exports, `empty` excepted, and
      // in a `.mjs` file without import or export too.
      'src/forms.js':
        "const ex = module.exports;\nex.viaAlias = function () {};\nexports['viaKey'] = function () {};\nexports.empty = void 0;\nexports[1] = function () {};\n",
      'src/esm.mjs': 'exports.inMjs = function named() {};\n',
      // A local `exports` in a module is an ordinary binding, not CommonJS.
      'src/localexports.ts':
        'export class Holder { value = 0; }\nconst exports = new Holder();\nexports.value = 1;\n',
      // Git splits a line on spaces and tabs only, not a no-break space.
      'src/nb\u00a0sp.ts': 'this is ( not code\n',
      // The compiler takes `./x*/` as the import source, `*/` included.
      'src/pragma.tsx': '/** @jsxImportSource ./x*/\nexport const c = <b />;\n',
      'src/x/jsx-runtime.ts':
        'export namespace JSX { export interface IntrinsicElements { b: {} } }\n',
      'src/macro.ts': 'export const macro = 1;\n',
      // A marker past the first 2 KiB of bytes does not count.
      'src/late.ts': `// ${'é'.repeat(1050)}\n// @generated\nexport const late = 1;\n`,
      // A reference path that climbs out of the repository names nothing.
      'top.ts': '/// <reference path="../types.d.ts" />\nexport {};\n',
      'types.d.ts': 'declare const typed: number;\n',
      'src/box.ts': `export class Box { open(): void {} ['close'](): void {} }
export function poke(box: Box, key: 'open' | 'close', loose: any) {
  box[key]();
  loose.open();
}
export { Box as Crate };
`,
      'src/dynamic.js': `const name = 'x';
const mod = require(name);
eval('poke()');
with (mod) { poke(); }
function poke() {}
function twice() {}
function twice() {}
`,
      'src/pkg.ts': `import { Box, Crate, Boxed, Kept, Wrapper, Shimmed, Reshimmed, X } from '@acme/box';\nimport Fallback from '@acme/fallback';\nexport const made = new Box();\nexport const other = new Crate();\nexport const third = new Fallback();\nimport * as api from '@acme/api';\nexport const fourth = [api.Box, api['Box']];\nconst { Crate: c1 } = api;\nlet c2;\n({ Crate: c2 } = api);\nexport const fifth = [c1, c2];\nexport const sixth = [(api).Box, api!.Box, (api)['Box'], api[1]];\nexport { Crate as Recrated } from '@acme/box';\nimport type * as types from '@acme/types';\nexport type T = types.Box;\nexport { 'public-refresh' as pr } from '@acme/box';\nexport type U = import('@acme/box').Box;\nexport { Crate as Again };\nexport type V = import('@acme/box').Box.Inner.Deep;\nexport async function g() { const { Box: ab } = await import('@acme/box'); const am = await import('@acme/box'); return [ab, am.Crate]; }\n`,
      // `eval` may use what is in scope where it runs, imports included.
      'src/evaluser.ts':
        "import { Box } from './box';\nexport function run(code: string) { return [Box, eval(code)]; }\n",
      // A string-named export, and a re-export of it by that name.
      'src/strexport.ts':
        "function refresh() {}\nexport { refresh as 'public-refresh' };\n",
      'src/strre.ts':
        "export { 'public-refresh' as refreshed } from './strexport';\n",
      // A class expression in parentheses declares its members too.
      'src/parenclass.ts': 'export const Boxy = (class { lid() {} });\n',
      'src/parenclass.js': 'exports.Klass = (class { lid() {} });\n',
      // A class the module itself is, through `export =`.
      'src/eqcls.cts': 'export = class { pin() {} };\n',
      'src/equse.cts':
        "import Pin = require('./eqcls.cts');\nnew Pin().pin();\n",
      // An import-equals of a module that exports a class with `export =`
      // references the class.
      'src/eqnamed.cts': 'class Gate {}\nexport = Gate;\n',
      'src/eqnameduse.cts':
        "import Gate = require('./eqnamed.cts');\nexport const g = new Gate();\n",
      // A class the module itself is, through `module.exports`.
      'src/cjsclass.js': 'module.exports = class { latch() {} };\n',
      'src/cjsuse.js':
        "const Latch = require('./cjsclass');\nnew Latch().latch();\n",
      // A namespace of a missing module, re-exported and imported by name.
      'src/nsre.ts': "export * as remote from '@acme/box';\n",
      'src/nsuse.ts':
        "import { remote } from './nsre';\nexport const nb = remote.Box;\n",
      // An internal import-equals alias names its target.
      'src/space.ts':
        'export namespace API { export class Box {} }\nimport LocalBox = API.Box;\nexport const lb = new LocalBox();\n',
      'src/twice.ts':
        'let x = 1;\nvar x = 2;\nif (x) { var y = x; }\nfor (var i = 0; i < 1; i++) {}\n',
      'src/loose.ts': `import { Box } from './box';
export function use(any: any, box: Box) {
  any['open']();
  any.nothingDeclaresThis();
  const { close } = box;
  close();
  let shut;
  ({ close: shut } = box);
  const { ['close']: also } = box;
  ({ lid: { close: shut } } = { lid: box });
}
`,
      'src/half.ts': 'export function half( {\n',
      'src/typed.js': 'let n: number = 1;\n',
      'src/latin1.ts': new Uint8Array([0x63, 0x6f, 0x6e, 0x73, 0x74, 0xe9]),
      'src/huge.ts': `export const big = '${'x'.repeat(70 * 1024)}';\n`,
      'gen/api.ts': '// generated\nexport const api = 1;\n',
      'src/marked.ts': '// @generated by protoc\nexport const marked = 1;\n',
      'fixtures/broken.ts': 'this is not ( code\n',
    });
    const coverage = model.coverage();
    expect(
      coverage.unanalyzed.map((u) => [
        u.path,
        u.reason,
        u.diagnostics.length > 0,
      ])
    ).toEqual([
      ['src/half.ts', 'syntax', true],
      ['src/huge.ts', 'too-large', false],
      ['src/latin1.ts', 'encoding', false],
      ['src/typed.js', 'syntax', true],
    ]);
    // A diagnostic is a byte range in the stored file.
    expect(coverage.unanalyzed[0]?.diagnostics[0]).toEqual({
      start: 24,
      end: 24,
      line: 2,
      message: "'}' expected.",
    });
    expect(coverage.excluded).toEqual([
      'fixtures/broken.ts',
      'src/long.ts',
      'src/nb\u00a0sp.ts',
      'z.ts',
      '\ufeffbom.ts',
    ]);
    expect(
      model.structure.files
        .get('src/pragma.tsx')
        ?.imports.map((i) => [i.specifier, i.resolved])
    ).toEqual([
      ['./x*//jsx-runtime', null],
      ['./x*//jsx-dev-runtime', null],
    ]);
    expect(
      model.structure.files.get('top.ts')?.imports.map((i) => i.resolved)
    ).toEqual([null]);
    expect(coverage.generated).toEqual([
      'gen/api.ts',
      'src/macro.ts',
      'src/marked.ts',
    ]);
    expect(coverage.ambiguousLocators).toEqual([
      'src/dynamic.js#twice',
      'src/twice.ts#x',
    ]);
    expect(ids(model, 'src/dynamic.js')).not.toHaveProperty(
      'src/dynamic.js#twice'
    );

    const box = ids(model, 'src/box.ts')['src/box.ts#Box.open'];
    const reasons = (path: string) =>
      model.structure.files
        .get(path)
        ?.ambiguities.map((a) => [
          a.reason,
          a.name,
          a.candidates.map((c) => model.idOf(c)),
        ]);
    const close = ids(model, 'src/box.ts')['src/box.ts#Box.close'];
    expect(reasons('src/box.ts')).toEqual([
      ['computed-access', null, [close, box]],
      ['unresolved-member', 'open', [box]],
    ]);
    expect(reasons('src/dynamic.js')?.map(([reason]) => reason)).toEqual([
      'computed-require',
      'eval',
      'with',
    ]);
    // An import the revision cannot resolve is reported once, where it binds.
    // ... also under a name it is exported as.
    // `Kept` is exported only as a default, so `{ Kept }` names nothing.
    const boxId = ids(model, 'src/box.ts')['src/box.ts#Box'];
    const wrappedId = ids(model, 'src/paren.ts')['src/paren.ts#Wrapped'];
    expect(
      reasons('src/pkg.ts')?.map(([reason, name, candidates]) => [
        reason,
        name,
        [...(candidates as string[])].sort(),
      ])
    ).toEqual([
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Crate', [boxId]],
      ['unresolved-import', 'Boxed', [boxId]],
      ['unresolved-import', 'Wrapper', [wrappedId]],
      [
        'unresolved-import',
        'Shimmed',
        [ids(model, 'src/shim.js')['src/shim.js#Shimmed']],
      ],
      [
        'unresolved-import',
        'Reshimmed',
        [ids(model, 'src/shim.js')['src/shim.js#Shimmed']],
      ],
      // An export assigned a name and then a value is that export.
      ['unresolved-import', 'X', [ids(model, 'src/over.js')['src/over.js#X']]],
      [
        'unresolved-import',
        'default',
        [
          ids(model, 'src/arrow.ts')['src/arrow.ts#default'],
          ids(model, 'src/dflt.ts')['src/dflt.ts#Kept'],
          wrappedId,
        ].sort(),
      ],
      // A namespace member names the export the same way with any syntax:
      // `api.Box`, `api['Box']`, `const { Crate } = api` and
      // `({ Crate } = api)`.
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Crate', [boxId]],
      ['unresolved-import', 'Crate', [boxId]],
      // ... also through parentheses, `!` and a numeric key.
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Box', [boxId]],
      [
        'unresolved-import',
        '1',
        [ids(model, 'src/forms.js')['src/forms.js#1']],
      ],
      // A re-export from a module the revision does not hold, too, and a
      // type named through a namespace import of one.
      ['unresolved-import', 'Crate', [boxId]],
      ['unresolved-import', 'Box', [boxId]],
      [
        'unresolved-import',
        'public-refresh',
        [ids(model, 'src/strexport.ts')['src/strexport.ts#refresh']],
      ],
      // `import('@acme/box').Box` as a type, also with a longer qualifier;
      // `export { Crate as Again }` of the import is not reported again;
      // names taken from `await import('@acme/box')`.
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Crate', [boxId]],
    ]);
    expect(reasons('src/evaluser.ts')?.map(([reason]) => reason)).toEqual([
      'eval',
    ]);
    expect(reasons('src/evaluser.ts')?.[0]?.[2]).toEqual(
      expect.arrayContaining([
        boxId,
        ids(model, 'src/evaluser.ts')['src/evaluser.ts#run'],
      ])
    );
    expect(reasons('src/dynuse.ts')).toEqual([
      [
        'unresolved-member',
        'close',
        [ids(model, 'src/box.ts')['src/box.ts#Box.close']],
      ],
    ]);
    expect(
      reasons('src/req.js')?.map(([reason, name, candidates]) => [
        reason,
        name,
        [...(candidates as string[])].sort(),
      ])
    ).toEqual([
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Crate', [boxId]],
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Box', [boxId]],
      ['unresolved-import', 'Crate', [boxId]],
    ]);
    expect([
      ...Object.keys(ids(model, 'src/parenclass.ts')),
      ...Object.keys(ids(model, 'src/parenclass.js')),
    ]).toEqual([
      'src/parenclass.ts#Boxy',
      'src/parenclass.ts#Boxy.lid',
      'src/parenclass.js#Klass',
      'src/parenclass.js#Klass.lid',
    ]);
    expect(Object.keys(ids(model, 'src/eqcls.cts'))).toEqual([
      'src/eqcls.cts#export=',
      'src/eqcls.cts#export=.pin',
    ]);
    expect(
      model.structure.files
        .get('src/equse.cts')
        ?.calls.map((c) => (JSON.parse(c.to) as string[])[2])
    ).toEqual(['export=', 'pin']);
    expect(referencesTo(model, 'src/eqnamed.cts#Gate')).toEqual([
      'src/eqnamed.cts:2',
      'src/eqnameduse.cts:1',
      'src/eqnameduse.cts:2',
    ]);
    expect(Object.keys(ids(model, 'src/cjsclass.js'))).toEqual([
      'src/cjsclass.js#export=',
      'src/cjsclass.js#export=.latch',
    ]);
    expect(
      model.structure.files
        .get('src/cjsuse.js')
        ?.calls.map((c) => (JSON.parse(c.to) as string[])[2])
    ).toEqual(['export=', 'latch']);
    expect(reasons('src/nsuse.ts')).toEqual([
      ['unresolved-import', 'Box', [boxId]],
    ]);
    const callee = (to: string) => {
      const [path, , name] = JSON.parse(to) as [string, string[], string];
      return [path, name];
    };
    expect(
      model.structure.files.get('src/calls.ts')?.calls.map((c) => callee(c.to))
    ).toEqual([
      ['src/over.js', 'X'],
      ['src/fwd.js', 'Alias'],
      ['src/fwd.js', 'Buf'],
      ['src/over.js', 'X'],
      ['src/over2.js', 'first2'],
      ['src/over2.js', 'first2'],
    ]);
    // ... and a call of the name is a call of the value.
    expect(referencesTo(model, 'src/fnty.ts#Fn')).toEqual([
      'src/fnuse.ts:1',
      'src/fnuse.ts:2',
      'src/fnuse.ts:3',
    ]);
    expect(
      model.structure.files.get('src/fnuse.ts')?.calls.map((c) => callee(c.to))
    ).toEqual([['src/fnuse.ts', 'Fn']]);
    // An interface's `extends` names the type; `Base` as a value is the
    // local value.
    expect([
      referencesTo(model, 'src/fnty.ts#Base'),
      referencesTo(model, 'src/fnuse.ts#Base'),
    ]).toEqual([['src/fnuse.ts:1', 'src/fnuse.ts:6'], ['src/fnuse.ts:7']]);
    expect(referencesTo(model, 'src/jsdoctype.js#Name')).toEqual([
      'src/jsdocuse.ts:1',
      'src/jsdocuse.ts:2',
    ]);
    expect([reasons('src/fuse.ts'), reasons('src/loader.ts')]).toEqual([
      [],
      [['unresolved-member', 'close', [close]]],
    ]);
    expect(referencesTo(model, 'src/strexport.ts#refresh')).toEqual([
      'src/strexport.ts:2',
      'src/strre.ts:1 (alias)',
    ]);
    // A call through an import of `exports.Shimmed = Array` calls Shimmed.
    const group = (path: string, name: string): string =>
      model.structure.files
        .get(path)
        ?.declarations.find((d) => d.locator.name === name)?.symbol ?? '';
    expect(
      model.structure.files.get('src/shimuse.ts')?.calls.map((c) => c.to)
    ).toEqual([group('src/shim.js', 'Shimmed')]);
    expect(
      model.structure.files.get('src/puse.ts')?.calls.map((c) => c.to)
    ).toEqual([group('src/paren.ts', 'Wrapped')]);
    expect(referencesTo(model, 'src/space.ts#API.Box')).toEqual([
      'src/space.ts:2',
      'src/space.ts:3 (alias)',
    ]);
    expect(referencesTo(model, 'src/paren.ts#Wrapped')).toEqual([
      'src/paren.ts:2',
      'src/pbarrel.ts:1 (alias)',
      'src/puse.ts:1 (alias)',
      'src/puse.ts:2 (alias)',
    ]);
    // The alias of `module.exports` is used where it assigns an export.
    expect(referencesTo(model, 'src/forms.js#ex')).toEqual(['src/forms.js:2']);
    expect(referencesTo(model, 'src/arrow.ts#default')).toEqual([
      'src/arrowuse.ts:1 (alias)',
      'src/arrowuse.ts:2 (alias)',
    ]);
    expect(
      model.structure.files.get('src/arrowuse.ts')?.calls.map((c) => c.to)
    ).toEqual([
      model.structure.files.get('src/arrow.ts')?.declarations[0]
        ?.symbol as string,
    ]);
    expect([
      ...Object.keys(ids(model, 'src/forms.js')),
      ...Object.keys(ids(model, 'src/esm.mjs')),
    ]).toEqual([
      'src/forms.js#ex',
      'src/forms.js#viaAlias',
      'src/forms.js#viaKey',
      'src/forms.js#1',
      'src/esm.mjs#inMjs',
    ]);
    // Git drops a CR only before an LF, and reads a class name as bytes.
    const rules = (text: string) =>
      repositoryRules(new TextEncoder().encode(text)).excluded('a.ts');
    expect([
      rules(`${'a.ts -thaddeus-analyze'.padEnd(2047, ' ')}\r`),
      rules('"[[:\\357\\273\\277alpha:]].ts" -thaddeus-analyze\n'),
    ]).toEqual([false, false]);

    // A default export keeps its declaration through `as` and `satisfies`,
    // and stands for what `X['run']` names; two defaults of different
    // kinds claim one export, so neither has an id.
    const defaults = await open(
      {
        'asserted.ts': 'export default (() => 1) satisfies () => number;\n',
        'asfn.ts': 'function f() {}\nexport default f as Function;\n',
        'staticrun.ts':
          "class X { static run() {} }\nexport default (X['run']);\n",
        'clash.ts': 'export default () => 1;\nexport default class {}\n',
        'clash2.ts': 'export default () => 1;\nexport default class C {}\n',
        'use.ts':
          "import a from './asserted';\nimport b from './asfn';\nimport c from './staticrun';\na(); b(); c();\n",
      },
      'defaults-head'
    );
    const declared = (path: string) =>
      defaults.structure.files
        .get(path)
        ?.declarations.map((d) => [d.locator.name, d.exported]);
    expect([declared('asserted.ts'), declared('asfn.ts')]).toEqual([
      [['default', true]],
      [['f', true]],
    ]);
    expect(
      defaults.structure.files
        .get('use.ts')
        ?.calls.map((c) => JSON.parse(c.to) as [string, string[], string])
        .map(([path, container, name]) => [path, ...container, name].join('#'))
    ).toEqual(['asserted.ts#default', 'asfn.ts#f', 'staticrun.ts#X#run']);
    // `module.exports` assigned twice is one symbol, its own left side
    // referencing nothing, and so is the Express pattern
    // `exports = module.exports = …`. A checked-in global `require` is the
    // loader.
    const modules = await open(
      {
        'box.ts': 'export class Crate {}\n',
        'reqdecl.d.ts': 'declare var require: (name: string) => any;\n',
        'rq.ts': "export const v = require('@acme/box').Crate;\n",
        'mexp.js': 'module.exports = () => 1;\nmodule.exports = () => 2;\n',
        'app.js': 'exports = module.exports = function app() {};\n',
        'named.js': 'exports.A = module.exports = class { foo() {} };\n',
        // The module's last value is what an import and a `require` call.
        'mx.js':
          'module.exports = () => 1;\nfunction final() { return 2; }\nmodule.exports = final;\n',
        'mxuse.ts': "import d from './mx';\nd();\n",
        'mxreq.js': "const r = require('./mx');\nr();\n",
        // `exports.default` beside the Express chain keeps its own id.
        'exd.js':
          'exports = module.exports = function app() {};\nexports.default = function fallback() {};\n',
        // A local `require` and a loop binding of that name are no loader;
        // neither is a `let` reassigned after `await import`.
        'lr.js':
          "function require(id) { return globalThis.plugins[id]; }\nmodule.exports = require('@acme/box').Crate;\n",
        'loop.js':
          "for (const require of []) { require('@acme/box').Crate; }\n",
        'aw.ts':
          "export async function h() { let mod = await import('@acme/box'); mod = mod.default; return mod.Crate; }\n",
        // `eval` may use the file's declarations and the values it
        // imports, not types it imports nor another script's globals.
        'types.ts': 'export interface Opt {}\nexport class Val {}\n',
        'globals.js': 'var shared = 1;\n',
        'evt.ts':
          "import type { Opt } from './types';\nimport { Val } from './types';\nexport function run(s: string) { return [Val, eval(s)]; }\n",
        // ... and what a function requires, not an import it shadows.
        'evr.js':
          "exports.f = function () { const { Crate } = require('./box'); return eval('Crate'); };\n",
        'evs.ts':
          "import { Val } from './types';\nexport function run(Val: number) { return eval('Val'); }\n",
        // A call of an imported function beside a local interface of its
        // name calls the function.
        'vimp.ts': 'export function Fn() { return 1; }\n',
        'vuse.ts':
          "import { Fn } from './vimp';\ninterface Fn { a: string }\nexport function use() { return Fn(); }\n",
        // `module['exports'] = …` is the module's own value too.
        'bracket.js': 'module["exports"] = class Lib { run() {} };\n',
        // A name then a function: the function is what the module exports.
        'mx2.js':
          'function first() { return 1; }\nmodule.exports = first;\nmodule.exports = () => 2;\n',
        'mx2use.ts': "import d from './mx2';\nd();\n",
        'mx2req.js': "const r = require('./mx2');\nr();\n",
        'mx2named.ts': "import { default as n } from './mx2';\nn();\n",
        'mx2bar.ts': "export { default as again } from './mx2';\n",
        'mx2baruse.ts': "import { again } from './mx2bar';\nagain();\n",
        // A `let` nothing assigns again keeps its import origin.
        'letimp.ts':
          "export async function k() { let mod = await import('@acme/box'); return mod.Crate; }\nexport async function k2() { let ns = await import('@acme/box'); let a, b; [a, b] = [1, 2]; return [a, b, ns.Crate]; }\n",
        // A qualified JSDoc typedef is left out; others keep source order.
        'qtd.js':
          '/** @typedef {string} A.Item */\n/** @typedef {number} B.Item */\nexport const u = 1;\n',
        'order.js':
          'export const one = 1;\n/** @typedef {string} Two */\nexport const three = 3;\n',
        // `module.exports` assigned again in a function, in a branch or
        // through a call is not known to be the module's last value.
        'mxf.js':
          'function a() { return 1; }\nfunction b() { return 2; }\nmodule.exports = a;\nfunction replace() { module.exports = b; }\n',
        'mxb.js':
          "function a() { return 1; }\nmodule.exports = a;\nif (typeof window !== 'undefined') module.exports = () => 2;\n",
        'mxo.js':
          'function a() { return 1; }\nfunction b() { return 2; }\nmodule.exports = a;\nmodule.exports = Object.assign(a, { b });\n',
        'mxsome.ts':
          "import F from './mxf';\nimport B from './mxb';\nimport O from './mxo';\nF();\nB();\nO();\n",
        // A destructured local and a namespace with a value take value uses
        // from a type-only import of their name.
        'tval.ts':
          "import type { Opt } from './types';\nconst { Opt } = { Opt: () => 1 };\nexport const x = Opt();\n",
        'tns.ts':
          "import type { Opt } from './types';\nnamespace Opt { export const k = () => 1; }\nexport const y = Opt.k();\n",
        // A loop or a second `var` reassigns an awaited import.
        'forof.js':
          "exports.l = async function (xs) { let mod = await import('@acme/box'); for (mod of xs) mod.Crate; };\n",
        'revar.js':
          "exports.v = async function (xs) { var mod = await import('@acme/box'); var mod = xs; return mod.Crate; };\n",
        // A local in a block hides an import from `eval` there only.
        'evb.ts':
          "import { Val } from './types';\nexport function f() { { let Val = 1; eval('Val'); } return eval('Val'); }\n",
      },
      'modules-head'
    );
    const called = (path: string) =>
      modules.structure.files.get(path)?.calls.map((c) => {
        const [file, , name] = JSON.parse(c.to) as [string, string[], string];
        return `${file}#${name}`;
      });
    expect([called('mxuse.ts'), called('mxreq.js')?.slice(-1)]).toEqual([
      ['mx.js#final'],
      ['mx.js#final'],
    ]);
    expect([
      called('mx2use.ts'),
      called('mx2req.js')?.slice(-1),
      called('mx2named.ts'),
      called('mx2baruse.ts'),
      called('vuse.ts'),
    ]).toEqual([
      ['mx2.js#export='],
      ['mx2.js#export='],
      ['mx2.js#export='],
      ['mx2.js#export='],
      ['vimp.ts#Fn'],
    ]);
    expect([
      called('mxsome.ts'),
      called('tval.ts'),
      modules.structure.files
        .get('tns.ts')
        ?.references.filter((r) => r.line === 3)
        .map((r) => {
          const [file, , name] = JSON.parse(r.symbol) as [
            string,
            unknown,
            string,
          ];
          return `${file}#${name}`;
        }),
    ]).toEqual([
      ['mxf.js#a', 'mxb.js#a', 'mxo.js#a'],
      ['tval.ts#Opt'],
      ['tns.ts#Opt', 'tns.ts#k'],
    ]);
    const evb = ids(modules, 'types.ts')['types.ts#Val'];
    expect(
      modules.structure.files
        .get('evb.ts')
        ?.ambiguities.filter((a) => a.reason === 'eval')
        .map((a) => a.candidates.map((c) => modules.idOf(c)).includes(evb))
    ).toEqual([false, true]);
    expect([
      Object.keys(ids(modules, 'bracket.js')),
      modules.symbolsIn('qtd.js').map((s) => s.display),
      modules.symbolsIn('order.js').map((s) => s.display),
    ]).toEqual([
      ['bracket.js#export=', 'bracket.js#export=.run'],
      ['qtd.js#u'],
      ['order.js#one', 'order.js#Two', 'order.js#three'],
    ]);
    expect(
      modules.structure.files
        .get('letimp.ts')
        ?.ambiguities.map((a) => [a.reason, a.name, a.candidates.length])
    ).toEqual([
      ['unresolved-import', 'Crate', 1],
      ['unresolved-import', 'Crate', 1],
    ]);
    const evalOf = (path: string) =>
      modules.structure.files
        .get(path)
        ?.ambiguities.find((a) => a.reason === 'eval')
        ?.candidates.map((c) => modules.idOf(c));
    expect(evalOf('evr.js')).toContain(ids(modules, 'box.ts')['box.ts#Crate']);
    expect(evalOf('evs.ts')).not.toContain(
      ids(modules, 'types.ts')['types.ts#Val']
    );
    expect(
      modules.symbolsIn('exd.js').map((s) => [s.display, s.id !== null])
    ).toEqual([
      ['exd.js#export=', true],
      ['exd.js#default', true],
    ]);
    expect(
      ['lr.js', 'loop.js', 'aw.ts', 'forof.js', 'revar.js'].map((path) =>
        modules.structure.files
          .get(path)
          ?.ambiguities.filter((a) => a.reason === 'unresolved-import')
      )
    ).toEqual([[], [], [], [], []]);
    const evalSite = modules.structure.files
      .get('evt.ts')
      ?.ambiguities.find((a) => a.reason === 'eval');
    expect(evalSite?.candidates.map((c) => modules.idOf(c)).sort()).toEqual(
      [
        ids(modules, 'types.ts')['types.ts#Val'],
        ids(modules, 'evt.ts')['evt.ts#run'],
      ].sort()
    );
    const twiceExported = modules.symbolsIn('mexp.js');
    expect(
      twiceExported.map((s) => [s.display, s.id !== null, s.references])
    ).toEqual([
      ['mexp.js#export=', true, 0],
      ['mexp.js#export=', true, 0],
    ]);
    expect(twiceExported[0]?.id).toBe(twiceExported[1]?.id as string);
    expect(Object.keys(ids(modules, 'app.js'))).toEqual(['app.js#export=']);
    expect(Object.keys(ids(modules, 'named.js')).sort()).toEqual([
      'named.js#A',
      'named.js#export=',
      'named.js#export=.foo',
    ]);
    expect(
      modules.structure.files
        .get('rq.ts')
        ?.ambiguities.map((a) => [a.reason, a.name, a.candidates.length])
    ).toEqual([['unresolved-import', 'Crate', 1]]);

    expect(defaults.coverage().ambiguousLocators).toEqual([
      'clash.ts#default',
      'clash2.ts#C',
      'clash2.ts#default',
    ]);
    expect(Object.keys(ids(model, 'src/localexports.ts')).sort()).toEqual([
      'src/localexports.ts#Holder',
      'src/localexports.ts#Holder.value',
      'src/localexports.ts#exports',
    ]);
    // `any['open']` may be Box.open; `const { close } = box` and
    // `({ close: shut } = box)` and `const { ['close']: also } = box` name
    // Box.close, declared as `['close']`; a
    // member no declaration has is counted, not listed. A `var` in a block
    // is the script's.
    expect(reasons('src/loose.ts')).toEqual([
      ['unresolved-member', 'open', [box]],
    ]);
    expect(
      model
        .symbolsIn('src/box.ts')
        .find((s) => s.display === 'src/box.ts#Box.open')
    ).toMatchObject({ ambiguities: 3, references: 0 });
    expect(
      model
        .symbolsIn('src/box.ts')
        .find((s) => s.display === 'src/box.ts#Box.close')
    ).toMatchObject({ references: 4 });
    expect(Object.keys(ids(model, 'src/twice.ts'))).toEqual(
      expect.arrayContaining(['src/twice.ts#y', 'src/twice.ts#i'])
    );
    // Besides `{ Kept }`, `module.exports` and `exports.empty = void 0` in
    // src/forms.js name nothing the workspace declares, and neither do
    // `Inner` and `Deep` under the missing `Box` in src/pkg.ts.
    expect(coverage.unresolved).toBe(6);
  });

  test('updates incrementally across files and answers what a run from nothing answers', async () => {
    const files: Record<string, string> = {
      'src/a.ts':
        'export function a() { return 1; }\nexport function keep() {}\n',
      'src/b.ts':
        "import { a } from './a';\nexport function b() { return a(); }\n",
      'src/c.ts':
        "import { b } from './b';\nexport function c() { return b(); }\n",
      'src/lone.ts': 'export function lone() {}\n',
    };
    const model = await open(files);
    const step = async (changes: Record<string, string | null>) => {
      const update = await model.apply(entry(model, changes));
      for (const [path, text] of Object.entries(changes)) {
        if (text === null) delete files[path];
        else files[path] = text;
      }
      return update.work;
    };
    // A body edit re-resolves the file and everything that imports it,
    // directly or not, and nothing else.
    expect(
      await step({
        'src/a.ts':
          'export function a() { return 2; }\nexport function keep() {}\n',
      })
    ).toEqual({
      parsed: ['src/a.ts'],
      resolved: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      reused: 1,
    });
    // A hand rename across files: b's reference follows the new export.
    expect(
      await step({
        'src/a.ts':
          'export function z() { return 2; }\nexport function keep() {}\n',
        'src/b.ts':
          "import { z } from './a';\nexport function b() { return z(); }\n",
      })
    ).toMatchObject({
      resolved: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      reused: 1,
    });
    expect(referencesTo(model, 'src/a.ts#z')).toEqual([
      'src/b.ts:1',
      'src/b.ts:2',
    ]);
    // A new file that an existing import starts to resolve to.
    expect(
      await step({
        'src/lone.ts':
          "import { b } from './b';\nexport function lone() { b(); }\n",
      })
    ).toMatchObject({ resolved: ['src/lone.ts'], reused: 3 });
    expect(await step({ 'src/b.ts': null })).toMatchObject({
      resolved: ['src/c.ts', 'src/lone.ts'],
    });
    expect(
      await step({ 'src/b.ts': files['src/c.ts']?.replace(/c/g, 'b') ?? '' })
    ).toMatchObject({ parsed: ['src/b.ts'] });
    // A CommonJS file is a module, not a script: adding or editing it
    // re-resolves it alone.
    expect(await step({ 'src/cjs.js': 'exports.x = 1;\n' })).toMatchObject({
      resolved: ['src/cjs.js'],
    });
    expect(await step({ 'src/cjs.js': 'exports.y = 2;\n' })).toMatchObject({
      resolved: ['src/cjs.js'],
    });

    // The same files analyzed from nothing give the same structure.
    const fresh = await open(files, 'other', 'other-partition');
    expect(strip(model)).toEqual(strip(fresh));
  });

  test('stays equal to a run from nothing when a change reaches files through globals, augmentations, JSDoc and evicted caches', async () => {
    // Each case: files that see `A.foo` only through something other than
    // a plain import of a.ts, then a.ts renames the method by hand.
    const cases: Record<string, Record<string, string>> = {
      'a global declared from an import': {
        'g.ts': "import { A } from './a'; declare global { const a: A }",
        'c.ts': 'export function call() { a.foo(); }',
      },
      'a module augmentation': {
        'g.ts':
          "import { A } from './a'; declare module './b' { interface B { a: A } }",
        'b.ts': 'export interface B {}',
        'c.ts':
          "import { B } from './b'; export function call(b: B) { b.a.foo(); }",
      },
      'a JSDoc import type': {
        'c.js':
          '/** @param {import("./a").A} a */\nexport function call(a) { a.foo(); }',
      },
      'a dynamic import with options': {
        'c.ts':
          "export async function call() { const m = await import('./a', {}); new m.A().foo(); }",
      },
      'a JSDoc @import': {
        'c.js':
          '/** @import { A } from "./a" */\n/** @param {A} a */\nexport function call(a) { a.foo(); }',
      },
      'a global JSDoc typedef': {
        'g.js': '/** @typedef {import("./a").A} Glob */',
        'c.ts': 'export function call(a: Glob) { a.foo(); }',
      },
      'a UMD global': {
        'g.d.ts':
          'import { A } from "./a"; export as namespace U; export const a: A;',
        'c.ts': 'export function call() { U.a.foo(); }',
      },
      'a script var in a block': {
        'g.ts': 'if (Math.random() > 1) { var a: import("./a").A; }',
        'c.ts': 'export function call() { a.foo(); }',
      },
      'an assignment to globalThis': {
        'g.js': "import { A } from './a'; globalThis.a = new A();",
        'c.js': 'export function call() { globalThis.a.foo(); }',
      },
      'a library directive': {
        'c.ts':
          'export class C { foo() {} }\nexport function call(cs: Array<C>) { cs[0].foo(); }',
      },
      'a JSX import source': {
        'x/jsx-runtime.ts':
          'export namespace JSX { export interface IntrinsicElements { b: {} } }',
        'c.tsx': '/** @jsxImportSource ./x */\nexport const c = <b />;',
      },
      'a JSX import source beside another pragma on its line': {
        'x/jsx-runtime.ts':
          'export namespace JSX { export interface IntrinsicElements { b: {} } }',
        'c.tsx':
          '/** @jsxImportSource ./x @jsxRuntime classic */\nexport const c = <b />;',
      },
      'Object.defineProperty on globalThis': {
        'g.js':
          "import { A } from './a'; Object.defineProperty(globalThis, 'a', { value: new A() });",
        'c.js': 'export function call() { globalThis.a.foo(); }',
      },
      'a nested write through globalThis': {
        'g.js': "import { A } from './a'; globalThis.a.b = new A();",
        'c.js': 'export function call() { globalThis.a.b.foo(); }',
      },
      'a script whose only export is void 0': {
        'g.js': '/** @type {import("./a").A} */\nvar a;\nexports.x = void 0;',
        'c.js': 'export function call() { a.foo(); }',
      },
      'a script that assigns an exported prototype from an or-expression': {
        'g.js':
          '/** @type {import("./a").A} */\nvar a;\nexports.B.prototype = exports.B.prototype || {};',
        'c.js': 'export function call() { a.foo(); }',
      },
      'a script that assigns to an exported prototype': {
        'g.js':
          '/** @type {import("./a").A} */\nvar a;\nexports.B.prototype.m = function () {};',
        'c.js': 'export function call() { a.foo(); }',
      },
      'a script that only reads module.exports': {
        'g.js':
          '/** @type {import("./a").A} */\nvar a;\nif (module.exports) {}',
        'c.js': 'export function call() { a.foo(); }',
      },
      // A JavaScript file that assigns to a name it does not declare adds
      // to that global, here the namespace a script declares.
      'a module that adds a member to a global namespace': {
        'env.js': 'var Site = {};',
        'g.js': "import { A } from './a'; Site.a = new A();",
        'c.js': 'export function call() { Site.a.foo(); }',
      },
      'a CommonJS file that adds a nested member to a global namespace': {
        'env.js': 'var Site = {};',
        'g.js':
          'class B { foo() {} }\nexports.ok = 1;\nSite.x = {};\nSite.x.a = new B();',
        'c.js': 'export function call() { Site.x.a.foo(); }',
      },
    };
    // The change a case makes instead of the rename: a directive that drops
    // the default library for every file, and a JSX runtime the pragma
    // names.
    const changes: Record<string, Record<string, string>> = {
      'a library directive': {
        'a.ts':
          '/// <reference no-default-lib="true"/>\nexport class A { foo() {} }',
      },
      'a JSX import source': {
        'x/jsx-runtime.ts':
          'export namespace JSX { export interface IntrinsicElements { d: {} } }',
      },
      'a JSX import source beside another pragma on its line': {
        'x/jsx-runtime.ts':
          'export namespace JSX { export interface IntrinsicElements { d: {} } }',
      },
      'a CommonJS file that adds a nested member to a global namespace': {
        'g.js':
          'class B { bar() {} }\nexports.ok = 1;\nSite.x = {};\nSite.x.a = new B();',
      },
    };
    const failures: string[] = [];
    for (const [name, rest] of Object.entries(cases)) {
      const model = await open({
        'a.ts': 'export class A { foo() {} }',
        ...rest,
      });
      const change = changes[name] ?? {
        'a.ts': 'export class A { bar() {} }',
      };
      await model.apply(entry(model, change));
      const fresh = await open(
        { 'a.ts': 'export class A { foo() {} }', ...rest, ...change },
        'other',
        `fresh-${name}`
      );
      if (JSON.stringify(strip(model)) !== JSON.stringify(strip(fresh))) {
        failures.push(name);
      }
    }
    expect(failures).toEqual([]);

    // A parse cache too small to keep anything gives the same ids for the
    // same journal as one that keeps everything...
    const journal = {
      base: {
        '0.ts': "export {}; declare module './a' { interface A { x: number } }",
        'a/index.ts': 'export interface A { m: number }',
        'use.ts':
          "import { A } from './a/index'; export function f(a: A) { return a.x; }",
      },
      next: { 'a.ts': 'export interface A { n: number }' },
    };
    const replay = async (cachedFiles: number) => {
      const small = new TypeScriptAnalyzer({ cachedFiles });
      const model = await SemanticModel.open(
        {
          analyzer: small,
          partition: 'evict',
          load: (_p, id) => Promise.resolve(blobs.get(id) ?? null),
        },
        {
          head: 'evict-base',
          files: Object.entries(journal.base).map(
            ([p, c]) => [p, put(c)] as const
          ),
        }
      );
      // Another workspace of the partition fills the small cache.
      await SemanticModel.open(
        {
          analyzer: small,
          partition: 'evict',
          load: (_p, id) => Promise.resolve(blobs.get(id) ?? null),
        },
        {
          head: 'other',
          files: ['d', 'e', 'f', 'g'].map(
            (n) => [`${n}.ts`, put(`export const ${n} = 1;`)] as const
          ),
        }
      );
      const update = await model.apply({
        seq: 1,
        id: 'evict-entry',
        changes: [{ path: 'a.ts', after: put(journal.next['a.ts']) }],
      });
      return {
        ids: [...model.identity.symbols.keys()].sort(),
        parsed: update.work.parsed,
      };
    };
    // ... and parses only what the entry changed, not what the cache lost.
    expect(await replay(1)).toEqual(await replay(10_000));
    expect((await replay(1)).parsed).toEqual(['a.ts']);
  });
});

describe('THA-36 stable symbol identity', () => {
  test('keeps ids across edits, ends and starts them on a hand rename, holds them through a half-typed save, and rebuilds the same', async () => {
    const base = {
      'src/auth.ts':
        'export function refresh() {}\nexport function login() { refresh(); }\n',
    };
    const author = await open(base);
    const born = ids(author, 'src/auth.ts');
    const journal: ModelEntry[] = [];
    const commit = async (
      changes: Record<string, string | null>,
      declared?: ModelEntry['declared']
    ) => {
      const next = entry(author, changes, declared);
      journal.push(next);
      return (await author.apply(next)).change;
    };

    await commit({
      'src/auth.ts':
        'export function refresh() { return 1; }\nexport function login() { refresh(); }\n',
    });
    expect(ids(author, 'src/auth.ts')).toEqual(born);

    // A hand rename is no declared rename: one identity ends, one starts.
    const renamed = await commit({
      'src/auth.ts':
        'export function rotate() { return 1; }\nexport function login() { rotate(); }\n',
    });
    expect(renamed.ended.map((e) => [e.id, e.reason])).toEqual([
      [born['src/auth.ts#refresh'], 'removed'],
    ]);
    expect(renamed.born.map((b) => formatLocator(b.locator))).toEqual([
      'src/auth.ts#rotate',
    ]);
    const rotate = ids(author, 'src/auth.ts')['src/auth.ts#rotate'];

    // A half-typed autosave keeps every id, flagged unverified.
    const half = await commit({
      'src/auth.ts':
        'export function rotate() { return 1; }\nexport function login() { rot\n',
    });
    expect(half).toMatchObject({ born: [], ended: [] });
    expect(
      author.symbolsIn('src/auth.ts').map((s) => [s.display, s.unverified])
    ).toEqual([
      ['src/auth.ts#rotate', true],
      ['src/auth.ts#login', true],
    ]);
    await commit({
      'src/auth.ts':
        'export function rotate() { return 1; }\nexport function login() { rotate(); }\nexport function extra() {}\n',
    });
    expect(ids(author, 'src/auth.ts')).toMatchObject({
      'src/auth.ts#rotate': rotate,
      'src/auth.ts#login': born['src/auth.ts#login'],
    });

    // A rebuild from the same base and journal, as after a restart, and a
    // second reader: the same ids at the same position.
    const rebuilt = await open(base);
    for (const next of journal) await rebuilt.apply(next);
    expect(rebuilt.at).toEqual(author.at);
    expect(ids(rebuilt, 'src/auth.ts')).toEqual(ids(author, 'src/auth.ts'));

    // An interface merged across two scripts keeps its one id while one of
    // the files does not analyze, then both, and after each analyzes again.
    const scripts = await open({
      'a.ts': 'interface X { a: string }',
      'b.ts': 'interface X { b: string }',
      'c.ts': "const x: X = { a: '', b: '' };",
    });
    const merged = ids(scripts, 'b.ts')['b.ts#X'];
    const whole = { ...ids(scripts, 'a.ts'), ...ids(scripts, 'b.ts') };
    await scripts.apply(entry(scripts, { 'a.ts': 'interface X {' }));
    expect(ids(scripts, 'b.ts')['b.ts#X']).toBe(merged);
    // The held declaration shows the uses its symbol has elsewhere.
    expect(
      [...scripts.symbolsIn('a.ts'), ...scripts.symbolsIn('b.ts')]
        .filter((s) => s.id === merged)
        .map((s) => s.references)
    ).toEqual([1, 1]);
    await scripts.apply(entry(scripts, { 'notes.md': 'an unrelated save' }));
    expect(ids(scripts, 'b.ts')['b.ts#X']).toBe(merged);
    await scripts.apply(entry(scripts, { 'b.ts': 'interface X {' }));
    await scripts.apply(
      entry(scripts, { 'a.ts': 'interface X { a: string }' })
    );
    await scripts.apply(
      entry(scripts, { 'b.ts': 'interface X { b: string }' })
    );
    expect({ ...ids(scripts, 'a.ts'), ...ids(scripts, 'b.ts') }).toEqual(whole);
    expect(whole['a.ts#X']).toBe(merged);
    expect(scripts.history.flatMap((h) => h.ended)).toEqual([]);
    // While a.ts is held, its partner moves and the id goes with it; then
    // the partner is deleted, and a module export written at its old path is
    // another symbol.
    await scripts.apply(entry(scripts, { 'a.ts': 'interface X {' }));
    await scripts.apply(
      entry(scripts, { 'b.ts': null, 'z.ts': 'interface X { b: string }' }, [
        { kind: 'move', from: 'b.ts', to: 'z.ts' },
      ])
    );
    expect(ids(scripts, 'z.ts')['z.ts#X']).toBe(merged);
    await scripts.apply(entry(scripts, { 'z.ts': null }));
    await scripts.apply(entry(scripts, { 'b.ts': 'export interface X {}' }));
    await scripts.apply(
      entry(scripts, { 'a.ts': 'interface X { a: string }' })
    );
    expect(ids(scripts, 'a.ts')['a.ts#X']).toBe(merged);
    expect(ids(scripts, 'b.ts')['b.ts#X']).not.toBe(merged);
    // The roles reversed: while b.ts is held, a.ts, whose locator named the
    // group, is deleted and written again as a module export. That is
    // another symbol, and b.ts keeps the id through its repair.
    const pair = await open({
      'a.ts': 'interface X { a: string }',
      'b.ts': 'interface X { b: string }',
    });
    const paired = ids(pair, 'b.ts')['b.ts#X'];
    await pair.apply(entry(pair, { 'b.ts': 'interface X {' }));
    await pair.apply(entry(pair, { 'a.ts': null }));
    await pair.apply(entry(pair, { 'a.ts': 'export interface X {}' }));
    expect(ids(pair, 'a.ts')['a.ts#X']).not.toBe(paired);
    await pair.apply(entry(pair, { 'b.ts': 'interface X { b: string }' }));
    expect(ids(pair, 'b.ts')['b.ts#X']).toBe(paired);
    // Two held files whose declarations once shared a group key but no
    // longer share an id stay two symbols.
    const apart = await open({
      'a.ts': 'interface X {}',
      'b.ts': 'interface X {}',
    });
    await apart.apply(entry(apart, { 'b.ts': 'interface X {' }));
    await apart.apply(entry(apart, { 'a.ts': null }));
    await apart.apply(entry(apart, { 'a.ts': 'interface X { y: 1 }' }));
    const recreated = ids(apart, 'a.ts')['a.ts#X'];
    await apart.apply(entry(apart, { 'a.ts': 'interface X {' }));
    expect(ids(apart, 'a.ts')['a.ts#X']).toBe(recreated);
    expect(ids(apart, 'b.ts')['b.ts#X']).not.toBe(recreated);

    // Over the bounds nothing is analyzed, yet a declared rename still moves
    // the id it names, which the next analysis finds there, and a generated
    // file is still reported as generated.
    const small = await SemanticModel.open(
      {
        analyzer,
        partition: 'tenant',
        load: (_p, id) => Promise.resolve(blobs.get(id) ?? null),
        limits: { files: 1 },
      },
      { head: 'small', files: [['a.ts', put('export function f() {}\n')]] }
    );
    const f = ids(small, 'a.ts')['a.ts#f'];
    const fn = (name: string): Locator => ({
      path: 'a.ts',
      container: [],
      name,
      kind: 'function',
    });
    await small.apply(
      entry(
        small,
        {
          'a.ts': 'export function g() {}\n',
          'b.ts': '// @generated\nexport const b = 1;\n',
          '.gitattributes': 'a.ts linguist-generated\n',
        },
        [{ kind: 'rename', symbol: f, from: fn('f'), to: fn('g') }]
      )
    );
    expect(small.bounds).toContain('bound of 1');
    expect(small.coverage().generated).toEqual(['a.ts', 'b.ts']);
    await small.apply(entry(small, { '.gitattributes': null }));
    expect(small.coverage().generated).toEqual(['b.ts']);
    await small.apply(entry(small, { 'b.ts': null }));
    expect(small.bounds).toBeNull();
    expect(ids(small, 'a.ts')).toEqual({ 'a.ts#g': f });

    // A declared rename that changes the kind moves a held declaration to
    // the new locator, kind included, with its id.
    const kinds = await open({ 'k.ts': 'export function f() {}\n' }, 'kinds');
    const kf = ids(kinds, 'k.ts')['k.ts#f'];
    await kinds.apply(
      entry(kinds, { 'k.ts': 'export const g = (\n' }, [
        {
          kind: 'rename',
          symbol: kf,
          from: { path: 'k.ts', container: [], name: 'f', kind: 'function' },
          to: { path: 'k.ts', container: [], name: 'g', kind: 'variable' },
        },
      ])
    );
    expect(
      kinds.symbolsIn('k.ts').map((s) => [s.locator.kind, s.id, s.unverified])
    ).toEqual([['variable', kf, true]]);

    // A base over the byte bound is not read to the end: reading stops at
    // the first files that take the total past the bound.
    let reads = 0;
    const many = Array.from(
      { length: 40 },
      (_, i) => [`f${i}.ts`, put(`export const v${i} = ${i};\n`)] as const
    );
    const refused = await SemanticModel.open(
      {
        analyzer,
        partition: 'tenant',
        load: (_p, id) => {
          reads += 1;
          return Promise.resolve(blobs.get(id) ?? null);
        },
        limits: { bytes: 64 },
      },
      { head: 'many', files: many }
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ModelLimitError);
    expect((refused as Error).message).toContain('at least');
    expect(reads).toBeLessThan(many.length);

    // A path an entry writes twice is read and counted once, as it ends.
    reads = 0;
    const twice = await SemanticModel.open(
      {
        analyzer,
        partition: 'tenant',
        load: (_p, id) => {
          reads += 1;
          return Promise.resolve(blobs.get(id) ?? null);
        },
        limits: { bytes: 40 },
      },
      { head: 'twice', files: [['a.ts', put('export const a = 1;\n')]] }
    );
    reads = 0;
    await twice.apply({
      seq: 1,
      id: 'twice-entry',
      changes: [
        { path: 'b.ts', after: put('x'.repeat(30)) },
        { path: 'b.ts', after: put('export const b = 2;\n') },
      ],
    });
    expect([reads, twice.bounds]).toEqual([1, null]);

    // A rules file over the bound for one file leaves the model over its
    // bounds, not without rules, until a smaller one replaces it.
    const capped = (base: [string, string][]) =>
      SemanticModel.open(
        {
          analyzer,
          partition: 'tenant',
          load: (_p, id, max) => {
            const bytes = blobs.get(id) ?? null;
            return Promise.resolve(
              bytes !== null && bytes.length > max ? null : bytes
            );
          },
          limits: { fileBytes: 64 },
        },
        { head: 'capped', files: base }
      );
    const rulesA = put(`a.ts -thaddeus-analyze\n#${'#'.repeat(64)}\n`);
    expect(
      await capped([
        ['a.ts', put('export const a = 1;\n')],
        ['.gitattributes', rulesA],
      ]).catch((error: unknown) => error)
    ).toBeInstanceOf(ModelLimitError);
    const ruled = await capped([['a.ts', put('export const a = 1;\n')]]);
    await ruled.apply({
      seq: 1,
      id: 'rules-entry',
      changes: [{ path: '.gitattributes', after: rulesA }],
    });
    expect(ruled.bounds).toContain('.gitattributes');
    await ruled.apply({
      seq: 2,
      id: 'rules-entry-2',
      changes: [{ path: 'b.ts', after: put('export const b = 1;\n') }],
    });
    expect(ruled.bounds).toContain('.gitattributes');
    await ruled.apply({
      seq: 3,
      id: 'rules-entry-3',
      changes: [
        { path: '.gitattributes', after: put('a.ts -thaddeus-analyze\n') },
      ],
    });
    expect([ruled.bounds, ruled.coverage().excluded]).toEqual([null, ['a.ts']]);

    // Another workspace on the same base shares the base's ids, but the same
    // declaration written in its own journal is another symbol.
    const other = await open(base);
    expect(ids(other, 'src/auth.ts')).toEqual(born);
    await other.apply({
      ...journal[2],
      id: 'another-workspace-entry',
      seq: 1,
    } as ModelEntry);
    expect(ids(other, 'src/auth.ts')['src/auth.ts#rotate']).not.toBe(rotate);
  });

  test('mixed file and structured edits in one entry keep declared identity, including across files', async () => {
    const model = await open({
      'src/auth.ts': `export class Auth {\n  refresh(): void {}\n}\nexport function refresh() {}\n`,
      'src/use.ts': "import { refresh } from './auth';\nrefresh();\n",
    });
    const before = {
      ...ids(model, 'src/auth.ts'),
      ...ids(model, 'src/use.ts'),
    };
    const at = (
      path: string,
      container: string[],
      name: string,
      kind: Locator['kind']
    ): Locator => ({
      path,
      container,
      name,
      kind,
    });

    // One transaction: a file write that calls `refresh`, then a declared
    // rename of `refresh` that also rewrote that new file, a rename of the
    // class that carries its member, a file move, and a function born in the
    // first step and renamed in a later one.
    const change = (
      await model.apply(
        entry(
          model,
          {
            'src/auth.ts': `export class Session {\n  refresh(): void {}\n}\nexport function refreshToken() {}\n`,
            'src/use.ts': null,
            'src/login.ts':
              "import { refreshToken } from './auth';\nrefreshToken();\n",
            'src/new.ts':
              "import { refreshToken } from './auth';\nexport function signIn() { refreshToken(); }\n",
          },
          [
            {
              kind: 'rename',
              symbol: before['src/auth.ts#refresh'],
              from: at('src/auth.ts', [], 'refresh', 'function'),
              to: at('src/auth.ts', [], 'refreshToken', 'function'),
            },
            {
              kind: 'rename',
              symbol: before['src/auth.ts#Auth'],
              from: at('src/auth.ts', [], 'Auth', 'class'),
              to: at('src/auth.ts', [], 'Session', 'class'),
            },
            { kind: 'move', from: 'src/use.ts', to: 'src/login.ts' },
            {
              kind: 'rename',
              symbol: { born: at('src/new.ts', [], 'login', 'function') },
              from: at('src/new.ts', [], 'login', 'function'),
              to: at('src/new.ts', [], 'signIn', 'function'),
            },
          ]
        )
      )
    ).change;
    const after = { ...ids(model, 'src/auth.ts'), ...ids(model, 'src/new.ts') };
    expect(after['src/auth.ts#refreshToken']).toBe(
      before['src/auth.ts#refresh']
    );
    expect(after['src/auth.ts#Session']).toBe(before['src/auth.ts#Auth']);
    expect(after['src/auth.ts#Session.refresh']).toBe(
      before['src/auth.ts#Auth.refresh']
    );
    expect(change.ended).toEqual([]);
    expect(change.born.map((b) => formatLocator(b.locator))).toEqual([
      'src/new.ts#login',
    ]);
    // The new files' references resolve to the declared identity.
    expect(referencesTo(model, 'src/auth.ts#refreshToken')).toEqual([
      'src/login.ts:1',
      'src/login.ts:2',
      'src/new.ts:1',
      'src/new.ts:2',
    ]);
  });

  test('identity rules: declared swaps, splits, merges, ambiguous locators and file moves', () => {
    const l = (name: string, path: string): Locator => ({
      path,
      container: [],
      name,
      kind: 'interface',
    });
    const key = (name: string, path: string) =>
      JSON.stringify([path, [], name, 'interface']);
    const shape = (...locators: Locator[]): SymbolShape => ({
      locators,
      ambiguous: false,
      unverified: false,
    });
    const shapes = [
      shape(l('A', 'a.ts')),
      shape(l('B', 'a.ts')),
      shape(l('M', 'm.ts'), l('M', 'n.ts')),
      shape(l('X', 'x.ts')),
      shape(l('Y', 'x.ts')),
      shape(l('C', 'c.ts')),
    ];
    const start = nextIdentity(
      { at: { seq: -1, entry: '' }, symbols: new Map(), byLocator: new Map() },
      shapes,
      [],
      { seq: 0, entry: 'base' }
    ).map;
    const id = (name: string, path: string) =>
      start.byLocator.get(key(name, path)) as string;

    // Swapping two names is two declared renames and keeps both ids.
    const swap = nextIdentity(
      start,
      shapes,
      [
        {
          kind: 'rename',
          symbol: id('A', 'a.ts'),
          from: l('A', 'a.ts'),
          to: l('B', 'a.ts'),
        },
        {
          kind: 'rename',
          symbol: id('B', 'a.ts'),
          from: l('B', 'a.ts'),
          to: l('A', 'a.ts'),
        },
      ],
      { seq: 1, entry: 'swap' }
    );
    expect(swap.map.byLocator.get(key('B', 'a.ts'))).toBe(id('A', 'a.ts'));
    expect(swap.map.byLocator.get(key('A', 'a.ts'))).toBe(id('B', 'a.ts'));
    expect(swap.change.ended).toEqual([]);

    // M splits, X and Y merge, C's locator turns ambiguous, and a move
    // carries both of a.ts's symbols.
    const rest = nextIdentity(
      swap.map,
      [
        shape(l('M', 'm.ts')),
        shape(l('M', 'n.ts')),
        shape(l('X', 'x.ts'), l('Y', 'x.ts')),
        { locators: [l('C', 'c.ts')], ambiguous: true, unverified: false },
        shape(l('A', 'moved.ts')),
        shape(l('B', 'moved.ts')),
      ],
      [{ kind: 'move', from: 'a.ts', to: 'moved.ts' }],
      { seq: 2, entry: 'rest' }
    );
    expect(
      Object.fromEntries(rest.change.ended.map((e) => [e.id, e.reason]))
    ).toEqual({
      [id('M', 'm.ts')]: 'split',
      [id('X', 'x.ts')]: 'merged',
      [id('Y', 'x.ts')]: 'merged',
      [id('C', 'c.ts')]: 'ambiguous',
    });
    expect(rest.map.byLocator.get(key('B', 'moved.ts'))).toBe(id('A', 'a.ts'));
    expect(rest.map.byLocator.get(key('A', 'moved.ts'))).toBe(id('B', 'a.ts'));
    expect(rest.map.byLocator.has(key('C', 'c.ts'))).toBe(false);
    // Each part of the split and the merged symbol are new, born at this
    // entry, never under an id that ended.
    expect(
      rest.change.born.map((b) => formatLocator(b.locator)).sort()
    ).toEqual(['m.ts#M', 'n.ts#M', 'x.ts#X']);
    const before = new Set(start.symbols.keys());
    expect(rest.change.born.every((b) => !before.has(b.id))).toBe(true);
  });

  test('identity rules: members follow their own class through a swap, a chained rename frees its name, and births in one entry never collide', async () => {
    // Swapping two classes keeps each class's members with it.
    const swap = await open({
      'a.ts': 'class A { foo() {} } class B { bar() {} }',
    });
    const was = ids(swap, 'a.ts');
    const loc = (name: string, kind: Locator['kind'] = 'class') => ({
      path: 'a.ts',
      container: [],
      name,
      kind,
    });
    await swap.apply(
      entry(swap, { 'a.ts': 'class B { foo() {} } class A { bar() {} }' }, [
        {
          kind: 'rename',
          symbol: was['a.ts#A'],
          from: loc('A'),
          to: loc('B'),
        },
        {
          kind: 'rename',
          symbol: was['a.ts#B'],
          from: loc('B'),
          to: loc('A'),
        },
      ])
    );
    expect(ids(swap, 'a.ts')).toEqual({
      'a.ts#B': was['a.ts#A'],
      'a.ts#B.foo': was['a.ts#A.foo'],
      'a.ts#A': was['a.ts#B'],
      'a.ts#A.bar': was['a.ts#B.bar'],
    });

    // f becomes a, then z, and a new `a` is another symbol.
    const chain = await open({ 'a.ts': 'function f() {}' });
    const f = ids(chain, 'a.ts')['a.ts#f'];
    await chain.apply(
      entry(chain, { 'a.ts': 'function z() {} function a() {}' }, [
        {
          kind: 'rename',
          symbol: f,
          from: loc('f', 'function'),
          to: loc('a', 'function'),
        },
        {
          kind: 'rename',
          symbol: f,
          from: loc('a', 'function'),
          to: loc('z', 'function'),
        },
      ])
    );
    const chained = ids(chain, 'a.ts');
    expect(chained['a.ts#z']).toBe(f);
    expect(chained['a.ts#a']).not.toBe(f);

    // Born at `a`, renamed to z, and `a` written again: two births at one
    // locator, two ids. Born in a.ts and moved: born at a.ts.
    const births = await open({});
    await births.apply(
      entry(
        births,
        {
          'a.ts': 'function z() {} function a() {}',
          'b.ts': 'function y() {}',
        },
        [
          {
            kind: 'rename',
            symbol: { born: loc('a', 'function') },
            from: loc('a', 'function'),
            to: loc('z', 'function'),
          },
          { kind: 'move', from: 'c.ts', to: 'b.ts' },
          {
            kind: 'rename',
            symbol: { born: { ...loc('x', 'function'), path: 'c.ts' } },
            from: { ...loc('x', 'function'), path: 'b.ts' },
            to: { ...loc('y', 'function'), path: 'b.ts' },
          },
        ]
      )
    );
    const last = births.history.at(-1);
    expect(last?.born.map((b) => formatLocator(b.locator)).sort()).toEqual([
      'a.ts#a',
      'a.ts#a',
      'c.ts#x',
    ]);
    expect(new Set(last?.born.map((b) => b.id)).size).toBe(3);
    expect(last?.unresolved).toEqual([]);

    // A container born and renamed in the entry, and its file moved: its
    // members were born under its first name and path, renamed or not.
    const member = (container: string, name: string): Locator => ({
      path: 'a.ts',
      container: [container],
      name,
      kind: 'method',
    });
    const nested = await open({});
    await nested.apply(
      entry(nested, { 'z.ts': 'class B { y() {} z() {} }' }, [
        {
          kind: 'rename',
          symbol: { born: member('A', 'x') },
          from: member('A', 'x'),
          to: member('A', 'y'),
        },
        {
          kind: 'rename',
          symbol: { born: loc('A') },
          from: loc('A'),
          to: loc('B'),
        },
        { kind: 'move', from: 'a.ts', to: 'z.ts' },
      ])
    );
    expect(
      nested.history
        .at(-1)
        ?.born.map((b) => formatLocator(b.locator))
        .sort()
    ).toEqual(['a.ts#A', 'a.ts#A.x', 'a.ts#A.z']);

    // A newborn renamed onto a locator takes it from the symbol a step
    // before moved there, also when a later step moves the file: the
    // displaced member ends, and the newborn is the one that moves.
    for (const moved of [false, true]) {
      const taken = await open({ 'a.ts': 'class A { x() {} }' });
      const had = ids(taken, 'a.ts');
      const path = moved ? 'b.ts' : 'a.ts';
      await taken.apply(
        entry(
          taken,
          moved
            ? { 'a.ts': null, 'b.ts': 'class A { x() {} }' }
            : { 'a.ts': 'class B { x() {} }' },
          [
            moved
              ? {
                  kind: 'rename',
                  symbol: { born: member('A', 'y') },
                  from: member('A', 'y'),
                  to: member('A', 'x'),
                }
              : {
                  kind: 'rename',
                  symbol: had['a.ts#A'],
                  from: loc('A'),
                  to: loc('B'),
                },
            moved
              ? { kind: 'move', from: 'a.ts', to: 'b.ts' }
              : {
                  kind: 'rename',
                  symbol: { born: member('B', 'z') },
                  from: member('B', 'z'),
                  to: member('B', 'x'),
                },
          ]
        )
      );
      const now = ids(taken, path);
      expect(Object.values(now)).toContain(had['a.ts#A']);
      expect(Object.values(now)).not.toContain(had['a.ts#A.x']);
      expect(taken.history.at(-1)?.ended.map((e) => [e.id, e.reason])).toEqual([
        [had['a.ts#A.x'], 'removed'],
      ]);
    }

    // A member moved from A into B, and B then renamed to D: the member
    // follows the container it was moved into.
    const regroup = await open({
      'a.ts': 'class A { c() {} } class B {}',
    });
    const grouped = ids(regroup, 'a.ts');
    await regroup.apply(
      entry(regroup, { 'a.ts': 'class A {} class D { c() {} }' }, [
        {
          kind: 'rename',
          symbol: grouped['a.ts#A.c'],
          from: member('A', 'c'),
          to: member('B', 'c'),
        },
        {
          kind: 'rename',
          symbol: grouped['a.ts#B'],
          from: loc('B'),
          to: loc('D'),
        },
      ])
    );
    expect(ids(regroup, 'a.ts')['a.ts#D.c']).toBe(grouped['a.ts#A.c']);
    expect(regroup.history.at(-1)?.ended).toEqual([]);

    // A later step never hands back a locator an earlier one declared. A
    // renamed onto a replaced B keeps its id when the file then moves, and
    // the new member is born where it was declared.
    const later = await open({ 'a.ts': 'class A {} class B { x() {} }' });
    const laterIds = ids(later, 'a.ts');
    await later.apply(
      entry(later, { 'a.ts': null, 'z.ts': 'class B { x() {} }' }, [
        {
          kind: 'rename',
          symbol: { born: member('A', 'y') },
          from: member('A', 'y'),
          to: member('A', 'x'),
        },
        {
          kind: 'rename',
          symbol: laterIds['a.ts#A'],
          from: loc('A'),
          to: loc('B'),
        },
        { kind: 'move', from: 'a.ts', to: 'z.ts' },
      ])
    );
    expect(ids(later, 'z.ts')['z.ts#B']).toBe(laterIds['a.ts#A']);
    expect(
      later.history
        .at(-1)
        ?.ended.map((e) => e.id)
        .sort()
    ).toEqual([laterIds['a.ts#B'], laterIds['a.ts#B.x']].sort());

    // An existing member moved into a new container follows the container's
    // rename, and a swap carries a member born in one class with that class.
    const into = await open({ 'a.ts': 'class A { x() {} }' });
    const intoIds = ids(into, 'a.ts');
    await into.apply(
      entry(into, { 'a.ts': 'class A {} class C { x() {} }' }, [
        {
          kind: 'rename',
          symbol: intoIds['a.ts#A.x'],
          from: member('A', 'x'),
          to: member('B', 'x'),
        },
        {
          kind: 'rename',
          symbol: { born: loc('B') },
          from: loc('B'),
          to: loc('C'),
        },
      ])
    );
    expect(ids(into, 'a.ts')['a.ts#C.x']).toBe(intoIds['a.ts#A.x']);
    expect(into.history.at(-1)?.ended).toEqual([]);
    const swapBirth = await open({ 'a.ts': 'class A {} class B {}' });
    const swapIds = ids(swapBirth, 'a.ts');
    await swapBirth.apply(
      entry(swapBirth, { 'a.ts': 'class B { x() {} } class A {}' }, [
        {
          kind: 'rename',
          symbol: { born: member('A', 'y') },
          from: member('A', 'y'),
          to: member('A', 'x'),
        },
        {
          kind: 'rename',
          symbol: swapIds['a.ts#A'],
          from: loc('A'),
          to: loc('B'),
        },
        {
          kind: 'rename',
          symbol: swapIds['a.ts#B'],
          from: loc('B'),
          to: loc('A'),
        },
      ])
    );
    expect(
      swapBirth.history.at(-1)?.born.map((b) => formatLocator(b.locator))
    ).toEqual(['a.ts#A.y']);

    // A new class declared over an existing one replaces its members too;
    // and two new classes born at one name give their members birth
    // ordinals in step order.
    const over = await open({ 'a.ts': 'class B { x() {} }' });
    const overIds = ids(over, 'a.ts');
    await over.apply(
      entry(over, { 'a.ts': 'class B { x() {} }' }, [
        {
          kind: 'rename',
          symbol: { born: loc('A') },
          from: loc('A'),
          to: loc('B'),
        },
      ])
    );
    expect(
      over.history
        .at(-1)
        ?.ended.map((e) => e.id)
        .sort()
    ).toEqual([overIds['a.ts#B'], overIds['a.ts#B.x']].sort());
    const twice = await open({ 'a.ts': 'class A {}' });
    const twiceEntry = entry(
      twice,
      { 'a.ts': 'class A {} class Z { x() {} } class B { x() {} }' },
      [
        {
          kind: 'rename',
          symbol: { born: loc('X') },
          from: loc('X'),
          to: loc('Z'),
        },
        {
          kind: 'rename',
          symbol: { born: loc('X') },
          from: loc('X'),
          to: loc('B'),
        },
      ]
    );
    await twice.apply(twiceEntry);
    expect([
      ids(twice, 'a.ts')['a.ts#Z.x'],
      ids(twice, 'a.ts')['a.ts#B.x'],
    ]).toEqual([
      symbolId(twiceEntry.id, member('X', 'x'), 0),
      symbolId(twiceEntry.id, member('X', 'x'), 1),
    ]);

    // A class renamed onto one the entry deletes keeps its members' ids,
    // whichever class the file declared first.
    for (const text of [
      'class A { x() {} } class B { x() {} }',
      'class B { x() {} } class A { x() {} }',
    ]) {
      const onto = await open({ 'a.ts': text });
      const ontoIds = ids(onto, 'a.ts');
      await onto.apply(
        entry(onto, { 'a.ts': 'class B { x() {} }' }, [
          {
            kind: 'rename',
            symbol: ontoIds['a.ts#A'],
            from: loc('A'),
            to: loc('B'),
          },
        ])
      );
      expect(ids(onto, 'a.ts')).toEqual({
        'a.ts#B': ontoIds['a.ts#A'],
        'a.ts#B.x': ontoIds['a.ts#A.x'],
      });
    }

    // A member's birth comes from a container born in the entry, never from
    // a newborn variable that shares the container's name.
    const named = await open({ 'a.ts': 'export const x = 1;' });
    await named.apply(
      entry(
        named,
        {
          'a.ts':
            'export const x = 1; export const v = 2; export interface v { p: string }',
        },
        [
          {
            kind: 'rename',
            symbol: { born: loc('u', 'variable') },
            from: loc('u', 'variable'),
            to: loc('v', 'variable'),
          },
        ]
      )
    );
    expect(
      named.history.at(-1)?.born.map((b) => formatLocator(b.locator))
    ).toContain('a.ts#v.p');

    // A held file loses a declaration a newborn replaced: it no longer
    // stands for anything.
    const heldOver = await open({ 'a.ts': 'class A { x() {} }' });
    const heldOverIds = ids(heldOver, 'a.ts');
    await heldOver.apply(
      entry(heldOver, { 'a.ts': 'class A {' }, [
        {
          kind: 'rename',
          symbol: { born: member('A', 'y') },
          from: member('A', 'y'),
          to: member('A', 'x'),
        },
        {
          kind: 'rename',
          symbol: heldOverIds['a.ts#A'],
          from: loc('A'),
          to: loc('B'),
        },
      ])
    );
    expect(heldOver.symbolsIn('a.ts').map((x) => [x.display, x.id])).toEqual([
      ['a.ts#B', heldOverIds['a.ts#A']],
    ]);

    // A newborn class takes an existing class's name and a newborn member
    // its member's locator, and the file moves: both replaced ids end.
    const replacedBy = await open({ 'a.ts': 'class B { x() {} }' });
    const replaced = ids(replacedBy, 'a.ts');
    await replacedBy.apply(
      entry(replacedBy, { 'a.ts': null, 'z.ts': 'class B { x() {} }' }, [
        {
          kind: 'rename',
          symbol: { born: member('A', 'y') },
          from: member('A', 'y'),
          to: member('A', 'x'),
        },
        {
          kind: 'rename',
          symbol: { born: loc('A') },
          from: loc('A'),
          to: loc('B'),
        },
        { kind: 'move', from: 'a.ts', to: 'z.ts' },
      ])
    );
    expect(
      replacedBy.history
        .at(-1)
        ?.ended.map((e) => e.id)
        .sort()
    ).toEqual([replaced['a.ts#B'], replaced['a.ts#B.x']].sort());

    // While b.ts is held, a newborn takes a.ts#X from the merged interface:
    // it is another symbol, and the held declaration keeps the id.
    const heldPair = await open({
      'a.ts': 'interface X {}',
      'b.ts': 'interface X {}',
    });
    const heldId = ids(heldPair, 'b.ts')['b.ts#X'];
    await heldPair.apply(entry(heldPair, { 'b.ts': 'interface X {' }));
    await heldPair.apply(
      entry(heldPair, { 'a.ts': 'export interface X {}' }, [
        {
          kind: 'rename',
          symbol: { born: loc('Y', 'interface') },
          from: loc('Y', 'interface'),
          to: loc('X', 'interface'),
        },
      ])
    );
    expect(ids(heldPair, 'a.ts')['a.ts#X']).not.toBe(heldId);
    expect(ids(heldPair, 'b.ts')['b.ts#X']).toBe(heldId);

    // ... and so does an existing export moved onto a.ts: it keeps its own
    // id, and the held declaration keeps the merged one.
    const movedIn = await open({
      'a.ts': 'interface X {}',
      'b.ts': 'interface X {}',
      'c.ts': 'export interface X {}',
    });
    const mergedIn = ids(movedIn, 'b.ts')['b.ts#X'];
    const exported = ids(movedIn, 'c.ts')['c.ts#X'];
    await movedIn.apply(entry(movedIn, { 'b.ts': 'interface X {' }));
    await movedIn.apply(
      entry(movedIn, { 'a.ts': 'export interface X {}', 'c.ts': null }, [
        { kind: 'move', from: 'c.ts', to: 'a.ts' },
      ])
    );
    expect(ids(movedIn, 'a.ts')['a.ts#X']).toBe(exported);
    expect(ids(movedIn, 'b.ts')['b.ts#X']).toBe(mergedIn);

    // A newborn takes the first locator of a merged interface while its
    // held partner moves: the partner arrives once, with the merged id.
    const relocated = await open({
      'a.ts': 'interface X {}',
      'b.ts': 'interface X {}',
    });
    const relocatedId = ids(relocated, 'b.ts')['b.ts#X'];
    await relocated.apply(entry(relocated, { 'b.ts': 'interface X {' }));
    await relocated.apply(
      entry(
        relocated,
        {
          'a.ts': 'export interface X {}',
          'b.ts': null,
          'z.ts': 'interface X {',
        },
        [
          {
            kind: 'rename',
            symbol: { born: loc('Y', 'interface') },
            from: loc('Y', 'interface'),
            to: loc('X', 'interface'),
          },
          { kind: 'move', from: 'b.ts', to: 'z.ts' },
        ]
      )
    );
    expect(relocated.symbolsIn('z.ts').map((x) => x.id)).toEqual([relocatedId]);

    // Renaming an interface declared in two files keeps every member.
    const merged = await open({
      'a.ts': 'interface A { one(): void }',
      'b.ts': 'interface A { two(): void }',
    });
    const before = { ...ids(merged, 'a.ts'), ...ids(merged, 'b.ts') };
    await merged.apply(
      entry(
        merged,
        {
          'a.ts': 'interface B { one(): void }',
          'b.ts': 'interface B { two(): void }',
        },
        [
          {
            kind: 'rename',
            symbol: before['a.ts#A'],
            from: loc('A', 'interface'),
            to: loc('B', 'interface'),
          },
        ]
      )
    );
    expect({ ...ids(merged, 'a.ts'), ...ids(merged, 'b.ts') }).toEqual({
      'a.ts#B': before['a.ts#A'],
      'a.ts#B.one': before['a.ts#A.one'],
      'b.ts#B': before['b.ts#A'],
      'b.ts#B.two': before['b.ts#A.two'],
    });
    expect(merged.history.at(-1)?.ended).toEqual([]);

    // A rename covers a function merged with a namespace, and an interface
    // with its module augmentation, members included.
    const forms = await open({
      'a.ts':
        'export function F() {}\nexport namespace F { export const x = 1; }\nexport interface I { one: number }\n',
      'g.ts':
        "export {};\ndeclare module './a' { interface I { two: number } }\n",
    });
    const formerly = { ...ids(forms, 'a.ts'), ...ids(forms, 'g.ts') };
    await forms.apply(
      entry(
        forms,
        {
          'a.ts':
            'export function G() {}\nexport namespace G { export const x = 1; }\nexport interface J { one: number }\n',
          'g.ts':
            "export {};\ndeclare module './a' { interface J { two: number } }\n",
        },
        [
          {
            kind: 'rename',
            symbol: formerly['a.ts#F'],
            from: loc('F', 'function'),
            to: loc('G', 'function'),
          },
          {
            kind: 'rename',
            symbol: formerly['a.ts#I'],
            from: loc('I', 'interface'),
            to: loc('J', 'interface'),
          },
        ]
      )
    );
    const now = { ...ids(forms, 'a.ts'), ...ids(forms, 'g.ts') };
    expect(now['a.ts#G.x']).toBe(formerly['a.ts#F.x']);
    expect(now['g.ts#"./a".J.two']).toBe(formerly['g.ts#"./a".I.two']);
    expect(forms.history.at(-1)?.ended).toEqual([]);

    // A newborn declared at a name whose symbol was deleted is new.
    const reuse = await open({ 'a.ts': 'function f() {}' });
    const old = ids(reuse, 'a.ts')['a.ts#f'];
    await reuse.apply(
      entry(reuse, { 'a.ts': 'function f() { return 1; }' }, [
        {
          kind: 'rename',
          symbol: { born: loc('g', 'function') },
          from: loc('g', 'function'),
          to: loc('f', 'function'),
        },
      ])
    );
    expect(ids(reuse, 'a.ts')['a.ts#f']).not.toBe(old);
    expect(reuse.history.at(-1)?.ended.map((e) => e.id)).toEqual([old]);
  });
});

test('THA-37 classifies parsed syntax, including significant newlines and comment-like literals', async () => {
  const cases = [
    ['return 1', '/* Contact dev@example.com */ return 1', 'comment-only'],
    ['return 1', 'return\n1', 'logical'],
    ['return "// x"', 'return "// y"', 'logical'],
    ['return 1', '// @ts-ignore\nreturn 1', 'logical'],
    [
      '// Old description\n// @ts-ignore\nreturn 1',
      '// New description\n// @ts-ignore\nreturn 1',
      'comment-only',
    ],
    [
      '/* @ts-expect-error */ /* note */ const x: string = 1',
      '/* @ts-expect-error */\n/* note */ const x: string = 1',
      'logical',
    ],
    [
      '// @ts-expect-error\nconst x = missing',
      '// @ts-expect-error\nconst x =\nmissing',
      'logical',
    ],
    [
      '// @ts-expect-error\n// note\nconst x = missing',
      '// @ts-expect-error\n/* note */\nconst x = missing',
      'logical',
    ],
    ['return 1', 'return  1', 'formatting'],
  ] as const;
  const tree = (side: 0 | 1) =>
    Object.fromEntries(
      cases.map((pair, i) => [
        i + '.ts',
        `export function f(){ ${pair[side]} }`,
      ])
    );
  const model = await open(tree(0));
  const before = model.structure;
  await model.apply(entry(model, tree(1)));
  expect(
    cases.map(
      (_, i) =>
        analyzer.classify(before, model.structure, i + '.ts')?.classification
    )
  ).toEqual(cases.map((pair) => pair[2]));
});

test('THA-160 compiler directives in comments can change emit or disable checking', async () => {
  const code = '/** @JSX a */\nexport const x = <div />;';
  const check = '// @TS-CHECK\n';
  const skip = '// @TS-NOCHECK\n';
  const model = await open({
    'view.tsx': code,
    'lib.js': check + skip + check + 'export const x = 1;',
  });
  const before = model.structure;
  await model.apply(
    entry(model, {
      'view.tsx': code.replace('JSX a', 'JSX b'),
      'lib.js': check + check + skip + 'export const x = 1;',
    })
  );
  for (const path of ['view.tsx', 'lib.js'])
    expect(
      analyzer.classify(before, model.structure, path)?.classification
    ).toBe('logical');
});

test('THA-37 a named CommonJS export changes with its assigned value', async () => {
  const path = 'api.js';
  const source = 'exports.run = function () { return 1; };';
  const model = await open({ [path]: source });
  const before = model.structure;
  await model.apply(entry(model, { [path]: source.replace('1', '2') }));
  expect(analyzer.classify(before, model.structure, path)).toEqual({
    classification: 'logical',
    modified: [expect.any(String)],
  });
});

test('THA-37 wrapping JSDoc changes a type only when it moves out of a suppression', async () => {
  const variable = '/** @type {Bogus} */\nexport const v = 1';
  const fn = '/** @returns {{x: *, y: string}} */\nexport function f() {}';
  const model = await open({
    'vars.js': '// @ts-expect-error\n' + variable,
    'types.js': fn,
  });
  const before = model.structure;
  await model.apply(
    entry(model, {
      'vars.js':
        '// @ts-expect-error\n' + variable.replace(' @type', '\n * @type'),
      'types.js': fn.replace('x: *, y', 'x:\n * *,\n * y'),
    })
  );
  expect(analyzer.classify(before, model.structure, 'vars.js')).toEqual({
    classification: 'logical',
    modified: [expect.any(String)],
  });
  expect(analyzer.classify(before, model.structure, 'types.js')).toEqual({
    classification: 'comment-only',
    modified: [],
  });
});
