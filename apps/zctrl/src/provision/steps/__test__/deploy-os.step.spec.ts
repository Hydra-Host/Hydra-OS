import { describe, expect, it, vi } from 'vitest';

import { AgentNotConnected } from '@repo/agent-channel-server';

import { makeBootGuard, makeBootReader } from '../../../saga-framework/__test__/boot-guard.fixture.js';
import type { ResultTrustMode, SessionBoot } from '../../../saga-framework/saga-boot.js';
import { NonRetryableSagaError } from '../../../saga-framework/saga-runner.service.js';
import type { SagaContext } from '../../../saga-framework/saga.types.js';
import { DeployOsStep } from '../deploy-os.step.js';

function makeCtx(overrides: Partial<SagaContext> = {}): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'deploy_os',
    deviceId: 'dev-1',
    payload: {},
    jobId: 'job-1',
    attempt: 1,
    metadata: {},
    stepResults: {},
    ...overrides,
  };
}

function validDeviceData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    netplan: 'network:\n  version: 2\n',
    gpu_model: 'h100',
    purge_ttys: true,
    serial_port: 'ttyS0',
    serial_baud: 115200,
    device_type: 'gpu',
    network_type: 'ethernet',
    ...overrides,
  };
}

function makeStep(reader = makeBootReader(), mode?: ResultTrustMode) {
  const deployOs = vi.fn().mockResolvedValue({ deployed: true });
  const factory = { create: vi.fn().mockResolvedValue({ deployOs }) };
  const logger = { warning: vi.fn().mockResolvedValue(undefined) };
  const { guard, logger: guardLogger } = makeBootGuard(reader, mode);
  const step = new DeployOsStep(factory, logger, guard);
  return { step, factory, deployOs, logger, guardLogger };
}

describe('DeployOsStep', () => {
  it('throws a NonRetryableSagaError when device_id is missing (non-orchestration guard)', async () => {
    const { step } = makeStep();
    await expect(step.execute(makeCtx({ deviceId: null }))).rejects.toBeInstanceOf(NonRetryableSagaError);
    await expect(step.execute(makeCtx({ deviceId: null }))).rejects.toThrow('device_id is required');
  });

  it('propagates the skipped signal from resolve_deploy_target without calling orchestration', async () => {
    const { step, factory } = makeStep();
    const ctx = makeCtx({
      stepResults: { resolve_deploy_target: { skipped: true, reason: 'ipxe_url provided' } },
    });

    const result = await step.execute(ctx);

    expect(result).toEqual({ skipped: true, reason: 'ipxe_url provided' });
    expect(factory.create).not.toHaveBeenCalled();
  });

  it('throws a NonRetryableSagaError when device_data.netplan is missing', async () => {
    const { step, factory } = makeStep();
    const ctx = makeCtx({
      payload: { device_data: validDeviceData({ netplan: null }) },
    });

    const error = await step.execute(ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NonRetryableSagaError);
    expect((error as Error).message).toContain('netplan');
    expect(factory.create).not.toHaveBeenCalled();
  });

  it('warns (using defaults) but still deploys when payload-required fields are missing', async () => {
    const { step, logger, deployOs } = makeStep();
    const ctx = makeCtx({
      payload: { device_data: { netplan: 'network:\n  version: 2\n' } },
    });

    await step.execute(ctx);

    expect(logger.warning).toHaveBeenCalledTimes(1);
    expect(logger.warning.mock.calls[0][0]).toContain('using defaults');
    expect(deployOs).toHaveBeenCalledTimes(1);
  });

  it('deploys with mapped device data when payload is complete', async () => {
    const { step, logger, deployOs } = makeStep();
    const ctx = makeCtx({
      payload: {
        device_data: validDeviceData(),
        lifecycle_data: { node_desc: 'rack-7' },
      },
      stepResults: {
        resolve_deploy_target: { os_payload: { distro: 'ubuntu' } },
        prepare_storage: { target_path: '/target' },
      },
    });

    const result = await step.execute(ctx);

    expect(logger.warning).not.toHaveBeenCalled();
    expect(result).toEqual({ deployed: true });
    expect(deployOs).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'dev-1',
        osPayload: { distro: 'ubuntu' },
        storage: { target_path: '/target' },
        nodeDesc: 'rack-7',
        deviceNetplan: 'network:\n  version: 2\n',
        deviceGpuModel: 'h100',
        devicePurgeTtys: true,
        deviceSerialPort: 'ttyS0',
        deviceSerialBaud: 115200,
        deviceType: 'gpu',
        deviceNetworkType: 'ethernet',
      }),
    );
  });

  it('drops a serial console outside the rule, warns and deploys with the default console', async () => {
    const { step, logger, deployOs } = makeStep();
    const ctx = makeCtx({
      payload: { device_data: validDeviceData({ serial_port: 'ttyS1 x=1', serial_baud: 115200 }) },
    });

    await step.execute(ctx);

    expect(logger.warning).toHaveBeenCalledTimes(1);
    expect(logger.warning.mock.calls[0][0]).toContain('serial_port');
    expect(logger.warning.mock.calls[0][0]).toContain('using the default console');
    expect(deployOs).toHaveBeenCalledWith(expect.objectContaining({ deviceSerialPort: null, deviceSerialBaud: null }));
  });

  it('keeps the port and warns about the default baud when only the baud is outside the rule', async () => {
    const { step, logger, deployOs } = makeStep();
    const ctx = makeCtx({
      payload: { device_data: validDeviceData({ serial_port: 'ttyS1', serial_baud: 31337 }) },
    });

    await step.execute(ctx);

    expect(logger.warning).toHaveBeenCalledTimes(1);
    expect(logger.warning.mock.calls[0][0]).toContain('serial_baud');
    expect(logger.warning.mock.calls[0][0]).toContain('keeping serial_port ttyS1 at the default baud');
    expect(deployOs).toHaveBeenCalledWith(expect.objectContaining({ deviceSerialPort: 'ttyS1', deviceSerialBaud: null }));
  });

  it('passes a serial console inside the rule through', async () => {
    const { step, logger, deployOs } = makeStep();
    const ctx = makeCtx({
      payload: { device_data: validDeviceData({ serial_port: 'ttyS1', serial_baud: 115200 }) },
    });

    await step.execute(ctx);

    expect(logger.warning).not.toHaveBeenCalled();
    expect(deployOs).toHaveBeenCalledWith(
      expect.objectContaining({ deviceSerialPort: 'ttyS1', deviceSerialBaud: 115200 }),
    );
  });
});

