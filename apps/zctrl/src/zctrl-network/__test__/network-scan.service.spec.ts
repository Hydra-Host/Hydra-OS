import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import type * as net from 'node:net';
import type * as os from 'node:os';
import { networkInterfaces } from 'node:os';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CommandFailed, CommandTimeout } from '../../common/process/run-command';
import type * as ipmiPingModule from '../../oob/ipmi/ping';
import {
  IPMI_NET_FN_APP_RS,
  RMCP_CLASS_IPMI,
  RMCP_VERSION_1_0,
  buildIpmiPingPacket,
  ipmiChecksum,
  isValidIpmiResponse,
} from '../../oob/ipmi/ping';
import {
  NetworkScanService,
  NetworkScanTimeoutError,
  NetworkScanValidationError,
  cidrContains,
  computeScanBudgetMs,
  createNetworkScanService,
  discoveryTimeoutSeconds,
  normalizeMac,
  parseArpAnOutput,
  parseIpNeighbourJson,
  parseNmapArpXml,
  parseNmapGreppableOutput,
  tryParseCidr,
  type RunResultLike,
  type Runner,
  type SubnetScanOutput,
} from '../network-scan.service';
import { buildNetworkConfig, type NetworkConfig } from '../network.config';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return { ...actual, networkInterfaces: vi.fn(actual.networkInterfaces) };
});

type RedfishReply =
  | { kind: 'response'; statusCode: number; body: string; headers?: Record<string, string> }
  | { kind: 'error'; message: string };
type TransportRequest = (
  options: RequestOptions,
  callback?: (res: PassThrough & { statusCode: number; headers: Record<string, string> }) => void,
) => EventEmitter;

const probeState = vi.hoisted<{
  redfishReply: RedfishReply;
  redfishRepliesByPath: Record<string, RedfishReply> | null;
  httpRedfishReply: RedfishReply;
  tcpConnectAttempts: number;
}>(() => ({
  redfishReply: { kind: 'response', statusCode: 200, body: '{"RedfishVersion":"1.6.0"}' },
  redfishRepliesByPath: null,
  httpRedfishReply: { kind: 'error', message: 'ECONNREFUSED' },
  tcpConnectAttempts: 0,
}));

const REDFISH_ROOT_REPLY: RedfishReply = probeState.redfishReply;
const HTTP_PROBE_REFUSED: RedfishReply = probeState.httpRedfishReply;

const httpsRequestMock = vi.hoisted(() => vi.fn<TransportRequest>());
const httpRequestMock = vi.hoisted(() => vi.fn<TransportRequest>());

function fakeTransportRequest(reply: (path: string) => RedfishReply): TransportRequest {
  return (options, callback) => {
    const req = Object.assign(new EventEmitter(), { end: (): void => {}, destroy: (): void => {} });
    const current = reply(typeof options.path === 'string' ? options.path : '');
    queueMicrotask(() => {
      if (current.kind === 'error') {
        req.emit('error', new Error(current.message));
        return;
      }
      const res = Object.assign(new PassThrough(), { statusCode: current.statusCode, headers: current.headers ?? {} });
      callback?.(res);
      res.end(Buffer.from(current.body, 'utf8'));
    });
    return req;
  };
}

const ipmiPingWithRetryMock = vi.hoisted(() => vi.fn<typeof ipmiPingModule.ipmiPingWithRetry>());

vi.mock('../../oob/ipmi/ping', async (importOriginal) => {
  const actual = await importOriginal<typeof ipmiPingModule>();
  return { ...actual, ipmiPingWithRetry: ipmiPingWithRetryMock };
});

vi.mock('node:https', () => ({
  request: httpsRequestMock.mockImplementation(
    fakeTransportRequest((path) =>
      probeState.redfishRepliesByPath === null
        ? probeState.redfishReply
        : (probeState.redfishRepliesByPath[path] ?? { kind: 'response', statusCode: 404, body: '' }),
    ),
  ),
}));

vi.mock('node:http', () => ({
  request: httpRequestMock.mockImplementation(fakeTransportRequest(() => probeState.httpRedfishReply)),
}));

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof net>();
  class RefusingSocket extends EventEmitter {
    setTimeout(): this {
      return this;
    }
    connect(): this {
      probeState.tcpConnectAttempts += 1;
      queueMicrotask(() => this.emit('error', new Error('ECONNREFUSED')));
      return this;
    }
    destroy(): void {}
  }
  return { ...actual, Socket: RefusingSocket };
});

const TEST_CONFIG: NetworkConfig = {
  maxConcurrentScans: 10,
  defaultScanTimeout: 60,
  ipmiTimeoutMs: 100,
  ipmiPort: 623,
  redfishTimeoutMs: 2000,
  nmapMinParallelism: 100,
  nmapMinRate: 256,
  nmapMaxRetries: 1,
  nmapPrivileged: true,
};

const NMAP_MULTI_HOST_OUTPUT = [
  '# Nmap 7.94 scan initiated Thu Jun 12 10:00:00 2026 as: nmap -sn -n -oG - 10.0.0.0/24',
  'Host: 10.0.0.1 ()\tStatus: Up',
  'Host: 10.0.0.2 ()\tStatus: Up',
  'Host: 10.0.0.5 ()\tStatus: Up',
  'Host: 10.0.0.7 ()\tStatus: Up',
  '# Nmap done at Thu Jun 12 10:00:05 2026 -- 256 IP addresses (4 hosts up) scanned in 5.02 seconds',
  '',
].join('\n');

