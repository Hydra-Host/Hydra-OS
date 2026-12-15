import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { HostPluginNetplanRenderer } from '../host-plugin-netplan-renderer';
import { NetplanService } from '../netplan.service';

const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const YAML = 'network:\n  version: 2\n';

async function rendererWith(resolveForDevice: ReturnType<typeof vi.fn>) {
  const module = await Test.createTestingModule({
    providers: [HostPluginNetplanRenderer, { provide: NetplanService, useValue: { resolveForDevice } }],
  }).compile();
  return module.get(HostPluginNetplanRenderer);
}

describe('HostPluginNetplanRenderer', () => {
  it('passes device and phase to the host resolver, respecting the override by default', async () => {
    const resolveForDevice = vi.fn().mockResolvedValue({ yaml: YAML, noPlan: false });
    const renderer = await rendererWith(resolveForDevice);

    await expect(renderer.renderForDevice({ deviceId: DEVICE_ID, phase: 'deploy' })).resolves.toEqual({
      yaml: YAML,
      noPlan: false,
    });
    expect(resolveForDevice).toHaveBeenCalledWith(DEVICE_ID, 'deploy', false);
  });

  it('forwards ignoreOverride so the admin compare view can bypass a stored override', async () => {
    const resolveForDevice = vi.fn().mockResolvedValue({ yaml: YAML, noPlan: false });
    const renderer = await rendererWith(resolveForDevice);

    await renderer.renderForDevice({ deviceId: DEVICE_ID, phase: 'live', ignoreOverride: true });
    expect(resolveForDevice).toHaveBeenCalledWith(DEVICE_ID, 'live', true);
  });

  it('surfaces the resolver no-plan signal to the plugin', async () => {
    const resolveForDevice = vi.fn().mockResolvedValue({ yaml: YAML, noPlan: true });
    const renderer = await rendererWith(resolveForDevice);

    await expect(renderer.renderForDevice({ deviceId: DEVICE_ID, phase: 'live' })).resolves.toMatchObject({
      noPlan: true,
    });
  });
});
