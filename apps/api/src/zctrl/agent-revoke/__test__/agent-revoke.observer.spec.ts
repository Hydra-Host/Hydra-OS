import { HOST_PLUGIN_ID, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { DeviceContextService } from '../../device-context.service';
import { AgentRevokeObserver } from '../agent-revoke.observer';
import { AgentRevokeService } from '../agent-revoke.service';

const ZONE_ID = '00000000-0000-4000-8000-000000000001';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const OUTCOME = {
  jobId: 'job-1',
  jobType: 'deprovision',
  deviceId: DEVICE_ID,
  deploymentId: null,
  organizationId: 'org-1',
};

describe('AgentRevokeObserver', () => {
  let handlers: Map<string, (event: unknown) => Promise<void>>;
  let off: Mock;
  let on: Mock;
  let getDeviceZoneId: Mock;
  let revokeDevice: Mock;
  let observer: AgentRevokeObserver;

  beforeEach(() => {
    handlers = new Map();
    off = vi.fn();
    on = vi.fn((name: string, handler: (event: unknown) => Promise<void>) => {
      handlers.set(name, handler);
      return off;
    });
    getDeviceZoneId = vi.fn().mockResolvedValue(ZONE_ID);
    revokeDevice = vi.fn().mockResolvedValue({ planId: 'plan-1' });
    observer = new AgentRevokeObserver(
      { on } as unknown as PluginEventBus,
      { getDeviceZoneId } as unknown as DeviceContextService,
      { revokeDevice } as unknown as AgentRevokeService,
    );
    observer.onModuleInit();
  });

  it('subscribes to deprovision.completed and to deprovision.failed with the host plugin id', () => {
    expect(on).toHaveBeenCalledTimes(2);
    expect(on).toHaveBeenCalledWith('deprovision.completed', expect.any(Function), { pluginId: HOST_PLUGIN_ID });
    expect(on).toHaveBeenCalledWith('deprovision.failed', expect.any(Function), { pluginId: HOST_PLUGIN_ID });
  });

  it('on deprovision.completed it resolves the zone of the device and calls revokeDevice with reason deprovision_completed', async () => {
    await handlers.get('deprovision.completed')?.(OUTCOME);

    expect(getDeviceZoneId).toHaveBeenCalledWith(DEVICE_ID);
    expect(revokeDevice).toHaveBeenCalledExactlyOnceWith({
      zoneId: ZONE_ID,
      deviceId: DEVICE_ID,
      reason: 'deprovision_completed',
    });
  });

  it('on deprovision.failed it calls revokeDevice with reason deprovision_failed', async () => {
    await handlers.get('deprovision.failed')?.({ ...OUTCOME, error: 'wipe failed' });

    expect(revokeDevice).toHaveBeenCalledExactlyOnceWith({
      zoneId: ZONE_ID,
      deviceId: DEVICE_ID,
      reason: 'deprovision_failed',
    });
  });

  it('a device with no zone is not revoked and does not throw', async () => {
    getDeviceZoneId.mockResolvedValue(null);

    await expect(handlers.get('deprovision.completed')?.(OUTCOME)).resolves.toBeUndefined();
    expect(revokeDevice).not.toHaveBeenCalled();
  });

  it('a resolve error is logged and does not throw', async () => {
    getDeviceZoneId.mockRejectedValue(new Error('db down'));

    await expect(handlers.get('deprovision.completed')?.(OUTCOME)).resolves.toBeUndefined();
    expect(revokeDevice).not.toHaveBeenCalled();
  });

  it('a revoke error is logged and does not throw', async () => {
    revokeDevice.mockRejectedValue(new Error('zone not enrolled'));

    await expect(handlers.get('deprovision.failed')?.(OUTCOME)).resolves.toBeUndefined();
  });

  it('onModuleDestroy unsubscribes both', () => {
    observer.onModuleDestroy();

    expect(off).toHaveBeenCalledTimes(2);
  });
});
