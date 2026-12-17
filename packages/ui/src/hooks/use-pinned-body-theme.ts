import { useLayoutEffect, useMemo } from 'react';

import type { ResolvedMode, ThemeColor, ThemeStyle } from '../lib/theme-axes';

export interface PinnedTheme {
  style: ThemeStyle;
  color: ThemeColor;
  mode: ResolvedMode;
}

/**
 * Pins a page to a fixed theme, including the dialogs, menus and popovers it opens.
 * Those render in portals on `<body>`, outside the page wrapper, so the theme goes on `<body>` too while the page is
 * mounted. Spread the returned attributes on the page wrapper.
 */
export function usePinnedBodyTheme({ style, color, mode }: PinnedTheme) {
  const attributes = useMemo(
    () => ({ 'data-style': style, 'data-color': color, 'data-mode': mode }),
    [style, color, mode],
  );

  useLayoutEffect(() => {
    const previous = new Map<string, string | null>();
    for (const [name, value] of Object.entries(attributes)) {
      previous.set(name, document.body.getAttribute(name));
      document.body.setAttribute(name, value);
    }
    return () => {
      for (const [name, value] of previous) {
        if (value === null) document.body.removeAttribute(name);
        else document.body.setAttribute(name, value);
      }
    };
  }, [attributes]);

  return attributes;
}
