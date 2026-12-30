import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCanReadDeviceEvents } from '../use-can-read-device-events';

const operator = vi.hoisted(() => ({ isInstanceOperator: false, isPending: false }));
const audience = vi.hoisted(() => ({ isOperatorAudience: false, isPending: false }));
const permissions = vi.hoisted(() => ({ held: new Set<string>(), isLoading: false }));

vi.mock('~/hooks/use-is-instance-operator', () => ({ useIsInstanceOperator: () => operator }));
vi.mock('~/hooks/use-viewer-audience-facts', () => ({ useViewerAudienceFacts: () => audience }));
vi.mock('~/hooks/use-permissions', () => ({
  usePermissions: () => ({
    can: (resource: string, action: string) => permissions.held.has(`${resource}:${action}`),
    isLoading: permissions.isLoading,
  }),
}));

beforeEach(() => {
  operator.isInstanceOperator = false;
  operator.isPending = false;
  audience.isOperatorAudience = false;
  audience.isPending = false;
  permissions.held = new Set();
  permissions.isLoading = false;
});

describe('useCanReadDeviceEvents', () => {
  it('is true for a role holding device:read', () => {
    permissions.held = new Set(['device:read']);
    expect(renderHook(() => useCanReadDeviceEvents()).result.current).toBe(true);
  });

  it('is false for a role holding only deployment:read', () => {
    permissions.held = new Set(['deployment:read']);
    expect(renderHook(() => useCanReadDeviceEvents()).result.current).toBe(false);
  });

  it('is true for the instance operator holding job:read', () => {
    operator.isInstanceOperator = true;
    permissions.held = new Set(['job:read']);
    expect(renderHook(() => useCanReadDeviceEvents()).result.current).toBe(true);
  });

  it('is false for job:read without the instance operator', () => {
    permissions.held = new Set(['job:read']);
    expect(renderHook(() => useCanReadDeviceEvents()).result.current).toBe(false);
  });

  it('is true for the operator audience holding admin.servers:read', () => {
    audience.isOperatorAudience = true;
    permissions.held = new Set(['admin.servers:read']);
    expect(renderHook(() => useCanReadDeviceEvents()).result.current).toBe(true);
  });

  it('is false for admin.servers:read outside the operator audience', () => {
    permissions.held = new Set(['admin.servers:read']);
    expect(renderHook(() => useCanReadDeviceEvents()).result.current).toBe(false);
  });

  it('is false while the operator audience is loading', () => {
    audience.isOperatorAudience = true;
    audience.isPending = true;
    permissions.held = new Set(['admin.servers:read']);
    expect(renderHook(() => useCanReadDeviceEvents()).result.current).toBe(false);
  });

  it('is false while permissions load', () => {
    permissions.held = new Set(['device:read']);
    permissions.isLoading = true;
    expect(renderHook(() => useCanReadDeviceEvents()).result.current).toBe(false);
  });
});
