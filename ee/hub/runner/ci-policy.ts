import {
  assertPath,
  assertPattern,
  checkTarget,
  type CheckTarget,
} from '@thaddeus.run/authority';
import { PublicIdentity, ready } from '@thaddeus.run/identity';
import { address, encodeRecord } from '@thaddeus.run/store';
import { CALL_FILES } from '@thaddeus.run/workspace';
import * as S from 'effect/Schema';

export const MAX_CI_CHECKS = 32;

const count = (maximum: number) =>
  S.Int.check(S.isBetween({ minimum: 1, maximum }));
const check = S.Struct({
  name: S.String.check(S.isPattern(/^[a-zA-Z0-9._-]{1,64}$/)),
  args: S.NonEmptyArray(S.String),
  files: S.Array(S.String),
  query: S.optionalKey(S.Literals(['paths', 'diff'])),
});
const policy = S.Struct({
  tenant: S.NonEmptyString,
  concurrency: count(32),
  revertsPerHour: count(100),
  repositories: S.NonEmptyArray(
    S.Struct({
      repo: S.NonEmptyString,
      view: S.NonEmptyString,
      worker: S.NonEmptyString,
      reviewer: S.NonEmptyString,
      beforeLand: S.Array(S.String),
      bisectSteps: count(32),
      leaseMs: count(600_000),
      autoRevert: S.Boolean,
      checks: S.NonEmptyArray(check),
    })
  ),
});
export type OrgCI = typeof policy.Type;
export type RepoCI = OrgCI['repositories'][number];
export type Check = typeof check.Type;

// Hub and the runner independently bind the signed result to what ran.
// The nonce prevents an old delivery from satisfying a new lease.
export function ciTarget(
  target: Pick<
    CheckTarget,
    'base' | 'revision' | 'checkpoint' | 'runner' | 'attempt'
  >,
  runtime: string,
  nonce: string,
  args: readonly string[],
  files: { path: string; bytes: Uint8Array }[]
) {
  return checkTarget({
    checkpoint: {
      id: target.checkpoint,
      revision: target.revision,
      base: { head: target.base },
    },
    runner: target.runner,
    attempt: target.attempt,
    command: { cwd: '.', argv: ['bun', ...args] },
    environment: address(
      encodeRecord([
        runtime,
        nonce,
        files.map((f) => [f.path, address(f.bytes)]),
      ])
    ),
  });
}

// Validate operator policy before binding it. Neither a checkout nor a worker
// can change the command, authorize itself or raise an organization's limits.
export async function ciBinding(
  value: string | undefined
): Promise<Record<string, string>> {
  if (!value) return {};
  await ready();
  const orgs = S.decodeUnknownSync(S.Array(policy), {
    onExcessProperty: 'error',
  })(JSON.parse(value));
  const unique = (names: readonly string[]) => {
    if (new Set(names).size !== names.length)
      throw new Error('Duplicate CI policy');
  };
  unique(orgs.map((o) => o.tenant));
  for (const org of orgs) {
    unique(org.repositories.map((r) => r.repo));
    for (const r of org.repositories) {
      PublicIdentity.fromDid(r.worker);
      PublicIdentity.fromDid(r.reviewer);
      if (r.worker === r.reviewer || r.checks.length > MAX_CI_CHECKS)
        throw new Error('Invalid CI reviewer or check count');
      r.beforeLand.forEach((p) => assertPattern(p));
      unique(r.checks.map((c) => c.name));
      for (const c of r.checks) {
        const paths = [...c.files, ...(c.query ? ['ci-input.json'] : [])];
        if (paths.length === 0 || paths.length > CALL_FILES)
          throw new Error('Invalid CI inputs');
        unique(paths);
        paths.forEach((p) => assertPath(p));
      }
    }
  }
  return { HUB_POST_LAND: JSON.stringify(orgs) };
}
