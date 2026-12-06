import { useSyncExternalStore } from 'react';

// The colours the hub shows: the system's, unless the reader chose the other
// ones with the switch in the rail. The choice lives in this browser.
export type Theme = 'light' | 'dark';

const KEY = 'thadhub.theme';
const DARK = '(prefers-color-scheme: dark)';

// Runs from the page's head, before first paint (routes/__root.tsx): puts
// the theme on <html> as a class, so the page never flashes the wrong
// colours. It is a string because it runs before any module does. A browser
// that keeps nothing for the page still gets the system's colours.
export const themeInit = `(function(){var t=null;try{t=localStorage.getItem('${KEY}')}catch(e){}try{if(t==='dark'||(t!=='light'&&window.matchMedia('${DARK}').matches))document.documentElement.classList.add('dark')}catch(e){}})();`;

const system = (): Theme =>
  window.matchMedia(DARK).matches ? 'dark' : 'light';

// A choice of the colours the system does not show, made in a browser that
// keeps nothing for the page. It holds until the page is left, so the system
// changing its colours meanwhile does not undo what the reader picked.
// Choosing the system's own colours is no choice here either (see setTheme):
// it clears this, and the hub follows the system again.
let unkept: Theme | null = null;

// What the reader chose here, or null while they follow the system.
function chosen(): Theme | null {
  try {
    const kept = localStorage.getItem(KEY);
    return kept === 'dark' || kept === 'light' ? kept : null;
  } catch {
    return unkept;
  }
}

const shown = (): Theme =>
  document.documentElement.classList.contains('dark') ? 'dark' : 'light';

const show = (theme: Theme): void => {
  document.documentElement.classList.toggle('dark', theme === 'dark');
};

const listeners = new Set<() => void>();

// Tells a component when the theme changes: by the switch, by the system
// changing while the reader follows it, or by the switch in another tab.
function subscribe(listener: () => void): () => void {
  const follow = (): void => {
    show(chosen() ?? system());
    listener();
  };
  const media = window.matchMedia(DARK);
  listeners.add(listener);
  media.addEventListener('change', follow);
  window.addEventListener('storage', follow);
  return () => {
    listeners.delete(listener);
    media.removeEventListener('change', follow);
    window.removeEventListener('storage', follow);
  };
}

/**
 * The theme the page shows. The server cannot know it and says light; the
 * browser puts the real one in as soon as the page runs.
 */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, shown, () => 'light');
}

/**
 * Shows a theme and keeps the choice. Choosing what the system shows anyway
 * keeps nothing, so the hub follows the system again from then on.
 */
export function setTheme(theme: Theme): void {
  const choice = theme === system() ? null : theme;
  try {
    if (choice === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Nothing can be kept here: the choice holds for this visit.
    unkept = choice;
  }
  show(theme);
  for (const listener of listeners) listener();
}
