import { createFileRoute, useRouter } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { IconKey } from '@/components/icons';
import { PENDING, Spinner } from '@/components/loading';
import { Command, Empty, Page, Scroller } from '@/components/ui';
import { getLinkedKeys } from '@/server/fns';

export const Route = createFileRoute('/_app/settings/keys')({
  head: () => ({ meta: [{ title: 'Keys · ThadHub' }] }),
  loader: () => getLinkedKeys(),
  ...PENDING,
  component: Keys,
});

function Keys(): ReactNode {
  const keys = Route.useLoaderData();
  const router = useRouter();
  // The key being removed, so its row says so until the list is back.
  const [removing, setRemoving] = useState<string | null>(null);
  async function remove(did: string): Promise<void> {
    setRemoving(did);
    try {
      await fetch(`/api/keys/${encodeURIComponent(did)}/remove`, {
        method: 'POST',
      });
      await router.invalidate();
    } finally {
      setRemoving(null);
    }
  }
  return (
    <Page narrow>
      <div className="bar">
        <h1>Linked machine keys</h1>
        {keys.length > 0 && (
          <span className="text-muted">
            {`${keys.length} ${keys.length === 1 ? 'key' : 'keys'}`}
          </span>
        )}
      </div>
      <Scroller>
        {keys.length === 0 ? (
          <Empty icon={<IconKey size={24} />} title="No machine is linked yet.">
            What a linked machine does in your organizations counts as yours.
          </Empty>
        ) : (
          <ul className="panel rows">
            {keys.map((k) => (
              <li key={k.did}>
                <span className="glyph text-accent">
                  <IconKey />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{k.machine}</div>
                  <div className="text-muted truncate text-[13px]">
                    <span className="font-mono text-[12.5px]" title={k.did}>
                      {k.did.slice(0, 14)}…{k.did.slice(-6)}
                    </span>
                    , linked {new Date(k.createdAt).toLocaleString()}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void remove(k.did)}
                  disabled={removing !== null}
                  className="btn btn-quiet btn-sm btn-warn"
                >
                  {removing === k.did && <Spinner className="size-3" />}
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="text-muted px-4 text-[13px]">
          Each machine keeps its own key. Removing a key revokes everything it
          holds at once.
        </p>
        <section className="panel p-5">
          <h2 className="mb-1 text-[15px] font-semibold tracking-tight">
            Link a machine
          </h2>
          <p className="text-muted mb-3">
            Run this on the machine, then confirm here the code it shows.
          </p>
          <Command>thaddeus hub login</Command>
        </section>
      </Scroller>
    </Page>
  );
}
