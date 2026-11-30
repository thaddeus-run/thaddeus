import { FileTree, useFileTree } from '@pierre/trees/react';
import { useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';

type Status = 'added' | 'deleted' | 'modified';

// The repository's files as a tree. Choosing a file opens it, or, on the
// change page, scrolls to its diff.
export function RepoTree(props: {
  readonly paths: readonly string[];
  readonly selected?: string;
  readonly statuses?: readonly { path: string; status: Status }[];
  readonly onOpen?: (path: string) => void;
  readonly org: string;
  readonly repo: string;
}): ReactNode {
  const navigate = useNavigate();
  const { model } = useFileTree({
    paths: props.paths,
    flattenEmptyDirectories: true,
    initialExpansion: props.paths.length > 2_000 ? 'closed' : 'open',
    initialSelectedPaths: props.selected === undefined ? [] : [props.selected],
    search: true,
    ...(props.statuses === undefined ? {} : { gitStatus: props.statuses }),
    onSelectionChange: (selected) => {
      const path = selected[0];
      if (path === undefined || !props.paths.includes(path)) return;
      if (props.onOpen !== undefined) {
        props.onOpen(path);
        return;
      }
      void navigate({
        to: '/$org/$repo/tree/$',
        params: { org: props.org, repo: props.repo, _splat: path },
      });
    },
  });
  return <FileTree model={model} style={{ height: '100%' }} />;
}
