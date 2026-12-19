import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';

import { byLocator, type Locator, locatorKey } from './analysis';

// Stable symbol identity, derived entry by entry from a workspace's journal
// with the rules in section 6 of the semantic authority design
// (docs/specs/2026-10-18-thaddeus-semantic-authority-design.md). Identity
// belongs to a position in a journal, not to a revision: the same files can
// carry other ids in another workspace, and an id that ended never comes
// back to a different symbol.

// Domain tag for minted ids, so a symbol id never collides with an entry id,
// a content address or the spike's `blake3(path, name, kind)` ids.
const SYMBOL_ID_DOMAIN = 'thaddeus.graph.symbol-id.v2';

/** A point in a journal: the entry's sequence and id. The base is seq 0. */
export interface IdentityPosition {
  readonly seq: number;
  readonly entry: string;
}

/**
 * One merged symbol at a revision, as identity sees it: its locators,
 * distinct and sorted. `ambiguous` when two declarations claim one locator
 * without merging, which gets no id. `unverified` when it comes from a file
 * that does not analyze at this revision and holds its last analyzed state.
 */
export interface SymbolShape {
  readonly locators: readonly Locator[];
  readonly ambiguous: boolean;
  readonly unverified: boolean;
}

/** A symbol with its id and where it was born. */
export interface IdentifiedSymbol {
  readonly id: string;
  readonly locators: readonly Locator[];
  readonly born: {
    readonly seq: number;
    readonly entry: string;
    readonly locator: Locator;
  };
  readonly unverified: boolean;
}

/**
 * An identity change an entry declares. A `rename` names the symbol by id,
 * or by the locator it was born at when an earlier step of the same entry
 * created it; renaming a container carries its members. A `move` is a file
 * move, which carries every symbol in the file.
 */
export type DeclaredChange =
  | { readonly kind: 'restore'; readonly symbols: readonly IdentifiedSymbol[] }
  | {
      readonly kind: 'rename';
      readonly symbol: string | { readonly born: Locator };
      readonly from: Locator;
      readonly to: Locator;
    }
  | {
      readonly kind: 'move';
      readonly from: string;
      readonly to: string;
      // Declarations first written earlier in this same entry.
      readonly born?: readonly { at: Locator; birth: Locator }[];
    };

/** The identity map after one journal entry. */
export interface IdentityMap {
  readonly at: IdentityPosition;
  readonly symbols: ReadonlyMap<string, IdentifiedSymbol>;
  readonly byLocator: ReadonlyMap<string, string>;
}

export type EndReason = 'removed' | 'split' | 'merged' | 'ambiguous';

/** What one entry did to identity, so the journal can show it. */
export interface IdentityChange {
  readonly at: IdentityPosition;
  readonly born: readonly { readonly id: string; readonly locator: Locator }[];
  readonly ended: readonly {
    readonly id: string;
    readonly locators: readonly Locator[];
    readonly reason: EndReason;
  }[];
  readonly declared: readonly {
    readonly id: string;
    readonly from: Locator;
    readonly to: Locator;
  }[];
  // Declared changes that named no symbol the map holds. They change nothing.
  readonly unresolved: readonly DeclaredChange[];
  // Symbols that kept their id.
  readonly kept: number;
}

/** `hash(domain tag, entry id, birth locator)`, rule 6. */
export function symbolId(
  entry: string,
  birth: Locator,
  // How many symbols this entry gave the same birth locator before this
  // one: a declaration created, renamed away and created again in one
  // entry. 0 for all others, which leaves their ids as the bare hash.
  ordinal = 0
): string {
  return bytesToHex(
    blake3(
      new TextEncoder().encode(
        `${SYMBOL_ID_DOMAIN}\0${entry}\0${locatorKey(birth)}${ordinal === 0 ? '' : `\0${ordinal}`}`
      )
    )
  );
}

