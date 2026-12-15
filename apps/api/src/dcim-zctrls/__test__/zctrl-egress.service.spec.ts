import { ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { mergeEgressRows, type ZctrlEgressRow, ZctrlEgressService } from '../zctrl-egress.service';

function row(changes: Partial<ZctrlEgressRow>): ZctrlEgressRow {
  return {
    cidr: '63.97.218.10/32',
    kind: 'wan',
    zoneId: 'zone-aaaaa-0f877',
    zoneName: 'Verizon Richardson',
    zoneUuidSuffix: '0f877',
    deviceName: 'bridge-a',
    ...changes,
  };
}

async function makeService(options: { permission?: boolean; rows?: ZctrlEgressRow[] } = {}) {
  const context = {
    requireInstanceOperator: vi.fn(),
    requirePermission: vi.fn(() => {
      if (options.permission === false) throw new ForbiddenException('requires zctrl-egress:read');
    }),
  };
  const prisma = { $queryRaw: vi.fn().mockResolvedValue(options.rows ?? []) };
  const moduleRef = await Test.createTestingModule({
    providers: [
      ZctrlEgressService,
      { provide: ContextService, useValue: context },
      { provide: PrismaClient, useValue: prisma },
    ],
  }).compile();
  return { service: moduleRef.get(ZctrlEgressService), context, prisma };
}

describe('ZctrlEgressService.getEgressNetworks', () => {
  it('gates on the permission alone, not on the instance operator flag', async () => {
    const { service, context } = await makeService();

    await service.getEgressNetworks();

    expect(context.requireInstanceOperator).not.toHaveBeenCalled();
    expect(context.requirePermission).toHaveBeenCalledWith('zctrl-egress', 'read');
  });

  it('refuses a caller without zctrl-egress:read before the read', async () => {
    const { service, prisma, context } = await makeService({ permission: false });

    await expect(service.getEgressNetworks()).rejects.toBeInstanceOf(ForbiddenException);
    expect(context.requirePermission).toHaveBeenCalledWith('zctrl-egress', 'read');
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns the merged networks of the rows of every organization', async () => {
    const { service } = await makeService({
      rows: [
        row({ cidr: '198.51.200.7/32', zoneId: 'zone-org-2-b0001', zoneUuidSuffix: 'b0001', zoneName: 'Two' }),
        row({ cidr: '63.97.218.0/24', kind: 'nat-prefix', deviceName: null }),
      ],
    });

    await expect(service.getEgressNetworks()).resolves.toEqual({
      networks: [
        {
          cidr: '63.97.218.0/24',
          kind: 'nat-prefix',
          zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
          devices: [],
        },
        { cidr: '198.51.200.7/32', kind: 'wan', zone: { uuidSuffix: 'b0001', name: 'Two' }, devices: ['bridge-a'] },
      ],
    });
  });
});

describe('mergeEgressRows', () => {
  it.each([
    '10.1.2.3/32',
    '172.16.0.0/24',
    '192.168.1.1/32',
    '100.64.0.1/32',
    '127.0.0.1/32',
    '169.254.1.1/32',
    '192.0.2.0/24',
    '198.18.0.1/32',
    '203.0.113.9/32',
    '224.0.0.1/32',
    '0.0.0.0/0',
  ])('drops the non-public network %s', (cidr) => {
    expect(mergeEgressRows([row({ cidr })])).toEqual([]);
  });

  it('drops a value that is not an IPv4 network', () => {
    expect(mergeEgressRows([row({ cidr: '2001:db8::1/128' }), row({ cidr: 'not-a-cidr' })])).toEqual([]);
  });

  it('merges the rows of one CIDR and unites their devices', () => {
    expect(
      mergeEgressRows([
        row({ deviceName: 'bridge-b' }),
        row({ deviceName: 'bridge-a' }),
        row({ deviceName: 'bridge-b' }),
        row({ kind: 'public-interface', deviceName: 'bridge-c' }),
      ]),
    ).toEqual([
      {
        cidr: '63.97.218.10/32',
        kind: 'wan',
        zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
        devices: ['bridge-a', 'bridge-b', 'bridge-c'],
      },
    ]);
  });

  it('gives a CIDR that is both a NAT prefix and a host the kind nat-prefix and no devices', () => {
    expect(
      mergeEgressRows([
        row({ cidr: '63.97.218.10/32' }),
        row({ cidr: '63.97.218.10/32', kind: 'nat-prefix', deviceName: null }),
      ]),
    ).toEqual([
      {
        cidr: '63.97.218.10/32',
        kind: 'nat-prefix',
        zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
        devices: [],
      },
    ]);
  });

  it('takes the zone of the first row in zone order when two zones share a CIDR', () => {
    const [network] = mergeEgressRows([
      row({ zoneId: 'zone-z-ffff1', zoneUuidSuffix: 'ffff1', zoneName: 'Later' }),
      row({ zoneId: 'zone-a-00001', zoneUuidSuffix: '00001', zoneName: 'Earlier' }),
    ]);

    expect(network.zone).toEqual({ uuidSuffix: '00001', name: 'Earlier' });
  });

  it('takes the last five characters of the zone id when the zone has no stored suffix', () => {
    const [network] = mergeEgressRows([row({ zoneId: 'zone-id-ending-c0ffe', zoneUuidSuffix: null })]);

    expect(network.zone.uuidSuffix).toBe('c0ffe');
  });

  it('sorts by the numeric network address, then by the prefix length', () => {
    const cidrs = mergeEgressRows([
      row({ cidr: '100.0.0.1/32' }),
      row({ cidr: '9.9.9.9/32' }),
      row({ cidr: '63.97.218.0/24', kind: 'nat-prefix' }),
      row({ cidr: '63.97.218.0/32' }),
    ]).map((network) => network.cidr);

    expect(cidrs).toEqual(['9.9.9.9/32', '63.97.218.0/24', '63.97.218.0/32', '100.0.0.1/32']);
  });
});
