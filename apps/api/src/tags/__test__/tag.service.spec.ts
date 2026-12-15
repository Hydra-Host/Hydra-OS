import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma, TagObjectType } from '@repo/database';
import { TagAssignmentRepository } from '@repo/tags';
import type { ContextService } from 'src/common/context/context.service';
import type { IpamChangelogWriter } from 'src/ipam/changelog/changelog.writer';
import type { LoggerService } from 'src/logger/logger.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TagService } from '../tag.service';

const ORG = 'org-1';
const TAG_ID = 'tag-1';
const IFACE_ID = 'if-1';
const PREFIX_ID = 'pfx-1';
const rawSql = ([strings, ...values]: unknown[]) => Prisma.sql(strings as TemplateStringsArray, ...values);
const tagRow = { id: TAG_ID, name: 'Cabling Red', slug: 'cabling-red', color: 'ff0000', organizationId: ORG };

function buildService() {
  const prisma = {
    tag: {
      findFirst: vi.fn().mockResolvedValue(tagRow),
      findMany: vi.fn().mockResolvedValue([tagRow]),
      count: vi.fn().mockResolvedValue(1),
      findUnique: vi.fn().mockResolvedValue(tagRow),
      create: vi.fn().mockResolvedValue(tagRow),
      update: vi.fn().mockResolvedValue(tagRow),
      delete: vi.fn().mockResolvedValue(tagRow),
    },
    tagAssignment: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    interface: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { id: IFACE_ID, name: 'swp1', device: { id: 'dev-1', name: 'leaf-01', role: 'Switch', supplierId: ORG } },
        ]),
    },
    device: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi
      .fn()
      .mockResolvedValue([{ id: PREFIX_ID, name: '10.0.0.0/24', organizationId: ORG, zoneId: null, zoneName: null }]),
    $transaction: vi.fn((run: (tx: unknown) => Promise<unknown>) => run(prisma)),
  };
  const requirePermission = vi.fn();
  const context = {
    organizationId: ORG,
    requirePermission,
    buildAuditPayload: () => ({ triggeredBy: 'u1', triggeredByEmail: 'ops@example.com', organizationId: ORG }),
  };
  const log = vi.fn();
  const error = vi.fn();
  const changelog = { record: vi.fn() };
  const service = new TagService(
    context as unknown as ContextService,
    prisma as unknown as PrismaClient,
    new TagAssignmentRepository(prisma as unknown as PrismaClient),
    { log, error } as unknown as LoggerService,
    changelog as unknown as IpamChangelogWriter,
  );
  return { service, prisma, requirePermission, log, error, changelog };
}

