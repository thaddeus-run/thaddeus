import { symbolId } from '@thaddeus.run/graph';
import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { Identity, ready } from '@thaddeus.run/identity';
import { address, decodeRecord } from '@thaddeus.run/store';
import { beforeAll, expect, test } from 'bun:test';

import { type JournalEntry, journalKey, type TransactionStep } from '../src';
import {
  authorize,
  DUMMY_READ,
  editor,
  holder,
  migrated,
  put,
  refused,
  service,
} from './helpers';

const bytes = (s: string) => new TextEncoder().encode(s);
const source =
  '\uFEFF// café 🐝 refresh\r\nexport function refresh() { return "refresh"; }\r\n';
const uses =
  "import { refresh } from './a';\n\trefresh(); const x = { refresh };\n";
const files = {
  'a.ts': source,
  'b.js': uses,
  'c.ts': "export { refresh as fetch } from './a';",
  'd.ts': "import { fetch } from './c'; fetch();",
  'alias.ts':
    "import { refresh as refresh } from './a'; refresh(); export { refresh };",
  'downstream.ts': "import { refresh } from './alias'; refresh();",
  'retired.ts': 'export const retired = 1;',
  'replacement.ts': 'export const renamed = 2;',
};
beforeAll(ready);

async function fixture() {
  const s = await service({ analyzer: () => new TypeScriptAnalyzer() });
  const who = Identity.create();
  await migrated(s, [{ who, grants: editor() }], [files]);
  const actor = await holder(s, who);
  const edit = await actor.can('edit');
  const read = await actor.can('read');
  const w = s.workspaces;
  const { id } = await w.create(edit, { retry: 'open' });
  const graph = () => w.graph(read, id, { path: 'a.ts' });
  const first = await graph();
  const symbol = first.file!.symbols[0];
  const rename = {
    kind: 'rename-symbol',
    target: symbol.id!,
    expect: { locator: symbol.locator },
    to: 'renew',
  } as const;
  const change = {
    kind: 'edit-function',
    target: symbol.id!,
    expect: { locator: symbol.locator, declaration: symbol.declaration! },
    part: 'body',
    text: '{ return 42; }',
  } as const;
  const commit = (retry: string, ...steps: TransactionStep[]) =>
    w.transaction(edit, read, id, {
      retry,
      observed: first.at!,
      steps,
      read: DUMMY_READ,
    });
  const file = async (path: string) =>
    (await w.read(read, id, { files: [{ path }] })).files[0].bytes;
  return {
    actor,
    s,
    w,
    id,
    edit,
    read,
    graph,
    first,
    symbol,
    rename,
    change,
    commit,
    file,
  };
}

