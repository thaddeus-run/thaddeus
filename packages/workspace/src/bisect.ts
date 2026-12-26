import type { ServiceHeadRecord } from '@thaddeus.run/authority';

import { WorkspaceError } from './errors';
import type { CheckpointRecord, WorkspaceActor } from './records';

export interface Trial {
  readonly point: string;
  readonly command: string;
  readonly outcome: 'good' | 'bad' | 'skip';
  readonly result: string;
}

export interface Observation extends Trial {
  readonly actor: WorkspaceActor;
  readonly at: number;
}

export interface BisectPoint {
  readonly id: string;
  readonly revision: string;
  readonly parents: readonly string[];
  readonly source:
    | { readonly version: number }
    | { readonly checkpoint: string };
  readonly trial: Observation | null;
}

export interface SnapshotCursor {
  readonly point: string;
  readonly index: number;
  readonly offset: number;
}

export interface BisectResult {
  readonly run: string;
  readonly points: readonly BisectPoint[];
  readonly next: string | null;
  /** Bad points whose direct parents all passed the same test. */
  readonly introductions: readonly string[];
  /** Pass back as snapshot to read the next page of this same tree. */
  readonly nextFile?: SnapshotCursor | null;
  readonly files?: readonly {
    readonly path: string;
    readonly contentId: string;
    readonly offset: number;
    readonly bytes: Uint8Array;
  }[];
}

// Checkpoints follow the private journal. When the base advances, the
// next checkpoint also inherits the incoming head, even if both sides pass.
export function historyPoints(
  heads: readonly ServiceHeadRecord[],
  checkpoints: readonly CheckpointRecord[]
): BisectPoint[] {
  const points: BisectPoint[] = heads.map((h, index) => ({
    id: h.id,
    revision: h.revision,
    source: { version: h.version },
    parents: index === 0 || h.previous === null ? [] : [h.previous],
    trial: null,
  }));
  for (const [i, cp] of checkpoints.entries()) {
    if (cp.base.version < heads[0].version) continue;
    // Keep an out-of-range parent unknown rather than assuming it passed.
    const prior = checkpoints[i - 1];
    const base = heads[cp.base.version - heads[0].version];
    if (base?.id !== cp.base.head || base.revision !== cp.base.revision)
      throw new WorkspaceError(
        'invalid_record',
        'checkpoint base differs from signed history'
      );
    const parents = prior === undefined ? [] : [prior.id];
    if (prior?.base.head !== base.id) parents.push(base.id);
    points.push({
      id: cp.id,
      revision: cp.revision,
      source: { checkpoint: cp.name },
      parents,
      trial: null,
    });
  }
  return points;
}

// Bisect the widest untested interval. A successful test never rules out
// earlier failures. Skips, missing tests and different commands prove no edge.
export function findings(
  points: readonly BisectPoint[]
): Pick<BisectResult, 'next' | 'introductions'> {
  const seen = new Map(points.map((p) => [p.id, p.trial]));
  const introductions: string[] = [];
  let next: string | null = null;
  let widest = 0;
  let start = 0;
  for (const [i, point] of points.entries()) {
    const trial = point.trial;
    if (trial === null) {
      const width = i - start + 1;
      if (width > widest) {
        widest = width;
        next = points[start + Math.floor(width / 2)].id;
      }
      continue;
    }
    start = i + 1;
    if (
      trial.outcome === 'bad' &&
      point.parents.length > 0 &&
      point.parents.every((id) => {
        const parent = seen.get(id);
        return parent?.outcome === 'good' && parent.command === trial.command;
      })
    )
      introductions.push(point.id);
  }
  return { next, introductions };
}
