import type { HubEnv } from '../env';
import { duration, formatBytes } from '../lib/bytes';
import type { RouteGroup } from '../trusted/usage-meter';
import { usageScope } from './context';
import { HubError, logUnexpected } from './errors';
import { requestLimits } from './limits';

// Transfer, counted at the Worker (ADR 0009). Server code names who pays for
// a request with `charge` once it knows the organization and who is asking;
// the first charge in a request checks the transfer limits. `settle` wraps
// every response so that, when its body ends, the request's bytes are added
// to the organization's meter and, when a user pays, to the user's.

/**
 * Who pays for one request. `who` is `member` for a user of the
 * organization (or a linked key of theirs), `public` for a read of a public
 * repository by anyone outside it, `other` for a key that belongs to no
 * user, and `none` for a request that failed authentication. `userId` is
 * the user charged, a signed-in outsider's too; `key` is a linked key's
 * DID, and a browser's request leaves it out. `limited` says whether the
 * transfer limits may refuse the request.
 */
export interface Payer {
  orgId: string;
  who: 'member' | 'public' | 'other' | 'none';
  userId?: string;
  key?: string;
  group: RouteGroup;
  limited: boolean;
}

/**
 * Names who pays for the current request and, when the request is limited,
 * refuses it with 429 once the organization or the user has reached their
 * transfer limit. A member and a worker key are checked against the
 * organization's limit, and anyone with a user against that user's. Only
 * the first call in a request counts: one page load runs several server
 * functions, and later calls return at once. A meter that cannot be
 * reached fails a limited request, as the sign-in limiter does.
 *
 * A request a limit refuses is counted under `none`, like one that failed
 * authentication. Its bytes count against no limit, so asking again while
 * over a limit never pushes that limit further out.
 *
 * A limited request reads its limits in one Postgres query (requestLimits)
 * and answers the organization's limits, so a caller that needs the
 * storage limit too does not read it again. Undefined when nothing was
 * read: the request is not limited, or an earlier call named the payer.
 */
export async function charge(
  payer: Payer
): Promise<{ storage: number; transfer: number } | undefined> {
  const scope = usageScope();
  if (scope === undefined) throw new Error('server code ran outside a request');
  if (scope.payer !== undefined) return undefined;
  scope.payer = payer;
  if (!payer.limited) return undefined;
  const env = scope.env;
  const { orgId, userId } = payer;
  const limits = await requestLimits(orgId, userId);
  const [org, user] = await Promise.all([
    payer.who === 'member' || payer.who === 'other'
      ? env.USAGE.getByName(`org|${orgId}`)
          .check(limits.transfer)
          .then((d) => ({ limit: limits.transfer, ...d }))
      : null,
    userId === undefined
      ? null
      : env.USAGE.getByName(`user|${userId}`)
          .check(limits.user)
          .then((d) => ({ limit: limits.user, ...d })),
  ]);
  if (org !== null && !org.allowed) {
    scope.payer = uncharged(payer);
    throw new HubError(
      429,
      'transfer_limit',
      `this organization has reached its transfer limit of ${formatBytes(org.limit)} for the last 30 days; ${whatToDo(org.retryAfter)}`,
      org.retryAfter ?? undefined
    );
  }
  if (user !== null && !user.allowed) {
    scope.payer = uncharged(payer);
    throw new HubError(
      429,
      'user_transfer_limit',
      `you have reached your transfer limit of ${formatBytes(user.limit)} for the last 30 days; ${whatToDo(user.retryAfter)}`,
      user.retryAfter ?? undefined
    );
  }
  return { storage: limits.storage, transfer: limits.transfer };
}

// The second half of a transfer refusal: how long until enough days leave
// the window, rounded up to the hour as the /limit page says it, and the
// other way out. The CLI prints the message as it is, so it has to say
// what to do on its own.
function whatToDo(retryAfter: number | null): string {
  return `wait ${duration(retryAfter ?? 0)} for the oldest days to leave the window, or ask for a higher limit`;
}

// The same request charged to nobody: under `none`, with no user.
function uncharged(payer: Payer): Payer {
  const { userId: _, ...rest } = payer;
  return { ...rest, who: 'none' };
}

/**
 * Records the current request under `none`, with no user, once the tenant
 * object refused its credential or proof: its bytes count against no limit.
 */
export function unauthenticated(): void {
  const scope = usageScope();
  if (scope?.payer === undefined) return;
  scope.payer = uncharged(scope.payer);
}

/**
 * Adds request body bytes the hub read to the current request's count. Does
 * nothing outside a request.
 */
export function noteReceived(bytes: number): void {
  const scope = usageScope();
  if (scope !== undefined) scope.received += bytes;
}

/**
 * Wraps a response so that its body's bytes are added to the meters when it
 * ends, or when the reader stops reading it. A request nobody charged, such
 * as sign-in or a user's own settings, passes as it is. The status, the
 * headers and the chunks a body streams in are kept.
 *
 * The Worker cannot see the length of a body built from bytes: workerd
 * computes Content-Length only as it sends one. A counted body is a new
 * stream, so it goes out chunked unless the route declared its length in
 * a `content-length` header, which is then kept (the raw route does).
 */
export function settle(response: Response): Response {
  const scope = usageScope();
  const payer = scope?.payer;
  if (scope === undefined || payer === undefined || response.status === 101) {
    return response;
  }
  let sent = 0;
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    scope.ctx.waitUntil(
      record(scope.env, scope.payer ?? payer, scope.received, sent)
    );
  };
  if (response.body === null) {
    finish();
    return response;
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> =
    response.body.getReader();
  const declared = response.headers.get('content-length');
  // With a high-water mark of 0 the stream reads a chunk only when the
  // runtime asks for one to send. The default of 1 would read and count a
  // chunk ahead, so a reader who closed the connection early would be
  // charged a chunk that never went out.
  const counted = new ReadableStream<Uint8Array>(
    {
      // workerd's own field: the stream's length, sent as Content-Length.
      ...(declared !== null && /^[0-9]{1,15}$/.test(declared)
        ? { expectedLength: Number(declared) }
        : {}),
      async pull(controller) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (error) {
          finish();
          throw error;
        }
        if (chunk.done) {
          controller.close();
          finish();
          return;
        }
        sent += chunk.value.byteLength;
        controller.enqueue(chunk.value);
      },
      async cancel(reason) {
        finish();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 }
  );
  return new Response(counted, response);
}

// Adds one finished request to the organization's meter and, when a user
// pays, to theirs. A failed add is logged; the request is already answered.
async function record(
  env: HubEnv,
  payer: Payer,
  received: number,
  sent: number
): Promise<void> {
  const key = payer.key ?? 'web';
  const who = payer.who === 'member' ? `user:${payer.userId}` : payer.who;
  const { group } = payer;
  const adds = [
    env.USAGE.getByName(`org|${payer.orgId}`).add({
      who,
      key,
      group,
      received,
      sent,
    }),
  ];
  if (payer.userId !== undefined && payer.who !== 'none') {
    adds.push(
      env.USAGE.getByName(`user|${payer.userId}`).add({
        who: `org:${payer.orgId}`,
        key,
        group,
        received,
        sent,
      })
    );
  }
  for (const result of await Promise.allSettled(adds)) {
    if (result.status === 'rejected') {
      logUnexpected('a usage meter', result.reason);
    }
  }
}