describe('TagService assignments', () => {
  let ctx: ReturnType<typeof buildService>;

  beforeEach(() => {
    ctx = buildService();
  });

  it('assign gates on the object kind permission, checks tag and object visibility, then writes idempotently', async () => {
    const result = await ctx.service.assign(TAG_ID, { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID });

    expect(ctx.requirePermission).toHaveBeenCalledWith('dcim', 'update');
    expect(ctx.prisma.tag.findFirst).toHaveBeenCalledWith({
      where: { id: TAG_ID, OR: [{ organizationId: ORG }, { organizationId: null }] },
    });
    expect(ctx.prisma.interface.findMany).toHaveBeenCalledWith({
      where: { id: { in: [IFACE_ID] }, deletedAt: null, device: { deletedAt: null, supplierId: ORG } },
      select: { id: true, name: true, device: { select: { id: true, name: true, role: true, supplierId: true } } },
    });
    expect(ctx.prisma.tagAssignment.createMany).toHaveBeenCalledWith({
      data: [{ tagId: TAG_ID, objectType: TagObjectType.INTERFACE, objectId: IFACE_ID }],
      skipDuplicates: true,
    });
    expect(result).toEqual({ tagId: TAG_ID, objectType: TagObjectType.INTERFACE, objectId: IFACE_ID });
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('ops@example.com'));
  });

  it('assign 404s when the object is not visible to the caller and writes nothing', async () => {
    ctx.prisma.interface.findMany.mockResolvedValue([]);

    await expect(
      ctx.service.assign(TAG_ID, { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID }),
    ).rejects.toThrow(NotFoundException);
    expect(ctx.prisma.tagAssignment.createMany).not.toHaveBeenCalled();
  });

  it('assign resolves a prefix through the raw cidr query scoped to the caller org', async () => {
    const result = await ctx.service.assign(TAG_ID, { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID });

    expect(ctx.requirePermission).toHaveBeenCalledWith('ipam', 'update');
    expect(ctx.prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = rawSql(ctx.prisma.$queryRaw.mock.calls[0]);
    expect(sql.text.replace(/\s+/g, ' ')).toContain(
      'FROM "Prefix" p LEFT JOIN "Zone" z ON z.id = p."zoneId" WHERE p.id IN ($1) AND p."organizationId" = $2 AND p."deletedAt" IS NULL',
    );
    expect(sql.values).toEqual([PREFIX_ID, ORG]);
    expect(ctx.prisma.tagAssignment.createMany).toHaveBeenCalledWith({
      data: [{ tagId: TAG_ID, objectType: TagObjectType.PREFIX, objectId: PREFIX_ID }],
      skipDuplicates: true,
    });
    expect(result).toEqual({ tagId: TAG_ID, objectType: TagObjectType.PREFIX, objectId: PREFIX_ID });
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('10.0.0.0/24'));
  });

  it('assign 404s when the prefix is not visible to the caller and writes nothing', async () => {
    ctx.prisma.$queryRaw.mockResolvedValue([]);

    await expect(ctx.service.assign(TAG_ID, { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID })).rejects.toThrow(
      NotFoundException,
    );
    expect(ctx.prisma.tagAssignment.createMany).not.toHaveBeenCalled();
  });

  it('assign 404s when the tag is foreign and writes nothing', async () => {
    ctx.prisma.tag.findFirst.mockResolvedValue(null);

    await expect(
      ctx.service.assign(TAG_ID, { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID }),
    ).rejects.toThrow(NotFoundException);
    expect(ctx.prisma.tagAssignment.createMany).not.toHaveBeenCalled();
  });

  it('assign stops at the permission gate before any read', async () => {
    ctx.requirePermission.mockImplementation(() => {
      throw new ForbiddenException();
    });

    await expect(ctx.service.assign(TAG_ID, { objectType: TagObjectType.DEVICE, objectId: 'dev-1' })).rejects.toThrow(
      ForbiddenException,
    );
    expect(ctx.requirePermission).toHaveBeenCalledWith('device', 'update');
    expect(ctx.prisma.tag.findFirst).not.toHaveBeenCalled();
  });

  it('unassign is idempotent: an absent assignment still resolves', async () => {
    ctx.prisma.tagAssignment.deleteMany.mockResolvedValue({ count: 0 });

    await expect(
      ctx.service.unassign(TAG_ID, { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID }),
    ).resolves.toBeUndefined();
    expect(ctx.prisma.tagAssignment.deleteMany).toHaveBeenCalledWith({
      where: { tagId: TAG_ID, objectType: TagObjectType.INTERFACE, objectId: IFACE_ID },
    });
  });
});

describe('TagService unassign on a vanished object', () => {
  it('unassign 404s once the object is no longer visible, so a foreign id cannot be probed', async () => {
    const ctx = buildService();
    ctx.prisma.interface.findMany.mockResolvedValue([]);

    await expect(
      ctx.service.unassign(TAG_ID, { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID }),
    ).rejects.toThrow(NotFoundException);
    expect(ctx.prisma.tagAssignment.deleteMany).not.toHaveBeenCalled();
  });
});

