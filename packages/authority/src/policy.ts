import { assertDid, byCodeUnit } from './codec';
import { AuthorityError } from './errors';
import { type HolderKey, POLICY_DOMAIN, type Proof, proveBody } from './proof';
import {
  canonicalRoles,
  canonicalTeams,
  effectiveMembers,
  type GrantLimit,
  type RoleGrant,
  type Team,
} from './roles';
import {
  assertKind,
  assertName,
  assertPattern,
  assertTenant,
  canonicalExcept,
  canonicalGrants,
  type Grant,
  type PrincipalKind,
} from './scope';

// One identity's standing authority in a tenant. Credentials are cut from it
// and never exceed it, and every use is checked against the current version.
export interface PolicyMember {
  readonly subject: string;
  readonly kind: PrincipalKind;
  readonly grants: readonly Grant[];
  readonly roles?: readonly RoleGrant[];
}

// What a landing on one view needs besides an integrate authorization:
// approvals from `approvals` distinct principals other than the one landing,
// and a passing result for every check named in `checks`. Each must be
// recorded for the exact candidate, on the exact base, under the policy
// version the landing is checked against.
export interface LandingRule {
  readonly repo: string;
  readonly view: string;
  readonly approvals: number;
  readonly checks: readonly string[];
  // Adds a risk-dependent requirement above the view's minimum. Sensitive
  // paths and declaration names need one of the listed human reviewers.
  readonly semanticReview?: {
    readonly paths: readonly string[];
    readonly symbols: readonly string[];
    readonly reviewers: readonly string[];
  };
  // A candidate outside these paths or past the limit needs a separate
  // human approval. The view's approvals and checks always apply.
  readonly automation?: {
    readonly paths: readonly string[];
    readonly except?: readonly string[];
    readonly maxAttempts: number;
  };
}

/** The strongest finding in the exact base-to-checkpoint diff. */
export type ReviewFinding =
  | { readonly classification: 'formatting' | 'comment-only' | 'generated' }
  | {
      readonly classification: 'logical';
      readonly reason: 'sensitive_path' | 'sensitive_symbol' | 'ordinary';
    }
  | { readonly classification: 'uncertain'; readonly reason: 'resolution' }
  | {
      readonly classification: 'unavailable';
      readonly reason:
        | 'syntax'
        | 'encoding'
        | 'too-large'
        | 'bounds'
        | 'excluded'
        | 'unsupported'
        | 'analyzer'
        | 'read_scope'
        | 'authorship'
        | 'missing'
        | 'policy_changed';
    };

export type ReviewAssessment = ReviewFinding & {
  readonly classifier: 1;
  readonly analyzer: {
    readonly family: string;
    readonly version: string;
  } | null;
  readonly path: string | null;
  readonly policyVersion: number;
};

export type ReviewRequirement = ReviewAssessment & {
  readonly requirement: 'auto' | 'approval' | 'human';
  readonly reviewers: readonly string[];
};

// Authorship stays internal. Only eligible reviewers appear in the queue.
export interface ReviewContext {
  readonly assessment?: ReviewAssessment;
  // Null means the checkpoint predates author tracking.
  readonly authors: readonly string[] | null;
}

// Only a service assessment under this policy may clear the semantic gate.
// In particular, legacy proposals and direct authority calls need a human.
export function reviewRequirement(
  policy: TenantPolicy,
  rule: LandingRule | undefined,
  context?: ReviewContext
): ReviewRequirement | undefined {
  if (rule?.semanticReview === undefined) return;
  const authors = context?.authors;
  const assessment = authors === null ? undefined : context?.assessment;
  const finding: ReviewAssessment =
    assessment?.policyVersion === policy.version && assessment.classifier === 1
      ? assessment
      : {
          policyVersion: policy.version,
          classifier: 1,
          analyzer: null,
          path: null,
          classification: 'unavailable',
          reason:
            authors === null
              ? 'authorship'
              : assessment === undefined
                ? 'missing'
                : 'policy_changed',
        };
  const requirement =
    finding.classification === 'comment-only' ||
    finding.classification === 'formatting' ||
    finding.classification === 'generated'
      ? 'auto'
      : finding.classification === 'logical' && finding.reason === 'ordinary'
        ? 'approval'
        : 'human';
  return {
    ...finding,
    requirement,
    reviewers:
      requirement === 'human' && authors !== null
        ? rule.semanticReview.reviewers.filter(
            (did) => authors?.includes(did) !== true
          )
        : [],
  };
}

// What a tenant admin edits: who administers the tenant and who holds what.
export interface PolicyBody {
  readonly admins: readonly string[];
  readonly members: readonly PolicyMember[];
  readonly teams?: readonly Team[];
  // The rules for landing on particular views. Absent when there are none,
  // so a policy without rules signs and encodes as it did before rules
  // existed.
  readonly landing?: readonly LandingRule[];
}

