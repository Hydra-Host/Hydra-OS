import { describe, expect, it, vi } from 'vitest';

import { PENDING_DEVICE_TTL_S } from '../../common/redis/boot-markers.schema';
import {
  deviceRecord,
  dhcpPxeDecision,
  discoveryPending,
  ipxeChainHit,
  ipxeGiveup,
} from '../../common/redis/hub-wire-keys';
import { lookupKey } from '../../device-record/device-record.service';
import { BootMarkerReader } from '../boot-marker-reader';

import {
  BMC_IP,
  CLAIMING_DEVICE_ID,
  decisionHash,
  DEVICE_ID,
  FakeMarkerStore,
  MAC,
  POWERED_ON_AT_MS,
  recordDevice,
  SYSTEM_UUID,
} from './boot-watch.testutil';

const OTHER_MAC = 'aa:bb:cc:dd:ee:02';
const THIRD_MAC = 'aa:bb:cc:dd:ee:03';
const FOURTH_MAC = 'aa:bb:cc:dd:ee:04';
const SWAPPED_SYSTEM_UUID = '56ba2498-b5e2-ac5a-a051-9c545ac4df92';
const OTHER_SYSTEM_UUID = 'd2b5a268-528c-545c-b85d-2c3982fd6393';
const SWAPPED_OTHER_SYSTEM_UUID = '68a2b5d2-8c52-5c54-b85d-2c3982fd6393';
const THIRD_SYSTEM_UUID = '0f1e2d3c-4b5a-5697-8879-6a5b4c3d2e1f';
const FOURTH_SYSTEM_UUID = '11111111-2222-5333-8444-555555555555';

