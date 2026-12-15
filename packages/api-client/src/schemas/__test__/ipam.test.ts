import { IpxeBuildTarget } from '@repo/database/enums';
import { describe, expect, it } from 'vitest';
import {
  CreateIpAddressRequestSchema,
  CreatePrefixRequestSchema,
  CreateVlanRequestSchema,
  DhcpReservationSchema,
  IpAddressDetailSchema,
  IpAddressListQuerySchema,
  IpAddressReadSchema,
  IpAddressSchema,
  MAX_DHCP_DNS_SERVERS,
  PrefixBootReadinessFindingSchema,
  PrefixBootReadinessQuerySchema,
  PrefixBootReadinessSchema,
  PrefixDetailSchema,
  PrefixDhcpServingSchema,
  PrefixListQuerySchema,
  PrefixListResponseSchema,
  PrefixSchema,
  PrefixTreeQuerySchema,
  PrefixVrrpBindingSchema,
  UpdateIpAddressRequestSchema,
  UpdatePrefixRequestSchema,
  UpdateVlanRequestSchema,
  VlanSchema,
  vlanDescriptionInputSchema,
  VrrpBindingSchema,
  VrrpBindingsSchema,
} from '../ipam';

const ZCTRL_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ZCTRL_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

describe('VrrpBindingSchema.iface', () => {
  it('accepts a 15-char iface (Linux IFNAMSIZ-1)', () => {
    expect(VrrpBindingSchema.safeParse({ bridgeId: ZCTRL_A, iface: 'a'.repeat(15) }).success).toBe(true);
  });

  it('rejects a 16-char iface', () => {
    expect(VrrpBindingSchema.safeParse({ bridgeId: ZCTRL_A, iface: 'a'.repeat(16) }).success).toBe(false);
  });

  it('rejects an empty iface', () => {
    expect(VrrpBindingSchema.safeParse({ bridgeId: ZCTRL_A, iface: '' }).success).toBe(false);
  });
});

describe('VrrpBindingsSchema', () => {
  it('accepts distinct zctrls', () => {
    const result = VrrpBindingsSchema.safeParse([
      { bridgeId: ZCTRL_A, iface: 'eth0' },
      { bridgeId: ZCTRL_B, iface: 'eth1' },
    ]);
    expect(result.success).toBe(true);
  });

  it('rejects a repeated bridgeId with a clear message', () => {
    const result = VrrpBindingsSchema.safeParse([
      { bridgeId: ZCTRL_A, iface: 'eth0' },
      { bridgeId: ZCTRL_A, iface: 'eth1' },
    ]);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message)).toContain('Duplicate zone controller in VRRP bindings');
      expect(result.error.issues[0]?.path).toEqual([1, 'bridgeId']);
    }
  });

  it('accepts an empty binding list', () => {
    expect(VrrpBindingsSchema.safeParse([]).success).toBe(true);
  });
});

describe('PrefixVrrpBindingSchema', () => {
  const binding = { bridgeId: ZCTRL_A, iface: 'eth0', bridge: { id: ZCTRL_A, name: 'zctrl-a' } };

  it('accepts a binding with its zctrl summary', () => {
    expect(PrefixVrrpBindingSchema.safeParse(binding).success).toBe(true);
  });

  it('rejects a binding without its zctrl', () => {
    const { bridge: _bridge, ...withoutZctrl } = binding;
    expect(PrefixVrrpBindingSchema.safeParse(withoutZctrl).success).toBe(false);
  });

  it('rejects a malformed zctrl summary', () => {
    expect(
      PrefixVrrpBindingSchema.safeParse({ ...binding, bridge: { id: 'not-a-uuid', name: 'zctrl-a' } }).success,
    ).toBe(false);
  });
});

