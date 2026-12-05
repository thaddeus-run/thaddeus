import { hydrateRoot } from 'react-dom/client';

import { HintTable } from './hint-gallery';

// The browser side of test/hint.test.tsx: hydrates the server's markup in
// #root, as a hub page hydrates, so the hint's handlers run.
const root = document.getElementById('root');
if (root === null) throw new Error('no #root to hydrate');
hydrateRoot(root, <HintTable />);
