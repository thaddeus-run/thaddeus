import {
  type AnalyzerVersion,
  locatorKey,
  ModelLimitError,
  type ModelOptions,
  RULES_PATH,
  SemanticModel,
} from '@thaddeus.run/graph';
import {
  fileFacts,
  PATCH_EDIT_BUDGET,
  PATCH_MAX_EDIT_LENGTH,
  PATCH_TEXT_BYTES,
  PATCH_TEXT_LINES,
} from '@thaddeus.run/migrate';
import { address } from '@thaddeus.run/store';
import { diffLines } from 'diff';

import { WorkspaceError } from './errors';
import { CALL_BYTES, CALL_FILES } from './limits';
import type { FileEdit } from './protocol';
import {
  type BaseUpdate,
  byCodeUnit,
  digest,
  type WorkspaceActor,
} from './records';
import { revision } from './transaction';

type Tree = ReadonlyMap<string, string>;

interface AnalysisOptions extends ModelOptions {
  readonly readable?: (path: string) => boolean;
}

export interface IntegrationFile {
  readonly id: string;
  readonly path: string;
  readonly base: string | null;
  readonly ours: string | null;
  readonly theirs: string | null;
  readonly reason:
    | 'content'
    | 'add-add'
    | 'delete-edit'
    | 'file-directory'
    | 'rename'
    | 'semantic';
  readonly result: {
    readonly kind: 'merge' | 'write' | 'delete';
    readonly contentId: string | null;
  } | null;
}

// Content names only. A paused boundary can retain clean merges without
// changing the working tree or putting plaintext in the journal.
export interface Integration {
  readonly ours: string;
  readonly analyzer: AnalyzerVersion | null;
  readonly files: readonly IntegrationFile[];
  readonly resolves?: string;
}

export interface ConflictInspection extends BaseUpdate, Integration {
  readonly seq: number;
  readonly entry: string;
  readonly actor: WorkspaceActor;
  readonly at: number;
  readonly contents?: {
    readonly base?: Uint8Array | null;
    readonly ours?: Uint8Array | null;
    readonly theirs?: Uint8Array | null;
  };
}

interface Hunk {
  start: number;
  end: number;
  text: string;
}

// Both diffs use offsets in the original string and keep line terminators.
function hunks(base: string, side: string, maxEditLength: number) {
  const diff = diffLines(base, side, { maxEditLength });
  if (diff === undefined) return null;
  let offset = 0;
  const result: Hunk[] = [];
  for (const part of diff) {
    if (!part.added && !part.removed) {
      offset += part.value.length;
      continue;
    }
    let hunk = result.at(-1);
    if (hunk?.end !== offset) {
      hunk = { start: offset, end: offset, text: '' };
      result.push(hunk);
    }
    if (part.removed) {
      offset += part.value.length;
      hunk.end = offset;
    } else hunk.text += part.value;
  }
  return result;
}

// Never order competing edits at the same position. An uncertain or
// over-budget diff needs an explicit resolution, just like binary content.
function merge(
  base: Uint8Array,
  ours: Uint8Array,
  theirs: Uint8Array
): Uint8Array | null {
  const inputs = [base, ours, theirs];
  if (
    inputs.some((b) => b.includes(0)) ||
    base.length + ours.length + theirs.length > PATCH_TEXT_BYTES
  )
    return null;
  const lines = inputs.reduce((n, b) => n + fileFacts(b).lines, 0);
  if (lines > PATCH_TEXT_LINES) return null;
  const cap = Math.min(
    PATCH_MAX_EDIT_LENGTH,
    Math.floor(PATCH_EDIT_BUDGET / Math.max(1, lines))
  );
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let original: string, left: string, right: string;
  try {
    original = decoder.decode(base);
    left = decoder.decode(ours);
    right = decoder.decode(theirs);
  } catch {
    return null;
  }
  const a = hunks(original, left, cap);
  const b = hunks(original, right, cap);
  if (a === null || b === null) return null;
  let offset = 0;
  const out: string[] = [];
  let previous: Hunk | undefined;
  for (const edit of [...a, ...b].sort((x, y) => x.start - y.start)) {
    if (previous?.start === edit.start) {
      if (previous.end === edit.end && previous.text === edit.text) continue;
      return null;
    }
    if (edit.start < offset) return null;
    out.push(original.slice(offset, edit.start), edit.text);
    previous = edit;
    offset = edit.end;
  }
  out.push(original.slice(offset));
  return new TextEncoder().encode(out.join(''));
}

