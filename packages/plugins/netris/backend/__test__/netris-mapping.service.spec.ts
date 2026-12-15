// Proves the zone mapping writes validate against Netris and the zone, and refuse to move a zone that has a VPC.
// The service is built over vi.fn() fakes via Reflect.construct; the fake db keeps both mapping tables in maps.
import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { NetrisMappingService } from '../netris-mapping.service';

const ZONE = 'zone-1';

function makeService(
  opts: {
    zone?: { deletedAt: Date | null; uuidSuffix: string | null } | null;
    sites?: Record<string, number>;
    templates?: Record<string, number>;
    hasVpc?: boolean;
  } = {},
) {
  const sites = new Map(Object.entries(opts.sites ?? {}));
  const templates = new Map(Object.entries(opts.templates ?? {}));
  const isTemplate = (sql: string) => sql.includes('zone_server_cluster_template');
  const locks: string[] = [];
  const db = {
    zone: {
      findUnique: vi
        .fn()
        .mockResolvedValue(opts.zone === undefined ? { deletedAt: null, uuidSuffix: 'abc12' } : opts.zone),
      findMany: vi.fn().mockResolvedValue([
        { id: ZONE, name: 'alpha' },
        { id: 'zone-2', name: 'beta' },
      ]),
    },
    $queryRawUnsafe: vi.fn(async (sql: string, ...key: string[]) => {
      if (sql.includes('plugin_netris.vpc v JOIN "Cluster" c ON c.id = v.cluster_id WHERE c."zoneId" = $1')) {
        return [{ hasVpc: opts.hasVpc ?? false }];
      }
      if (sql.includes('WHERE')) {
        const id = (isTemplate(sql) ? templates : sites).get(key.join('|'));
        return id === undefined ? [] : [{ netrisId: id }];
      }
      if (isTemplate(sql)) {
        return [...templates].map(([zoneAndType, netrisTemplateId]) => {
          const [zoneId, networkType] = zoneAndType.split('|');
          return { zoneId, networkType, netrisTemplateId };
        });
      }
      return [...sites].map(([zoneId, netrisSiteId]) => ({ zoneId, netrisSiteId }));
    }),
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
      locks.length = 0;
      return work(db);
    }),
    $executeRawUnsafe: vi.fn(async (sql: string, ...values: Array<string | number>) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        locks.push(String(values[0]));
        return 1;
      }
      if (!isTemplate(sql) && locks.length === 0) throw new Error(`write outside the zone site lock: ${sql}`);
      const table = isTemplate(sql) ? templates : sites;
      if (sql.startsWith('DELETE')) {
        table.delete(values.join('|'));
        return 1;
      }
      const id = values.at(-1);
      if (typeof id === 'number') table.set(values.slice(0, -1).join('|'), id);
      return 1;
    }),
  };
  const netris = {
    getSites: vi.fn().mockResolvedValue({
      data: [
        { id: 61, name: 'S-abc12' },
        { id: 77, name: 'site-b' },
      ],
    }),
    getServerClusterTemplates: vi.fn().mockResolvedValue({ data: [{ id: 7, name: 'legacy-template', vnets: [] }] }),
  };
  const buildAuditPayload = vi.fn(createTestRequestContext().buildAuditPayload);
  const service: NetrisMappingService = Reflect.construct(NetrisMappingService, [
    db,
    netris,
    createTestRequestContext({ buildAuditPayload }),
  ]);
  return { service, db, sites, templates, locks, buildAuditPayload };
}

