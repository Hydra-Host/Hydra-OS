// proves a granted plugin reaches the device and manufacturer marks of the hub sync, and a plugin without db:full cannot.
import type { PluginDeviceTelemetry } from '@hydrahost/plugin-sdk';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { describe, expect, it } from 'vitest';

import { createPluginDeviceTelemetry, deniedDeviceTelemetry } from '../plugin-device-telemetry';

describe('createPluginDeviceTelemetry', () => {
  it('forwards the manufacturer mark to the hub sync', async () => {
    const sync = createDeviceTelemetrySyncMock();

    await createPluginDeviceTelemetry(sync).markManufacturerDirty('man-1');

    expect(sync.markManufacturerDirty).toHaveBeenCalledWith('man-1');
  });

  it('forwards the device ids and the previous zone to the hub sync', () => {
    const sync = createDeviceTelemetrySyncMock();

    createPluginDeviceTelemetry(sync).markDirty(['dev-1', null, 'dev-2'], { previousZoneId: 'zone-1' });

    expect(sync.markDirty).toHaveBeenCalledWith(['dev-1', null, 'dev-2'], { previousZoneId: 'zone-1' });
  });

  it('exposes no other mark', () => {
    expect(Object.keys(createPluginDeviceTelemetry(createDeviceTelemetrySyncMock())).sort()).toEqual([
      'markDirty',
      'markManufacturerDirty',
    ]);
  });
});

describe('deniedDeviceTelemetry', () => {
  it.each([
    ['markDirty', (telemetry: PluginDeviceTelemetry) => telemetry.markDirty(['dev-1'])],
    ['markManufacturerDirty', (telemetry: PluginDeviceTelemetry) => telemetry.markManufacturerDirty('man-1')],
  ])('names the plugin and the missing grant when %s is read', (_name, mark) => {
    expect(() => mark(deniedDeviceTelemetry('probe'))).toThrow(
      `Plugin "probe" injects PLUGIN_DEVICE_TELEMETRY without dataAccess: 'full' in its manifest and the db:full grant`,
    );
  });
});
