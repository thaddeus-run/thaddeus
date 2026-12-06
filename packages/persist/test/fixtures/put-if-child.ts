// Runs one FileBackend.putIf for conditional-writes.test.ts, which kills this
// process partway through it. Arguments: the backend root, the key, a file
// holding the new bytes, and the expected value as JSON, or
// "put" for a plain put. It prints `ready`
// just before the write starts and `done` once it returns.
import type { ExpectedValue } from '@thaddeus.run/store';
import { readFileSync } from 'node:fs';

import { FileBackend } from '../../src/file';

const [root, key, valueFile, expected] = process.argv.slice(2);
if (
  root === undefined ||
  key === undefined ||
  valueFile === undefined ||
  expected === undefined
) {
  throw new Error('usage: put-if-child <root> <key> <value file> <expected>');
}
const bytes = new Uint8Array(readFileSync(valueFile));
const backend = new FileBackend(root);
process.stdout.write('ready\n');
// "put" runs a plain put, for the plain backend contract's kill test.
const parsed = JSON.parse(expected) as unknown;
if (parsed === 'put') await backend.put(key, bytes);
else await backend.putIf(key, bytes, parsed as ExpectedValue);
process.stdout.write('done\n');
