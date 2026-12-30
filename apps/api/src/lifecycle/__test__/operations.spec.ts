import { Test } from '@nestjs/testing';
import { ServerPowerStatus } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { PrismaClient } from 'src/prisma/prisma.client';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { ZctrlPowerControlService } from 'src/zctrl/lifecycle/power-control.service';
import { ServerTokenService } from 'src/zctrl/server-token/server-token.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PowerControlOperation } from '../operations/power-control.operation';
import { RebootOperation } from '../operations/reboot.operation';

describe('lifecycle dispatch operations', () => {
  const zctrl = {
    rebootDevice: vi.fn().mockResolvedValue(undefined),
    powerOnDevice: vi.fn().mockResolvedValue(undefined),
    powerOffDevice: vi.fn().mockResolvedValue(undefined),
  };
  const prisma = {
    device: { update: vi.fn().mockResolvedValue({}) },
    deployment: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  const lifecyclePrep = { revertRescueBootTarget: vi.fn().mockResolvedValue(undefined) };
  const serverToken = { writeForDeviceBestEffort: vi.fn().mockResolvedValue(undefined) };
  const publisher = Object.assign(Object.create(DeviceRecordPublisher.prototype), {
    writeForDevice: vi.fn().mockResolvedValue({ written: true }),
  });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const rescue = { deploymentId: 'dep-1', layerId: 'layer-live', priorLayerId: null };

  let reboot: RebootOperation;
  let power: PowerControlOperation;

  beforeEach(async () => {
    vi.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        RebootOperation,
        PowerControlOperation,
        { provide: ZctrlPowerControlService, useValue: zctrl },
        { provide: PrismaClient, useValue: prisma },
        { provide: LifecyclePreparationService, useValue: lifecyclePrep },
        { provide: ServerTokenService, useValue: serverToken },
        { provide: DeviceRecordPublisher, useValue: publisher },
        { provide: 'LoggerServiceRebootOperation', useValue: logger },
      ],
    }).compile();
    reboot = moduleRef.get(RebootOperation);
    power = moduleRef.get(PowerControlOperation);
  });

  it('reboot: sets Server.powerStatus Rebooting and enqueues the reboot saga keyed by job id', async () => {
    await reboot.dispatch('device-1', 'job-1');
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { powerStatus: ServerPowerStatus.Rebooting },
            update: { powerStatus: ServerPowerStatus.Rebooting },
          },
        },
      },
    });
    expect(zctrl.rebootDevice).toHaveBeenCalledWith('device-1', 'job-1', undefined);
    expect(prisma.deployment.updateMany).not.toHaveBeenCalled();
    expect(publisher.writeForDevice).not.toHaveBeenCalled();
  });

  it('rescue reboot: writes the boot target, publishes it, then PXE-boots under the job id', async () => {
    const callOrder: string[] = [];
    prisma.deployment.updateMany.mockImplementationOnce(async () => {
      callOrder.push('bootTarget');
      return { count: 1 };
    });
    serverToken.writeForDeviceBestEffort.mockImplementationOnce(async () => {
      callOrder.push('serverToken');
    });
    publisher.writeForDevice.mockImplementationOnce(async () => {
      callOrder.push('deviceRecord');
      return { written: true };
    });
    zctrl.rebootDevice.mockImplementationOnce(async () => {
      callOrder.push('reboot');
    });

    await reboot.dispatch('device-1', 'job-1', rescue);

    expect(prisma.deployment.updateMany).toHaveBeenCalledWith({
      where: { id: 'dep-1', endDate: null },
      data: { rescueLayerId: 'layer-live' },
    });
    expect(publisher.writeForDevice).toHaveBeenCalledWith('device-1', { requestId: 'job-1' });
    expect(zctrl.rebootDevice).toHaveBeenCalledWith('device-1', 'job-1', { bootDevice: 'pxe' });
    expect(callOrder).toEqual(['bootTarget', 'serverToken', 'deviceRecord', 'reboot']);
    expect(lifecyclePrep.revertRescueBootTarget).not.toHaveBeenCalled();
  });

  it('rescue reboot: puts the prior boot target back and rethrows when the reboot cannot be dispatched', async () => {
    zctrl.rebootDevice.mockRejectedValueOnce(new Error('zone controller did not pick up the job'));

    await expect(reboot.dispatch('device-1', 'job-1', rescue)).rejects.toThrow('did not pick up');

    expect(lifecyclePrep.revertRescueBootTarget).toHaveBeenCalledWith('device-1', 'job-1', rescue);
  });

  it('rescue reboot: still reboots when the device_record publish throws', async () => {
    publisher.writeForDevice.mockRejectedValueOnce(new Error('redis down'));

    await reboot.dispatch('device-1', 'job-1', rescue);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('redis down'), 'job-1');
    expect(zctrl.rebootDevice).toHaveBeenCalledOnce();
    expect(lifecyclePrep.revertRescueBootTarget).not.toHaveBeenCalled();
  });

  it('rescue reboot: warns and still reboots when the device_record publish lost the staleness race', async () => {
    publisher.writeForDevice.mockResolvedValueOnce({ written: false, reason: 'stale' });

    await reboot.dispatch('device-1', 'job-1', rescue);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('stale'), 'job-1');
    expect(zctrl.rebootDevice).toHaveBeenCalledOnce();
  });

  it('rescue reboot: reboots without a warning when the device role is not published', async () => {
    publisher.writeForDevice.mockResolvedValueOnce({ written: false, reason: 'role-not-published' });

    await reboot.dispatch('device-1', 'job-1', rescue);

    expect(logger.warn).not.toHaveBeenCalled();
    expect(zctrl.rebootDevice).toHaveBeenCalledOnce();
  });

  it('power on: sets Server.powerStatus PoweringOn and enqueues power_on', async () => {
    await power.dispatch('device-1', 'job-1', 'on');
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { powerStatus: ServerPowerStatus.PoweringOn },
            update: { powerStatus: ServerPowerStatus.PoweringOn },
          },
        },
      },
    });
    expect(zctrl.powerOnDevice).toHaveBeenCalledWith('device-1', 'job-1');
    expect(zctrl.powerOffDevice).not.toHaveBeenCalled();
  });

  it('power off: sets Server.powerStatus PoweringOff and enqueues power_off', async () => {
    await power.dispatch('device-1', 'job-1', 'off');
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { powerStatus: ServerPowerStatus.PoweringOff },
            update: { powerStatus: ServerPowerStatus.PoweringOff },
          },
        },
      },
    });
    expect(zctrl.powerOffDevice).toHaveBeenCalledWith('device-1', 'job-1');
    expect(zctrl.powerOnDevice).not.toHaveBeenCalled();
  });
});