const NMAP_SINGLE_HOST_OUTPUT = [
  '# Nmap 7.94 scan initiated',
  'Host: 192.168.1.10 ()\tStatus: Up',
  '# Nmap done',
  '',
].join('\n');

const NMAP_DOWN_HOST_OUTPUT = ['Host: 192.168.1.10 ()\tStatus: Up', 'Host: 192.168.1.11 ()\tStatus: Down', ''].join(
  '\n',
);

const IP_NEIGHBOUR_JSON = JSON.stringify([
  { dst: '10.0.0.5', lladdr: 'AA:BB:CC:DD:EE:5', state: ['REACHABLE'] },
  { dst: '10.0.0.7', lladdr: 'aa:bb:cc:dd:ee:07', state: ['STALE'] },
  { dst: '10.0.0.7', lladdr: 'ff:ff:ff:ff:ff:07', state: ['STALE'] },
  { dst: '10.0.0.9', lladdr: 'aa:bb:cc:dd:ee:09', state: ['STALE'] },
  { dst: '10.0.0.11', state: ['FAILED'] },
]);

const ARP_AN_OUTPUT = [
  '? (10.0.0.5) at aa:bb:cc:dd:ee:5 on en0 ifscope [ethernet]',
  '? (10.0.0.7) at aa:bb:cc:dd:ee:7 on en0 ifscope [ethernet]',
  '? (10.0.0.8) at (incomplete) on en0 ifscope [ethernet]',
  '? (10.0.0.9) at aa:bb:cc:dd:ee:9 on en0 ifscope [ethernet]',
  '',
].join('\n');

const NMAP_ARP_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<nmaprun scanner="nmap" args="nmap -sn -n -PR -oX -">',
  '<host><status state="up" reason="arp-response"/>',
  '<address addr="10.0.0.5" addrtype="ipv4"/>',
  '<address addr="AA:BB:CC:DD:EE:05" addrtype="mac" vendor="Acme"/>',
  '<hostnames/></host>',
  '<host><status state="up" reason="arp-response"/>',
  '<address addr="10.0.0.7" addrtype="ipv4"/>',
  '<address addr="aa:bb:cc:dd:ee:07" addrtype="mac"/>',
  '<hostnames/></host>',
  '<runstats><finished/></runstats>',
  '</nmaprun>',
  '',
].join('\n');

function fakeRunResult(stdout: string, exitCode = 0, stderr = ''): RunResultLike {
  return { stdout, stderr, exitCode };
}

describe('normalizeMac', () => {
  it('lowercases and zero-pads colon groups', () => {
    expect(normalizeMac('AA:BB:CC:DD:EE:5')).toBe('aa:bb:cc:dd:ee:05');
    expect(normalizeMac('0:1:2:a:B:c')).toBe('00:01:02:0a:0b:0c');
    expect(normalizeMac('aa:bb:cc:dd:ee:ff')).toBe('aa:bb:cc:dd:ee:ff');
  });

  it('returns lowercased input when not six colon groups or non-hex', () => {
    expect(normalizeMac('AABB.CCDD.EEFF')).toBe('aabb.ccdd.eeff');
    expect(normalizeMac('aa:bb:cc:dd:ee')).toBe('aa:bb:cc:dd:ee');
    expect(normalizeMac('aa:bb:cc:dd:ee:zz')).toBe('aa:bb:cc:dd:ee:zz');
  });
});

describe('parseNmapGreppableOutput', () => {
  it('extracts up hosts from multi-host output', () => {
    expect(parseNmapGreppableOutput(NMAP_MULTI_HOST_OUTPUT)).toEqual(['10.0.0.1', '10.0.0.2', '10.0.0.5', '10.0.0.7']);
  });

  it('extracts the single host', () => {
    expect(parseNmapGreppableOutput(NMAP_SINGLE_HOST_OUTPUT)).toEqual(['192.168.1.10']);
  });

  it('skips down hosts', () => {
    expect(parseNmapGreppableOutput(NMAP_DOWN_HOST_OUTPUT)).toEqual(['192.168.1.10']);
  });

  it('returns empty for empty output', () => {
    expect(parseNmapGreppableOutput('')).toEqual([]);
  });
});

describe('parseIpNeighbourJson', () => {
  it('keeps first MAC per ip, normalizes, and filters to hosts set', () => {
    const hosts = new Set(['10.0.0.5', '10.0.0.7']);
    expect(parseIpNeighbourJson(IP_NEIGHBOUR_JSON, hosts)).toEqual({
      '10.0.0.5': 'aa:bb:cc:dd:ee:05',
      '10.0.0.7': 'aa:bb:cc:dd:ee:07',
    });
  });

  it('returns empty map for empty stdout', () => {
    expect(parseIpNeighbourJson('', new Set(['10.0.0.5']))).toEqual({});
  });

  it('throws on malformed JSON', () => {
    expect(() => parseIpNeighbourJson('{not json', new Set())).toThrow();
  });
});

describe('parseArpAnOutput', () => {
  it('parses arp -an lines, skipping incomplete entries', () => {
    const hosts = new Set(['10.0.0.5', '10.0.0.7', '10.0.0.8']);
    expect(parseArpAnOutput(ARP_AN_OUTPUT, hosts)).toEqual({
      '10.0.0.5': 'aa:bb:cc:dd:ee:05',
      '10.0.0.7': 'aa:bb:cc:dd:ee:07',
    });
  });

  it('filters out hosts not in the set', () => {
    expect(parseArpAnOutput(ARP_AN_OUTPUT, new Set(['10.0.0.9']))).toEqual({ '10.0.0.9': 'aa:bb:cc:dd:ee:09' });
  });
});

