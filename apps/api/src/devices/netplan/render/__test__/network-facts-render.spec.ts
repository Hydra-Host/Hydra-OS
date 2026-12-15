import { DeviceRole, InterfaceType, ServerLifecycleStatus, ZoneNetworkType } from '@repo/database';
import { describe, expect, it } from 'vitest';
import type { DeviceContext } from '../../../device-context/device-context.types';
import { planNetplan, WILDCARD_DHCP } from '../netplan';

const STATIC_MAC = '02:00:00:00:00:01';
const DHCP_MAC = '02:00:00:00:00:02';

// The rows a collected-facts report leaves behind: a roleless prefix, a bare-host gateway at priority 100,
// and an address only on the static NIC (DHCP-learned addresses are never stored).
function recordedContext(
  interfaces: Array<{ name: string; mac: string; ips: string[] }>,
  withPrefix = true,
): DeviceContext {
  const prefixes = withPrefix ? [
    {
      id: 'p0',
      prefix: '192.0.2.0/24',
      vrfId: null,
      vlan: null,
      bondParameters: null,
      prefixRole: null,
      gateways: [{ vrfId: null, routingPriority: 100, gatewayIp: { address: '192.0.2.1' } }],
    },
  ] : [];
  return {
    device: {
      id: 'bridge-device',
      name: 'bridge-device',
      role: DeviceRole.Bridge,
      zone: { networkType: ZoneNetworkType.FLAT, eastWestNetworkType: null, dnsUpstreamResolvers: [] },
      server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONED },
      interfaces: interfaces.map((iface, index) => ({
        id: `if${index}`,
        name: iface.name,
        type: null,
        enabled: true,
        markConnected: false,
        macAddress: iface.mac,
        mtu: 1500,
        lagId: null,
        parent: null,
        ipAddresses: iface.ips.map((address) => ({ address, vrfId: null })),
      })),
    },
    ipam: { prefixes, vrfPrefixes: [], l3RouteIps: [] },
    tagAssignments: [],
    cabledInterfaceIds: [],
    prefixByIpId: {},
  } as unknown as DeviceContext;
}

describe('planNetplan over recorded network facts', () => {
  const plan = planNetplan(
    recordedContext([
      { name: 'eno1', mac: STATIC_MAC, ips: ['192.0.2.10/24'] },
      { name: 'eno2', mac: DHCP_MAC, ips: [] },
    ]),
    'live',
  );

  it('addresses the static NIC and routes through the recorded gateway', () => {
    expect(plan.ethernets['eno1']).toMatchObject({
      match: { macaddress: STATIC_MAC },
      addresses: ['192.0.2.10/24'],
      routes: [{ to: '0.0.0.0/0', via: '192.0.2.1', metric: 100 }],
    });
  });

  it('leaves the DHCP NIC on dhcp4 without an address', () => {
    expect(plan.ethernets['eno2']).toMatchObject({ match: { macaddress: DHCP_MAC }, dhcp4: true });
    expect(plan.ethernets['eno2']).not.toHaveProperty('addresses');
  });

  it('is a per-NIC plan, not the all-interfaces wildcard', () => {
    expect(plan).not.toEqual(WILDCARD_DHCP);
    expect(plan.ethernets).not.toHaveProperty('all-interfaces');
  });
});

describe('planNetplan for a hub-path interface whose only address is DHCP-learned', () => {
  // The writer stores the NIC as an Interface row and no address, prefix or gateway.
  const plan = planNetplan(recordedContext([{ name: 'eno1', mac: STATIC_MAC, ips: [] }], false), 'live');

  it('still renders the interface, by MAC, with dhcp4 and no static address or route', () => {
    expect(plan.ethernets['eno1']).toMatchObject({ match: { macaddress: STATIC_MAC }, dhcp4: true });
    expect(plan.ethernets['eno1']).not.toHaveProperty('addresses');
    expect(plan.ethernets['eno1']).not.toHaveProperty('routes');
  });

  it('is not the all-interfaces wildcard', () => {
    expect(plan).not.toEqual(WILDCARD_DHCP);
  });
});

interface RecordedRow {
  id: string;
  name: string;
  mac: string | null;
  type: InterfaceType | null;
  lagId?: string;
  parentId?: string;
  ips?: string[];
}

