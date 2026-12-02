import { currentRequest, hubEnv } from './context';
import { HubError } from './errors';

// Reads of public repositories by visitors who are not signed in, per
// minute: from one address, and of one organization by everyone together.
// Every such read spends a nonce and writes an audit record in the
// organization's tenant object, which its members' own requests need too.
// The second limit keeps the visitors of a public repository well inside
// that room, however many addresses they come from.
export const ADDRESS_READS = 120;
export const ORG_READS = 600;
const WINDOW_SECONDS = 60;

async function count(key: string, max: number): Promise<void> {
  const decision = await hubEnv()
    .RATE_LIMITER.getByName(key)
    .count({ window: WINDOW_SECONDS, max });
  if (!decision.allowed) {
    throw new HubError(
      429,
      'slow_down',
      'too many requests; wait a minute, or sign in'
    );
  }
}

/** Counts one request by a visitor who is not signed in, by its address. */
export async function countVisitor(): Promise<void> {
  const address = currentRequest().headers.get('cf-connecting-ip') ?? 'local';
  await count(`read|${address}`, ADDRESS_READS);
}

/** Counts one read of an organization's public repositories by a visitor. */
export async function countPublicRead(orgId: string): Promise<void> {
  await count(`read-org|${orgId}`, ORG_READS);
}