describe('TagService counts', () => {
  it('list pages own-org plus global tags, attaches counts, and pins the page to tags used on the given type', async () => {
    const ctx = buildService();
    const other = { ...tagRow, id: 'tag-2', name: 'Unused' };
    ctx.prisma.tag.findMany.mockResolvedValue([tagRow, other]);
    ctx.prisma.tag.count.mockResolvedValue(2);
    ctx.prisma.$queryRaw.mockResolvedValue([
      { tagId: TAG_ID, objectType: TagObjectType.INTERFACE, count: 38785 },
      { tagId: TAG_ID, objectType: TagObjectType.DEVICE, count: 2 },
    ]);

    const all = await ctx.service.list({ page: 1, pageSize: 50, sort: 'name:desc', search: 'red' });

    expect(all.meta).toEqual({ page: 1, pageSize: 50, totalItems: 2, totalPages: 1 });
    expect(all.data.map((t) => [t.id, t.counts])).toEqual([
      [TAG_ID, { total: 38787, byObjectType: { INTERFACE: 38785, DEVICE: 2 } }],
      ['tag-2', { total: 0, byObjectType: {} }],
    ]);
    expect(ctx.requirePermission).toHaveBeenCalledWith('tag', 'read');
    const findMany = ctx.prisma.tag.findMany.mock.calls[0][0];
    expect(findMany.where.OR).toEqual([{ organizationId: ORG }, { organizationId: null }]);
    expect(findMany.where.id).toBeUndefined();
    expect(findMany).toEqual(
      expect.objectContaining({ take: 50, skip: 0, orderBy: [{ name: 'desc' }, { id: 'asc' }] }),
    );
    const counts: Prisma.Sql = ctx.prisma.$queryRaw.mock.calls[0][0];
    expect(counts.text).toContain('FROM "TagAssignment" ta');
    expect(counts.text).toContain('FROM "Device" WHERE "supplierId" =');
    expect(counts.values).toEqual(expect.arrayContaining([TAG_ID, 'tag-2', ORG]));

    ctx.prisma.$queryRaw
      .mockReset()
      .mockResolvedValueOnce([{ tagId: TAG_ID }])
      .mockResolvedValue([]);
    await ctx.service.list({ page: 1, objectType: TagObjectType.INTERFACE });

    const used: Prisma.Sql = ctx.prisma.$queryRaw.mock.calls[0][0];
    expect(used.text.replace(/\s+/g, ' ')).toContain(
      'SELECT ta."tagId" FROM "TagAssignment" ta WHERE ta."objectType" = $1::"TagObjectType"',
    );
    expect(used.values[0]).toBe(TagObjectType.INTERFACE);
    expect(ctx.prisma.tag.findMany.mock.calls[1][0].where.id).toEqual({ in: [TAG_ID] });
  });

  it('filterOptions lists every own-org and global tag used on the type with its count', async () => {
    const ctx = buildService();
    ctx.prisma.$queryRaw.mockResolvedValue([{ tagId: TAG_ID, count: 7 }]);
    ctx.prisma.tag.findMany.mockResolvedValue([
      { id: TAG_ID, name: 'Cabling Red', slug: 'cabling-red', color: 'ff0000', organizationId: ORG },
    ]);

    await expect(ctx.service.filterOptions(TagObjectType.INTERFACE)).resolves.toEqual([
      { id: TAG_ID, name: 'Cabling Red', slug: 'cabling-red', color: 'ff0000', organizationId: ORG, count: 7 },
    ]);
    expect(ctx.requirePermission).toHaveBeenCalledWith('tag', 'read');
    const counts = rawSql(ctx.prisma.$queryRaw.mock.calls[0]);
    expect(counts.text).toContain('GROUP BY ta."tagId"');
    expect(counts.values).toEqual(expect.arrayContaining([TagObjectType.INTERFACE, ORG]));
    expect(ctx.prisma.tag.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [TAG_ID] },
      OR: [{ organizationId: ORG }, { organizationId: null }],
    });
    expect(ctx.prisma.tag.count).not.toHaveBeenCalled();
  });

  it('listAssignments pages the org-visible assignments and resolves names with device and zone context', async () => {
    const ctx = buildService();
    ctx.prisma.$queryRaw
      .mockResolvedValueOnce([
        { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID },
        { objectType: TagObjectType.DEVICE, objectId: 'dev-1' },
        { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID },
      ])
      .mockResolvedValueOnce([{ count: 3 }])
      .mockResolvedValueOnce([
        { id: PREFIX_ID, name: '10.0.0.0/24', organizationId: ORG, zoneId: 'z1', zoneName: 'lab' },
      ]);
    ctx.prisma.device.findMany.mockResolvedValue([
      { id: 'dev-1', name: 'leaf-01', role: 'Switch', supplierId: ORG, zone: { id: 'z1', name: 'lab' } },
    ]);

    const page = await ctx.service.listAssignments(TAG_ID, { page: 1, pageSize: 50 });

    const leaf = { id: 'dev-1', name: 'leaf-01', role: 'Switch' };
    const lab = { id: 'z1', name: 'lab' };
    expect(page.data).toEqual([
      { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID, name: 'swp1', device: leaf, zone: null },
      { objectType: TagObjectType.DEVICE, objectId: 'dev-1', name: 'leaf-01', device: leaf, zone: lab },
      { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID, name: '10.0.0.0/24', device: null, zone: lab },
    ]);
    expect(page.meta.totalItems).toBe(3);
    const [rows, count, prefix] = ctx.prisma.$queryRaw.mock.calls.map(rawSql);
    expect(rows.text).toContain('FROM "TagAssignment" ta WHERE ta."tagId" = $1 AND (');
    expect(rows.text).toContain('FROM "Interface" p JOIN "Device" d');
    expect(rows.values[0]).toBe(TAG_ID);
    expect(rows.values).toEqual(expect.arrayContaining([ORG]));
    expect(count.text).toContain('SELECT count(*)::int AS count FROM "TagAssignment" ta');
    expect(prefix.values).toEqual([PREFIX_ID, ORG]);
  });

  it('listAssignments lowers totalItems by the rows whose object is no longer visible', async () => {
    const ctx = buildService();
    ctx.prisma.$queryRaw
      .mockResolvedValueOnce([
        { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID },
        { objectType: TagObjectType.DEVICE, objectId: 'dev-gone' },
      ])
      .mockResolvedValueOnce([{ count: 2 }]);

    const page = await ctx.service.listAssignments(TAG_ID, { page: 1, pageSize: 50 });

    expect(page.data.map((row) => row.objectId)).toEqual([IFACE_ID]);
    expect(page.meta.totalItems).toBe(1);
  });
});