// An import introduced by one proposal can disappear from the combined
// graph when another deletes its target. Inspect the sources one at a time
// under the same read budget as the merged tree.
function* analysisTrees(
  trees: readonly Tree[],
  sources?: ReadonlyMap<string, number>
) {
  yield* trees;
  if (sources === undefined || trees.length === 1) return;
  const groups = new Set(sources.values());
  if (groups.size < 2) return;
  const [base, ours] = trees;
  for (const group of groups) {
    const files = new Map(base);
    for (const [path, source] of sources) {
      if (group !== source) continue;
      const hash = ours.get(path);
      if (hash === undefined) files.delete(path);
      else files.set(path, hash);
    }
    yield files;
  }
}

// Compare resolved imports on each side as well as the original. A
// renamed export or deleted module may have already lost its incoming edges.
async function interactions(
  options: AnalysisOptions,
  trees: readonly Tree[],
  local: Set<string>,
  remote: Set<string>,
  reasons: Map<string, IntegrationFile['reason']>,
  sources?: ReadonlyMap<string, number>
) {
  const changed = new Set([...local, ...remote]);
  const touched = new Set<string>();
  const affected = new Set<string>();
  let base: SemanticModel | undefined;
  for (const files of analysisTrees(trees, sources)) {
    // Unrelated private files need no plaintext. Rules and the changed
    // endpoints still have to be readable to classify edits safely.
    const { readable } = options;
    const visible =
      readable === undefined
        ? files
        : [...files].filter(
            ([path]) =>
              path === RULES_PATH || changed.has(path) || readable(path)
          );
    const model = await SemanticModel.open(options, {
      head: revision(files),
      files: visible,
    });
    for (const path of changed) {
      const file = model.structure.files.get(path);
      if (file === undefined) continue;
      for (const { resolved } of file.imports) {
        if (
          resolved !== null &&
          ((local.has(path) && remote.has(resolved)) ||
            (remote.has(path) && local.has(resolved)) ||
            (sources?.has(path) === true &&
              sources.has(resolved) &&
              sources.get(path) !== sources.get(resolved)))
        ) {
          affected.add(path);
          affected.add(resolved);
        }
      }
      if (
        base !== undefined &&
        trees.includes(files) &&
        reasons.get(path) === 'content'
      ) {
        const diff = options.analyzer.classify?.(
          base.structure,
          model.structure,
          path
        );
        // classify reports changes to existing declarations. Two insertions
        // on different lines can also introduce the same binding.
        const before = base.structure.files.get(path)?.declarations ?? [];
        const original = new Set(before.map((d) => locatorKey(d.locator)));
        const changes = new Set(diff?.modified);
        for (const { locator } of file.declarations) {
          if (!original.has(locatorKey(locator)))
            changes.add(
              JSON.stringify([path, locator.container, locator.name])
            );
        }
        for (const symbol of changes) {
          if (touched.has(symbol)) affected.add(path);
          touched.add(symbol);
        }
      }
    }
    base ??= model;
  }
  if (sources !== undefined && affected.size > 0)
    throw new WorkspaceError(
      'conflict',
      'resolution contains interacting edits'
    );
  for (const path of affected) reasons.set(path, 'semantic');
}

type Seal = (
  path: string,
  contentId: string,
  bytes: Uint8Array
) => Promise<void>;

