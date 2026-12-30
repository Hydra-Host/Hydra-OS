import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import {
  isSerializationConflict,
  Prisma,
  retrySerializationConflicts,
  TagObjectType,
  type PrismaClient,
  type TagAssignment,
} from '@repo/database';
import {
  buildPaginatedResponse,
  resolvePageSize,
  type PaginatedResult,
  type PaginationQuery,
} from '@repo/database/pagination';
import { tagSummarySelect, type TagSummaryRow } from './tag.repository';

export type TagAssignmentPrisma = Pick<PrismaClient, 'tagAssignment' | '$queryRaw' | '$transaction'>;

interface TagCounts {
  total: number;
  byObjectType: Partial<Record<TagObjectType, number>>;
}

export type TaggedObjectKey = Pick<TagAssignment, 'objectType' | 'objectId'>;

/** Subquery of the object ids the caller may see for one kind, e.g. `TAGGABLE_KINDS[type].visibleIds(org)`. */
export type VisibleIds = (objectType: TagObjectType) => Prisma.Sql;

/** Run inside the object's delete transaction: `objectId` is polymorphic with no FK, so the rows would outlive the object. */
export async function deleteObjectTagAssignments(
  tx: Pick<Prisma.TransactionClient, 'tagAssignment'>,
  objectType: TagObjectType,
  objectId: string,
): Promise<void> {
  await tx.tagAssignment.deleteMany({ where: { objectType, objectId } });
}

const ASSIGNMENT_PAGE_SIZE = 50;
const REPLACE_ATTEMPTS = 3;

function prismaErrorCode(error: unknown): string | null {
  return error instanceof Prisma.PrismaClientKnownRequestError ? error.code : null;
}

// `TagAssignment.objectId` is polymorphic (no Prisma relation to the tagged model), so every
// consumer resolves tags with a second query keyed by object id instead of an `include`.
export class TagAssignmentRepository {
  private readonly logger = new Logger(TagAssignmentRepository.name);

  constructor(private readonly prisma: TagAssignmentPrisma) {}

  async assign(tagId: string, objectType: TagObjectType, objectId: string): Promise<void> {
    await this.prisma.tagAssignment.createMany({ data: [{ tagId, objectType, objectId }], skipDuplicates: true });
  }

  async unassign(tagId: string, objectType: TagObjectType, objectId: string): Promise<void> {
    await this.prisma.tagAssignment.deleteMany({ where: { tagId, objectType, objectId } });
  }