test('THA-145: one replayable entry edits a function and renames its uses, including a concurrent new caller', async () => {
  const {
    actor,
    s,
    w,
    id,
    edit,
    read,
    first,
    symbol,
    rename,
    change,
    commit,
    file,
  } = await fixture();
  const added = "import { refresh as r } from './a'; r();";
  await w.write(edit, id, { retry: 'new', edits: [put('new.ts', added)] });
  const result = await commit('both', change, rename);
  expect(result.seq).toBe(2);
  expect(await file('a.ts')).toEqual(
    bytes(
      source.replace('refresh() { return "refresh";', 'renew() { return 42;')
    )
  );
  expect(await file('b.js')).toEqual(
    bytes(
      "import { renew } from './a';\n\trenew(); const x = { refresh: renew };\n"
    )
  );
  expect(await file('c.ts')).toEqual(
    bytes("export { renew as fetch } from './a';")
  );
  expect(await file('d.ts')).toEqual(bytes(files['d.ts']));
  expect(await file('downstream.ts')).toEqual(bytes(files['downstream.ts']));
  expect(await file('alias.ts')).toEqual(
    bytes(
      "import { renew as refresh } from './a'; refresh(); export { refresh };"
    )
  );
  expect(await file('new.ts')).toEqual(
    bytes(added.replace('refresh', 'renew'))
  );
  const entry = decodeRecord(
    (await s.backend.get(journalKey(edit.tenant, edit.repo, id, 2)))!
  ) as JournalEntry;
  const process = await s.reopen();
  const restarted = process.workspaces;
  const reader = await authorize(process, actor.who, 'read', {
    token: actor.token,
  });
  const editor = await authorize(process, actor.who, 'edit', {
    token: actor.token,
  });
  const found = await restarted.indexed(reader, id, {
    kind: 'symbols',
    name: 'renew',
  });
  expect(found.answer.rows).toMatchObject([{ path: 'a.ts', id: symbol.id }]);
  const g = await restarted.graph(reader, id, { path: 'a.ts' });
  expect(g.intent?.map((step) => step.kind)).toEqual([
    'edit-function',
    'rename-symbol',
  ]);
  expect(g.file!.symbols[0]).toMatchObject({
    id: symbol.id,
    display: 'a.ts#renew',
  });
  expect(entry.transaction).toMatchObject({
    observed: first.at,
    result: g.at!.revision,
    steps: [{ kind: 'edit-function' }, { kind: 'rename-symbol' }],
  });
  expect(entry.transaction!.base).not.toBe(first.at!.revision);
  expect(
    await restarted.transaction(editor, reader, id, {
      retry: 'both',
      observed: first.at!,
      steps: [change, rename],
      read: DUMMY_READ,
    })
  ).toMatchObject({ ...result, retried: true });
  await refused(commit('both', rename), 'retry_reused');
  const extra = "import { renew } from './a'; renew();";
  const generated = '// @generated\n' + extra;
  await w.write(edit, id, {
    retry: 'later',
    edits: [put('extra.ts', extra), put('gen.ts', generated)],
  });
  const undo = {
    retry: 'undo',
    observed: g.at!,
    revert: { seq: 2, entry: result.entry },
    read: DUMMY_READ,
  };
  await refused(w.transaction(edit, read, id, undo), 'generated_reference');
  const text = generated.replaceAll('renew', 'refresh');
  const inverse = await w.transaction(edit, read, id, {
    ...undo,
    generated: [{ path: 'gen.ts', expect: address(bytes(generated)), text }],
  });
  expect(inverse.seq).toBe(4);
  expect(await file('gen.ts')).toEqual(bytes(text));
  expect(await file('extra.ts')).toEqual(
    bytes(extra.replaceAll('renew', 'refresh'))
  );
  expect(await file('a.ts')).toEqual(bytes(source));
  expect(await file('b.js')).toEqual(bytes(uses));
});

test('a refused step rolls back the batch and leaves its retry available', async () => {
  const {
    actor,
    w,
    id,
    edit,
    read,
    first,
    rename,
    change,
    commit,
    file,
    graph,
  } = await fixture();
  const write = (text: string) =>
    ({ kind: 'write', path: 'x.ts', text, expect: null }) as const;
  for (const [step, error] of [
    [write('function ('), 'incomplete_graph'],
    [write("import { refresh } from './a'; const renew = 1;"), 'name_conflict'],
    [
      write("import { refresh, refresh as renew } from './a';"),
      'name_conflict',
    ],
    [
      write(
        "import { refresh } from './a'; function f(renew:number){ refresh() }"
      ),
      'name_conflict',
    ],
    [
      write("// @generated\nimport { refresh } from './a'"),
      'generated_reference',
    ],
    [
      write("import { refresh } from './a'; eval('refresh()')"),
      'ambiguous_reference',
    ],
    [{ ...change, text: '{' } as const, 'incomplete_graph'],
    [
      { ...change, text: '{} export function injected() {}' } as const,
      'locator_changed',
    ],
    [
      {
        ...change,
        part: 'declaration',
        text: 'export function other() {}',
      } as const,
      'locator_changed',
    ],
  ] as const) {
    await refused(
      commit(
        'try',
        { kind: 'write', path: 'note.md', text: 'note', expect: null },
        step,
        rename
      ),
      error
    );
  }
  await refused(
    w.transaction(await actor.can('edit', ['a.ts']), read, id, {
      retry: 'try',
      observed: first.at!,
      steps: [rename],
      read: DUMMY_READ,
    }),
    'scope_denied'
  );
  await refused(
    w.transaction(edit, read, id, {
      retry: 'try',
      observed: { ...first.at!, revision: first.file!.symbols[0].declaration! },
      steps: [rename],
      read: DUMMY_READ,
    }),
    'stale_precondition'
  );
  expect((await graph()).at).toEqual(first.at);
  expect(await file('x.ts')).toBeNull();
  const results = await Promise.allSettled([
    commit('try', change),
    w.write(edit, id, {
      retry: 'ordinary',
      expect: { seq: 0 },
      edits: [put('a.ts', source.replace('"refresh"', '1'))],
    }),
  ]);
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect((await w.get(read, id)).seq).toBe(1);
  await refused(commit('stale', change), 'stale_precondition');
  await commit('rename', rename);
  await refused(commit('again', rename), 'stale_precondition');
});