describe('IpAddress schemas — interfaceId semantics', () => {
  const UUID = '11111111-1111-4111-8111-111111111111';
  const baseIp = {
    id: UUID,
    address: '10.0.0.5/24',
    status: 'ACTIVE',
    dnsName: null,
    organizationId: UUID,
    vrfId: null,
    natInsideId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };

  it('IpAddressSchema.interfaceId is required-nullable (null or uuid parse; absent/malformed fails)', () => {
    expect(IpAddressSchema.safeParse({ ...baseIp, interfaceId: null }).success).toBe(true);
    expect(IpAddressSchema.safeParse({ ...baseIp, interfaceId: UUID }).success).toBe(true);
    expect(IpAddressSchema.safeParse(baseIp).success).toBe(false);
    expect(IpAddressSchema.safeParse({ ...baseIp, interfaceId: 'not-a-uuid' }).success).toBe(false);
  });

  it('CreateIpAddressRequestSchema.interfaceId is optional but NOT nullable', () => {
    expect(CreateIpAddressRequestSchema.safeParse({ address: '10.0.0.5' }).success).toBe(true);
    expect(CreateIpAddressRequestSchema.safeParse({ address: '10.0.0.5', interfaceId: UUID }).success).toBe(true);
    expect(CreateIpAddressRequestSchema.safeParse({ address: '10.0.0.5', interfaceId: null }).success).toBe(false);
  });

  it('UpdateIpAddressRequestSchema.interfaceId is nullable + optional (absent=no-op, null=clear, uuid=assign)', () => {
    expect(UpdateIpAddressRequestSchema.safeParse({}).success).toBe(true);
    expect(UpdateIpAddressRequestSchema.safeParse({ interfaceId: null }).success).toBe(true);
    expect(UpdateIpAddressRequestSchema.safeParse({ interfaceId: UUID }).success).toBe(true);
  });
});

describe('IpAddress read shapes', () => {
  const UUID = '11111111-1111-4111-8111-111111111111';
  const read = {
    id: UUID,
    address: '10.100.0.10/16',
    status: 'ACTIVE',
    dnsName: null,
    organizationId: UUID,
    vrfId: UUID,
    interfaceId: UUID,
    natInsideId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    vrf: { id: UUID, name: 'phx-1' },
    organization: { id: UUID, name: 'Hydra' },
    interface: {
      id: UUID,
      name: 'eth0',
      device: { id: UUID, name: 'gpu-01', role: 'Server', zone: { id: UUID, name: 'phx-1' }, rack: null },
    },
    natInside: null,
    natOutside: [],
    parentPrefix: { id: UUID, prefix: '10.100.0.0/16' },
    tags: [],
  };

  it('accepts an assigned address with its device placement', () => {
    expect(IpAddressReadSchema.safeParse(read).success).toBe(true);
  });

  it('rejects an interface without its device', () => {
    expect(IpAddressReadSchema.safeParse({ ...read, interface: { id: UUID, name: 'eth0' } }).success).toBe(false);
  });

  it('accepts the detail references', () => {
    const detail = {
      ...read,
      parentPrefixes: [{ id: UUID, prefix: '10.100.0.0/16', status: 'CONTAINER', zone: null }],
      primaryForDevices: [{ device: { id: UUID, name: 'gpu-01', role: 'Server' }, slots: ['primaryIp4'] }],
      deployments: [
        {
          id: UUID,
          nickname: '',
          side: 'public',
          customer: { id: UUID, name: 'Acme' },
          server: { id: UUID, name: 'gpu-01', role: 'Server' },
          startDate: new Date(),
          endDate: null,
        },
      ],
    };
    expect(IpAddressDetailSchema.safeParse(detail).success).toBe(true);
    expect(
      IpAddressDetailSchema.safeParse({
        ...detail,
        primaryForDevices: [{ ...detail.primaryForDevices[0], slots: ['ipmi'] }],
      }).success,
    ).toBe(false);
  });

  it('accepts the device, zone, interface, nat and tag filters', () => {
    const query = IpAddressListQuerySchema.parse({
      zoneId: UUID,
      deviceId: UUID,
      interfaceId: UUID,
      natInsideId: UUID,
      tagId: UUID,
    });
    expect(query.tagId).toEqual([UUID]);
  });
});

