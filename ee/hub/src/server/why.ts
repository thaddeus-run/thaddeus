import type { PrincipalKind } from '@thaddeus.run/authority';
import { decodeHeadRecord, type Op, verifyOp } from '@thaddeus.run/log';
import type { VersionWhy } from '@thaddeus.run/migrate';
import { type Provenance, verifyProvenance } from '@thaddeus.run/provenance';
import { checked } from '@thaddeus.run/trust';
import { and, eq, inArray } from 'drizzle-orm';

import { db } from './context';
import { linkedKeys, members, publicReaders, user, webKeys } from './db/schema';
import { HubError } from './errors';
import { type ChangeSize, changeSize, type OpenRepo, readWhy } from './repo';

// The why page: who asked for a version and why its changes were made, with
// every signature checked here, in the Worker, against the record it signs.
// A record that does not verify is still shown, marked unverified, so a
// reader sees a claim nobody vouches for instead of losing it (as
// @thaddeus.run/provenance keeps and labels such claims). A version ThadHub
// recorded for a request is attributed to the requester and never presented
// as their signature (ADR 0006): only actor claims that verify are listed as
// signatures.

/**
 * Whether a signature checks out against the record it signs, in the
 * states of @thaddeus.run/trust that a check that ran can end in.
 */
export type Trust = ReturnType<typeof checked>;

/**
 * A key as the hub knows it. `role` says what it is to ThadHub: a member's
 * web key, a machine key a member linked, the organization's public reader,
 * or null for a key it does not know, such as one that only ever signed on
 * the keyless server. `name` and `machine` are shown to members of the
 * organization only; anyone else sees the role and the key. `name` is the
 * user's name. A user who signs in by email link has none, and then an
 * admin sees their email, as the members page already shows it to admins,
 * and any other member sees no name.
 */
export interface KeyName {
  readonly did: string;
  readonly role: 'web' | 'machine' | 'public' | null;
  readonly name: string | null;
  readonly machine: string | null;
}

/** One provenance claim: who signed what, and whether the signature holds. */
export interface WhyClaim {
  readonly status: Trust;
  readonly actor: KeyName;
  // `human`, or `agent:<name>@<version>` as the signer declared it.
  readonly actorKind: string;
  readonly intent: string;
  // Null when it says the same as the intent, as `push -m` signs it.
  readonly reasoning: string | null;
  readonly task: string | null;
  // A prompt is bound to the claim. Its text is never shown here.
  readonly prompt: boolean;
}

/** One operation a version added, with its author and every claim on it. */
export interface WhyOperation {
  readonly id: string;
  readonly path: string;
  readonly at: string;
  readonly removed: boolean;
  readonly author: KeyName;
  // Whether the author's signature on the operation holds.
  readonly status: Trust;
  readonly claims: WhyClaim[];
}

/** What the why page and `/api/why` carry for one version. */
export interface WhyPage {
  readonly version: number;
  // ThadHub's record of the version. The tenant object refuses to read one
  // whose signature does not hold, so every record shown here verified.
  readonly recorded: {
    readonly id: string;
    readonly at: number;
    readonly service: string;
    readonly kind: PrincipalKind;
    readonly requestedBy: KeyName;
    // The principal the requester acted for, when it is another key.
    readonly onBehalfOf: KeyName | null;
    // Actors whose own signatures over the version verify. Usually none.
    readonly signedBy: KeyName[];
  };
  // The owner-signed record from the keyless server this version
  // reproduces; null for a version ThadHub recorded after the move.
  readonly source: {
    readonly status: Trust;
    readonly id: string;
    readonly version: number;
    readonly owner: KeyName;
  } | null;
  readonly operations: WhyOperation[];
  // Readable operations with a why in all, and where this page starts.
  readonly total: number;
  readonly from: number;
  // Readable operations the version added with no why.
  readonly unexplained: number;
  // Operations on paths the viewer may not read: counted, never named.
  readonly hidden: number;
}

function claimOf(p: Provenance, names: Names): WhyClaim {
  return {
    status: checked(verifyProvenance(p)),
    actor: names(p.actor),
    actorKind: String(p.actor_kind),
    intent: String(p.intent),
    reasoning:
      p.reasoning === p.intent || p.reasoning === ''
        ? null
        : String(p.reasoning),
    task: p.task ?? null,
    prompt: p.prompt !== null || p.prompt_ref !== null,
  };
}

