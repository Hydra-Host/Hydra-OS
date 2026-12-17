import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { type PinnedTheme, usePinnedBodyTheme } from '../use-pinned-body-theme';

const PINNED: PinnedTheme = { style: 'modern', color: 'violet', mode: 'light' };

afterEach(() => {
  for (const name of ['data-style', 'data-color', 'data-mode']) document.body.removeAttribute(name);
});

describe('usePinnedBodyTheme', () => {
  it('pins the theme on body and returns the same attributes for the page wrapper', () => {
    const { result } = renderHook(() => usePinnedBodyTheme(PINNED));
    expect(result.current).toEqual({ 'data-style': 'modern', 'data-color': 'violet', 'data-mode': 'light' });
    expect(document.body.dataset).toMatchObject({ style: 'modern', color: 'violet', mode: 'light' });
  });

  it('restores what body had before once the page unmounts', () => {
    document.body.setAttribute('data-mode', 'dark');
    const { unmount } = renderHook(() => usePinnedBodyTheme(PINNED));
    unmount();
    expect(document.body.getAttribute('data-mode')).toBe('dark');
    expect(document.body.hasAttribute('data-style')).toBe(false);
    expect(document.body.hasAttribute('data-color')).toBe(false);
  });
});
