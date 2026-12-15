// Pins the exact output of the nmap ARP-scan XML parser (-sn -n -PR -oX -): scoping, normalisation, keep-first.
// Pure inputs only: no runner, no sockets, no timers.
import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { parseNmapArpXml } from '../network-scan.service';

function quietLogger() {
  const logger = new Logger('pin');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  return { logger, warn };
}

describe('parseNmapArpXml', () => {
  const hosts = new Set([
    '10.0.0.5',
    '10.0.0.6',
    '10.0.0.7',
    '10.0.0.9',
    '10.0.0.10',
    '10.0.0.11',
    '10.0.0.14',
    'fe80::1',
  ]);
  const stdout = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE nmaprun>',
    '<?xml-stylesheet href="file:///usr/bin/../share/nmap/nmap.xsl" type="text/xsl"?>',
    '<!-- Nmap 7.94SVN scan initiated Wed Dec  9 22:00:00 2026 as: nmap -sn -n -PR -oX - 10.0.0.5 10.0.0.6 -->',
    '<nmaprun scanner="nmap" args="nmap -sn -n -PR -oX - 10.0.0.5 10.0.0.6" version="7.94SVN" xmloutputversion="1.05">',
    '<verbose level="0"/>',
    '<debugging level="0"/>',
    '<hosthint><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="10.0.0.9" addrtype="ipv4"/>',
    '<address addr="DE:AD:BE:EF:00:09" addrtype="mac"/>',
    '<hostnames>',
    '</hostnames>',
    '</hosthint>',
    '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="10.0.0.5" addrtype="ipv4"/>',
    '<address addr="AA:BB:CC:00:11:22" addrtype="mac" vendor="Super Micro Computer"/>',
    '<hostnames>',
    '</hostnames>',
    '<times srtt="210" rttvar="5000" to="100000"/>',
    '</host>',
    '<host><status state="up" reason="localhost-response" reason_ttl="0"/>',
    '<address addr="10.0.0.6" addrtype="ipv4"/>',
    '<hostnames>',
    '</hostnames>',
    '</host>',
    '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="10.0.0.7" addrtype="ipv4"/>',
    '<address addr="aa:bb:cc:00:11:33" addrtype="mac"/>',
    '<hostnames/></host>',
    '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="10.0.0.8" addrtype="ipv4"/>',
    '<address addr="aa:bb:cc:00:11:44" addrtype="mac"/>',
    '<hostnames/></host>',
    '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="10.0.0.5" addrtype="ipv4"/>',
    '<address addr="aa:bb:cc:00:11:22" addrtype="mac"/>',
    '<hostnames/></host>',
    '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="10.0.0.7" addrtype="ipv4"/>',
    '<address addr="DE:AD:BE:EF:00:01" addrtype="mac"/>',
    '<hostnames/></host>',
    '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="10.0.0.10" addrtype="ipv4"/>',
    '<address addr="0:1:2:A:B:C" addrtype="mac"/>',
    '<hostnames/></host>',
    '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="aa:bb:cc:00:11:55" addrtype="mac"/>',
    '<address addr="10.0.0.11" addrtype="ipv4"/>',
    '<hostnames/></host>',
    '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
    '<address addr="10.0.0.14" addrtype="ipv4"/>',
    '<address addr="aa-bb-cc-00-11-88" addrtype="mac"/>',
    '<hostnames/></host>',
    '<host><status state="up" reason="nd-response" reason_ttl="0"/>',
    '<address addr="fe80::1" addrtype="ipv6"/>',
    '<address addr="aa:bb:cc:00:11:99" addrtype="mac"/>',
    '<hostnames/></host>',
    '<runstats><finished time="1796900002" elapsed="2.10" exit="success"/><hosts up="9" down="0" total="9"/>',
    '</runstats>',
    '</nmaprun>',
    '',
  ].join('\n');

  it('maps in-scope host blocks to normalized MACs and keeps the first of a conflict', () => {
    const { logger, warn } = quietLogger();
    expect(parseNmapArpXml(stdout, hosts, logger, 'job-3')).toStrictEqual({
      '10.0.0.5': 'aa:bb:cc:00:11:22',
      '10.0.0.7': 'aa:bb:cc:00:11:33',
      '10.0.0.10': '00:01:02:0a:0b:0c',
      '10.0.0.11': 'aa:bb:cc:00:11:55',
    });
    expect(warn.mock.calls).toStrictEqual([
      [
        'IP 10.0.0.7 seen with multiple MACs, keeping first: aa:bb:cc:00:11:33 (ignoring de:ad:be:ef:00:01) [service-network-scan] job=job-3',
      ],
    ]);
  });

  it('defaults the job id to empty and tolerates a missing logger', () => {
    const { logger, warn } = quietLogger();
    parseNmapArpXml(stdout, hosts, logger);
    expect(warn.mock.calls).toStrictEqual([
      [
        'IP 10.0.0.7 seen with multiple MACs, keeping first: aa:bb:cc:00:11:33 (ignoring de:ad:be:ef:00:01) [service-network-scan] job=',
      ],
    ]);
    expect(parseNmapArpXml(stdout, hosts)).toStrictEqual({
      '10.0.0.5': 'aa:bb:cc:00:11:22',
      '10.0.0.7': 'aa:bb:cc:00:11:33',
      '10.0.0.10': '00:01:02:0a:0b:0c',
      '10.0.0.11': 'aa:bb:cc:00:11:55',
    });
  });

  it('skips a host block that output truncation left unterminated', () => {
    const truncated = [
      '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
      '<address addr="10.0.0.5" addrtype="ipv4"/>',
      '<address addr="aa:bb:cc:00:11:22" addrtype="mac"/>',
      '<hostnames/></host>',
      '<host><status state="up" reason="arp-response" reason_ttl="0"/>',
      '<address addr="10.0.0.7" addrtype="ipv4"/>',
      '<address addr="aa:bb:cc:00:11:33" addrtype="mac"/>',
    ].join('\n');
    expect(parseNmapArpXml(truncated, hosts)).toStrictEqual({ '10.0.0.5': 'aa:bb:cc:00:11:22' });
  });

  it('returns an empty map for empty, greppable or block-free output, or an empty host set', () => {
    expect(parseNmapArpXml('', hosts)).toStrictEqual({});
    expect(parseNmapArpXml('Host: 10.0.0.5 ()\tStatus: Up\n', hosts)).toStrictEqual({});
    expect(parseNmapArpXml('<nmaprun><runstats><hosts up="0"/></runstats></nmaprun>', hosts)).toStrictEqual({});
    expect(parseNmapArpXml('garbage <host', hosts)).toStrictEqual({});
    expect(parseNmapArpXml(stdout, new Set())).toStrictEqual({});
  });
});