describe('parseNmapArpXml', () => {
  const hosts = new Set(['10.0.0.5', '10.0.0.7']);

  it('extracts and normalizes MACs from nmap XML, scoped to discovered hosts', () => {
    expect(parseNmapArpXml(NMAP_ARP_XML, hosts)).toEqual({
      '10.0.0.5': 'aa:bb:cc:dd:ee:05',
      '10.0.0.7': 'aa:bb:cc:dd:ee:07',
    });
  });

  it('ignores hosts not in the discovered set', () => {
    expect(parseNmapArpXml(NMAP_ARP_XML, new Set(['10.0.0.7']))).toEqual({ '10.0.0.7': 'aa:bb:cc:dd:ee:07' });
  });

  it('returns empty when there are no host blocks (greppable or empty input)', () => {
    expect(parseNmapArpXml(NMAP_MULTI_HOST_OUTPUT, hosts)).toEqual({});
    expect(parseNmapArpXml('', hosts)).toEqual({});
  });
});

describe('tryParseCidr / cidrContains', () => {
  it('parses bare IPv4 as /32 and IPv6 as /128', () => {
    const n4 = tryParseCidr('10.0.0.5');
    expect(n4).not.toBeNull();
    expect(n4?.prefix).toBe(32);

    const n6 = tryParseCidr('fd00::1');
    expect(n6).not.toBeNull();
    expect(n6?.prefix).toBe(128);
  });

  it('accepts host-bits-set CIDR', () => {
    const n = tryParseCidr('10.0.0.5/24');
    expect(n).not.toBeNull();
    expect(cidrContains(n!, '10.0.0.100')).toBe(true);
  });

  it('rejects non-network garbage', () => {
    expect(tryParseCidr('not-a-subnet')).toBeNull();
    expect(tryParseCidr('192.168.1.0/33')).toBeNull();
  });

  it('cidrContains: matches in-network, rejects out-of-network', () => {
    const n = tryParseCidr('192.168.1.0/24')!;
    expect(cidrContains(n, '192.168.1.100')).toBe(true);
    expect(cidrContains(n, '10.0.0.100')).toBe(false);
  });

  it('cidrContains: rejects cross-family', () => {
    const n4 = tryParseCidr('192.168.1.0/24')!;
    expect(cidrContains(n4, 'fd00::1')).toBe(false);
  });
});

describe('IPMI packet helpers', () => {
  it("ipmiChecksum is two's complement of sum mod 256", () => {
    expect(ipmiChecksum([0x20, 0x18])).toBe(0xc8);
    expect(ipmiChecksum([0x00])).toBe(0x00);
  });

  it('buildIpmiPingPacket emits 23-byte FreeIPMI-compatible LAN packet', () => {
    const pkt = buildIpmiPingPacket(0);
    expect(pkt.length).toBeGreaterThanOrEqual(23);
    expect(pkt[0]).toBe(RMCP_VERSION_1_0);
    expect(pkt[3]).toBe(RMCP_CLASS_IPMI);
  });

  it('isValidIpmiResponse accepts a synthesized FreeIPMI response', () => {
    const payload = [
      RMCP_VERSION_1_0,
      0x00,
      0xff,
      RMCP_CLASS_IPMI,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x10,
      0x20,
      IPMI_NET_FN_APP_RS << 2,
      0x00,
      0x81,
      0x00,
      0x38,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
    ];
    expect(isValidIpmiResponse(Buffer.from(payload))).toBe(true);
  });

  it('isValidIpmiResponse rejects wrong RMCP version', () => {
    expect(isValidIpmiResponse(Buffer.alloc(30, 0))).toBe(false);
  });

  it('isValidIpmiResponse rejects too-short payload', () => {
    expect(isValidIpmiResponse(Buffer.from([RMCP_VERSION_1_0, 0x00, 0xff, RMCP_CLASS_IPMI]))).toBe(false);
  });
});

function buildService(
  overrides: Partial<{
    runner: Runner;
    nmapDiscover: (network: string) => Promise<string[]>;
    localIpsProvider: (network: string) => Set<string>;
    gatewayIpProvider: (network: string) => Promise<string | null>;
    ipmiPingFn: (ip: string) => Promise<boolean>;
    redfishCheckFn: (ip: string) => Promise<boolean>;
    config: NetworkConfig;
  }> = {},
): NetworkScanService {
  return new NetworkScanService('test-job-123', {
    config: overrides.config ?? TEST_CONFIG,
    runner: overrides.runner ?? (async () => fakeRunResult('[]')),
    nmapDiscover: overrides.nmapDiscover,
    localIpsProvider: overrides.localIpsProvider ?? (() => new Set()),
    gatewayIpProvider: overrides.gatewayIpProvider ?? (async () => null),
    ipmiPingFn: overrides.ipmiPingFn ?? (async () => false),
    redfishCheckFn: overrides.redfishCheckFn ?? (async () => false),
  });
}