/** An empty map before any position, for `nextIdentity` from nothing. */
export const EMPTY_IDENTITY: IdentityMap = {
  at: { seq: -1, entry: '' },
  symbols: new Map(),
  byLocator: new Map(),
};

// Container kinds whose rename carries the declarations inside them.
const CONTAINERS: ReadonlySet<Locator['kind']> = new Set([
  'class',
  'interface',
  'enum',
  'namespace',
  'module',
]);

function startsWith(
  container: readonly string[],
  prefix: readonly string[]
): boolean {
  return (
    container.length >= prefix.length &&
    prefix.every((part, i) => container[i] === part)
  );
}

// Orders births by birth locator, then by the step that took each away from
// it, a symbol never taken away last.
function byOrigin(
  a: { readonly birth: Locator; readonly left: number },
  b: { readonly birth: Locator; readonly left: number }
): number {
  const order = byLocator(a.birth, b.birth);
  if (order !== 0) return order;
  return a.left === b.left ? 0 : a.left < b.left ? -1 : 1;
}

// The locator a key names.
function parseLocator(key: string): Locator {
  const [path, container, name, kind] = JSON.parse(key) as [
    string,
    string[],
    string,
    Locator['kind'],
  ];
  return { path, container, name, kind };
}

// A locator inside the container `from` names, carried to sit inside `to`;
// null when it is not inside.
function carried(l: Locator, from: Locator, to: Locator): Locator | null {
  if (!CONTAINERS.has(from.kind) || l.path !== from.path) return null;
  const prefix = [...from.container, from.name];
  if (!startsWith(l.container, prefix)) return null;
  return {
    ...l,
    path: to.path,
    container: [...to.container, to.name, ...l.container.slice(prefix.length)],
  };
}

// Rules 1 and 2: each id's locators with the declared changes applied, in
// step order, and what the changes said about symbols born in the entry.
interface Declared {
  readonly current: Map<string, Locator[]>;
  // For each id, the index in the map before the entry of each of its
  // current locators, so a displaced locator does not shift the others.
  readonly origins: Map<string, number[]>;
  readonly declaredTo: Map<string, string>;
  readonly births: Map<string, Birth>;
  readonly declaredOut: { id: string; from: Locator; to: Locator }[];
  readonly unresolved: DeclaredChange[];
  readonly bornAt: (l: Locator) => { birth: Locator; left: number };
}

// A symbol born in an entry: where it was born, the step that first took it
// away from there, and the existing container it was born in, if any, whose
// renames carry it.
interface Birth {
  readonly birth: Locator;
  readonly left: number;
  readonly owner: string | null;
}