test('a new declaration can be renamed twice with a regenerated caller and reverted', async () => {
  const { w, edit, read, id, commit, graph, file, first, rename } =
    await fixture();
  const locator = { ...rename.expect.locator, path: 'added.ts', name: 'added' };
  const born = { ...locator, path: 'start.ts' };
  const text = 'export function added() {}';
  const caller = "// @generated\nimport { added } from './added'; added();";
  const path = 'gen.ts';
  const image = (from: string, text: string) => ({
    path,
    expect: address(bytes(from)),
    text,
  });
  const final = caller
    .replaceAll('added', 'again')
    .replace('./again', './added');
  const batch = (output: string) =>
    commit(
      'generated',
      { kind: 'write', path: born.path, expect: null, text },
      {
        kind: 'move',
        from: born.path,
        to: locator.path,
        expect: address(bytes(text)),
      },
      { kind: 'write', path, expect: null, text: caller },
      {
        kind: 'edit-function',
        part: 'declaration',
        target: { born },
        expect: { locator, declaration: address(bytes(text)) },
        text: 'export function added(): number { return 7 }',
      },
      {
        ...rename,
        target: { born },
        expect: { locator },
        generated: [image(caller, output)],
      },
      {
        ...rename,
        target: { born },
        expect: { locator: { ...locator, name: 'renew' } },
        to: 'again',
        generated: [image(output, final)],
      }
    );
  await refused(batch(caller), 'name_conflict');
  expect((await graph()).at).toEqual(first.at);
  const updated = caller
    .replaceAll('added', 'renew')
    .replace('./renew', './added');
  await refused(
    batch(updated.replace('renew();', 'added(); renew();')),
    'name_conflict'
  );
  const saved = await batch(updated);
  expect(
    (await w.graph(read, id, { path: locator.path })).file!.symbols[0].id
  ).toBe(symbolId(saved.entry, born));
  expect(await file(path)).toEqual(bytes(final));
  expect(await file(locator.path)).toEqual(
    bytes('export function again(): number { return 7 }')
  );
  const undo = {
    retry: 'undo',
    read: DUMMY_READ,
    observed: (await graph()).at!,
    revert: { seq: saved.seq, entry: saved.entry },
    generated: [image(final, updated), image(updated, caller)],
  };
  await refused(
    w.transaction(edit, read, id, {
      ...undo,
      generated: [...undo.generated].reverse(),
    }),
    'stale_write'
  );
  await w.transaction(edit, read, id, undo);
  expect((await graph()).at!.revision).toBe(first.at!.revision);
});