describe('TagService object tags', () => {
  const input = { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID };
  const oob = { id: 'tag-2', name: 'oob', slug: 'oob', color: null };
  const red = { id: TAG_ID, name: 'Cabling Red', slug: 'cabling-red', color: 'ff0000' };

  it('getObjectTags returns the assigned tags and every tag the caller may assign, by name', async () => {
    const ctx = buildService();
    ctx.prisma.tagAssignment.findMany.mockResolvedValue([{ objectId: IFACE_ID, tag: red }]);
    ctx.prisma.tag.findMany.mockResolvedValue([red, oob]);

    const result = await ctx.service.getObjectTags(input);

    expect(result).toEqual({ assigned: [red], available: [red, oob] });
    expect(ctx.requirePermission).toHaveBeenCalledWith('tag', 'read');
    expect(ctx.prisma.tag.findMany).toHaveBeenCalledWith({
      where: { OR: [{ organizationId: ORG }, { organizationId: null }] },
      select: { id: true, name: true, slug: true, color: true, organizationId: true },
      orderBy: { name: 'asc' },
    });
  });

  it('getObjectTags 404s when the object is not visible', async () => {
    const ctx = buildService();
    ctx.prisma.interface.findMany.mockResolvedValue([]);

    await expect(ctx.service.getObjectTags(input)).rejects.toThrow(NotFoundException);
  });

  it('replaceObjectTags gates on the kind permission, replaces the set in one transaction, and audits the diff', async () => {
    const ctx = buildService();
    ctx.prisma.tag.findMany.mockResolvedValueOnce([{ id: TAG_ID }, { id: 'tag-2' }]).mockResolvedValue([red, oob]);
    ctx.prisma.tagAssignment.findMany
      .mockResolvedValueOnce([{ tagId: TAG_ID }, { tagId: 'tag-old' }])
      .mockResolvedValue([
        { objectId: IFACE_ID, tag: red },
        { objectId: IFACE_ID, tag: oob },
      ]);

    const result = await ctx.service.replaceObjectTags(input, { tagIds: [TAG_ID, 'tag-2'] });

    expect(ctx.requirePermission).toHaveBeenCalledWith('dcim', 'update');
    expect(ctx.prisma.tag.findMany.mock.calls[0][0]).toEqual({
      where: { id: { in: [TAG_ID, 'tag-2'] }, OR: [{ organizationId: ORG }, { organizationId: null }] },
      select: { id: true },
    });
    expect(ctx.prisma.tagAssignment.deleteMany).toHaveBeenCalledWith({
      where: { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID, tagId: { in: ['tag-old'] } },
    });
    expect(ctx.prisma.tagAssignment.createMany).toHaveBeenCalledWith({
      data: [{ tagId: 'tag-2', objectType: TagObjectType.INTERFACE, objectId: IFACE_ID }],
      skipDuplicates: true,
    });
    expect(ctx.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('added=[tag-2] removed=[tag-old]'));
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining('ops@example.com'));
    expect(result.assigned).toEqual([red, oob]);
  });

  it('replaceObjectTags 400s on a tag the caller cannot see and writes nothing', async () => {
    const ctx = buildService();
    ctx.prisma.tag.findMany.mockResolvedValue([{ id: TAG_ID }]);

    await expect(ctx.service.replaceObjectTags(input, { tagIds: [TAG_ID, 'tag-foreign'] })).rejects.toThrow(
      BadRequestException,
    );
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('replaceObjectTags 404s when the object is not visible and writes nothing', async () => {
    const ctx = buildService();
    ctx.prisma.interface.findMany.mockResolvedValue([]);

    await expect(ctx.service.replaceObjectTags(input, { tagIds: [] })).rejects.toThrow(NotFoundException);
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('TagService changelog', () => {
  it('records the object tag set before and after an assign', async () => {
    const ctx = buildService();
    ctx.prisma.tagAssignment.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ objectId: PREFIX_ID, tag: { id: TAG_ID } }]);

    await ctx.service.assign(TAG_ID, { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID });

    expect(ctx.changelog.record).toHaveBeenCalledWith(
      'TagAssignment',
      PREFIX_ID,
      { objectType: TagObjectType.PREFIX, tagIds: [] },
      { objectType: TagObjectType.PREFIX, tagIds: [TAG_ID] },
    );
  });

  it('records nothing when the object already carried the tag', async () => {
    const ctx = buildService();
    ctx.prisma.tagAssignment.findMany.mockResolvedValue([{ objectId: PREFIX_ID, tag: { id: TAG_ID } }]);

    await ctx.service.assign(TAG_ID, { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID });

    expect(ctx.changelog.record).not.toHaveBeenCalled();
  });

  it('records the removal on an unassign', async () => {
    const ctx = buildService();
    ctx.prisma.tagAssignment.findMany
      .mockResolvedValueOnce([{ objectId: PREFIX_ID, tag: { id: TAG_ID } }])
      .mockResolvedValueOnce([]);

    await ctx.service.unassign(TAG_ID, { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID });

    expect(ctx.changelog.record).toHaveBeenCalledWith(
      'TagAssignment',
      PREFIX_ID,
      { objectType: TagObjectType.PREFIX, tagIds: [TAG_ID] },
      { objectType: TagObjectType.PREFIX, tagIds: [] },
    );
  });

  it('records one row with the full sets on a replace', async () => {
    const ctx = buildService();
    ctx.prisma.tagAssignment.findMany
      .mockResolvedValueOnce([{ tagId: 'tag-2' }])
      .mockResolvedValueOnce([{ objectId: PREFIX_ID, tag: { id: TAG_ID } }]);

    await ctx.service.replaceObjectTags(
      { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID },
      { tagIds: [TAG_ID] },
    );

    expect(ctx.changelog.record).toHaveBeenCalledTimes(1);
    expect(ctx.changelog.record).toHaveBeenCalledWith(
      'TagAssignment',
      PREFIX_ID,
      { objectType: TagObjectType.PREFIX, tagIds: ['tag-2'] },
      { objectType: TagObjectType.PREFIX, tagIds: [TAG_ID] },
    );
  });

  it('assign still resolves and audits when the tag set read after the change fails', async () => {
    const ctx = buildService();
    ctx.prisma.tagAssignment.findMany.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('read timed out'));

    await expect(
      ctx.service.assign(TAG_ID, { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID }),
    ).resolves.toEqual({ tagId: TAG_ID, objectType: TagObjectType.PREFIX, objectId: PREFIX_ID });

    expect(ctx.prisma.tagAssignment.createMany).toHaveBeenCalledTimes(1);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining(`Tag ${TAG_ID} assigned to`));
    expect(ctx.changelog.record).not.toHaveBeenCalled();
    expect(ctx.error).toHaveBeenCalledWith(
      `Tag changelog failed for ${TagObjectType.PREFIX} ${PREFIX_ID}: read timed out`,
    );
  });

  it('unassign still resolves and audits when the tag set read after the change fails', async () => {
    const ctx = buildService();
    ctx.prisma.tagAssignment.findMany
      .mockResolvedValueOnce([{ objectId: PREFIX_ID, tag: { id: TAG_ID } }])
      .mockRejectedValueOnce(new Error('read timed out'));

    await expect(
      ctx.service.unassign(TAG_ID, { objectType: TagObjectType.PREFIX, objectId: PREFIX_ID }),
    ).resolves.toBeUndefined();

    expect(ctx.prisma.tagAssignment.deleteMany).toHaveBeenCalledTimes(1);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining(`Tag ${TAG_ID} removed from`));
    expect(ctx.changelog.record).not.toHaveBeenCalled();
    expect(ctx.error).toHaveBeenCalledWith(
      `Tag changelog failed for ${TagObjectType.PREFIX} ${PREFIX_ID}: read timed out`,
    );
  });

  it('replaceObjectTags still resolves and audits when the tag set read after the change fails', async () => {
    const ctx = buildService();
    ctx.prisma.tagAssignment.findMany
      .mockResolvedValueOnce([{ tagId: 'tag-2' }])
      .mockRejectedValueOnce(new Error('read timed out'));

    await expect(
      ctx.service.replaceObjectTags({ objectType: TagObjectType.PREFIX, objectId: PREFIX_ID }, { tagIds: [TAG_ID] }),
    ).resolves.toEqual(expect.objectContaining({ assigned: [] }));

    expect(ctx.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining(`added=[${TAG_ID}] removed=[tag-2]`));
    expect(ctx.changelog.record).not.toHaveBeenCalled();
    expect(ctx.error).toHaveBeenCalledWith(
      `Tag changelog failed for ${TagObjectType.PREFIX} ${PREFIX_ID}: read timed out`,
    );
  });
});

