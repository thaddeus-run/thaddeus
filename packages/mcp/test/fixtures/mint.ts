import { Identity, ready } from '@thaddeus.run/identity';
import { readFileSync } from 'node:fs';

import {
  issueAgentCredential,
  readCredential,
  renewAgentCredential,
  writeCredential,
} from '../../src';

// A member's machine that makes and renews agent credential files against a
// trusted service, for runs where the service is not ThadHub (whose own
// `thaddeus hub agent` does this through the hub's routes):
//
//   issue <member key> <url> <tenant> <repo> <service did> <out> <scopes> [ttl ms]
//   renew <member key> <credential file> [ttl ms]
//
// The member key file holds the 32 raw bytes of the member's seed.

await ready();

const [mode, keyFile = '', ...rest] = process.argv.slice(2);
const member = Identity.fromSeed(new Uint8Array(readFileSync(keyFile)));
if (mode === 'issue') {
  const [
    url = '',
    tenant = '',
    repo = '',
    service = '',
    out = '',
    scopes = '',
    ttl,
  ] = rest;
  const credential = await issueAgentCredential({
    url,
    tenant,
    repo,
    service,
    principal: member,
    scopes: scopes.split(',') as ('read' | 'edit' | 'integrate')[],
    paths: ['**'],
    ...(ttl === undefined ? {} : { ttlMs: Number(ttl) }),
  });
  writeCredential(out, credential);
  console.log(credential.did);
} else if (mode === 'renew') {
  const [file = '', ttl] = rest;
  const credential = readCredential(file);
  // The service is the one the member trusts; the fixture names the one the
  // file was first issued by, as a member's hub link would.
  const renewed = await renewAgentCredential(credential, member, {
    service: credential.service,
    ...(ttl === undefined ? {} : { ttlMs: Number(ttl) }),
  });
  writeCredential(file, renewed);
  console.log(new Date(renewed.expiresAt).toISOString());
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
