import { NIL_DEVICE_ID } from '../../constants';
import type { DeviceId } from './hub-wire-keys.js';

export { NIL_DEVICE_ID };

export function deviceBmcCipherByIp(ipmiIp: string): string {
  return `device:ip:${ipmiIp}:bmc:cipher`;
}

export function deviceBmcCipher(deviceId: DeviceId): string {
  return `device:${deviceId}:bmc:cipher`;
}

export function deviceSagaLock(deviceId: DeviceId): string {
  return `device:${deviceId}`;
}

export function scanSagaLock(subnet: string): string {
  return `scan:${subnet}`;
}

export function pluginSagaLock(pluginId: string, lockKey: string): string {
  return `plugin:${pluginId}:${lockKey}`;
}

export function deviceNetplan(deviceId: DeviceId): string {
  return `device:${deviceId}:netplan`;
}

export function deviceSshIp(deviceId: DeviceId): string {
  return `device:${deviceId}:ssh:ip`;
}

export function deviceLanChannel(deviceId: DeviceId): string {
  return `device:${deviceId}:ipmi:lan_channel`;
}

export function deviceInitrd(deviceId: DeviceId, initrdType: string): string {
  return `device:${deviceId}:initrd:${initrdType}`;
}

// written by an enrich for each MAC it resolved; the chain boots that live OS only while the enrich's plan runs
export function enrichLiveOs(normalizedMac: string): string {
  return `enrich:live_os:${normalizedMac}`;
}

// Index from a static kernel address the chain rendered, or one this host leased to a non-pxe client, back to
// its boot: a health check from that address counts as live contact; a nat or this host's own probes never do.
export function liveKernelIp(ip: string): string {
  return `live:kernel-ip:${ip}`;
}

// One field per zone controller instance, so each instance writes only its own view of the device's sessions.
export function agentSession(deviceId: DeviceId): string {
  return `agent:session:${deviceId}`;
}

// The latest OFFER or ACK to a request that did not ask to network boot: the live OS asking for its address.
export function dhcpClientLease(normalizedMac: string): string {
  return `dhcp:client:${normalizedMac}`;
}

export function pxeTransfer(deviceId: DeviceId): string {
  return `pxe:xfer:${deviceId}`;
}

export function zctrlInstanceVersion(instanceId: string, suffix: string): string {
  return `bridge:${instanceId}:version:${suffix}`;
}
