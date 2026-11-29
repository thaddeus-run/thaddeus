import {
  canonicalPolicyBody,
  type Grant,
  type PolicyBody,
} from '@thaddeus.run/authority';

// One member of an organization as Postgres knows them: whether they are an
// admin, what they may do, and every key that acts for them (their web key
// and each machine key they linked).
export interface MemberKeys {
  readonly admin: boolean;
  readonly grants: readonly Grant[];
  readonly dids: readonly string[];
}

/**
 * The tenant policy for an organization's members. Postgres is the source of
 * truth, and this is the only translation: every key of a member becomes a
 * `human` member of the policy with that member's grants, and every key of
 * an admin is an admin. Sorted, so the same members always give the same
 * policy.
 */
export function derivePolicy(rows: readonly MemberKeys[]): PolicyBody {
  const admins = rows.filter((r) => r.admin).flatMap((r) => r.dids);
  const members = rows.flatMap((r) =>
    r.dids.map((did) => ({
      subject: did,
      kind: 'human' as const,
      grants: [...r.grants],
    }))
  );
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
