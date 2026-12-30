import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, TagObjectType } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TagAssignmentRepository, taggedObjectIds, type TagAssignmentPrisma } from '../tag-assignment.repository';

const TAG_A = 'tag-a';
const TAG_B = 'tag-b';
const visible = Prisma.sql`ta."objectId" IN (SELECT id FROM "Device" WHERE "supplierId" = ${'org-1'})`;
const visibleIds = () => Prisma.sql`SELECT id FROM "X" WHERE "org" = ${'org-1'}`;
const rawSql = ([strings, ...values]: unknown[]) => Prisma.sql(strings as TemplateStringsArray, ...values);

describe('TagAssignmentRepository', () => {
  let prisma: {
    tagAssignment: {
      createMany: ReturnType<typeof vi.fn>;
      deleteMany: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
    };
    $queryRaw: ReturnType<typeof vi.fn>;
    $transaction: ReturnType<typeof vi.fn>;
  };
  let repo: TagAssignmentRepository;

  beforeEach(() => {
    prisma = {
      tagAssignment: {
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
      $transaction: vi.fn((run: (tx: unknown) => Promise<unknown>) => run(prisma)),
    };
    repo = new TagAssignmentRepository(prisma as unknown as TagAssignmentPrisma);
  });

  it('replaceForObject reads the current set and applies the diff inside one serializable transaction', async () => {
    prisma.tagAssignment.findMany.mockResolvedValue([{ tagId: TAG_A }, { tagId: 'tag-c' }]);

    const diff = await repo.replaceForObject('DEVICE', 'dev-1', [TAG_A, TAG_B, TAG_B]);

    expect(diff).toEqual({ added: [TAG_B], removed: ['tag-c'] });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(prisma.tagAssignment.deleteMany).toHaveBeenCalledWith({
      where: { objectType: 'DEVICE', objectId: 'dev-1', tagId: { in: ['tag-c'] } },
    });
    expect(prisma.tagAssignment.createMany).toHaveBeenCalledWith({
      data: [{ tagId: TAG_B, objectType: 'DEVICE', objectId: 'dev-1' }],
      skipDuplicates: true,
    });
  });

  it('replaceForObject retries a serialization failure on a fresh snapshot and maps exhausted retries to 409', async () => {
    const serializationFailure = new Prisma.PrismaClientKnownRequestError('could not serialize', {
      code: 'P2034',
      clientVersion: 'test',
    });
    prisma.$transaction.mockRejectedValueOnce(serializationFailure);

    await expect(repo.replaceForObject('DEVICE', 'dev-1', [TAG_A])).resolves.toEqual({ added: [TAG_A], removed: [] });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);

    prisma.$transaction.mockRejectedValue(serializationFailure);
    const exhaustedP2034 = await repo.replaceForObject('DEVICE', 'dev-1', [TAG_A]).catch((err: unknown) => err);
    expect(exhaustedP2034).toBeInstanceOf(ConflictException);
    expect((exhaustedP2034 as ConflictException).cause).toBe(serializationFailure);
    expect(prisma.$transaction).toHaveBeenCalledTimes(5);
  });

  it('replaceForObject retries adapter-pg DriverAdapterError commit conflicts and maps exhausted retries to 409', async () => {
    const adapterConflict = Object.assign(new Error('TransactionWriteConflict'), {
      name: 'DriverAdapterError',
      cause: { kind: 'TransactionWriteConflict', originalCode: '40001' },
    });
    prisma.$transaction.mockRejectedValueOnce(adapterConflict);

    await expect(repo.replaceForObject('DEVICE', 'dev-1', [TAG_A])).resolves.toEqual({ added: [TAG_A], removed: [] });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);

    prisma.$transaction.mockRejectedValue(adapterConflict);
    const exhaustedAdapter = await repo.replaceForObject('DEVICE', 'dev-1', [TAG_A]).catch((err: unknown) => err);
    expect(exhaustedAdapter).toBeInstanceOf(ConflictException);
    expect((exhaustedAdapter as ConflictException).cause).toBe(adapterConflict);
    expect(prisma.$transaction).toHaveBeenCalledTimes(5);
  });

  it('replaceForObject maps a tag deleted between the visibility check and the write to a 400', async () => {
    prisma.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('fk', { code: 'P2003', clientVersion: 'test' }),
    );

    await expect(repo.replaceForObject('DEVICE', 'dev-1', [TAG_A])).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('replaceForObject does not retry other errors', async () => {
    const failure = new Error('boom');
    prisma.$transaction.mockRejectedValueOnce(failure);

    await expect(repo.replaceForObject('DEVICE', 'dev-1', [TAG_A])).rejects.toBe(failure);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('replaceForObject leaves assignments of tags outside the scope untouched', async () => {
    prisma.tagAssignment.findMany.mockResolvedValue([{ tagId: TAG_A }]);
    const scope = { OR: [{ organizationId: 'org-1' }, { organizationId: null }] };

    const diff = await repo.replaceForObject('DEVICE', 'dev-1', [TAG_B], scope);

    expect(diff).toEqual({ added: [TAG_B], removed: [TAG_A] });
    expect(prisma.tagAssignment.findMany).toHaveBeenCalledWith({
      where: { objectType: 'DEVICE', objectId: 'dev-1', tag: scope },
      select: { tagId: true },
    });
  });

  it('replaceForObject writes nothing when the set is unchanged', async () => {
    prisma.tagAssignment.findMany.mockResolvedValue([{ tagId: TAG_A }]);

    await expect(repo.replaceForObject('DEVICE', 'dev-1', [TAG_A])).resolves.toEqual({ added: [], removed: [] });
    expect(prisma.tagAssignment.deleteMany).not.toHaveBeenCalled();
    expect(prisma.tagAssignment.createMany).not.toHaveBeenCalled();
  });

  it('tagIdsUsedOn unions one branch per object type in a single query', async () => {
    prisma.$queryRaw.mockResolvedValue([{ tagId: TAG_A }, { tagId: TAG_B }]);

    await expect(repo.tagIdsUsedOn(['INTERFACE', 'DEVICE'], visibleIds)).resolves.toEqual([TAG_A, TAG_B]);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const sql: Prisma.Sql = prisma.$queryRaw.mock.calls[0][0];
    expect(sql.text.replace(/\s+/g, ' ')).toContain(
      'FROM "TagAssignment" ta WHERE ta."objectType" = $1::"TagObjectType" AND ta."objectId" IN (SELECT id FROM "X" WHERE "org" = $2) UNION SELECT ta."tagId"',
    );
    expect(sql.values).toEqual(['INTERFACE', 'org-1', 'DEVICE', 'org-1']);
  });

  it('tagIdsUsedOn skips the query when no type is kept', async () => {
    await expect(repo.tagIdsUsedOn([], visibleIds)).resolves.toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('countByTagOn groups the visible objects of one type per tag in one query', async () => {
    prisma.$queryRaw.mockResolvedValue([
      { tagId: TAG_A, count: 3 },
      { tagId: TAG_B, count: 1 },
    ]);

    await expect(repo.countByTagOn('INTERFACE', visible)).resolves.toEqual(
      new Map([
        [TAG_A, 3],
        [TAG_B, 1],
      ]),
    );
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = rawSql(prisma.$queryRaw.mock.calls[0]);
    expect(sql.text.replace(/\s+/g, ' ')).toContain(
      'SELECT ta."tagId", count(*)::int AS count FROM "TagAssignment" ta WHERE ta."objectType" = $1::"TagObjectType" AND (ta."objectId" IN (SELECT id FROM "Device" WHERE "supplierId" = $2)) GROUP BY ta."tagId"',
    );
    expect(sql.values).toEqual(['INTERFACE', 'org-1']);
  });

  it('assign skips duplicates so a repeated assign is a no-op', async () => {
    await repo.assign(TAG_A, 'INTERFACE', 'if-1');

    expect(prisma.tagAssignment.createMany).toHaveBeenCalledWith({
      data: [{ tagId: TAG_A, objectType: 'INTERFACE', objectId: 'if-1' }],
      skipDuplicates: true,
    });
  });

  it('unassign deletes by composite key and tolerates an absent row', async () => {
    prisma.tagAssignment.deleteMany.mockResolvedValue({ count: 0 });

    await expect(repo.unassign(TAG_A, 'INTERFACE', 'if-1')).resolves.toBeUndefined();
    expect(prisma.tagAssignment.deleteMany).toHaveBeenCalledWith({
      where: { tagId: TAG_A, objectType: 'INTERFACE', objectId: 'if-1' },
    });
  });

  it('attachCounts folds the per-type counts into total + byObjectType, zero for untagged tags', async () => {
    prisma.$queryRaw.mockResolvedValue([
      { tagId: TAG_A, objectType: 'INTERFACE', count: 3 },
      { tagId: TAG_A, objectType: 'DEVICE', count: 2 },
    ]);

    const tags = await repo.attachCounts(
      [
        { id: TAG_A, name: 'a' },
        { id: TAG_B, name: 'b' },
      ],
      visibleIds,
    );

    expect(tags).toEqual([
      { id: TAG_A, name: 'a', counts: { total: 5, byObjectType: { INTERFACE: 3, DEVICE: 2 } } },
      { id: TAG_B, name: 'b', counts: { total: 0, byObjectType: {} } },
    ]);
    const sql: Prisma.Sql = prisma.$queryRaw.mock.calls[0][0];
    const text = sql.text.replace(/\s+/g, ' ');
    expect(text.split(' UNION ALL ')).toHaveLength(Object.values(TagObjectType).length);
    expect(text).toContain(
      'FROM "TagAssignment" ta WHERE ta."tagId" IN ($1,$2) AND ta."objectType" = $3::"TagObjectType" AND ta."objectId" IN (SELECT id FROM "X" WHERE "org" = $4) GROUP BY ta."tagId", ta."objectType"',
    );
    expect(sql.values.slice(0, 4)).toEqual([TAG_A, TAG_B, 'DEVICE', 'org-1']);
  });

  it('attachCounts skips the query for an empty list', async () => {
    await expect(repo.attachCounts([], visibleIds)).resolves.toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('tagsByObject groups tag summaries per object, ordered by tag name, empty for untagged objects', async () => {
    prisma.tagAssignment.findMany.mockResolvedValue([
      { objectId: 'if-1', tag: { id: TAG_A, name: 'east-west', slug: 'east-west', color: null } },
      { objectId: 'if-2', tag: { id: TAG_B, name: 'oob', slug: 'oob', color: 'ff0000' } },
      { objectId: 'if-1', tag: { id: TAG_B, name: 'oob', slug: 'oob', color: 'ff0000' } },
    ]);

    const byObject = await repo.tagsByObject('INTERFACE', ['if-1', 'if-2', 'if-3']);

    expect(byObject.get('if-1')?.map((t) => t.id)).toEqual([TAG_A, TAG_B]);
    expect(byObject.get('if-2')?.map((t) => t.id)).toEqual([TAG_B]);
    expect(byObject.get('if-3')).toBeUndefined();
    expect(prisma.tagAssignment.findMany).toHaveBeenCalledWith({
      where: { objectType: 'INTERFACE', objectId: { in: ['if-1', 'if-2', 'if-3'] } },
      select: {
        objectId: true,
        tag: { select: { id: true, name: true, slug: true, color: true, organizationId: true } },
      },
      orderBy: { tag: { name: 'asc' } },
    });
  });

  it('tagsByObject narrows to the tag scope when one is given', async () => {
    const scope = { organizationId: null };

    await repo.tagsByObject('DEVICE', ['dev-1'], scope);

    expect(prisma.tagAssignment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { objectType: 'DEVICE', objectId: { in: ['dev-1'] }, tag: scope } }),
    );
  });

  it('tagsByObject skips the query for an empty id list', async () => {
    const byObject = await repo.tagsByObject('INTERFACE', []);

    expect(byObject.size).toBe(0);
    expect(prisma.tagAssignment.findMany).not.toHaveBeenCalled();
  });

  it('listByTag pages only the visible assignments of one tag, optionally narrowed to an object type', async () => {
    prisma.$queryRaw
      .mockResolvedValueOnce([{ objectType: 'INTERFACE', objectId: 'if-1' }])
      .mockResolvedValueOnce([{ count: 41 }]);

    const page = await repo.listByTag(TAG_A, { page: 3, pageSize: 20, objectType: 'INTERFACE' }, visible);

    expect(page).toEqual({
      data: [{ objectType: 'INTERFACE', objectId: 'if-1' }],
      meta: { page: 3, pageSize: 20, totalItems: 41, totalPages: 3 },
    });
    const [rows, count] = prisma.$queryRaw.mock.calls.map(rawSql);
    expect(rows.text.replace(/\s+/g, ' ')).toContain(
      'FROM "TagAssignment" ta WHERE ta."tagId" = $1 AND (ta."objectId" IN (SELECT id FROM "Device" WHERE "supplierId" = $2)) AND ta."objectType" = $3::"TagObjectType" ORDER BY ta."objectType" ASC, ta."objectId" ASC LIMIT $4 OFFSET $5',
    );
    expect(rows.values).toEqual([TAG_A, 'org-1', 'INTERFACE', 20, 40]);
    expect(count.text.replace(/\s+/g, ' ')).toContain('SELECT count(*)::int AS count FROM "TagAssignment" ta WHERE');
    expect(count.values).toEqual([TAG_A, 'org-1', 'INTERFACE']);
  });

  it('taggedIds resolves the objects carrying every tag through the shared subquery', async () => {
    prisma.$queryRaw.mockResolvedValue([{ objectId: 'vlan-1' }, { objectId: 'vlan-2' }]);

    await expect(repo.taggedIds('VLAN', [TAG_A, TAG_A])).resolves.toEqual(['vlan-1', 'vlan-2']);
    const [[query]] = prisma.$queryRaw.mock.calls;
    expect(query).toEqual(taggedObjectIds('VLAN', [TAG_A]));
  });
});

describe('taggedObjectIds', () => {
  it('builds an AND-semantics subquery over the deduplicated tag ids', () => {
    const sql = taggedObjectIds('INTERFACE', [TAG_A, TAG_B, TAG_A]);

    expect(sql.text.replace(/\s+/g, ' ')).toContain(
      'WHERE ta."objectType" = $1::"TagObjectType" AND ta."tagId" IN ($2,$3) GROUP BY ta."objectId" HAVING count(*) = $4',
    );
    expect(sql.values).toEqual(['INTERFACE', TAG_A, TAG_B, 2]);
  });

  it('returns an always-empty subquery when no tag ids are given', () => {
    const sql = taggedObjectIds('INTERFACE', []);

    expect(sql.text.replace(/\s+/g, ' ')).toContain('WHERE false');
    expect(sql.values).toEqual([]);
  });
});
