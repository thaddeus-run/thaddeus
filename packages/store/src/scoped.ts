import {
  type Backend,
  type ConditionalBackend,
  hasConditionalWrites,
} from './backend';
import { type DelegationBudgetBackend, hasDelegationBudget } from './budget';

// Namespace a backend so one store can hold many scopes: every key is prefixed
// on the way in and stripped on the way out; list() queries within the scope.
// Conditional writes and budget accounting pass through when the backend has
// them, so capability checks answer the same for the scope as for the backend.
export function scoped(backend: Backend, prefix: string): Backend {
  const putIfAbsent = backend.putIfAbsent?.bind(backend);
  const stripSnapshot = <T extends { readonly delegationKey: string }>(
    snapshot: T
  ): T =>
    snapshot.delegationKey.startsWith(prefix)
      ? {
          ...snapshot,
          delegationKey: snapshot.delegationKey.slice(prefix.length),
        }
      : snapshot;
  return {
    put: (key, bytes) => backend.put(prefix + key, bytes),
    ...(putIfAbsent === undefined
      ? {}
      : {
          putIfAbsent: (key: string, bytes: Uint8Array) =>
            putIfAbsent(prefix + key, bytes),
        }),
    ...(hasConditionalWrites(backend)
      ? ({
          conditionalWrites: backend.conditionalWrites,
          getVersioned: (key) => backend.getVersioned(prefix + key),
          putIf: (key, bytes, expected) =>
            backend.putIf(prefix + key, bytes, expected),
        } satisfies ConditionalBackend)
      : {}),
    ...(hasDelegationBudget(backend)
      ? ({
          budgetCoordination: backend.budgetCoordination,
          activateGrant: (key, id, seq) =>
            backend.activateGrant(prefix + key, id, seq),
          readBudgetAuthority: (key) =>
            backend.readBudgetAuthority(prefix + key),
          consumeBudget: async (input) => {
            const res = await backend.consumeBudget({
              ...input,
              delegationKey: prefix + input.delegationKey,
            });
            return res.status === 'rejected'
              ? {
                  ...res,
                  snapshot:
                    res.snapshot === null ? null : stripSnapshot(res.snapshot),
                }
              : { ...res, snapshot: stripSnapshot(res.snapshot) };
          },
          releaseBudget: async (input) => {
            const res = await backend.releaseBudget({
              ...input,
              delegationKey: prefix + input.delegationKey,
            });
            return res.status === 'rejected'
              ? res
              : { ...res, snapshot: stripSnapshot(res.snapshot) };
          },
          revokeBudget: async (input) => {
            const res = await backend.revokeBudget({
              ...input,
              delegationKey: prefix + input.delegationKey,
            });
            return res.status === 'rejected'
              ? res
              : { ...res, snapshot: stripSnapshot(res.snapshot) };
          },
          readBudget: async (input) => {
            const report = await backend.readBudget({
              ...input,
              delegationKey: prefix + input.delegationKey,
            });
            return {
              ...report,
              snapshot: stripSnapshot(report.snapshot),
            };
          },
          seedLegacyBudget: (input) =>
            backend.seedLegacyBudget({
              ...input,
              delegationKey: prefix + input.delegationKey,
            }),
          ...(backend.recordBudgetAudit === undefined
            ? {}
            : {
                recordBudgetAudit: (input) =>
                  backend.recordBudgetAudit!({
                    ...input,
                    delegationKey: prefix + input.delegationKey,
                  }),
              }),
        } satisfies DelegationBudgetBackend)
      : {}),
    get: (key) => backend.get(prefix + key),
    delete: (key) => backend.delete(prefix + key),
    openScan: async (p) => {
      const scan = await backend.openScan(prefix + p);
      return {
        read: async (maxEntries: number) => {
          const page = await scan.read(maxEntries);
          return {
            keys: page.keys.map((key) => key.slice(prefix.length)),
            done: page.done,
          };
        },
        close: () => scan.close(),
      };
    },
    list: async (p) =>
      (await backend.list(prefix + p)).map((k) => k.slice(prefix.length)),
  };
}
