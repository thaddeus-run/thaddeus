// A stand-in for one trusted-service process, for the THA-68 tests where a
// change made in one process must stop work in another that is already
// running. Every mode opens the same FileBackend directory. The logs these
// tests use are written only with atomic creates, which FileBackend makes
// with a hard link, so they hold between processes.
//
//   setup <dir>           a tenant with an admin, an integrator and a reviewer
//   warm <dir>            authorizes the integrator, lands once, creates
//                         READY_FILE, waits for GO_FILE, then lands again
//                         with the same authorization and prints the outcome
//   revoke <dir> [kill]   revokes the integrator's DID; with `kill`, dies by
//                         SIGKILL right after writing the revocation
//   veto <dir>            the reviewer vetoes src/** on main
//   inspect <dir>         prints the revocation log and the audit events

import { Identity, ready } from '@thaddeus.run/identity';
import { FileBackend } from '@thaddeus.run/persist';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  Authority,
  AuthorityError,
  proveAction,
  proveIssue,
  proveRevoke,
} from '../../src';

await ready();

const [mode, dir = '', kill] = process.argv.slice(2);
const secret = (name: string): Uint8Array => {
  const file = join(dir, `${name}.key`);
  try {
    return new Uint8Array(readFileSync(file));
  } catch {
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    writeFileSync(file, fresh);
    return fresh;
  }
};
const service = Identity.fromSeed(secret('service'));
const admin = Identity.fromSeed(secret('admin'));
const integrator = Identity.fromSeed(secret('integrator'));
const reviewer = Identity.fromSeed(secret('reviewer'));
const TENANT = 'acme';

// Dies the moment a revocation log entry is written.
function dying(backend: FileBackend): FileBackend {
  return new Proxy(backend, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = (...args: unknown[]) =>
        (value as (...a: unknown[]) => unknown).apply(target, args);
      if (prop !== 'putIfAbsent') return call;
      return async (...args: unknown[]) => {
        const result = await call(...args);
        if (String(args[0]).startsWith('authority/revocation/')) {
          process.kill(process.pid, 'SIGKILL');
        }
        return result;
      };
    },
  });
}

const files = new FileBackend(join(dir, 'state'));
const backend = kill === 'kill' ? dying(files) : files;
const authority = await Authority.open({ backend, signer: service });

async function use(
  who: Identity,
  kind: 'human' | 'worker',
  scope: 'integrate' | 'review',
  paths = ['**']
) {
  const grants = [{ repo: 'app', scopes: [scope], paths: ['**'] }];
  const request = {
    service: authority.did,
    tenant: TENANT,
    principal: who.did,
    subject: who.did,
    kind,
    grants,
  };
  const { token } = await authority.issue(request, proveIssue(who, request));
  const action = { scope, tenant: TENANT, repo: 'app', paths };
  return authority.authorize(token, action, proveAction(who, token, action));
}

if (mode === 'setup') {
  const grant = (scope: string) => [
    { repo: 'app', scopes: [scope as never], paths: ['**'] },
  ];
  await authority.createTenant(TENANT, {
    admins: [admin.did],
    members: [
      { subject: integrator.did, kind: 'worker', grants: grant('integrate') },
      { subject: reviewer.did, kind: 'human', grants: grant('review') },
    ],
  });
}

if (mode === 'warm') {
  const authorization = await use(integrator, 'worker', 'integrate');
  const first = await authority.land(authorization, {
    view: 'main',
    attempt: 'warm',
    base: null,
    revision: 'rev-1',
    changedPaths: ['src/a.ts'],
  });
  // This process is done with replay nonces: FileBackend's nonce store
  // belongs to one process.
  const { READY_FILE, GO_FILE } = process.env;
  if (READY_FILE !== undefined) writeFileSync(READY_FILE, '');
  if (GO_FILE !== undefined) {
    for (let i = 0; !existsSync(GO_FILE); i++) {
      if (i > 6000) throw new Error('no go signal within 60 s');
      await Bun.sleep(5);
    }
  }
  let out: unknown;
  try {
    const next = await authority.land(authorization, {
      view: 'main',
      attempt: 'after',
      base: first.id,
      revision: 'rev-2',
      changedPaths: ['src/a.ts'],
    });
    out = { landed: next.id, version: next.version };
  } catch (error) {
    if (!(error instanceof AuthorityError)) throw error;
    out = { refused: error.code };
  }
  process.stdout.write(JSON.stringify(out));
}

if (mode === 'revoke') {
  const request = {
    service: authority.did,
    tenant: TENANT,
    actor: admin.did,
    target: { did: integrator.did },
  };
  await authority.revoke(request, proveRevoke(admin, request));
}

if (mode === 'veto') {
  await authority.veto(await use(reviewer, 'human', 'review', ['src/**']), {
    view: 'main',
    reason: 'freeze',
  });
}

if (mode === 'inspect') {
  const revocations = (await files.list('authority/revocation/')).filter(
    (key) => key.includes('/log/')
  );
  const audit = (await authority.audit(TENANT)).map(
    (record) => `${record.event} ${record.outcome}`
  );
  process.stdout.write(JSON.stringify({ revocations, audit }));
}