describe('DhcpReservationSchema', () => {
  const UUID = '11111111-1111-4111-8111-111111111111';
  const valid = {
    mac: 'aa:bb:cc:dd:ee:01',
    ip: '10.0.1.50',
    hostname: 'gpu-1',
    ipxeBuildTarget: 'SNP',
    deviceId: UUID,
    interfaceId: UUID,
  };

  it('accepts a well-formed reservation', () => {
    expect(DhcpReservationSchema.safeParse(valid).success).toBe(true);
  });

  it('accepts a null hostname and null ipxeBuildTarget (inherit prefix/system default)', () => {
    expect(DhcpReservationSchema.safeParse({ ...valid, hostname: null, ipxeBuildTarget: null }).success).toBe(true);
  });

  it('rejects a non-colon-hex MAC', () => {
    expect(DhcpReservationSchema.safeParse({ ...valid, mac: 'NOT-A-MAC' }).success).toBe(false);
  });

  it('rejects a non-IPv4 ip', () => {
    expect(DhcpReservationSchema.safeParse({ ...valid, ip: 'nope' }).success).toBe(false);
  });

  it('rejects an invalid ipxeBuildTarget value', () => {
    expect(DhcpReservationSchema.safeParse({ ...valid, ipxeBuildTarget: 'BOGUS' }).success).toBe(false);
  });

  it('accepts every ipxeBuildTarget the canonical schema defines', () => {
    for (const ipxeBuildTarget of Object.values(IpxeBuildTarget)) {
      expect(DhcpReservationSchema.safeParse({ ...valid, ipxeBuildTarget }).success).toBe(true);
    }
  });

  it('rejects a MAC that is not exactly 6 octets', () => {
    expect(DhcpReservationSchema.safeParse({ ...valid, mac: 'aa:bb:cc:dd:ee' }).success).toBe(false);
    expect(DhcpReservationSchema.safeParse({ ...valid, mac: 'aa:bb:cc:dd:ee:ff:00' }).success).toBe(false);
  });

  it('accepts a display device-name hostname (spaces/uppercase) and degrades an over-long one to null', () => {
    expect(DhcpReservationSchema.safeParse({ ...valid, hostname: 'GPU Server 1' }).success).toBe(true);
    const over = DhcpReservationSchema.safeParse({ ...valid, hostname: 'x'.repeat(300) });
    expect(over.success && over.data.hostname).toBeNull();
  });

  it('requires deviceId and interfaceId (the link-to-manage handles)', () => {
    const { deviceId: _d, ...noDevice } = valid;
    const { interfaceId: _i, ...noIface } = valid;
    expect(DhcpReservationSchema.safeParse(noDevice).success).toBe(false);
    expect(DhcpReservationSchema.safeParse(noIface).success).toBe(false);
  });

  it('rejects a non-UUID deviceId or interfaceId', () => {
    expect(DhcpReservationSchema.safeParse({ ...valid, deviceId: 'not-a-uuid' }).success).toBe(false);
    expect(DhcpReservationSchema.safeParse({ ...valid, interfaceId: '123' }).success).toBe(false);
  });
});

