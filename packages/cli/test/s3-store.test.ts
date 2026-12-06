import { FileBackend } from '@thaddeus.run/persist';
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run } from '../src/run';
import { openS3Backend, parseS3Url } from '../src/s3-store';

const tmp = mkdtempSync(join(tmpdir(), 'thaddeus-s3-store-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

// Runs the CLI and returns its exit code with everything it printed.
async function cli(argv: string[]): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const code = await run(argv, {
    cwd: tmp,
    home: tmp,
    out: (line) => out.push(line),
    err: () => {},
  });
  return { code, out };
}

describe('s3:// locations', () => {
  test('split into a bucket and a prefix', () => {
    expect(parseS3Url('s3://bucket')).toEqual({ bucket: 'bucket', prefix: '' });
    expect(parseS3Url('s3://bucket/a/b/')).toEqual({
      bucket: 'bucket',
      prefix: 'a/b/',
    });
    expect(() => parseS3Url('https://bucket/a')).toThrow(TypeError);
  });

  test('take the region and endpoint from flags, then the AWS variables', () => {
    const fromEnv = openS3Backend(
      's3://my-bucket/p',
      {},
      { AWS_REGION: 'eu-west-1', AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:9000' }
    );
    expect(fromEnv.location).toBe('s3://my-bucket/p/');
    const fromFlags = openS3Backend(
      's3://my-bucket',
      { region: 'auto', endpoint: 'https://a.r2.cloudflarestorage.com' },
      { AWS_REGION: 'eu-west-1' }
    );
    expect(fromFlags.location).toBe('s3://my-bucket/');
  });
});

describe('serve --s3', () => {
  test('refuses --data with --s3', async () => {
    expect(
      await cli(['serve', '--data', join(tmp, 'd'), '--s3', 's3://b-1/p'])
    ).toEqual({ code: 2, out: ['use either --data or --s3, not both'] });
  });

  test('refuses --s3-* flags without --s3', async () => {
    expect(await cli(['serve', '--s3-region', 'eu-west-1'])).toEqual({
      code: 2,
      out: ['--s3-endpoint, --s3-region and --s3-path-style need --s3'],
    });
  });

  test('refuses a location that is not s3://bucket/prefix', async () => {
    expect(await cli(['serve', '--s3', 'http://bucket/x'])).toEqual({
      code: 2,
      out: ['invalid --s3: expected s3://bucket/prefix, got http://bucket/x'],
    });
    expect(await cli(['serve', '--s3', 's3://Bad_Bucket/x'])).toEqual({
      code: 2,
      out: ['invalid --s3: invalid S3 bucket name: Bad_Bucket'],
    });
  });

  test('exits 1 when the store cannot be reached, before listening', async () => {
    const previous = {
      id: process.env.AWS_ACCESS_KEY_ID,
      secret: process.env.AWS_SECRET_ACCESS_KEY,
    };
    process.env.AWS_ACCESS_KEY_ID = 'AKIDTEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret';
    try {
      const { code, out } = await cli([
        'serve',
        '--port',
        '0',
        '--s3',
        's3://some-bucket/p/',
        '--s3-endpoint',
        'http://127.0.0.1:1',
      ]);
      expect(code).toBe(1);
      expect(out).toHaveLength(1);
      expect(out[0]).toStartWith('cannot reach s3://some-bucket/p/: ');
    } finally {
      for (const [name, value] of [
        ['AWS_ACCESS_KEY_ID', previous.id],
        ['AWS_SECRET_ACCESS_KEY', previous.secret],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('store-copy', () => {
  test('prints its usage without both locations', async () => {
    const { code, out } = await cli(['store-copy', '--from', tmp]);
    expect(code).toBe(2);
    expect(out[0]).toStartWith('usage: thaddeus store-copy --from');
  });

  test('copies a data directory into an empty one', async () => {
    const from = join(tmp, 'from');
    const to = join(tmp, 'to');
    const source = new FileBackend(from);
    await source.put('repo/acme/web/meta/repo', enc('meta'));
    await source.put('repo/acme/web/obj/1', enc('object'));
    const { code, out } = await cli(['store-copy', '--from', from, '--to', to]);
    expect(code).toBe(0);
    expect(out).toEqual([
      `copied 2 keys (10 bytes) from ${from} to ${to}, and read every key back from both to compare`,
    ]);
    const copy = new FileBackend(to);
    expect(await copy.list('')).toHaveLength(2);
    expect(await copy.get('repo/acme/web/obj/1')).toEqual(enc('object'));
    // A second copy into the same place is refused.
    const again = await cli(['store-copy', '--from', from, '--to', to]);
    expect(again.code).toBe(1);
    expect(again.out).toEqual([
      'error: the destination already holds keys; copy into an empty one',
    ]);
  });
});

describe('store-inventory and store-verify', () => {
  // A data directory holding `records`, under a fresh name.
  let stores = 0;
  async function store(records: Record<string, string>): Promise<string> {
    const dir = join(tmp, `inv-${stores++}`);
    mkdirSync(dir);
    const backend = new FileBackend(dir);
    for (const [key, value] of Object.entries(records)) {
      await backend.put(key, enc(value));
    }
    return dir;
  }

  test('print their usage without a store', async () => {
    expect((await cli(['store-inventory'])).out[0]).toStartWith(
      'usage: thaddeus store-inventory --store'
    );
    const verify = await cli(['store-verify', '--store', tmp]);
    expect(verify.code).toBe(2);
    expect(verify.out[0]).toStartWith('usage: thaddeus store-verify --store');
  });

  test('refuse a directory that does not exist instead of reading it as empty', async () => {
    const missing = join(tmp, 'no-such-store');
    const { code, out } = await cli(['store-inventory', '--store', missing]);
    expect(code).toBe(2);
    expect(out).toEqual([`no store at ${missing}: not a directory`]);
  });

  test('an inventory written beside a backup checks the restore later', async () => {
    const records = { 'repo/a/obj/1': 'one', 'repo/a/meta/repo': 'meta' };
    const live = await store(records);
    const file = join(tmp, 'backup.inventory.json');
    const inventory = await cli([
      'store-inventory',
      '--store',
      live,
      '--out',
      file,
    ]);
    expect(inventory.code).toBe(0);
    expect(inventory.out[0]).toMatch(
      new RegExp(
        `^inventoried 2 keys \\(7 bytes\\) in ${live}, digest [0-9a-f]{64}; wrote ${file}$`
      )
    );
    // An inventory is never overwritten.
    const again = await cli([
      'store-inventory',
      '--store',
      live,
      '--out',
      file,
    ]);
    expect(again.code).toBe(1);
    expect(again.out[0]).toContain('EEXIST');

    const restored = await store(records);
    const verified = await cli([
      'store-verify',
      '--store',
      restored,
      '--against',
      file,
    ]);
    expect(verified.code).toBe(0);
    expect(verified.out[0]).toStartWith(
      `match: ${restored} holds the same 2 keys (7 bytes) as ${file}, digest `
    );
    const digest = /digest ([0-9a-f]{64})/.exec(inventory.out[0])?.[1];
    expect(verified.out[0]).toEndWith(`digest ${digest}`);
  });

  test('a dual read names each missing, extra and changed key', async () => {
    const expected = await store({ same: 's', gone: 'g', edited: 'before' });
    const actual = await store({ same: 's', edited: 'after!', new: 'n' });
    const { code, out } = await cli([
      'store-verify',
      '--store',
      actual,
      '--against',
      expected,
    ]);
    expect(code).toBe(1);
    expect(out).toEqual([
      `mismatch: ${actual} lacks 1 keys of ${expected}, has 1 it does not, and 1 with different bytes`,
      '  missing "gone"',
      '  extra "new"',
      '  changed "edited"',
    ]);
  });

  test('more than 20 differences of a kind are counted, not listed', async () => {
    const records: Record<string, string> = {};
    for (let i = 0; i < 25; i++) records[`k/${i}`] = `${i}`;
    const full = await store(records);
    const empty = await store({});
    const { code, out } = await cli([
      'store-verify',
      '--store',
      empty,
      '--against',
      full,
    ]);
    expect(code).toBe(1);
    expect(out.filter((line) => line.startsWith('  missing '))).toHaveLength(
      20
    );
    expect(out.at(-1)).toBe('  ... and 5 more missing');
  });

  test('refuse an inventory file that does not add up', async () => {
    const file = join(tmp, 'bad.inventory.json');
    writeFileSync(
      file,
      JSON.stringify({
        format: 'thaddeus-store-inventory/1',
        keys: 2,
        bytes: 0,
        digest: '0'.repeat(64),
        entries: [],
      })
    );
    const { code, out } = await cli([
      'store-verify',
      '--store',
      await store({}),
      '--against',
      file,
    ]);
    expect(code).toBe(1);
    expect(out[0]).toContain('does not add up');
  });
});
