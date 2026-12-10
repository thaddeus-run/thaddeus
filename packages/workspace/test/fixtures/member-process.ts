// A member's machine, as its own process: it holds the member's key and
// opens a session for an agent key over HTTP, as a person's machine does
// for an agent it starts.
//
//   session <key file> <url> <service did> <agent did> [ttl ms]
//                          prints the session's credential token

import { Identity, ready } from '@thaddeus.run/identity';
import { readFileSync } from 'node:fs';

import { openSession } from '../../src';
import { editor } from '../helpers';

await ready();

const [mode, keyFile = '', url = '', service = '', agent = '', ttl] =
  process.argv.slice(2);
if (mode !== 'session') throw new Error(`unknown mode ${String(mode)}`);
const member = Identity.fromSeed(new Uint8Array(readFileSync(keyFile)));
const session = await openSession({
  url,
  tenant: 'acme',
  service,
  principal: member,
  subject: agent,
  grants: editor(),
  ...(ttl === undefined ? {} : { ttlMs: Number(ttl) }),
});
console.log(session.token);
