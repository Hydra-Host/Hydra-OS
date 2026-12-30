import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RequestSource } from '@repo/database';
import { LayerRecord } from '@repo/layers';
import { ConfigAtomWriter } from 'src/common/redis/config-atom-writer.service';
import { LifecycleService } from 'src/lifecycle/lifecycle.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { LiveOsReader } from 'src/zctrl/device-record/live-os.reader';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeploymentPresenter } from '../deployment.presenter';
import { RescueModeService } from '../rescue-mode.service';

describe('RescueModeService', () => {
  let service: RescueModeService;
  const atomWriter = { setString: vi.fn(), delKey: vi.fn() };
  const liveOsReader = { forDevice: vi.fn() };
  const lifecycle = { requestReboot: vi.fn() };
  const logger = { warn: vi.fn(), log: vi.fn(), error: vi.fn() };
  const actor = { userId: 'user-1', organizationId: 'org-1', source: RequestSource.UI };

  beforeEach(async () => {
    vi.restoreAllMocks();
    atomWriter.setString.mockReset();
    atomWriter.delKey.mockReset();
    logger.warn.mockReset();
    liveOsReader.forDevice.mockReset().mockResolvedValue({ slug: 'brokkr-live', source: 'default' });
    lifecycle.requestReboot.mockReset().mockImplementation(async (input: { prepare?: () => Promise<void> }) => {
      await input.prepare?.();
      return { data: { id: 'job-1' } };
    });
    vi.spyOn(DeploymentPresenter, 'isRescueModeEligible').mockReturnValue(true);
    vi.spyOn(DeploymentPresenter, 'extractSshKeys').mockReturnValue([]);

    const module = await Test.createTestingModule({
      providers: [
        RescueModeService,
        {
          provide: DeviceContextService,
          useValue: { resolveZoneContext: vi.fn().mockResolvedValue({ zoneId: 'zone-1' }) },
        },
        { provide: ConfigAtomWriter, useValue: atomWriter },
        { provide: LifecycleService, useValue: lifecycle },
        { provide: LiveOsReader, useValue: liveOsReader },
        { provide: 'LoggerServiceRescueModeService', useValue: logger },
      ],
    }).compile();
    service = module.get(RescueModeService);
  });

  it('activates through a Reboot lifecycle job that carries the new and the prior boot target', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);

    const planId = await service.activate({
      deviceId: 'device-1',
      aggregate: { id: 'dep-1', isLocked: false, rescueLayer: null } as never,
      access: 'renter',
      actor,
      lifecycleOptions: { bypassMaintenanceGate: true },
    });

    expect(lifecycle.requestReboot).toHaveBeenCalledTimes(1);
    expect(lifecycle.requestReboot).toHaveBeenCalledWith(
      {
        ...actor,
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        rescue: { deploymentId: 'dep-1', layerId: 'layer-live', priorLayerId: null },
        prepare: expect.any(Function),
      },
      { bypassMaintenanceGate: true },
    );
    expect(planId).toBe('job-1');
  });

  it('surfaces a lifecycle refusal to the caller', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);
    lifecycle.requestReboot.mockRejectedValue(new Error('another lifecycle request is in flight'));

    await expect(
      service.activate({
        deviceId: 'device-1',
        aggregate: { id: 'dep-1', isLocked: false, rescueLayer: null } as never,
        access: 'renter',
        actor,
      }),
    ).rejects.toThrow('another lifecycle request is in flight');
  });

  it('boots `brokkr-live` when no slug is given', async () => {
    const findBySlug = vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);

    await service.activate({
      deviceId: 'device-1',
      aggregate: { id: 'dep-1', isLocked: false, rescueLayer: null } as never,
      access: 'renter',
      actor,
    });

    expect(findBySlug).toHaveBeenCalledWith('brokkr-live');
  });

  it('boots the device resolved live OS when no slug is given', async () => {
    liveOsReader.forDevice.mockResolvedValue({ slug: 'brokkr-live-light', source: 'zone' });
    const findBySlug = vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-light' } as never);

    await service.activate({
      deviceId: 'device-1',
      aggregate: { id: 'dep-1', isLocked: false, rescueLayer: null } as never,
      access: 'renter',
      actor,
    });

    expect(liveOsReader.forDevice).toHaveBeenCalledWith('device-1');
    expect(findBySlug).toHaveBeenCalledWith('brokkr-live-light');
    expect(lifecycle.requestReboot.mock.calls[0][0].rescue.layerId).toBe('layer-light');
  });

  it('refuses a slug that is not a live OS before it writes anything', async () => {
    const findBySlug = vi.spyOn(LayerRecord, 'findBySlug');

    await expect(
      service.activate({
        deviceId: 'device-1',
        aggregate: { id: 'dep-1', isLocked: false, rescueLayer: null } as never,
        rescueOsSlug: 'ubuntu-rescue-os',
        access: 'operator',
        actor,
      }),
    ).rejects.toThrow(BadRequestException);

    expect(findBySlug).not.toHaveBeenCalled();
    expect(atomWriter.setString).not.toHaveBeenCalled();
    expect(lifecycle.requestReboot).not.toHaveBeenCalled();
  });

  it('writes the deployment keys for a renter-started rescue', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);

    await service.activate({
      deviceId: 'device-1',
      aggregate: { id: 'dep-1', isLocked: false, rescueLayer: null } as never,
      access: 'renter',
      actor,
    });

    expect(atomWriter.setString).toHaveBeenCalledWith('zone-1', 'device:device-1:rescue:ssh_pub_keys', '', 86400);
    expect(atomWriter.delKey).not.toHaveBeenCalled();
  });

  it('deletes the rescue keys and never writes them for an operator-started rescue', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);

    await service.activate({
      deviceId: 'device-1',
      aggregate: { id: 'dep-1', isLocked: false, rescueLayer: null } as never,
      access: 'operator',
      actor,
    });

    expect(atomWriter.delKey).toHaveBeenCalledWith('zone-1', 'device:device-1:rescue:ssh_pub_keys');
    expect(atomWriter.setString).not.toHaveBeenCalled();
    expect(lifecycle.requestReboot).toHaveBeenCalledTimes(1);
  });

  it('keeps the rescue keys untouched when the activate job is refused, so the running rescue OS stays reachable', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);
    lifecycle.requestReboot.mockRejectedValue(new Error('another lifecycle request is in flight'));

    for (const access of ['renter', 'operator'] as const) {
      await expect(
        service.activate({
          deviceId: 'device-1',
          aggregate: { id: 'dep-1', isLocked: false, rescueLayer: { id: 'layer-other' } } as never,
          access,
          actor,
        }),
      ).rejects.toThrow('another lifecycle request is in flight');
    }

    expect(atomWriter.setString).not.toHaveBeenCalled();
    expect(atomWriter.delKey).not.toHaveBeenCalled();
  });

  it.each(['renter', 'operator'] as const)(
    'fails a %s-started rescue it cannot update the keys for, inside the job and before the reboot',
    async (access) => {
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);
      atomWriter.setString.mockRejectedValue(new Error('redis down'));
      atomWriter.delKey.mockRejectedValue(new Error('redis down'));

      await expect(
        service.activate({
          deviceId: 'device-1',
          aggregate: { id: 'dep-1', isLocked: false, rescueLayer: null } as never,
          access,
          actor,
        }),
      ).rejects.toThrow('redis down');

      expect(lifecycle.requestReboot).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses to deactivate the lifecycle boot override', async () => {
    await expect(
      service.deactivate({
        deviceId: 'device-1',
        aggregate: { id: 'dep-1', isLocked: false, rescueLayer: { id: 'layer-disc', slug: 'brokkr-discovery' } } as never,
        actor,
      }),
    ).rejects.toThrow('Deployment is not in rescue mode');

    expect(lifecycle.requestReboot).not.toHaveBeenCalled();
  });

  it('deactivates through a Reboot lifecycle job that can restore the rescue layer, then deletes the rescue keys', async () => {
    const planId = await service.deactivate({
      deviceId: 'device-1',
      aggregate: { id: 'dep-1', isLocked: false, rescueLayer: { id: 'layer-live', slug: 'brokkr-live' } } as never,
      actor,
    });

    expect(lifecycle.requestReboot).toHaveBeenCalledWith(
      {
        ...actor,
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        rescue: { deploymentId: 'dep-1', layerId: null, priorLayerId: 'layer-live' },
      },
      undefined,
    );
    expect(planId).toBe('job-1');
    expect(atomWriter.delKey).toHaveBeenCalledWith('zone-1', 'device:device-1:rescue:ssh_pub_keys');
  });

  it('keeps the rescue keys when the deactivate job is refused, so the running rescue OS stays reachable', async () => {
    lifecycle.requestReboot.mockRejectedValue(new Error('another lifecycle request is in flight'));

    await expect(
      service.deactivate({
        deviceId: 'device-1',
        aggregate: { id: 'dep-1', isLocked: false, rescueLayer: { id: 'layer-live', slug: 'brokkr-live' } } as never,
        actor,
      }),
    ).rejects.toThrow('another lifecycle request is in flight');

    expect(atomWriter.delKey).not.toHaveBeenCalled();
  });
});
