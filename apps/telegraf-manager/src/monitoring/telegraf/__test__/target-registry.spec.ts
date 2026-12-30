import { describe, expect, it } from 'vitest';

import { TargetRegistry } from '../target-registry';

describe('TargetRegistry', () => {
  it('stays unprimed on diff pushes until a full snapshot arrives', () => {
    const registry = new TargetRegistry();
    expect(registry.isPrimed()).toBe(false);
    registry.upsert({ device_id: 'a' });
    registry.remove('b');
    expect(registry.isPrimed()).toBe(false);
    registry.replaceAll([{ device_id: 'a' }, { device_id: 'c' }]);
    expect(registry.isPrimed()).toBe(true);
  });

  it('lists devices sorted by device_id regardless of insertion order', () => {
    const registry = new TargetRegistry();
    registry.upsert({ device_id: 'c' });
    registry.upsert({ device_id: 'a' });
    registry.upsert({ device_id: 'b' });
    expect(registry.list().map((d) => d.device_id)).toEqual(['a', 'b', 'c']);
  });

  it('upsert replaces an existing device by id', () => {
    const registry = new TargetRegistry();
    registry.upsert({ device_id: 'a', monitoring_tier: 'full' });
    registry.upsert({ device_id: 'a', monitoring_tier: 'suspended' });
    expect(registry.list()).toEqual([{ device_id: 'a', monitoring_tier: 'suspended' }]);
  });

  it('remove deletes a device without priming', () => {
    const registry = new TargetRegistry();
    registry.upsert({ device_id: 'a' });
    registry.upsert({ device_id: 'b' });
    registry.remove('a');
    expect(registry.list().map((d) => d.device_id)).toEqual(['b']);
    expect(registry.isPrimed()).toBe(false);
  });

  it('replaceAll swaps the whole set', () => {
    const registry = new TargetRegistry();
    registry.upsert({ device_id: 'a' });
    registry.replaceAll([{ device_id: 'x' }, { device_id: 'y' }]);
    expect(registry.list().map((d) => d.device_id)).toEqual(['x', 'y']);
  });

  it('replaceAll with an empty set primes and clears', () => {
    const registry = new TargetRegistry();
    registry.replaceAll([]);
    expect(registry.isPrimed()).toBe(true);
    expect(registry.list()).toEqual([]);
  });

  it('tierOf returns the pushed tier, and null for a device the zone controller has no outcome for yet', () => {
    const registry = new TargetRegistry();
    registry.upsert({ device_id: 'a', monitoring_tier: 'unauthorized' });
    registry.upsert({ device_id: 'b' });
    expect(registry.tierOf('a')).toBe('unauthorized');
    expect(registry.tierOf('b')).toBeNull();
    expect(registry.tierOf('missing')).toBeNull();
  });

  it('keeps out a descriptor whose address is not an IP literal, on upsert and on replaceAll', () => {
    const registry = new TargetRegistry();
    registry.upsert({ device_id: 'a', bmc_ip: 'host.example.com' });
    registry.replaceAll([
      { device_id: 'b', bmc_ip: '10.0.0.2' },
      { device_id: 'c', icmp_addresses: { ipmi: 'x"y' } },
    ]);
    expect(registry.list()).toEqual([{ device_id: 'b', bmc_ip: '10.0.0.2' }]);
  });
});
