import {
  Authority,
  AuthorityError,
  type Authorization,
  type Grant,
  KeyCustody,
  LocalRootKey,
  proveAction,
  proveChangePolicy,
  proveIssue,
  type Scope,
} from '@thaddeus.run/authority';
import { Identity, PublicIdentity } from '@thaddeus.run/identity';
import {
  exportPortable,
  importPortable,
  MigrationError,
  Migrator,
  type PortableHost,
  trustedPrefix,
  verifyPortable,
} from '@thaddeus.run/migrate';
import { FileBackend } from '@thaddeus.run/persist';
import { guardNode } from '@thaddeus.run/server';
import { decodeRecord } from '@thaddeus.run/store';
import {
  checkpointId,
  checkpointKey,
  type CheckpointRecord,
  servedBy,
  Workspaces,
} from '@thaddeus.run/workspace';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { loadIdentity } from './identity';
import { CliError, usageError } from './json';
import type { CliEnv } from './run';

const scopes: Scope[] = ['read', 'edit', 'integrate'];

// Only explicit provisioning creates keys. A missing key on an existing
// host must never silently rotate the service or its root.
function hostKeys(dir: string, provision: boolean) {
  if (provision) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (readdirSync(dir).length === 0) {
      for (const key of ['service.key', 'root.key']) {
        writeFileSync(
          join(dir, key),
          crypto.getRandomValues(new Uint8Array(32)),
          { mode: 0o600, flag: 'wx' }
        );
      }
    }
  }
  const key = (name: string) => {
    const file = join(dir, name);
    if (!existsSync(file))
      throw new CliError(
        'not_found',
        `missing ${name}. Use portable provision on an empty host`
      );
    const bytes = readFileSync(file);
    if (bytes.length !== 32)
      throw new CliError('bad_credential_file', `invalid ${name}`);
    return new Uint8Array(bytes);
  };
  return {
    signer: Identity.fromSeed(key('service.key')),
    root: LocalRootKey.fromBytes(key('root.key')),
  };
}

// A new tenant gets its first local administrator. On an existing tenant
// only an admin's signed policy change can add a repository grant.
async function provision(
  authority: Authority,
  admin: Identity,
  tenant: string,
  repo: string,
  owner: string
) {
  const grant: Grant = { repo, scopes, paths: ['**'] };
  const member = { subject: owner, kind: 'human' as const, grants: [grant] };
  let policy;
  try {
    policy = authority.policy(tenant);
  } catch (error) {
    if (!(error instanceof AuthorityError && error.code === 'unknown_tenant'))
      throw error;
    await authority.createTenant(tenant, {
      admins: [admin.did],
      members: [member],
    });
    return;
  }
  const existing = policy.members.find((m) => m.subject === owner);
  if (
    existing !== undefined &&
    (existing.kind !== 'human' || existing.grants.some((g) => g.repo === repo))
  ) {
    throw new CliError(
      'exists',
      'this identity already has a role here. Review the tenant policy before changing access'
    );
  }
  const change = {
    tenant,
    service: authority.did,
    admin: admin.did,
    expectedVersion: policy.version,
    policy: {
      admins: policy.admins,
      landing: policy.landing,
      members: [
        ...policy.members.filter((m) => m.subject !== owner),
        { ...member, grants: [...(existing?.grants ?? []), grant] },
      ],
    },
  };
  await authority.changePolicy(change, proveChangePolicy(admin, change));
}

// Check workspace sharing separately. A repository grant by itself does
// not entitle the exporter to another workspace's unpublished content.
async function checkpoints(
  host: PortableHost,
  read: Authorization
): Promise<CheckpointRecord[]> {
  const { tenant, repo } = read;
  const ws = new Workspaces({ ...host, served: servedBy(new Migrator(host)) });
  const prefix = `${trustedPrefix(tenant, repo)}workspace/`;
  const records: CheckpointRecord[] = [];
  const checked = new Set<string>();
  for (const key of [...(await host.backend.list(prefix))].sort()) {
    const [id, kind] = key.slice(prefix.length).split('/');
    if (id === '' || kind !== 'checkpoint') continue;
    if (!checked.has(id)) {
      const { access } = await ws.get(read, id);
      if (
        !access.owner &&
        (!access.paths.includes('**') || access.except.length > 0)
      )
        throw new MigrationError(
          'scope_denied',
          'export requires full read access to each checkpoint'
        );
      checked.add(id);
    }
    const bytes = await host.backend.get(key);
    if (bytes === undefined)
      throw new MigrationError('incomplete', 'missing checkpoint');
    const record = decodeRecord(bytes) as CheckpointRecord;
    if (
      record.v !== 1 ||
      record.workspace !== id ||
      key !== checkpointKey(tenant, repo, id, record.seq) ||
      checkpointId(record) !== record.id
    )
      throw new MigrationError('invalid_evidence', 'invalid checkpoint');
    records.push(record);
  }
  return records;
}