function applyDeclared(
  previous: IdentityMap,
  declared: readonly DeclaredChange[]
): Declared {
  const current = new Map<string, Locator[]>();
  const origins = new Map<string, number[]>();
  for (const [id, symbol] of previous.symbols) {
    current.set(id, [...symbol.locators]);
    origins.set(
      id,
      symbol.locators.map((_, i) => i)
    );
  }
  // The container each symbol sat in when the entry began, by id. A
  // container rename carries the members it had then, not whatever an
  // earlier step of the entry moved under its name, so a swap of two
  // classes keeps each class's members.
  const holder = new Map<string, string>();
  for (const [id, symbol] of previous.symbols) {
    for (const l of symbol.locators) {
      if (CONTAINERS.has(l.kind)) {
        holder.set(JSON.stringify([l.path, [...l.container, l.name]]), id);
      }
    }
  }
  const parentOf = new Map<string, string>();
  for (const [id, symbol] of previous.symbols) {
    for (const l of symbol.locators) {
      if (l.container.length === 0) continue;
      const owner = holder.get(JSON.stringify([l.path, l.container]));
      if (owner !== undefined && owner !== id) parentOf.set(id, owner);
    }
  }
  const within = (id: string, container: string): boolean => {
    const seen = new Set<string>();
    for (let at = parentOf.get(id); at !== undefined; at = parentOf.get(at)) {
      if (at === container) return true;
      if (seen.has(at)) return false;
      seen.add(at);
    }
    return false;
  };
  // The id that holds the container a locator sits in, as the entry's steps
  // so far have left it.
  const ownerOf = (l: Locator): string | null => {
    if (l.container.length === 0) return null;
    const outer = l.container.slice(0, -1);
    const name = l.container[l.container.length - 1];
    for (const [id, locators] of current) {
      for (const c of locators) {
        if (
          CONTAINERS.has(c.kind) &&
          c.path === l.path &&
          c.name === name &&
          c.container.length === outer.length &&
          c.container.every((part, i) => part === outer[i])
        ) {
          return id;
        }
      }
    }
    return null;
  };
  const declaredTo = new Map<string, string>();
  const declaredOut: { id: string; from: Locator; to: Locator }[] = [];
  const unresolved: DeclaredChange[] = [];
  // Symbols born in this entry and renamed or moved by a later step: the
  // locator each holds now, to the locator it was born at and the step
  // that first took it away from there.
  const births = new Map<string, Birth>();
  // Moves an id's locators. A step that names a locator itself (a rename of
  // the id) claims where it lands: the latest step that names a locator
  // decides who holds it. A locator carried along, as a member of a renamed
  // container or in a moved file, keeps whatever claim it had, at its new
  // place, and takes nothing from another claimant there.
  const rewrite = (
    id: string,
    map: (l: Locator) => { to: Locator; claim: boolean } | null
  ): void => {
    const locators = current.get(id) as Locator[];
    let moved = false;
    const next = locators.map((l) => {
      const step = map(l);
      if (step === null) return l;
      moved = true;
      const fromKey = locatorKey(l);
      const toKey = locatorKey(step.to);
      // The id no longer claims where it was; a later declaration there is
      // another symbol.
      const held = declaredTo.get(fromKey) === id;
      if (held) declaredTo.delete(fromKey);
      if (step.claim) {
        declaredTo.set(toKey, id);
        births.delete(toKey);
      } else if (held) {
        declaredTo.set(toKey, id);
      }
      return step.to;
    });
    if (moved) current.set(id, next);
  };
  // A locator something else takes, by a newborn declared there or a file
  // moved onto it: whichever symbol held it loses it, and so do the
  // members of a container held there.
  const displace = (key: string): void => {
    const at = parseLocator(key);
    const container = CONTAINERS.has(at.kind);
    const gone = (l: Locator): boolean =>
      locatorKey(l) === key ||
      (container &&
        l.path === at.path &&
        l.container.length > at.container.length &&
        l.container[at.container.length] === at.name &&
        at.container.every((part, i) => part === l.container[i]));
    declaredTo.delete(key);
    for (const [id, locators] of current) {
      const keep = locators.map((l) => !gone(l));
      if (keep.every(Boolean)) continue;
      locators.forEach((l, i) => {
        if (!keep[i] && declaredTo.get(locatorKey(l)) === id) {
          declaredTo.delete(locatorKey(l));
        }
      });
      current.set(
        id,
        locators.filter((_, i) => keep[i])
      );
      origins.set(
        id,
        (origins.get(id) ?? []).filter((_, i) => keep[i])
      );
    }
  };
  declared.forEach((change, step) => {
    if (change.kind === 'restore') {
      // Earlier inverse moves must leave these ids alone. Only subsequent
      // steps can carry the restored declarations and their members.
      for (const { id, locators } of change.symbols) {
        if (!previous.symbols.has(id)) current.set(id, [...locators]);
      }
      for (const { id, locators } of change.symbols) {
        if (previous.symbols.has(id)) continue;
        for (const l of locators) {
          const owner = ownerOf(l);
          if (owner !== null && owner !== id) parentOf.set(id, owner);
        }
      }
      return;
    }
    if (change.kind === 'move') {
      // The final files no longer show where these declarations were
      // created. Preserve any earlier rename or move's birth claim.
      for (const { at, birth } of change.born ?? []) {
        const key = locatorKey(at);
        if (!births.has(key))
          births.set(key, { birth, left: step, owner: ownerOf(at) });
      }
      // What lands in the destination takes the locators it lands on.
      if (change.from !== change.to) {
        const arriving = new Set<string>();
        for (const locators of current.values()) {
          for (const l of locators) {
            if (l.path === change.from) {
              arriving.add(locatorKey({ ...l, path: change.to }));
            }
          }
        }
        for (const key of births.keys()) {
          const l = parseLocator(key);
          if (l.path === change.from) {
            arriving.add(locatorKey({ ...l, path: change.to }));
          }
        }
        for (const key of arriving) displace(key);
      }
      for (const id of current.keys()) {
        rewrite(id, (l) =>
          l.path === change.from
            ? { to: { ...l, path: change.to }, claim: false }
            : null
        );
      }
      for (const [key, entry] of [...births]) {
        const l = parseLocator(key);
        if (l.path !== change.from) continue;
        births.delete(key);
        births.set(locatorKey({ ...l, path: change.to }), entry);
      }
      return;
    }
    if (typeof change.symbol !== 'string') {
      const from = locatorKey(change.from);
      const to = locatorKey(change.to);
      const entry = births.get(from) ?? {
        birth: change.symbol.born,
        left: step,
        owner: ownerOf(change.to),
      };
      births.delete(from);
      births.set(to, entry);
      // The newborn takes the locator: whatever symbol held it there was
      // replaced, and its id does not follow later steps from here.
      displace(to);
      // Members born with a container renamed in the same entry move with
      // it, keep the locators they were born at, and take their new
      // locators the same way.
      for (const [key, born] of [...births]) {
        if (key === to) continue;
        const inside = carried(parseLocator(key), change.from, change.to);
        if (inside === null) continue;
        births.delete(key);
        births.set(locatorKey(inside), born);
        displace(locatorKey(inside));
      }
      // So do existing symbols an earlier step of the entry put into it:
      // the container is new, so a claimed locator inside it was put there
      // in this entry. A locator nobody claimed belongs to whatever held the
      // name before, and stays.
      for (const id of current.keys()) {
        rewrite(id, (l) => {
          const inside = carried(l, change.from, change.to);
          return inside !== null && declaredTo.get(locatorKey(l)) === id
            ? { to: inside, claim: false }
            : null;
        });
      }
      return;
    }
    const target = change.symbol;
    const fromKey = locatorKey(change.from);
    const held = current.get(target) ?? [];
    if (!held.some((l) => locatorKey(l) === fromKey)) {
      unresolved.push(change);
      return;
    }
    // A rename in place renames every declaration of a merged symbol: an
    // interface declared in two files, its module augmentation, a function
    // and the namespace merged with it. Each keeps its own file, enclosing
    // declarations and kind. A move renames the one declaration it names.
    const inPlace =
      change.from.path === change.to.path &&
      change.from.kind === change.to.kind &&
      change.from.container.join('\0') === change.to.container.join('\0');
    const renames = new Map<string, { from: Locator; to: Locator }>();
    for (const l of held) {
      if (locatorKey(l) === fromKey) {
        renames.set(fromKey, { from: l, to: change.to });
      } else if (inPlace && l.name === change.from.name) {
        renames.set(locatorKey(l), {
          from: l,
          to: { ...l, name: change.to.name },
        });
      }
    }
    for (const id of current.keys()) {
      const member = within(id, target);
      rewrite(id, (l) => {
        const own = id === target ? renames.get(locatorKey(l)) : undefined;
        if (own !== undefined) return { to: own.to, claim: true };
        if (!member) return null;
        for (const { from, to } of renames.values()) {
          const inside = carried(l, from, to);
          if (inside !== null) return { to: inside, claim: false };
        }
        return null;
      });
    }
    // Members born earlier in this entry in the renamed container, or in one
    // of its members, move with it, as existing members do: by the
    // container they were born in, not by name.
    for (const [key, entry] of [...births]) {
      if (
        entry.owner === null ||
        (entry.owner !== target && !within(entry.owner, target))
      ) {
        continue;
      }
      for (const { from, to } of renames.values()) {
        const inside = carried(parseLocator(key), from, to);
        if (inside === null) continue;
        births.delete(key);
        births.set(locatorKey(inside), entry);
        break;
      }
    }
    declaredOut.push({ id: target, from: change.from, to: change.to });
    // A declaration moved into another container belongs to it from here,
    // so a later rename of that container in the entry carries it along.
    if (
      change.from.path !== change.to.path ||
      change.from.container.join('\0') !== change.to.container.join('\0')
    ) {
      const owner = ownerOf(change.to);
      if (owner === null) parentOf.delete(target);
      else parentOf.set(target, owner);
    }
  });

  // Two symbols carried onto one locator that no step named, such as A.x
  // and the old B.x after A is renamed onto a deleted B: the member of the
  // container that holds the enclosing locator now keeps it.
  const holding = new Map<string, string[]>();
  for (const [id, locators] of current) {
    for (const l of locators) {
      const key = locatorKey(l);
      const list = holding.get(key) ?? [];
      list.push(id);
      holding.set(key, list);
    }
  }
  for (const [key, ids] of holding) {
    if (ids.length < 2 || declaredTo.has(key)) continue;
    const l = parseLocator(key);
    if (l.container.length === 0) continue;
    const outer = l.container.slice(0, -1);
    const name = l.container[l.container.length - 1];
    let owner: string | null = null;
    for (const [claimed, id] of declaredTo) {
      const c = parseLocator(claimed);
      if (
        CONTAINERS.has(c.kind) &&
        c.path === l.path &&
        c.name === name &&
        c.container.length === outer.length &&
        c.container.every((part, i) => part === outer[i])
      ) {
        owner = id;
        break;
      }
    }
    if (owner === null) continue;
    const member = ids.find(
      (id) => id === owner || parentOf.get(id) === owner || within(id, owner)
    );
    if (member !== undefined) declaredTo.set(key, member);
  }

  // Where a declaration no step named was born, and when it left there:
  // under the birth locator of the innermost container born in this entry,
  // wherever renames and moves took that container since, with its step, or
  // where it is when no such container holds it.
  const bornAt = (l: Locator): { birth: Locator; left: number } => {
    for (let depth = l.container.length - 1; depth >= 0; depth -= 1) {
      const outer = l.container.slice(0, depth);
      for (const [key, born] of births) {
        const at = parseLocator(key);
        if (
          CONTAINERS.has(at.kind) &&
          at.path === l.path &&
          at.name === l.container[depth] &&
          at.container.length === outer.length &&
          at.container.every((c, i) => c === outer[i])
        ) {
          return {
            birth: {
              path: born.birth.path,
              container: [
                ...born.birth.container,
                born.birth.name,
                ...l.container.slice(depth + 1),
              ],
              name: l.name,
              kind: l.kind,
            },
            left: born.left,
          };
        }
      }
    }
    return { birth: l, left: Infinity };
  };
  return {
    current,
    origins,
    declaredTo,
    births,
    declaredOut,
    unresolved,
    bornAt,
  };
}

