// Compares an organization's storage count with what its tenant object's
// rows and R2 objects hold, or starts a recount of it, over the signed
// machine route POST /api/trusted/:org/usage-check (spec section 10). It
// deletes nothing.
//
//   moonx hub:usage-check -- https://hub.thaddeus.run acme
//   moonx hub:usage-check -- https://hub.thaddeus.run acme --recount
//   moonx hub:usage-check -- http://localhost:5173 acme --home /tmp/alice
//
// It signs with this machine's thaddeus key, read from
// <home>/.config/thaddeus/identity.json as the CLI reads it, where <home> is
// $HOME unless --home names another. The key must be linked to an admin of
// the organization (`thaddeus hub login`). It never prints the key.
//
// Prints one line per number: a label, two spaces and the values. Exits 0
// when the count agrees with the rows and with R2, 1 when anything differs,
// storage is still being counted or the hub refuses, and 2 on a bad
// argument. Run it while the organization is quiet: a write between two
// slices can show a difference that is gone a moment later.
//
// --recount asks the tenant object to clear its totals and size its rows
// again from their stored sizes, which repairs a count that drifted. It
// prints that the recount started and exits 0; a later check shows the
// result.
import { ready } from '@thaddeus.run/identity';
import { decodeRecord } from '@thaddeus.run/store';
import { homedir } from 'node:os';

import { signBody } from '../../../packages/cli/src/hub-client';
import {
  IdentityMissingError,
  loadIdentity,
} from '../../../packages/cli/src/identity';
import {
  SIGNATURE_HEADER,
  USAGE_CHECK_DOMAIN,
} from '../src/server/signed-request';
import type { CheckSlice } from '../src/trusted/tenant-object';

const USAGE = `usage: hub:usage-check <hub origin> <handle> [--home <dir>] [--recount]`;

function fail(message: string, code = 1): never {
  console.error(`usage-check: ${message}${code === 2 ? `\n${USAGE}` : ''}`);
  process.exit(code);
}

// What the command line asks for. Anything malformed is refused before a
// request is sent.
function parseArgs(args: readonly string[]): {
  origin: string;
  handle: string;
  home: string;
  recount: boolean;
} {
  const positional: string[] = [];
  let home = homedir();
  let recount = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--home') {
      const next = args[++i];
      if (next === undefined || next === '')
        fail('--home takes a directory', 2);
      home = next;
    } else if (arg === '--recount') {
      recount = true;
    } else if (arg.startsWith('-')) {
      fail(`unexpected argument ${arg}`, 2);
    } else {
      positional.push(arg);
    }
  }
  const [origin, handle] = positional;
  if (positional.length !== 2 || origin === undefined || handle === undefined) {
    fail('name the hub origin and one organization handle', 2);
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    fail(`${origin} is not a URL`, 2);
  }
  return { origin: url.origin, handle, home, recount };
}

const { origin, handle, home, recount } = parseArgs(process.argv.slice(2));
await ready();
let key: ReturnType<typeof loadIdentity>;
try {
  key = loadIdentity(home);
} catch (error) {
  if (error instanceof IdentityMissingError) {
    fail(
      `no thaddeus key under ${home}; run 'thaddeus identity init' and 'thaddeus hub login' first, or pass --home`
    );
  }
  fail(`cannot read the thaddeus key under ${home}`);
}