describe('PrefixDhcpServingSchema', () => {
  it('accepts a VIP-derived serving (single address as nextServer + dnsServers)', () => {
    const result = PrefixDhcpServingSchema.safeParse({
      nextServer: '10.0.1.1',
      dnsServers: ['10.0.1.1'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts multiple zctrl DNS servers', () => {
    const result = PrefixDhcpServingSchema.safeParse({
      nextServer: '10.0.1.10',
      dnsServers: ['10.0.1.10', '10.0.1.11'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts null nextServer with empty dnsServers (no serving address)', () => {
    const result = PrefixDhcpServingSchema.safeParse({
      nextServer: null,
      dnsServers: [],
    });
    expect(result.success).toBe(true);
  });

  it('rejects a non-IPv4 nextServer', () => {
    expect(PrefixDhcpServingSchema.safeParse({ nextServer: 'not-an-ip', dnsServers: [] }).success).toBe(false);
  });

  it('rejects a non-IPv4 entry in dnsServers', () => {
    expect(PrefixDhcpServingSchema.safeParse({ nextServer: '10.0.1.1', dnsServers: ['10.0.1.1', 'bad'] }).success).toBe(
      false,
    );
  });

  it('rejects a missing nextServer field', () => {
    expect(PrefixDhcpServingSchema.safeParse({ dnsServers: [] }).success).toBe(false);
  });

  it('rejects a missing dnsServers field', () => {
    expect(PrefixDhcpServingSchema.safeParse({ nextServer: null }).success).toBe(false);
  });

  it('rejects an IPv4 with leading zeros (octal-ambiguous) in either field', () => {
    expect(PrefixDhcpServingSchema.safeParse({ nextServer: '010.0.0.1', dnsServers: [] }).success).toBe(false);
    expect(PrefixDhcpServingSchema.safeParse({ nextServer: null, dnsServers: ['010.0.0.1'] }).success).toBe(false);
  });

  it('accepts exactly MAX_DHCP_DNS_SERVERS dnsServers (the boundary) and rejects one more', () => {
    const gen = (n: number) => Array.from({ length: n }, (_, i) => `10.0.${Math.floor(i / 254)}.${(i % 254) + 1}`);
    expect(
      PrefixDhcpServingSchema.safeParse({ nextServer: '10.0.0.1', dnsServers: gen(MAX_DHCP_DNS_SERVERS) }).success,
    ).toBe(true);
    expect(
      PrefixDhcpServingSchema.safeParse({ nextServer: '10.0.0.1', dnsServers: gen(MAX_DHCP_DNS_SERVERS + 1) }).success,
    ).toBe(false);
  });
});

describe('PrefixBootReadinessFindingSchema', () => {
  const valid = { code: 'PXE-102', severity: 'error', message: 'dhcpMode is OFF; set it to SERVER or PROXY.' };

  it('accepts a well-formed finding', () => {
    expect(PrefixBootReadinessFindingSchema.safeParse(valid).success).toBe(true);
  });

  it('accepts two- and three-digit registered codes', () => {
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: 'PXE-01' }).success).toBe(true);
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: 'PXE-106' }).success).toBe(true);
  });

  it('rejects a well-formed code the registry does not name', () => {
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: 'PXE-10' }).success).toBe(false);
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: 'PXE-99' }).success).toBe(false);
  });

  it('rejects one- and four-digit codes', () => {
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: 'PXE-1' }).success).toBe(false);
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: 'PXE-1000' }).success).toBe(false);
  });

  it('rejects a code outside the PXE vocabulary (other prefix, lowercase, or a bare number)', () => {
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: 'DHCP-102' }).success).toBe(false);
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: 'pxe-102' }).success).toBe(false);
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, code: '102' }).success).toBe(false);
  });

  it('accepts every severity the registry defines', () => {
    for (const severity of ['error', 'warn', 'info']) {
      expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, severity }).success).toBe(true);
    }
  });

  it('rejects a severity outside the registry', () => {
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, severity: 'fatal' }).success).toBe(false);
  });

  it('rejects an empty message', () => {
    expect(PrefixBootReadinessFindingSchema.safeParse({ ...valid, message: '' }).success).toBe(false);
  });
});

