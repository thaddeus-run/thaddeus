import { describe, expect, test } from 'bun:test';

import { type Action, canonicalGrants, type Grant } from '../src';
import {
  bytes,
  changePolicy,
  Identity,
  issue,
  member,
  policy,
  refused,
  text,
  use,
  world,
} from './helpers';

const TENANT = 'acme';

// Everything in `app` but the auth module and the environment file.
const ALL_BUT_SECRETS: Grant = {
  repo: 'app',
  scopes: ['read'],
  paths: ['**'],
  except: ['.env', 'src/auth/**'],
};

const read = (paths: string[], except?: string[]): Action => ({
  scope: 'read',
  tenant: TENANT,
  repo: 'app',
  paths,
  ...(except === undefined ? {} : { except }),
});

async function acme(grants: Grant[] = [ALL_BUT_SECRETS]) {
  const w = await world();
  const admin = Identity.create();
  const alice = Identity.create();
  await w.authority.createTenant(
    TENANT,
    policy([admin], [member(alice, 'human', grants)])
  );
  const token = await issue(w, alice, {
    tenant: TENANT,
    kind: 'human',
    grants,
  });
  return { w, admin, alice, token };
}

describe('a grant with excluded paths', () => {
  test('a file outside the exclusions is read, an excluded file or directory is refused', async () => {
    const { w, alice, token } = await acme();
    const auth = await use(w, alice, token, read(['src/a.ts']));
    expect(auth.allows('src/a.ts')).toBe(true);
    for (const path of ['.env', 'src/auth/login.ts', 'src/auth/deep/key.ts']) {
      await refused(use(w, alice, token, read([path])), 'scope_denied');
    }
    await refused(use(w, alice, token, read(['src/auth/**'])), 'scope_denied');
  });

  test('a request over a wider pattern is refused unless it leaves the exclusions out itself', async () => {
    const { w, alice, token } = await acme();
    await refused(use(w, alice, token, read(['**'])), 'scope_denied');
    await refused(use(w, alice, token, read(['src/**'])), 'scope_denied');
    // Leaving out only one of the two exclusions is not enough.
    await refused(
      use(w, alice, token, read(['**'], ['src/auth/**'])),
      'scope_denied'
    );
    const auth = await use(
      w,
      alice,
      token,
      read(['**'], ['.env', 'src/auth/**'])
    );
    expect(auth.except).toEqual(['.env', 'src/auth/**']);
    expect(auth.allows('src/a.ts')).toBe(true);
    expect(auth.allows('README.md')).toBe(true);
    expect(auth.allows('.env')).toBe(false);
    expect(auth.allows('src/auth/login.ts')).toBe(false);
    // A request may leave out more than it has to.
    const narrower = await use(
      w,
      alice,
      token,
      read(['**'], ['.env', 'src/**'])
    );
    expect(narrower.allows('src/a.ts')).toBe(false);
    expect(narrower.allows('README.md')).toBe(true);
    // Under src, only the exclusion under src has to be left out.
    const src = await use(w, alice, token, read(['src/**'], ['src/auth/**']));
    expect(src.allows('src/a.ts')).toBe(true);
    expect(src.allows('src/auth/login.ts')).toBe(false);
  });

  test('an exclusion wins over every other grant of the same scope, and leaves other scopes alone', async () => {
    const { w, alice, token } = await acme([
      ALL_BUT_SECRETS,
      // A second read grant that names the excluded directory does not
      // bring it back.
      { repo: 'app', scopes: ['read'], paths: ['src/auth/**'] },
      { repo: 'app', scopes: ['edit'], paths: ['src/**'] },
      { repo: 'other', scopes: ['read'], paths: ['**'] },
    ]);
    await refused(
      use(w, alice, token, read(['src/auth/login.ts'])),
      'scope_denied'
    );
    const edit = await use(w, alice, token, {
      scope: 'edit',
      tenant: TENANT,
      repo: 'app',
      paths: ['src/auth/login.ts'],
    });
    expect(edit.allows('src/auth/login.ts')).toBe(true);
    const other = await use(w, alice, token, {
      ...read(['**']),
      repo: 'other',
    });
    expect(other.allows('.env')).toBe(true);
  });

  test('key custody opens nothing excluded, even under a request that covers the rest', async () => {
    const w = await world();
    const admin = Identity.create();
    const alice = Identity.create();
    await w.authority.createTenant(
      TENANT,
      policy(
        [admin],
        [
          member(admin, 'human', [
            { repo: 'app', scopes: ['read', 'edit'], paths: ['**'] },
          ]),
          member(alice, 'human', [ALL_BUT_SECRETS]),
        ]
      )
    );
    const adminToken = await issue(w, admin, {
      tenant: TENANT,
      kind: 'human',
      grants: [{ repo: 'app', scopes: ['read', 'edit'], paths: ['**'] }],
    });
    const edit = await use(w, admin, adminToken, {
      scope: 'edit',
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
    });
    const env = await w.custody.seal(edit, '.env', bytes('TOKEN=1'));
    const a = await w.custody.seal(edit, 'src/a.ts', bytes('export {}'));

    const token = await issue(w, alice, {
      tenant: TENANT,
      kind: 'human',
      grants: [ALL_BUT_SECRETS],
    });
    const auth = await use(
      w,
      alice,
      token,
      read(['**'], ['.env', 'src/auth/**'])
    );
    expect(text(await w.custody.open(auth, 'src/a.ts', a))).toBe('export {}');
    await refused(w.custody.open(auth, '.env', env), 'scope_denied');
    const denied = (await w.authority.audit(TENANT)).at(-1);
    expect(denied).toMatchObject({
      event: 'plaintext.read',
      outcome: 'deny',
      paths: ['.env'],
    });
  });

  test('advancing history refuses a change to an excluded path', async () => {
    const grant: Grant = {
      repo: 'app',
      scopes: ['integrate'],
      paths: ['**'],
      except: ['deploy/**'],
    };
    const { w, alice, token } = await acme([grant]);
    const auth = await use(w, alice, token, {
      scope: 'integrate',
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
      except: ['deploy/**'],
    });
    await refused(
      w.authority.advance(auth, {
        view: 'main',
        expectedVersion: null,
        revision: 'r1',
        changedPaths: ['src/a.ts', 'deploy/prod.yml'],
      }),
      'scope_denied'
    );
    const record = await w.authority.advance(auth, {
      view: 'main',
      expectedVersion: null,
      revision: 'r1',
      changedPaths: ['src/a.ts'],
    });
    expect(record.version).toBe(0);
  });
});

