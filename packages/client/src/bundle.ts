import type { SymbolOp } from '@thaddeus.run/graph';
import type { Op } from '@thaddeus.run/log';
import type { Repo } from '@thaddeus.run/platform';
import type { Provenance } from '@thaddeus.run/provenance';
import { type Bundle, encodeBundle } from '@thaddeus.run/server/protocol';
import type { Capability, EncryptedObject } from '@thaddeus.run/store';

// The upload payload for `heads`: every op reachable by walking parents
// (inclusive), in (lamport, id) order, plus the CURRENT ciphertext object and
// served caps for each plaintext_id those ops reference (current — not a
// historical id — because store.get decrypts the current object).
export function bundleFor(
  repo: Repo,
  heads: readonly string[]
): { ops: Op[]; objects: EncryptedObject[]; caps: Capability[] } {
  const all = repo.log.ops();
  const byId = new Map(all.map((o) => [o.id, o]));
  // Validate that every requested head exists locally — a missing head is a
  // caller bug (e.g. passing a server-side head that was never fetched).
  const known = new Set(all.map((o) => o.id));
  for (const h of heads) {
    if (!known.has(h)) throw new TypeError(`unknown head: ${h}`);
  }
  const seen = new Set<string>();
  const stack = [...heads];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const op = byId.get(id);
    if (op !== undefined) {
      stack.push(...op.parents);
    }
  }
  const ops = all
    .filter((o) => seen.has(o.id))
    .sort((x, y) =>
      x.lamport !== y.lamport ? x.lamport - y.lamport : x.id < y.id ? -1 : 1
    );
  const objects: EncryptedObject[] = [];
  const caps: Capability[] = [];
  const pids = new Set<string>();
  for (const op of ops) {
    const pid = op.payload?.plaintext_id;
    if (pid === undefined || pids.has(pid)) {
      continue;
    }
    pids.add(pid);
    const current = repo.store.current(pid);
    if (current !== undefined) {
      objects.push(current);
      caps.push(...repo.store.caps(pid));
    }
  }
  return { ops, objects, caps };
}

// One indivisible piece of a push: an op with the object, caps and "why"
// records that belong to it, or a lone symbol op or why record. `bytes` is
// the size of the piece encoded as its own bundle, which slightly overstates
// its share of a larger request, so batches packed by it stay under a limit.
export interface PushUnit {
  readonly label: string;
  readonly ops: readonly Op[];
  readonly objects: readonly EncryptedObject[];
  readonly caps: readonly Capability[];
  readonly prov: readonly Provenance[];
  readonly symops: readonly SymbolOp[];
  readonly bytes: number;
}

// Splits a push into units in upload order. Ops keep their (lamport, id)
// order so a parent never arrives after its child; each object travels with
// the first op that references it. Why records and symbol ops whose op is not
// in the push go last.
export function pushUnits(
  bundle: { ops: Op[]; objects: EncryptedObject[]; caps: Capability[] },
  provenance: readonly Provenance[],
  symops: readonly SymbolOp[]
): PushUnit[] {
  const objectByPid = new Map(bundle.objects.map((o) => [o.plaintext_id, o]));
  const capsByPid = new Map<string, Capability[]>();
  for (const cap of bundle.caps) {
    const list = capsByPid.get(cap.object) ?? [];
    list.push(cap);
    capsByPid.set(cap.object, list);
  }
  const opIds = new Set(bundle.ops.map((op) => op.id));
  const provByOp = new Map<string, Provenance[]>();
  const looseProv: Provenance[] = [];
  for (const p of provenance) {
    if (!opIds.has(p.op)) {
      looseProv.push(p);
      continue;
    }
    const list = provByOp.get(p.op) ?? [];
    list.push(p);
    provByOp.set(p.op, list);
  }
  const units: PushUnit[] = [];
  const sentPids = new Set<string>();
  for (const op of bundle.ops) {
    const pid = op.payload?.plaintext_id;
    const object =
      pid === undefined || sentPids.has(pid) ? undefined : objectByPid.get(pid);
    if (pid !== undefined) sentPids.add(pid);
    units.push(
      unit(op.path, {
        ops: [op],
        objects: object === undefined ? [] : [object],
        caps:
          object === undefined
            ? []
            : (capsByPid.get(object.plaintext_id) ?? []),
        prov: provByOp.get(op.id) ?? [],
      })
    );
  }
  for (const p of looseProv) {
    units.push(unit(`the why record for ${p.op}`, { prov: [p] }));
  }
  for (const s of symops) {
    units.push(unit(`the symbol change ${s.id}`, { symops: [s] }));
  }
  return units;
}

// The wire body for a run of units, in the shape `POST /push` takes.
export function encodeUnits(units: readonly PushUnit[]): Bundle {
  return encodeBundle(
    units.flatMap((u) => u.ops),
    units.flatMap((u) => u.objects),
    units.flatMap((u) => u.caps),
    units.flatMap((u) => u.prov),
    [],
    units.flatMap((u) => u.symops)
  );
}

const encoder = new TextEncoder();

// Builds a unit and measures its encoded size.
function unit(
  label: string,
  parts: Partial<Omit<PushUnit, 'label' | 'bytes'>>
): PushUnit {
  const draft = {
    label,
    ops: parts.ops ?? [],
    objects: parts.objects ?? [],
    caps: parts.caps ?? [],
    prov: parts.prov ?? [],
    symops: parts.symops ?? [],
    bytes: 0,
  };
  const bytes = encoder.encode(JSON.stringify(encodeUnits([draft]))).length;
  return { ...draft, bytes };
}
