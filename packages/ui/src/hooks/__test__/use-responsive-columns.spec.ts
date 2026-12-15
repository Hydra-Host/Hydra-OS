// Pins breakpoint visibility and a stable return so table memos can cache it.
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useResponsiveColumns } from '../use-responsive-columns';

function setWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}

describe('useResponsiveColumns', () => {
  it('returns the same visibility object when the config and breakpoint are unchanged', () => {
    setWidth(1280);
    const config: Record<string, 'mobile' | 'tablet' | 'desktop'> = { zone: 'desktop' };
    const { result, rerender } = renderHook(() => useResponsiveColumns(config, false));
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    expect(result.current).toEqual({ zone: true });
  });

  it('hides a desktop column below the desktop breakpoint', () => {
    setWidth(375);
    const { result } = renderHook(() => useResponsiveColumns({ zone: 'desktop' }, false));
    expect(result.current).toEqual({ zone: false });
  });

  it('shows every configured column when the table is expanded', () => {
    setWidth(375);
    const { result } = renderHook(() => useResponsiveColumns({ zone: 'desktop' }, true));
    expect(result.current).toEqual({ zone: true });
  });
});