describe('DeployOsStep boot guard', () => {
  const OTHER_BOOT: SessionBoot = { bootId: 'boot-2', planId: 'plan-1', connectedAt: 200 };
  const OTHER_PLAN: SessionBoot = { bootId: 'boot-1', planId: 'plan-other', connectedAt: 100 };
  const deployCtx = () => makeCtx({ payload: { device_data: validDeviceData() } });

  it('refuses a session of another plan before the deploy in enforce', async () => {
    const { step, deployOs } = makeStep(makeBootReader(OTHER_PLAN), 'enforce');
    await expect(step.execute(deployCtx())).rejects.toBeInstanceOf(NonRetryableSagaError);
    expect(deployOs).not.toHaveBeenCalled();
  });

  it('rejects with AgentNotConnected and no deploy when the device has no session', async () => {
    const { step, deployOs } = makeStep(makeBootReader(null));
    await expect(step.execute(deployCtx())).rejects.toBeInstanceOf(AgentNotConnected);
    expect(deployOs).not.toHaveBeenCalled();
  });

  it('warns and deploys for a session of another plan in observe', async () => {
    const { step, deployOs, guardLogger } = makeStep(makeBootReader(OTHER_PLAN));
    await step.execute(deployCtx());
    expect(deployOs).toHaveBeenCalledTimes(1);
    expect(guardLogger.warning.mock.calls[0][0]).toContain('WOULD REFUSE deploy_os');
  });

  it('fails without a retry when the boot changed after the deploy in enforce', async () => {
    const reader = makeBootReader();
    const { step } = makeStep(reader, 'enforce');
    reader.read.mockReturnValueOnce({ bootId: 'boot-1', planId: 'plan-1', connectedAt: 100 }).mockReturnValue(OTHER_BOOT);
    await expect(step.execute(deployCtx())).rejects.toBeInstanceOf(NonRetryableSagaError);
  });

  it('returns the result and warns once when the boot changed in observe', async () => {
    const reader = makeBootReader();
    const { step, guardLogger } = makeStep(reader);
    reader.read.mockReturnValueOnce({ bootId: 'boot-1', planId: 'plan-1', connectedAt: 100 }).mockReturnValue(OTHER_BOOT);
    await expect(step.execute(deployCtx())).resolves.toEqual({ deployed: true });
    expect(guardLogger.warning).toHaveBeenCalledTimes(1);
  });

  it('fails without a retry when a second live session of another boot exists in enforce', async () => {
    const reader = makeBootReader(undefined, [{ bootId: 'boot-1', planId: 'plan-1', connectedAt: 100 }, OTHER_BOOT]);
    const { step } = makeStep(reader, 'enforce');
    await expect(step.execute(deployCtx())).rejects.toBeInstanceOf(NonRetryableSagaError);
  });
});
