import { describe, expect, it } from 'vitest';

import { ZctrlPartitioner, ownsDevice } from '../partitioning';

describe('ownsDevice', () => {
  it('empty peers means no owner', () => {
    expect(ownsDevice('dev-1', 'zctrl-a', [])).toBe(false);
  });

  it('my id missing from peers means no owner', () => {
    expect(ownsDevice('dev-1', 'zctrl-a', ['zctrl-b', 'zctrl-c'])).toBe(false);
  });

  it('single zone controller owns everything', () => {
    for (let i = 0; i < 50; i++) {
      expect(ownsDevice(`dev-${i}`, 'zctrl-only', ['zctrl-only'])).toBe(true);
    }
  });

  it('exactly one owner per device across four peers', () => {
    const peers = ['zctrl-a', 'zctrl-b', 'zctrl-c', 'zctrl-d'];
    for (let i = 0; i < 200; i++) {
      const owners = peers.filter((p) => ownsDevice(`dev-${i}`, p, peers));
      expect(owners.length).toBe(1);
    }
  });

  it('decision is independent of peer input order', () => {
    const unsorted = ['zctrl-c', 'zctrl-a', 'zctrl-d', 'zctrl-b'];
    const sorted = [...unsorted].sort();
    for (let i = 0; i < 100; i++) {
      expect(ownsDevice(`dev-${i}`, 'zctrl-b', unsorted)).toBe(ownsDevice(`dev-${i}`, 'zctrl-b', sorted));
    }
  });

  it('roughly balanced across four peers over 1000 devices', () => {
    const peers = ['zctrl-a', 'zctrl-b', 'zctrl-c', 'zctrl-d'];
    const owned: Record<string, number> = Object.fromEntries(peers.map((p) => [p, 0]));
    for (let i = 0; i < 1000; i++) {
      for (const p of peers) {
        if (ownsDevice(`dev-${i}`, p, peers)) owned[p]++;
      }
    }
    for (const p of peers) {
      expect(owned[p]).toBeGreaterThan(150);
      expect(owned[p]).toBeLessThan(350);
    }
  });
});

describe('ZctrlPartitioner cached reads', () => {
  it('owns() with empty state returns false', () => {
    const partitioner = new ZctrlPartitioner(() => null);
    expect(partitioner.owns('dev-1')).toBe(false);
    expect(partitioner.peers()).toEqual([]);
  });
});

describe('ZctrlPartitioner with a zone controller in maintenance', () => {
  const devices = Array.from({ length: 200 }, (_, i) => `dev-${i}`);
  const registry = async () => [{ instance_id: 'zctrl-a' }, { instance_id: 'zctrl-b' }];

  it('gives the zone controller in maintenance no device', async () => {
    const partitioner = new ZctrlPartitioner(() => ({
      instanceId: 'zctrl-a',
      maintenanceIds: new Set(['zctrl-a']),
      getRegisteredInstances: registry,
    }));

    await partitioner.refreshPeers();

    expect(partitioner.peers()).toEqual(['zctrl-b']);
    expect(devices.filter((id) => partitioner.owns(id))).toEqual([]);
  });

  it('hands every device to the peer that stays in service', async () => {
    const partitioner = new ZctrlPartitioner(() => ({
      instanceId: 'zctrl-b',
      maintenanceIds: new Set(['zctrl-a']),
      getRegisteredInstances: registry,
    }));

    await partitioner.refreshPeers();

    expect(devices.filter((id) => partitioner.owns(id))).toEqual(devices);
  });
});
