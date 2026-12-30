// The Monitoring sidebar entry is hidden from members without device:read, matching the gate of the metric reads.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../grafana-setup-page', () => ({ GrafanaSetupPage: () => null }));

import deviceMonitoringFrontend from '../index';

describe('device monitoring frontend slots', () => {
  it('gates the monitoring sidebar nav behind device:read', () => {
    const nav = deviceMonitoringFrontend.slots?.['sidebar-nav']?.[0];
    expect(nav?.to).toBe('/plugins/device-monitoring');
    expect(nav?.requiredPermission).toEqual({ resource: 'device', action: 'read' });
  });
});
