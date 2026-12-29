import { getRouteApi, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { open, SegHere } from './repo-header';

const app = getRouteApi('/_app');

// An organization's name and handle and the pages its admins can open. The name comes from the
// rail's data, since the pages themselves are loaded by handle.
export function OrgHeader(props: {
  readonly org: string;
  readonly current: 'members' | 'agents' | 'usage' | 'general';
}): ReactNode {
  const { org, current } = props;
  const name =
    app.useRouteContext().orgs.find((o) => o.org === org)?.name ?? '';
  return (
    <div className="ctx">
      {name !== '' && name !== org && (
        <span className="text-[15px] font-semibold tracking-tight">{name}</span>
      )}
      <span className="text-muted font-mono text-[13px]">{org}</span>
      <nav className="seg" aria-label="Organization">
        <Link
          to="/$org/settings/members"
          params={{ org }}
          {...open(current === 'members')}
        >
          {current === 'members' && <SegHere id={`seg-org:${org}`} />}
          Members
        </Link>
        <Link
          to="/$org/settings/agents"
          params={{ org }}
          {...open(current === 'agents')}
        >
          {current === 'agents' && <SegHere id={`seg-org:${org}`} />}
          Agents
        </Link>
        <Link
          to="/$org/settings/usage"
          params={{ org }}
          {...open(current === 'usage')}
        >
          {current === 'usage' && <SegHere id={`seg-org:${org}`} />}
          Usage
        </Link>
        <Link
          to="/$org/settings/general"
          params={{ org }}
          {...open(current === 'general')}
        >
          {current === 'general' && <SegHere id={`seg-org:${org}`} />}
          Settings
        </Link>
      </nav>
    </div>
  );
}