describe('PrefixBootReadinessQuerySchema', () => {
  const valid = { mac: 'aa:bb:cc:dd:ee:ff', bmcAddress: '10.0.2.15' };

  it('accepts a canonical MAC with a BMC address', () => {
    expect(PrefixBootReadinessQuerySchema.safeParse(valid).success).toBe(true);
  });

  it('accepts a canonical MAC alone (the identity check is optional)', () => {
    expect(PrefixBootReadinessQuerySchema.safeParse({ mac: valid.mac }).success).toBe(true);
  });

  it('requires mac', () => {
    expect(PrefixBootReadinessQuerySchema.safeParse({ bmcAddress: valid.bmcAddress }).success).toBe(false);
  });

  it('rejects a non-canonical MAC (uppercase, hyphen-separated, or not 6 octets)', () => {
    expect(PrefixBootReadinessQuerySchema.safeParse({ ...valid, mac: 'AA:BB:CC:DD:EE:FF' }).success).toBe(false);
    expect(PrefixBootReadinessQuerySchema.safeParse({ ...valid, mac: 'aa-bb-cc-dd-ee-ff' }).success).toBe(false);
    expect(PrefixBootReadinessQuerySchema.safeParse({ ...valid, mac: 'aa:bb:cc:dd:ee' }).success).toBe(false);
    expect(PrefixBootReadinessQuerySchema.safeParse({ ...valid, mac: 'aa:bb:cc:dd:ee:ff:00' }).success).toBe(false);
  });

  it('rejects a bmcAddress that is not a strict IPv4 address', () => {
    expect(PrefixBootReadinessQuerySchema.safeParse({ ...valid, bmcAddress: 'not-an-ip' }).success).toBe(false);
    expect(PrefixBootReadinessQuerySchema.safeParse({ ...valid, bmcAddress: '10.0.2.256' }).success).toBe(false);
    expect(PrefixBootReadinessQuerySchema.safeParse({ ...valid, bmcAddress: '010.0.2.15' }).success).toBe(false);
    expect(PrefixBootReadinessQuerySchema.safeParse({ ...valid, bmcAddress: '::1' }).success).toBe(false);
  });
});

describe('PrefixBootReadinessSchema', () => {
  const report = {
    findings: [
      { code: 'PXE-102', severity: 'error', message: 'dhcpMode is OFF; set it to SERVER or PROXY.' },
      { code: 'PXE-104', severity: 'error', message: 'No bootfile is set; pick an iPXE build target.' },
      { code: 'PXE-106', severity: 'error', message: 'PXE MAC and BMC address belong to different devices.' },
    ],
  };

  it('parses a full report and preserves the findings as given', () => {
    const result = PrefixBootReadinessSchema.safeParse(report);

    expect(result.success && result.data).toEqual(report);
  });

  it('accepts an empty findings list (nothing in hub data blocks the boot)', () => {
    expect(PrefixBootReadinessSchema.safeParse({ findings: [] }).success).toBe(true);
  });

  it('rejects a report carrying a malformed finding', () => {
    const malformed = { findings: [{ ...report.findings[0], code: 'PXE-1' }] };

    expect(PrefixBootReadinessSchema.safeParse(malformed).success).toBe(false);
  });

  it('rejects a missing findings field', () => {
    expect(PrefixBootReadinessSchema.safeParse({}).success).toBe(false);
  });
});