// A move and an edit, deletion or different move of the original need
// one decision covering the destinations as well as any surviving source.
function moves(
  base: Tree,
  side: Tree,
  changed: Set<string>,
  other: Tree,
  reasons: Map<string, IntegrationFile['reason']>
) {
  const removed = new Set<string>();
  for (const [path, id] of base) {
    if (!side.has(path) && other.get(path) !== id) removed.add(id);
  }
  for (const path of changed) {
    const id = side.get(path);
    if (id !== undefined && removed.has(id)) reasons.set(path, 'rename');
  }
}

// A file cannot also contain descendants. Check each path component so
// that siblings such as "a-b" cannot hide a collision between "a" and "a/b".
export function* collisions(
  paths: ReadonlySet<string> | Tree
): Generator<string> {
  for (const path of paths.keys()) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const parent = path.slice(0, i);
      if (paths.has(parent)) {
        yield parent;
        yield path;
      }
    }
  }
}

// Unilateral changes follow their author. Only collisions and interacting
// edits need a journal record in addition to the two immutable heads.
export async function integrate(input: {
  from: string;
  to: string;
  base: Tree;
  ours: Tree;
  theirs: Tree;
  model: AnalysisOptions | null;
  // Paths changed by different proposals in a batch can interact even
  // when the shared head hasn't moved.
  sources?: ReadonlyMap<string, number>;
  open: (path: string, id: string) => Promise<Uint8Array | null>;
  seal: Seal;
}): Promise<Integration | undefined> {
  const { base, ours, theirs, model, open, seal } = input;
  const local = new Set<string>();
  const remote = new Set<string>();
  const reasons = new Map<string, IntegrationFile['reason']>();
  for (const path of new Set([
    ...base.keys(),
    ...ours.keys(),
    ...theirs.keys(),
  ])) {
    if (ours.get(path) === theirs.get(path)) continue;
    if (base.get(path) !== ours.get(path)) local.add(path);
    if (base.get(path) !== theirs.get(path)) remote.add(path);
    if (local.has(path) && remote.has(path)) {
      reasons.set(
        path,
        !base.has(path)
          ? 'add-add'
          : !ours.has(path) || !theirs.has(path)
            ? 'delete-edit'
            : 'content'
      );
    }
  }
  moves(base, ours, local, theirs, reasons);
  moves(base, theirs, remote, ours, reasons);
  let analyzer: AnalyzerVersion | null = null;
  const { sources } = input;
  // An incoming change may already match a source (e.g. both delete
  // a module). Its import edges still matter to the other proposals.
  const proposed = sources === undefined ? local : new Set(sources.keys());
  const supported =
    model === null
      ? []
      : [...proposed].filter((p) => model.analyzer.supports(p));
  if (
    model !== null &&
    supported.length > 0 &&
    ([...remote].some((p) => model.analyzer.supports(p)) ||
      supported.some((p) => sources?.get(p) !== sources?.get(supported[0])))
  ) {
    try {
      const trees =
        input.from === input.to ? [base, ours] : [base, ours, theirs];
      await interactions(model, trees, proposed, remote, reasons, sources);
      analyzer = model.analyzer.version;
    } catch (error) {
      if (sources !== undefined || !(error instanceof ModelLimitError))
        throw error;
    }
  }
  const paths = new Set(theirs.keys());
  for (const path of local) {
    if (ours.has(path)) paths.add(path);
    else paths.delete(path);
  }
  // An unresolved deletion can still be kept by the owner.
  for (const path of reasons.keys()) paths.add(path);
  for (const path of collisions(paths)) reasons.set(path, 'file-directory');
  const analyzeResult =
    sources !== undefined && analyzer !== null && remote.size > 0;
  if (reasons.size === 0 && !analyzeResult) return undefined;
  if (reasons.size > CALL_FILES)
    throw new WorkspaceError(
      'too_large',
      'too many conflicting paths for one resolution'
    );
  const oursRevision = revision(ours);
  const files: IntegrationFile[] = [];
  for (const [path, reason] of [...reasons].sort(([a], [b]) =>
    byCodeUnit(a, b)
  )) {
    const row = {
      id: digest(
        'thaddeus.workspace.conflict.v1',
        JSON.stringify([input.from, oursRevision, input.to, path])
      ),
      path,
      reason,
      base: base.get(path) ?? null,
      ours: ours.get(path) ?? null,
      theirs: theirs.get(path) ?? null,
    };
    let result: IntegrationFile['result'] = null;
    if (reason === 'content' && row.base && row.ours && row.theirs) {
      const before = await open(path, row.base);
      const left = await open(path, row.ours);
      const right = await open(path, row.theirs);
      const bytes =
        before === null || left === null || right === null
          ? null
          : merge(before, left, right);
      if (bytes !== null) {
        const contentId = address(bytes);
        await seal(path, contentId, bytes);
        result = { kind: 'merge', contentId };
      }
    }
    files.push({ ...row, result });
  }
  // An incoming file can shadow a module imported only by our change.
  // Analyze the actual candidate, including any clean line merges, using
  // the same bounded loader as the source trees.
  if (
    analyzeResult &&
    model !== null &&
    files.every((file) => file.result !== null)
  ) {
    const composed = new Map(theirs);
    for (const path of local) {
      const hash = ours.get(path);
      if (hash === undefined) composed.delete(path);
      else composed.set(path, hash);
    }
    for (const file of files) {
      if (file.result?.contentId != null)
        composed.set(file.path, file.result.contentId);
    }
    await interactions(model, [composed], proposed, remote, reasons, sources);
  }
  if (files.length === 0) return undefined;
  return {
    ours: oursRevision,
    analyzer,
    files,
  };
}

