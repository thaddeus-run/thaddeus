import { createFileRoute, useRouter } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { IconKey } from '@/components/icons';
import { PENDING } from '@/components/loading';
import { Command, Confirm, Empty, Page, Scroller } from '@/components/ui';
import { When } from '@/components/when';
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
  // The key the page is asking about, whether its removal is on its way,
  // and what the hub said if it refused.
  const [asking, setAsking] = useState<(typeof keys)[number] | null>(null);
  const [removing, setRemoving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  async function remove(did: string): Promise<void> {
    setRemoving(true);
    setRefused(null);
    try {
      const res = await fetch(`/api/keys/${encodeURIComponent(did)}/remove`, {
        method: 'POST',
      });
      // The dialog says the key is taken back at once, so it closes only
      // when the hub says it was.
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          message?: string;
        };
        setRefused(body.message ?? `The hub refused (${res.status}).`);
        return;
      }
      await router.invalidate();
      setAsking((now) => (now?.did === did ? null : now));
    } catch {
      setRefused('The hub could not be reached. The key is still linked.');
    } finally {
      setRemoving(false);
    }
  }
  return (
    <Page narrow>
      <div className="bar">
        <div className="flex items-baseline gap-x-2.5">
          <h1>Linked machine keys</h1>
          {keys.length > 0 && (
            <span className="text-muted">
              {`${keys.length} ${keys.length === 1 ? 'key' : 'keys'}`}
            </span>
          )}
        </div>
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
                {/* The machine's name is what a person knows it by; its key
                    and the day it was linked are for telling two apart. */}
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{k.machine}</div>
                  <div
                    className="text-muted truncate font-mono text-[12.5px]"
                    title={k.did}
                  >
                    {k.did.slice(0, 14)}…{k.did.slice(-6)}
                  </div>
                </div>
                <span className="text-muted text-[13px] max-sm:hidden">
                  Linked <When at={k.createdAt} />
                </span>
                <button
                  type="button"
                  onClick={() => setAsking(k)}
                  className="lnk lnk-warn"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <section className="panel p-5">
          <h2 className="mb-1 font-semibold">Link a machine</h2>
          <p className="text-muted mb-3">
            Run this on the machine, then confirm here the code it shows.
          </p>
          <Command>thaddeus hub login</Command>
        </section>
      </Scroller>
      <Confirm
        open={asking !== null}
        title={`Remove the key of ${asking?.machine ?? 'this machine'}?`}
        action="Remove key"
        busy={removing}
        error={refused}
        onConfirm={() => asking !== null && void remove(asking.did)}
        onCancel={() => {
          setAsking(null);
          setRefused(null);
        }}
      >
        <p>ThadHub takes back everything this key may do, at once.</p>
        <p>
          The machine itself stays logged in. Its{' '}
          <code className="text-ink font-mono text-[13px]">thaddeus</code> still
          points at this hub and is refused, until you run{' '}
          <code className="text-ink font-mono text-[13px]">
            thaddeus hub login
          </code>{' '}
          there again.{' '}
          <code className="text-ink font-mono text-[13px]">
            thaddeus hub logout
          </code>{' '}
          clears the login on the machine.
        </p>
      </Confirm>
    </Page>
  );
}
