import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { checkReleaseVersions } from '../scripts/check-release-version';
import { nightlyVersion } from '../scripts/nightly-version';
import { setReleaseVersion } from '../scripts/set-release-version';
import { loadCliConfig, saveCliConfig } from '../src/config';
import { run } from '../src/run';
import {
  assetTarget,
  channelOf,
  installKind,
  RELEASES_API,
  RELEASES_DOWNLOAD,
  replaceFile,
} from '../src/update';
import { VERSION } from '../src/version';
import { releaseFixture } from './release-fixture';

const repoRoot = resolve(import.meta.dir, '../../..');
const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-dist-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const host = assetTarget(process.platform, process.arch);
if (host === null) throw new Error('no release target for this test host');
const { suffix, ext } = host;

interface FakeRelease {
  tag: string;
  prerelease: boolean;
  assets: Record<string, string>;
}

function makeRelease(
  tag: string,
  files: Record<string, string>,
  prerelease = false
): FakeRelease {
  const sums = Object.entries(files)
    .map(
      ([name, body]) =>
        `${createHash('sha256').update(body).digest('hex')}  ${name}`
    )
    .join('\n');
  return { tag, prerelease, assets: { ...files, SHA256SUMS: sums } };
}

function updateHarness(releases: FakeRelease[]) {
  const root = mkdtempSync(join(tmp, 'upd-'));
  const home = join(root, 'home');
  const bin = join(root, '.thaddeus', 'bin');
  mkdirSync(home);
  mkdirSync(bin, { recursive: true });
  const cli = join(bin, `thaddeus${ext}`);
  const tui = join(bin, `lazythad${ext}`);
  writeFileSync(cli, 'old cli');
  writeFileSync(tui, 'old tui');
  if (ext === '') symlinkSync(`thaddeus${ext}`, join(bin, 'thad'));
  const out: string[] = [];
  const requested: string[] = [];
  const fetchImpl = (req: Request): Promise<Response> => {
    requested.push(req.url);
    if (req.url === `${RELEASES_API}/latest`) {
      const latest = releases.find((r) => !r.prerelease);
      return Promise.resolve(
        latest === undefined
          ? new Response('not found', { status: 404 })
          : Response.json({ tag_name: latest.tag })
      );
    }
    if (req.url === `${RELEASES_API}?per_page=30`) {
      return Promise.resolve(
        Response.json(releases.map((r) => ({ tag_name: r.tag })))
      );
    }
    const prefix = `${RELEASES_DOWNLOAD}/`;
    const [tag, asset] = req.url.slice(prefix.length).split('/');
    const body = req.url.startsWith(prefix)
      ? releases.find((r) => r.tag === tag)?.assets[asset]
      : undefined;
    return Promise.resolve(
      body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(body)
    );
  };
  return {
    home,
    bin,
    cli,
    tui,
    out,
    requested,
    env: {
      cwd: home,
      home,
      execPath: cli,
      fetchImpl,
      out: (l: string) => out.push(l),
    },
  };
}