test('undoing a rename, deletion and move restores both ids even when the names coincide', async () => {
  const { s, w, actor, edit, read, id, commit, graph, change } =
    await fixture();
  const path = 'retired.ts';
  const from = 'replacement.ts';
  const original = (await w.graph(read, id, { path })).file!.symbols[0];
  const moved = (await w.graph(read, id, { path: from })).file!.symbols[0];
  const saved = await commit(
    'delete',
    change,
    {
      kind: 'rename-symbol',
      target: original.id!,
      expect: { locator: original.locator },
      to: 'renamed',
    },
    {
      kind: 'delete',
      path,
      expect: address(bytes(files[path].replace('retired', 'renamed'))),
    },
    { kind: 'move', from, to: path, expect: address(bytes(files[from])) }
  );
  expect((await w.graph(read, id, { path })).file!.symbols[0].id).toBe(
    moved.id
  );
  await w.transaction(edit, read, id, {
    retry: 'restore',
    observed: (await graph()).at!,
    revert: { seq: saved.seq, entry: saved.entry },
    read: DUMMY_READ,
  });
  const restarted = await s.reopen();
  const reader = await authorize(restarted, actor.who, 'read', {
    token: actor.token,
  });
  expect(
    (await restarted.workspaces.graph(reader, id, { path })).file!.symbols[0]
  ).toEqual(original);
  expect(
    (await restarted.workspaces.graph(reader, id, { path: from })).file!
      .symbols[0]
  ).toEqual(moved);
});

test('a rename keeps a private member private at its declaration and its use', async () => {
  const { commit, file, rename } = await fixture();
  const path = 'private.ts';
  const text = 'class A { #refresh() {} run() { this.#refresh() } }';
  const born = {
    path,
    container: ['A'],
    name: '#refresh',
    kind: 'method',
  } as const;
  const apply = (to: string) =>
    commit(
      'private',
      { kind: 'write', path, expect: null, text },
      { ...rename, target: { born }, expect: { locator: born }, to }
    );
  await refused(apply('renew'), 'malformed');
  expect(await file(path)).toBeNull();
  await apply('#renew');
  expect(await file(path)).toEqual(
    bytes(text.replaceAll('#refresh', '#renew'))
  );
});

test('editing a default arrow replaces only the exported function body', async () => {
  const { commit, file, change } = await fixture();
  const path = 'default.ts';
  const born = { ...change.expect.locator, path, name: 'default' };
  const text = 'export default () => /* keep */ { return 1; };';
  await commit(
    'default',
    { kind: 'write', path, expect: null, text },
    {
      ...change,
      target: { born },
      expect: { locator: born, declaration: address(bytes(text)) },
    }
  );
  expect(await file(path)).toEqual(bytes(text.replace('1', '42')));
});

test('a revert names a temporary symbol by its birth in the inverse', async () => {
  const { w, read, edit, id, commit, graph, file, rename } = await fixture();
  const born = { ...rename.expect.locator, path: 'scratch.ts' };
  const text = 'export function refresh() {}';
  const saved = await commit(
    'temporary',
    { kind: 'write', path: born.path, expect: null, text },
    { ...rename, target: { born }, expect: { locator: born } },
    {
      kind: 'delete',
      path: born.path,
      expect: address(bytes(text.replace('refresh', 'renew'))),
    }
  );
  const inverse = await w.transaction(edit, read, id, {
    retry: 'undo',
    observed: (await graph()).at!,
    revert: { seq: saved.seq, entry: saved.entry },
    read: DUMMY_READ,
  });
  expect(inverse.transaction!.steps[1]).toMatchObject({
    kind: 'rename-symbol',
    target: { born: { ...born, name: 'renew' } },
  });
  expect(await file(born.path)).toBeNull();
});

test('moving a new class after a rename retains the original birth of its members', async () => {
  const { w, read, id, commit } = await fixture();
  const born = {
    path: 'start.ts',
    container: [],
    name: 'A',
    kind: 'class',
  } as const;
  const text = 'export class A { m() {} }';
  const path = 'end.ts';
  const saved = await commit(
    'move',
    { kind: 'write', path: born.path, expect: null, text },
    {
      kind: 'rename-symbol',
      target: { born },
      expect: { locator: born },
      to: 'B',
    },
    {
      kind: 'move',
      from: born.path,
      to: path,
      expect: address(bytes(text.replace('A', 'B'))),
    }
  );
  const member = (await w.graph(read, id, { path })).file!.symbols.find(
    (s) => s.locator.name === 'm'
  );
  expect(member?.id).toBe(
    symbolId(saved.entry, {
      ...born,
      container: ['A'],
      name: 'm',
      kind: 'method',
    })
  );
});
