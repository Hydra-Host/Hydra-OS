import { isIP } from 'node:net';

import { canonicalMac } from '@repo/utils';

import {
  HARDWARE_FACT_KINDS,
  IDENTIFIER_KINDS,
  IP_KINDS,
  MAC_KINDS,
  isHardwarePlaceholder,
  isLocallyAdministeredMac,
} from '../device-record/identifier-kinds';

import type { PendingDeviceFacts } from './chain.types';

// job_id from unauthenticated /api/chain renders unescaped into the iPXE script; a newline could inject script lines. Non-conforming values drop to '' (treated as "none").
const SAFE_JOB_ID_PATTERN = /^[A-Za-z0-9._:-]*$/;
export const STRICT_MAC_PATTERN =
  /^([0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}|[0-9A-Fa-f]{2}(-[0-9A-Fa-f]{2}){5}|[0-9A-Fa-f]{4}(\.[0-9A-Fa-f]{4}){2}|[0-9A-Fa-f]{12})$/;
// eslint-disable-next-line no-control-regex -- deliberate: strip C0 control chars + DEL from persisted discovery facts
const CONTROL_CHARS_PATTERN = new RegExp('[\\u0000-\\u001f\\u007f]');
const ZERO_MAC = '00:00:00:00:00:00';
const BROADCAST_MAC = 'ff:ff:ff:ff:ff:ff';

export function sanitizeChainJobId(jobId: string): string {
  return SAFE_JOB_ID_PATTERN.test(jobId) ? jobId : '';
}

export function sanitizeChainMac(raw: string, stripLaa: boolean): string {
  if (CONTROL_CHARS_PATTERN.test(raw)) return '';
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_MAC_PATTERN.test(trimmed)) return '';
  const canon = canonicalMac(trimmed);
  if (canon === null || canon === ZERO_MAC || canon === BROADCAST_MAC) return '';
  const firstOctet = Number.parseInt(canon.slice(0, 2), 16);
  if ((firstOctet & 0x01) !== 0) return '';
  if (stripLaa && isLocallyAdministeredMac(canon)) return '';
  return canon;
}

function isDisallowedIpv4(ip: string): boolean {
  return ip === '0.0.0.0' || ip === '255.255.255.255' || ip.startsWith('127.');
}

export function sanitizeChainIp(raw: string): string {
  if (CONTROL_CHARS_PATTERN.test(raw)) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const version = isIP(trimmed);
  if (version === 4) {
    return isDisallowedIpv4(trimmed) ? '' : trimmed;
  }
  if (version === 6) {
    const lower = trimmed.toLowerCase();
    if (/^[0:]+$/.test(lower) || /^[0:]+:0*1$/.test(lower)) return '';
    if (lower.includes('.')) {
      const v4Tail = lower.slice(lower.lastIndexOf(':') + 1);
      if (isIP(v4Tail) === 4 && isDisallowedIpv4(v4Tail)) return '';
    }
    return trimmed;
  }
  return '';
}

export function sanitizeHardwareFact(raw: string): string {
  if (CONTROL_CHARS_PATTERN.test(raw)) return '';
  const trimmed = raw.trim();
  if (!trimmed || isHardwarePlaceholder(trimmed)) return '';
  return trimmed;
}

export function sanitizeChainFact(kind: string, value: string, stripLaaMacs: boolean): string {
  if (MAC_KINDS.has(kind)) return sanitizeChainMac(value, stripLaaMacs);
  if (IP_KINDS.has(kind)) return sanitizeChainIp(value);
  if (HARDWARE_FACT_KINDS.has(kind)) return sanitizeHardwareFact(value);
  return CONTROL_CHARS_PATTERN.test(value) ? '' : value;
}

export function sanitizeChainFacts(
  params: Readonly<Partial<PendingDeviceFacts>>,
  options: { stripLaaMacs: boolean },
): PendingDeviceFacts {
  const clean = (kind: keyof PendingDeviceFacts): string =>
    sanitizeChainFact(kind, params[kind] ?? '', options.stripLaaMacs);
  return {
    mac: clean('mac'),
    ip: clean('ip'),
    manufacturer: clean('manufacturer'),
    ipmi_mac: clean('ipmi_mac'),
    ipmi_ip: clean('ipmi_ip'),
    ipmi_tag: clean('ipmi_tag'),
    serial: clean('serial'),
    board_serial: clean('board_serial'),
    chassis_serial: clean('chassis_serial'),
    system_uuid: clean('system_uuid'),
    platform: clean('platform'),
    buildarch: clean('buildarch'),
  };
}

export function extractIdentifiers(body: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (body == null || typeof body !== 'object') return result;
  const bag = body as Record<string, unknown>;
  for (const kind of IDENTIFIER_KINDS) {
    const value = bag[kind];
    if (value) {
      result[kind] = value as string;
    }
  }
  return result;
}