describe('issuing under a grant with excluded paths', () => {
  test('a credential must carry the exclusions of the policy it is cut from', async () => {
    const { w, alice } = await acme();
    for (const grants of [
      [{ repo: 'app', scopes: ['read'] as const, paths: ['**'] }],
      [
        {
          repo: 'app',
          scopes: ['read'] as const,
          paths: ['**'],
          except: ['.env'],
        },
      ],
      [{ repo: 'app', scopes: ['read'] as const, paths: ['src/auth/a.ts'] }],
    ]) {
      await refused(
        issue(w, alice, { tenant: TENANT, kind: 'human', grants }),
        'policy_denied'
      );
    }
    // A pattern the exclusions do not touch needs none of them.
    const docs = await issue(w, alice, {
      tenant: TENANT,
      kind: 'human',
      grants: [{ repo: 'app', scopes: ['read'], paths: ['docs/**'] }],
    });
    expect(
      (await use(w, alice, docs, read(['docs/a.md']))).allows('docs/a.md')
    ).toBe(true);
  });

  test('an agent session cut from it cannot read what its member cannot', async () => {
    const { w, alice } = await acme();
    const agent = Identity.create();
    const token = await issue(w, alice, {
      tenant: TENANT,
      kind: 'agent',
      subject: agent.did,
      grants: [
        {
          repo: 'app',
          scopes: ['read'],
          paths: ['src/**'],
          except: ['src/auth/**'],
        },
      ],
    });
    await refused(
      use(w, agent, token, read(['src/auth/login.ts'])),
      'scope_denied'
    );
    expect(
      (await use(w, agent, token, read(['src/a.ts']))).allows('src/a.ts')
    ).toBe(true);
  });
});