interface Resolution {
  entry: string;
  edits: {
    path: string;
    expect: FileEdit['expect'];
    bytes: Uint8Array | null;
    result: NonNullable<IntegrationFile['result']>;
  }[];
}

// Copy the request before any await so the bytes sealed are the ones hashed for retry.
export function prepareResolution(resolve: {
  entry: string;
  edits: readonly FileEdit[];
}): Resolution {
  let total = 0;
  const edits = resolve.edits.map((edit) => {
    const bytes = edit.kind === 'write' ? edit.bytes.slice() : null;
    total += bytes?.length ?? 0;
    if (total > CALL_BYTES)
      throw new WorkspaceError(
        'too_large',
        'resolution exceeds the write byte limit'
      );
    return {
      path: edit.path,
      expect: edit.expect,
      bytes,
      result: {
        kind: edit.kind,
        contentId: bytes === null ? null : address(bytes),
      },
    };
  });
  return { entry: resolve.entry, edits };
}

// A decision is all-or-nothing. The owner supplies bytes or a deletion
// once for each unresolved path. They cannot overwrite a clean merge.
export async function resolved(
  paused: Integration,
  request: Resolution,
  candidate: Map<string, string>,
  seal: Seal
): Promise<Integration> {
  const edits = new Map(request.edits.map((e) => [e.path, e]));
  const files = paused.files.map((file) => {
    if (file.result !== null) return file;
    const edit = edits.get(file.path);
    if (edit === undefined)
      throw new WorkspaceError('conflict', 'resolve every conflicting path');
    if (edit.expect !== undefined && edit.expect !== file.ours)
      throw new WorkspaceError(
        'stale_write',
        'resolution expected different content'
      );
    edits.delete(file.path);
    return { ...file, result: edit.result };
  });
  if (edits.size > 0)
    throw new WorkspaceError(
      'conflict',
      'only unresolved paths may be replaced'
    );
  for (const { path, result } of files) {
    if (result?.contentId == null) candidate.delete(path);
    else candidate.set(path, result.contentId);
  }
  if (collisions(candidate).next().done !== true)
    throw new WorkspaceError('conflict', 'a file cannot also be a directory');
  for (const { path, bytes, result } of request.edits) {
    if (bytes !== null && result.contentId !== null)
      await seal(path, result.contentId, bytes);
  }
  return { ...paused, files, resolves: request.entry };
}
