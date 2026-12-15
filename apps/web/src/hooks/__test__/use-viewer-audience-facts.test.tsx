// useViewerAudienceFacts on a pending host context query, an answer and a refused request. The ts-rest client is mocked.
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted((): { hostContext: { data: unknown; isPending: boolean } } => ({
  hostContext: { data: undefined, isPending: true },
}));

vi.mock('~/lib/api', () => ({
  tsr: { getPluginHostContext: { useQuery: () => state.hostContext } },
}));

import { useViewerAudienceFacts } from '../use-viewer-audience-facts';

describe('useViewerAudienceFacts', () => {
  beforeEach(() => {
    state.hostContext = { data: undefined, isPending: true };
  });

  it('closes both facts while the host context loads', () => {
    const { result } = renderHook(() => useViewerAudienceFacts());

    expect(result.current).toEqual({ isOperatorAudience: false, isStaff: false, isPending: true });
  });

  it('reads the facts of a staff viewer who is not an instance operator', () => {
    state.hostContext = {
      data: {
        status: 200,
        body: { isInstanceOperator: false, isOperatorAudience: true, isStaff: true, organizationId: 'org-staff' },
      },
      isPending: false,
    };

    const { result } = renderHook(() => useViewerAudienceFacts());

    expect(result.current).toEqual({
      isOperatorAudience: true,
      isStaff: true,
      organizationId: 'org-staff',
      isPending: false,
    });
  });

  it('closes both facts for a refused request', () => {
    state.hostContext = { data: undefined, isPending: false };

    const { result } = renderHook(() => useViewerAudienceFacts());

    expect(result.current).toEqual({ isOperatorAudience: false, isStaff: false, isPending: false });
  });
});
