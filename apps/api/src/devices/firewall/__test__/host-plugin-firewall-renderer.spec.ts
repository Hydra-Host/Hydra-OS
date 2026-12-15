import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { HostPluginFirewallRenderer } from '../host-plugin-firewall-renderer';
import { FirewallService } from '../service';

const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('HostPluginFirewallRenderer', () => {
  it('passes device and format to the host renderer', async () => {
    const rules = { deviceId: DEVICE_ID, isVpc: false, format: 'iptables', blocks: [] };
    const renderForDevice = vi.fn().mockResolvedValue(rules);
    const module = await Test.createTestingModule({
      providers: [HostPluginFirewallRenderer, { provide: FirewallService, useValue: { renderForDevice } }],
    }).compile();

    await expect(
      module.get(HostPluginFirewallRenderer).renderForDevice({ deviceId: DEVICE_ID, format: 'iptables' }),
    ).resolves.toEqual(rules);
    expect(renderForDevice).toHaveBeenCalledWith(DEVICE_ID, 'iptables');
  });

  it('passes the device to the host apply-payload renderer and returns its result unchanged', async () => {
    const result = { ok: false, missing: [{ code: 'no_zctrl_networks', message: 'm' }] };
    const renderApplyPayloadForDevice = vi.fn().mockResolvedValue(result);
    const module = await Test.createTestingModule({
      providers: [HostPluginFirewallRenderer, { provide: FirewallService, useValue: { renderApplyPayloadForDevice } }],
    }).compile();

    await expect(
      module.get(HostPluginFirewallRenderer).renderApplyPayloadForDevice({ deviceId: DEVICE_ID }),
    ).resolves.toBe(result);
    expect(renderApplyPayloadForDevice).toHaveBeenCalledWith(DEVICE_ID);
  });
});
