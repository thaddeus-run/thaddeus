import {
  AuthorityError,
  canonicalGrants,
  canonicalPolicyBody,
  DEFAULT_TTL,
  type PolicyMember,
  proveChangePolicy,
  proveRevoke,
} from '@thaddeus.run/authority';
import { and, eq } from 'drizzle-orm';

import { OUTSTANDING } from '../../runner/admission';
import { tenantOf, TrustedError, unwrap } from '../trusted/client';
import { db, hubEnv } from './context';
import { repositories } from './db/schema';
import { HubError, notFound } from './errors';
import { orgLimits } from './limits';
import {
  chargeManage,
  membershipOrMoved,
  publicReaderDid,
  served,
} from './orgs';
import { webKeyOf } from './web-key';

// Each request needs both today's membership and the acting web key in
// the tenant's admin list. No tenant, actor or service ID comes from a form.
async function access(userId: string, handle: string) {
  const mine = await membershipOrMoved(handle, userId);
  if (mine === null || !mine.admin) throw notFound();
  const { id } = mine;
  await chargeManage(id, userId);
  const tenant = tenantOf(hubEnv(), id);
  const actor = await webKeyOf(userId);
  const policy = unwrap(await tenant.policy());
  if (policy === null || !policy.admins.includes(actor.did)) throw notFound();
  const reader = await publicReaderDid(id);
  const repos = await db()
    .select({ name: repositories.name })
    .from(repositories)
    .where(and(eq(repositories.orgId, id), served))
    .orderBy(repositories.name);
  return { id, actor, tenant, policy, reader, repos: repos.map((r) => r.name) };
}

export async function listAgents(userId: string, org: string, before?: number) {
  const { id, actor, tenant, policy, reader, repos } = await access(
    userId,
    org
  );
  const [page, limits, storage, transfer] = await Promise.all([
    tenant.agentSessions(
      actor.did,
      Number.isSafeInteger(before) && before !== undefined && before > 0
        ? before
        : Number.MAX_SAFE_INTEGER
    ),
    orgLimits(id),
    tenant.storageUsage(),
    hubEnv()
      .USAGE.getByName('org|' + id)
      .report(),
  ]);
  const { sessions, ...more } = unwrap(page);
  return {
    org,
    repositories: repos,
    version: policy.version,
    grants: policy.members.filter(
      (m) => m.kind !== 'human' && m.subject !== reader
    ),
    sessions: sessions.map((s) => ({
      ...s,
      protected:
        s.subject === reader ||
        policy.members.some(
          (m) => m.subject === s.subject && m.kind === 'human'
        ),
    })),
    ...more,
    ttl: DEFAULT_TTL.worker,
    budget: {
      outstanding: OUTSTANDING,
      storage: { used: storage.bytes, limit: limits.storage },
      transfer: { used: transfer.used, limit: limits.transfer },
    },
  };
}

const conflict = () =>
  new HubError(409, 'conflict', 'Access changed. Refresh and try again.');

// Only the five choices in the editor, on repositories served here. Never
// accept admins, roles, extra scopes or a whole replacement policy.
function grant(
  subject: string,
  body: Record<string, unknown>,
  repos: string[]
): PolicyMember {
  const grants = canonicalGrants(body.grants);
  const kind = body.kind;
  if (
    (kind !== 'worker' && kind !== 'agent') ||
    grants.length === 0 ||
    grants.some(
      (g) =>
        !repos.includes(g.repo) ||
        g.symbols !== undefined ||
        g.scopes.some((s) => s === 'veto' || s === 'approve')
    ) ||
    new Set(grants.map((g) => g.repo)).size !== grants.length
  )
    throw new HubError(
      400,
      'bad_grants',
      'Choose permissions for at least one repository.'
    );
  return { subject, kind, grants };
}

export async function changeAgent(
  userId: string,
  org: string,
  body: Record<string, unknown>
) {
  const { id, actor, tenant, policy, reader, repos } = await access(
    userId,
    org
  );
  const { subject, action, version } = body;
  if (
    typeof subject !== 'string' ||
    subject.length > 100 ||
    (action !== 'grant' && action !== 'edit' && action !== 'revoke')
  )
    throw new HubError(400, 'malformed', 'Enter an agent or worker key.');
  const current = policy.members.find((m) => m.subject === subject);
  const service = await tenant.did();
  if (
    subject === reader ||
    subject === service ||
    current?.kind === 'human' ||
    policy.admins.includes(subject)
  )
    throw notFound();
  if (version !== policy.version) throw conflict();
  if (action === 'grant' && current !== undefined)
    throw new HubError(
      409,
      'already_granted',
      'This key already has access. Choose Edit to change it.'
    );
  if (action === 'edit' && current === undefined) throw notFound();
  const members = policy.members.filter((m) => m.subject !== subject);
  try {
    if (action !== 'revoke') members.push(grant(subject, body, repos));
    const change = {
      tenant: id,
      service,
      admin: actor.did,
      expectedVersion: version,
      policy: canonicalPolicyBody({ ...policy, members }),
    };
    const proof = proveChangePolicy(actor, change);
    // A replacement also ends the old credentials. Widening a grant later
    // must not bring a previously cancelled session back to life.
    const request = {
      service,
      tenant: id,
      actor: actor.did,
      target: { did: subject },
    };
    const outcome =
      action === 'grant'
        ? await tenant.changePolicy(change, proof)
        : await tenant.revokeAgent(
            request,
            proveRevoke(actor, request),
            version,
            current === undefined ? null : { change, proof }
          );
    if (!outcome.ok) {
      if (outcome.code === 'conflict') throw conflict();
      if (outcome.code === 'not_an_admin') throw notFound();
      throw new TrustedError(outcome.code, outcome.message);
    }
  } catch (error) {
    if (error instanceof AuthorityError)
      throw new HubError(400, 'bad_grants', error.message);
    throw error;
  }
}
