// Reads and changes the usage limits of one organization or one user in the
// database named by HUB_DB_HOST, HUB_DB_PORT, HUB_DB_NAME, HUB_DB_USER and
// HUB_DB_PASSWORD, and prints each value before and after. The Worker reads
// the limits on every request that needs them, so a change applies at once.
//
//   moonx hub:limits -- acme
//   moonx hub:limits -- acme --storage 20GiB --transfer 100GiB
//   moonx hub:limits -- --user ada@example.com --transfer 50GiB
//   moonx hub:limits -- acme --storage default
//
// A value is a positive whole number of bytes, a number with MiB or GiB, or
// `default`, which removes the value so the default in src/server/limits.ts
// applies. Exits 2 on a bad argument, before connecting, and 1 when the
// handle or email matches nothing.
import postgres from 'postgres';

import { formatBytes, parseBytes } from '../src/lib/bytes';
import {
  DEFAULT_ORG_TRANSFER_BYTES,
  DEFAULT_STORAGE_BYTES,
  DEFAULT_USER_TRANSFER_BYTES,
} from '../src/server/limits';

const USAGE = `usage: hub:limits <handle> [--storage <bytes>] [--transfer <bytes>]
       hub:limits --user <email> [--transfer <bytes>]
A value is bytes, a number with MiB or GiB, or default.`;

function fail(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

// What the command line asks for: whose limits, and the value to set for
// each named limit (null for the default). A limit not named is left alone.
interface Request {
  readonly user: string | undefined;
  readonly handle: string | undefined;
  readonly storage: number | null | undefined;
  readonly transfer: number | null | undefined;
}

// Reads the arguments, refusing anything malformed before a connection is
// opened, so a typo never writes.
function parseArgs(args: readonly string[]): Request {
  let user: string | undefined;
  let handle: string | undefined;
  let storage: number | null | undefined;
  let transfer: number | null | undefined;
  const valueOf = (flag: string, text: string | undefined) => {
    const bytes = text === undefined ? undefined : parseBytes(text);
    if (bytes === undefined) {
      fail(`${flag} takes bytes, MiB, GiB or default, not ${String(text)}`);
    }
    return bytes;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--user') {
      // A second one would replace the first without a word.
      if (user !== undefined) fail('name one --user');
      user = args[++i];
      if (user === undefined || user === '') fail('--user takes an email');
    } else if (arg === '--storage') {
      storage = valueOf(arg, args[++i]);
    } else if (arg === '--transfer') {
      transfer = valueOf(arg, args[++i]);
    } else if (arg.startsWith('-') || handle !== undefined) {
      fail(`unexpected argument ${arg}`);
    } else {
      handle = arg;
    }
  }
  if ((user === undefined) === (handle === undefined)) {
    fail('name one organization handle or one --user');
  }
  if (user !== undefined && storage !== undefined) {
    fail('a user has a transfer limit only');
  }
  return { user, handle, storage, transfer };
}

const need = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === '') fail(`${name} must be set`);
  return value;
};

// One printed line: the limit's name padded to 10 characters and its value,
// marked "(default)" when no row sets it. With `after`, the value before,
// an arrow and the value after.
function line(
  name: string,
  before: number | null,
  fallback: number,
  after?: number | null
): string {
  const show = (v: number | null) =>
    v === null ? `${formatBytes(fallback)} (default)` : formatBytes(v);
  const now =
    after === undefined ? show(before) : `${show(before)} -> ${show(after)}`;
  return `${name.padEnd(10)}${now}`;
}

const request = parseArgs(process.argv.slice(2));
const host = need('HUB_DB_HOST');
const sql = postgres({
  host,
  port: Number(process.env.HUB_DB_PORT ?? '5432'),
  database: need('HUB_DB_NAME'),
  username: need('HUB_DB_USER'),
  password: need('HUB_DB_PASSWORD'),
  // Verified TLS, as db-migrate uses, except for a database on this machine.
  ssl: host === '127.0.0.1' || host === 'localhost' ? false : 'verify-full',
  max: 1,
  connect_timeout: 30,
  onnotice: () => undefined,
});

// postgres.js answers bigint columns as strings.
const num = (v: string | number | null | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);

try {
  if (request.user !== undefined) {
    const [found] = await sql<{ id: string }[]>`
      select id from "user" where lower(email) = ${request.user.toLowerCase()}`;
    if (found === undefined) {
      console.error(`no user has the email ${request.user}`);
      process.exitCode = 1;
    } else {
      const read = async () => {
        const [row] = await sql<{ transfer_bytes: string | null }[]>`
          select transfer_bytes from user_limit where user_id = ${found.id}`;
        return num(row?.transfer_bytes);
      };
      const before = await read();
      if (request.transfer !== undefined) {
        await sql`
          insert into user_limit (user_id, transfer_bytes)
          values (${found.id}, ${request.transfer})
          on conflict (user_id) do update
          set transfer_bytes = excluded.transfer_bytes, updated_at = now()`;
      }
      console.log(`user      ${request.user}`);
      console.log(
        line(
          'transfer',
          before,
          DEFAULT_USER_TRANSFER_BYTES,
          request.transfer === undefined ? undefined : await read()
        )
      );
    }
  } else {
    const handle = request.handle ?? '';
    const [found] = await sql<{ id: string }[]>`
      select id from organization where handle = ${handle}`;
    if (found === undefined) {
      console.error(`no organization has the handle ${handle}`);
      process.exitCode = 1;
    } else {
      const read = async () => {
        const [row] = await sql<
          { storage_bytes: string | null; transfer_bytes: string | null }[]
        >`select storage_bytes, transfer_bytes from organization_limit
          where org = ${found.id}`;
        return {
          storage: num(row?.storage_bytes),
          transfer: num(row?.transfer_bytes),
        };
      };
      const before = await read();
      const changed =
        request.storage !== undefined || request.transfer !== undefined;
      if (changed) {
        // Only the named columns change; the other keeps its value.
        const storage = request.storage === undefined ? null : request.storage;
        const transfer =
          request.transfer === undefined ? null : request.transfer;
        await sql`
          insert into organization_limit (org, storage_bytes, transfer_bytes)
          values (${found.id}, ${storage}, ${transfer})
          on conflict (org) do update set
            storage_bytes = ${
              request.storage === undefined
                ? sql`organization_limit.storage_bytes`
                : sql`excluded.storage_bytes`
            },
            transfer_bytes = ${
              request.transfer === undefined
                ? sql`organization_limit.transfer_bytes`
                : sql`excluded.transfer_bytes`
            },
            updated_at = now()`;
      }
      const after = changed ? await read() : undefined;
      console.log(`org       ${handle} (${found.id})`);
      console.log(
        line(
          'storage',
          before.storage,
          DEFAULT_STORAGE_BYTES,
          after === undefined || request.storage === undefined
            ? undefined
            : after.storage
        )
      );
      console.log(
        line(
          'transfer',
          before.transfer,
          DEFAULT_ORG_TRANSFER_BYTES,
          after === undefined || request.transfer === undefined
            ? undefined
            : after.transfer
        )
      );
    }
  }
} finally {
  await sql.end();
}
