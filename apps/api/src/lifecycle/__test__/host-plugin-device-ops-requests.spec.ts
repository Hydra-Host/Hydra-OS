import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostPluginDeviceOpsRequests } from '../host-plugin-device-ops-requests';
import type { OperatorDeviceOpsService } from '../operator-device-ops.service';

describe('HostPluginDeviceOpsRequests', () => {
  const deviceOps = {
    forceDiscovery: vi.fn(),
    runGpuValidation: vi.fn(),
    activateRescueMode: vi.fn(),
    deactivateRescueMode: vi.fn(),
  };

  const healthChecks = { dispatch: vi.fn() };

  let adapter: HostPluginDeviceOpsRequests;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new HostPluginDeviceOpsRequests(deviceOps as unknown as OperatorDeviceOpsService, healthChecks);
  });

  it('proxies force discovery', async () => {
    deviceOps.forceDiscovery.mockResolvedValue({ jobId: 'job-1' });

    const result = await adapter.requestForceDiscovery({ deviceId: 'device-1' });

    expect(deviceOps.forceDiscovery).toHaveBeenCalledWith('device-1');
    expect(result).toEqual({ jobId: 'job-1' });
  });

  it('maps an enqueued GPU validation result and forwards the profile and tiers', async () => {
    deviceOps.runGpuValidation.mockResolvedValue({ enqueued: true, plan_id: 'plan-1', test_run_id: 'run-1' });

    const result = await adapter.requestRunGpuValidation({
      deviceId: 'device-1',
      profile: 'standard',
      tiers: ['health', 'burnin'],
    });

    expect(deviceOps.runGpuValidation).toHaveBeenCalledWith('device-1', {
      profile: 'standard',
      tiers: ['health', 'burnin'],
    });
    expect(result).toEqual({ enqueued: true, planId: 'plan-1', testRunId: 'run-1' });
  });

  it('maps a skipped GPU validation result', async () => {
    deviceOps.runGpuValidation.mockResolvedValue({ skipped: true });

    const result = await adapter.requestRunGpuValidation({ deviceId: 'device-1', profile: 'quick' });

    expect(result).toEqual({ enqueued: false, skipped: true });
  });

  it('proxies rescue mode activation with the actor and the requested OS slug', async () => {
    await adapter.requestActivateRescueMode({
      deviceId: 'device-1',
      rescueOsSlug: 'custom-rescue',
      userId: 'operator-1',
      source: 'UI',
      triggeredByEmail: 'op@example.com',
    });
    expect(deviceOps.activateRescueMode).toHaveBeenCalledWith(
      'device-1',
      { userId: 'operator-1', source: 'UI', triggeredByEmail: 'op@example.com' },
      'custom-rescue',
    );
  });

  it('refuses a rescue request whose source is not a known request source', async () => {
    await expect(
      adapter.requestDeactivateRescueMode({ deviceId: 'device-1', userId: 'operator-1', source: 'CLI' as never }),
    ).rejects.toThrow();
    expect(deviceOps.deactivateRescueMode).not.toHaveBeenCalled();
  });

  it('proxies rescue mode deactivation with the actor', async () => {
    await adapter.requestDeactivateRescueMode({ deviceId: 'device-1', userId: 'operator-1', source: 'API' });
    expect(deviceOps.deactivateRescueMode).toHaveBeenCalledWith('device-1', {
      userId: 'operator-1',
      source: 'API',
      triggeredByEmail: undefined,
    });
  });

  it('dispatches a device health check and returns the saga job id', async () => {
    healthChecks.dispatch.mockResolvedValue({ jobId: 'health-request-1' });

    const result = await adapter.requestDeviceHealthCheck({ deviceId: 'device-1' });

    expect(healthChecks.dispatch).toHaveBeenCalledWith('device-1');
    expect(result).toEqual({ jobId: 'health-request-1' });
  });
});
