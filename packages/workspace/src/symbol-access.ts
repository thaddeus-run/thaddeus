import {
  type Authorization,
  reaches,
  type SymbolScope,
} from '@thaddeus.run/authority';
import type { AnalyzerVersion, SemanticModel } from '@thaddeus.run/graph';

import { WorkspaceError } from './errors';
import type { TransactionRecord, TransactionStep } from './transaction';

export interface SymbolAccess {
  readonly scope: SymbolScope;
  allowsPath(path: string): boolean;
  allows(path: string, id: string): boolean;
}

// Do not disclose a hidden declaration, caller, or path in a refusal.
export function denied(): never {
  throw new WorkspaceError(
    'scope_denied',
    'the symbol or a path it affects is outside this grant'
  );
}

export function symbolAccess(
  authorization: Authorization,
  within: (path: string) => boolean
): SymbolAccess | undefined {
  const scope = authorization.symbols;
  if (scope === undefined) return undefined;
  return {
    scope,
    allowsPath: (path) =>
      within(path) && reaches(authorization.paths, authorization.except, path),
    allows: (path, id) => within(path) && authorization.allowsSymbol(path, id),
  };
}

export function checkAnalyzer(
  scope: SymbolScope,
  analyzer: AnalyzerVersion
): void {
  if (scope.family !== analyzer.family || scope.version !== analyzer.version)
    throw new WorkspaceError(
      'stale_precondition',
      'the grant names a different analyzer'
    );
}

// Resolve on the full service model. A path-filtered projection can give a
// merged declaration a different id or hide the reason it is ambiguous.
export function resolvedSymbols(
  model: SemanticModel,
  access: SymbolAccess
): SymbolAccess {
  checkAnalyzer(access.scope, model.analyzer);
  const ids = access.scope.ids.filter((id) => {
    const symbol = model.identity.symbols.get(id);
    return (
      symbol !== undefined &&
      !symbol.unverified &&
      symbol.locators.every(
        (l) =>
          access.allowsPath(l.path) &&
          model.structure.files.get(l.path)?.status === 'analyzed'
      )
    );
  });
  return {
    scope: { ...access.scope, ids },
    allowsPath: access.allowsPath,
    allows: (path, id) => ids.includes(id) && access.allowsPath(path),
  };
}

// File steps, generated replacements and birth locators have no stable
// target at the entry's base. They require a separate file authorization.
export function checkSteps(
  access: SymbolAccess,
  steps: readonly (TransactionStep | TransactionRecord['steps'][number])[]
): void {
  for (const step of steps) {
    if (
      (step.kind !== 'rename-symbol' && step.kind !== 'edit-function') ||
      typeof step.target !== 'string' ||
      !access.allows(step.expect.locator.path, step.target) ||
      (step.kind === 'rename-symbol' && (step.generated?.length ?? 0) > 0)
    )
      denied();
    if ('changes' in step) {
      for (const change of step.changes)
        if (!access.allows(change.path, step.target)) denied();
    }
  }
}

export function checkRecord(
  access: SymbolAccess,
  record: TransactionRecord
): void {
  checkAnalyzer(access.scope, record.analyzer);
  checkSteps(access, record.steps);
  // Older records lack the per-step identity check. Only file grants can
  // authorize those records, or a step that created or retired an id.
  if (record.effects === undefined) denied();
  for (const [id, paths] of record.effects)
    for (const path of paths) if (!access.allows(path, id)) denied();
}
