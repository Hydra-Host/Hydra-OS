/**
 * Golden tests for the in-process netplan renderer.
 *
 * Each test builds a synthetic `DeviceContext` and asserts the rendered YAML
 * byte-for-byte. The fixtures mirror real device shapes pulled from prod/dev.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { DeviceRole, InterfaceType, ZoneNetworkType } from '@repo/database';
import { load } from 'js-yaml';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { Mock, vi } from 'vitest';
import { DeviceContextBuilder } from '../../device-context/device-context.builder';
import type { DeviceContext } from '../../device-context/device-context.types';
import { NetplanService } from '../netplan.service';

const CALLER_ORG_ID = 'org-caller-1';
// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

interface IfaceFixture {
  name: string;
  macAddress: string;
  type?: InterfaceType;
  enabled?: boolean;
  markConnected?: boolean;
  mtu?: number | null;
  ips?: IpFixture[];
}

interface IpFixture {
  /** "192.0.2.6/25" — host/mask format Prisma stores. */
  address: string;
  /** Prefix the IP resolves to. If omitted, no containing prefix is registered. */
  prefixId?: string;
  noVrf?: boolean;
}

interface PrefixFixture {
  id: string;
  cidr: string;
  /** Gateway host IP (no mask). If unset, prefix has no gateway. */
  gatewayIp?: string;
  gatewayRoutingPriority?: number;
  vlanVid?: number;
  vlanName?: string;
  bondParameters?: Record<string, unknown> | null;
  roleSlug?: string;
}

interface ContextFixture {
  deviceName?: string;
  role?: DeviceRole | null;
  netplanOverride?: string | null;
  interfaces: IfaceFixture[];
  prefixes?: PrefixFixture[];
  /** Default: a single VRF named "10". */
  vrfName?: string;
  zoneNetworkType?: ZoneNetworkType;
  /** Deployment rows on the Server extension. Any row marks the device as deployed. */
  deployments?: Array<{ startDate: string }>;
}

function buildContext(fix: ContextFixture): DeviceContext {
  const vrfName = fix.vrfName ?? '10';
  const vrf = {
    id: 'vrf-1',
    name: vrfName,
    organizationId: 'org-1',
  } as unknown as DeviceContext['ipam']['vrfs'][number];

  const prefixes = (fix.prefixes ?? []).map((p, idx) => {
    const gateway = p.gatewayIp
      ? [
          {
            id: `gw-${idx}`,
            vrfId: vrf.id,
            routingPriority: p.gatewayRoutingPriority ?? null,
            gatewayIp: {
              id: `gw-ip-${idx}`,
              address: `${p.gatewayIp}/${p.cidr.split('/')[1]}`,
              routingPrefix: null,
            },
            vrf,
          },
        ]
      : [];
    return {
      id: p.id,
      prefix: p.cidr,
      organizationId: 'org-1',
      bondParameters: p.bondParameters ?? null,
      vlan: p.vlanVid
        ? {
            id: `vlan-${p.vlanVid}`,
            vid: p.vlanVid,
            name: p.vlanName ?? `vlan${p.vlanVid}`,
            tagServers: true,
            tagBridges: true,
          }
        : null,
      prefixRole: p.roleSlug ? { id: `role-${p.roleSlug}`, slug: p.roleSlug, name: p.roleSlug } : null,
      gateways: gateway,
      vrf,
      vrfId: vrf.id,
    } as unknown as DeviceContext['ipam']['prefixes'][number];
  });

  const interfaces = fix.interfaces.map((iface, idx) => ({
    id: `iface-${idx}`,
    name: iface.name,
    type: iface.type ?? InterfaceType.ETHERNET_1G,
    macAddress: iface.macAddress,
    enabled: iface.enabled ?? true,
    markConnected: iface.markConnected ?? false,
    mtu: iface.mtu ?? null,
    lag: null,
    parent: null,
    ipAddresses: (iface.ips ?? []).map((ip, ipIdx) => ({
      id: `ip-${idx}-${ipIdx}`,
      address: ip.address,
      routingPrefix: null,
      vrfId: ip.noVrf ? null : vrf.id,
      vrf: ip.noVrf ? null : vrf,
    })),
  }));

  const device = {
    id: 'device-1',
    name: fix.deviceName ?? 'dev1',
    role: fix.role ?? DeviceRole.Server,
    supplierId: 'org-1',
    // `netplanOverride` is canonical on the Server extension post-MTI — the
    // renderer reads `device.server.netplanOverride`. Only attach a `server`
    // when the fixture supplies an override so non-override tests keep the
    // `server: undefined` shape (non-server-role devices have no Server row).
    netplanOverride: fix.netplanOverride ?? null,
    ...(fix.netplanOverride != null ? { server: { netplanOverride: fix.netplanOverride, deployments: [] } } : {}),
    ...(fix.deployments != null
      ? {
          server: {
            netplanOverride: fix.netplanOverride ?? null,
            deployments: fix.deployments.map((d) => ({ startDate: new Date(d.startDate) })),
          },
        }
      : {}),
    zone: fix.zoneNetworkType != null ? { networkType: fix.zoneNetworkType } : null,
    interfaces,
  } as unknown as DeviceContext['device'];

  return {
    device,
    ipam: {
      prefixes,
      gateways: [],
      vlans: [],
      vrfs: [vrf],
      l3RouteIps: [],
      vrfPrefixes: prefixes,
    },
    tagAssignments: [],
    cabledInterfaceIds: [],
    prefixByIpId: {},
  };
}