describe('Prefix schemas — netplan fields (prefixRoleId, bondParameters)', () => {
  const basePrefix = {
    id: '11111111-1111-1111-1111-111111111111',
    prefix: '10.0.0.0/24',
    status: 'ACTIVE',
    role: null,
    description: null,
    zoneId: null,
    organizationId: '22222222-2222-2222-2222-222222222222',
    vrfId: null,
    parentId: null,
    vlanId: null,
    gatewayIpId: null,
    vrrpVipId: null,
    associatedPrefixId: null,
    prefixRoleId: null,
    bondParameters: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletedAt: null,
  };

  it('PrefixSchema.prefixRoleId accepts null and a uuid, rejects a non-uuid', () => {
    expect(PrefixSchema.safeParse({ ...basePrefix, prefixRoleId: null }).success).toBe(true);
    expect(
      PrefixSchema.safeParse({ ...basePrefix, prefixRoleId: '33333333-3333-3333-3333-333333333333' }).success,
    ).toBe(true);
    expect(PrefixSchema.safeParse({ ...basePrefix, prefixRoleId: 'not-a-uuid' }).success).toBe(false);
  });

  it('PrefixSchema.bondParameters accepts null and a scalar record, rejects a string and nested-object values', () => {
    expect(PrefixSchema.safeParse({ ...basePrefix, bondParameters: null }).success).toBe(true);
    expect(
      PrefixSchema.safeParse({ ...basePrefix, bondParameters: { mode: 'active-backup', 'mii-monitor-interval': 100 } })
        .success,
    ).toBe(true);
    expect(PrefixSchema.safeParse({ ...basePrefix, bondParameters: 'nope' }).success).toBe(false);
    expect(PrefixSchema.safeParse({ ...basePrefix, bondParameters: { mode: { nested: true } } }).success).toBe(false);
  });

  it('bondParameters rejects a key that could inject netplan YAML (newline / structural chars)', () => {
    expect(
      PrefixSchema.safeParse({ ...basePrefix, bondParameters: { 'mode: x\n        injected': 'y' } }).success,
    ).toBe(false);
  });

  it('CreatePrefixRequestSchema accepts omitted netplan fields (backward compat) and rejects a non-uuid prefixRoleId', () => {
    expect(CreatePrefixRequestSchema.safeParse({ prefix: '10.0.0.0/24' }).success).toBe(true);
    expect(CreatePrefixRequestSchema.safeParse({ prefix: '10.0.0.0/24', prefixRoleId: 'nope' }).success).toBe(false);
  });

  it('UpdatePrefixRequestSchema: prefixRoleId null (clear) and omitted (no-op) both parse', () => {
    expect(UpdatePrefixRequestSchema.safeParse({ prefixRoleId: null }).success).toBe(true);
    expect(UpdatePrefixRequestSchema.safeParse({}).success).toBe(true);
  });
});

describe('PrefixListQuerySchema', () => {
  const ZONE = '11111111-1111-4111-8111-111111111111';

  it('defaults to the first page', () => {
    expect(PrefixListQuerySchema.parse({})).toEqual({ page: 1 });
  });

  it('accepts a zone id or the literal null for zone-less prefixes', () => {
    expect(PrefixListQuerySchema.parse({ zoneId: ZONE }).zoneId).toBe(ZONE);
    expect(PrefixListQuerySchema.parse({ zoneId: 'null' }).zoneId).toBe('null');
    expect(PrefixListQuerySchema.safeParse({ zoneId: 'zone-a' }).success).toBe(false);
  });

  it('accepts only an ip address for contains', () => {
    expect(PrefixListQuerySchema.parse({ contains: '10.0.0.5' }).contains).toBe('10.0.0.5');
    expect(PrefixListQuerySchema.safeParse({ contains: '10.0.0.0/24' }).success).toBe(false);
  });

  it('accepts an optional uuid prefix role filter', () => {
    expect(PrefixListQuerySchema.parse({ prefixRoleId: ZONE }).prefixRoleId).toBe(ZONE);
    expect(PrefixListQuerySchema.parse({}).prefixRoleId).toBeUndefined();
    expect(PrefixListQuerySchema.safeParse({ prefixRoleId: 'role-a' }).success).toBe(false);
  });

  it('accepts a uuid child-of filter and a tag filter', () => {
    expect(PrefixListQuerySchema.parse({ withinPrefixId: ZONE, tagId: ZONE })).toMatchObject({
      withinPrefixId: ZONE,
      tagId: [ZONE],
    });
    expect(PrefixListQuerySchema.safeParse({ withinPrefixId: 'prefix-a' }).success).toBe(false);
  });

  it('coerces page and pageSize from query strings and caps the page size', () => {
    expect(PrefixListQuerySchema.parse({ page: '2', pageSize: '25' })).toMatchObject({ page: 2, pageSize: 25 });
    expect(PrefixListQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false);
  });
});

