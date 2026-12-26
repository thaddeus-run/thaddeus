import { byCodeUnit } from './codec';
import { AuthorityError } from './errors';

// Each operation has its own scope. None implies another:
// an `edit` credential cannot read, and an `integrate` credential cannot edit.
export const SCOPES = [
  'read',
  'edit',
  'execute',
  'approve',
  'veto',
  'review', // Existing credentials and workspace calls spell approval this way.
  'integrate',
] as const;
export type Scope = (typeof SCOPES)[number];

// Who a credential is for. Humans hold revocable sessions; agents and the
// service's own workers hold short-lived credentials.
export const PRINCIPAL_KINDS = ['human', 'agent', 'worker'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

// A stable id only has meaning under the analyzer that assigned it.
export interface SymbolScope {
  readonly family: string;
  readonly version: string;
  readonly ids: readonly string[];
}

/** Empty or malformed restrictions must never turn into path grants. */
export function canonicalSymbols(value: unknown): SymbolScope {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('family' in value) ||
    !('version' in value) ||
    !('ids' in value)
  ) {
    throw new AuthorityError('malformed', 'symbols needs an analyzer and ids');
  }
  const { family, version, ids } = value;
  assertName('analyzer family', family);
  assertName('analyzer version', version);
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200) {
    throw new AuthorityError('malformed', 'symbols needs 1-200 stable ids');
  }
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
      throw new AuthorityError(
        'malformed',
        'a symbol id must be 64 hex digits'
      );
    }
    unique.add(id);
  }
  return { family, version, ids: [...unique].sort(byCodeUnit) };
}

// What a policy entry or a credential allows inside one repository.
export interface Grant {
  readonly repo: string;
  readonly scopes: readonly Scope[];
  // Path patterns: `**` (the whole repository), `dir/**` (everything under
  // dir/) or one exact path.
  readonly paths: readonly string[];
  // Patterns left out of `paths`: `dir/**` or one exact path. An exclusion
  // wins over every grant of the same scope in the same repository, so a
  // second grant cannot bring an excluded path back. Absent when the grant
  // leaves nothing out.
  readonly except?: readonly string[];
  // Within those paths, only these symbols. Omitted for file authority.
  readonly symbols?: SymbolScope;
}

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
// Control characters have no place in a repository, view or path name, and
// newlines would blur the boundaries of anything printed or logged.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Throws unless `tenant` is a lowercase slug, the only form used in keys. */
export function assertTenant(tenant: unknown): asserts tenant is string {
  if (typeof tenant !== 'string' || !TENANT_PATTERN.test(tenant)) {
    throw new AuthorityError(
      'malformed',
      'tenant must be 1-63 lowercase letters, digits or dashes'
    );
  }
}

/** Throws unless `value` is a usable repository or view name. */
export function assertName(
  what: string,
  value: unknown
): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    CONTROL.test(value)
  ) {
    throw new AuthorityError(
      'malformed',
      `${what} must be 1-256 characters with no control characters`
    );
  }
}

/** True when `path` is a normalized, relative, POSIX repository path. */
function isPath(path: string): boolean {
  if (path.length === 0 || path.length > 4096 || CONTROL.test(path)) {
    return false;
  }
  if (path.startsWith('/') || path.includes('\\')) return false;
  return path
    .split('/')
    .every(
      (segment) =>
        segment.length > 0 &&
        segment !== '.' &&
        segment !== '..' &&
        !segment.includes('*')
    );
}

/** Throws unless `pattern` is `**`, `dir/**` or an exact repository path. */
export function assertPattern(pattern: unknown): asserts pattern is string {
  if (typeof pattern !== 'string') {
    throw new AuthorityError('malformed', 'a path pattern must be a string');
  }
  if (pattern === '**') return;
  const exact = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern;
  if (!isPath(exact)) {
    throw new AuthorityError(
      'malformed',
      `path pattern ${JSON.stringify(pattern)} must be **, dir/** or a relative path without . or .. segments`
    );
  }
}

/**
 * Validates the patterns a grant or an action leaves out and returns them
 * sorted, each once. `**` is refused: leaving out the whole repository would
 * make a grant that grants nothing.
 */
export function canonicalExcept(except: unknown): string[] {
  if (except === undefined) return [];
  if (!Array.isArray(except)) {
    throw new AuthorityError('malformed', 'except must be an array');
  }
  if (except.length > 10_000) {
    throw new AuthorityError('malformed', 'except names too many patterns');
  }
  for (const pattern of except) {
    assertPattern(pattern);
    if (pattern === '**') {
      throw new AuthorityError(
        'malformed',
        'except cannot leave out the whole repository (**)'
      );
    }
  }
  return [...new Set(except as string[])].sort(byCodeUnit);
}

/** Throws unless `path` is an exact repository path (no wildcard). */
export function assertPath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !isPath(path)) {
    throw new AuthorityError(
      'malformed',
      `path ${JSON.stringify(path)} must be a relative path without . or .. segments`
    );
  }
}

/**
 * Says whether every path `inner` can name is also named by `outer`. Both are
 * validated patterns. `src/**` covers `src/a.ts` and `src/lib/**`, never `src`
 * itself, matching the delegated path scopes the server already enforces.
 */
export function patternCovers(outer: string, inner: string): boolean {
  if (outer === '**') return true;
  if (inner === '**') return false;
  if (outer.endsWith('/**')) {
    const prefix = outer.slice(0, -2);
    const innerBase = inner.endsWith('/**') ? inner.slice(0, -2) : inner;
    return innerBase.startsWith(prefix);
  }
  return outer === inner;
}

