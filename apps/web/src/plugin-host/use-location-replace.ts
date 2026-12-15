import { useLayoutEffect } from 'react';

/** Loads `href` as a new document, in place of the current history entry. Does nothing without one. */
export function useLocationReplace(href: string | undefined): void {
  useLayoutEffect(() => {
    if (href) window.location.replace(href);
  }, [href]);
}