/**
 * Each id's locators after an entry's declared changes, before analysis:
 * where renames and moves put them, without the locators newborns took.
 */
export function declaredLocators(
  previous: IdentityMap,
  declared: readonly DeclaredChange[]
): ReadonlyMap<string, readonly Locator[]> {
  return applyDeclared(previous, declared).current;
}

/**
 * Where an entry's declared changes put each locator of the symbols the map
 * holds, by the locator's key before the entry: only locators that moved.
 * `displaced` holds the keys, before the entry, of locators a newborn or a
 * moved file took. A model applies both to the declarations it holds for
 * files that do not analyze, so those follow a declared rename or move too,
 * and one that was replaced is dropped.
 */
export function relocations(
  previous: IdentityMap,
  declared: readonly DeclaredChange[]
): { moved: Map<string, Locator>; displaced: Set<string> } {
  const { current, origins } = applyDeclared(previous, declared);
  const moved = new Map<string, Locator>();
  const displaced = new Set<string>();
  for (const [id, symbol] of previous.symbols) {
    const now = current.get(id) ?? [];
    const from = origins.get(id) ?? [];
    now.forEach((to, i) => {
      const l = symbol.locators[from[i]];
      if (l !== undefined && locatorKey(to) !== locatorKey(l)) {
        moved.set(locatorKey(l), to);
      }
    });
    const kept = new Set(from);
    symbol.locators.forEach((l, i) => {
      if (!kept.has(i)) displaced.add(locatorKey(l));
    });
  }
  return { moved, displaced };
}

