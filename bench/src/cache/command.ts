import { FileBackend, S3Backend } from '@thaddeus.run/persist';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { WORK_ROOT } from '../fixtures/cache';
import { type Host, UsageError } from '../record';
import { type CacheMeasureResult, measureCache } from './measure';

// `bench cache`: the shared object cache measurement (THA-70). It writes the
// origin traffic and read latencies of each pass to a JSON file.

export const CACHE_USAGE = `  bun src/cli.ts cache [--agents N] [--files N] [--size BYTES]
                     [--s3 s3://bucket/prefix [--s3-endpoint URL]] [--out file]
                     N agents read every file of one migrated revision through the
                     trusted service: no cache, a cold cache, a warm memory tier and
                     a warm disk tier after a restart. Counts origin gets and times
                     each read. --s3 uses a fresh sub-prefix of an existing bucket,
                     with AWS_* credentials`;

function positive(name: string, value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new UsageError(`--${name} takes a positive integer`);
  }
  return n;
}

export async function cacheCommand(
  argv: readonly string[],
  host: Host
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      agents: { type: 'string' },
      files: { type: 'string' },
      size: { type: 'string' },
      s3: { type: 'string' },
      's3-endpoint': { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  });
  if (values['s3-endpoint'] !== undefined && values.s3 === undefined) {
    throw new UsageError('--s3-endpoint needs --s3');
  }
  const match =
    values.s3 === undefined ? null : /^s3:\/\/([^/]+)\/?(.*)$/.exec(values.s3);
  if (values.s3 !== undefined && match === null) {
    throw new UsageError('--s3 takes an s3://bucket/prefix URL');
  }
  mkdirSync(WORK_ROOT, { recursive: true });
  const work = mkdtempSync(join(WORK_ROOT, 'cache-'));
  const run = `cache-${Date.now().toString(36)}/`;
  // Runs go beneath the given prefix, as a directory of it.
  const userPrefix =
    match === null || (match[2] ?? '') === ''
      ? ''
      : (match[2] ?? '').replace(/\/?$/, '/');
  const origin =
    match === null
      ? new FileBackend(join(work, 'origin'))
      : new S3Backend({
          bucket: match[1] ?? '',
          prefix: `${userPrefix}${run}`,
          region: process.env.AWS_REGION ?? 'us-east-1',
          ...(values['s3-endpoint'] === undefined
            ? {}
            : { endpoint: values['s3-endpoint'] }),
          credentials: () =>
            Promise.resolve({
              accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
              secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
              ...(process.env.AWS_SESSION_TOKEN === undefined
                ? {}
                : { sessionToken: process.env.AWS_SESSION_TOKEN }),
            }),
        });
  const originName =
    match === null
      ? 'FileBackend'
      : `S3Backend ${values['s3-endpoint'] ?? 'AWS'} s3://${match[1]}/${userPrefix}${run}`;
  let result: CacheMeasureResult;
  try {
    result = await measureCache({
      agents: positive('agents', values.agents, 8),
      files: positive('files', values.files, 200),
      size: positive('size', values.size, 4096),
      origin,
      originName,
      cacheDir: join(work, 'cache'),
      log: host.log,
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const { sha, short } = host.commit();
  const out =
    values.out === undefined
      ? join(
          host.outDir,
          `cache-${result.startedAt.slice(0, 10)}-${short}-${match === null ? 'file' : 's3'}.json`
        )
      : resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify({ commit: sha, ...result }, null, 2)}\n`
  );
  host.log(`wrote ${out}`);
  return 0;
}
