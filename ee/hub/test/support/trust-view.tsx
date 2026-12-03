import { hydrateRoot } from 'react-dom/client';

import { Gallery, WebSessionRecord } from './trust-gallery';

// The browser side of test/trust.test.tsx: hydrates the server's markup in
// #root, as the hub's pages hydrate, so the marks open their cards the way
// they do on a real page. `data-view` picks what the server rendered.
const root = document.getElementById('root');
if (root === null) throw new Error('no #root to hydrate');
hydrateRoot(
  root,
  root.dataset.view === 'recorded' ? <WebSessionRecord /> : <Gallery />
);
