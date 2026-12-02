import { FileTree, useFileTree } from '@pierre/trees/react';
import { useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';

type Status = 'added' | 'deleted' | 'modified';

// Every directory above a path, outermost first: `a/b/c.ts` gives a, a/b.
function ancestors(path: string): string[] {
  const segments = path.split('/').slice(0, -1);
  return segments.map((_, i) => segments.slice(0, i + 1).join('/'));
}

// The folders to open for the address `selected`: the ones above an open
// file, or a folder's own path and the ones above it when the address names
// a folder.
function opened(paths: readonly string[], selected: string): string[] {
  return paths.includes(selected)
    ? ancestors(selected)
    : [...ancestors(selected), selected];
}

// The repository's files as a tree. Choosing a file opens it, or, on the
// change page, scrolls to its diff.
//
// On the file page every folder starts closed, except the ones that lead to
// the open file or folder, so the selection is in view. `at` is the version the page
// is pinned to, and opening another file keeps it. The change page lists
// only the files a version changed and passes `statuses`; there the tree
// starts open, because the list of changed files is the point of it.
export function RepoTree(props: {
  readonly paths: readonly string[];
  readonly selected?: string;
  readonly statuses?: readonly { path: string; status: Status }[];
  readonly onOpen?: (path: string) => void;
  readonly org: string;
  readonly repo: string;
  readonly at?: number;
}): ReactNode {
  const navigate = useNavigate();
  const changes = props.statuses !== undefined;
  const { model } = useFileTree({
    paths: props.paths,
    flattenEmptyDirectories: true,
    initialExpansion:
      changes && props.paths.length <= 2_000 ? 'open' : 'closed',
    ...(changes || props.selected === undefined
      ? {}
      : { initialExpandedPaths: opened(props.paths, props.selected) }),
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
        search: props.at === undefined ? {} : { at: props.at },
      });
    },
  });
  return <FileTree model={model} style={{ height: '100%' }} />;
}
