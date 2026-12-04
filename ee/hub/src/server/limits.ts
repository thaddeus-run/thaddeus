import { eq } from 'drizzle-orm';

import { db } from './context';
import { organizationLimits, organizations, userLimits } from './db/schema';

// The usage limits that apply when an operator has set none. They are
// guesses with no usage data behind them; `moonx hub:limits` changes one
// organization's or one user's without a deploy.
export const DEFAULT_STORAGE_BYTES = 5 * 1024 ** 3;
export const DEFAULT_ORG_TRANSFER_BYTES = 50 * 1024 ** 3;
export const DEFAULT_USER_TRANSFER_BYTES = 25 * 1024 ** 3;
// The transfer window: today in UTC and the 29 days before it.
export const WINDOW_DAYS = 30;

/**
 * One organization's limits, read from Postgres in the request that needs
 * them and never cached, so a change applies to the next request. A missing
 * row or a null column is the default.
 */
export async function orgLimits(
  orgId: string
): Promise<{ storage: number; transfer: number }> {
  const [row] = await db()
    .select()
    .from(organizationLimits)
    .where(eq(organizationLimits.orgId, orgId));
  return {
    storage: row?.storageBytes ?? DEFAULT_STORAGE_BYTES,
    transfer: row?.transferBytes ?? DEFAULT_ORG_TRANSFER_BYTES,
  };
}

/**
 * What a limited request is checked against, read in one statement so the
 * request runs one query for its limits: the organization's storage and
 * transfer limits, and the transfer limit of `userId`, the default when no
 * user is given. Each missing row or null column is the default, as in
 * orgLimits and userTransferLimit. The storing migration steps reuse the
 * storage limit from here instead of reading it again.
 */
export async function requestLimits(
  orgId: string,
  userId: string | undefined
): Promise<{ storage: number; transfer: number; user: number }> {
  const [row] = await db()
    .select({
      storage: organizationLimits.storageBytes,
      transfer: organizationLimits.transferBytes,
      user: userLimits.transferBytes,
    })
    .from(organizations)
    .leftJoin(
      organizationLimits,
      eq(organizationLimits.orgId, organizations.id)
    )
    // No user ID is the empty string, so no user's row joins.
    .leftJoin(userLimits, eq(userLimits.userId, userId ?? ''))
    .where(eq(organizations.id, orgId));
  return {
    storage: row?.storage ?? DEFAULT_STORAGE_BYTES,
    transfer: row?.transfer ?? DEFAULT_ORG_TRANSFER_BYTES,
    user: row?.user ?? DEFAULT_USER_TRANSFER_BYTES,
  };
}

/** One user's transfer limit across every organization they reach. */
export async function userTransferLimit(userId: string): Promise<number> {
  const [row] = await db()
    .select()
    .from(userLimits)
    .where(eq(userLimits.userId, userId));
  return row?.transferBytes ?? DEFAULT_USER_TRANSFER_BYTES;
}
