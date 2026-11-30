import { Identity, ready } from '@thaddeus.run/identity';

import { HubClient } from '../../../packages/cli/src/hub-client';
// Checks a deployed hub after a deploy: the Worker answers, the sign-in page
// renders on the server, and a machine can start a link. A link start loads
// libsodium in the Worker, writes to Postgres through Hyperdrive and passes
// the shared rate limit, so it fails when any of those is broken, as a
// production build that loaded libsodium out of order once did. The code it
// creates expires unused after ten minutes.
//
//   bun scripts/smoke.ts https://hub.thaddeus.run

const base = process.argv[2];
if (base === undefined || !/^https?:\/\//.test(base)) {
  console.error('usage: bun scripts/smoke.ts <hub origin>');
  process.exit(2);
}

// Retries while a fresh deploy is still rolling out, for about a minute.
// `gapMs` spaces the tries; a link start keeps under the hub's own limit of
// ten a minute per address.
async function eventually(
  name: string,
  check: () => Promise<void>,
  gapMs = 5000
) {
  let last: unknown;
  for (let attempt = 0; attempt * gapMs < 60_000; attempt++) {
    try {
      await check();
      console.log(`ok: ${name}`);
      return;
    } catch (error) {
      last = error;
      await Bun.sleep(gapMs);
    }
  }
  console.error(`failed: ${name}: ${String(last)}`);
  process.exit(1);
}

await ready();
await eventually('health', async () => {
  const res = await fetch(`${base}/api/health`);
  if (res.status !== 200) throw new Error(`status ${res.status}`);
});
await eventually('sign-in page', async () => {
  const res = await fetch(`${base}/sign-in`);
  const html = await res.text();
  if (
    res.status !== 200 ||
    !html.includes('<title>Sign in · ThadHub</title>')
  ) {
    throw new Error(`status ${res.status}`);
  }
});
await eventually(
  'machine link start',
  async () => {
    const started = await new HubClient(base, Identity.create()).startLink(
      'deploy smoke check'
    );
    if (!/^[A-Z]{4}-[A-Z]{4}$/.test(started.userCode)) {
      throw new Error('no user code in the answer');
    }
  },
  12_000
);