// ---------------------------------------------------------------------------
// Test wiring
// ---------------------------------------------------------------------------

describe('NetplanService', () => {
  let service: NetplanService;
  let mockBuild: Mock;
  let mockDeviceFindUnique: Mock;

  beforeEach(async () => {
    mockBuild = vi.fn();
    mockDeviceFindUnique = vi.fn();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NetplanService,
        {
          provide: DeviceContextBuilder,
          useValue: { build: mockBuild },
        },
        {
          provide: ContextService,
          useValue: { organizationId: CALLER_ORG_ID },
        },
        {
          provide: PrismaClient,
          useValue: {
            device: { findUnique: mockDeviceFindUnique },
          },
        },
        {
          provide: `LoggerService${NetplanService.name}`,
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();
    service = module.get(NetplanService);
  });

  // -------------------------------------------------------------------------
  // Override branch
  // -------------------------------------------------------------------------

  it('returns the verbatim override when set', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        netplanOverride: 'network:\n  bonds:\n    bond0:\n      interfaces: [eth0]\n',
        interfaces: [{ name: 'eth0', macAddress: 'aa:bb:cc:dd:ee:ff' }],
      }),
    );
    const yaml = await service.renderForDevice('device-1');
    expect(yaml).toBe('network:\n  bonds:\n    bond0:\n      interfaces: [eth0]\n');
  });

  it('renders the generated config instead of a stored override when ignoreOverride is set', async () => {
    const override = 'network:\n  bonds:\n    bond0:\n      interfaces: [eth0]\n';
    mockBuild.mockResolvedValue(
      buildContext({
        netplanOverride: override,
        interfaces: [{ name: 'eth0', macAddress: 'aa:bb:cc:dd:ee:ff' }],
      }),
    );
    const yaml = await service.renderForDevice('device-1', 'live', true);
    expect(yaml).not.toBe(override);
    expect(load(yaml)).toMatchObject({ network: { version: 2 } });
  });

  it('renders VPC devices in-process', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        zoneNetworkType: ZoneNetworkType.VPC,
        interfaces: [{ name: 'eno1', macAddress: 'aa:bb:cc:00:00:01', ips: [{ address: '10.0.0.5/24' }] }],
        prefixes: [{ id: 'p1', cidr: '10.0.0.0/24', gatewayIp: '10.0.0.1' }],
      }),
    );

    const yaml = await service.renderForDevice('device-1', 'live');

    expect(yaml).toContain('ethernets:');
    expect(yaml).toContain('10.0.0.5/24');
    expect(yaml).toMatch(/^network:\n {2}ethernets:\n {4}eno1:/);
    expect(yaml.endsWith('\n')).toBe(false);
  });

  // the bridge-sans-vrf template emits a ten-space indent; served netplan must still be uniformly two-space
  it('normalizes a VPC zone-controller render to two-space indentation', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Bridge,
        zoneNetworkType: ZoneNetworkType.VPC,
        interfaces: [{ name: 'eno1', macAddress: 'aa:bb:cc:00:00:01', ips: [{ address: '10.0.0.5/24' }] }],
        prefixes: [{ id: 'p1', cidr: '10.0.0.0/24', gatewayIp: '10.0.0.1' }],
      }),
    );

    const yaml = await service.renderForDevice('device-1', 'live');

    expect(yaml).toMatch(/^network:\n {2}ethernets:\n {4}eno1:\n {6}match:\n {8}macaddress: aa:bb:cc:00:00:01\n/);
  });

  it('emits every block in one key order, with no trailing newline', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Bridge,
        interfaces: [
          {
            name: 'eno1',
            macAddress: 'aa:bb:cc:00:00:01',
            mtu: 9000,
            ips: [{ address: '10.0.0.5/24' }],
          },
        ],
        prefixes: [{ id: 'p1', cidr: '10.0.0.0/24' }],
      }),
    );

    const yaml = await service.renderForDevice('device-1', 'live');

    expect(yaml).toMatch(/ {6}dhcp4: false\n {6}mtu: 9000\n {6}addresses:\n {8}- 10\.0\.0\.5\/24\n/);
    expect(yaml.endsWith('\n')).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Fallback DHCP branch
  // -------------------------------------------------------------------------

  it('emits the wildcard DHCP fallback when no eligible interface has IPs', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        interfaces: [
          { name: 'eno1', macAddress: 'aa:bb:cc:00:00:01' },
          { name: 'IPMI', macAddress: 'aa:bb:cc:00:00:02' }, // ineligible
        ],
      }),
    );
    const yaml = await service.renderForDevice('device-1');
    expect(yaml).toBe(
      [
        'network:',
        '  ethernets:',
        '    all-interfaces:',
        '      match:',
        '        name: "*"',
        '      dhcp4: true',
        '      optional: true',
        '  renderer: networkd',
        '  version: 2',
      ].join('\n'),
    );
  });

  // -------------------------------------------------------------------------
  // Real-device golden: dev device 956
  // -------------------------------------------------------------------------

  it('renders unaddressed server interfaces unconfigured, with nameservers only where a gateway exists', async () => {
    // Two configured interfaces:
    //   eno2 — 192.0.2.6/25 in a prefix WITHOUT a gateway in the device VRF.
    //   eno7 — 192.0.2.134/25 in a prefix WITH gateway 192.0.2.129; no prefix role ranks as secondary, so 100 + 500.
    // Six unconfigured interfaces (eno1, eno3-6, eno8) — just MAC, no IPs.
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Server,
        interfaces: [
          { name: 'eno1', macAddress: '02:00:00:00:00:01' },
          {
            name: 'eno2',
            macAddress: '02:00:00:00:00:02',
            ips: [{ address: '192.0.2.6/25' }],
          },
          { name: 'eno3', macAddress: '02:00:00:00:00:03' },
          { name: 'eno4', macAddress: '02:00:00:00:00:04' },
          { name: 'eno5', macAddress: '02:00:00:00:00:05' },
          { name: 'eno6', macAddress: '02:00:00:00:00:06' },
          {
            name: 'eno7',
            macAddress: '02:00:00:00:00:07',
            ips: [{ address: '192.0.2.134/25' }],
          },
          { name: 'eno8', macAddress: '02:00:00:00:00:08' },
        ],
        prefixes: [
          { id: 'pfx-mgmt', cidr: '192.0.2.0/25' }, // no gateway
          {
            id: 'pfx-data',
            cidr: '192.0.2.128/25',
            gatewayIp: '192.0.2.129',
          },
        ],
      }),
    );

    const yaml = await service.renderForDevice('device-1');
    // the six unaddressed NICs come up unaddressed
    expect(yaml).toBe(
      [
        'network:',
        '  ethernets:',
        '    eno1:',
        '      match:',
        '        macaddress: 02:00:00:00:00:01',
        '      dhcp4: false',
        '      optional: true',
        '    eno2:',
        '      match:',
        '        macaddress: 02:00:00:00:00:02',
        '      dhcp4: false',
        '      addresses:',
        '        - 192.0.2.6/25',
        '      optional: false',
        '    eno3:',
        '      match:',
        '        macaddress: 02:00:00:00:00:03',
        '      dhcp4: false',
        '      optional: true',
        '    eno4:',
        '      match:',
        '        macaddress: 02:00:00:00:00:04',
        '      dhcp4: false',
        '      optional: true',
        '    eno5:',
        '      match:',
        '        macaddress: 02:00:00:00:00:05',
        '      dhcp4: false',
        '      optional: true',
        '    eno6:',
        '      match:',
        '        macaddress: 02:00:00:00:00:06',
        '      dhcp4: false',
        '      optional: true',
        '    eno7:',
        '      match:',
        '        macaddress: 02:00:00:00:00:07',
        '      dhcp4: false',
        '      addresses:',
        '        - 192.0.2.134/25',
        '      routes:',
        '        - to: 0.0.0.0/0',
        '          via: 192.0.2.129',
        '          metric: 600',
        '      nameservers:',
        '        addresses:',
        '          - 1.1.1.1',
        '          - 8.8.8.8',
        '      optional: false',
        '    eno8:',
        '      match:',
        '        macaddress: 02:00:00:00:00:08',
        '      dhcp4: false',
        '      optional: true',
        '  renderer: networkd',
        '  version: 2',
      ].join('\n'),
    );
  });

  // -------------------------------------------------------------------------
  // Tenant VRF (resolved via IpAddress.vrfId)
  // -------------------------------------------------------------------------

  it('routes a tenant-VRF prefix once per gateway, whatever the VRF is named', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        vrfName: 'tenant-1743-316-222',
        role: DeviceRole.Server,
        interfaces: [
          {
            name: 'ens1np0',
            macAddress: '02:00:00:00:00:01',
            ips: [{ address: '10.5.0.45/16' }, { address: '10.5.0.47/16', noVrf: true }],
          },
        ],
        prefixes: [{ id: 'pfx-tenant', cidr: '10.5.0.0/16', gatewayIp: '10.5.0.1' }],
      }),
    );

    const yaml = await service.renderForDevice('device-1');
    expect(yaml).toBe(
      [
        'network:',
        '  ethernets:',
        '    ens1np0:',
        '      match:',
        '        macaddress: 02:00:00:00:00:01',
        '      dhcp4: false',
        '      addresses:',
        '        - 10.5.0.45/16',
        '        - 10.5.0.47/16',
        '      routes:',
        '        - to: 0.0.0.0/0',
        '          via: 10.5.0.1',
        '          metric: 600',
        '      nameservers:',
        '        addresses:',
        '          - 1.1.1.1',
        '          - 8.8.8.8',
        '      optional: false',
        '  renderer: networkd',
        '  version: 2',
      ].join('\n'),
    );
  });

  // -------------------------------------------------------------------------
  // VLAN tagging: the Bridge device role
  // -------------------------------------------------------------------------

  it('tags VLAN sub-interfaces for the Bridge device role when prefix has a VLAN', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Bridge,
        interfaces: [
          {
            name: 'enp1s0',
            macAddress: 'aa:bb:cc:00:00:01',
            ips: [{ address: '10.0.5.10/24' }],
          },
        ],
        prefixes: [
          {
            id: 'pfx-vlan100',
            cidr: '10.0.5.0/24',
            gatewayIp: '10.0.5.1',
            vlanVid: 100,
            vlanName: 'mgmt',
            roleSlug: 'primary',
          },
        ],
      }),
    );

    const yaml = await service.renderForDevice('device-1', 'deploy');
    // VLAN sub-interface exists, parent ethernet has no addresses.
    expect(yaml).toContain('  vlans:');
    expect(yaml).toContain('    enp1s0.100:');
    expect(yaml).toContain('      id: 100');
    expect(yaml).toContain('      link: enp1s0');
    expect(yaml).toContain('        - 10.0.5.10/24');
    expect(yaml).toContain('          via: 10.0.5.1');
    // the parent only links the VLAN, so it carries no addresses and must come up
    expect(yaml).toMatch(
      /enp1s0:\n {6}match:\n {8}macaddress: aa:bb:cc:00:00:01\n {6}dhcp4: false\n {6}optional: false/,
    );
    expect(yaml).toContain('          - 8.8.8.8');
  });

  // -------------------------------------------------------------------------
  // A prefix's VLAN relation is the tag signal on every role
  // -------------------------------------------------------------------------

  it('tags VLAN for the Server role whenever the prefix has a VLAN', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Server,
        interfaces: [
          {
            name: 'enp1s0',
            macAddress: 'aa:bb:cc:00:00:01',
            ips: [{ address: '10.0.5.10/24' }],
          },
        ],
        prefixes: [
          {
            id: 'pfx-vlan',
            cidr: '10.0.5.0/24',
            gatewayIp: '10.0.5.1',
            vlanVid: 100,
            vlanName: 'mgmt',
          },
        ],
      }),
    );

    const yaml = await service.renderForDevice('device-1');
    // the VLAN relation alone must tag, or a server silently lands its
    // address untagged on the parent NIC.
    expect(yaml).toContain('  vlans:');
    expect(yaml).toContain('    enp1s0.100:');
    expect(yaml).toContain('        - 10.0.5.10/24');
  });

  // -------------------------------------------------------------------------
  // Bonded baremetal: two NICs on a prefix carrying `bondParameters`. The
  // bond block carries the IP + default route; ethernets emit only the
  // member MAC match.
  // -------------------------------------------------------------------------

  it('bonds two same-type NICs sharing a prefix with bondParameters', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Server,
        interfaces: [
          {
            name: 'eno1',
            macAddress: 'aa:bb:cc:00:00:01',
            type: InterfaceType.ETHERNET_10G,
            ips: [{ address: '10.10.0.5/24' }],
          },
          {
            name: 'eno2',
            macAddress: 'aa:bb:cc:00:00:02',
            type: InterfaceType.ETHERNET_10G,
            ips: [{ address: '10.10.0.6/24' }],
          },
        ],
        prefixes: [
          {
            id: 'pfx-bond',
            cidr: '10.10.0.0/24',
            gatewayIp: '10.10.0.1',
            gatewayRoutingPriority: 50,
            bondParameters: { mode: '802.3ad', 'lacp-rate': 'fast' },
          },
        ],
      }),
    );

    const yaml = await service.renderForDevice('device-1');

    // Bond block exists with both members + parameters + addresses + route.
    expect(yaml).toContain('  bonds:');
    expect(yaml).toContain('    bond0:');
    expect(yaml).toContain('      interfaces:');
    expect(yaml).toContain('        - eno1');
    expect(yaml).toContain('        - eno2');
    expect(yaml).toContain('      parameters:');
    expect(yaml).toContain('        mode: 802.3ad');
    expect(yaml).toContain('        lacp-rate: fast');
    expect(yaml).toContain('      dhcp4: false');
    expect(yaml).toContain('      addresses:');
    expect(yaml).toContain('        - 10.10.0.5/24');
    expect(yaml).toContain('        - 10.10.0.6/24');
    expect(yaml).toContain('      macaddress: aa:bb:cc:00:00:01');
    expect(yaml).toContain('      routes:');
    expect(yaml).toContain('        - to: 0.0.0.0/0');
    expect(yaml).toContain('          via: 10.10.0.1');
    expect(yaml).toContain('          metric: 50');

    // Ethernet members emit ONLY match: macaddress (no addresses, no dhcp4, etc.).
    expect(yaml).toMatch(/eno1:\n {6}match:\n {8}macaddress: aa:bb:cc:00:00:01\n {6}optional: true\n {4}eno2:/);
    expect(yaml).toMatch(
      /eno2:\n {6}match:\n {8}macaddress: aa:bb:cc:00:00:02\n {6}optional: true\n {2}renderer: networkd\n {2}version: 2/,
    );
  });

  // -------------------------------------------------------------------------
  // An incomplete bond falls back to unbonded interfaces.
  // -------------------------------------------------------------------------

  it('renders unbonded when fewer than 2 members share the bond prefix', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Server,
        interfaces: [
          {
            name: 'eno1',
            macAddress: 'aa:bb:cc:00:00:01',
            type: InterfaceType.ETHERNET_10G,
            ips: [{ address: '10.10.0.5/24' }],
          },
          // Same type but different prefix → not a bond member.
          {
            name: 'eno2',
            macAddress: 'aa:bb:cc:00:00:02',
            type: InterfaceType.ETHERNET_10G,
            ips: [{ address: '10.20.0.6/24' }],
          },
        ],
        prefixes: [
          {
            id: 'pfx-bond',
            cidr: '10.10.0.0/24',
            gatewayIp: '10.10.0.1',
            bondParameters: { mode: '802.3ad' },
          },
          { id: 'pfx-other', cidr: '10.20.0.0/24', gatewayIp: '10.20.0.1' },
        ],
      }),
    );

    const yaml = await service.renderForDevice('device-1');

    expect(yaml).not.toContain('  bonds:');
    expect(yaml).toContain('        - 10.10.0.5/24');
    expect(yaml).toContain('        - 10.20.0.6/24');
  });

  // -------------------------------------------------------------------------
  // VLAN re-parent on bond — only bond members get re-parented to bond0;
  // non-member interfaces keep their own name as the VLAN parent.
  // Regression test for the bond-VLAN re-parenting scope bug.
  // -------------------------------------------------------------------------

  it('only re-parents VLANs on bond-member interfaces, not other VLAN-tagged interfaces', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Bridge, // tags VLANs by role default
        interfaces: [
          // Two 10G NICs that will bond: same type, same bond prefix, no VLAN themselves.
          {
            name: 'eno1',
            macAddress: 'aa:bb:cc:00:00:01',
            type: InterfaceType.ETHERNET_10G,
            ips: [{ address: '10.10.0.5/24' }],
          },
          {
            name: 'eno2',
            macAddress: 'aa:bb:cc:00:00:02',
            type: InterfaceType.ETHERNET_10G,
            ips: [{ address: '10.10.0.6/24' }],
          },
          // Standalone 1G NIC on its OWN VLAN-tagged prefix — not a bond member.
          // Must keep `enp7s0` as its VLAN parent, not get rewritten to `bond0`.
          {
            name: 'enp7s0',
            macAddress: 'aa:bb:cc:00:00:07',
            type: InterfaceType.ETHERNET_1G,
            ips: [{ address: '10.20.5.7/24' }],
          },
        ],
        prefixes: [
          {
            id: 'pfx-bond',
            cidr: '10.10.0.0/24',
            gatewayIp: '10.10.0.1',
            bondParameters: { mode: '802.3ad' },
          },
          {
            id: 'pfx-mgmt-vlan',
            cidr: '10.20.5.0/24',
            gatewayIp: '10.20.5.1',
            vlanVid: 200,
            vlanName: 'mgmt',
          },
        ],
      }),
    );

    const yaml = await service.renderForDevice('device-1');

    // Bond exists on eno1+eno2.
    expect(yaml).toContain('  bonds:');
    expect(yaml).toContain('    bond0:');

    // The non-member's VLAN sub-interface is named `enp7s0.200`, linked to `enp7s0`,
    // NOT `bond0.200` / linked to `bond0`.
    expect(yaml).toContain('    enp7s0.200:');
    expect(yaml).toContain('      link: enp7s0');
    expect(yaml).not.toContain('    bond0.200:');
    expect(yaml).not.toMatch(/enp7s0\.200:[\s\S]*link: bond0/);
  });

  // -------------------------------------------------------------------------
  // IPv6 IPs on a device are silently ignored — Hydra OS is IPv4-only.
  // Defense in depth for the planner; the SQL queries in the builder filter
  // IPv6 at the source.
  // -------------------------------------------------------------------------

  it('silently ignores IPv6 IPs on a device', async () => {
    mockBuild.mockResolvedValue(
      buildContext({
        role: DeviceRole.Server,
        interfaces: [
          {
            name: 'eno1',
            macAddress: 'aa:bb:cc:00:00:01',
            ips: [
              { address: '10.0.0.5/24' },
              // IPv6 IP on the same interface — must be ignored.
              { address: '2001:db8::5/64' },
            ],
          },
        ],
        prefixes: [
          { id: 'pfx-v4', cidr: '10.0.0.0/24', gatewayIp: '10.0.0.1' },
          // IPv6 prefix exists in the org but should be ignored by the planner.
          { id: 'pfx-v6', cidr: '2001:db8::/64' },
        ],
      }),
    );

    const yaml = await service.renderForDevice('device-1');
    expect(yaml).toContain('        - 10.0.0.5/24');
    expect(yaml).not.toContain('2001:db8');
    expect(yaml).not.toContain('::');
  });

  // -------------------------------------------------------------------------
  // renderForUserDevice — org-scoping for the public endpoint.
  //
  // The caller may render netplan iff they are the device's supplier OR a
  // customer on at least one of the device's deployments. Mirrors
  // DeviceMonitoringService.validateDeviceAccess.
  // -------------------------------------------------------------------------

  describe('renderForUserDevice (org-scope)', () => {
    // The service collapses existence + access into a single `findUnique`
    // query. The mock returns whatever the resolved Prisma row would be:
    // `{ id }` when the caller has access (supplier match or active
    // deployment match), or `null` when they don't (or the device doesn't
    // exist). All access-denied paths surface as a single 403 — we do not
    // distinguish "missing" from "inaccessible" to avoid leaking existence.

    it('allows the supplier org to render', async () => {
      mockDeviceFindUnique.mockResolvedValue({ id: 'device-1' });
      mockBuild.mockResolvedValue(
        buildContext({
          interfaces: [{ name: 'eno1', macAddress: 'aa:bb:cc:00:00:01' }],
        }),
      );

      const yaml = await service.renderForUserDevice('device-1');
      expect(yaml).toContain('network:');

      // The where clause must org-scope by supplier OR active deployment.
      const where = mockDeviceFindUnique.mock.calls[0][0].where;
      expect(where.id).toBe('device-1');
      expect(where.OR).toEqual([
        { supplierId: CALLER_ORG_ID },
        // Deployments hang off server post-20260527213000_move_rentals_to_server.
        { server: { deployments: { some: { customerId: CALLER_ORG_ID, endDate: null } } } },
      ]);
    });

    it('allows the customer org of an active deployment to render', async () => {
      // Same shape — the mock returns truthy when EITHER OR-branch matched.
      // We're verifying the controller path here, not Prisma's filter logic.
      mockDeviceFindUnique.mockResolvedValue({ id: 'device-1' });
      mockBuild.mockResolvedValue(
        buildContext({
          interfaces: [{ name: 'eno1', macAddress: 'aa:bb:cc:00:00:01' }],
        }),
      );

      const yaml = await service.renderForUserDevice('device-1');
      expect(yaml).toContain('network:');
    });

    it('throws 403 when the caller is neither supplier nor active customer', async () => {
      // findUnique returned null — covers both "device doesn't exist" and
      // "device exists but caller has no supplier/active-deployment match".
      // Includes the case of a past customer whose endDate is set.
      mockDeviceFindUnique.mockResolvedValue(null);

      await expect(service.renderForUserDevice('device-1')).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining('device-1'),
      });
      // The context builder must not be called when access is denied.
      expect(mockBuild).not.toHaveBeenCalled();
    });

    it('filters deployments by endDate IS NULL so past customers do not retain access', async () => {
      // This is the regression test for the active-deployment scoping bug:
      // a past customer must NOT pass the access check. The proof is in the
      // SQL filter we issue — verify it includes `endDate: null` exactly.
      mockDeviceFindUnique.mockResolvedValue(null);

      await expect(service.renderForUserDevice('device-1')).rejects.toMatchObject({
        status: 403,
      });
      const where = mockDeviceFindUnique.mock.calls[0][0].where;
      const customerClause = where.OR.find((clause: Record<string, unknown>) => 'server' in clause);
      expect(customerClause).toEqual({
        server: { deployments: { some: { customerId: CALLER_ORG_ID, endDate: null } } },
      });
    });
  });

  // -------------------------------------------------------------------------
  // resolveForDevice — the explicit no-plan signal for zone controller delivery
  // -------------------------------------------------------------------------

  describe('resolveForDevice (noPlan)', () => {
    const OVERRIDE = 'network:\n  bonds:\n    bond0:\n      interfaces: [eth0]\n';
    const ZCTRL_PLAN = [
      'network:',
      '  ethernets:',
      '    eno1:',
      '      match:',
      '        macaddress: aa:bb:cc:00:00:01',
      '      dhcp4: true',
      '      optional: true',
      '  renderer: networkd',
      '  version: 2',
    ].join('\n');

    it('flags a zone controller with no interfaces and no override, keeping the catch-all yaml for the read-only view', async () => {
      mockBuild.mockResolvedValue(buildContext({ role: DeviceRole.Bridge, interfaces: [] }));

      const result = await service.resolveForDevice('device-1', 'live');

      expect(result.noPlan).toBe(true);
      expect(result.yaml).toContain('all-interfaces');
    });

    it('flags a zone controller whose interfaces are all disabled', async () => {
      mockBuild.mockResolvedValue(
        buildContext({
          role: DeviceRole.Bridge,
          interfaces: [{ name: 'eno1', macAddress: 'aa:bb:cc:00:00:01', enabled: false }],
        }),
      );

      await expect(service.resolveForDevice('device-1', 'live')).resolves.toMatchObject({ noPlan: true });
    });

    it('renders a zone controller with inventory unchanged and does not flag it', async () => {
      mockBuild.mockResolvedValue(
        buildContext({ role: DeviceRole.Bridge, interfaces: [{ name: 'eno1', macAddress: 'aa:bb:cc:00:00:01' }] }),
      );

      await expect(service.resolveForDevice('device-1', 'live')).resolves.toEqual({
        yaml: ZCTRL_PLAN,
        noPlan: false,
      });
      await expect(service.renderForDevice('device-1', 'live')).resolves.toBe(ZCTRL_PLAN);
    });

    it('returns an operator override verbatim and does not flag it, even with no interfaces', async () => {
      mockBuild.mockResolvedValue(buildContext({ role: DeviceRole.Bridge, netplanOverride: OVERRIDE, interfaces: [] }));

      await expect(service.resolveForDevice('device-1', 'live')).resolves.toEqual({ yaml: OVERRIDE, noPlan: false });
    });

    it('still flags an override-bearing zone controller when the override is ignored for the compare view', async () => {
      mockBuild.mockResolvedValue(buildContext({ role: DeviceRole.Bridge, netplanOverride: OVERRIDE, interfaces: [] }));

      await expect(service.resolveForDevice('device-1', 'live', true)).resolves.toMatchObject({ noPlan: true });
    });

    it('keeps the catch-all for a server with no interfaces and does not flag it', async () => {
      mockBuild.mockResolvedValue(buildContext({ role: DeviceRole.Server, interfaces: [] }));

      const result = await service.resolveForDevice('device-1', 'live');

      expect(result.noPlan).toBe(false);
      expect(result.yaml).toContain('all-interfaces');
    });

    it('keeps renderForDevice returning the catch-all string for a no-plan zone controller', async () => {
      mockBuild.mockResolvedValue(buildContext({ role: DeviceRole.Bridge, interfaces: [] }));

      await expect(service.renderForDevice('device-1', 'live')).resolves.toContain('all-interfaces');
    });
  });
});
