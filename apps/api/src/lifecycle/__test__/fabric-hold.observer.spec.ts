import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JobType, LifecycleJobPhase, RequestSource } from '@repo/database';
import { LifecycleJobRecord } from '@repo/lifecycle';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClusterNetworkService, EAST_WEST_FAILED_CUSTOMER_ERROR } from '../cluster-network.service';
import { LifecycleService } from '../lifecycle.service';
import { FabricHoldObserver } from '../observers/fabric-hold.observer';

type Handler = (event: unknown) => void | Promise<void>;

const applied = {
  deploymentId: 'dep-1',
  deviceId: 'device-1',
  zoneId: 'zone-1',
  organizationId: 'org-1',
  pkey: '0x1000',
  planId: 'plan-1',
};

const failed = {
  ...applied,
  operation: 'apply' as const,
  errorCode: 'verify_failed',
  message: 'guid never showed up',
};

function heldJob() {
  return LifecycleJobRecord.build({
    id: 'job-1',
    jobType: JobType.Provision,
    phase: LifecycleJobPhase.DEFERRED,
    deviceId: 'device-1',
    deploymentId: 'dep-1',
    organizationId: 'org-1',
    performedBy: 'user-1',
    source: RequestSource.API,
    payload: {},
  });
}

describe('FabricHoldObserver', () => {
  const handlers = new Map<string, Handler>();
  const eventBus = {
    emit: vi.fn(),
    off: vi.fn(),
    on: vi.fn((event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    }),
  };
  const lifecycle = {
    resumeDeferred: vi.fn().mockResolvedValue(true),
    abortDeferred: vi.fn().mockResolvedValue(true),
  };
  const clusterNetwork = { detach: vi.fn().mockResolvedValue(undefined) };
  let observer: FabricHoldObserver;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useFakeTimers();
    handlers.clear();
    lifecycle.resumeDeferred.mockResolvedValue(true);
    lifecycle.abortDeferred.mockResolvedValue(true);
    const moduleRef = await Test.createTestingModule({
      providers: [
        FabricHoldObserver,
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: LifecycleService, useValue: lifecycle },
        { provide: ClusterNetworkService, useValue: clusterNetwork },
      ],
    }).compile();
    observer = moduleRef.get(FabricHoldObserver);
    observer.onModuleInit();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function emit(event: string, payload: unknown) {
    const pending = handlers.get(event)!(payload);
    await vi.runAllTimersAsync();
    await pending;
  }

  it('subscribes to both fabric outcomes and unsubscribes on destroy', () => {
    expect([...handlers.keys()]).toEqual(['deployment.fabric_applied', 'deployment.fabric_failed']);

    observer.onModuleDestroy();

    expect(handlers.size).toBe(0);
  });

  it('resumes the provision held for a rental once its apply has verified', async () => {
    const find = vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(heldJob());

    await emit('deployment.fabric_applied', applied);

    expect(find).toHaveBeenCalledWith({
      where: { deploymentId: 'dep-1', jobType: JobType.Provision, phase: LifecycleJobPhase.DEFERRED },
    });
    expect(lifecycle.resumeDeferred).toHaveBeenCalledWith('job-1');
    expect(clusterNetwork.detach).not.toHaveBeenCalled();
  });

  it('keeps looking briefly for a provision that has not parked itself yet', async () => {
    const find = vi
      .spyOn(LifecycleJobRecord, 'findOneUnscoped')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(heldJob());
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(null);

    await emit('deployment.fabric_applied', applied);

    expect(find).toHaveBeenCalledTimes(3);
    expect(lifecycle.resumeDeferred).toHaveBeenCalledWith('job-1');
  });

  it('ends the held provision when its apply failed and leaves the release to abortDeferred', async () => {
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(heldJob());

    await emit('deployment.fabric_failed', failed);

    expect(lifecycle.abortDeferred).toHaveBeenCalledWith('job-1', EAST_WEST_FAILED_CUSTOMER_ERROR);
    expect(clusterNetwork.detach).not.toHaveBeenCalled();
    expect(lifecycle.resumeDeferred).not.toHaveBeenCalled();
  });

  it('tells the customer nothing of the zone controller error and logs all of it', async () => {
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(heldJob());
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const otherRental = '9b2f7c1e-5d44-4c1a-9f0e-3a6b8d2e7f10';
    const message =
      `ufm_unreachable: POST https://10.20.0.5:9443/ufmRest/resources/pkeys answered 502 (UFM_URLS); ` +
      `GUID a088c20300e10101 is also in partition 0x1001 of deployment ${otherRental}`;

    await emit('deployment.fabric_failed', { ...failed, errorCode: 'ufm_unreachable', message });

    const reason = String(lifecycle.abortDeferred.mock.calls[0]?.[1]);
    for (const internal of ['https://', '10.20.0.5', 'UFM_', otherRental, '0x1000', '0x1001', 'a088c20300e10101']) {
      expect(reason).not.toContain(internal);
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('0x1000 apply failed (ufm_unreachable): ' + message));
  });

  it('releases the host when the resume lost its claim because the rental was ended meanwhile', async () => {
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(heldJob());
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue({ data: { endDate: new Date() } });
    lifecycle.resumeDeferred.mockResolvedValueOnce(false);

    await emit('deployment.fabric_applied', applied);

    expect(clusterNetwork.detach).toHaveBeenCalledWith('dep-1', 'device-1');
  });

  it('leaves a provision parked again by the resume alone', async () => {
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(heldJob());
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue({ data: { endDate: null } });
    lifecycle.resumeDeferred.mockResolvedValueOnce(false);

    await emit('deployment.fabric_applied', applied);

    expect(clusterNetwork.detach).not.toHaveBeenCalled();
  });

  it('does not release when another actor already ended the held provision', async () => {
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(heldJob());
    lifecycle.abortDeferred.mockResolvedValueOnce(false);

    await emit('deployment.fabric_failed', failed);

    expect(clusterNetwork.detach).not.toHaveBeenCalled();
  });

  it('ignores release failures', async () => {
    const find = vi.spyOn(LifecycleJobRecord, 'findOneUnscoped');

    await emit('deployment.fabric_failed', { ...failed, operation: 'release' });

    expect(find).not.toHaveBeenCalled();
    expect(lifecycle.abortDeferred).not.toHaveBeenCalled();
  });

  it.each([
    ['deployment.fabric_applied', applied],
    ['deployment.fabric_failed', failed],
  ])('releases the host when %s lands after its rental was ended by someone else', async (event, payload) => {
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(null);
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue({ data: { endDate: new Date() } });

    await emit(event, payload);

    expect(lifecycle.resumeDeferred).not.toHaveBeenCalled();
    expect(lifecycle.abortDeferred).not.toHaveBeenCalled();
    expect(clusterNetwork.detach).toHaveBeenCalledWith('dep-1', 'device-1');
  });

  it('leaves a live rental alone when no provision is held for it', async () => {
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(null);
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue({ data: { endDate: null } });

    await emit('deployment.fabric_applied', applied);

    expect(lifecycle.resumeDeferred).not.toHaveBeenCalled();
    expect(clusterNetwork.detach).not.toHaveBeenCalled();
  });

  it('survives a failing resume', async () => {
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(heldJob());
    lifecycle.resumeDeferred.mockRejectedValueOnce(new Error('db down'));

    await expect(emit('deployment.fabric_applied', applied)).resolves.toBeUndefined();
  });
});