  /** Sets one object's full tag set in one transaction; returns the diff for the audit log.
   * Assignments of tags outside `tagScope` are invisible to the caller and stay untouched. */
  async replaceForObject(
    objectType: TagObjectType,
    objectId: string,
    tagIds: string[],
    tagScope?: Prisma.TagWhereInput,
  ): Promise<{ added: string[]; removed: string[] }> {
    const next = [...new Set(tagIds)];
    const where = { objectType, objectId, ...(tagScope ? { tag: tagScope } : {}) };
    // Serializable: two replacements that diff the same snapshot and touch disjoint rows would both
    // commit under repeatable read (write skew); here the loser fails with a conflict and retries on a fresh read.
    let attempts = 0;
    try {
      return await retrySerializationConflicts(() => {
        attempts += 1;
        return this.prisma.$transaction(
          async (tx) => {
            const current = (await tx.tagAssignment.findMany({ where, select: { tagId: true } })).map(
              (row) => row.tagId,
            );
            const added = next.filter((id) => !current.includes(id));
            const removed = current.filter((id) => !next.includes(id));
            if (removed.length > 0) {
              await tx.tagAssignment.deleteMany({ where: { objectType, objectId, tagId: { in: removed } } });
            }
            if (added.length > 0) {
              await tx.tagAssignment.createMany({
                data: added.map((tagId) => ({ tagId, objectType, objectId })),
                skipDuplicates: true,
              });
            }
            return { added, removed };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      }, REPLACE_ATTEMPTS);
    } catch (error) {
      // The caller checked tag visibility before this transaction; a tag deleted in between fails the FK.
      if (prismaErrorCode(error) === 'P2003') {
        throw new BadRequestException('A tag was deleted while saving; reload and retry');
      }
      if (isSerializationConflict(error)) {
        this.logger.warn(`Tag replacement conflict exhausted ${attempts} attempts for ${objectType}:${objectId}`);
        throw new ConflictException('Concurrent tag update conflict; retry the request', { cause: error });
      }
      throw error;
    }
  }

  /** Ids of the tags carried by at least one visible object of any of `objectTypes`; feeds the list's type filter. */
  async tagIdsUsedOn(objectTypes: readonly TagObjectType[], visibleIds: VisibleIds): Promise<string[]> {
    if (objectTypes.length === 0) return [];
    // One UNION branch per type, for the same planner reason as attachCounts.
    const perType = objectTypes.map(
      (objectType) => Prisma.sql`
        SELECT ta."tagId" FROM "TagAssignment" ta
        WHERE ta."objectType" = ${objectType}::"TagObjectType" AND ta."objectId" IN (${visibleIds(objectType)})`,
    );
    const rows = await this.prisma.$queryRaw<Array<{ tagId: string }>>(Prisma.join(perType, ' UNION '));
    return rows.map((row) => row.tagId);
  }

  /** Visible objects of `objectType` carrying each tag, keyed by tag id; feeds the list-page tag filter. */
  async countByTagOn(objectType: TagObjectType, visible: Prisma.Sql): Promise<Map<string, number>> {
    const rows = await this.prisma.$queryRaw<Array<{ tagId: string; count: number }>>`
      SELECT ta."tagId", count(*)::int AS count FROM "TagAssignment" ta
      WHERE ta."objectType" = ${objectType}::"TagObjectType" AND (${visible})
      GROUP BY ta."tagId"
    `;
    return new Map(rows.map((row) => [row.tagId, row.count]));
  }

  // One grouped count per object type, unioned: a single query with an 8-way OR of IN-subselects makes
  // the planner hash every tenant's objects per branch and took ~28 s on 22k assignments; this runs in ~30 ms.
  async attachCounts<T extends { id: string }>(
    tags: T[],
    visibleIds: VisibleIds,
  ): Promise<Array<T & { counts: TagCounts }>> {
    const counts = new Map<string, TagCounts>(tags.map((tag) => [tag.id, { total: 0, byObjectType: {} }]));
    if (tags.length > 0) {
      const tagIds = Prisma.join([...counts.keys()]);
      const perType = Object.values(TagObjectType).map(
        (objectType) => Prisma.sql`
          SELECT ta."tagId", ta."objectType", count(*)::int AS count
          FROM "TagAssignment" ta
          WHERE ta."tagId" IN (${tagIds})
            AND ta."objectType" = ${objectType}::"TagObjectType"
            AND ta."objectId" IN (${visibleIds(objectType)})
          GROUP BY ta."tagId", ta."objectType"`,
      );
      const grouped = await this.prisma.$queryRaw<Array<{ tagId: string; objectType: TagObjectType; count: number }>>(
        Prisma.join(perType, ' UNION ALL '),
      );
      for (const row of grouped) {
        const entry = counts.get(row.tagId);
        if (!entry) continue;
        entry.total += row.count;
        entry.byObjectType[row.objectType] = row.count;
      }
    }
    return tags.map((tag) => ({ ...tag, counts: counts.get(tag.id) ?? { total: 0, byObjectType: {} } }));
  }

  async tagsByObject(
    objectType: TagObjectType,
    objectIds: string[],
    tagScope?: Prisma.TagWhereInput,
  ): Promise<Map<string, TagSummaryRow[]>> {
    const byObject = new Map<string, TagSummaryRow[]>();
    if (objectIds.length === 0) return byObject;

    const rows = await this.prisma.tagAssignment.findMany({
      where: { objectType, objectId: { in: objectIds }, ...(tagScope ? { tag: tagScope } : {}) },
      select: { objectId: true, tag: { select: tagSummarySelect } },
      orderBy: { tag: { name: 'asc' } },
    });
    for (const row of rows) {
      const tags = byObject.get(row.objectId);
      if (tags) tags.push(row.tag);
      else byObject.set(row.objectId, [row.tag]);
    }
    return byObject;
  }

  /** Ids carrying every tag in `tagIds`, for Prisma lists that cannot embed the `taggedObjectIds` subquery. */
  async taggedIds(objectType: TagObjectType, tagIds: string[]): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ objectId: string }>>(taggedObjectIds(objectType, tagIds));
    return rows.map((row) => row.objectId);
  }

