import type { Identity } from '@thaddeus.run/identity';

import { HubClient } from '../../../../packages/cli/src/hub-client';
import type { Dev } from './dev';
import { type Keyless, readSource, sourceRepo, transferTo } from './source';

/**
 * Publishes `versions` to a fresh keyless repository owned by `owner` and
 * moves it into `org/repo` through the hub's signed routes, as `thaddeus hub
 * migrate` does. `owner` must be linked to an admin of `org`.
 */
export async function migrateRepo(
  dev: Dev,
  owner: Identity,
  org: string,
  repo: string,
  versions: Record<string, string | null>[],
  options: { maxRequestBodyBytes?: number } = {}
): Promise<{ source: Keyless; hub: HubClient; service: string }> {
  const name = `src/${repo}`;
  const source = await sourceRepo(owner, name, versions, options);
  const hub = new HubClient(dev.base, owner);
  const { tenant, handle } = await hub.resolve(org);
  const target = { org: handle, tenant, repo };
  const service = await hub.prepare(target, {
    server: source.url,
    repo: name,
  });
  const token = await hub.issue(target, service);
  const migration = hub.migration(target, token, service);
  const read = await readSource(source, owner, name);
  const consent = read.consent(owner, { service, tenant: org, repo });
  await migration.begin(consent, read.evidence);
  await transferTo(read, owner, migration, consent);
  await migration.verify();
  await migration.cutover(await read.latest());
  return { source, hub, service };
}
