// Pins the group-allocation hint: only the group path of selectSubnet sets it, a NAKed REQUEST leaves it pending, DISCOVER consumes it.
// One /24 with pool .10-.20; MAC X holds .10 so the hint (.11) differs from the lowest free address once .10 is revoked.
import { describe, expect, it, vi } from 'vitest';

import { DHCPDISCOVER, DHCPREQUEST, OPT_RELAY_AGENT_INFO, OPT_REQUESTED_IP, OPT_SERVER_ID, encodeIp } from '../dhcp-options.js';
import { DhcpEngine } from '../dhcp-server.js';
import type { DhcpMessage } from '../protocol.js';
import type { SubnetConfig } from '../subnet.js';
import { request } from './test-factories.js';

const SERVER_ID = '10.0.0.1';
const MAC_X = '00:00:00:00:00:01';
const MAC_A = '00:00:00:00:00:0a';
const MAC_C = '00:00:00:00:00:0c';
const RELAY = '192.0.2.1';
const OUT_OF_POOL = '10.0.0.5';
const FOREIGN_LEASE = '10.232.6.102';

function subnetConfig(): SubnetConfig {
  return {
    serverId: SERVER_ID,
    rangeStart: '10.0.0.10',
    rangeEnd: '10.0.0.20',
    subnetMask: '255.255.255.0',
    routers: [],
    dnsServers: [],
    dnsSelf: false,
    leaseTtlSeconds: 3600,
    reservations: [],
    excludeIps: [],
    tftpServer: '',
    bootfile: '',
    bootfileByArch: new Map(),
    bootBootfile: '',
    bootServerName: '',
    bootServerAddress: '',
    declineBackoffSeconds: 600,
    dhcpOptions: [],
    relayAgentIp: RELAY,
  };
}

function buildEngine(): DhcpEngine {
  const engine = DhcpEngine.fromSubnets(
    { mode: 'AUTHORITATIVE', networks: [{ interfaceKey: 'eth0', subnets: [subnetConfig()] }] },
    () => 1000,
    undefined,
    { warn: vi.fn(), error: vi.fn() },
  );
  expect(engine.handle(request(DHCPDISCOVER, { chaddr: MAC_X }), SERVER_ID)?.yiaddr).toBe('10.0.0.10');
  const selecting = request(DHCPREQUEST, {
    chaddr: MAC_X,
    options: new Map([
      [OPT_SERVER_ID, encodeIp(SERVER_ID)],
      [OPT_REQUESTED_IP, encodeIp('10.0.0.10')],
    ]),
  });
  expect(engine.handle(selecting, SERVER_ID)?.yiaddr).toBe('10.0.0.10');
  return engine;
}

function hintlessRequest(mac: string): DhcpMessage {
  return request(DHCPREQUEST, { chaddr: mac });
}

function discoverOnRequestedIpPath(mac: string): DhcpMessage {
  return request(DHCPDISCOVER, { chaddr: mac, options: new Map([[OPT_REQUESTED_IP, encodeIp(OUT_OF_POOL)]]) });
}

function foreignRequestedIp(messageType: number): DhcpMessage {
  return request(messageType, { chaddr: MAC_A, options: new Map([[OPT_REQUESTED_IP, encodeIp(FOREIGN_LEASE)]]) });
}

describe('DhcpEngine group-allocation hint', () => {
  it('offers the lowest free address on the requested-IP path when no group allocation ran', () => {
    const engine = buildEngine();
    engine.revokeLease('10.0.0.10');

    expect(engine.handle(discoverOnRequestedIpPath(MAC_A), SERVER_ID)?.yiaddr).toBe('10.0.0.10');
  });

  it('keeps the hint of a NAKed hintless REQUEST for the next requested-IP DISCOVER', () => {
    const engine = buildEngine();

    expect(engine.handle(hintlessRequest(MAC_A), SERVER_ID)?.isNak).toBe(true);
    engine.revokeLease('10.0.0.10');

    expect(engine.handle(discoverOnRequestedIpPath(MAC_A), SERVER_ID)?.yiaddr).toBe('10.0.0.11');
  });

  it('sets the hint when selectSubnet runs the group path', () => {
    const engine = buildEngine();

    expect(engine.selectSubnet(request(DHCPDISCOVER, { chaddr: MAC_A }), null, null)).not.toBeNull();
    engine.revokeLease('10.0.0.10');

    expect(engine.handle(discoverOnRequestedIpPath(MAC_A), SERVER_ID)?.yiaddr).toBe('10.0.0.11');
  });

  it.each<[string, DhcpMessage]>([
    [
      'link selection',
      request(DHCPDISCOVER, {
        chaddr: MAC_A,
        giaddr: RELAY,
        options: new Map([[OPT_RELAY_AGENT_INFO, Buffer.from([5, 4, 10, 0, 0, 1])]]),
      }),
    ],
    ['giaddr', request(DHCPDISCOVER, { chaddr: MAC_A, giaddr: RELAY })],
    ['ciaddr', request(DHCPDISCOVER, { chaddr: MAC_A, ciaddr: '10.0.0.30' })],
    [
      'requested-IP',
      request(DHCPDISCOVER, { chaddr: MAC_A, options: new Map([[OPT_REQUESTED_IP, encodeIp('10.0.0.40')]]) }),
    ],
  ])('leaves the pending hint untouched on the %s path', (_path, nonGroup) => {
    const engine = buildEngine();
    engine.handle(hintlessRequest(MAC_A), SERVER_ID);

    expect(engine.selectSubnet(nonGroup, null, nonGroup.giaddr === '0.0.0.0' ? null : nonGroup.giaddr)).not.toBeNull();
    engine.revokeLease('10.0.0.10');

    expect(engine.handle(discoverOnRequestedIpPath(MAC_A), SERVER_ID)?.yiaddr).toBe('10.0.0.11');
  });

  it('offers from the pool instead of dropping when a DISCOVER requests an address outside every subnet', () => {
    const engine = buildEngine();

    expect(engine.handle(foreignRequestedIp(DHCPDISCOVER), SERVER_ID)?.yiaddr).toBe('10.0.0.11');
  });

  it('selects no subnet for a REQUEST that names an address outside every subnet', () => {
    const engine = buildEngine();

    expect(engine.selectSubnet(foreignRequestedIp(DHCPREQUEST), null, null)).toBeNull();
  });

  it('clears the hint once a DISCOVER consumed it', () => {
    const engine = buildEngine();
    engine.handle(hintlessRequest(MAC_A), SERVER_ID);
    engine.revokeLease('10.0.0.10');
    expect(engine.handle(discoverOnRequestedIpPath(MAC_A), SERVER_ID)?.yiaddr).toBe('10.0.0.11');
    engine.revokeLease('10.0.0.11');

    expect(engine.handle(discoverOnRequestedIpPath(MAC_C), SERVER_ID)?.yiaddr).toBe('10.0.0.10');
  });

  it('clears the hint when the group path finds the MAC already bound', () => {
    const engine = buildEngine();
    engine.handle(hintlessRequest(MAC_A), SERVER_ID);

    expect(engine.selectSubnet(request(DHCPDISCOVER, { chaddr: MAC_X }), null, null)).not.toBeNull();
    engine.revokeLease('10.0.0.10');

    expect(engine.handle(discoverOnRequestedIpPath(MAC_A), SERVER_ID)?.yiaddr).toBe('10.0.0.10');
  });
});
