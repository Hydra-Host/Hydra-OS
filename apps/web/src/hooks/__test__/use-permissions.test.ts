import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface State {
  sessionPending: boolean;
  organizationsPending: boolean;
  permissions: string[];
  hostContext: { data: unknown; isPending: boolean };
}

const REFUSED_HOST_CONTEXT = { data: undefined, isPending: false };

const state = vi.hoisted(
  (): State => ({
    sessionPending: false,
    organizationsPending: false,
    permissions: [],
    hostContext: { data: undefined, isPending: false },
  }),
);

vi.mock('@repo/auth/client', () => ({
  useSession: () => ({
    data: state.sessionPending ? undefined : { session: { activeOrganizationId: 'org-1' } },
    isPending: state.sessionPending,
  }),
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    listOrganizations: {
      useQuery: () => ({
        data: state.organizationsPending
          ? undefined
          : {
              body: {
                data: [
                  { id: 'org-1', permissions: state.permissions },
                  { id: 'org-staff', permissions: ['admin.analytics:read'] },
                ],
              },
            },
        isPending: state.organizationsPending,
      }),
    },
    getPluginHostContext: { useQuery: () => state.hostContext },
  },
}));

import { usePermissions } from '../use-permissions';

describe('usePermissions gate', () => {
  beforeEach(() => {
    state.sessionPending = false;
    state.organizationsPending = false;
    state.permissions = [];
    state.hostContext = REFUSED_HOST_CONTEXT;
  });

  it('shows an action disabled while the permissions load', () => {
    state.organizationsPending = true;

    const { result } = renderHook(() => usePermissions());

    expect(result.current.gate('dcim', 'delete')).toEqual({ visible: true, disabled: true });
  });

  it('shows a granted action enabled once the permissions load', () => {
    state.permissions = ['dcim:delete'];

    const { result } = renderHook(() => usePermissions());

    expect(result.current.gate('dcim', 'delete')).toEqual({ visible: true, disabled: false });
  });

  it('hides an action the loaded permissions exclude', () => {
    state.permissions = ['dcim:create'];

    const { result } = renderHook(() => usePermissions());

    expect(result.current.gate('dcim', 'delete')).toEqual({ visible: false, disabled: false });
  });

  it('returns the keys of the organization that the hub acts as, not of the active one', () => {
    state.permissions = ['dcim:delete'];
    state.hostContext = {
      data: { status: 200, body: { isInstanceOperator: false, organizationId: 'org-staff' } },
      isPending: false,
    };

    const { result } = renderHook(() => usePermissions());

    expect(result.current.can('admin.analytics', 'read')).toBe(true);
    expect(result.current.can('dcim', 'delete')).toBe(false);
  });

  it('returns the keys of the active organization when the hub names none', () => {
    state.permissions = ['dcim:delete'];
    state.hostContext = { data: { status: 200, body: { isInstanceOperator: false } }, isPending: false };

    const { result } = renderHook(() => usePermissions());

    expect(result.current.can('dcim', 'delete')).toBe(true);
    expect(result.current.can('admin.analytics', 'read')).toBe(false);
  });

  it('loads while the host context is pending', () => {
    state.permissions = ['dcim:delete'];
    state.hostContext = { data: undefined, isPending: true };

    const { result } = renderHook(() => usePermissions());

    expect(result.current.isLoading).toBe(true);
    expect(result.current.gate('dcim', 'delete')).toEqual({ visible: true, disabled: true });
  });

  it('stops loading and reads the active organization when the host context request is refused', () => {
    state.permissions = ['dcim:delete'];

    const { result } = renderHook(() => usePermissions());

    expect(result.current.isLoading).toBe(false);
    expect(result.current.can('dcim', 'delete')).toBe(true);
  });
});
