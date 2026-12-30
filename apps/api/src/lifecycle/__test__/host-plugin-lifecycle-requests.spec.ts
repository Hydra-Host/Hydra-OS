import { RequestSource } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostPluginLifecycleRequests } from '../host-plugin-lifecycle-requests';
import type { LifecycleService } from '../lifecycle.service';

const JOB = {
  data: { id: 'job-1', jobType: 'Provision', phase: 'DISPATCHED' },
};

const DISK_LAYOUT = {
  config: 'direct',
  format: 'ext4' as const,
  mountpoint: '/',
  diskType: 'NVMe',
  disks: ['nvme0n1'],
  wipe: true,
};

describe('HostPluginLifecycleRequests', () => {
  const lifecycle = {
    requestProvisionAsOperator: vi.fn().mockResolvedValue(JOB),
    requestProvision: vi.fn().mockResolvedValue(JOB),
    requestReprovision: vi.fn().mockResolvedValue(JOB),
    requestDeprovision: vi.fn().mockResolvedValue(JOB),
    requestDeprovisionWithoutDeployment: vi.fn().mockResolvedValue(JOB),
    requestReboot: vi.fn().mockResolvedValue(JOB),
    requestPowerControl: vi.fn().mockResolvedValue(JOB),
  };

  let adapter: HostPluginLifecycleRequests;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new HostPluginLifecycleRequests(lifecycle as unknown as LifecycleService);
  });

  it('routes requestProvision through requestProvisionAsOperator (not requestProvision)', async () => {
    const ref = await adapter.requestProvision({
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'box',
      operatingSystemSlug: 'ubuntu-22.04',
      sshKeyIds: ['11111111-1111-4111-8111-111111111111'],
      diskLayouts: [DISK_LAYOUT],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.UI,
    });

    expect(lifecycle.requestProvisionAsOperator).toHaveBeenCalled();
    expect(lifecycle.requestProvision).not.toHaveBeenCalled();
    expect(ref).toEqual({ jobId: 'job-1', jobType: 'Provision', phase: 'DISPATCHED' });
  });

  it('forwards retry attribution beside the engine request, not inside it', async () => {
    await adapter.requestProvision({
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'box',
      operatingSystemSlug: 'ubuntu-22.04',
      sshKeyIds: ['11111111-1111-4111-8111-111111111111'],
      diskLayouts: [DISK_LAYOUT],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.UI,
      retriedFromJobId: 'job-old',
      retriedBy: 'operator-1',
      triggeredByEmail: 'op@hydrahost.test',
    });

    expect(lifecycle.requestProvisionAsOperator).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'device-1', userId: 'user-1' }),
      { retriedFromJobId: 'job-old', retriedBy: 'operator-1', triggeredByEmail: 'op@hydrahost.test' },
      { bypassMaintenanceGate: true },
    );
    const [engineRequest] = lifecycle.requestProvisionAsOperator.mock.calls[0];
    expect(engineRequest).not.toHaveProperty('retriedFromJobId');
    expect(engineRequest).not.toHaveProperty('retriedBy');
  });

  it('forwards retryReason in the audit payload', async () => {
    await adapter.requestProvision({
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'box',
      operatingSystemSlug: 'ubuntu-22.04',
      sshKeyIds: ['11111111-1111-4111-8111-111111111111'],
      diskLayouts: [DISK_LAYOUT],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.UI,
      retriedFromJobId: 'job-old',
      retriedBy: 'operator-1',
      retryReason: 'BMC hung',
      triggeredByEmail: 'op@hydrahost.test',
    });

    expect(lifecycle.requestProvisionAsOperator).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'device-1', userId: 'user-1' }),
      {
        retriedFromJobId: 'job-old',
        retriedBy: 'operator-1',
        retryReason: 'BMC hung',
        triggeredByEmail: 'op@hydrahost.test',
      },
      { bypassMaintenanceGate: true },
    );
    const [engineRequest] = lifecycle.requestProvisionAsOperator.mock.calls[0];
    expect(engineRequest).not.toHaveProperty('retryReason');
  });

  it('does not attach retryReason without the retry pair', async () => {
    await adapter.requestProvision({
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'box',
      operatingSystemSlug: 'ubuntu-22.04',
      sshKeyIds: ['11111111-1111-4111-8111-111111111111'],
      diskLayouts: [DISK_LAYOUT],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.UI,
      retryReason: 'BMC hung',
      triggeredByEmail: 'op@hydrahost.test',
    });

    expect(lifecycle.requestProvisionAsOperator).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'device-1', userId: 'user-1' }),
      { triggeredByEmail: 'op@hydrahost.test' },
      { bypassMaintenanceGate: true },
    );
  });

  it('rejects a bad operatingSystemSlug before calling the engine', async () => {
    await expect(
      adapter.requestReprovision({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        deploymentName: 'box',
        operatingSystemSlug: 'NOT VALID',
        sshKeyIds: ['11111111-1111-4111-8111-111111111111'],
        diskLayouts: [DISK_LAYOUT],
        cloudInit: null,
        ipxeUrl: null,
        customizations: null,
        source: RequestSource.UI,
      }),
    ).rejects.toThrow();
    expect(lifecycle.requestReprovision).not.toHaveBeenCalled();
  });

  it('rejects a bad diskLayouts entry before calling the engine', async () => {
    await expect(
      adapter.requestReprovision({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        deploymentName: 'box',
        operatingSystemSlug: 'ubuntu-22.04',
        sshKeyIds: ['11111111-1111-4111-8111-111111111111'],
        diskLayouts: [{ ...DISK_LAYOUT, mountpoint: '/data; rm -rf /' }],
        cloudInit: null,
        ipxeUrl: null,
        customizations: null,
        source: RequestSource.UI,
      }),
    ).rejects.toThrow();
    expect(lifecycle.requestReprovision).not.toHaveBeenCalled();
  });

  it('rejects an invalid RequestSource on deprovision', async () => {
    const invalid = JSON.parse(
      JSON.stringify({
        deviceId: 'device-1',
        userId: 'user-1',
        organizationId: 'org-1',
        source: 'NOT_A_SOURCE',
      }),
    );
    await expect(adapter.requestDeprovision(invalid)).rejects.toThrow();
    expect(lifecycle.requestDeprovision).not.toHaveBeenCalled();
  });

  it('maps a successful deprovision to a job ref', async () => {
    const ref = await adapter.requestDeprovision({
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      source: RequestSource.UI,
      gateOverride: true,
    });
    expect(lifecycle.requestDeprovision).toHaveBeenCalledWith(
      expect.objectContaining({ source: RequestSource.UI, gateOverride: true }),
    );
    expect(ref.jobId).toBe('job-1');
  });

  it('maps a successful lifecycle deprovision (no deployment) to a job ref', async () => {
    const ref = await adapter.requestLifecycleDeprovision({
      deviceId: 'device-1',
      userId: 'user-1',
      source: RequestSource.UI,
    });
    expect(lifecycle.requestDeprovisionWithoutDeployment).toHaveBeenCalledWith({
      deviceId: 'device-1',
      userId: 'user-1',
      source: RequestSource.UI,
      triggeredByEmail: undefined,
    });
    expect(lifecycle.requestDeprovision).not.toHaveBeenCalled();
    expect(ref.jobId).toBe('job-1');
  });

  describe('expected rental', () => {
    const actor = { deviceId: 'device-1', userId: 'user-1', source: RequestSource.UI };
    const owned = { ...actor, organizationId: 'org-1' };

    it('forwards the deployment id, and null for none', async () => {
      await adapter.requestDeprovision({ ...owned, expectedDeploymentId: 'dep-1' });
      await adapter.requestLifecycleDeprovision({ ...actor, expectedDeploymentId: null });

      expect(lifecycle.requestDeprovision.mock.calls[0][0]).toHaveProperty('expectedDeploymentId', 'dep-1');
      expect(lifecycle.requestDeprovisionWithoutDeployment.mock.calls[0][0]).toHaveProperty(
        'expectedDeploymentId',
        null,
      );
    });

    it('keeps an omitted value undefined', async () => {
      await adapter.requestDeprovision(owned);
      await adapter.requestLifecycleDeprovision(actor);

      expect(lifecycle.requestDeprovision.mock.calls[0][0].expectedDeploymentId).toBeUndefined();
      expect(lifecycle.requestDeprovisionWithoutDeployment.mock.calls[0][0].expectedDeploymentId).toBeUndefined();
    });

    it.each([null, '', 7])('refuses %j as the rental to end', async (value) => {
      const invalid = JSON.parse(JSON.stringify({ ...owned, expectedDeploymentId: value }));

      await expect(adapter.requestDeprovision(invalid)).rejects.toThrow();
      expect(lifecycle.requestDeprovision).not.toHaveBeenCalled();
    });

    it('refuses a deployment id on a wipe', async () => {
      const invalid = JSON.parse(JSON.stringify({ ...actor, expectedDeploymentId: 'dep-1' }));

      await expect(adapter.requestLifecycleDeprovision(invalid)).rejects.toThrow();
      expect(lifecycle.requestDeprovisionWithoutDeployment).not.toHaveBeenCalled();
    });
  });

  describe('operator surface under maintenance', () => {
    const reprovisionInput = {
      deviceId: 'device-1',
      userId: 'user-1',
      organizationId: 'org-1',
      deploymentName: 'box',
      operatingSystemSlug: 'ubuntu-22.04',
      sshKeyIds: ['11111111-1111-4111-8111-111111111111'],
      diskLayouts: [DISK_LAYOUT],
      cloudInit: null,
      ipxeUrl: null,
      customizations: null,
      source: RequestSource.UI,
    };
    const powerInput = { deviceId: 'device-1', userId: 'user-1', organizationId: 'org-1', source: RequestSource.UI };

    it.each([
      [
        'requestProvision',
        () => adapter.requestProvision(reprovisionInput),
        () => lifecycle.requestProvisionAsOperator,
      ],
      ['requestReprovision', () => adapter.requestReprovision(reprovisionInput), () => lifecycle.requestReprovision],
      ['requestReboot', () => adapter.requestReboot(powerInput), () => lifecycle.requestReboot],
      [
        'requestPowerControl',
        () => adapter.requestPowerControl({ ...powerInput, operation: 'off' }),
        () => lifecycle.requestPowerControl,
      ],
    ])('%s asks the engine to skip the maintenance window refusal', async (_name, call, engine) => {
      await call();

      expect(engine()).toHaveBeenCalledOnce();
      expect(engine().mock.calls[0].at(-1)).toEqual({ bypassMaintenanceGate: true });
    });

    it('both deprovision paths reach the engine without a window check', async () => {
      await adapter.requestDeprovision({ ...powerInput });
      await adapter.requestLifecycleDeprovision({ deviceId: 'device-1', userId: 'user-1', source: RequestSource.UI });

      expect(lifecycle.requestDeprovision).toHaveBeenCalledOnce();
      expect(lifecycle.requestDeprovisionWithoutDeployment).toHaveBeenCalledOnce();
    });
  });
});
