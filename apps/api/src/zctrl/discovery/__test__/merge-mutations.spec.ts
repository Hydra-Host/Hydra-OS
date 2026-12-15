import { describe, expect, it } from 'vitest';
import type { DeviceMutation } from '../collectors/collector.types';
import { interfaceNameResolver } from '../collectors/interface-name';
import { mergeMutations } from '../merge-mutations';

describe('mergeMutations — interfaces', () => {
  const resolve = interfaceNameResolver([{ ifname: 'ens2', altnames: ['enp0s2'] }]);

  it('coalesces a NIC reported under a udev altname and its kernel name into one upsert named by the kernel name', () => {
    const buffered: DeviceMutation = {};

    mergeMutations(buffered, { upserts: { interfaces: [{ name: 'enp0s2', lldpNeighborName: 'sw-1' }] } }, resolve);
    mergeMutations(buffered, { upserts: { interfaces: [{ name: 'ens2', operstate: 'UP' }] } }, resolve);
    mergeMutations(
      buffered,
      { upserts: { interfaces: [{ name: 'ens2', macAddress: '52:54:00:da:00:05', speed: 10000 }] } },
      resolve,
    );

    expect(buffered.upserts?.interfaces).toEqual([
      { name: 'ens2', lldpNeighborName: 'sw-1', operstate: 'UP', macAddress: '52:54:00:da:00:05', speed: 10000 },
    ]);
  });

  it('concatenates ipAddresses across the coalesced upserts', () => {
    const buffered: DeviceMutation = {};

    mergeMutations(buffered, { upserts: { interfaces: [{ name: 'enp0s2', ipAddresses: ['10.0.0.1/24'] }] } }, resolve);
    mergeMutations(
      buffered,
      { upserts: { interfaces: [{ name: 'ens2', ipAddresses: ['192.168.200.100/24', 'fe80::1/64'] }] } },
      resolve,
    );

    expect(buffered.upserts?.interfaces).toEqual([
      { name: 'ens2', ipAddresses: ['10.0.0.1/24', '192.168.200.100/24', 'fe80::1/64'] },
    ]);
  });

  it('lets the later upsert win a field both report', () => {
    const buffered: DeviceMutation = {};

    mergeMutations(buffered, { upserts: { interfaces: [{ name: 'enp0s2', speed: 1000, mtu: 1500 }] } }, resolve);
    mergeMutations(buffered, { upserts: { interfaces: [{ name: 'ens2', speed: 10000 }] } }, resolve);

    expect(buffered.upserts?.interfaces).toEqual([{ name: 'ens2', speed: 10000, mtu: 1500 }]);
  });

  it('keeps names the map does not relate on separate upserts', () => {
    const buffered: DeviceMutation = {};

    mergeMutations(
      buffered,
      { upserts: { interfaces: [{ name: 'bond0', macAddress: 'aa:bb:cc:dd:ee:01' }] } },
      resolve,
    );
    mergeMutations(buffered, { upserts: { interfaces: [{ name: 'eth1', macAddress: 'aa:bb:cc:dd:ee:01' }] } }, resolve);

    expect(buffered.upserts?.interfaces?.map((i) => i.name)).toEqual(['bond0', 'eth1']);
  });

  it('coalesces by literal name when no resolver is given', () => {
    const buffered: DeviceMutation = {};

    mergeMutations(buffered, { upserts: { interfaces: [{ name: 'eno1', operstate: 'UP' }] } });
    mergeMutations(buffered, { upserts: { interfaces: [{ name: 'eno1', speed: 1000 }, { name: 'eno2' }] } });

    expect(buffered.upserts?.interfaces).toEqual([{ name: 'eno1', operstate: 'UP', speed: 1000 }, { name: 'eno2' }]);
  });
});

describe('mergeMutations — pciDevicesPartial', () => {
  it('keeps the partial marker when a later collector says nothing about pci', () => {
    const buffered: DeviceMutation = { pciDevicesPartial: true };

    mergeMutations(buffered, { deviceUpdate: { architecture: 'x86_64' } });

    expect(buffered.pciDevicesPartial).toBe(true);
  });

  it('keeps the partial marker when a later mutation reports a complete bus', () => {
    const buffered: DeviceMutation = { pciDevicesPartial: true };

    mergeMutations(buffered, { pciDevicesPartial: false });

    expect(buffered.pciDevicesPartial).toBe(true);
  });

  it('raises the marker when any merged mutation is partial', () => {
    const buffered: DeviceMutation = { upserts: { pciDevices: [] } };

    mergeMutations(buffered, { pciDevicesPartial: true });

    expect(buffered.pciDevicesPartial).toBe(true);
  });

  it('leaves the marker unset when every mutation reported a complete bus', () => {
    const buffered: DeviceMutation = {};

    mergeMutations(buffered, { pciDevicesPartial: false });

    expect(buffered.pciDevicesPartial).toBeUndefined();
  });
});

describe('mergeMutations — resetLifecycle', () => {
  it('keeps the reset request when a later mutation omits it', () => {
    const buffered: DeviceMutation = { resetLifecycle: true };

    mergeMutations(buffered, { warnings: ['x'] });

    expect(buffered.resetLifecycle).toBe(true);
  });

  it('raises the reset request when any merged mutation sets it', () => {
    const buffered: DeviceMutation = { deviceUpdate: { architecture: 'x86_64' } };

    mergeMutations(buffered, { resetLifecycle: true });

    expect(buffered.resetLifecycle).toBe(true);
  });

  it('leaves the reset request unset when no mutation sets it', () => {
    const buffered: DeviceMutation = {};

    mergeMutations(buffered, { warnings: ['x'] });

    expect(buffered.resetLifecycle).toBeUndefined();
  });
});

describe('mergeMutations — deviceModel', () => {
  const supermicro = { manufacturer: 'Supermicro', model: 'SYS-222GS-NB3OT-ALC' };

  it('keeps the device model when a later mutation omits it', () => {
    const buffered: DeviceMutation = { deviceModel: supermicro };

    mergeMutations(buffered, { warnings: ['x'] });

    expect(buffered.deviceModel).toEqual(supermicro);
  });

  it('takes the device model of the later mutation', () => {
    const buffered: DeviceMutation = { deviceModel: { manufacturer: 'Dell Inc.', model: 'PowerEdge R760' } };

    mergeMutations(buffered, { deviceModel: supermicro });

    expect(buffered.deviceModel).toEqual(supermicro);
  });
});

describe('mergeMutations — natMappingsObserved', () => {
  it('stays set when a later chunk carries no public_ip, so the run still clears stale NAT links', () => {
    const buffered: DeviceMutation = {};

    mergeMutations(buffered, { upserts: { natMappingsObserved: true } });
    mergeMutations(buffered, {
      upserts: { natMappings: [{ outsideAddress: '198.51.100.42', insideAddress: '10.0.0.5' }] },
    });

    expect(buffered.upserts?.natMappingsObserved).toBe(true);
  });
});
