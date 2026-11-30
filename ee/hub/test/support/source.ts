import type { Identity } from '@thaddeus.run/identity';

// A keyless Thaddeus server in the test process with one repository, built
// with the migrate package's own test helpers. The hub never talks to it:
// the owner's client reads it and pushes into the hub, as the CLI does.
import {
  Author,
  keyless,
  type Keyless,
  readSource,
} from '../../../../packages/migrate/test/helpers';

export { readSource };
// From the same source files as readSource, so its Source type matches.
export { transferTo } from '../../../../packages/migrate/src';
export type { Keyless };

/**
 * Creates `name` on a fresh keyless server, owned by `owner`, with one
 * published version per entry of `versions`.
 */
export async function sourceRepo(
  owner: Identity,
  name: string,
  versions: Record<string, string | null>[]
): Promise<Keyless> {
  const server = keyless(
    `http://keyless-${crypto.randomUUID().slice(0, 6)}.test`
  );
  const author = await Author.create(server, owner, name);
  for (const files of versions) await author.publish(files);
  return server;
}