export const MAX_LANDING_RULES = 1024;
export const MAX_REQUIRED_APPROVALS = 64;
export const MAX_REQUIRED_CHECKS = 64;
// The most evidence ids one landing may cite.
export const MAX_EVIDENCE = 64;

// One version of a tenant's policy as the authority stores it. Versions start
// at 0 and each change names the version it replaces, so two admins editing
// at once cannot both win.
export interface TenantPolicy extends PolicyBody {
  readonly tenant: string;
  readonly version: number;
  readonly changedBy: string | null;
  readonly changedAt: number;
  // Computed at publication, never supplied by the administrator.
  readonly limits?: readonly GrantLimit[];
}

// `service` is the DID of the service asked, as in an issue request.
export interface PolicyChange {
  readonly service: string;
  readonly tenant: string;
  readonly admin: string;
  readonly expectedVersion: number;
  readonly policy: PolicyBody;
}

/** Validates a policy body and returns it in canonical order. */
export function canonicalPolicyBody(body: PolicyBody): PolicyBody {
  if (body === null || typeof body !== 'object') {
    throw new AuthorityError('malformed', 'a policy must be an object');
  }
  if (!Array.isArray(body.admins) || body.admins.length === 0) {
    throw new AuthorityError('malformed', 'a policy needs at least one admin');
  }
  for (const admin of body.admins) assertDid('admin', admin);
  if (!Array.isArray(body.members)) {
    throw new AuthorityError('malformed', 'policy members must be an array');
  }
  const seen = new Set<string>();
  const members = body.members.map((member): PolicyMember => {
    if (member === null || typeof member !== 'object') {
      throw new AuthorityError('malformed', 'each member must be an object');
    }
    assertDid('member subject', member.subject);
    assertKind(member.kind);
    if (seen.has(member.subject)) {
      throw new AuthorityError(
        'malformed',
        `${member.subject} appears twice in the policy`
      );
    }
    seen.add(member.subject);
    const roles =
      member.roles === undefined ? [] : canonicalRoles(member.roles);
    return {
      subject: member.subject,
      kind: member.kind,
      grants: canonicalGrants(member.grants),
      ...(roles.length === 0 ? {} : { roles }),
    };
  });
  const teams =
    body.teams === undefined ? [] : canonicalTeams(body.teams, seen);
  const landing = canonicalLandingRules(body.landing);
  return {
    admins: [...new Set(body.admins)].sort(byCodeUnit),
    members: members.sort((a, b) => byCodeUnit(a.subject, b.subject)),
    ...(teams.length === 0 ? {} : { teams }),
    ...(landing.length === 0 ? {} : { landing }),
  };
}

/** Throws unless `name` is a usable check name. */
export function assertCheckName(name: unknown): asserts name is string {
  try {
    assertName('check name', name);
  } catch {
    throw new AuthorityError(
      'malformed',
      'a check name must be 1-256 characters with no control characters'
    );
  }
}

// A policy names sensitive declarations by name on either side of an edit.
// Requiring a nonempty reviewer list keeps malformed rules from opening access.
function canonicalReview(
  value: unknown
): NonNullable<LandingRule['semanticReview']> {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('paths' in value) ||
    !('symbols' in value) ||
    !('reviewers' in value)
  )
    throw new AuthorityError(
      'malformed',
      'semantic review needs paths, symbols and reviewers'
    );
  const { paths, symbols, reviewers } = value;
  if (
    !Array.isArray(paths) ||
    paths.length > 10_000 ||
    !Array.isArray(symbols) ||
    symbols.length > 200 ||
    !Array.isArray(reviewers) ||
    reviewers.length === 0 ||
    reviewers.length > MAX_REQUIRED_APPROVALS
  )
    throw new AuthorityError(
      'malformed',
      'semantic review needs up to 10000 paths, 200 symbols and 1-64 reviewers'
    );
  for (const path of paths) assertPattern(path);
  for (const symbol of symbols) assertName('sensitive symbol', symbol);
  for (const reviewer of reviewers) assertDid('reviewer', reviewer);
  const unique = (names: string[]) => [...new Set(names)].sort(byCodeUnit);
  return {
    paths: unique(paths),
    symbols: unique(symbols),
    reviewers: unique(reviewers),
  };
}