describe('TagService tag changelog', () => {
  it('records a create row with the new tag', async () => {
    const ctx = buildService();
    ctx.prisma.tag.findFirst.mockResolvedValue(null);

    await ctx.service.create({ name: 'Cabling Red', color: 'ff0000' });

    expect(ctx.changelog.record).toHaveBeenCalledTimes(1);
    expect(ctx.changelog.record).toHaveBeenCalledWith('Tag', TAG_ID, null, tagRow);
  });

  it('records an update row with the tag before and after the change', async () => {
    const ctx = buildService();
    const updated = { ...tagRow, color: '00ff00' };
    ctx.prisma.tag.update.mockResolvedValue(updated);

    await expect(ctx.service.update(TAG_ID, { color: '00ff00' })).resolves.toEqual(updated);

    expect(ctx.changelog.record).toHaveBeenCalledTimes(1);
    expect(ctx.changelog.record).toHaveBeenCalledWith('Tag', TAG_ID, tagRow, updated);
  });

  it('records a delete row with the removed tag', async () => {
    const ctx = buildService();

    await ctx.service.delete(TAG_ID);

    expect(ctx.changelog.record).toHaveBeenCalledTimes(1);
    expect(ctx.changelog.record).toHaveBeenCalledWith('Tag', TAG_ID, tagRow, null);
  });

  it('records nothing when the update is rejected for a global tag', async () => {
    const ctx = buildService();
    ctx.prisma.tag.findUnique.mockResolvedValue({ ...tagRow, organizationId: null });

    await expect(ctx.service.update(TAG_ID, { color: '00ff00' })).rejects.toThrow(NotFoundException);

    expect(ctx.prisma.tag.update).not.toHaveBeenCalled();
    expect(ctx.changelog.record).not.toHaveBeenCalled();
  });
});
