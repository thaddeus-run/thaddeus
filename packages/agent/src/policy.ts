import type { LandPolicy, LandProposal } from '@thaddeus.run/platform';

import { evaluateDelegationTime } from './delegation';
import type { AgentRegistry } from './registry';

// Charge each contributing delegate once per successful land, even for a batch.
export const SPEND_PER_LAND = 1;

/**
 * Minimal fail-closed path glob matcher: `**` matches everything; `prefix/**`
 * matches any path under `prefix/`; otherwise exact equality. Any `..` segment
 * is rejected so normalized paths can never escape a delegated prefix.
 */
export function matchDelegationGlob(glob: string, path: string): boolean {
  if (path.split('/').includes('..')) {
    return false;
  }
  if (glob === '**') {
    return true;
  }
  if (glob.endsWith('/**')) {
    return path.startsWith(glob.slice(0, -2));
  }
  return glob === path;
}

// Enforcement as a LandPolicy: reject an incoming op whose author is revoked,
// undelegated, outside its validity window, out of path-scope, or over budget.
// Fail-closed (like blockOnConflict). Read-only on the registry meter — the
// caller records spend after a successful land.
//
// For durable, multi-node-safe enforcement over shared storage, use
// `DelegationLedger` instead of the in-memory `AgentRegistry`.
export function delegationPolicy(
  registry: AgentRegistry,
  exempt?: (author: string) => boolean
): LandPolicy {
  return (p: LandProposal) => {
    const nowMs = registry.now();
    // Authorization + validity window + scope: every incoming op must pass.
    for (const op of p.incomingOps) {
      const agent = op.author;
      if (exempt?.(agent) === true) {
        continue;
      }
      if (registry.isRevoked(agent)) {
        return { allow: false, reason: `agent ${agent} is revoked` };
      }
      const d = registry.delegationFor(agent);
      if (d === undefined) {
        return { allow: false, reason: `no delegation for agent ${agent}` };
      }
      const time = evaluateDelegationTime(d, nowMs);
      if (!time.ok) {
        return { allow: false, reason: time.reason };
      }
      if (!d.paths.some((glob) => matchDelegationGlob(glob, op.path))) {
        return {
          allow: false,
          reason: `${op.path} is outside ${agent}'s delegated scope`,
        };
      }
    }
    // Budget: project this landing's op count per agent (exempt authors excluded).
    const countByAgent = new Map<string, number>();
    for (const op of p.incomingOps) {
      if (exempt?.(op.author) === true) {
        continue;
      }
      countByAgent.set(op.author, (countByAgent.get(op.author) ?? 0) + 1);
    }
    for (const [agent, count] of countByAgent) {
      const d = registry.delegationFor(agent);
      if (d === undefined) {
        continue; // unreachable: rejected in the loop above
      }
      const u = registry.usage(agent);
      if (u.changes + count > d.maxChanges) {
        return {
          allow: false,
          reason: `agent ${agent} is over its change budget`,
        };
      }
      const rate = d.maxChangesPerHour;
      if (rate != null && registry.recentChanges(agent) + count > rate) {
        return {
          allow: false,
          reason: `agent ${agent} is over its hourly rate window`,
        };
      }
      // Signed grants can have fractional caps. A whole land must still fit.
      if (u.spend + SPEND_PER_LAND > d.maxSpend) {
        return {
          allow: false,
          reason: `agent ${agent} is over its spend budget`,
        };
      }
    }
    return { allow: true };
  };
}