describe('PrefixListResponseSchema', () => {
  it('requires the data and meta envelope', () => {
    expect(PrefixListResponseSchema.safeParse([]).success).toBe(false);
    expect(
      PrefixListResponseSchema.safeParse({
        data: [],
        meta: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 },
      }).success,
    ).toBe(true);
  });
});

describe('PrefixDetailSchema', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const detail = {
    id: ID,
    prefix: '10.0.1.0/24',
    status: 'ACTIVE',
    role: null,
    description: null,
    zoneId: ID,
    organizationId: ID,
    vrfId: null,
    parentId: null,
    vlanId: null,
    gatewayIpId: null,
    vrrpVipId: null,
    associatedPrefixId: null,
    prefixRoleId: null,
    bondParameters: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletedAt: null,
    vrf: null,
    zone: { id: ID, name: 'phx-1' },
    vlan: null,
    prefixRole: null,
    parent: { id: ID, prefix: '10.0.0.0/16' },
    associatedPrefix: null,
    gatewayIp: null,
    vrrpVip: null,
    utilization: { used: 3, size: '254', percent: 1.18 },
    childCount: 2,
    ipRangeCount: 1,
    tags: [],
  };

  it('parses nested summaries and utilization', () => {
    expect(PrefixDetailSchema.parse(detail).parent).toEqual({ id: ID, prefix: '10.0.0.0/16' });
  });

  it('rejects a read without utilization', () => {
    const { utilization: _omit, ...withoutUtilization } = detail;
    expect(PrefixDetailSchema.safeParse(withoutUtilization).success).toBe(false);
  });
});

describe('Vlan schemas — netplan tag flags', () => {
  const VLAN_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const vlan = {
    id: VLAN_ID,
    name: 'servers',
    vid: 300,
    description: null,
    status: 'ACTIVE',
    role: null,
    tagServers: false,
    tagBridges: true,
    organizationId: VLAN_ID,
    vrfId: null,
    vrf: null,
    zoneId: null,
    zone: null,
    vlanGroupId: null,
    vlanGroup: null,
    prefixCount: 0,
    tags: [],
    createdAt: '2026-11-04T00:00:00.000Z',
    updatedAt: '2026-11-04T00:00:00.000Z',
    deletedAt: null,
  };

  it('parses a read carrying both flags', () => {
    expect(VlanSchema.parse(vlan)).toMatchObject({ tagServers: false, tagBridges: true });
  });

  it.each(['tagServers', 'tagBridges'] as const)('rejects a read without %s', (flag) => {
    const { [flag]: _omit, ...withoutFlag } = vlan;
    expect(VlanSchema.safeParse(withoutFlag).success).toBe(false);
  });

  it('forwards the flags on create and update', () => {
    expect(CreateVlanRequestSchema.parse({ name: 'servers', vid: 300, tagServers: false })).toMatchObject({
      tagServers: false,
    });
    expect(UpdateVlanRequestSchema.parse({ tagBridges: false })).toEqual({ tagBridges: false });
  });
});

