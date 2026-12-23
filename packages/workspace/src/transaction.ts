import type { Proof } from '@thaddeus.run/authority';
import {
  type AnalyzerVersion,
  type Declaration,
  type DeclaredChange,
  type IdentifiedSymbol,
  type IdentityMap,
  type Locator,
  locatorKey,
  type SemanticModel,
  type Span,
} from '@thaddeus.run/graph';
import { revisionId } from '@thaddeus.run/migrate';
import { address } from '@thaddeus.run/store';

import { WorkspaceError } from './errors';
import type { GraphPosition } from './graph';
import { CALL_BYTES, CALL_FILES } from './limits';
import type { Covered } from './protocol';
import type { JournalEntry, PathChange } from './records';

type Target = string | { readonly born: Locator };
interface Generated {
  readonly path: string;
  readonly expect: string;
  readonly text: string;
}

export type TransactionStep =
  | {
      readonly kind: 'write';
      readonly path: string;
      readonly expect: string | null;
      readonly text: string;
    }
  | { readonly kind: 'delete'; readonly path: string; readonly expect: string }
  | {
      readonly kind: 'move';
      readonly from: string;
      readonly to: string;
      readonly expect: string;
    }
  | {
      readonly kind: 'rename-symbol';
      readonly target: Target;
      readonly expect: { readonly locator: Locator };
      readonly to: string;
      readonly generated?: readonly Generated[];
    }
  | {
      readonly kind: 'edit-function';
      readonly target: Target;
      readonly expect: {
        readonly locator: Locator;
        readonly declaration: string;
      };
      readonly part: 'body' | 'declaration';
      readonly text: string;
    };

export type TransactionRequest = {
  readonly retry: string;
  readonly observed: GraphPosition & { readonly revision: string };
} & (
  | { readonly steps: readonly TransactionStep[] }
  | {
      readonly revert: { readonly seq: number; readonly entry: string };
      readonly generated?: readonly Generated[];
    }
);

export type TransactionInput = Covered &
  TransactionRequest & { readonly read: { readonly proof: Proof } };

// Replacement bytes are slices of the sealed after image. Keeping its content
// id even for intermediate steps lets a reader replay the exact edits without
// a parser or a second, plaintext copy of a function body in the journal.
interface Range {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly resultStart: number;
  readonly resultEnd: number;
}
type Intent =
  | { readonly kind: 'write' | 'delete'; readonly path: string }
  | Extract<DeclaredChange, { kind: 'move' }>
  | {
      readonly kind: 'rename-symbol';
      readonly target: Target;
      readonly expect: { readonly locator: Locator };
      readonly to: string;
      readonly generated: readonly string[];
      readonly mentions: readonly (Span & { path: string })[];
    }
  | {
      readonly kind: 'edit-function';
      readonly target: Target;
      readonly expect: {
        readonly locator: Locator;
        readonly declaration: string;
      };
      readonly part: 'body' | 'declaration';
      readonly resultDeclaration: string;
    };
type RecordedStep = Intent & {
  readonly changes: readonly PathChange[];
  readonly edits: readonly Range[];
};

interface IdentityEvent {
  readonly step: number;
  readonly symbol: IdentifiedSymbol;
}

export interface TransactionRecord {
  readonly observed: TransactionRequest['observed'];
  readonly base: string;
  readonly result: string;
  readonly analyzer: AnalyzerVersion;
  readonly steps: readonly RecordedStep[];
  readonly reverts?: string;
  // Every stable target and affected declaration path across all previews.
  // Absent if any step requires file authority.
  readonly effects?: readonly (readonly [string, readonly string[]])[];
  // Journal-only continuity records. A later inverse can restore these ids
  // even after the graph has discarded its in-memory change history.
  readonly ended?: readonly IdentityEvent[];
  readonly restored?: readonly IdentityEvent[];
}