// Sends one signed request and answers its decoded body. A refusal ends the
// script with its status and code.
async function send(fields: Record<string, unknown>): Promise<unknown> {
  const body = new TextEncoder().encode(
    JSON.stringify({ did: key.did, org: handle, at: Date.now(), ...fields })
  );
  let res: Response;
  try {
    res = await fetch(
      `${origin}/api/trusted/${encodeURIComponent(handle)}/usage-check`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [SIGNATURE_HEADER]: signBody(key, USAGE_CHECK_DOMAIN, body),
        },
        body,
      }
    );
  } catch (error) {
    fail(
      `could not reach ${origin}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!res.ok) {
    let reason = '';
    try {
      const refusal = JSON.parse(new TextDecoder().decode(bytes)) as {
        error?: string;
        message?: string;
      };
      reason = [refusal.error, refusal.message].filter(Boolean).join(': ');
    } catch {
      reason = new TextDecoder().decode(bytes).slice(0, 200);
    }
    const what = recount ? 'recount' : 'check';
    fail(
      `the hub refused the ${what}: ${res.status} ${reason}${res.status === 404 ? ` (the key must be linked to an admin of ${handle})` : ''}`
    );
  }
  return decodeRecord(bytes);
}

if (recount) {
  await send({ recount: true });
  console.log(
    `recount started for ${handle}; run the check again in a minute to see the result`
  );
  process.exit(0);
}

// Both passes, slice by slice, summed. The counted totals are the ones the
// last slice answered.
const rows = {
  bytes: 0,
  records: 0,
  inlineBytes: 0,
  inlineCounted: 0,
  objectRows: 0,
};
const bucket = { objects: 0, bytes: 0, orphans: 0, orphanBytes: 0 };
let counted: CheckSlice['counted'] = { sized: false, bytes: 0, records: 0 };
for (const phase of ['rows', 'bucket'] as const) {
  let cursor: string | null = null;
  do {
    const slice = (await send({ phase, cursor })) as CheckSlice;
    counted = slice.counted;
    if (slice.rows !== undefined) {
      rows.bytes += slice.rows.bytes;
      rows.records += slice.rows.records;
      rows.inlineBytes += slice.rows.inlineBytes;
      rows.inlineCounted += slice.rows.inlineCounted;
      rows.objectRows += slice.rows.objectRows;
      cursor = slice.rows.next;
    } else if (slice.bucket !== undefined) {
      bucket.objects += slice.bucket.objects;
      bucket.bytes += slice.bucket.bytes;
      bucket.orphans += slice.bucket.orphans;
      bucket.orphanBytes += slice.bucket.orphanBytes;
      cursor = slice.bucket.next;
    } else {
      fail(`the hub answered the ${phase} pass without it`);
    }
  } while (cursor !== null);
}

// The R2 objects some row points at, and what those rows say they hold.
const pointedObjects = bucket.objects - bucket.orphans;
const pointedBytes = bucket.bytes - bucket.orphanBytes;
const objectCounted = rows.bytes - rows.inlineCounted;

console.log(`organization  ${handle}`);
console.log(`sized  ${counted.sized ? 'yes' : 'no'}`);
console.log(`counted  ${counted.bytes} bytes  ${counted.records} records`);
console.log(`rows  ${rows.bytes} bytes  ${rows.records} records`);
console.log(
  `inline values  ${rows.inlineBytes} bytes  ${rows.inlineCounted} bytes counted`
);
console.log(
  `rows pointing at R2  ${rows.objectRows}  ${objectCounted} bytes counted`
);
console.log(`objects in R2  ${bucket.objects}  ${bucket.bytes} bytes`);
console.log(
  `objects no row points at  ${bucket.orphans}  ${bucket.orphanBytes} bytes`
);

const differences: string[] = [];
if (!counted.sized) {
  differences.push(
    'storage is still being counted; run the check again once it is done'
  );
} else if (counted.bytes !== rows.bytes || counted.records !== rows.records) {
  differences.push(
    `the counted totals differ from the rows; moonx hub:usage-check -- ${origin} ${handle} --recount counts them again`
  );
}
if (rows.inlineBytes !== rows.inlineCounted) {
  differences.push('the inline values differ from the sizes their rows hold');
}
if (rows.objectRows !== pointedObjects || objectCounted !== pointedBytes) {
  differences.push(
    `the rows pointing at R2 differ from the objects there: ${rows.objectRows} rows of ${objectCounted} bytes, ${pointedObjects} objects of ${pointedBytes} bytes`
  );
}
if (bucket.orphans > 0) {
  differences.push(
    'R2 holds objects no row points at; they are not counted, and this check deletes nothing'
  );
}
for (const line of differences) console.log(`differs  ${line}`);
if (differences.length === 0) console.log('agrees  yes');
process.exit(differences.length === 0 ? 0 : 1);
