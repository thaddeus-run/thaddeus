import { byCodeUnit } from './codec';
import { AuthorityError } from './errors';
import type { PolicyBody, PolicyMember, TenantPolicy } from './policy';
import {
  assertName,
  canonicalGrants,
  type Grant,
  grantsSubsume,
  type Scope,
} from './scope';

// Repository administration never confers tenant policy authority.
export type Role = 'read' | 'write' | 'maintain' | 'admin';

const scopes: Record<Role, readonly Scope[]> = {
  read: ['read'],
  write: ['read', 'edit'],
  maintain: ['read', 'edit', 'approve', 'integrate'],
  admin: ['read', 'edit', 'approve', 'integrate', 'execute', 'veto'],
};

export interface RoleGrant extends Omit<Grant, 'scopes'> {
  readonly role: Role;
}

export interface Team {
  readonly name: string;
  readonly members: readonly string[];
  readonly roles: readonly RoleGrant[];
}

function expand({ role, ...target }: RoleGrant): Grant {
  return { ...target, scopes: scopes[role] };
}

// Use the grant parser for paths, exclusions and symbol restrictions. Keep
// the name in the signed policy so editing a team never copies its rights
// into the member's explicit grants.
export function canonicalRoles(roles: readonly RoleGrant[]): RoleGrant[] {
  if (!Array.isArray(roles))
    throw new AuthorityError('malformed', 'roles must be an array');
  const unique = new Map<string, RoleGrant>();
  for (const entry of roles) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry.role !== 'string' ||
      !Object.hasOwn(scopes, entry.role)
    )
      throw new AuthorityError('malformed', 'unknown repository role');
    const [{ scopes: _, ...target }] = canonicalGrants([expand(entry)]);
    const normalized = { role: entry.role, ...target };
    unique.set(JSON.stringify(normalized), normalized);
  }
  return [...unique]
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([, entry]) => entry);
}

/** Teams refer only to members declared in this same tenant policy. */
export function canonicalTeams(
  teams: readonly Team[],
  subjects: Set<string>
): Team[] {
  if (!Array.isArray(teams))
    throw new AuthorityError('malformed', 'teams must be an array');
  const names = new Set<string>();
  return teams
    .map((team: Team) => {
      if (
        team === null ||
        typeof team !== 'object' ||
        !Array.isArray(team.members)
      )
        throw new AuthorityError('malformed', 'a team needs a member list');
      assertName('team name', team.name);
      if (names.has(team.name))
        throw new AuthorityError('malformed', 'duplicate team name');
      names.add(team.name);
      for (const did of team.members)
        if (!subjects.has(did))
          throw new AuthorityError('malformed', 'team contains a non-member');
      return {
        name: team.name,
        members: [...new Set(team.members)].sort(byCodeUnit),
        roles: canonicalRoles(team.roles),
      };
    })
    .sort((a, b) => byCodeUnit(a.name, b.name));
}

/** Combine direct and inherited grants within one organization. */
export function effectiveMembers(policy: PolicyBody): readonly PolicyMember[] {
  const inherited = new Map<string, RoleGrant[]>();
  for (const team of policy.teams ?? []) {
    for (const subject of team.members) {
      const roles = inherited.get(subject) ?? [];
      for (const role of team.roles) roles.push(role);
      inherited.set(subject, roles);
    }
  }
  return policy.members.map((member) => {
    const { subject, kind, grants } = member;
    const roles = [...(member.roles ?? []), ...(inherited.get(subject) ?? [])];
    if (roles.length === 0) return member;
    return {
      subject,
      kind,
      grants: canonicalGrants([...grants, ...roles.map(expand)]),
    };
  });
}

// A later re-grant must not revive an old session or a queued action.
// Each reduction limits only credentials issued before it. Other grants
// remain usable. Drop the limit once even the longest session has expired.
export interface GrantLimit {
  readonly subject: string;
  readonly version: number;
  readonly until?: number;
  readonly grants: readonly Grant[];
}

export function grantLimits(
  previous: TenantPolicy,
  next: PolicyBody,
  now: number,
  lifetime: number
): GrantLimit[] {
  // Start the expiry clock only after observing the published reduction.
  // A writer could have stalled before its conditional write.
  const limits: GrantLimit[] = [];
  for (const limit of previous.limits ?? []) {
    if (limit.until === undefined)
      limits.push({ ...limit, until: now + lifetime });
    else if (limit.until > now) limits.push(limit);
  }
  // Direct-only credentials follow the current grants. For example, a
  // public reader can resume when a repository becomes public again.
  // Remember reductions for principals gaining, keeping or losing roles.
  const subjects = new Set<string>();
  for (const policy of [previous, next]) {
    for (const member of policy.members)
      if (member.roles !== undefined) subjects.add(member.subject);
    for (const team of policy.teams ?? [])
      if (team.roles.length > 0)
        for (const did of team.members) subjects.add(did);
  }
  if (subjects.size === 0) return limits;
  const members = new Map(
    effectiveMembers(next).map((member) => [member.subject, member])
  );
  for (const member of effectiveMembers(previous)) {
    if (!subjects.has(member.subject)) continue;
    const current = members.get(member.subject);
    const grants = current?.kind === member.kind ? current.grants : [];
    if (!grantsSubsume(grants, member.grants))
      limits.push({
        subject: member.subject,
        version: previous.version + 1,
        grants,
      });
  }
  return limits;
}

export interface PolicyAudit {
  readonly authority: 'provisioning' | 'tenant-admin';
  readonly version: number;
  readonly removed: PolicyBody;
  readonly added: PolicyBody;
}

// Policy versions are immutable. Compare the signed sources as well as
// direct grants, even when two teams happen to give the same authority.
export function policyAudit(
  previous: TenantPolicy | undefined,
  current: TenantPolicy
): PolicyAudit {
  function difference<T>(a: readonly T[], b: readonly T[]): T[] {
    const known = new Set(b.map((item) => JSON.stringify(item)));
    return a.filter((item) => !known.has(JSON.stringify(item)));
  }
  function changed(a?: PolicyBody, b?: PolicyBody): PolicyBody {
    return {
      admins: difference(a?.admins ?? [], b?.admins ?? []),
      members: difference(a?.members ?? [], b?.members ?? []),
      teams: difference(a?.teams ?? [], b?.teams ?? []),
      landing: difference(a?.landing ?? [], b?.landing ?? []),
    };
  }
  return {
    authority: previous === undefined ? 'provisioning' : 'tenant-admin',
    version: current.version,
    removed: changed(previous, current),
    added: changed(current, previous),
  };
}
