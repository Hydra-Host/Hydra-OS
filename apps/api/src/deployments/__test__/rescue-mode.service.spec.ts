import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JobStatus, JobType } from '@repo/database';
import { LayerRecord } from '@repo/layers';
import { ConfigAtomWriter } from 'src/common/redis/config-atom-writer.service';
import { BaremetalRecord } from 'src/devices/baremetal.record';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LiveOsReader } from 'src/zctrl/device-record/live-os.reader';
import { ZctrlPowerControlService } from 'src/zctrl/lifecycle/power-control.service';
import { ServerTokenService } from 'src/zctrl/server-token/server-token.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeploymentPresenter } from '../deployment.presenter';
import { RescueModeService } from '../rescue-mode.service';

describe('RescueModeService', () => {
  let service: RescueModeService;
  const atomWriter = { setString: vi.fn(), delKey: vi.fn() };
  const record = { setRescueLayer: vi.fn(), save: vi.fn() };
  const liveOsReader = { forDevice: vi.fn() };
  const powerControl = { rebootDevice: vi.fn() };

  beforeEach(async () => {
    vi.restoreAllMocks();
    atomWriter.setString.mockReset();
    atomWriter.delKey.mockReset();
    record.setRescueLayer.mockReset();
    record.save.mockReset();
    liveOsReader.forDevice.mockReset().mockResolvedValue({ slug: 'brokkr-live', source: 'default' });
    powerControl.rebootDevice.mockReset();
    vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue({ id: 'job-1' } as never);
    vi.spyOn(BaremetalRecord, 'settleDispatchedJob').mockResolvedValue({ count: 1 });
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
        { provide: ServerTokenService, useValue: { writeForDeviceBestEffort: vi.fn() } },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice: vi.fn().mockResolvedValue({ written: true }) } },
        { provide: ZctrlPowerControlService, useValue: powerControl },
        { provide: LiveOsReader, useValue: liveOsReader },
        { provide: 'LoggerServiceRescueModeService', useValue: { warn: vi.fn(), log: vi.fn(), error: vi.fn() } },
      ],
    }).compile();
    service = module.get(RescueModeService);
  });

  it('reboots under the id of a job row created for the device', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);

    const planId = await service.activate({
      deviceId: 'device-1',
      aggregate: { isLocked: false, rescueLayer: null } as never,
      record,
      access: 'renter',
      opLabel: 'rescue activate',
    });

    expect(BaremetalRecord.createJob).toHaveBeenCalledTimes(1);
    expect(BaremetalRecord.createJob).toHaveBeenCalledWith({
      deviceId: 'device-1',
      jobType: JobType.Reboot,
      job: { reason: 'rescue_boot_target' },
      status: JobStatus.InProgress,
    });
    expect(planId).toBe('job-1');
    expect(powerControl.rebootDevice).toHaveBeenCalledWith('device-1', 'job-1', { bootDevice: 'pxe' });
  });

  it('sends no reboot when the job row cannot be created', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);
    vi.spyOn(BaremetalRecord, 'createJob').mockRejectedValue(new Error('db down'));

    await expect(
      service.activate({
        deviceId: 'device-1',
        aggregate: { isLocked: false, rescueLayer: null } as never,
        record,
        access: 'renter',
        opLabel: 'rescue activate',
      }),
    ).rejects.toThrow('db down');

    expect(powerControl.rebootDevice).not.toHaveBeenCalled();
  });

  it('settles the job row Failed and rethrows when the reboot dispatch fails', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);
    powerControl.rebootDevice.mockRejectedValue(new Error('queue down'));

    await expect(
      service.activate({
        deviceId: 'device-1',
        aggregate: { isLocked: false, rescueLayer: null } as never,
        record,
        access: 'renter',
        opLabel: 'rescue activate',
      }),
    ).rejects.toThrow('queue down');

    expect(BaremetalRecord.settleDispatchedJob).toHaveBeenCalledWith('job-1', JobStatus.Failed, 'queue down');
  });

  it('boots `brokkr-live` when no slug is given', async () => {
    const findBySlug = vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);

    await service.activate({
      deviceId: 'device-1',
      aggregate: { isLocked: false, rescueLayer: null } as never,
      record,
      access: 'renter',
      opLabel: 'rescue activate',
    });

    expect(findBySlug).toHaveBeenCalledWith('brokkr-live');
    expect(record.setRescueLayer).toHaveBeenCalledWith('layer-live');
  });

  it('boots the device resolved live OS when no slug is given', async () => {
    liveOsReader.forDevice.mockResolvedValue({ slug: 'brokkr-live-light', source: 'zone' });
    const findBySlug = vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-light' } as never);

    await service.activate({
      deviceId: 'device-1',
      aggregate: { isLocked: false, rescueLayer: null } as never,
      record,
      access: 'renter',
      opLabel: 'rescue activate',
    });

    expect(liveOsReader.forDevice).toHaveBeenCalledWith('device-1');
    expect(findBySlug).toHaveBeenCalledWith('brokkr-live-light');
    expect(record.setRescueLayer).toHaveBeenCalledWith('layer-light');
  });

  it('refuses a slug that is not a live OS before it writes anything', async () => {
    const findBySlug = vi.spyOn(LayerRecord, 'findBySlug');

    await expect(
      service.activate({
        deviceId: 'device-1',
        aggregate: { isLocked: false, rescueLayer: null } as never,
        record,
        rescueOsSlug: 'ubuntu-rescue-os',
        access: 'operator',
        opLabel: 'admin rescue activate',
      }),
    ).rejects.toThrow(BadRequestException);

    expect(findBySlug).not.toHaveBeenCalled();
    expect(atomWriter.setString).not.toHaveBeenCalled();
  });

  it('writes the deployment keys for a renter-started rescue', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);

    await service.activate({
      deviceId: 'device-1',
      aggregate: { isLocked: false, rescueLayer: null } as never,
      record,
      access: 'renter',
      opLabel: 'rescue activate',
    });

    expect(atomWriter.setString).toHaveBeenCalledWith('zone-1', 'device:device-1:rescue:ssh_pub_keys', '', 86400);
    expect(atomWriter.delKey).not.toHaveBeenCalled();
  });

  it('deletes the rescue keys and never writes them for an operator-started rescue', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);

    await service.activate({
      deviceId: 'device-1',
      aggregate: { isLocked: false, rescueLayer: null } as never,
      record,
      access: 'operator',
      opLabel: 'admin rescue activate',
    });

    expect(atomWriter.delKey).toHaveBeenCalledWith('zone-1', 'device:device-1:rescue:ssh_pub_keys');
    expect(atomWriter.setString).not.toHaveBeenCalled();
    expect(record.setRescueLayer).toHaveBeenCalledWith('layer-live');
  });

  it('refuses an operator-started rescue it cannot clear the renter keys for', async () => {
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-live' } as never);
    atomWriter.delKey.mockRejectedValue(new Error('redis down'));

    await expect(
      service.activate({
        deviceId: 'device-1',
        aggregate: { isLocked: false, rescueLayer: null } as never,
        record,
        access: 'operator',
        opLabel: 'admin rescue activate',
      }),
    ).rejects.toThrow('redis down');

    expect(record.setRescueLayer).not.toHaveBeenCalled();
  });

  it('refuses to deactivate the lifecycle boot override', async () => {
    await expect(
      service.deactivate({
        deviceId: 'device-1',
        aggregate: { isLocked: false, rescueLayer: { slug: 'brokkr-discovery' } } as never,
        record,
        opLabel: 'rescue deactivate',
      }),
    ).rejects.toThrow('Deployment is not in rescue mode');

    expect(record.setRescueLayer).not.toHaveBeenCalled();
  });

  it('deactivates a rescue on a live OS and deletes the rescue keys', async () => {
    await service.deactivate({
      deviceId: 'device-1',
      aggregate: { isLocked: false, rescueLayer: { slug: 'brokkr-live' } } as never,
      record,
      opLabel: 'rescue deactivate',
    });

    expect(record.setRescueLayer).toHaveBeenCalledWith(null);
    expect(atomWriter.delKey).toHaveBeenCalledWith('zone-1', 'device:device-1:rescue:ssh_pub_keys');
  });
});
