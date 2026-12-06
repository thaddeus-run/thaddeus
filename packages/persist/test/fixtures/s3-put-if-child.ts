// Runs one S3Backend.putIf for s3.test.ts, which kills this process partway
// through it. Arguments: the store prefix, the key, a file holding the new
// bytes, and the expected value as JSON, or
// "put" for a plain put. The store comes from the
// THADDEUS_TEST_S3_* variables. It prints `ready` just before the write
// starts and `done` once it returns.
import type { ExpectedValue } from '@thaddeus.run/store';
import { readFileSync } from 'node:fs';

import { s3Backend, s3TestConfig } from '../s3-env';

const [prefix, key, valueFile, expected] = process.argv.slice(2);
if (
  prefix === undefined ||
  key === undefined ||
  valueFile === undefined ||
  expected === undefined
) {
  throw new Error(
    'usage: s3-put-if-child <prefix> <key> <value file> <expected>'
  );
}
const config = s3TestConfig();
if (config === undefined) throw new Error('THADDEUS_TEST_S3_ENDPOINT is unset');
const bytes = new Uint8Array(readFileSync(valueFile));
const backend = s3Backend(config, prefix);
process.stdout.write('ready\n');
// "put" runs a plain put, for the plain backend contract's kill test.
const parsed = JSON.parse(expected) as unknown;
if (parsed === 'put') await backend.put(key, bytes);
else await backend.putIf(key, bytes, parsed as ExpectedValue);
process.stdout.write('done\n');