function operationOf(
  op: Op,
  claims: readonly Provenance[],
  names: Names
): WhyOperation {
  let status: Trust = 'unverified';
  try {
    status = checked(verifyOp(op));
  } catch {
    // A malformed operation is one whose signature does not hold.
  }
  return {
    id: op.id,
    path: op.path,
    at: op.at,
    removed: op.payload === null,
    author: names(op.author),
    status,
    claims: claims.map((p) => claimOf(p, names)),
  };
}

// Whether an owner-signed head record verifies: its signature by its owner
// and its id over its content.
function sourceTrust(source: NonNullable<VersionWhy['source']>): Trust {
  try {
    decodeHeadRecord(source);
    return 'verified';
  } catch {
    return 'unverified';
  }
}

type Names = (did: string) => KeyName;

/**
 * What the hub knows of each key in `dids`: which member's web key or
 * linked machine it is, or whether it is the organization's public
 * reader. Names and machine labels are only looked up for a member of the
 * organization, and only for users who are members of it too; emails only
 * for an admin.
 */
async function nameKeys(
  dids: readonly string[],
  orgId: string,
  viewer: { readonly member: boolean; readonly admin: boolean }
): Promise<Names> {
  const known = new Map<
    string,
    { role: KeyName['role']; userId: string | null; machine: string | null }
  >();
  const wanted = [...new Set(dids)];
  if (wanted.length > 0) {
    // One after another, like every other read here: the database is
    // shared and short of connections.
    const web = await db()
      .select({ did: webKeys.did, userId: webKeys.userId })
      .from(webKeys)
      .where(inArray(webKeys.did, wanted));
    const machines = await db()
      .select({
        did: linkedKeys.did,
        userId: linkedKeys.userId,
        machine: linkedKeys.machine,
      })
      .from(linkedKeys)
      .where(inArray(linkedKeys.did, wanted));
    const readers = await db()
      .select({ did: publicReaders.did })
      .from(publicReaders)
      .where(
        and(eq(publicReaders.orgId, orgId), inArray(publicReaders.did, wanted))
      );
    for (const k of web) {
      known.set(k.did, { role: 'web', userId: k.userId, machine: null });
    }
    for (const k of machines) {
      known.set(k.did, {
        role: 'machine',
        userId: k.userId,
        machine: k.machine,
      });
    }
    for (const k of readers) {
      known.set(k.did, { role: 'public', userId: null, machine: null });
    }
  }
  // Which of those users are members of this organization. The web key or
  // linked machine of anyone else is a key ThadHub does not know here, so
  // the page never calls it a member's, nor tells a visitor that the key
  // belongs to a ThadHub account.
  const inOrg = new Set<string>();
  const userNames = new Map<string, string>();
  const userIds = [...known.values()].flatMap((k) =>
    k.userId === null ? [] : [k.userId]
  );
  if (userIds.length > 0) {
    const rows = await db()
      .select({ id: user.id, name: user.name, email: user.email })
      .from(members)
      .innerJoin(user, eq(user.id, members.userId))
      .where(and(eq(members.orgId, orgId), inArray(members.userId, userIds)));
    for (const row of rows) {
      inOrg.add(row.id);
      if (!viewer.member) continue;
      const name = row.name.trim() !== '' ? row.name : null;
      const shown = name ?? (viewer.admin ? row.email : null);
      if (shown !== null) userNames.set(row.id, shown);
    }
  }
  return (did) => {
    const k = known.get(did);
    const userId = k?.userId ?? null;
    const role =
      k === undefined
        ? null
        : k.role === 'public' || (userId !== null && inOrg.has(userId))
          ? k.role
          : null;
    const name =
      role === null || userId === null ? null : (userNames.get(userId) ?? null);
    return {
      did,
      role,
      name,
      machine: name === null ? null : (k?.machine ?? null),
    };
  };
}

/**
 * The why page for one version, from what the tenant object stored: every
 * owner, author and actor signature checked here, and each key named as
 * the hub knows it.
 */