describe('VLAN description', () => {
  const base = { name: 'servers', vid: 300 };
  const htmlPayload = '<img src=x onerror=window.__a05fired=1>';
  const shortMarker = 'a05-key-<b>x</b>';

  const createMessages = (description: string) => {
    const result = CreateVlanRequestSchema.safeParse({ ...base, description });
    return result.success ? [] : result.error.issues.map((issue) => issue.message);
  };

  it('parses a plain description', () => {
    expect(CreateVlanRequestSchema.parse({ ...base, description: '  customer traffic  ' }).description).toBe(
      'customer traffic',
    );
  });

  it('rejects an html payload on create', () => {
    expect(createMessages(htmlPayload)).toEqual(['VLAN description contains characters that are not allowed: < >']);
  });

  it('rejects a short html marker on create and update', () => {
    expect(createMessages(shortMarker)).toEqual(['VLAN description contains characters that are not allowed: < > /']);
    const update = UpdateVlanRequestSchema.safeParse({ description: shortMarker });
    expect(update.success).toBe(false);
    expect(update.error?.issues.map((issue) => issue.message)).toEqual([
      'VLAN description contains characters that are not allowed: < > /',
    ]);
  });

  it.each([
    ['an html entity', 'rack &amp; row', '&amp;'],
    ['a bidi control', 'rack \u202Erow', 'U+202E'],
  ])('rejects %s', (_label, description, token) => {
    expect(createMessages(description)).toEqual([
      `VLAN description contains characters that are not allowed: ${token}`,
    ]);
  });

  it('keeps null and omitted descriptions', () => {
    expect(UpdateVlanRequestSchema.parse({}).description).toBeUndefined();
    expect(UpdateVlanRequestSchema.parse({ description: null }).description).toBeNull();
  });

  it('accepts an unchanged stored legacy description and rejects a changed one', () => {
    const legacy = 'rack 3/row';
    expect(vlanDescriptionInputSchema(legacy).parse(legacy)).toBe(legacy);
    expect(vlanDescriptionInputSchema(`  ${legacy}  `).parse(`  ${legacy}  `)).toBe(legacy);
    expect(vlanDescriptionInputSchema(legacy).safeParse('rack 3/row extra').success).toBe(false);
    expect(vlanDescriptionInputSchema(null).safeParse(legacy).success).toBe(false);
    expect(vlanDescriptionInputSchema('   ').safeParse(legacy).success).toBe(false);
    expect(vlanDescriptionInputSchema('   ').parse('   ')).toBe('');
  });

  it('accepts an edit body that omits a legacy description and rejects one that resends it', () => {
    const editBody = {
      name: 'servers',
      vid: 300,
      status: 'ACTIVE' as const,
      role: null,
      vrfId: null,
      zoneId: null,
      vlanGroupId: null,
      tagServers: true,
      tagBridges: true,
    };
    expect(UpdateVlanRequestSchema.safeParse(editBody).success).toBe(true);
    expect(UpdateVlanRequestSchema.safeParse({ ...editBody, description: 'rack 3/row' }).success).toBe(false);
    expect(UpdateVlanRequestSchema.safeParse({ ...editBody, description: 'customer traffic' }).success).toBe(true);
  });
});

describe('IpAddressListQuerySchema.prefixId', () => {
  it('accepts only a uuid', () => {
    const ID = '11111111-1111-4111-8111-111111111111';
    expect(IpAddressListQuerySchema.parse({ prefixId: ID }).prefixId).toBe(ID);
    expect(IpAddressListQuerySchema.safeParse({ prefixId: 'prefix-a' }).success).toBe(false);
  });
});

describe('PrefixTreeQuerySchema', () => {
  const VRF = '11111111-1111-1111-1111-111111111111';

  it.each([{ vrfId: VRF }, { zoneId: VRF }, { rootId: VRF }])('accepts a single scope %o', (query) => {
    expect(PrefixTreeQuerySchema.safeParse(query).success).toBe(true);
  });

  it('rejects a query without a scope', () => {
    const result = PrefixTreeQuerySchema.safeParse({});

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('Pass vrfId, zoneId or rootId');
  });

  it('defaults the depth to 3 and coerces a string depth', () => {
    expect(PrefixTreeQuerySchema.parse({ vrfId: VRF }).depth).toBe(3);
    expect(PrefixTreeQuerySchema.parse({ vrfId: VRF, depth: '5' }).depth).toBe(5);
  });

  it.each([0, 7])('rejects depth %i', (depth) => {
    expect(PrefixTreeQuerySchema.safeParse({ vrfId: VRF, depth }).success).toBe(false);
  });
});