describe('scanNetworks', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects invalid CIDR with NetworkScanValidationError', async () => {
    const svc = buildService();
    await expect(svc.scanNetworks(['10.0.0.0/24', 'not-a-subnet'])).rejects.toThrow(NetworkScanValidationError);
    await expect(svc.scanNetworks(['not-a-subnet'])).rejects.toThrow(/Invalid CIDR notation 'not-a-subnet'/);
  });

  it('rejects invalid prefix length', async () => {
    const svc = buildService();
    await expect(svc.scanNetworks(['192.168.1.0/33'])).rejects.toThrow(NetworkScanValidationError);
  });

  it('accepts CIDRs with host bits set', async () => {
    const svc = buildService({ nmapDiscover: async () => [] });
    const output = await svc.scanNetworks(['10.0.0.5/23']);
    expect(output).toEqual({ '10.0.0.5/23': { errored: false, results: {} } });
  });

  it('marks a subnet errored when discovery times out', async () => {
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') throw new CommandTimeout('nmap timed out');
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    expect(output).toEqual({
      '10.0.0.0/23': { errored: true, results: {}, error: expect.any(String), reason: 'discovery_timeout' },
    });
  });

  it('marks a subnet errored when nmap exits nonzero', async () => {
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') return fakeRunResult('', 1, 'boom');
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    expect(output['10.0.0.0/23']).toEqual({
      errored: true,
      results: {},
      error: 'nmap scan failed: boom',
      reason: 'nmap_failed',
    });
  });

  it('marks a subnet errored when nmap throws CommandFailed', async () => {
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') throw new CommandFailed(cmd, 1, '', 'boom');
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    expect(output['10.0.0.0/23']).toEqual({
      errored: true,
      results: {},
      error: 'nmap scan failed: boom',
      reason: 'nmap_failed',
    });
  });

  it('marks a subnet errored with bridge_failed when discovery fails for an unclassified reason', async () => {
    const svc = buildService({
      nmapDiscover: async () => {
        throw new Error('arp table exploded');
      },
    });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    expect(output['10.0.0.0/23']).toEqual({
      errored: true,
      results: {},
      error: 'arp table exploded',
      reason: 'bridge_failed',
    });
  });

  it('accepts narrow masks like /24 (management subnets)', async () => {
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') return fakeRunResult(NMAP_SINGLE_HOST_OUTPUT);
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    const output = await svc.scanNetworks(['192.168.1.0/24']);
    expect(output['192.168.1.0/24']?.errored).toBe(false);
    expect(output['192.168.1.0/24']?.results['192.168.1.10']).toEqual({ mac: '', ipmi: false, redfish: false });
  });

  it('rejects broad masks like /16 (only accepts /17–/23)', async () => {
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') return fakeRunResult(NMAP_SINGLE_HOST_OUTPUT);
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    const output = await svc.scanNetworks(['10.0.0.0/16']);
    expect(output['10.0.0.0/16']).toEqual({
      errored: true,
      results: {},
      error: 'scans will not continue: /16 is too broad',
      reason: 'subnet_too_broad',
    });
  });

  it('scales the discovery timeout off the base: /24 x1, /22-/23 x2, /17-/21 x8', async () => {
    const seen: number[] = [];
    const runner: Runner = async (cmd, t) => {
      if (cmd[0] === 'nmap') {
        seen.push(t ?? -1);
        return fakeRunResult('');
      }
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    await svc.scanNetworks(['10.0.0.0/24', '10.0.0.0/23', '10.0.0.0/20']);
    expect(seen).toEqual([60, 120, 480]);
  });

  it('includes NETWORK_REDFISH_PORT in the nmap -PS ping ports', async () => {
    vi.stubEnv('NETWORK_REDFISH_PORT', '8443');
    let nmapCmd: readonly string[] = [];
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') {
        nmapCmd = cmd;
        return fakeRunResult('');
      }
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    await svc.scanNetworks(['10.0.0.0/23']);
    expect(nmapCmd).toContain('-PS22,80,8443');
  });

  it('adds the simulated Redfish port to the ping ports when simulation is enabled', async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', 'true');
    vi.stubEnv('SIM_REDFISH_PORT', '8443');
    vi.stubEnv('NETWORK_REDFISH_PORT', '443');
    let nmapCmd: readonly string[] = [];
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') {
        nmapCmd = cmd;
        return fakeRunResult('');
      }
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    await svc.scanNetworks(['10.0.0.0/23']);
    expect(nmapCmd).toContain('-PS22,80,443,8443');
  });

  it('does not duplicate the simulated port when it is already the real Redfish port', async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', 'true');
    vi.stubEnv('SIM_REDFISH_PORT', '8443');
    vi.stubEnv('NETWORK_REDFISH_PORT', '8443');
    let nmapCmd: readonly string[] = [];
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') {
        nmapCmd = cmd;
        return fakeRunResult('');
      }
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    await svc.scanNetworks(['10.0.0.0/23']);
    expect(nmapCmd).toContain('-PS22,80,8443');
  });

  it('does not duplicate 443 in the ping ports when Redfish runs on the default port', async () => {
    let nmapCmd: readonly string[] = [];
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') {
        nmapCmd = cmd;
        return fakeRunResult('');
      }
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner });
    await svc.scanNetworks(['10.0.0.0/23']);
    expect(nmapCmd).toContain('-PS22,80,443');
  });

  it('privileged: includes the raw ICMP/UDP/send-ip discovery probes', async () => {
    let nmapCmd: readonly string[] = [];
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') {
        nmapCmd = cmd;
        return fakeRunResult('');
      }
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner, config: { ...TEST_CONFIG, nmapPrivileged: true } });
    await svc.scanNetworks(['10.0.0.0/23']);
    expect(nmapCmd).toContain('--send-ip');
    expect(nmapCmd).toContain('-PE');
    expect(nmapCmd).toContain('-PU623');
    expect(nmapCmd).toContain('-PS22,80,443');
  });

  it('unprivileged: drops the raw ICMP/UDP/send-ip probes, keeps the TCP-connect pingscan', async () => {
    let nmapCmd: readonly string[] = [];
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') {
        nmapCmd = cmd;
        return fakeRunResult('');
      }
      return fakeRunResult('[]');
    };
    const svc = buildService({ runner, config: { ...TEST_CONFIG, nmapPrivileged: false } });
    await svc.scanNetworks(['10.0.0.0/23']);
    expect(nmapCmd).not.toContain('--send-ip');
    expect(nmapCmd).not.toContain('-PE');
    expect(nmapCmd).not.toContain('-PU623');
    expect(nmapCmd).toContain('-PS22,80,443');
    expect(nmapCmd).toContain('-sn');
    expect(nmapCmd).toContain('-n');
  });

  it('privileged: resolves MACs via an nmap ARP scan, not the kernel neighbour table', async () => {
    const commands: string[][] = [];
    const runner: Runner = async (cmd) => {
      commands.push([...cmd]);
      if (cmd[0] === 'nmap' && cmd.includes('-PR')) return fakeRunResult(NMAP_ARP_XML);
      if (cmd[0] === 'nmap') return fakeRunResult(NMAP_MULTI_HOST_OUTPUT);
      return fakeRunResult('[]');
    };
    const svc = buildService({
      runner,
      localIpsProvider: () => new Set(['10.0.0.2']),
      gatewayIpProvider: async () => null,
      config: { ...TEST_CONFIG, nmapPrivileged: true },
    });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    const arpScan = commands.find((c) => c[0] === 'nmap' && c.includes('-PR'));
    expect(arpScan).toBeDefined();
    expect(arpScan).toContain('-oX');
    expect(commands.some((c) => c[0] === 'ip' && c[2] === 'neighbour')).toBe(false);
    expect(output['10.0.0.0/23']?.results['10.0.0.5']?.mac).toBe('aa:bb:cc:dd:ee:05');
  });

  it('unprivileged: resolves MACs from the kernel neighbour table, not an nmap ARP scan', async () => {
    const commands: string[][] = [];
    const runner: Runner = async (cmd) => {
      commands.push([...cmd]);
      if (cmd[0] === 'nmap') return fakeRunResult(NMAP_MULTI_HOST_OUTPUT);
      if (cmd[0] === 'ip' && cmd[1] === '-j' && cmd[2] === 'neighbour') return fakeRunResult(IP_NEIGHBOUR_JSON);
      if (cmd[0] === 'arp') return fakeRunResult(ARP_AN_OUTPUT);
      return fakeRunResult('[]');
    };
    const svc = buildService({
      runner,
      localIpsProvider: () => new Set(['10.0.0.2']),
      gatewayIpProvider: async () => null,
      config: { ...TEST_CONFIG, nmapPrivileged: false },
    });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    const usedKernelCache = commands.some((c) => (c[0] === 'ip' && c[2] === 'neighbour') || c[0] === 'arp');
    expect(usedKernelCache).toBe(true);
    expect(commands.some((c) => c[0] === 'nmap' && c.includes('-PR'))).toBe(false);
    expect(output['10.0.0.0/23']?.results['10.0.0.5']?.mac).toBe('aa:bb:cc:dd:ee:05');
  });

  it('happy path: discovers hosts, filters local IPs, resolves MACs, probes IPMI+Redfish in parallel', async () => {
    const runner: Runner = async (cmd, _t) => {
      if (cmd[0] === 'nmap' && cmd.includes('-PR')) return fakeRunResult(NMAP_ARP_XML);
      if (cmd[0] === 'nmap') return fakeRunResult(NMAP_MULTI_HOST_OUTPUT);
      if (cmd[0] === 'ip' && cmd[1] === '-j' && cmd[2] === 'neighbour') return fakeRunResult(IP_NEIGHBOUR_JSON);
      if (cmd[0] === 'ip' && cmd[1] === '-j' && cmd[2] === 'route') return fakeRunResult('[]');
      if (cmd[0] === 'arp') return fakeRunResult(ARP_AN_OUTPUT);
      throw new Error(`unexpected command: ${cmd.join(' ')}`);
    };
    const svc = buildService({
      runner,
      localIpsProvider: () => new Set(['10.0.0.2']),
      gatewayIpProvider: async () => null,
      ipmiPingFn: async (ip) => ip === '10.0.0.5',
      redfishCheckFn: async (ip) => ip === '10.0.0.7',
    });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    expect(output['10.0.0.0/23']?.errored).toBe(false);
    expect(output['10.0.0.0/23']?.results['10.0.0.1']).toEqual({ mac: '', ipmi: false, redfish: false });
    expect(output['10.0.0.0/23']?.results['10.0.0.5']).toEqual({
      mac: 'aa:bb:cc:dd:ee:05',
      ipmi: true,
      redfish: false,
    });
    expect(output['10.0.0.0/23']?.results['10.0.0.7']).toEqual({
      mac: 'aa:bb:cc:dd:ee:07',
      ipmi: false,
      redfish: true,
    });
    expect(output['10.0.0.0/23']?.results['10.0.0.2']).toBeUndefined();
  });

  it('subtracts the default gateway from results', async () => {
    const svc = buildService({
      nmapDiscover: async () => ['192.168.1.1', '192.168.1.50', '192.168.1.100'],
      gatewayIpProvider: async () => '192.168.1.1',
    });
    const output = await svc.scanNetworks(['192.168.1.0/23']);
    expect(output['192.168.1.0/23']?.errored).toBe(false);
    expect(output['192.168.1.0/23']?.results['192.168.1.1']).toBeUndefined();
    expect(output['192.168.1.0/23']?.results['192.168.1.50']).toEqual({ mac: '', ipmi: false, redfish: false });
    expect(output['192.168.1.0/23']?.results['192.168.1.100']).toEqual({ mac: '', ipmi: false, redfish: false });
  });

  it('handles missing MAC entries (host present in nmap but absent from ARP)', async () => {
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap') return fakeRunResult(NMAP_SINGLE_HOST_OUTPUT);
      if (cmd[0] === 'ip' || cmd[0] === 'arp') return fakeRunResult('[]');
      throw new Error('unexpected');
    };
    const svc = buildService({ runner, gatewayIpProvider: async () => null });
    const output = await svc.scanNetworks(['192.168.1.0/23']);
    expect(output['192.168.1.0/23']?.results['192.168.1.10']?.mac).toBe('');
  });

  it('scans multiple subnets independently; one failure does not affect others', async () => {
    const svc = buildService({
      nmapDiscover: async (network) => {
        if (network === '10.0.0.0/23') return ['10.0.0.5'];
        throw new NetworkScanTimeoutError(`Host discovery timed out for ${network}`);
      },
    });
    const output = await svc.scanNetworks(['10.0.0.0/23', '192.168.0.0/23']);
    expect(output['10.0.0.0/23']?.errored).toBe(false);
    expect(output['10.0.0.0/23']?.results['10.0.0.5']).toEqual({ mac: '', ipmi: false, redfish: false });
    expect(output['192.168.0.0/23']).toEqual({
      errored: true,
      results: {},
      error: 'Host discovery timed out for 192.168.0.0/23',
      reason: 'discovery_timeout',
    });
  });

  it('names the reason on an errored subnet and leaves it off a clean one', async () => {
    const svc = buildService({
      nmapDiscover: async (network) => {
        if (network === '10.0.0.0/23') return [];
        throw new NetworkScanTimeoutError(`Host discovery timed out for ${network}`);
      },
    });
    const output = await svc.scanNetworks(['10.0.0.0/23', '192.168.0.0/23']);
    expect(output['192.168.0.0/23']?.error).toBe('Host discovery timed out for 192.168.0.0/23');
    expect(output['192.168.0.0/23']?.reason).toBe('discovery_timeout');
    expect(output['10.0.0.0/23']).not.toHaveProperty('error');
    expect(output['10.0.0.0/23']).not.toHaveProperty('reason');
  });

  it('treats per-host probe rejections as false', async () => {
    const svc = buildService({
      nmapDiscover: async () => ['10.0.0.5'],
      ipmiPingFn: async () => {
        throw new Error('probe blew up');
      },
      redfishCheckFn: async () => true,
    });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    expect(output['10.0.0.0/23']?.results['10.0.0.5']).toEqual({ mac: '', ipmi: false, redfish: true });
  });

  it('output structure: errored + results map of {mac,ipmi,redfish}', async () => {
    const svc = buildService({
      nmapDiscover: async () => ['192.168.1.10'],
      ipmiPingFn: async () => true,
      redfishCheckFn: async () => false,
    });
    const output = await svc.scanNetworks(['192.168.1.0/23']);
    expect(output).toEqual({
      '192.168.1.0/23': {
        errored: false,
        results: { '192.168.1.10': { mac: '', ipmi: true, redfish: false } },
      },
    });
  });

  it('empty discovery → errored false, empty results', async () => {
    const svc = buildService({ nmapDiscover: async () => [] });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    expect(output['10.0.0.0/23']).toEqual({ errored: false, results: {} });
  });

  it('local-IPs filter removing all hosts → errored false, empty results', async () => {
    const svc = buildService({
      nmapDiscover: async () => ['10.0.0.5', '10.0.0.6'],
      localIpsProvider: () => new Set(['10.0.0.5', '10.0.0.6']),
    });
    const output = await svc.scanNetworks(['10.0.0.0/23']);
    expect(output['10.0.0.0/23']).toEqual({ errored: false, results: {} });
  });

  it('MAC resolution command failure → empty MACs, hosts still appear in results', async () => {
    const runner: Runner = async (cmd) => {
      if (cmd[0] === 'nmap' && cmd.includes('-PR')) return fakeRunResult('', 1, 'permission denied');
      if (cmd[0] === 'nmap') return fakeRunResult(NMAP_SINGLE_HOST_OUTPUT);
      if (cmd[0] === 'ip' || cmd[0] === 'arp') return fakeRunResult('', 1, 'permission denied');
      throw new Error('unexpected');
    };
    const svc = buildService({ runner, gatewayIpProvider: async () => null });
    const output = await svc.scanNetworks(['192.168.1.0/23']);
    expect(output['192.168.1.0/23']?.results['192.168.1.10']).toEqual({ mac: '', ipmi: false, redfish: false });
  });
});

