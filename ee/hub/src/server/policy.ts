import {
  canonicalPolicyBody,
  type Grant,
  type PolicyBody,
  type PolicyMember,
} from '@thaddeus.run/authority';

// One member of an organization as Postgres knows them: whether they are an
// admin, what they may do, and every key that acts for them (their web key
// and each machine key they linked).
export interface MemberKeys {
  readonly admin: boolean;
  readonly grants: readonly Grant[];
  readonly dids: readonly string[];
}

// The key that reads an organization's public repositories for anyone, and
// the repositories that are public now.
export interface PublicReader {
  readonly did: string;
  readonly repos: readonly string[];
}

/**
 * The tenant policy for an organization. Postgres is the source of truth,
 * and this is the only translation. Every key of a member becomes a `human`
 * member of the policy with that member's grants, and every key of an admin
 * is an admin. While the organization has public repositories, its public
 * reader key is a `worker` member with read over each of them and nothing
 * else: that grant is what makes a repository public to the trusted service.
 * Sorted, so the same input always gives the same policy.
 */
export function derivePolicy(
  rows: readonly MemberKeys[],
  reader?: PublicReader
): PolicyBody {
  const admins = rows.filter((r) => r.admin).flatMap((r) => r.dids);
  const members: PolicyMember[] = rows.flatMap((r) =>
    r.dids.map((did) => ({
      subject: did,
      kind: 'human' as const,
      grants: [...r.grants],
    }))
  );
  if (reader !== undefined && reader.repos.length > 0) {
    members.push({
      subject: reader.did,
      kind: 'worker',
      grants: reader.repos.map((repo) => ({
        repo,
        scopes: ['read'],
        paths: ['**'],
      })),
    });
  }
  return canonicalPolicyBody({ admins, members });
}

/** Whether two policy bodies say the same thing. */
export function samePolicy(a: PolicyBody, b: PolicyBody): boolean {
  const canonical = (p: PolicyBody) =>
    JSON.stringify(
      canonicalPolicyBody({ admins: p.admins, members: p.members })
    );
  return canonical(a) === canonical(b);
}
