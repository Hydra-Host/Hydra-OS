// build() with and without orgAgnosticPrefixes: the firewall path scopes prefixes by zone containment and rejects a
// zoneless device, while the default (netplan) path keeps its supplier-org scope and still renders zoneless devices.
import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Prisma } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../prisma/prisma.client';
import { DeviceContextBuilder } from '../device-context.builder';

const DEVICE = {
  id: 'device-1',
  zoneId: 'zone-1',
  supplierId: 'org-1',
  zone: { id: 'zone-1', organizationId: 'org-zone-owner' },
  interfaces: [
    { id: 'if-1', ipAddresses: [{ id: 'ip-a', vrfId: null }] },
    { id: 'if-2', ipAddresses: [{ id: 'ip-b', vrfId: null }] },
  ],
};

function sqlText(sql: Prisma.Sql): string {
  return sql.strings.join('?');
}

describe('DeviceContextBuilder.build', () => {
  const prisma = {
    device: { findUnique: vi.fn() },
    prefix: { findMany: vi.fn() },
    gateway: { findMany: vi.fn() },
    vlan: { findMany: vi.fn() },
    vrf: { findMany: vi.fn() },
    tagAssignment: { findMany: vi.fn() },
    cableTermination: { findMany: vi.fn() },
    networkFactRow: { findMany: vi.fn() },
    $queryRaw: vi.fn<(sql: Prisma.Sql) => Promise<unknown[]>>(),
  };
  let builder: DeviceContextBuilder;

  beforeEach(async () => {
    vi.clearAllMocks();
    prisma.device.findUnique.mockResolvedValue(DEVICE);
    for (const model of [prisma.prefix, prisma.gateway, prisma.vlan, prisma.vrf, prisma.tagAssignment]) {
      model.findMany.mockResolvedValue([]);
    }
    prisma.cableTermination.findMany.mockResolvedValue([]);
    prisma.networkFactRow.findMany.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValue([]);
    const module = await Test.createTestingModule({
      providers: [DeviceContextBuilder, { provide: PrismaClient, useValue: prisma }],
    }).compile();
    builder = module.get(DeviceContextBuilder);
  });

  it('keeps the supplier-org IPAM scope when orgAgnosticPrefixes is not set', async () => {
    await builder.build('device-1');

    expect(prisma.prefix.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org-1' } }),
    );
    expect(prisma.gateway.findMany).toHaveBeenCalled();
    const sqls = prisma.$queryRaw.mock.calls.map(([sql]) => sqlText(sql));
    expect(sqls.some((text) => text.includes('p."zoneId"'))).toBe(false);
  });

  it('scopes l3-route IPs to the supplier org on the default path', async () => {
    await builder.build('device-1');

    const l3 = prisma.$queryRaw.mock.calls
      .map(([sql]) => sql)
      .find((sql) => sqlText(sql).includes("t.slug = 'l3-route'"));
    expect(sqlText(l3)).toContain('p."organizationId" = ?');
    expect(sqlText(l3)).toContain('ip."organizationId" = ?');
    expect(l3.values).toEqual(['org-1', 'org-1']);
  });

  it('lists the interfaces a network report recorded, for the firewall overlay rule', async () => {
    prisma.networkFactRow.findMany.mockResolvedValue([{ objectId: 'if-2' }]);

    const ctx = await builder.build('device-1', { orgAgnosticPrefixes: true });

    expect(ctx.networkFactInterfaceIds).toEqual(['if-2']);
    expect(prisma.networkFactRow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { deviceId: 'device-1', objectType: 'INTERFACE' } }),
    );
  });

  it('still renders a zoneless device on the default path', async () => {
    prisma.device.findUnique.mockResolvedValue({ ...DEVICE, zoneId: null, zone: null });

    await expect(builder.build('device-1')).resolves.toMatchObject({ device: { id: 'device-1' } });
  });

  it('resolves each IP to its most-specific zone prefix, with no org scope, when orgAgnosticPrefixes is set', async () => {
    prisma.$queryRaw.mockImplementation(async (sql) => {
      const text = sqlText(sql);
      if (text.includes('AS "ipId"'))
        return [{ ipId: 'ip-a', prefixId: 'p-1', prefix: '10.0.0.0/24', role: 'primary' }];
      if (text.includes('AS cidr')) return [{ id: 'p-1', cidr: '10.0.0.0/24' }];
      return [];
    });
    prisma.prefix.findMany.mockResolvedValue([{ id: 'p-1', prefixRole: { slug: 'primary' } }]);

    const ctx = await builder.build('device-1', { orgAgnosticPrefixes: true });

    const containment = prisma.$queryRaw.mock.calls
      .map(([sql]) => sql)
      .find((sql) => sqlText(sql).includes('AS "ipId"'));
    expect(sqlText(containment)).toContain('p."zoneId" = ?');
    expect(sqlText(containment)).not.toContain('organizationId');
    expect(sqlText(containment)).toContain('masklen(p.prefix) DESC');
    expect(containment.values).toEqual(['zone-1', 'ip-a', 'ip-b']);
    expect(prisma.prefix.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['p-1'] } } }));
    expect(prisma.gateway.findMany).not.toHaveBeenCalled();
    expect(ctx.prefixByIpId).toEqual({
      'ip-a': expect.objectContaining({ id: 'p-1', prefix: '10.0.0.0/24' }),
      'ip-b': null,
    });
    expect(ctx.ipam.gateways).toEqual([]);
  });

  it("adds the zone prefixes routed behind l3-route IPs on the device's attached prefixes", async () => {
    prisma.$queryRaw.mockImplementation(async (sql) => {
      const text = sqlText(sql);
      if (text.includes('AS "ipId"'))
        return [{ ipId: 'ip-a', prefixId: 'p-1', prefix: '10.0.0.0/24', role: 'primary' }];
      if (text.includes("t.slug = 'l3-route'"))
        return [{ id: 'ip-r', address: '10.0.0.9', routing_prefix: '192.0.2.0/24', containing_prefix_id: 'p-1' }];
      if (text.includes('prefix::text IN')) return [{ id: 'p-routed' }];
      return [];
    });

    const ctx = await builder.build('device-1', { orgAgnosticPrefixes: true });

    const sqls = prisma.$queryRaw.mock.calls.map(([sql]) => sql);
    const l3 = sqls.find((sql) => sqlText(sql).includes("t.slug = 'l3-route'"));
    expect(sqlText(l3)).toContain('p."zoneId" = ? AND p.id IN (?)');
    expect(sqlText(l3)).not.toContain('organizationId');
    expect(l3.values).toEqual(['zone-1', 'p-1']);
    const routed = sqls.find((sql) => sqlText(sql).includes('prefix::text IN'));
    expect(routed.values).toEqual(['zone-1', '192.0.2.0/24']);
    expect(prisma.prefix.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['p-1', 'p-routed'] } } }),
    );
    expect(ctx.ipam.l3RouteIps).toEqual([
      { id: 'ip-r', address: '10.0.0.9', routingPrefix: '192.0.2.0/24', containingPrefixId: 'p-1' },
    ]);
  });

  it('rejects a zoneless device with 400 instead of rendering a firewall with no zone-controller subnets', async () => {
    prisma.device.findUnique.mockResolvedValue({ ...DEVICE, zoneId: null, zone: null });

    const result = builder.build('device-1', { orgAgnosticPrefixes: true });

    await expect(result).rejects.toBeInstanceOf(BadRequestException);
    await expect(result).rejects.toThrow(/^Device has no zone/);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