export async function presentWhy(
  open: OpenRepo,
  why: VersionWhy,
  from: number
): Promise<WhyPage> {
  const { recorded, source } = why;
  const dids = [
    recorded.requestedBy.subject,
    recorded.requestedBy.principal,
    ...recorded.signedBy,
    ...(source === null ? [] : [source.owner]),
    ...why.ops.flatMap(({ op, provenance }) => [
      op.author,
      ...provenance.map((p) => p.actor),
    ]),
  ];
  const names = await nameKeys(dids, open.orgId, open);
  const { requestedBy } = recorded;
  return {
    version: why.version,
    recorded: {
      id: recorded.id,
      at: recorded.at,
      service: recorded.service,
      kind: requestedBy.kind,
      requestedBy: names(requestedBy.subject),
      onBehalfOf:
        requestedBy.principal === requestedBy.subject
          ? null
          : names(requestedBy.principal),
      signedBy: recorded.signedBy.map(names),
    },
    source:
      source === null
        ? null
        : {
            status: sourceTrust(source),
            id: source.id,
            version: source.version,
            owner: names(source.owner),
          },
    operations: why.ops.map(({ op, provenance }) =>
      operationOf(op, provenance, names)
    ),
    total: why.total,
    from,
    unexplained: why.unexplained,
    hidden: why.hidden,
  };
}

/**
 * The why page of one version for whoever opened the repository, from the
 * `from`th operation with a why on.
 */
export async function loadWhy(
  open: OpenRepo,
  versionText: string,
  from: number
): Promise<WhyPage> {
  return presentWhy(open, await readWhy(open, versionText, from), from);
}

/**
 * One version as a line of the list of versions: the first why it carries
 * that the viewer may read, with its signature checked, how many other whys
 * its first page of operations holds, who asked ThadHub to record it, and
 * how much it changed.
 */
export interface VersionBrief extends ChangeSize {
  readonly version: number;
  // Null when no operation the viewer may read carries a why.
  readonly why: WhyClaim | null;
  // Whys that say something else than the first, among the operations of
  // the version's first page (migrate's WHY_PAGE).
  readonly more: number;
  // ThadHub's record of the version and who asked for it: ThadHub's word,
  // never the requester's signature (ADR 0006).
  readonly recorded: {
    readonly id: string;
    readonly service: string;
    readonly requestedBy: KeyName;
  };
}

/** The most versions one call to `briefVersions` reads. */
export const BRIEF_BATCH = 8;

/**
 * `VersionBrief` for each of `versions`, in that order, for whoever opened
 * the repository. A version that cannot be read is left out, so the list
 * still shows the others; its line says so.
 *
 * The versions are read one after another, since one can be as large as a
 * whole migration, and only the one claim each line shows is verified: a
 * version's first page holds up to 200 operations, and checking every
 * signature on every line of a list would cost more than the list is worth.
 * The why page checks them all.
 */
export async function briefVersions(
  open: OpenRepo,
  versions: readonly number[]
): Promise<VersionBrief[]> {
  const read: { why: Awaited<ReturnType<typeof readWhy>>; size: ChangeSize }[] =
    [];
  for (const version of versions.slice(0, BRIEF_BATCH)) {
    try {
      const text = String(version);
      read.push({
        why: await readWhy(open, text, 0),
        size: await changeSize(open, text),
      });
    } catch (error) {
      // A refusal that is the hub's own (a spent limit) is the caller's to
      // answer. Anything else is this one version's.
      if (error instanceof HubError) throw error;
    }
  }
  const first = (why: (typeof read)[number]['why']): Provenance | undefined =>
    why.ops[0]?.provenance[0];
  const names = await nameKeys(
    read.flatMap(({ why }) => {
      const claim = first(why);
      return [
        why.recorded.requestedBy.subject,
        ...(claim === undefined ? [] : [claim.actor]),
      ];
    }),
    open.orgId,
    open
  );
  return read.map(({ why, size }) => {
    const claim = first(why);
    const said = new Set(
      why.ops.flatMap((o) => o.provenance.map((p) => String(p.intent)))
    );
    return {
      version: why.version,
      why: claim === undefined ? null : claimOf(claim, names),
      more: Math.max(0, said.size - 1),
      recorded: {
        id: why.recorded.id,
        service: why.recorded.service,
        requestedBy: names(why.recorded.requestedBy.subject),
      },
      ...size,
    };
  });
}
