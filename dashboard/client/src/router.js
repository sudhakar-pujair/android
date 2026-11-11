import { useEffect, useState } from 'react';

// A very small path router: the app has two pages (Home and Logs), so a
// library is not needed. The server already serves the app for any page
// address after login, so /logs works on a direct visit or a reload.

export const HOME_PATH = '/';
export const LOGS_PATH = '/logs';

/** The current page path, kept in sync with back/forward and navigate(). */
export function usePath() {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const onChange = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onChange);
    return () => window.removeEventListener('popstate', onChange);
  }, []);
  return path;
}

/** Go to another page without a full reload. */
export function navigate(to) {
  if (window.location.pathname === to) return;
  window.history.pushState({}, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.scrollTo?.(0, 0);
}

export function isLogsPath(path) {
  return path === LOGS_PATH || path.startsWith(LOGS_PATH + '/');
}