  /** Pages one tag's assignments; `visible` is the same `ta`-alias predicate `attachCounts` takes. */
  async listByTag(
    tagId: string,
    query: PaginationQuery,
    visible: Prisma.Sql,
  ): Promise<PaginatedResult<TaggedObjectKey>> {
    const pageSize = resolvePageSize(query.pageSize, ASSIGNMENT_PAGE_SIZE);
    const offset = ((query.page ?? 1) - 1) * pageSize;
    const conditions = [Prisma.sql`ta."tagId" = ${tagId}`, Prisma.sql`(${visible})`];
    if (typeof query.objectType === 'string') {
      conditions.push(Prisma.sql`ta."objectType" = ${query.objectType}::"TagObjectType"`);
    }
    const where = Prisma.sql`FROM "TagAssignment" ta WHERE ${Prisma.join(conditions, ' AND ')}`;

    const [rows, counts] = await Promise.all([
      this.prisma.$queryRaw<TaggedObjectKey[]>`
        SELECT ta."objectType", ta."objectId" ${where}
        ORDER BY ta."objectType" ASC, ta."objectId" ASC
        LIMIT ${pageSize} OFFSET ${offset}
      `,
      this.prisma.$queryRaw<Array<{ count: number }>>`SELECT count(*)::int AS count ${where}`,
    ]);
    return buildPaginatedResponse(rows, counts[0]?.count ?? 0, query, ASSIGNMENT_PAGE_SIZE);
  }
}

// AND-semantics subquery for a list's `tagId[]` filter (carry every tag).
// SQL because a popular tag covers tens of thousands of objects, past Prisma's IN-list bind limit.
export function taggedObjectIds(objectType: TagObjectType, tagIds: string[]): Prisma.Sql {
  const unique = [...new Set(tagIds)];
  if (unique.length === 0) return Prisma.sql`SELECT NULL::text WHERE false`;
  return Prisma.sql`
    SELECT ta."objectId" FROM "TagAssignment" ta
    WHERE ta."objectType" = ${objectType}::"TagObjectType" AND ta."tagId" IN (${Prisma.join(unique)})
    GROUP BY ta."objectId" HAVING count(*) = ${unique.length}
  `;
}

/** Prisma `where` narrowing a page to objects carrying every given tag; empty when no tag filter is set. */
export async function taggedWhereClause(
  prisma: TagAssignmentPrisma,
  objectType: TagObjectType,
  tagIds: string[] | undefined,
): Promise<{ id?: { in: string[] } }> {
  if (!tagIds?.length) return {};
  return { id: { in: await new TagAssignmentRepository(prisma).taggedIds(objectType, tagIds) } };
}

export async function withTags<T extends { id: string }>(
  repository: Pick<TagAssignmentRepository, 'tagsByObject'>,
  objectType: TagObjectType,
  items: T[],
): Promise<Array<T & { tags: TagSummaryRow[] }>> {
  const tags = await repository.tagsByObject(
    objectType,
    items.map((item) => item.id),
  );
  return items.map((item) => ({ ...item, tags: tags.get(item.id) ?? [] }));
}