// True when some path is named by both patterns. Two patterns either nest or
// share nothing, so they overlap exactly when one covers the other.
function patternsOverlap(a: string, b: string): boolean {
  return patternCovers(a, b) || patternCovers(b, a);
}

/**
 * True when one of `patterns` covers `path` and nothing in `except` touches
 * it. `path` is usually one exact file; anything that is not a path or a
 * pattern is never reached.
 */
export function reaches(
  patterns: readonly string[],
  except: readonly string[],
  path: string
): boolean {
  try {
    assertPattern(path);
  } catch {
    return false;
  }
  return (
    patterns.some((pattern) => patternCovers(pattern, path)) &&
    !except.some((excluded) => patternsOverlap(excluded, path))
  );
}

/** Throws unless `scope` is a recognized scope. */
export function assertScope(scope: unknown): asserts scope is Scope {
  if (!SCOPES.includes(scope as Scope)) {
    throw new AuthorityError(
      'malformed',
      `scope must be one of ${SCOPES.join(', ')}`
    );
  }
}

/** Throws unless `kind` is human, agent or worker. */
export function assertKind(kind: unknown): asserts kind is PrincipalKind {
  if (!PRINCIPAL_KINDS.includes(kind as PrincipalKind)) {
    throw new AuthorityError(
      'malformed',
      `kind must be one of ${PRINCIPAL_KINDS.join(', ')}`
    );
  }
}

/**
 * Validates grants and returns them in one canonical order, so the same
 * authority always encodes to the same bytes when it is signed.
 */
export function canonicalGrants(grants: unknown): Grant[] {
  if (!Array.isArray(grants)) {
    throw new AuthorityError('malformed', 'grants must be an array');
  }
  const canonical = grants.map((grant: unknown): Grant => {
    if (grant === null || typeof grant !== 'object') {
      throw new AuthorityError('malformed', 'each grant must be an object');
    }
    const { repo, scopes, paths, symbols } = grant as Record<string, unknown>;
    assertName('grant repo', repo);
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new AuthorityError('malformed', 'a grant needs at least one scope');
    }
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new AuthorityError(
        'malformed',
        'a grant needs at least one path pattern'
      );
    }
    for (const scope of scopes) assertScope(scope);
    for (const pattern of paths) assertPattern(pattern);
    if (
      symbols !== undefined &&
      (scopes.includes('execute') || scopes.includes('veto'))
    ) {
      throw new AuthorityError(
        'malformed',
        'execution and veto need file authority'
      );
    }
    const left = canonicalExcept((grant as Record<string, unknown>).except);
    return {
      repo,
      scopes: [...new Set(scopes as Scope[])].sort(byCodeUnit),
      paths: [...new Set(paths as string[])].sort(byCodeUnit),
      // Left off when empty, so a grant without exclusions encodes to the
      // bytes it had before exclusions existed.
      ...(left.length === 0 ? {} : { except: left }),
      ...(symbols === undefined ? {} : { symbols: canonicalSymbols(symbols) }),
    };
  });
  return canonical.sort((a, b) =>
    byCodeUnit(JSON.stringify(a), JSON.stringify(b))
  );
}

// The workspace wire protocol still signs approve as review. Treat both
// spellings as one permission, including when collecting exclusions.
function grantsScope(grant: Grant, scope: Scope): boolean {
  return (
    grant.scopes.includes(scope) ||
    (scope === 'approve' && grant.scopes.includes('review')) ||
    (scope === 'review' && grant.scopes.includes('approve'))
  );
}

/**
 * True when the grants allow `scope` in `repo` over all of `pattern` once
 * the patterns in `except` are left out of it. Some grant must name the
 * whole pattern, and every exclusion of that scope and repository that
 * touches the pattern must itself be left out by `except`. An exclusion
 * counts whichever grant it stands in, so it wins over the other grants.
 */
export function grantsCover(
  grants: readonly Grant[],
  repo: string,
  scope: Scope,
  pattern: string,
  except: readonly string[] = [],
  symbols?: SymbolScope
): boolean {
  const mine = grants.filter(
    (grant) => grant.repo === repo && grantsScope(grant, scope)
  );
  // Test each id against grants covering this very path and operation.
  // Never combine a path from one grant with an id from a different one.
  const covering = mine.filter((g) =>
    g.paths.some((outer) => patternCovers(outer, pattern))
  );
  return (
    (covering.some((g) => g.symbols === undefined) ||
      (symbols !== undefined &&
        symbols.ids.every((id) =>
          covering.some(
            (g) =>
              g.symbols?.family === symbols.family &&
              g.symbols.version === symbols.version &&
              g.symbols.ids.includes(id)
          )
        ))) &&
    mine.every((grant) =>
      (grant.except ?? []).every(
        (excluded) =>
          !patternsOverlap(excluded, pattern) ||
          except.some((left) => patternCovers(left, excluded))
      )
    )
  );
}

/** True when everything `inner` grants is also granted by `outer`. */
export function grantsSubsume(
  outer: readonly Grant[],
  inner: readonly Grant[]
): boolean {
  return inner.every((grant) =>
    grant.scopes.every((scope) => {
      // Exclusions win over every inner grant of the scope too, so each of
      // them narrows what this grant asks for.
      const except = inner
        .filter((g) => g.repo === grant.repo && grantsScope(g, scope))
        .flatMap((g) => g.except ?? []);
      return grant.paths.every((pattern) =>
        grantsCover(outer, grant.repo, scope, pattern, except, grant.symbols)
      );
    })
  );
}