describe('BootMarkerReader', () => {
  it('parses a dhcp decision with its mode and reads a missing one as null', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('offered', POWERED_ON_AT_MS + 5_000, 'PROXY'));
    const reader = new BootMarkerReader(store);

    expect(await reader.readDhcpDecision(MAC)).toEqual({
      outcome: 'offered',
      atMs: POWERED_ON_AT_MS + 5_000,
      mode: 'PROXY',
    });
    expect(await reader.readDhcpDecision(OTHER_MAC)).toBeNull();
  });

  it('reads an unknown outcome as unrecognized and a malformed hash as null', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('teleported', POWERED_ON_AT_MS));
    store.hashes.set(dhcpPxeDecision(OTHER_MAC), { outcome: 'offered', at: 'soon' });
    const reader = new BootMarkerReader(store);

    expect((await reader.readDhcpDecision(MAC))?.outcome).toBe('unrecognized');
    expect(await reader.readDhcpDecision(OTHER_MAC)).toBeNull();
  });

  it('parses chain and give-up markers and rejects unparseable json', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), {
      atMs: POWERED_ON_AT_MS + 20_000,
      deviceId: null,
      kernelNetwork: 'dhcp-fallback',
    });
    store.setJson(ipxeGiveup(MAC), { atMs: POWERED_ON_AT_MS + 30_000, attempts: 3 });
    store.strings.set(ipxeChainHit(OTHER_MAC), '{not json');
    const reader = new BootMarkerReader(store);

    expect(await reader.readChain(MAC)).toEqual({
      atMs: POWERED_ON_AT_MS + 20_000,
      deviceId: null,
      kernelNetwork: 'dhcp-fallback',
    });
    expect(await reader.readGiveup(MAC)).toEqual({ atMs: POWERED_ON_AT_MS + 30_000, attempts: 3 });
    expect(await reader.readChain(OTHER_MAC)).toBeNull();
  });

  it('finds the pending macs whose facts name the bmc, canonicalized', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(discoveryPending(MAC), { mac: 'AA:BB:CC:DD:EE:01', ipmi_ip: BMC_IP, ip: '10.0.1.20' });
    store.hashes.set(discoveryPending(OTHER_MAC), { mac: OTHER_MAC, ipmi_ip: '10.0.0.99' });
    store.hashes.set(discoveryPending('serial-xyz'), { serial: 'xyz', ipmi_ip: BMC_IP });
    const reader = new BootMarkerReader(store);

    expect(await reader.findPendingMacsForBmc(BMC_IP)).toEqual([MAC]);
    expect(await reader.readPending(MAC)).toEqual({ mac: 'AA:BB:CC:DD:EE:01', ipmi_ip: BMC_IP, ip: '10.0.1.20' });
    expect(await reader.readPending('serial-abc')).toBeNull();
  });

  it('ties a pending record to a bmc with the pending ttl, only while it names none', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(discoveryPending(MAC), { mac: MAC, ipmi_ip: '' });
    store.hashes.set(discoveryPending(OTHER_MAC), { mac: OTHER_MAC, ipmi_ip: '10.0.0.99' });
    store.hashes.set(discoveryPending(THIRD_MAC), { mac: THIRD_MAC });
    const reader = new BootMarkerReader(store);

    await reader.tiePendingToBmc(MAC, BMC_IP);
    await reader.tiePendingToBmc(OTHER_MAC, BMC_IP);
    await reader.tiePendingToBmc(THIRD_MAC, BMC_IP);
    await reader.tiePendingToBmc(FOURTH_MAC, BMC_IP);

    expect(store.hashes.get(discoveryPending(MAC))).toEqual({ mac: MAC, ipmi_ip: BMC_IP });
    expect(store.hashes.get(discoveryPending(OTHER_MAC))).toEqual({ mac: OTHER_MAC, ipmi_ip: '10.0.0.99' });
    expect(store.hashes.get(discoveryPending(THIRD_MAC))).toEqual({ mac: THIRD_MAC, ipmi_ip: BMC_IP });
    expect(store.hashes.has(discoveryPending(FOURTH_MAC))).toBe(false);
    expect(store.hsets).toEqual([
      { key: discoveryPending(MAC), mapping: { ipmi_ip: BMC_IP }, ttl: PENDING_DEVICE_TTL_S },
      { key: discoveryPending(THIRD_MAC), mapping: { ipmi_ip: BMC_IP }, ttl: PENDING_DEVICE_TTL_S },
    ]);
    expect(await reader.findPendingMacsForBmc(BMC_IP)).toEqual([MAC, THIRD_MAC]);
  });

  it('finds the pending macs whose boots since a time carry the system uuid, direct or byte-swapped', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS + 1, deviceId: null });
    store.hashes.set(discoveryPending(MAC), { mac: MAC, system_uuid: SYSTEM_UUID });
    store.setJson(ipxeChainHit(OTHER_MAC), { atMs: POWERED_ON_AT_MS + 2, deviceId: null });
    store.hashes.set(discoveryPending(OTHER_MAC), { mac: OTHER_MAC, system_uuid: SWAPPED_SYSTEM_UUID.toUpperCase() });
    store.setJson(ipxeChainHit(THIRD_MAC), { atMs: POWERED_ON_AT_MS - 1, deviceId: null });
    store.hashes.set(discoveryPending(THIRD_MAC), { mac: THIRD_MAC, system_uuid: SYSTEM_UUID });
    store.setJson(ipxeChainHit(FOURTH_MAC), { atMs: POWERED_ON_AT_MS + 3, deviceId: null });
    store.hashes.set(discoveryPending(FOURTH_MAC), {
      mac: FOURTH_MAC,
      system_uuid: 'd2b5a268-528c-545c-b85d-2c3982fd6393',
    });
    const reader = new BootMarkerReader(store);

    expect((await reader.findPendingMacsForSystemUuid(SYSTEM_UUID, POWERED_ON_AT_MS)).sort()).toEqual([MAC, OTHER_MAC]);
    expect((await reader.findPendingMacsForSystemUuid(SYSTEM_UUID, 0)).sort()).toEqual([MAC, OTHER_MAC, THIRD_MAC]);
    expect(await reader.findPendingMacsForSystemUuid('not-a-uuid', 0)).toEqual([]);
    expect(await reader.readPending(MAC)).toEqual({ mac: MAC, system_uuid: SYSTEM_UUID });
  });

  it('lists the boots since a time and the macs chained for a device', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS + 1, deviceId: DEVICE_ID });
    store.setJson(ipxeChainHit(OTHER_MAC), { atMs: POWERED_ON_AT_MS - 1, deviceId: DEVICE_ID });
    store.setJson(ipxeChainHit('aa:bb:cc:dd:ee:03'), { atMs: POWERED_ON_AT_MS + 2, deviceId: 'device-9' });
    const reader = new BootMarkerReader(store);

    expect((await reader.findBootsSince(POWERED_ON_AT_MS)).map((boot) => boot.mac).sort()).toEqual([
      MAC,
      'aa:bb:cc:dd:ee:03',
    ]);
    expect((await reader.findChainedMacsForDevice(DEVICE_ID)).sort()).toEqual([MAC, OTHER_MAC]);
  });

  it('scans the chain markers once across reads that share a memo for an unattributed target', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS + 1, deviceId: DEVICE_ID });
    const scan = vi.spyOn(store, 'scan');
    const reader = new BootMarkerReader(store);
    const target = { deviceId: DEVICE_ID, planId: 'plan-1' };
    const memo = { mac: null };

    const first = await reader.readLiveEvidence(target, POWERED_ON_AT_MS, memo);
    const second = await reader.readLiveEvidence(target, POWERED_ON_AT_MS, memo);

    expect(first.mac).toBe(MAC);
    expect(second.chain?.atMs).toBe(POWERED_ON_AT_MS + 1);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('lists the macs that sent dhcp requests the zone heard since a time', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('offered', POWERED_ON_AT_MS + 1));
    store.hashes.set(dhcpPxeDecision(OTHER_MAC), decisionHash('leased', POWERED_ON_AT_MS + 2, 'AUTHORITATIVE'));
    store.hashes.set(dhcpPxeDecision(THIRD_MAC), decisionHash('offered', POWERED_ON_AT_MS - 60_000));
    store.hashes.set(dhcpPxeDecision(FOURTH_MAC), { outcome: 'offered', at: 'soon' });
    const reader = new BootMarkerReader(store);

    expect((await reader.findDhcpMacsSince(POWERED_ON_AT_MS)).sort()).toEqual([MAC, OTHER_MAC]);
    expect(await reader.findDhcpMacsSince(POWERED_ON_AT_MS + 3)).toEqual([]);
  });

  it('finds the device a system uuid pointer names, direct or byte-swapped, with its placeholder flag', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID, { systemUuid: SYSTEM_UUID });
    recordDevice(store, 'device-3', { placeholder: true, systemUuid: SWAPPED_OTHER_SYSTEM_UUID });
    const reader = new BootMarkerReader(store);

    expect(await reader.findClaim(SYSTEM_UUID)).toEqual({ deviceId: CLAIMING_DEVICE_ID, placeholder: false });
    expect(await reader.findClaim(SWAPPED_SYSTEM_UUID.toUpperCase())).toEqual({
      deviceId: CLAIMING_DEVICE_ID,
      placeholder: false,
    });
    expect(await reader.findClaim(OTHER_SYSTEM_UUID)).toEqual({ deviceId: 'device-3', placeholder: true });
    expect(await reader.readRecordedDevice(CLAIMING_DEVICE_ID)).toEqual({
      deviceId: CLAIMING_DEVICE_ID,
      placeholder: false,
    });
  });

  it('reads no claim for a pointer without a record, a failed or malformed envelope, or a blank pointer', async () => {
    const store = new FakeMarkerStore();
    store.strings.set(lookupKey('system_uuid', SYSTEM_UUID), 'device-4');
    store.strings.set(lookupKey('system_uuid', OTHER_SYSTEM_UUID), 'device-5');
    store.setJson(deviceRecord('device-5'), {
      status: 'failed',
      reason: 'render failed',
      written_at: POWERED_ON_AT_MS,
      request_id: null,
    });
    store.strings.set(lookupKey('system_uuid', THIRD_SYSTEM_UUID), '');
    store.strings.set(lookupKey('system_uuid', FOURTH_SYSTEM_UUID), 'device-6');
    store.setJson(deviceRecord('device-6'), { id: 'device-6', is_placeholder: false });
    const reader = new BootMarkerReader(store);

    expect(await reader.findClaim(SYSTEM_UUID)).toBeNull();
    expect(await reader.findClaim(OTHER_SYSTEM_UUID)).toBeNull();
    expect(await reader.findClaim(THIRD_SYSTEM_UUID)).toBeNull();
    expect(await reader.findClaim(FOURTH_SYSTEM_UUID)).toBeNull();
    expect(await reader.findClaim('not-a-uuid')).toBeNull();
    expect(await reader.readRecordedDevice('device-4')).toBeNull();
  });
});