describe('changing the exclusions', () => {
  test('an exclusion added to the policy binds a credential issued before it', async () => {
    const whole: Grant = { repo: 'app', scopes: ['read'], paths: ['**'] };
    const { w, admin, alice, token } = await acme([whole]);
    expect((await use(w, alice, token, read(['.env']))).allows('.env')).toBe(
      true
    );
    await changePolicy(
      w,
      TENANT,
      admin,
      0,
      policy([admin], [member(alice, 'human', [ALL_BUT_SECRETS])])
    );
    await refused(use(w, alice, token, read(['.env'])), 'policy_denied');
    await refused(use(w, alice, token, read(['**'])), 'policy_denied');
    const rest = await use(
      w,
      alice,
      token,
      read(['**'], ['.env', 'src/auth/**'])
    );
    expect(rest.allows('src/a.ts')).toBe(true);
  });

  test('an authorization held from before the change stops passing its check', async () => {
    const whole: Grant = { repo: 'app', scopes: ['read'], paths: ['**'] };
    const { w, admin, alice, token } = await acme([whole]);
    const held = await use(w, alice, token, read(['**']));
    await changePolicy(
      w,
      TENANT,
      admin,
      0,
      policy([admin], [member(alice, 'human', [ALL_BUT_SECRETS])])
    );
    await refused(() => w.authority.check(held), 'policy_denied');
  });

  test('a queued ticket keeps the exclusions it was queued with', async () => {
    const grant: Grant = {
      repo: 'app',
      scopes: ['execute'],
      paths: ['**'],
      except: ['deploy/**'],
    };
    const { w, alice, token } = await acme([grant]);
    const auth = await use(w, alice, token, {
      scope: 'execute',
      tenant: TENANT,
      repo: 'app',
      paths: ['**'],
      except: ['deploy/**'],
    });
    const redeemed = await w.authority.redeem(await w.authority.queue(auth));
    expect(redeemed.except).toEqual(['deploy/**']);
    expect(redeemed.allows('src/a.ts')).toBe(true);
    expect(redeemed.allows('deploy/prod.yml')).toBe(false);
  });
});

describe('the form of exclusions', () => {
  test('a grant without exclusions keeps the form it always had', () => {
    const [grant] = canonicalGrants([
      { repo: 'app', scopes: ['read'], paths: ['**'], except: [] },
    ]);
    expect(grant).toEqual({ repo: 'app', scopes: ['read'], paths: ['**'] });
    expect(Object.keys(grant ?? {})).toEqual(['repo', 'scopes', 'paths']);
  });

  test('exclusions are sorted and listed once', () => {
    const [grant] = canonicalGrants([
      {
        repo: 'app',
        scopes: ['read'],
        paths: ['**'],
        except: ['src/auth/**', '.env', '.env'],
      },
    ]);
    expect(grant?.except).toEqual(['.env', 'src/auth/**']);
  });

  test('an exclusion that is no pattern, or that covers everything, is refused', async () => {
    for (const except of [
      ['**'],
      ['../up'],
      ['/abs'],
      ['a/*/b'],
      [7],
      'src/**',
    ]) {
      await refused(
        () =>
          canonicalGrants([
            { repo: 'app', scopes: ['read'], paths: ['**'], except },
          ]),
        'malformed'
      );
    }
    const { w, alice, token } = await acme();
    await refused(
      () => use(w, alice, token, read(['**'], ['**'])),
      'malformed'
    );
  });
});
