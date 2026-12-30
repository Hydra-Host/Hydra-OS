import { describe, expect, it, vi } from 'vitest';

import { NonRetryableSagaError } from '../../../saga-framework/saga-runner.service.js';
import type { SagaContext } from '../../../saga-framework/saga.types.js';
import { ResolveDeployTargetStep } from '../resolve-deploy-target.step.js';

function makeCtx(overrides: Partial<SagaContext> = {}): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'resolve_deploy_target',
    deviceId: 'dev-1',
    payload: {},
    jobId: 'job-1',
    attempt: 1,
    metadata: {},
    stepResults: {},
    ...overrides,
  };
}

function makeStep() {
  const resolveDeployTarget = vi.fn().mockResolvedValue({ os_payload: { distro: 'ubuntu' } });
  const factory = { create: vi.fn().mockResolvedValue({ resolveDeployTarget }) };
  const logger = { info: vi.fn().mockResolvedValue(undefined) };
  const step = new ResolveDeployTargetStep(factory, logger);
  return { step, factory, resolveDeployTarget, logger };
}

describe('ResolveDeployTargetStep', () => {
  it('throws a NonRetryableSagaError (fail-fast) when device_id is null', async () => {
    const { step } = makeStep();
    await expect(step.execute(makeCtx({ deviceId: null }))).rejects.toBeInstanceOf(NonRetryableSagaError);
    await expect(step.execute(makeCtx({ deviceId: null }))).rejects.toThrow(/device_id is required/);
  });

  it('produces the skipped signal (and does not call orchestration) when an iPXE URL is provided', async () => {
    const { step, factory, logger } = makeStep();
    const ctx = makeCtx({
      payload: { lifecycle_data: { ipxe_url: 'http://boot/ipxe' } },
    });

    const result = await step.execute(ctx);

    expect(result).toEqual({ skipped: true, reason: 'ipxe_url provided' });
    expect(factory.create).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('keeps the custom iPXE URL out of the log and the step result', async () => {
    const { step, logger } = makeStep();
    const url = 'https://u:UrlMark1@host/boot.ipxe?token=UrlMark2';

    const result = await step.execute(makeCtx({ payload: { lifecycle_data: { ipxe_url: url } } }));

    const seen = JSON.stringify([result, logger.info.mock.calls]);
    expect(seen).not.toContain('UrlMark1');
    expect(seen).not.toContain('UrlMark2');
  });

  it('resolves through orchestration when no iPXE URL is present', async () => {
    const { step, resolveDeployTarget } = makeStep();
    const ctx = makeCtx({
      payload: { platform: { kind: 'oci' }, boot_device: 'disk', lifecycle_data: {} },
    });

    const result = await step.execute(ctx);

    expect(result).toEqual({ os_payload: { distro: 'ubuntu' } });
    expect(resolveDeployTarget).toHaveBeenCalledWith({
      deviceId: 'dev-1',
      platform: { kind: 'oci' },
      lifecycleData: {},
      bootDevice: 'disk',
    });
  });

  it('coerces non-object platform/lifecycle_data payload fields to {} instead of trusting an unsafe cast', async () => {
    const { step, resolveDeployTarget } = makeStep();
    await step.execute(makeCtx({ deviceId: '42', payload: { platform: 'not-an-object' } }));
    expect(resolveDeployTarget).toHaveBeenCalledWith({
      deviceId: '42',
      platform: {},
      lifecycleData: {},
      bootDevice: 'pxe',
    });
  });

  it.each([{ value: null }, { value: [] }, { value: 'not-an-object' }, { value: undefined }])(
    'treats a $value platform and lifecycle_data as an empty mapping',
    async ({ value }) => {
      const { step, resolveDeployTarget } = makeStep();
      await step.execute(makeCtx({ payload: { platform: value, lifecycle_data: value } }));
      expect(resolveDeployTarget).toHaveBeenCalledWith({
        deviceId: 'dev-1',
        platform: {},
        lifecycleData: {},
        bootDevice: 'pxe',
      });
    },
  );

  it('passes object platform and lifecycle_data through as-is', async () => {
    const { step, resolveDeployTarget } = makeStep();
    const platform = { kind: 'oci' };
    const lifecycleData = { os: 'ubuntu' };
    await step.execute(makeCtx({ payload: { platform, lifecycle_data: lifecycleData } }));
    expect(resolveDeployTarget.mock.lastCall?.[0].platform).toBe(platform);
    expect(resolveDeployTarget.mock.lastCall?.[0].lifecycleData).toBe(lifecycleData);
  });

  it('passes through a string boot_device and defaults non-strings to pxe', async () => {
    const { step, resolveDeployTarget } = makeStep();
    await step.execute(makeCtx({ payload: { boot_device: 'disk', platform: { os_distro: 'ubuntu' } } }));
    expect(resolveDeployTarget).toHaveBeenCalledWith(
      expect.objectContaining({ bootDevice: 'disk', platform: { os_distro: 'ubuntu' } }),
    );

    resolveDeployTarget.mockClear();
    await step.execute(makeCtx({ payload: { boot_device: 123 } }));
    expect(resolveDeployTarget).toHaveBeenCalledWith(expect.objectContaining({ bootDevice: 'pxe' }));
  });

  it('defaults the boot device to pxe', async () => {
    const { step, resolveDeployTarget } = makeStep();
    await step.execute(makeCtx());
    expect(resolveDeployTarget).toHaveBeenCalledWith(expect.objectContaining({ bootDevice: 'pxe' }));
  });
});