describe('NetrisMappingService', () => {
  it('lists every active zone with its mappings, null where unmapped', async () => {
    const { service, db } = makeService({ sites: { [ZONE]: 61 }, templates: { 'zone-2|roce': 7 } });

    await expect(service.listZoneMappings()).resolves.toEqual({
      zones: [
        { zoneId: ZONE, zoneName: 'alpha', netrisSiteId: 61, serverClusterTemplates: [] },
        {
          zoneId: 'zone-2',
          zoneName: 'beta',
          netrisSiteId: null,
          serverClusterTemplates: [{ networkType: 'roce', netrisTemplateId: 7 }],
        },
      ],
    });
    expect(db.zone.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { deletedAt: null } }));
  });

  it('stores a site Netris lists, returns its name and audits the change', async () => {
    const { service, sites, buildAuditPayload } = makeService();

    await expect(service.setZoneSite(ZONE, 61)).resolves.toEqual({
      zoneId: ZONE,
      netrisSiteId: 61,
      netrisSiteName: 'S-abc12',
    });
    expect(sites.get(ZONE)).toBe(61);
    expect(buildAuditPayload).toHaveBeenCalledWith({ zoneId: ZONE, netrisSiteId: 61, previousNetrisSiteId: null });
  });

  it('rejects a site id Netris does not list', async () => {
    const { service, db } = makeService();

    await expect(service.setZoneSite(ZONE, 99)).rejects.toBeInstanceOf(BadRequestException);
    expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing zone', null],
    ['a soft-deleted zone', { deletedAt: new Date(), uuidSuffix: 'abc12' }],
  ])('404s %s on every write', async (_label, zone) => {
    const { service, db } = makeService({ zone });

    await expect(service.setZoneSite(ZONE, 61)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.deleteZoneSite(ZONE)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.setZoneServerClusterTemplate(ZONE, 'roce', 7)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.deleteZoneServerClusterTemplate(ZONE, 'roce')).rejects.toBeInstanceOf(NotFoundException);
    expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('refuses to move a zone that has a VPC to another site', async () => {
    const { service, sites } = makeService({ sites: { [ZONE]: 61 }, hasVpc: true });

    await expect(service.setZoneSite(ZONE, 77)).rejects.toBeInstanceOf(ConflictException);
    expect(sites.get(ZONE)).toBe(61);
  });

  it('holds the zone site lock for the check and the write, on the budget of its longest holder', async () => {
    const { service, db, locks } = makeService();

    await service.setZoneSite(ZONE, 61);

    expect(locks).toEqual([`netris-zone-site:${ZONE}`]);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 60_000 });
  });

  it('stores a site by id for a zone that has no uuidSuffix and no VPC', async () => {
    const { service, sites } = makeService({ zone: { deletedAt: null, uuidSuffix: null } });

    await service.setZoneSite(ZONE, 77);

    expect(sites.get(ZONE)).toBe(77);
  });

  it('with no stored row, lets a zone that has a VPC take only the site its name resolves to', async () => {
    const { service, sites } = makeService({ hasVpc: true });

    await expect(service.setZoneSite(ZONE, 77)).rejects.toBeInstanceOf(ConflictException);
    expect(sites.has(ZONE)).toBe(false);

    await expect(service.setZoneSite(ZONE, 61)).resolves.toMatchObject({ netrisSiteId: 61 });
  });

  it('with no stored row and no site by name, refuses any site for a zone that has a VPC', async () => {
    const { service } = makeService({ hasVpc: true, zone: { deletedAt: null, uuidSuffix: null } });

    await expect(service.setZoneSite(ZONE, 61)).rejects.toBeInstanceOf(ConflictException);
  });

  it('accepts the same site again for a zone that has a VPC', async () => {
    const { service } = makeService({ sites: { [ZONE]: 61 }, hasVpc: true });

    await expect(service.setZoneSite(ZONE, 61)).resolves.toMatchObject({ netrisSiteId: 61 });
  });

  it('moves a mapped zone that has no VPC', async () => {
    const { service, sites } = makeService({ sites: { [ZONE]: 61 } });

    await service.setZoneSite(ZONE, 77);

    expect(sites.get(ZONE)).toBe(77);
  });

  it('removes a site mapping, but not from a zone that has a VPC or has none', async () => {
    const mapped = makeService({ sites: { [ZONE]: 61 } });
    await mapped.service.deleteZoneSite(ZONE);
    expect(mapped.sites.has(ZONE)).toBe(false);

    const withVpc = makeService({ sites: { [ZONE]: 61 }, hasVpc: true });
    await expect(withVpc.service.deleteZoneSite(ZONE)).rejects.toBeInstanceOf(ConflictException);
    expect(withVpc.sites.get(ZONE)).toBe(61);

    await expect(makeService().service.deleteZoneSite(ZONE)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('stores a template per network type and replaces it even when the zone has a VPC', async () => {
    const { service, templates } = makeService({
      templates: { [`${ZONE}|roce`]: 3, [`${ZONE}|ethernet`]: 4 },
      hasVpc: true,
    });

    await expect(service.setZoneServerClusterTemplate(ZONE, 'roce', 7)).resolves.toEqual({
      zoneId: ZONE,
      networkType: 'roce',
      netrisTemplateId: 7,
      netrisTemplateName: 'legacy-template',
    });
    expect(templates.get(`${ZONE}|roce`)).toBe(7);
    expect(templates.get(`${ZONE}|ethernet`)).toBe(4);
  });

  it('rejects a template id Netris does not list', async () => {
    const { service, db } = makeService();

    await expect(service.setZoneServerClusterTemplate(ZONE, 'roce', 99)).rejects.toBeInstanceOf(BadRequestException);
    expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('removes the template mapping of one network type and 404s when there is none', async () => {
    const { service, templates } = makeService({ templates: { [`${ZONE}|roce`]: 7, [`${ZONE}|ethernet`]: 4 } });

    await service.deleteZoneServerClusterTemplate(ZONE, 'roce');

    expect([...templates.keys()]).toEqual([`${ZONE}|ethernet`]);
    await expect(service.deleteZoneServerClusterTemplate(ZONE, 'roce')).rejects.toBeInstanceOf(NotFoundException);
  });
});