// Automation is an independent allowlist. A semantic finding cannot widen it.
function canonicalAutomation(
  value: unknown
): NonNullable<LandingRule['automation']> {
  if (value === null || typeof value !== 'object')
    throw new AuthorityError('malformed', 'automation must be an object');
  const { paths, except, maxAttempts } = value as Record<string, unknown>;
  if (!Array.isArray(paths) || paths.length > 10_000)
    throw new AuthorityError(
      'malformed',
      'automation needs a list of at most 10000 path patterns'
    );
  for (const pattern of paths) assertPattern(pattern);
  if (
    typeof maxAttempts !== 'number' ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 0 ||
    maxAttempts > 64
  )
    throw new AuthorityError(
      'malformed',
      'automation allows 0 to 64 attempts per base'
    );
  const excluded = canonicalExcept(except);
  return {
    paths: [...new Set(paths as string[])].sort(byCodeUnit),
    ...(excluded.length > 0 ? { except: excluded } : {}),
    maxAttempts,
  };
}

// Validates landing rules and returns them sorted by repository and view,
// one rule per view.
function canonicalLandingRules(rules: unknown): LandingRule[] {
  if (rules === undefined) return [];
  if (!Array.isArray(rules) || rules.length > MAX_LANDING_RULES) {
    throw new AuthorityError(
      'malformed',
      `landing must be an array of at most ${MAX_LANDING_RULES} rules`
    );
  }
  const seen = new Set<string>();
  const canonical = rules.map((rule: unknown): LandingRule => {
    if (rule === null || typeof rule !== 'object') {
      throw new AuthorityError('malformed', 'each landing rule is an object');
    }
    const { repo, view, approvals, checks, automation, semanticReview } =
      rule as Record<string, unknown>;
    assertName('landing rule repo', repo);
    assertName('landing rule view', view);
    const key = JSON.stringify([repo, view]);
    if (seen.has(key)) {
      throw new AuthorityError(
        'malformed',
        `${repo} ${view} has more than one landing rule`
      );
    }
    seen.add(key);
    if (
      !Number.isSafeInteger(approvals) ||
      (approvals as number) < 0 ||
      (approvals as number) > MAX_REQUIRED_APPROVALS
    ) {
      throw new AuthorityError(
        'malformed',
        `a landing rule needs 0 to ${MAX_REQUIRED_APPROVALS} approvals`
      );
    }
    if (!Array.isArray(checks) || checks.length > MAX_REQUIRED_CHECKS) {
      throw new AuthorityError(
        'malformed',
        `a landing rule names at most ${MAX_REQUIRED_CHECKS} checks`
      );
    }
    for (const name of checks) assertCheckName(name);
    const names = [...new Set(checks as string[])].sort(byCodeUnit);
    // Each approval and each check takes one cited id, so a rule that needs
    // more than a landing may cite could never be met.
    const needed = Math.max(
      approvals as number,
      automation === undefined && semanticReview === undefined ? 0 : 1
    );
    if (needed + names.length > MAX_EVIDENCE) {
      throw new AuthorityError(
        'malformed',
        `a landing rule may need at most ${MAX_EVIDENCE} approvals and checks together`
      );
    }
    return {
      repo,
      view,
      approvals: approvals as number,
      checks: names,
      ...(semanticReview === undefined
        ? {}
        : { semanticReview: canonicalReview(semanticReview) }),
      ...(automation === undefined
        ? {}
        : { automation: canonicalAutomation(automation) }),
    };
  });
  return canonical.sort((a, b) =>
    a.repo === b.repo ? byCodeUnit(a.view, b.view) : byCodeUnit(a.repo, b.repo)
  );
}

/** The rule for landing on `view` of `repo`, or undefined when it has none. */
export function landingRule(
  policy: PolicyBody,
  repo: string,
  view: string
): LandingRule | undefined {
  return policy.landing?.find(
    (rule) => rule.repo === repo && rule.view === view
  );
}

export function policyChangeBody(change: PolicyChange): unknown {
  assertTenant(change.tenant);
  return [
    change.service,
    change.tenant,
    change.admin,
    change.expectedVersion,
    canonicalPolicyBody(change.policy),
  ];
}

/** An admin signs a policy change against the version it read. */
export function proveChangePolicy(
  admin: HolderKey,
  change: PolicyChange,
  options?: { readonly now?: number; readonly nonce?: string }
): Proof {
  return proveBody(admin, POLICY_DOMAIN, policyChangeBody(change), options);
}

// Authority only calls this with immutable policy versions. Resolve team
// membership once per version, including when a peer loads it from storage.
const resolved = new WeakMap<TenantPolicy, Map<string, PolicyMember>>();

/** The member entry for `subject`, or undefined when it holds nothing. */
export function memberOf(
  policy: TenantPolicy,
  subject: string
): PolicyMember | undefined {
  let members = resolved.get(policy);
  if (members === undefined) {
    members = new Map(effectiveMembers(policy).map((m) => [m.subject, m]));
    resolved.set(policy, members);
  }
  return members.get(subject);
}