/**
 * The identity map after an entry, from the map before it, the symbols the
 * entry's result holds and the identity changes it declares, in step order.
 * Rules, in order:
 *
 * 1. Start from the map before the entry.
 * 2. Apply declared changes. They decide which id a locator carries.
 * 3. A locator held before and after keeps its id. A symbol whose locators
 *    now fall in two symbols split: its id ends and each part is new. Two
 *    symbols that merged both end, since nothing says which continues.
 * 4. A symbol whose locators all disappeared ends.
 * 5. An ended id never comes back to another symbol (minting hashes the
 *    entry id).
 * 6. Anything else is new: `symbolId(entry, birth locator)`, where a merged
 *    new symbol takes the first of its birth locators in sorted order.
 * 7. Shapes from files that do not analyze arrive `unverified` with their
 *    last analyzed locators, so they keep their ids under rule 3.
 *
 * An ambiguous locator gets no id; a symbol that falls on one ends, because
 * nothing says which of the two declarations continues it.
 */
export function nextIdentity(
  previous: IdentityMap,
  shapes: readonly SymbolShape[],
  declared: readonly DeclaredChange[],
  at: IdentityPosition
): { readonly map: IdentityMap; readonly change: IdentityChange } {
  const { current, declaredTo, births, declaredOut, unresolved, bornAt } =
    applyDeclared(previous, declared);

  // Which id each locator carries now. A declared change wins over an id
  // that merely held the locator before.
  const claims = new Map<string, string>();
  for (const [id, locators] of current) {
    if (!previous.symbols.has(id)) continue;
    for (const l of locators) claims.set(locatorKey(l), id);
  }
  for (const [key, id] of declaredTo)
    if (previous.symbols.has(id)) claims.set(key, id);
  // A locator an entry declares a newborn at is the newborn's, whatever
  // held it before: a symbol deleted there ends.
  for (const key of births.keys()) {
    if (!declaredTo.has(key)) claims.delete(key);
  }

  // Where each id's locators land among the shapes.
  const landing = new Map<string, Set<number>>();
  shapes.forEach((shape, index) => {
    for (const l of shape.locators) {
      const id = claims.get(locatorKey(l));
      if (id === undefined) continue;
      const set = landing.get(id) ?? new Set<number>();
      set.add(index);
      landing.set(id, set);
    }
  });

  const chosen: (string | null)[] = shapes.map(() => null);
  const assigned = new Map<string, number>();
  const endReason = new Map<string, EndReason>();
  // Declared changes first: the shape holding a declared target takes it.
  shapes.forEach((shape, index) => {
    if (shape.ambiguous) return;
    for (const l of shape.locators) {
      const key = locatorKey(l);
      const id = declaredTo.get(key);
      if (id !== undefined && claims.get(key) === id && !assigned.has(id)) {
        chosen[index] = id;
        assigned.set(id, index);
        return;
      }
    }
  });
  // Rule 3 for everything else.
  shapes.forEach((shape, index) => {
    if (chosen[index] !== null) return;
    const ids = new Set<string>();
    for (const l of shape.locators) {
      const id = claims.get(locatorKey(l));
      if (id !== undefined && !assigned.has(id)) ids.add(id);
    }
    if (shape.ambiguous) {
      for (const id of ids) endReason.set(id, 'ambiguous');
      return;
    }
    if (ids.size === 1) {
      const id = [...ids][0];
      if ((landing.get(id)?.size ?? 0) === 1) {
        chosen[index] = id;
        assigned.set(id, index);
      } else {
        endReason.set(id, 'split');
      }
    } else if (ids.size > 1) {
      for (const id of ids) endReason.set(id, 'merged');
    }
  });

  // Rule 6: mint the rest from their birth locators. Two symbols born at
  // one locator in this entry, one renamed away before the other was
  // written, take ordinals in the order they left it.
  const symbols = new Map<string, IdentifiedSymbol>();
  const born: { id: string; locator: Locator }[] = [];
  let kept = 0;
  // Only an explicit revert can revive an ended id. It must restore
  // the same group of locators and cannot displace a live symbol.
  const revived = new Map<string, IdentifiedSymbol>();
  for (const change of declared) {
    if (change.kind !== 'restore') continue;
    for (const symbol of change.symbols) {
      const locators = current.get(symbol.id) ?? [];
      revived.set(
        JSON.stringify([...locators].sort(byLocator).map(locatorKey)),
        symbol
      );
    }
  }
  const fresh: { index: number; birth: Locator; left: number }[] = [];
  shapes.forEach((shape, index) => {
    if (shape.ambiguous) return;
    const id = chosen[index];
    if (id !== null) {
      const before = previous.symbols.get(id) as IdentifiedSymbol;
      symbols.set(id, {
        id,
        locators: shape.locators,
        born: before.born,
        unverified: shape.unverified,
      });
      kept += 1;
      return;
    }
    if (revived.size > 0) {
      const prior = revived.get(JSON.stringify(shape.locators.map(locatorKey)));
      if (prior !== undefined && !previous.symbols.has(prior.id)) {
        symbols.set(prior.id, {
          ...prior,
          locators: shape.locators,
          unverified: shape.unverified,
        });
        return;
      }
    }
    const origins = shape.locators
      .map((l) => births.get(locatorKey(l)) ?? bornAt(l))
      .sort(byOrigin);
    const first = origins[0];
    if (first !== undefined) fresh.push({ index, ...first });
  });
  const ordinals = new Map<string, number>();
  fresh
    .sort((a, b) => {
      const order = byOrigin(a, b);
      return order !== 0
        ? order
        : byLocator(shapes[a.index]?.locators[0], shapes[b.index]?.locators[0]);
    })
    .forEach(({ index, birth }) => {
      const key = locatorKey(birth);
      const ordinal = ordinals.get(key) ?? 0;
      ordinals.set(key, ordinal + 1);
      const minted = symbolId(at.entry, birth, ordinal);
      if (symbols.has(minted)) {
        throw new Error(`two symbols would take the id ${minted}`);
      }
      const shape = shapes[index];
      symbols.set(minted, {
        id: minted,
        locators: shape.locators,
        born: { seq: at.seq, entry: at.entry, locator: birth },
        unverified: shape.unverified,
      });
      born.push({ id: minted, locator: birth });
    });

  const ended: IdentityChange['ended'][number][] = [];
  for (const [id, before] of previous.symbols) {
    if (symbols.has(id)) continue;
    ended.push({
      id,
      locators: before.locators,
      reason: endReason.get(id) ?? 'removed',
    });
  }
  const byLocatorMap = new Map<string, string>();
  for (const symbol of symbols.values()) {
    for (const l of symbol.locators) byLocatorMap.set(locatorKey(l), symbol.id);
  }
  return {
    map: { at, symbols, byLocator: byLocatorMap },
    change: {
      at,
      born,
      ended,
      declared: declaredOut,
      unresolved,
      kept,
    },
  };
}