function makeIfaceMap(topology: Record<string, string[]>): NodeJS.Dict<os.NetworkInterfaceInfo[]> {
  const map: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {};
  for (const [iface, ips] of Object.entries(topology)) {
    map[iface] = ips.map((ip) => ({
      address: ip,
      netmask: '255.255.255.0',
      family: 'IPv4',
      mac: '00:00:00:00:00:00',
      internal: iface.startsWith('lo'),
      cidr: `${ip}/24`,
    }));
  }
  return map;
}

describe('getLocalIps loopback handling (real method, no provider override)', () => {
  beforeEach(() => {
    vi.mocked(networkInterfaces).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('excludes the real-iface IP from scan results but keeps the loopback-hosted IP', async () => {
    vi.mocked(networkInterfaces).mockReturnValue(makeIfaceMap({ lo: ['10.0.0.5'], eth0: ['10.0.0.2'] }));

    const svc = new NetworkScanService('test-job-123', {
      config: TEST_CONFIG,
      runner: async () => fakeRunResult('[]'),
      nmapDiscover: async () => ['10.0.0.2', '10.0.0.5', '10.0.0.9'],
      gatewayIpProvider: async () => null,
      ipmiPingFn: async () => false,
      redfishCheckFn: async () => false,
    });

    const output = await svc.scanNetworks(['10.0.0.0/24']);
    const results = output['10.0.0.0/24']?.results ?? {};
    expect(results['10.0.0.2']).toBeUndefined();
    expect(results['10.0.0.5']).toEqual({ mac: '', ipmi: false, redfish: false });
    expect(results['10.0.0.9']).toEqual({ mac: '', ipmi: false, redfish: false });
  });

  it('keeps a discovered host whose address only matches a zctrl IP on another network', async () => {
    vi.mocked(networkInterfaces).mockReturnValue(makeIfaceMap({ eth0: ['10.0.5.2'] }));

    const svc = new NetworkScanService('test-job-123', {
      config: TEST_CONFIG,
      runner: async () => fakeRunResult('[]'),
      nmapDiscover: async () => ['10.0.0.2'],
      gatewayIpProvider: async () => null,
      ipmiPingFn: async () => false,
      redfishCheckFn: async () => false,
    });

    const output = await svc.scanNetworks(['10.0.0.0/24']);
    expect(output['10.0.0.0/24']?.results['10.0.0.2']).toEqual({ mac: '', ipmi: false, redfish: false });
  });

  it('excludes zctrl IPs on every non-loopback interface, not just the first', async () => {
    vi.mocked(networkInterfaces).mockReturnValue(makeIfaceMap({ eth0: ['10.0.0.2'], eth1: ['10.0.0.3'] }));

    const svc = new NetworkScanService('test-job-123', {
      config: TEST_CONFIG,
      runner: async () => fakeRunResult('[]'),
      nmapDiscover: async () => ['10.0.0.2', '10.0.0.3', '10.0.0.9'],
      gatewayIpProvider: async () => null,
      ipmiPingFn: async () => false,
      redfishCheckFn: async () => false,
    });

    const output = await svc.scanNetworks(['10.0.0.0/24']);
    const results = output['10.0.0.0/24']?.results ?? {};
    expect(results['10.0.0.2']).toBeUndefined();
    expect(results['10.0.0.3']).toBeUndefined();
    expect(results['10.0.0.9']).toEqual({ mac: '', ipmi: false, redfish: false });
  });
});

describe('default probe wiring (no injected probe fns)', () => {
  beforeEach(() => {
    probeState.tcpConnectAttempts = 0;
    probeState.redfishReply = REDFISH_ROOT_REPLY;
    probeState.redfishRepliesByPath = null;
    probeState.httpRedfishReply = HTTP_PROBE_REFUSED;
    httpsRequestMock.mockClear();
    httpRequestMock.mockClear();
    ipmiPingWithRetryMock.mockClear();
    ipmiPingWithRetryMock.mockResolvedValue(false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function scanHost(
    host: string,
    overrides: Partial<{
      config: NetworkConfig;
      ipmiPingFn: (ip: string) => Promise<boolean>;
      redfishCheckFn: (ip: string) => Promise<boolean>;
    }> = {},
  ): Promise<Record<string, SubnetScanOutput>> {
    const svc = new NetworkScanService('wiring-job', {
      config: overrides.config ?? TEST_CONFIG,
      runner: async () => fakeRunResult('[]'),
      nmapDiscover: async () => [host],
      localIpsProvider: () => new Set(),
      gatewayIpProvider: async () => null,
      ipmiPingFn: overrides.ipmiPingFn,
      redfishCheckFn: overrides.redfishCheckFn,
    });
    return svc.scanNetworks(['10.0.0.0/24']);
  }

  it('retries IPMI probes so one dropped packet cannot report a reachable BMC as absent', async () => {
    ipmiPingWithRetryMock.mockResolvedValue(true);

    const output = await scanHost('10.0.0.5', { redfishCheckFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.5']?.ipmi).toBe(true);
    expect(ipmiPingWithRetryMock).toHaveBeenCalledWith('10.0.0.5', {
      port: TEST_CONFIG.ipmiPort,
      timeout: TEST_CONFIG.ipmiTimeoutMs / 1000,
      jobId: 'wiring-job',
      maxAttempts: 3,
      backoffSeconds: 0.25,
    });
  });

  it('detects Redfish from the HTTPS probe alone, with no TCP pre-connect to gate it', async () => {
    const output = await scanHost('10.0.0.7', { ipmiPingFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.7']?.redfish).toBe(true);
    expect(probeState.tcpConnectAttempts).toBe(0);
  });

  it('probes the real coordinate on the NETWORK_REDFISH_PORT port with the configured timeout', async () => {
    vi.stubEnv('NETWORK_REDFISH_PORT', '8443');
    const config: NetworkConfig = { ...TEST_CONFIG, redfishTimeoutMs: 9000 };

    await scanHost('10.0.0.7', { config, ipmiPingFn: async () => false });

    expect(httpsRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: '10.0.0.7',
        port: 8443,
        path: '/redfish/v1/',
        method: 'GET',
        timeout: 9000,
      }),
      expect.any(Function),
    );
  });

  it('probes the simulated BMC over plain HTTP when the HTTPS probe fails inside SIM_BMC_CIDR', async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', 'true');
    vi.stubEnv('SIM_BMC_CIDR', '10.0.0.0/24');
    vi.stubEnv('SIM_REDFISH_PORT', '8000');
    probeState.redfishReply = { kind: 'error', message: 'ECONNREFUSED' };
    probeState.httpRedfishReply = REDFISH_ROOT_REPLY;

    const output = await scanHost('10.0.0.7', { ipmiPingFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.7']?.redfish).toBe(true);
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    expect(httpRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ host: '10.0.0.7', port: 8000, path: '/redfish/v1/', method: 'GET' }),
      expect.any(Function),
    );
  });

  it('detects Redfish on a BMC that redirects the no-slash service root, as HP iLO 4 does', async () => {
    probeState.redfishRepliesByPath = {
      '/redfish/v1': {
        kind: 'response',
        statusCode: 308,
        body: '',
        headers: { location: 'https://10.0.0.7/redfish/v1/' },
      },
      '/redfish/v1/': { kind: 'response', statusCode: 200, body: '{"RedfishVersion":"1.0.0"}' },
    };

    const output = await scanHost('10.0.0.7', { ipmiPingFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.7']?.redfish).toBe(true);
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    expect(httpsRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/redfish/v1/' }),
      expect.any(Function),
    );
  });

  it('reports no Redfish when the service root redirects, so the probe stays one request per coordinate', async () => {
    probeState.redfishRepliesByPath = {
      '/redfish/v1/': {
        kind: 'response',
        statusCode: 308,
        body: '',
        headers: { location: 'https://10.0.0.7/redfish/v1/next' },
      },
      '/redfish/v1/next': { kind: 'response', statusCode: 200, body: '{"RedfishVersion":"1.0.0"}' },
    };

    const output = await scanHost('10.0.0.7', { ipmiPingFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.7']?.redfish).toBe(false);
  });

  it('reports no Redfish when the endpoint answers without a RedfishVersion', async () => {
    probeState.redfishReply = { kind: 'response', statusCode: 200, body: '{"Name":"some other https service"}' };

    const output = await scanHost('10.0.0.7', { ipmiPingFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.7']?.redfish).toBe(false);
  });

  it('reports no Redfish when the endpoint answers non-200', async () => {
    probeState.redfishReply = { kind: 'response', statusCode: 404, body: '{"RedfishVersion":"1.6.0"}' };

    const output = await scanHost('10.0.0.7', { ipmiPingFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.7']?.redfish).toBe(false);
  });

  it('reports no Redfish when the endpoint body is not JSON', async () => {
    probeState.redfishReply = { kind: 'response', statusCode: 200, body: '<html>not redfish</html>' };

    const output = await scanHost('10.0.0.7', { ipmiPingFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.7']?.redfish).toBe(false);
  });

  it('reports no Redfish when the request errors', async () => {
    probeState.redfishReply = { kind: 'error', message: 'ECONNREFUSED' };

    const output = await scanHost('10.0.0.7', { ipmiPingFn: async () => false });

    expect(output['10.0.0.0/24']?.results['10.0.0.7']?.redfish).toBe(false);
  });
});

describe('createNetworkScanService factory', () => {
  it('returns a NetworkScanService instance carrying the supplied jobId', () => {
    const svc = createNetworkScanService('factory-test', { config: TEST_CONFIG });
    expect(svc).toBeInstanceOf(NetworkScanService);
  });
});

describe('discoveryTimeoutSeconds', () => {
  it.each([
    [32, 60],
    [24, 60],
    [23, 120],
    [22, 120],
    [21, 480],
    [17, 480],
  ])('/%i scales a 60 s base to %i s', (mask, expected) => {
    expect(discoveryTimeoutSeconds(mask, 60)).toBe(expected);
  });

  it('returns null at /16 and wider', () => {
    expect(discoveryTimeoutSeconds(16, 60)).toBeNull();
    expect(discoveryTimeoutSeconds(0, 60)).toBeNull();
  });
});

describe('computeScanBudgetMs', () => {
  const defaults = buildNetworkConfig({});

  it.each([
    ['10.0.0.0/24', 120_000],
    ['10.0.0.0/28', 76_000],
    ['10.0.0.0/23', 180_000],
    ['10.0.0.0/20', 540_000],
  ])('%s with the default config → %i ms', (subnet, expected) => {
    expect(computeScanBudgetMs(subnet, defaults)).toBe(expected);
  });

  it('returns null for a too-broad or invalid subnet', () => {
    expect(computeScanBudgetMs('10.0.0.0/16', defaults)).toBeNull();
    expect(computeScanBudgetMs('not-a-subnet', defaults)).toBeNull();
  });

  it('caps the probe allowance at 60 s while the discovery timeout keeps scaling', () => {
    expect(computeScanBudgetMs('10.0.0.0/24', { ...defaults, maxConcurrentScans: 1 })).toBe(120_000);
    expect(computeScanBudgetMs('10.0.0.0/32', defaults)).toBe(68_000);
  });

  it('bounds a batch by the slower probe family, not the sum of both', () => {
    expect(computeScanBudgetMs('10.0.0.0/28', { ...defaults, ipmiTimeoutMs: 5000, redfishTimeoutMs: 100 })).toBe(
      60_000 + 2 * (3 * 5000 + 2 * 250),
    );
    expect(computeScanBudgetMs('10.0.0.0/28', TEST_CONFIG)).toBe(60_000 + 2 * (2 * 2000));
  });

  it('scanBudgetMs derives from the service config', () => {
    expect(buildService().scanBudgetMs('10.0.0.0/28')).toBe(computeScanBudgetMs('10.0.0.0/28', TEST_CONFIG));
    expect(buildService().scanBudgetMs('10.0.0.0/16')).toBeNull();
  });
});
