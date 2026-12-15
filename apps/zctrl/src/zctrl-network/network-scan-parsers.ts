import type { Logger } from '@nestjs/common';

import { isRecord } from '@repo/utils';

import { APP_CLASS_NAME } from './network-scan-constants';

const ARP_AN_LINE_RE = /\(([0-9.]+)\)\s+at\s+([0-9a-fA-F:]+)\s+on\s+\S+/;
const NMAP_HOST_LINE_RE = /^Host:\s+(\S+)\s+(?:\([^)]*\)\s+)?Status:\s+Up\b/;

export function normalizeMac(mac: string): string {
  const lower = mac.toLowerCase();
  const parts = lower.split(':');
  if (parts.length !== 6) return lower;
  const formatted: string[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]+$/.test(part)) return lower;
    formatted.push(parseInt(part, 16).toString(16).padStart(2, '0'));
  }
  return formatted.join(':');
}

function recordMac(macMap: Record<string, string>, ip: string, mac: string, logger?: Logger, jobId = ''): void {
  const normalized = normalizeMac(mac);
  const existing = macMap[ip];
  if (existing !== undefined && existing !== normalized) {
    logger?.warn(
      `IP ${ip} seen with multiple MACs, keeping first: ${existing} (ignoring ${normalized}) [${APP_CLASS_NAME}] job=${jobId}`,
    );
    return;
  }
  macMap[ip] = normalized;
}

export function parseNmapGreppableOutput(stdout: string): string[] {
  const hosts: string[] = [];
  for (const line of stdout.split('\n')) {
    const match = NMAP_HOST_LINE_RE.exec(line.trim());
    const ip = match?.[1];
    if (ip !== undefined && !hosts.includes(ip)) hosts.push(ip);
  }
  return hosts;
}

export function parseIpNeighbourJson(
  stdout: string,
  hostsSet: ReadonlySet<string>,
  logger?: Logger,
  jobId = '',
): Record<string, string> {
  const macMap: Record<string, string> = {};
  const parsed: unknown = JSON.parse(stdout || '[]');
  if (!Array.isArray(parsed)) return macMap;

  for (const neighbour of parsed) {
    if (!isRecord(neighbour)) continue;
    const ip = typeof neighbour['dst'] === 'string' ? neighbour['dst'] : '';
    const mac = typeof neighbour['lladdr'] === 'string' ? neighbour['lladdr'] : '';
    if (!hostsSet.has(ip) || !mac) continue;
    recordMac(macMap, ip, mac, logger, jobId);
  }

  return macMap;
}

export function parseArpAnOutput(
  stdout: string,
  hostsSet: ReadonlySet<string>,
  logger?: Logger,
  jobId = '',
): Record<string, string> {
  const macMap: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const match = ARP_AN_LINE_RE.exec(line);
    if (!match) continue;
    const ip = match[1];
    const mac = match[2];
    if (ip === undefined || mac === undefined) continue;
    if (!hostsSet.has(ip) || mac.toLowerCase() === 'incomplete') continue;
    recordMac(macMap, ip, mac, logger, jobId);
  }
  return macMap;
}

const NMAP_XML_HOST_BLOCK_RE = /<host\b[\s\S]*?<\/host>/g;
const NMAP_XML_IPV4_RE = /addr="([0-9.]+)"\s+addrtype="ipv4"/;
const NMAP_XML_MAC_RE = /addr="([0-9A-Fa-f:]+)"\s+addrtype="mac"/;

export function parseNmapArpXml(
  stdout: string,
  hostsSet: ReadonlySet<string>,
  logger?: Logger,
  jobId = '',
): Record<string, string> {
  const macMap: Record<string, string> = {};
  for (const block of stdout.match(NMAP_XML_HOST_BLOCK_RE) ?? []) {
    const ip = NMAP_XML_IPV4_RE.exec(block)?.[1];
    const mac = NMAP_XML_MAC_RE.exec(block)?.[1];
    if (ip === undefined || mac === undefined) continue;
    if (!hostsSet.has(ip)) continue;
    recordMac(macMap, ip, mac, logger, jobId);
  }
  return macMap;
}
