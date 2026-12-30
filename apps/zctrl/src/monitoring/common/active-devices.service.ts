import { BlockList, isIP } from 'node:net';

import { ICMP_ADDRESS_FAMILIES, isIpLiteral } from '@repo/monitoring-common';
import { runWithConcurrency } from '@repo/utils';

import { getErrorMessage } from '../../common/error-utils';
import { logDebug } from '../../logger/logger.service';
import { deviceTelemetryPattern } from '../../wire';

export interface ActiveDevicesCache {
  scan(pattern: string, jobId?: string): Promise<string[]>;
  get(key: string, jobId?: string): Promise<string | null>;
}

export type DeviceTelemetryBlob = Record<string, unknown>;

const DEVICE_READ_CONCURRENCY = 16;

const TELEMETRY_KEY_TEMPLATE = (deviceId: string): string => `device:${deviceId}:telemetry`;

export async function* iterActiveDeviceIds(
  cache: ActiveDevicesCache,
  jobId: string = '',
): AsyncGenerator<string, void, void> {
  // a failed scan throws: an empty result would read as every device having left the zone
  const keys = await cache.scan(deviceTelemetryPattern(), jobId);

  for (const key of keys) {
    const parts = key.split(':');
    if (parts.length >= 3 && parts[0] === 'device' && parts[parts.length - 1] === 'telemetry') {
      const deviceId = parts.slice(1, -1).join(':');
      if (deviceId) {
        yield deviceId;
      }
    }
  }
}

export async function getCachedDeviceTelemetry(
  cache: ActiveDevicesCache,
  deviceId: string,
  jobId: string = '',
  onReadError: 'null' | 'throw' = 'null',
): Promise<DeviceTelemetryBlob | null> {
  const key = TELEMETRY_KEY_TEMPLATE(deviceId);
  let raw: string | null;
  try {
    raw = await cache.get(key, jobId);
  } catch (error) {
    // null means the hub removed the atom, so a caller that drops devices on null asks for the throw
    if (onReadError === 'throw') throw error;
    await logDebug(`active_devices: get(${key}) failed: ${getErrorMessage(error)}`, { jobId });
    return null;
  }
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as DeviceTelemetryBlob;
  } catch (error) {
    await logDebug(`active_devices: malformed device data at ${key}: ${getErrorMessage(error)}`, { jobId });
    return null;
  }
}

export const ADDRESS_FAMILY_IPMI = 'ipmi';
export const ADDRESS_FAMILY_PRIVATE = 'private';
export const ADDRESS_FAMILY_PUBLIC = 'public';
export const ADDRESS_FAMILIES = ICMP_ADDRESS_FAMILIES;
export type AddressFamily = (typeof ADDRESS_FAMILIES)[number];

// the hub picks each address (zone network type, nat mapping, lifecycle); the zone controller only
// reads it
const ADDRESS_KEYS: Record<AddressFamily, string> = {
  [ADDRESS_FAMILY_IPMI]: 'bmc_ip',
  [ADDRESS_FAMILY_PRIVATE]: 'private_ip',
  [ADDRESS_FAMILY_PUBLIC]: 'public_ip',
};

export function extractAddress(deviceData: DeviceTelemetryBlob | null, family: string): string | null {
  const known = ADDRESS_FAMILIES.find((f) => f === family);
  if (deviceData === null || known === undefined) return null;
  const address = deviceData[ADDRESS_KEYS[known]];
  return typeof address === 'string' && isIpLiteral(address) ? address : null;
}

export function extractBmcIp(deviceData: DeviceTelemetryBlob): string | null {
  return extractAddress(deviceData, ADDRESS_FAMILY_IPMI);
}

const NON_DEVICE_RANGES = new BlockList();
NON_DEVICE_RANGES.addSubnet('0.0.0.0', 8, 'ipv4');
NON_DEVICE_RANGES.addSubnet('127.0.0.0', 8, 'ipv4');
NON_DEVICE_RANGES.addSubnet('169.254.0.0', 16, 'ipv4');
NON_DEVICE_RANGES.addSubnet('100.64.0.0', 10, 'ipv4');
NON_DEVICE_RANGES.addSubnet('224.0.0.0', 3, 'ipv4');
NON_DEVICE_RANGES.addAddress('::', 'ipv6');
NON_DEVICE_RANGES.addAddress('::1', 'ipv6');
NON_DEVICE_RANGES.addSubnet('fe80::', 10, 'ipv6');
NON_DEVICE_RANGES.addSubnet('ff00::', 8, 'ipv6');

// ranges that never hold a device of a zone, whatever the hub published; private ranges stay allowed
export function isNonDeviceAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return NON_DEVICE_RANGES.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

// a failed scan or read throws: a partial set would refuse a device that is still in the zone
export async function collectZoneDeviceAddresses(cache: ActiveDevicesCache, jobId: string = ''): Promise<Set<string>> {
  const deviceIds: string[] = [];
  for await (const deviceId of iterActiveDeviceIds(cache, jobId)) deviceIds.push(deviceId);
  const blobs = await runWithConcurrency(
    deviceIds.map((deviceId) => () => getCachedDeviceTelemetry(cache, deviceId, jobId, 'throw')),
    DEVICE_READ_CONCURRENCY,
  );
  const addresses = new Set<string>();
  for (const blob of blobs) {
    for (const family of ADDRESS_FAMILIES) {
      const address = extractAddress(blob, family);
      if (address !== null && !isNonDeviceAddress(address)) addresses.add(address);
    }
  }
  return addresses;
}