// The rows a bond or VLAN report leaves behind: the bond row has no MAC, members point at it, and the address sits on
// the first member under a prefix the writer annotated with the bond mode and, for a VLAN, a bridge-tagged VLAN.
function bondContext(rows: RecordedRow[], prefix: { cidr: string; vid: number | null }): DeviceContext {
  const base = recordedContext([]);
  const device = base.device as unknown as Record<string, unknown>;
  return {
    ...base,
    device: {
      ...device,
      interfaces: rows.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        enabled: true,
        markConnected: false,
        macAddress: row.mac,
        mtu: 1500,
        lagId: row.lagId ?? null,
        parent: row.parentId === undefined ? null : { id: row.parentId },
        ipAddresses: (row.ips ?? []).map((address) => ({ address, vrfId: null })),
      })),
    },
    ipam: {
      prefixes: [
        {
          id: 'p1',
          prefix: prefix.cidr,
          vrfId: null,
          vlan: prefix.vid === null ? null : { vid: prefix.vid, tagBridges: true, tagServers: false },
          bondParameters: { mode: '802.3ad' },
          prefixRole: null,
          gateways: [],
        },
      ],
      vrfPrefixes: [],
      l3RouteIps: [],
    },
  } as unknown as DeviceContext;
}

const MEMBERS: RecordedRow[] = [
  { id: 'm1', name: 'eno1', mac: '02:00:00:00:00:11', type: null, lagId: 'bond', ips: [] },
  { id: 'm2', name: 'eno2', mac: '02:00:00:00:00:12', type: null, lagId: 'bond' },
];

describe('planNetplan over a recorded bond host', () => {
  const [first, second] = MEMBERS as [RecordedRow, RecordedRow];
  const plan = planNetplan(
    bondContext(
      [{ id: 'bond', name: 'bond0', mac: null, type: InterfaceType.BOND }, { ...first, ips: ['192.0.2.4/24'] }, second],
      { cidr: '192.0.2.0/24', vid: null },
    ),
    'live',
  );

  it('renders one bond over both members with the address and the recorded mode', () => {
    expect(plan.bonds?.['bond0']).toMatchObject({
      interfaces: ['eno1', 'eno2'],
      addresses: ['192.0.2.4/24'],
      parameters: { mode: '802.3ad' },
    });
  });

  it('keeps the members out of the plain ethernet addressing', () => {
    expect(plan.ethernets['eno1']).not.toHaveProperty('addresses');
    expect(plan.ethernets['eno2']).not.toHaveProperty('addresses');
  });
});

describe('planNetplan over a recorded VLAN-on-bond host', () => {
  const [first, second] = MEMBERS as [RecordedRow, RecordedRow];
  const plan = planNetplan(
    bondContext(
      [
        { id: 'bond', name: 'bond0', mac: null, type: InterfaceType.BOND },
        { ...first, ips: ['198.51.100.4/24'] },
        second,
        { id: 'v1', name: 'bond0.121', mac: null, type: InterfaceType.VIRTUAL, parentId: 'bond' },
      ],
      { cidr: '198.51.100.0/24', vid: 121 },
    ),
    'live',
  );

  it('renders the bond and bond0.121 carrying the address', () => {
    expect(Object.keys(plan.bonds ?? {})).toEqual(['bond0']);
    expect(plan.vlans?.['bond0.121']).toMatchObject({ id: 121, link: 'bond0', addresses: ['198.51.100.4/24'] });
  });
});

describe('planNetplan over a recorded VLAN-on-physical host', () => {
  const context = bondContext(
    [
      { id: 'e1', name: 'eno1', mac: '02:00:00:00:00:21', type: null, ips: ['198.51.100.4/24'] },
      { id: 'v1', name: 'eno1.121', mac: null, type: InterfaceType.VIRTUAL, parentId: 'e1' },
    ],
    { cidr: '198.51.100.0/24', vid: 121 },
  );
  // The writer sets bond parameters only for a bond, so a plain VLAN's prefix carries none.
  (context.ipam.prefixes[0] as unknown as { bondParameters: unknown }).bondParameters = null;
  const plan = planNetplan(context, 'live');

  it('renders eno1.121 on eno1 carrying the address, the name the writer expects', () => {
    expect(plan.vlans?.['eno1.121']).toMatchObject({ id: 121, link: 'eno1', addresses: ['198.51.100.4/24'] });
  });

  it('keeps the address off the untagged physical NIC', () => {
    expect(plan.ethernets['eno1']).not.toHaveProperty('addresses');
    expect(plan.bonds ?? {}).toEqual({});
  });
});
