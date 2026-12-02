import type { Identity } from '@thaddeus.run/identity';
import { MemoryBackend } from '@thaddeus.run/persist';

// A keyless Thaddeus server in the test process with one repository, built
// with the migrate package's own test helpers. The hub never talks to it:
// the owner's client reads it and pushes into the hub, as the CLI does.
import {
  Author,
  keyless,
  type Keyless,
  readSource,
} from '../../../../packages/migrate/test/helpers';
import { createServer } from '../../../../packages/server/src';

export { readSource };
// From the same source files as readSource, so its Source type matches.
export {
  evidenceRecords,
  type Source,
  transferTo,
} from '../../../../packages/migrate/src';
export type { Keyless };

/**
 * Creates `name` on a fresh keyless server, owned by `owner`, with one
 * published version per entry of `versions`. `maxRequestBodyBytes` raises
 * the server's 16 MiB limits on one push and on one page it answers, for
 * versions with large files.
 */
export async function sourceRepo(
  owner: Identity,
  name: string,
  versions: Record<string, string | null>[],
  options: { maxRequestBodyBytes?: number } = {}
): Promise<Keyless> {
  return (await sourceAuthor(owner, name, versions, options)).server;
}

/**
 * sourceRepo, also returning the author, for a test that publishes more
 * versions to the same repository later.
 */
export async function sourceAuthor(
  owner: Identity,
  name: string,
  versions: Record<string, string | null>[],
  options: { maxRequestBodyBytes?: number } = {}
): Promise<{ server: Keyless; author: Author }> {
  const url = `http://keyless-${crypto.randomUUID().slice(0, 6)}.test`;
  const server =
    options.maxRequestBodyBytes === undefined
      ? keyless(url)
      : (() => {
          const s = createServer({
            backend: new MemoryBackend(),
            maxRequestBodyBytes: options.maxRequestBodyBytes,
            maxPageResponseBytes: options.maxRequestBodyBytes,
          });
          return { url, fetch: s.fetch.bind(s) };
        })();
  const author = await Author.create(server, owner, name);
  for (const files of versions) await author.publish(files);
  return { server, author };
}
