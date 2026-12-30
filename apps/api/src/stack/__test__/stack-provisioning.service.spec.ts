import type { ConfigService } from '@nestjs/config';
import { JobStatus, JobType, LayerKind } from '@repo/database';
import { ServerSpecHelper } from '@repo/device-domain';
import { LayerRecord } from '@repo/layers';
import { BaremetalRecord } from 'src/devices/baremetal.record';
import type { DeploymentsService } from 'src/deployments/services/deployments.service';
import * as deprovisionInFlight from 'src/lifecycle/deprovision-in-flight';
import { DeviceLifecycleClaim } from 'src/lifecycle/device-lifecycle-claim';
import type { LifecycleService } from 'src/lifecycle/lifecycle.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import type { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import type { ZctrlProvisionService } from 'src/zctrl/lifecycle/provision.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StackProvisioningService } from '../stack-provisioning.service';

describe('StackProvisioningService.provisionAllocatedHost', () => {
  const prisma = {
    server: { findUnique: vi.fn() },
    deployment: { findFirst: vi.fn() },
    member: { findFirst: vi.fn() },
  };
  const deployments = { createDeployment: vi.fn() };
  const lifecyclePrep = { prepareForProvision: vi.fn() };
  const zctrlProvision = { provisionDevice: vi.fn() };
  const deviceClaim = {
    acquireWithin: vi.fn(),
    release: vi.fn(),
    runExclusive: DeviceLifecycleClaim.prototype.runExclusive,
  };
  let service: StackProvisioningService;

  beforeEach(() => {
    vi.restoreAllMocks();
    prisma.server.findUnique.mockReset().mockResolvedValue({ id: 'server-1', deviceId: 'device-1', storageLayouts: {} });
    prisma.deployment.findFirst.mockReset().mockResolvedValue(null);
    prisma.member.findFirst.mockReset().mockResolvedValue({ userId: 'user-1' });
    deployments.createDeployment.mockReset().mockResolvedValue({ id: 'deployment-1' });
    lifecyclePrep.prepareForProvision.mockReset();
    zctrlProvision.provisionDevice.mockReset();
    deviceClaim.acquireWithin.mockReset().mockResolvedValue('claim-1');
    deviceClaim.release.mockReset();
    vi.spyOn(deprovisionInFlight, 'hasDeprovisionInFlight').mockResolvedValue(false);
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-1', kind: LayerKind.BASE } as never);
    vi.spyOn(ServerSpecHelper, 'defaultDiskLayouts').mockReturnValue([{ name: 'disk0' }] as never);
    vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue({ id: 'job-1' } as never);
    vi.spyOn(BaremetalRecord, 'settleDispatchedJob').mockResolvedValue({ count: 1 });
    service = new StackProvisioningService(
      prisma as unknown as PrismaClient,
      { get: vi.fn().mockReturnValue('ubuntu-24') } as unknown as ConfigService,
      zctrlProvision as unknown as ZctrlProvisionService,
      deployments as unknown as DeploymentsService,
      lifecyclePrep as unknown as LifecyclePreparationService,
      {} as unknown as LifecycleService,
      deviceClaim as unknown as DeviceLifecycleClaim,
    );
  });

  it('provisions under the id of a job row created for the device', async () => {
    await service.provisionAllocatedHost('server-1', ['ssh-key'], 'org-1');

    expect(BaremetalRecord.createJob).toHaveBeenCalledTimes(1);
    expect(BaremetalRecord.createJob).toHaveBeenCalledWith({
      deviceId: 'device-1',
      jobType: JobType.Provision,
      job: { reason: 'stack_provision' },
      status: JobStatus.InProgress,
    });
    expect(lifecyclePrep.prepareForProvision).toHaveBeenCalledWith('device-1', 'job-1');
    expect(zctrlProvision.provisionDevice).toHaveBeenCalledWith(
      'device-1',
      'job-1',
      'provisioning',
      expect.any(Object),
      'ubuntu-24',
      'deployment-1',
    );
  });

  it('settles the job row Failed when the dispatch fails', async () => {
    zctrlProvision.provisionDevice.mockRejectedValue(new Error('queue down'));

    await service.provisionAllocatedHost('server-1', ['ssh-key'], 'org-1');

    expect(BaremetalRecord.settleDispatchedJob).toHaveBeenCalledWith('job-1', JobStatus.Failed, 'queue down');
  });

  it('sends no saga when the job row cannot be created', async () => {
    vi.spyOn(BaremetalRecord, 'createJob').mockRejectedValue(new Error('db down'));

    await expect(service.provisionAllocatedHost('server-1', ['ssh-key'], 'org-1')).rejects.toThrow('db down');

    expect(deployments.createDeployment).not.toHaveBeenCalled();
    expect(zctrlProvision.provisionDevice).not.toHaveBeenCalled();
  });

  it('settles the job row Failed and creates no deployment when the device stays claimed', async () => {
    deviceClaim.acquireWithin.mockResolvedValue(null);

    await service.provisionAllocatedHost('server-1', ['ssh-key'], 'org-1');

    expect(BaremetalRecord.settleDispatchedJob).toHaveBeenCalledWith(
      'job-1',
      JobStatus.Failed,
      'Device device-1 is still held by another lifecycle request',
    );
    expect(deployments.createDeployment).not.toHaveBeenCalled();
    expect(deviceClaim.release).not.toHaveBeenCalled();
  });

  it('releases the claim when the deployment cannot be created', async () => {
    deployments.createDeployment.mockRejectedValue(new Error('db down'));

    await service.provisionAllocatedHost('server-1', ['ssh-key'], 'org-1');

    expect(deviceClaim.release).toHaveBeenCalledWith('device-1', 'claim-1');
    expect(zctrlProvision.provisionDevice).not.toHaveBeenCalled();
  });
});