function runInstallSh(
  name: string,
  releases: string,
  env: Record<string, string>,
  preSetup?: (prefix: string) => void
) {
  const dir = join(tmp, name);
  const fakeBin = join(dir, 'fake-bin');
  const prefix = join(dir, 'prefix');
  mkdirSync(join(dir, 'home'), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  preSetup?.(prefix);
  writeFileSync(join(dir, 'releases.json'), releases);
  const log = join(dir, 'urls.log');
  writeFileSync(log, '');
  writeFileSync(
    join(fakeBin, 'uname'),
    `#!/bin/sh\ncase "$1" in\n  -s) printf 'Linux\\n' ;;\n  -m) printf 'x86_64\\n' ;;\nesac\n`
  );
  writeFileSync(
    join(fakeBin, 'curl'),
    [
      '#!/bin/sh',
      "out=''; url=''",
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in -o) out="$2"; shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac',
      'done',
      `printf '%s\\n' "$url" >> '${log}'`,
      'case "$url" in',
      `  */releases\\?per_page=30) cat '${join(dir, 'releases.json')}' ;;`,
      `  */releases/latest) printf '{"tag_name": "v0.1.10-alpha"}' ;;`,
      '  */SHA256SUMS) exit 22 ;;',
      `  *) [ -n "$out" ] && printf '#!/bin/sh\\n' > "$out" ;;`,
      'esac',
      '',
    ].join('\n')
  );
  chmodSync(join(fakeBin, 'uname'), 0o755);
  chmodSync(join(fakeBin, 'curl'), 0o755);
  const { THADDEUS_VERSION: _v, THADDEUS_CHANNEL: _c, ...base } = process.env;
  const res = Bun.spawnSync({
    cmd: ['/bin/sh', join(repoRoot, 'install.sh')],
    env: {
      ...base,
      HOME: join(dir, 'home'),
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      THADDEUS_INSTALL: prefix,
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: res.exitCode,
    stderr: res.stderr.toString(),
    urls: readFileSync(log, 'utf8').split('\n').filter(Boolean),
    prefix,
  };
}

describe('nightly versioning and setReleaseVersion', () => {
  test('nightlyVersion formats, validates, runs as CLI, and setReleaseVersion updates only shared release files', async () => {
    const NIGHTLY = '0.1.11-nightly.20261017.42';
    expect(
      nightlyVersion('0.1.10-alpha', new Date('2026-10-17T23:30:00Z'), 42)
    ).toBe(NIGHTLY);
    expect(nightlyVersion('1.2.3', new Date('2026-01-02T00:00:00Z'), 7)).toBe(
      '1.2.4-nightly.20260102.7'
    );
    expect(() => nightlyVersion('v1.2', new Date(), 1)).toThrow();
    for (const r of [0, -1, 1.5, Number.NaN]) {
      expect(() => nightlyVersion('1.2.3', new Date(), r)).toThrow('run');
    }

    const cli = Bun.spawnSync({
      cmd: [
        process.execPath,
        resolve(import.meta.dir, '../scripts/nightly-version.ts'),
        '--base',
        '0.1.10-alpha',
        '--date',
        '2026-10-17T23:30:00Z',
        '--run',
        '42',
      ],
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout.toString()).toBe(`${NIGHTLY}\n`);

    const root = releaseFixture(tmp);
    const lock = (local: string) =>
      [
        '[[package]]\nname = "anyhow"\nversion = "1.2.3-alpha"\nsource = "registry+https://x"',
        `[[package]]\nname = "lazythad"\nversion = "${local}"`,
        '[[package]]\nname = "lazythad"\nversion = "1.2.3-alpha"\nsource = "registry+https://x"\n',
      ].join('\n\n');
    writeFileSync(join(root, 'lazythad/Cargo.lock'), lock('1.2.3-alpha'));
    await setReleaseVersion(root, NIGHTLY);
    expect(checkReleaseVersions(root, `v${NIGHTLY}`)).toBe(NIGHTLY);
    expect(readFileSync(join(root, 'lazythad/Cargo.lock'), 'utf8')).toBe(
      lock(NIGHTLY)
    );
    expect(readFileSync(join(root, 'apps/docs/package.json'), 'utf8')).toBe(
      '{"version":"0.0.0"}'
    );

    const badRoot = releaseFixture(tmp);
    for (const bad of ['v1.2.3', '1.2', '1.2.3"']) {
      expect(
        await setReleaseVersion(badRoot, bad).then(
          () => {
            throw new Error('expected rejection');
          },
          (err: unknown) => String(err)
        )
      ).toContain('invalid release version');
    }
    expect(checkReleaseVersions(badRoot)).toBe('1.2.3-alpha');
  });
});

describe('thaddeus update and atomic replacement', () => {
  const NEXT_RELEASE = makeRelease('v9.0.0-alpha', {
    [`thaddeus-${suffix}${ext}`]: 'release cli',
    [`lazythad-${suffix}${ext}`]: 'release tui',
  });
  const NEXT_NIGHTLY = makeRelease(
    'v9.0.1-nightly.20261018.7',
    {
      [`thaddeus-${suffix}${ext}`]: 'nightly cli',
      [`lazythad-${suffix}${ext}`]: 'nightly tui',
    },
    true
  );

  test('installs release and nightly, persists channel, skips up-to-date, and rejects tampered checksums', async () => {
    const h = updateHarness([NEXT_NIGHTLY, NEXT_RELEASE]);
    expect(
      await run(['update', '--channel', 'release', '--check'], h.env)
    ).toBe(0);
    expect(readFileSync(h.cli, 'utf8')).toBe('old cli');
    expect(await run(['update', '--channel', 'release'], h.env)).toBe(0);
    expect(readFileSync(h.cli, 'utf8')).toBe('release cli');
    expect(readFileSync(h.tui, 'utf8')).toBe('release tui');
    if (ext === '') {
      expect(readFileSync(join(h.bin, 'thad'), 'utf8')).toBe('release cli');
    }

    const n = updateHarness([NEXT_NIGHTLY, NEXT_RELEASE]);
    saveCliConfig(n.home, { defaultServer: 'https://example.test' });
    expect(await run(['update', '--channel', 'nightly'], n.env)).toBe(0);
    expect(readFileSync(n.cli, 'utf8')).toBe('nightly cli');
    expect(loadCliConfig(n.home)).toEqual({
      defaultServer: 'https://example.test',
      channel: 'nightly',
    });
    n.out.length = 0;
    expect(await run(['update', '--check'], n.env)).toBe(0);
    expect(n.out[0]).toContain('channel nightly');

    const cur = updateHarness([makeRelease(`v${VERSION}`, {})]);
    expect(await run(['update', '--channel', 'release'], cur.env)).toBe(0);
    expect(cur.out.at(-1)).toBe('already up to date');
    expect(cur.requested.some((u) => u.startsWith(RELEASES_DOWNLOAD))).toBe(
      false
    );

    const bad = makeRelease('v9.0.0-alpha', {
      [`thaddeus-${suffix}${ext}`]: 'release cli',
      [`lazythad-${suffix}${ext}`]: 'release tui',
    });
    bad.assets[`lazythad-${suffix}${ext}`] = 'tampered';
    const b = updateHarness([bad]);
    expect(await run(['update', '--channel', 'release'], b.env)).toBe(1);
    expect(b.out.at(-1)).toContain('checksum mismatch');
    expect(readFileSync(b.cli, 'utf8')).toBe('old cli');
    expect(readFileSync(b.tui, 'utf8')).toBe('old tui');
  });

  test('detects npm/source installs, rejects bad channel, and rolls back replaceFile failures', async () => {
    expect(channelOf('0.1.12-nightly.20261018.42')).toBe('nightly');
    expect(channelOf('0.1.11-alpha')).toBe('release');
    expect(installKind('/home/u/.thaddeus/bin/thaddeus')).toBe('binary');
    expect(
      installKind('/usr/lib/node_modules/@thaddeus.run/cli/bin/thaddeus')
    ).toBe('npm');
    expect(installKind('/home/u/.proto/tools/bun/1.3.14/bin/bun')).toBe(
      'source'
    );

    const h = updateHarness([NEXT_NIGHTLY, NEXT_RELEASE]);
    expect(await run(['update', '--channel', 'beta'], h.env)).toBe(2);
    const npmBin = join(h.home, 'node_modules', '@thaddeus.run', 'cli', 'bin');
    mkdirSync(npmBin, { recursive: true });
    const npmCli = join(npmBin, `thaddeus${ext}`);
    writeFileSync(npmCli, 'npm cli');
    expect(
      await run(['update', '--channel', 'nightly'], {
        ...h.env,
        execPath: npmCli,
      })
    ).toBe(1);
    expect(h.out).toContain(
      '  npm install -g @thaddeus.run/cli@nightly @thaddeus.run/lazythad@nightly'
    );

    const d1 = mkdtempSync(join(tmp, 'rep-posix-'));
    const blocked = join(d1, 'thaddeus');
    mkdirSync(blocked);
    writeFileSync(join(blocked, 'keep'), '');
    expect(() =>
      replaceFile(blocked, new TextEncoder().encode('new'), false)
    ).toThrow();
    expect(readdirSync(d1)).toEqual(['thaddeus']);

    const d2 = mkdtempSync(join(tmp, 'rep-win-'));
    const exe = join(d2, 'thaddeus.exe');
    writeFileSync(exe, 'old');
    expect(() =>
      replaceFile(exe, new TextEncoder().encode('new'), true, (from, to) => {
        if (from.includes('.update-')) throw new Error('EBUSY');
        renameSync(from, to);
      })
    ).toThrow('EBUSY');
    expect(readFileSync(exe, 'utf8')).toBe('old');
    replaceFile(exe, new TextEncoder().encode('new'), true);
    expect(readFileSync(exe, 'utf8')).toBe('new');
    expect(readFileSync(`${exe}.old`, 'utf8')).toBe('old');
  });
});

describe('install.sh and docker-entrypoint.sh', () => {
  const RELEASES = JSON.stringify([
    { tag_name: 'v0.1.11-alpha', prerelease: false },
    { tag_name: 'v0.1.12-nightly.20261018.43', prerelease: true },
  ]);
  const DL = 'https://github.com/thaddeus-run/thaddeus/releases/download';

  test('install.sh creates thad symlink, rejects alias dir conflict, and resolves channels safely', () => {
    const ok = runInstallSh('inst-ok', RELEASES, {
      THADDEUS_VERSION: 'v-test',
    });
    expect(ok.exitCode).toBe(0);
    const alias = join(ok.prefix, 'bin', 'thad');
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(readlinkSync(alias)).toBe('thaddeus');

    const conflict = runInstallSh(
      'inst-conflict',
      RELEASES,
      { THADDEUS_VERSION: 'v-test' },
      (p) => mkdirSync(join(p, 'bin', 'thad'), { recursive: true })
    );
    expect(conflict.exitCode).not.toBe(0);
    expect(existsSync(join(conflict.prefix, 'bin', 'thaddeus'))).toBe(false);

    const def = runInstallSh('inst-def', RELEASES, {});
    expect(def.exitCode).toBe(0);
    expect(def.urls).toContain(`${DL}/v0.1.10-alpha/thaddeus-linux-x64`);

    const nightly = runInstallSh('inst-nightly', RELEASES, {
      THADDEUS_CHANNEL: 'nightly',
    });
    expect(nightly.exitCode).toBe(0);
    expect(nightly.urls).toContain(
      `${DL}/v0.1.12-nightly.20261018.43/thaddeus-linux-x64`
    );

    const noNightly = runInstallSh(
      'inst-none',
      JSON.stringify([{ tag_name: 'v0.1.10-alpha' }]),
      { THADDEUS_CHANNEL: 'nightly' }
    );
    expect(noNightly.exitCode).not.toBe(0);
    expect(noNightly.stderr).toContain('no nightly release');

    const pinned = runInstallSh('inst-pin', RELEASES, {
      THADDEUS_CHANNEL: 'nightly',
      THADDEUS_VERSION: 'v0.1.9-alpha',
    });
    expect(pinned.exitCode).toBe(0);
    expect(pinned.urls.some((u) => u.includes('api.github.com'))).toBe(false);

    const unknown = runInstallSh('inst-unk', RELEASES, {
      THADDEUS_CHANNEL: 'beta',
    });
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stderr).toContain("unknown THADDEUS_CHANNEL 'beta'");
  });

  test('docker-entrypoint.sh forwards managed KMS and S3 settings without legacy --host', () => {
    const bin = join(tmp, 'ep-bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'id'),
      '#!/bin/sh\nif [ "${1:-}" = "-u" ]; then echo 10001; else exec /usr/bin/id "$@"; fi\n'
    );
    writeFileSync(
      join(bin, 'thaddeus'),
      '#!/bin/sh\nprintf "arg=<%s>\\n" "$@"\n'
    );
    chmodSync(join(bin, 'id'), 0o755);
    chmodSync(join(bin, 'thaddeus'), 0o755);

    const kms = Bun.spawnSync(
      ['/bin/sh', join(repoRoot, 'docker-entrypoint.sh')],
      {
        env: {
          ...process.env,
          PATH: `${bin}:/usr/bin:/bin`,
          PORT: '4321',
          THADDEUS_DATA: join(tmp, 'ep-data'),
          THADDEUS_ATTESTATION_AWS_KMS_KEY_ARN:
            'arn:aws:kms:eu-west-1:123456789012:key/test-key',
          THADDEUS_ATTESTATION_RATE_LIMIT: '7',
          THADDEUS_TRUST_HOSTS: 'did:key:first,did:key:second',
          THADDEUS_HOST: '1',
        },
      }
    );
    expect(kms.exitCode).toBe(0);
    const kmsOut = kms.stdout.toString();
    expect(kmsOut).toContain('arg=<--attestation-aws-kms-key-arn>');
    expect(kmsOut).toContain('arg=<--trust-host>\narg=<did:key:second>');
    expect(kmsOut).not.toContain('--host');
    expect(kmsOut).not.toContain('arg=<init>');

    const s3 = Bun.spawnSync(
      ['/bin/sh', join(repoRoot, 'docker-entrypoint.sh')],
      {
        env: {
          ...process.env,
          PATH: `${bin}:/usr/bin:/bin`,
          PORT: '4321',
          THADDEUS_DATA: join(tmp, 'ep-data'),
          THADDEUS_S3: 's3://my-bucket/thaddeus/',
          THADDEUS_S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
          THADDEUS_S3_REGION: 'auto',
          THADDEUS_S3_PATH_STYLE: '1',
          THADDEUS_MIN_MERGES: '3',
          THADDEUS_REPO_CACHE_BYTES: '1048576',
        },
      }
    );
    expect(s3.exitCode).toBe(0);
    const s3Out = s3.stdout.toString();
    expect(s3Out).toContain('arg=<--s3>\narg=<s3://my-bucket/thaddeus/>');
    expect(s3Out).toContain('arg=<--s3-path-style>');
    expect(s3Out).toContain('arg=<--repo-cache-bytes>\narg=<1048576>');
    expect(s3Out).not.toContain('--data');
  });
});