function parsePortable(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      owner: { type: 'string' },
      to: { type: 'string' },
      from: { type: 'string' },
      out: { type: 'string' },
      in: { type: 'string' },
      yes: { type: 'boolean' },
    },
  });
  const [step, name] = positionals;
  const [tenant, repo] = name?.split('/') ?? [];
  const usage = () => usageError("see 'thaddeus help portable' for usage");
  if (
    positionals.length !== 2 ||
    !name?.includes('/') ||
    tenant === '' ||
    repo === '' ||
    name !== `${tenant}/${repo}` ||
    !values.host ||
    Object.values(values).includes('')
  )
    throw usage();
  const target = { name, tenant, repo, host: values.host };
  const count = Object.keys(values).length;
  switch (step) {
    case 'provision':
      if (count === 2 && values.owner)
        return {
          ...target,
          step,
          owner: PublicIdentity.fromDid(values.owner).did,
        } as const;
      break;
    case 'export':
      if (count === 3 && values.to && values.out)
        return { ...target, step, to: values.to, out: values.out } as const;
      break;
    case 'import':
      if (count === 3 && values.from && values.in)
        return { ...target, step, from: values.from, in: values.in } as const;
      break;
    case 'verify':
      if (count === 2 && values.from)
        return { ...target, step, from: values.from } as const;
      break;
    case 'rollback':
      if (values.yes !== true)
        throw new CliError(
          'confirmation_required',
          'portable rollback requires --yes'
        );
      if (count === 2) return { ...target, step } as const;
  }
  throw usage();
}

export async function runPortable(
  args: string[],
  env: CliEnv,
  io: {
    json: boolean;
    emit: (value: unknown) => void;
    out: (line: string) => void;
  }
): Promise<number> {
  const command = parsePortable(args);
  const { step, name, tenant, repo } = command;
  const dir = resolve(env.cwd, command.host);
  const user = loadIdentity(env.home);
  const { signer, root } = hostKeys(dir, step === 'provision');
  const guard = await guardNode(new FileBackend(join(dir, 'state')));
  try {
    const { backend } = guard;
    const authority = await Authority.open({ backend, signer });
    const custody = new KeyCustody({ authority, backend, root });
    const host = { backend, authority, custody, signer };
    if (step === 'provision') {
      await provision(authority, user, tenant, repo, command.owner);
      if (io.json)
        io.emit({ service: signer.did, owner: command.owner, tenant, repo });
      else io.out(signer.did);
      return 0;
    }
    const requested: Scope[] =
      step === 'import' ? scopes : [step === 'rollback' ? 'integrate' : 'read'];
    const request = {
      tenant,
      service: signer.did,
      principal: user.did,
      subject: user.did,
      kind: 'human' as const,
      grants: [{ repo, scopes: requested, paths: ['**'] }],
    };
    const { token } = await authority.issue(request, proveIssue(user, request));
    const authorize = (scope: Scope) => {
      const action = { tenant, repo, scope, paths: ['**'] };
      return authority.authorize(
        token,
        action,
        proveAction(user, token, action)
      );
    };
    if (step === 'rollback') {
      const integrate = await authorize('integrate');
      const migrator = new Migrator(host);
      if ((await migrator.status(tenant, repo))?.portable === undefined)
        throw new MigrationError(
          'wrong_state',
          'rollback requires a portable import'
        );
      const result = await migrator.rollback(integrate);
      if (io.json) io.emit(result);
      else io.out(`${name} rolled back`);
      return 0;
    }
    const read = await authorize('read');
    let report;
    if (step === 'export') {
      const result = await exportPortable(host, read, {
        owner: user,
        to: command.to,
        checkpoints: await checkpoints(host, read),
      });
      writeFileSync(resolve(env.cwd, command.out), result.archive, {
        mode: 0o600,
        flag: 'wx',
      });
      report = result.report;
    } else if (step === 'import') {
      const auth = {
        read,
        edit: await authorize('edit'),
        integrate: await authorize('integrate'),
      };
      report = await importPortable(
        host,
        auth,
        readFileSync(resolve(env.cwd, command.in), 'utf8'),
        command.from
      );
    } else {
      report = await verifyPortable(host, read, command.from);
    }
    if (io.json) io.emit(report);
    else {
      io.out(`${name}  ${report.source} -> ${report.destination}`);
      io.out(
        `${report.versions} versions, ${report.files} file versions, ${report.checkpoints} checkpoints, ${report.audit} audit records, policy v${report.policyVersion}`
      );
      io.out(`verified signatures and content  ${report.fingerprint}`);
      io.out(
        'Source identities, workspace shares, grants and landing rules are historical. Provision access and rules separately.'
      );
    }
    return 0;
  } finally {
    await guard.release();
  }
}
