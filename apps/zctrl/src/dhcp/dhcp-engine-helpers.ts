import { getTelemetryMeter } from '@repo/telemetry';

import {
  DHCPACK,
  DHCPDECLINE,
  DHCPDISCOVER,
  DHCPINFORM,
  DHCPNAK,
  DHCPOFFER,
  DHCPRELEASE,
  DHCPREQUEST,
  OPT_REQUESTED_IP,
} from './dhcp-options.js';
import type { DhcpMessage } from './protocol.js';

export const ZERO_IP = '0.0.0.0';
export const PXE_VENDOR_PREFIX = 'PXEClient';

const SUBOPT_PXE_DISCOVERY = 6;
export const SUBOPT_RELAY_LINK_SELECTION = 5;
const PXE_DISCOVERY_CONTROL_NO_MENU = 8;
const PXE_TLV_END = 0xff;

// Module-scope: created once, not per-engine (the engine hot-swaps on every atom config change).
// OTel merges identical instruments, so a stable single handle matches DhcpServerService's gauges.
export const dhcpMessages = getTelemetryMeter('brokkr-bridge').createCounter('brokkr.dhcp.messages', {
  description: 'DHCP messages handled and replies produced by the engine, by message type',
});

// the manager drops a standby's packets before the engine sees them, so the drop is counted from outside
export function countDroppedStandby(): void {
  dhcpMessages.add(1, { type: 'dropped_standby' });
}

export type SourceDrop =
  | 'relay-not-configured'
  | 'relay-source-mismatch'
  | 'source-outside-served'
  | 'unexpected-ciaddr';

export type SourceDropReason = SourceDrop | 'ethernet-source';

export function countSourceDrop(reason: SourceDropReason): void {
  dhcpMessages.add(1, { type: 'dropped_source', reason });
}

// DHCP message-type wire values -> low-cardinality metric label names.
export const MESSAGE_TYPE_NAMES: ReadonlyMap<number, string> = new Map([
  [DHCPDISCOVER, 'discover'],
  [DHCPOFFER, 'offer'],
  [DHCPREQUEST, 'request'],
  [DHCPDECLINE, 'decline'],
  [DHCPACK, 'ack'],
  [DHCPNAK, 'nak'],
  [DHCPRELEASE, 'release'],
  [DHCPINFORM, 'inform'],
]);

export function requestedIpHint(request: DhcpMessage): string | null {
  return optionIp(request, OPT_REQUESTED_IP);
}

export function optionIp(request: DhcpMessage, code: number): string | null {
  const opt = request.options.get(code);
  if (opt && opt.length === 4) return decodeIpSafe(opt);
  return null;
}

export function decodeIpSafe(buf: Buffer): string {
  return `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`;
}

export function isIpxeUserClass(opt: Buffer | undefined): boolean {
  if (opt === undefined || opt.length === 0) return false;
  return opt.toString('ascii').includes('iPXE');
}

export function pxeVendorEncap(): Buffer {
  return Buffer.from([SUBOPT_PXE_DISCOVERY, 0x01, PXE_DISCOVERY_CONTROL_NO_MENU, PXE_TLV_END]);
}
