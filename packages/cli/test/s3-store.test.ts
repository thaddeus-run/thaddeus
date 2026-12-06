import { FileBackend } from '@thaddeus.run/persist';
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