export function declarations(
  steps: readonly Intent[],
  restored: readonly IdentityEvent[] = []
): DeclaredChange[] {
  const changes: DeclaredChange[] = [];
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'move') changes.push(step);
    if (step.kind === 'rename-symbol') {
      const from = step.expect.locator;
      changes.push({
        kind: 'rename',
        symbol: step.target,
        from,
        to: { ...from, name: step.to },
      });
    }
    const symbols = restored
      .filter((e) => e.step === index)
      .map((e) => e.symbol);
    if (symbols.length > 0) changes.push({ kind: 'restore', symbols });
  }
  return changes;
}

export function revision(files: ReadonlyMap<string, string>): string {
  return revisionId(
    [...files].map(([path, contentId]) => ({ path, contentId }))
  );
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function incomplete(path: string): never {
  throw new WorkspaceError('incomplete_graph', `cannot analyze ${path}`, {
    path,
  });
}
function conflict(): never {
  throw new WorkspaceError(
    'name_conflict',
    'the rename would merge, capture or lose a binding'
  );
}

function resolve(
  model: SemanticModel,
  target: Target,
  locator: Locator,
  baseSeq: number
): string {
  const file = model.structure.files.get(locator.path);
  if (file?.status !== 'analyzed') incomplete(locator.path);
  const key = locatorKey(locator);
  const id = model.identity.byLocator.get(key);
  const symbol = id === undefined ? undefined : model.identity.symbols.get(id);
  if (
    file.declarations.some((d) => locatorKey(d.locator) === key && d.ambiguous)
  ) {
    throw new WorkspaceError(
      'ambiguous_reference',
      'the locator has multiple declarations'
    );
  }
  if (
    id === undefined ||
    symbol === undefined ||
    (typeof target === 'string'
      ? id !== target || symbol.born.seq > baseSeq
      : symbol.born.seq <= baseSeq ||
        locatorKey(symbol.born.locator) !== locatorKey(target.born))
  ) {
    throw new WorkspaceError(
      'stale_precondition',
      'the target no longer has the expected locator',
      {
        target,
        expected: locator,
        actual:
          typeof target === 'string'
            ? (model.identity.symbols.get(target)?.locators ?? null)
            : id,
      }
    );
  }
  return id;
}

function implementation(
  model: SemanticModel,
  locator: Locator
): Declaration & { body: Span } {
  const file = model.structure.files.get(locator.path);
  if (file?.status !== 'analyzed') incomplete(locator.path);
  if (file.generated)
    throw new WorkspaceError(
      'generated_reference',
      'cannot edit a generated function'
    );
  const matches = file.declarations.filter(
    (d) => locatorKey(d.locator) === locatorKey(locator) && d.body !== undefined
  );
  const [d] = matches;
  if (matches.length !== 1 || d?.body === undefined || d.ambiguous)
    throw new WorkspaceError(
      'locator_changed',
      'expected one function implementation at the same locator'
    );
  return { ...d, body: d.body };
}

interface Replacement {
  start: number;
  end: number;
  text: string;
  // Position of the renamed token within an expanded shorthand.
  prefix?: number;
}

// Copy the gaps directly from the original, including BOM and CRLF. Each
// site is in pre-step byte coordinates, regardless of earlier replacements.
function splice(
  path: string,
  source: Uint8Array,
  changes: Replacement[],
  edits: Range[]
): Uint8Array {
  changes.sort((a, b) => a.start - b.start);
  const size = changes.reduce(
    (n, c) => n + c.start - c.end + encoder.encode(c.text).length,
    source.length
  );
  if (size > CALL_BYTES)
    throw new WorkspaceError(
      'too_large',
      'edited file exceeds the write limit'
    );
  const result = new Uint8Array(size);
  let from = 0,
    at = 0;
  for (const c of changes) {
    if (c.start < from || c.end < c.start || c.end > source.length)
      throw new WorkspaceError(
        'ambiguous_reference',
        'overlapping or invalid edit locations'
      );
    result.set(source.subarray(from, c.start), at);
    at += c.start - from;
    const bytes = encoder.encode(c.text);
    result.set(bytes, at);
    edits.push({
      path,
      start: c.start,
      end: c.end,
      resultStart: at,
      resultEnd: at + bytes.length,
    });
    at += bytes.length;
    from = c.end;
  }
  result.set(source.subarray(from), at);
  return result;
}

type Rename = Extract<TransactionStep, { kind: 'rename-symbol' }>;

function checkGenerated(remaining: readonly Generated[] | undefined): void {
  if (remaining !== undefined && remaining.length > 0)
    throw new WorkspaceError(
      'generated_reference',
      'unexpected regenerated file'
    );
}

function checkCoverage(model: SemanticModel, id: string): void {
  const [broken] = model.coverage().unanalyzed;
  if (broken !== undefined) incomplete(broken.path);
  for (const file of model.structure.files.values()) {
    if (
      file.ambiguities.some((a) =>
        a.candidates.some((group) => model.idOf(group) === id)
      )
    )
      throw new WorkspaceError(
        'ambiguous_reference',
        `ambiguous reference in ${file.path}`,
        { path: file.path }
      );
  }
}

// Map every old reference through the exact byte shifts, including alias
// uses that keep their spelling. Equal counts alone miss a lost reference
// and a newly captured one in the same file.
async function renameEdits(
  model: SemanticModel,
  id: string,
  step: Rename,
  edits: Range[],
  write: (path: string, bytes: Uint8Array) => void,
  open: Open,
  undo: RecordedStep | undefined,
  generated: Generated[]
): Promise<(next: SemanticModel) => void> {
  checkCoverage(model, id);
  const old = step.expect.locator.name;
  if (old.startsWith('#') !== step.to.startsWith('#'))
    throw new WorkspaceError(
      'malformed',
      'a rename must preserve the private identifier prefix'
    );
  if (
    step.to === old ||
    !/^#?[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(step.to)
  )
    throw new WorkspaceError(
      'malformed',
      'rename needs a different identifier'
    );
  const expected = new Map<string, number[]>();
  let declarationsBefore = 0;
  for (const [path, file] of model.structure.files) {
    const defs = file.declarations.filter((d) => model.idOf(d.symbol) === id);
    const refs = file.references
      .filter((r) => model.idOf(r.symbol) === id)
      .sort((a, b) => a.start - b.start);
    if (defs.length === 0 && refs.length === 0) continue;
    declarationsBefore += defs.length;
    if (file.generated) {
      // Take the next image for this path in inverse step order. Its
      // precondition must match the preceding step's output.
      const index = generated.findIndex((g) => g.path === path);
      const g = generated[index];
      if (g === undefined)
        throw new WorkspaceError(
          'generated_reference',
          `supply regenerated content for ${path}`,
          { path }
        );
      if (g.expect !== file.contentId)
        throw new WorkspaceError(
          'stale_write',
          `generated file ${path} changed`
        );
      generated.splice(index, 1);
      write(path, encoder.encode(g.text));
      // Regeneration can change every byte offset. Check the same syntax
      // sites, so dropping one call and adding another cannot cancel out.
      expected.set(
        path,
        refs.map((r) => r.syntaxIndex ?? incomplete(path)).sort((a, b) => a - b)
      );
      continue;
    }
    const source = model.source(path);
    if (source === null) incomplete(path);
    // A duplicate import may still resolve to the original symbol, even
    // when it shadows an unused local. Check bindings before rewriting.
    const binds = (via: 'import' | 'export') =>
      refs.some((r) => r.named && r.via === via && r.aliased !== true);
    const top = defs.filter((d) => d.locator.container.length === 0);
    if (
      ((top.length > 0 || binds('import')) &&
        file.bindings?.includes(step.to) === true) ||
      ((top.some((d) => d.exported) || binds('export')) &&
        file.exportNames?.includes(step.to) === true)
    )
      conflict();
    const changes: Replacement[] = [];
    const replace = (
      range: Span,
      role: 'name' | 'shorthand' | 'binding' = 'name'
    ) => {
      const token = decoder.decode(source.subarray(range.start, range.end));
      const quote = token[0];
      const quoted = quote === "'" || quote === '"' || quote === '\x60';
      const text =
        role === 'shorthand'
          ? `${token}: ${step.to}`
          : role === 'binding'
            ? `${step.to}: ${token}`
            : quoted
              ? `${quote}${step.to}${quote}`
              : step.to;
      if (token === '' || (token !== old && !quoted && !token.includes('\\u')))
        throw new WorkspaceError(
          'ambiguous_reference',
          'unsupported rename location',
          { path }
        );
      changes.push({
        start: range.start,
        end: range.end,
        text,
        prefix: role === 'shorthand' ? range.end - range.start + 2 : 0,
      });
    };
    for (const d of defs) {
      if (
        file.declarations.some(
          (other) =>
            other.locator.name === step.to &&
            JSON.stringify(other.locator.container) ===
              JSON.stringify(d.locator.container)
        )
      )
        conflict();
      replace(d.name, d.binding === true ? 'shorthand' : 'name');
    }
    const others = new Set(
      file.references
        .filter((r) => model.idOf(r.symbol) !== id)
        .map((r) => r.start)
    );
    for (const ref of refs) {
      if (others.has(ref.start))
        throw new WorkspaceError(
          'ambiguous_reference',
          `reference in ${path} has multiple targets`
        );
      if (ref.named)
        replace(
          ref,
          ref.binding === true
            ? 'binding'
            : ref.via === 'shorthand'
              ? 'shorthand'
              : 'name'
        );
    }
    // A previous expansion such as { old: current } needs to contract
    // again. Only reuse the saved ranges for the exact image they describe.
    const original = undo?.changes.find(
      (c) => c.path === path && c.after === file.contentId
    );
    if (undo !== undefined && original?.before != null) {
      const bytes = await open(path, original.before);
      changes.length = 0;
      for (const range of undo.edits) {
        if (range.path !== path) continue;
        changes.push({
          start: range.resultStart,
          end: range.resultEnd,
          text: decoder.decode(bytes.subarray(range.start, range.end)),
        });
      }
    }
    const offset = edits.length;
    if (changes.length > 0) write(path, splice(path, source, changes, edits));
    let delta = 0,
      i = 0;
    expected.set(
      path,
      refs.map((r) => {
        while (i < changes.length && changes[i].end <= r.start) {
          const c = edits[offset + i++];
          delta = c.resultEnd - c.end;
        }
        const current = changes[i];
        if (current !== undefined && current.start <= r.start)
          return current.start + delta + (current.prefix ?? 0);
        return r.start + delta;
      })
    );
  }
  return (next) => {
    checkCoverage(next, id);
    let count = 0;
    for (const [path, file] of next.structure.files) {
      for (const d of file.declarations)
        if (next.idOf(d.symbol) === id) count++;
      const sites = expected.get(path) ?? [];
      const regenerated = model.structure.files.get(path)?.generated === true;
      const now = file.references
        .filter((r) => next.idOf(r.symbol) === id)
        .map((r) =>
          regenerated ? (r.syntaxIndex ?? incomplete(path)) : r.start
        )
        .sort((a, b) => a - b);
      if (
        now.length !== sites.length ||
        sites.some((site, i) => site !== now[i])
      )
        conflict();
    }
    const to = locatorKey({ ...step.expect.locator, name: step.to });
    if (count !== declarationsBefore || next.identity.byLocator.get(to) !== id)
      conflict();
  };
}

type Open = (path: string, contentId: string) => Promise<Uint8Array>;
type ObjectWrite = { path: string; contentId: string; bytes: Uint8Array };

export interface Prepared {
  readonly after: ReadonlyMap<string, string | null>;
  readonly objects: readonly ObjectWrite[];
  readonly transaction: TransactionRecord;
}

// A file restored from the journal may contain arbitrary binary data.
type InverseStep =
  | TransactionStep
  | {
      kind: 'write';
      path: string;
      expect: string | null;
      bytes: Uint8Array;
    };

// Undo in reverse order. A rename is resolved again at today's head so it
// includes later callers. File writes conflict if the path changed again.
async function inverse(
  entry: JournalEntry,
  open: Open
): Promise<InverseStep[]> {
  const saved = entry.transaction;
  if (saved === undefined)
    throw new WorkspaceError(
      'conflict',
      'only a structured transaction can be reverted here'
    );
  const steps: InverseStep[] = [];
  for (const step of [...saved.steps].reverse()) {
    if (step.kind === 'rename-symbol' || step.kind === 'edit-function') {
      const target = step.target;
      const locator = step.expect.locator;
      if (step.kind === 'rename-symbol') {
        steps.push({
          kind: step.kind,
          target,
          expect: { locator: { ...locator, name: step.to } },
          to: locator.name,
        });
      } else {
        const [range] = step.edits;
        const before = step.changes[0]?.before;
        if (range === undefined || before == null)
          throw new WorkspaceError('invalid_record', 'missing function edit');
        const bytes = await open(range.path, before);
        steps.push({
          kind: step.kind,
          target,
          expect: { locator, declaration: step.resultDeclaration },
          part: step.part,
          text: decoder.decode(bytes.subarray(range.start, range.end)),
        });
      }
    } else if (step.kind === 'move') {
      const before = step.changes.find((c) => c.path === step.from)?.before;
      if (before == null)
        throw new WorkspaceError('invalid_record', 'missing move source');
      steps.push({
        kind: 'move',
        from: step.to,
        to: step.from,
        expect: before,
      });
    } else {
      for (const { path, before, after } of step.changes) {
        if (before !== null)
          steps.push({
            kind: 'write',
            path,
            expect: after,
            bytes: await open(path, before),
          });
        else if (after !== null)
          steps.push({ kind: 'delete', path, expect: after });
      }
    }
  }
  return steps;
}

// A forward birth may have survived the entry, or existed only between
// two steps. In the latter case the inverse write creates its own birth.
function inverseTarget(
  model: SemanticModel,
  baseSeq: number,
  entry: string,
  birth: Locator,
  locator: Locator
): Target {
  const id = model.identity.byLocator.get(locatorKey(locator));
  const symbol = id === undefined ? undefined : model.identity.symbols.get(id);
  if (symbol !== undefined) {
    if (symbol.born.seq > baseSeq) return { born: symbol.born.locator };
    if (
      symbol.born.entry === entry &&
      locatorKey(symbol.born.locator) === locatorKey(birth)
    )
      return symbol.id;
  }
  throw new WorkspaceError(
    'stale_precondition',
    'the original symbol is no longer at the expected locator',
    { birth, locator, actual: id ?? null }
  );
}

// A declaration edit can change the module boundary and split a merged
// symbol in another file. Compare each preview with its immediate predecessor
// so a later step cannot conceal that change. A birth or loss needs a file grant.
function collectEffects(
  before: IdentityMap,
  after: IdentityMap,
  target: Target,
  effects: Map<string, Set<string>>
): boolean {
  if (typeof target !== 'string' || before.symbols.size !== after.symbols.size)
    return false;
  for (const [id, prior] of before.symbols) {
    const next = after.symbols.get(id);
    if (next === undefined || next.unverified !== prior.unverified)
      return false;
    if (
      id !== target &&
      prior.locators.length === next.locators.length &&
      prior.locators.every((l) => after.byLocator.get(locatorKey(l)) === id)
    )
      continue;
    if (prior.unverified) return false;
    const paths = effects.get(id) ?? new Set<string>();
    for (const l of prior.locators) paths.add(l.path);
    for (const l of next.locators) paths.add(l.path);
    effects.set(id, paths);
  }
  return true;
}

// Each preview starts from the same head and applies the cumulative changes
// as one entry. Thus ids of symbols born within the batch use their birth
// locators, and no provisional id ever enters the committed record.
export async function prepare(
  base: SemanticModel,
  request: TransactionRequest,
  open: Open,
  undo: JournalEntry | null
): Promise<Prepared> {
  const steps =
    'steps' in request
      ? request.steps
      : undo === null
        ? null
        : await inverse(undo, open);
  if (steps === null)
    throw new WorkspaceError('stale_precondition', 'unknown entry to revert');
  // An inverse rename can reach callers added since the original. Each
  // step consumes only the generated files it actually reaches at the head.
  const regeneration =
    'revert' in request ? [...(request.generated ?? [])] : undefined;
  // Each inverse step undoes exactly one saved step, in reverse order.
  const restored = (undo?.transaction?.ended ?? []).map(({ step, symbol }) => ({
    step: steps.length - 1 - step,
    symbol,
  }));
  const removed = new Map<string, IdentityEvent>();
  const after = new Map<string, string | null>();
  const records: RecordedStep[] = [];
  const effects = new Map<string, Set<string>>();
  let stable = true;
  const objects: ObjectWrite[] = [];
  let total = 0;
  let model = base;
  for (const step of steps) {
    const changes: PathChange[] = [];
    const edits: Range[] = [];
    const put = (path: string, bytes: Uint8Array | null) => {
      const before = model.files.get(path) ?? null;
      const contentId = bytes === null ? null : address(bytes);
      after.set(path, contentId);
      changes.push({ path, before, after: contentId });
      total += bytes?.length ?? 0;
      if (total > CALL_BYTES || after.size > CALL_FILES)
        throw new WorkspaceError(
          'too_large',
          'transaction exceeds workspace write limits'
        );
      if (bytes !== null && contentId !== null && contentId !== before)
        objects.push({ path, contentId, bytes });
    };
    let intent: Intent;
    let validate: ((next: SemanticModel) => void) | undefined;
    if (
      step.kind === 'write' ||
      step.kind === 'delete' ||
      step.kind === 'move'
    ) {
      const path = step.kind === 'move' ? step.from : step.path;
      const actual = model.files.get(path) ?? null;
      if (actual !== step.expect)
        throw new WorkspaceError('stale_write', `${path} changed`, {
          path,
          actual,
        });
      if (step.kind === 'move') {
        if (model.files.has(step.to))
          throw new WorkspaceError('conflict', 'move destination exists');
        const bytes =
          objects.find((o) => o.path === path && o.contentId === step.expect)
            ?.bytes ?? (await open(path, step.expect));
        put(path, null);
        put(step.to, bytes);
        const born = model.symbolsIn(path).flatMap(({ id, locator }) => {
          const origin =
            id === null ? undefined : model.identity.symbols.get(id)?.born;
          return origin !== undefined && origin.seq > base.at.seq
            ? [{ at: locator, birth: origin.locator }]
            : [];
        });
        intent = { kind: 'move', from: path, to: step.to, born };
      } else {
        put(
          path,
          step.kind === 'delete'
            ? null
            : 'bytes' in step
              ? step.bytes
              : encoder.encode(step.text)
        );
        intent = { kind: step.kind, path };
      }
    } else {
      const { locator } = step.expect;
      const target =
        undo !== null && typeof step.target !== 'string'
          ? inverseTarget(
              model,
              base.at.seq,
              undo.id,
              step.target.born,
              locator
            )
          : step.target;
      const id = resolve(model, target, locator, base.at.seq);
      if (step.kind === 'rename-symbol') {
        const previous = undo?.transaction?.steps.at(-records.length - 1);
        const generated = regeneration ?? [...(step.generated ?? [])];
        validate = await renameEdits(
          model,
          id,
          step,
          edits,
          put,
          open,
          previous,
          generated
        );
        if (regeneration === undefined) checkGenerated(generated);
        intent = {
          kind: step.kind,
          target,
          expect: step.expect,
          to: step.to,
          generated: changes
            .filter(
              (c) => model.structure.files.get(c.path)?.generated === true
            )
            .map((c) => c.path),
          mentions: model.mentions(locator.name, 200),
        };
      } else {
        const d = implementation(model, locator);
        const source = model.source(locator.path);
        if (source === null) incomplete(locator.path);
        const hash = address(source.subarray(d.whole.start, d.whole.end));
        if (hash !== step.expect.declaration)
          throw new WorkspaceError(
            'stale_precondition',
            'the function declaration changed',
            { expected: step.expect.declaration, actual: hash }
          );
        const range = step.part === 'body' ? d.body : d.whole;
        const output = splice(
          locator.path,
          source,
          [{ start: range.start, end: range.end, text: step.text }],
          edits
        );
        put(locator.path, output);
        const end = d.whole.end + output.length - source.length;
        intent = {
          kind: step.kind,
          part: step.part,
          target,
          expect: step.expect,
          resultDeclaration: address(output.subarray(d.whole.start, end)),
        };
        validate = (next) => {
          const revised = implementation(next, locator);
          const part = step.part === 'body' ? revised.body : revised.whole;
          if (
            next.identity.byLocator.get(locatorKey(locator)) !== id ||
            revised.whole.start !== d.whole.start ||
            revised.whole.end !== end ||
            part.start !== range.start ||
            part.end !== range.end + output.length - source.length
          )
            throw new WorkspaceError(
              'locator_changed',
              'replacement must contain exactly the requested function or body'
            );
        };
      }
    }
    records.push({ ...intent, changes, edits });
    const before = model.identity;
    model = base.fork();
    const { change } = await model.apply(
      {
        seq: base.at.seq + 1,
        id: 'preview',
        declared: declarations(records, restored),
        changes: [...after].map(([path, value]) => ({ path, after: value })),
      },
      async (path, contentId, max) => {
        const bytes =
          objects.find((o) => o.path === path && o.contentId === contentId)
            ?.bytes ?? (await open(path, contentId));
        return bytes.length > max ? null : bytes;
      }
    );
    if (model.bounds !== null)
      throw new WorkspaceError('graph_unavailable', model.bounds);
    validate?.(model);
    stable &&=
      'target' in intent &&
      collectEffects(before, model.identity, intent.target, effects);
    // Keep the last live locator, which may have changed earlier in the
    // transaction. The inverse needs it before it can undo those changes.
    for (const { id } of change.ended) {
      const prior = before.symbols.get(id);
      if (prior !== undefined)
        removed.set(id, { step: records.length - 1, symbol: prior });
    }
  }
  checkGenerated(regeneration);
  const ended = [...removed.values()].filter(
    (e) => !model.identity.symbols.has(e.symbol.id)
  );
  const transaction: TransactionRecord = {
    ...(stable
      ? {
          effects: [...effects].map(([id, paths]) => [id, [...paths]] as const),
        }
      : {}),
    ...(ended.length > 0 ? { ended } : {}),
    ...(restored.length > 0 ? { restored } : {}),
    observed: request.observed,
    base: revision(base.files),
    result: revision(model.files),
    analyzer: model.analyzer,
    steps: records,
    ...(undo !== null ? { reverts: undo.id } : {}),
  };
  if (encoder.encode(JSON.stringify(transaction)).length > CALL_BYTES)
    throw new WorkspaceError(
      'too_large',
      'the edit record exceeds the transaction limit'
    );
  return { objects, after, transaction };
}
