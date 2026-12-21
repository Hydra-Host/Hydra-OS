import { isRecord, MIB_PER_GIB } from '@repo/utils';
import { describe, expect, it } from 'vitest';
import {
  buildPaginatedResponse,
  createPaginationConfig,
  defaultSortTerms,
  paginateQuery,
  parseFiltersString,
  parseListFilters,
  queryPillValues,
  resolveQueryFilters,
  resolveSortTerms,
  withListFilterRejection,
  type PaginationConfig,
  type PaginationQuery,
} from './paginate';

function makeDelegate(rows: unknown[] = [], total = rows.length) {
  const calls: { findMany?: Record<string, unknown>; count?: Record<string, unknown> } = {};
  return {
    calls,
    delegate: {
      findMany: (args: Record<string, unknown>) => {
        calls.findMany = args;
        return Promise.resolve(rows);
      },
      count: (args: Record<string, unknown>) => {
        calls.count = args;
        return Promise.resolve(total);
      },
    },
  };
}

const config: PaginationConfig = {
  searchableFields: ['name', 'user.email'],
  numericSearchFields: ['memory'],
  filterFields: { status: 'status', zone: 'zone.slug', side: ['localId', 'remoteId'] },
  sortableFields: {
    name: 'name',
    email: 'user.email',
    price: { field: 'price', nullsLast: true },
    id: 'id',
  },
  defaultSort: [
    { field: 'name', direction: 'asc' },
    { field: 'id', direction: 'asc' },
  ],
  defaultPageSize: 10,
  advancedFilterFields: {
    role: { prismaField: 'role', type: 'enum', allowedValues: ['Baremetal', 'Bridge'] },
    memory: { prismaField: 'memory', type: 'number' },
    createdAt: { prismaField: 'createdAt', type: 'date' },
    name: { prismaField: 'name', type: 'string' },
  },
};

async function args(query: PaginationQuery, cfg: PaginationConfig = config) {
  const { calls, delegate } = makeDelegate();
  await paginateQuery(delegate, query, cfg);
  return calls.findMany!;
}

describe('parseFiltersString', () => {
  it('parses pipe-delimited field:operator:value tuples', () => {
    expect(parseFiltersString('role:eq:Baremetal|memory:gt:32')).toEqual([
      { field: 'role', operator: 'eq', value: 'Baremetal' },
      { field: 'memory', operator: 'gt', value: '32' },
    ]);
  });

  it('rejoins values that themselves contain colons', () => {
    expect(parseFiltersString('createdAt:gte:2026-01-01T00:00:00Z')).toEqual([
      { field: 'createdAt', operator: 'gte', value: '2026-01-01T00:00:00Z' },
    ]);
  });

  it('drops malformed tuples, unknown operators, and empty parts', () => {
    expect(parseFiltersString('justfield|name:eq|name:like:x|:eq:x|name:eq:')).toEqual([]);
  });
});

describe('queryPillValues', () => {
  it('reads the enum values the pills keep for one field', () => {
    expect(queryPillValues('status:eq:past|zone:eq:x', 'status', ['active', 'past'])).toEqual(['past']);
    expect(queryPillValues('status:neq:past', 'status', ['active', 'past'])).toEqual(['active']);
    expect(queryPillValues(undefined, 'status', ['active', 'past'])).toBeUndefined();
  });
});

describe('parseListFilters', () => {
  const fields = {
    role: { type: 'string' as const, allowNone: true },
    stage: { type: 'enum' as const, allowedValues: ['Healthy', 'Unhealthy'] },
    count: { type: 'number' as const, integer: true },
    enabled: { type: 'boolean' as const },
  };

  it('keeps tuples that name a declared field with an operator its type takes', () => {
    expect(parseListFilters('role:eq:a|role:contains:b|stage:neq:Healthy|count:gte:2', fields)).toEqual({
      filters: [
        { field: 'role', operator: 'eq', value: 'a' },
        { field: 'role', operator: 'contains', value: 'b' },
        { field: 'stage', operator: 'neq', value: 'Healthy' },
        { field: 'count', operator: 'gte', value: '2' },
      ],
      issues: [],
    });
  });

  it.each([
    ['an unknown field', 'zoneId:eq:x', 'Unknown filter field "zoneId"'],
    ['a field in the wrong case', 'Role:eq:x', 'Unknown filter field "Role"'],
    ['an unknown operator', 'role:in:x', 'Unknown filter operator "in" on "role"'],
    ['an operator the string type does not take', 'role:gt:x', 'Operator "gt" is not supported on "role"'],
    ['an empty value', 'role:eq:', 'Malformed filter "role:eq:"'],
    ['a value outside a bounded set', 'stage:eq:Unknown', 'Invalid value "Unknown" for "stage"'],
    ['a fractional value on an integer field', 'count:gt:1.5', 'Invalid value "1.5" for "count"'],
    ['a non-numeric value on a number field', 'count:eq:abc', 'Invalid value "abc" for "count"'],
    ['__none__ with a non-equality operator', 'role:contains:__none__', 'not supported with __none__ on "role"'],
    ['an ordering operator on a boolean field', 'enabled:gt:Yes', 'Operator "gt" is not supported on "enabled"'],
    ['a non yes/no value on a boolean field', 'enabled:eq:maybe', 'Invalid value "maybe" for "enabled"'],
  ])('names the field in the issue for %s and keeps nothing', (_label, filters, issue) => {
    const result = parseListFilters(filters, fields);

    expect(result.filters).toEqual([]);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toContain(issue);
  });

  it('accepts __none__ with eq or neq on a field that allows it', () => {
    expect(parseListFilters('role:eq:__none__|role:neq:__none__', fields)).toEqual({
      filters: [
        { field: 'role', operator: 'eq', value: '__none__' },
        { field: 'role', operator: 'neq', value: '__none__' },
      ],
      issues: [],
    });
  });

  it('reports every bad tuple, not just the first', () => {
    expect(parseListFilters('role:eq:a|nope:eq:x|stage:gt:x', fields).issues).toHaveLength(2);
  });
});

describe('buildPaginatedResponse', () => {
  it('defaults to page 1 / pageSize 20 and computes totalPages with ceiling', () => {
    const result = buildPaginatedResponse(['a'], 41, {});
    expect(result.meta).toEqual({ page: 1, pageSize: 20, totalItems: 41, totalPages: 3 });
  });

  it('echoes explicit page/pageSize and honors the config defaultPageSize', () => {
    expect(buildPaginatedResponse([], 100, { page: 3, pageSize: 25 }).meta).toEqual({
      page: 3,
      pageSize: 25,
      totalItems: 100,
      totalPages: 4,
    });
    expect(buildPaginatedResponse([], 100, {}, 10).meta.pageSize).toBe(10);
  });

  it('rejects non-positive pageSize so totalPages stays finite', () => {
    const result = buildPaginatedResponse([], 10, { pageSize: 0 }, 5);
    expect(result.meta.pageSize).toBe(5);
    expect(result.meta.totalPages).toBe(2);
  });
});

describe('paginateQuery: paging', () => {
  it('defaults to page 1 with the config page size', async () => {
    const a = await args({});
    expect(a.skip).toBe(0);
    expect(a.take).toBe(10);
  });

  it('translates page/pageSize into skip/take', async () => {
    const a = await args({ page: 3, pageSize: 25 });
    expect(a.skip).toBe(50);
    expect(a.take).toBe(25);
  });

  it('clamps non-positive pageSize for skip/take as well as the envelope', async () => {
    const a = await args({ pageSize: 0 });
    expect(a.take).toBe(10);
    expect(a.skip).toBe(0);
    const { delegate } = makeDelegate([], 0);
    const result = await paginateQuery(delegate, { pageSize: 0 }, config);
    expect(result.meta.pageSize).toBe(10);
  });

  it('returns the envelope built from findMany rows and count', async () => {
    const rows = [{ id: '1' }, { id: '2' }];
    const { delegate } = makeDelegate(rows, 12);
    const result = await paginateQuery(delegate, { page: 2, pageSize: 2 }, config);
    expect(result.data).toBe(rows);
    expect(result.meta).toEqual({ page: 2, pageSize: 2, totalItems: 12, totalPages: 6 });
  });
});

describe('resolveSortTerms', () => {
  const sortableFields = { name: 'name', email: 'user.email', price: { field: 'price', nullsLast: true } };

  it('returns no terms for an empty sort string', () => {
    expect(resolveSortTerms('', sortableFields)).toEqual([]);
  });

  it('maps sort keys to their prisma field, coerces direction and carries nullsLast', () => {
    expect(resolveSortTerms('email:sideways, price:desc', sortableFields)).toEqual([
      { field: 'user.email', direction: 'asc', nullsLast: false },
      { field: 'price', direction: 'desc', nullsLast: true },
    ]);
  });

  it('drops sort keys that are not allowlisted', () => {
    expect(resolveSortTerms('hackerField:desc,name:asc', sortableFields)).toEqual([
      { field: 'name', direction: 'asc', nullsLast: false },
    ]);
  });
});

describe('defaultSortTerms', () => {
  it('resolves default sort keys through sortableFields and keeps unmapped keys verbatim', () => {
    const config: PaginationConfig = {
      searchableFields: [],
      sortableFields: { created: 'createdAt', price: { field: 'price', nullsLast: true } },
      defaultSort: [
        { field: 'created', direction: 'desc' },
        { field: 'price', direction: 'asc' },
        { field: 'id', direction: 'asc' },
      ],
    };
    expect(defaultSortTerms(config)).toEqual([
      { field: 'createdAt', direction: 'desc', nullsLast: false },
      { field: 'price', direction: 'asc', nullsLast: true },
      { field: 'id', direction: 'asc', nullsLast: false },
    ]);
  });
});

describe('paginateQuery: sorting', () => {
  it('applies the default sort when no sort param is given', async () => {
    const a = await args({});
    expect(a.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
  });

  it('allowlists sort fields — an unrecognized field falls back to the default sort', async () => {
    const a = await args({ sort: 'hackerField:desc' });
    expect(a.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
  });

  it('builds nested orderBy for dot paths and coerces unknown directions to asc', async () => {
    const a = await args({ sort: 'email:sideways' });
    expect(a.orderBy).toEqual([{ user: { email: 'asc' } }, { name: 'asc' }, { id: 'asc' }]);
  });

  it('appends only the default tie-breakers the user sort does not already cover', async () => {
    const a = await args({ sort: 'name:desc' });
    expect(a.orderBy).toEqual([{ name: 'desc' }, { id: 'asc' }]);
  });

  it('uses extended nulls-last syntax for sortable entries flagged nullsLast', async () => {
    const a = await args({ sort: 'price:desc' });
    expect(a.orderBy).toEqual([{ price: { sort: 'desc', nulls: 'last' } }, { name: 'asc' }, { id: 'asc' }]);
  });
});

const tieBreakConfig: PaginationConfig = {
  searchableFields: ['name'],
  sortableFields: { name: 'name', id: 'id', zoneId: 'zone.id' },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  defaultPageSize: 10,
};

type TiedRow = { id: string; name: string };

function flatOrderTerms(orderBy: unknown): { field: string; descending: boolean }[] {
  if (!Array.isArray(orderBy)) throw new Error(`unsupported orderBy: ${JSON.stringify(orderBy)}`);
  const terms: { field: string; descending: boolean }[] = [];
  for (const entry of orderBy) {
    if (!isRecord(entry)) throw new Error(`unsupported orderBy entry: ${JSON.stringify(entry)}`);
    for (const [field, direction] of Object.entries(entry)) {
      if (direction !== 'asc' && direction !== 'desc') {
        throw new Error(`unsupported orderBy entry: ${JSON.stringify(entry)}`);
      }
      terms.push({ field, descending: direction === 'desc' });
    }
  }
  return terms;
}

function unstablySortedDelegate(rows: TiedRow[]) {
  let callCount = 0;
  const fieldValue = (row: TiedRow, field: string) => (field === 'id' ? row.id : row.name);
  return {
    findMany: (findManyArgs: Record<string, unknown>) => {
      const terms = flatOrderTerms(findManyArgs.orderBy);
      const arrival = callCount++ === 0 ? [...rows] : [...rows].reverse();
      const sorted = arrival.sort((left, right) => {
        for (const { field, descending } of terms) {
          const l = fieldValue(left, field);
          const r = fieldValue(right, field);
          if (l !== r) return (l < r ? -1 : 1) * (descending ? -1 : 1);
        }
        return 0;
      });
      const skip = typeof findManyArgs.skip === 'number' ? findManyArgs.skip : 0;
      const take = typeof findManyArgs.take === 'number' ? findManyArgs.take : sorted.length;
      return Promise.resolve(sorted.slice(skip, skip + take));
    },
    count: () => Promise.resolve(rows.length),
  };
}

describe('flatOrderTerms', () => {
  it('reads flat column terms', () => {
    expect(flatOrderTerms([{ name: 'desc' }, { id: 'asc' }])).toEqual([
      { field: 'name', descending: true },
      { field: 'id', descending: false },
    ]);
  });

  it.each([
    ['a nested relation term', [{ zone: { id: 'asc' } }]],
    ['a nulls-last term', [{ price: { sort: 'desc', nulls: 'last' } }]],
  ])('refuses %s instead of mis-reading it', (_label, orderBy) => {
    expect(() => flatOrderTerms(orderBy)).toThrow('unsupported orderBy entry');
  });
});

describe('paginateQuery: unique tiebreak', () => {
  it('ends a non-unique default sort with an id tiebreaker', async () => {
    const a = await args({}, tieBreakConfig);
    expect(a.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
  });

  it('ends a non-unique user sort with an id tiebreaker', async () => {
    const a = await args({ sort: 'name:desc' }, tieBreakConfig);
    expect(a.orderBy).toEqual([{ name: 'desc' }, { id: 'asc' }]);
  });

  it('adds no second id term when the user sort already orders by id', async () => {
    const a = await args({ sort: 'id:desc' }, tieBreakConfig);
    expect(a.orderBy).toEqual([{ id: 'desc' }, { name: 'asc' }]);
  });

  it("keeps a default sort's own id direction instead of appending asc", async () => {
    const a = await args(
      {},
      {
        ...tieBreakConfig,
        defaultSort: [
          { field: 'name', direction: 'asc' },
          { field: 'id', direction: 'desc' },
        ],
      },
    );
    expect(a.orderBy).toEqual([{ name: 'asc' }, { id: 'desc' }]);
  });

  it('treats a nested relation id as non-unique and still appends the tiebreaker', async () => {
    const a = await args({ sort: 'zoneId:asc' }, tieBreakConfig);
    expect(a.orderBy).toEqual([{ zone: { id: 'asc' } }, { name: 'asc' }, { id: 'asc' }]);
  });

  it('walks every tied row exactly once when the backing order between pages changes', async () => {
    const rows: TiedRow[] = [
      { id: 'a', name: 'gpu-001' },
      { id: 'b', name: 'gpu-001' },
      { id: 'c', name: 'gpu-001' },
      { id: 'd', name: 'gpu-001' },
    ];
    const delegate = unstablySortedDelegate(rows);

    const first = await paginateQuery<TiedRow>(delegate, { page: 1, pageSize: 2 }, tieBreakConfig);
    const second = await paginateQuery<TiedRow>(delegate, { page: 2, pageSize: 2 }, tieBreakConfig);

    expect([...first.data, ...second.data].map((row) => row.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('paginateQuery: search and simple filters', () => {
  it('ORs case-insensitive contains across searchable fields', async () => {
    const a = await args({ search: 'gpu' });
    expect(a.where).toEqual({
      AND: [
        {
          OR: [
            { name: { contains: 'gpu', mode: 'insensitive' } },
            { user: { email: { contains: 'gpu', mode: 'insensitive' } } },
          ],
        },
      ],
    });
  });

  it('escapes % _ and \\ in the search text so every searchable field matches it literally', async () => {
    const a = await args({ search: '5%_\\' });
    expect(a.where).toEqual({
      AND: [
        {
          OR: [
            { name: { contains: '5\\%\\_\\\\', mode: 'insensitive' } },
            { user: { email: { contains: '5\\%\\_\\\\', mode: 'insensitive' } } },
          ],
        },
      ],
    });
  });

  it('adds numeric equality conditions when the search term parses as a number', async () => {
    const a = await args({ search: '64' });
    const and = (a.where as { AND: Array<{ OR: unknown[] }> }).AND;
    expect(and[0]?.OR).toContainEqual({ memory: 64 });
  });

  it('applies filterFields as nested exact matches, skipping empty values', async () => {
    const a = await args({ status: 'active', zone: 'us-east', search: undefined });
    expect(a.where).toEqual({ AND: [{ status: 'active' }, { zone: { slug: 'us-east' } }] });

    const empty = await args({ status: '' });
    expect(empty.where).toEqual({});
  });

  it('ORs a filterField that lists several paths', async () => {
    const a = await args({ side: 'x-1' });
    expect(a.where).toEqual({ AND: [{ OR: [{ localId: 'x-1' }, { remoteId: 'x-1' }] }] });
  });
});

describe('paginateQuery: advanced filters', () => {
  it('ORs multiple eq values on the same field and enforces allowedValues', async () => {
    const a = await args({ filters: 'role:eq:Baremetal|role:eq:Bridge|role:eq:Superuser' });
    expect(a.where).toEqual({
      AND: [{ OR: [{ role: 'Baremetal' }, { role: 'Bridge' }] }],
    });
  });

  it('enforces allowedValues on neq too, so an out-of-enum value never reaches prisma', async () => {
    const a = await args({ filters: 'role:neq:Superuser|role:neq:Bridge' });
    expect(a.where).toEqual({ AND: [{ role: { not: 'Bridge' } }] });
  });

  it('drops operators the field type cannot compile, such as contains or gt on an enum', async () => {
    const a = await args({ filters: 'role:contains:Bare|role:gt:Baremetal|role:eq:Bridge' });
    expect(a.where).toEqual({ AND: [{ role: 'Bridge' }] });
  });

  it('drops contains on a number field rather than handing prisma an unsupported operator', async () => {
    const a = await args({ filters: 'memory:contains:32' });
    expect(a.where).toEqual({});
  });

  it('coerces number and date fields, dropping values that fail coercion', async () => {
    const a = await args({ filters: 'memory:gt:32|memory:lt:notanumber|createdAt:gte:2026-01-01' });
    expect(a.where).toEqual({
      AND: [{ memory: { gt: 32 } }, { createdAt: { gte: new Date('2026-01-01') } }],
    });
  });

  it('treats string eq/contains as case-insensitive and ignores unconfigured fields', async () => {
    const a = await args({ filters: 'name:contains:h100|name:eq:exact|nosuchfield:eq:x' });
    expect(a.where).toEqual({
      AND: [{ name: { equals: 'exact', mode: 'insensitive' } }, { name: { contains: 'h100', mode: 'insensitive' } }],
    });
  });

  it('compiles optionalRelation neq as NOT of the positive match so missing relations stay included', async () => {
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        ...config.advancedFilterFields,
        bridgeVersion: { prismaField: 'bridge.bridgeVersion', type: 'string', optionalRelation: true },
        lastSeenAt: { prismaField: 'bridge.lastSeenAt', type: 'date', optionalRelation: true },
      },
    };
    const a = await args({ filters: 'bridgeVersion:neq:v1.4.2|lastSeenAt:neq:2026-01-01' }, cfg);
    expect(a.where).toEqual({
      AND: [
        { NOT: { bridge: { bridgeVersion: { equals: 'v1.4.2', mode: 'insensitive' } } } },
        { NOT: { bridge: { lastSeenAt: new Date('2026-01-01') } } },
      ],
    });
  });

  describe('relationLiveWhere on a to-many path', () => {
    const live = { deletedAt: null };
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        zone: { prismaField: 'terminations.some.zone.name', type: 'string', relationLiveWhere: live },
        plain: { prismaField: 'terminations.some.zone.name', type: 'string' },
        speed: { prismaField: 'terminations.some.speed', type: 'number', valueMultiplier: 10, relationLiveWhere: live },
      },
    };

    it('ANDs the pinned filter inside the some for eq', async () => {
      const a = await args({ filters: 'zone:eq:ams' }, cfg);
      expect(a.where).toEqual({
        AND: [{ terminations: { some: { AND: [live, { zone: { name: { equals: 'ams', mode: 'insensitive' } } }] } } }],
      });
    });

    it('pins every branch of a multi-value eq', async () => {
      const a = await args({ filters: 'zone:eq:ams|zone:eq:fra' }, cfg);
      expect(a.where).toEqual({
        AND: [
          {
            OR: [
              { terminations: { some: { AND: [live, { zone: { name: { equals: 'ams', mode: 'insensitive' } } }] } } },
              { terminations: { some: { AND: [live, { zone: { name: { equals: 'fra', mode: 'insensitive' } } }] } } },
            ],
          },
        ],
      });
    });

    it('pins contains', async () => {
      const a = await args({ filters: 'zone:contains:am' }, cfg);
      expect(a.where).toEqual({
        AND: [{ terminations: { some: { AND: [live, { zone: { name: { contains: 'am', mode: 'insensitive' } } }] } } }],
      });
    });

    it('pins both sides of a bucketed number neq, which compiles to a top-level OR', async () => {
      const a = await args({ filters: 'speed:neq:100' }, cfg);
      expect(a.where).toEqual({
        AND: [
          {
            OR: [
              { terminations: { some: { AND: [live, { speed: { lt: 995 } }] } } },
              { terminations: { some: { AND: [live, { speed: { gte: 1005 } }] } } },
            ],
          },
        ],
      });
    });

    it('compiles a field without relationLiveWhere as before', async () => {
      const a = await args({ filters: 'plain:eq:ams' }, cfg);
      expect(a.where).toEqual({
        AND: [{ terminations: { some: { zone: { name: { equals: 'ams', mode: 'insensitive' } } } } }],
      });
    });

    it('pins inside the some segment, not inside a relation whose name starts with some', async () => {
      const nested: PaginationConfig = {
        ...config,
        advancedFilterFields: {
          side: { prismaField: 'owner.someSides.some.name', type: 'string', relationLiveWhere: live },
        },
      };
      const a = await args({ filters: 'side:eq:A' }, nested);
      expect(a.where).toEqual({
        AND: [{ owner: { someSides: { some: { AND: [live, { name: { equals: 'A', mode: 'insensitive' } }] } } } }],
      });
    });

    it('pins the null branch of a nullable neq inside the same some as the value branch', async () => {
      const nullable: PaginationConfig = {
        ...config,
        advancedFilterFields: {
          zone: { prismaField: 'terminations.some.zone.name', type: 'string', nullable: true, relationLiveWhere: live },
        },
      };

      expect((await args({ filters: 'zone:neq:ams' }, nullable)).where).toEqual({
        AND: [
          {
            OR: [
              { terminations: { some: { AND: [live, { zone: { name: { not: 'ams', mode: 'insensitive' } } }] } } },
              { terminations: { some: { AND: [live, { zone: { name: null } }] } } },
            ],
          },
        ],
      });
    });

    it('accepts a to-one path in createPaginationConfig and refuses an every or none path', () => {
      const build = (prismaField: string) =>
        createPaginationConfig<'name'>({
          searchableFields: ['name'],
          sortableFields: { name: 'name' },
          defaultSort: [{ field: 'name', direction: 'asc' }],
          advancedFilterFields: { f: { prismaField, type: 'string', relationLiveWhere: live } },
        });

      expect(() => build('rackAssignment.rack.name')).not.toThrow();
      expect(() => build('terminations.every.zone.name')).toThrow(
        'relationLiveWhere on "terminations.every.zone.name" needs a rel.some.* or a to-one path',
      );
      expect(() => build('terminations.none.zone.name')).toThrow('needs a rel.some.* or a to-one path');
    });
  });

  it('keeps missing optional relations while negating the scaled memory bucket', async () => {
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        memory: {
          prismaField: 'memoryConfig.totalSizeMb',
          type: 'number',
          optionalRelation: true,
          valueMultiplier: MIB_PER_GIB,
        },
      },
    };
    const a = await args({ filters: 'memory:neq:64' }, cfg);
    expect(a.where).toEqual({
      AND: [{ NOT: { memoryConfig: { totalSizeMb: { gte: 65024, lt: 66048 } } } }],
    });
  });

  it('compiles an absent pill to a to-one relation null check', async () => {
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: { unracked: { prismaField: 'rackAssignment', type: 'absent' } },
    };
    expect((await args({ filters: 'unracked:eq:Yes' }, cfg)).where).toEqual({
      AND: [{ rackAssignment: { is: null } }],
    });
    expect((await args({ filters: 'unracked:eq:No' }, cfg)).where).toEqual({
      AND: [{ rackAssignment: { isNot: null } }],
    });
    expect((await args({ filters: 'unracked:neq:Yes' }, cfg)).where).toEqual({
      AND: [{ rackAssignment: { isNot: null } }],
    });
  });

  it('compiles a yes/no pill on a boolean column to the wanted value', async () => {
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: { enabled: { prismaField: 'enabled', type: 'boolean' } },
    };
    expect((await args({ filters: 'enabled:eq:Yes' }, cfg)).where).toEqual({ AND: [{ enabled: true }] });
    expect((await args({ filters: 'enabled:eq:No' }, cfg)).where).toEqual({ AND: [{ enabled: false }] });
    expect((await args({ filters: 'enabled:neq:Yes' }, cfg)).where).toEqual({ AND: [{ enabled: false }] });
  });

  it('keeps optionalRelation eq as a nested filter that requires the relation', async () => {
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        bridgeVersion: { prismaField: 'bridge.bridgeVersion', type: 'string', optionalRelation: true },
      },
    };
    const a = await args({ filters: 'bridgeVersion:eq:v1.4.2' }, cfg);
    expect(a.where).toEqual({
      AND: [{ bridge: { bridgeVersion: { equals: 'v1.4.2', mode: 'insensitive' } } }],
    });
  });

  it('does not rewrite neq on to-many some-paths even when optionalRelation is set', async () => {
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        gpuModel: { prismaField: 'gpus.some.model', type: 'string', optionalRelation: true },
      },
    };
    const a = await args({ filters: 'gpuModel:neq:A100' }, cfg);
    expect(a.where).toEqual({
      AND: [{ gpus: { some: { model: { not: 'A100', mode: 'insensitive' } } } }],
    });
  });

  describe('relationLiveWhere', () => {
    const live = { deletedAt: null };
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        rack: {
          prismaField: 'rackAssignment.rack.name',
          type: 'string',
          optionalRelation: true,
          relationLiveWhere: live,
        },
        unracked: { prismaField: 'rackAssignment', type: 'absent', relationLiveWhere: live },
      },
    };

    it('reads an absent pill through the live row: Yes means no live row, No means one', async () => {
      expect((await args({ filters: 'unracked:eq:Yes' }, cfg)).where).toEqual({
        AND: [{ NOT: { rackAssignment: { is: live } } }],
      });
      expect((await args({ filters: 'unracked:eq:No' }, cfg)).where).toEqual({
        AND: [{ rackAssignment: { is: live } }],
      });
      expect((await args({ filters: 'unracked:neq:Yes' }, cfg)).where).toEqual({
        AND: [{ rackAssignment: { is: live } }],
      });
    });

    it('requires the live row next to a string eq on the relation path', async () => {
      const a = await args({ filters: 'rack:eq:R1' }, cfg);
      expect(a.where).toEqual({
        AND: [
          {
            AND: [
              { rackAssignment: { rack: { name: { equals: 'R1', mode: 'insensitive' } } } },
              { rackAssignment: { is: live } },
            ],
          },
        ],
      });
    });

    it('keeps devices without a live row on neq by negating the live positive match', async () => {
      const a = await args({ filters: 'rack:neq:R1' }, cfg);
      expect(a.where).toEqual({
        AND: [
          {
            NOT: {
              AND: [
                { rackAssignment: { rack: { name: { equals: 'R1', mode: 'insensitive' } } } },
                { rackAssignment: { is: live } },
              ],
            },
          },
        ],
      });
    });

    it('pins the null branch of a nullable neq on a to-one path to the live row too', async () => {
      const nullable: PaginationConfig = {
        ...config,
        advancedFilterFields: {
          rack: { prismaField: 'rackAssignment.rack.name', type: 'string', nullable: true, relationLiveWhere: live },
        },
      };
      const rackIs = (name: unknown) => ({ rackAssignment: { rack: { name } } });
      const liveRow = { rackAssignment: { is: live } };

      expect((await args({ filters: 'rack:neq:R1' }, nullable)).where).toEqual({
        AND: [
          {
            OR: [{ AND: [rackIs({ not: 'R1', mode: 'insensitive' }), liveRow] }, { AND: [rackIs(null), liveRow] }],
          },
        ],
      });
    });

    it('drops an unsupported operator on an absent pill instead of matching everything', async () => {
      expect((await args({ filters: 'unracked:contains:Yes' }, cfg)).where).toEqual({});
    });
  });

  it('maps GB memory filters to the rounded MiB bucket', async () => {
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        memory: { prismaField: 'memoryConfig.totalSizeMb', type: 'number', valueMultiplier: MIB_PER_GIB },
      },
    };
    const a = await args({ filters: 'memory:eq:128|memory:neq:64|memory:gte:256' }, cfg);
    expect(a.where).toEqual({
      AND: [
        { memoryConfig: { totalSizeMb: { gte: 130560, lt: 131584 } } },
        {
          OR: [{ memoryConfig: { totalSizeMb: { lt: 65024 } } }, { memoryConfig: { totalSizeMb: { gte: 66048 } } }],
        },
        { memoryConfig: { totalSizeMb: { gte: 262144 } } },
      ],
    });
  });

  it('ORs multiple scaled memory buckets', async () => {
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        memory: { prismaField: 'memoryConfig.totalSizeMb', type: 'number', valueMultiplier: MIB_PER_GIB },
      },
    };
    const a = await args({ filters: 'memory:eq:64|memory:eq:128' }, cfg);
    expect(a.where).toEqual({
      AND: [
        {
          OR: [
            { memoryConfig: { totalSizeMb: { gte: 65024, lt: 66048 } } },
            { memoryConfig: { totalSizeMb: { gte: 130560, lt: 131584 } } },
          ],
        },
      ],
    });
  });
});

describe('paginateQuery: base args merging', () => {
  it('merges the base where with pagination conditions under AND and preserves include/select', async () => {
    const { calls, delegate } = makeDelegate();
    await paginateQuery(delegate, { search: 'gpu' }, config, {
      where: { organizationId: 'org-1', AND: [{ deletedAt: null }] },
      include: { user: true },
    });

    expect(calls.findMany!.include).toEqual({ user: true });
    expect(calls.findMany!.where).toEqual({
      organizationId: 'org-1',
      AND: [
        { deletedAt: null },
        {
          OR: [
            { name: { contains: 'gpu', mode: 'insensitive' } },
            { user: { email: { contains: 'gpu', mode: 'insensitive' } } },
          ],
        },
      ],
    });
    expect(calls.count).toEqual({ where: calls.findMany!.where });
  });
});

describe('createPaginationConfig', () => {
  it('returns the config unchanged (compile-time helper only)', () => {
    const cfg = createPaginationConfig<'name' | 'id'>({
      searchableFields: ['name'],
      filterFields: { name: 'name' },
      sortableFields: { name: 'name' },
      defaultSort: [{ field: 'name', direction: 'asc' }],
      defaultPageSize: 5,
    });
    expect(cfg.defaultPageSize).toBe(5);
    expect(cfg.searchableFields).toEqual(['name']);
  });

  it('accepts a pill set to undefined to drop one it spreads in', () => {
    const spread = { status: { prismaField: 'status', type: 'string' as const } };
    // apps/api builds without strictNullChecks, so its configs can hold an undefined pill.
    const fields = { ...spread, status: undefined, name: { prismaField: 'name', type: 'string' } };
    const build = () =>
      createPaginationConfig<'name'>({
        searchableFields: ['name'],
        sortableFields: { name: 'name' },
        defaultSort: [{ field: 'name', direction: 'asc' }],
        advancedFilterFields: fields as unknown as NonNullable<PaginationConfig['advancedFilterFields']>,
      });

    expect(build).not.toThrow();
    expect(build().advancedFilterFields?.status).toBeUndefined();
  });
});

describe('paginateQuery: literal string filters and __none__', () => {
  const roleConfig: PaginationConfig = {
    searchableFields: [],
    sortableFields: {},
    defaultSort: [],
    advancedFilterFields: { role: { prismaField: 'server.role', type: 'string', allowNone: true } },
  };
  const literalConfig: PaginationConfig = { ...roleConfig, literalStringFilters: true };

  it('escapes the ILIKE wildcards in string eq and neq when the route opts in', async () => {
    const a = await args({ filters: 'role:eq:storage_server|role:neq:100%\\x' }, literalConfig);

    expect(a.where).toEqual({
      AND: [
        { server: { role: { equals: 'storage\\_server', mode: 'insensitive' } } },
        { server: { role: { not: '100\\%\\\\x', mode: 'insensitive' } } },
      ],
    });
  });

  it('leaves string eq values unescaped on routes that do not opt in', async () => {
    const a = await args({ filters: 'role:eq:storage_server' }, roleConfig);

    expect(a.where).toEqual({ AND: [{ server: { role: { equals: 'storage_server', mode: 'insensitive' } } }] });
  });

  it('keeps contains a literal substring match by escaping the ILIKE wildcards on every route', async () => {
    const a = await args({ filters: 'role:contains:a_b' }, roleConfig);

    expect(a.where).toEqual({ AND: [{ server: { role: { contains: 'a\\_b', mode: 'insensitive' } } }] });
  });

  it('selects null or empty values inside the relation for eq:__none__', async () => {
    const a = await args({ filters: 'role:eq:__none__' }, literalConfig);

    expect(a.where).toEqual({ AND: [{ server: { OR: [{ role: null }, { role: '' }] } }] });
  });

  it('negates the unset match inside the relation for neq:__none__', async () => {
    const a = await args({ filters: 'role:neq:__none__' }, literalConfig);

    expect(a.where).toEqual({ AND: [{ server: { NOT: { OR: [{ role: null }, { role: '' }] } } }] });
  });

  it('ORs __none__ with a named value on the same field', async () => {
    const a = await args({ filters: 'role:eq:__none__|role:eq:ufm' }, literalConfig);

    expect(a.where).toEqual({
      AND: [
        {
          OR: [
            { server: { OR: [{ role: null }, { role: '' }] } },
            { server: { role: { equals: 'ufm', mode: 'insensitive' } } },
          ],
        },
      ],
    });
  });

  it('keeps eq:__none__ on a bounded field instead of dropping it as an unlisted value', async () => {
    const boundedConfig: PaginationConfig = {
      ...roleConfig,
      advancedFilterFields: {
        role: { prismaField: 'server.role', type: 'string', allowedValues: ['ufm'], allowNone: true },
      },
    };
    const a = await args({ filters: 'role:eq:__none__' }, boundedConfig);

    expect(a.where).toEqual({ AND: [{ server: { OR: [{ role: null }, { role: '' }] } }] });
  });

  it('matches __none__ on an enum field as null alone, since Prisma rejects an empty enum value', async () => {
    const enumConfig: PaginationConfig = {
      ...roleConfig,
      advancedFilterFields: {
        role: { prismaField: 'server.role', type: 'enum', allowedValues: ['ufm'], allowNone: true },
      },
    };
    const eq = await args({ filters: 'role:eq:__none__' }, enumConfig);
    const neq = await args({ filters: 'role:neq:__none__' }, enumConfig);

    expect(eq.where).toEqual({ AND: [{ server: { role: null } }] });
    expect(neq.where).toEqual({ AND: [{ server: { NOT: { role: null } } }] });
  });

  it('keeps null rows on neq of a nullable field but not on neq:__none__', async () => {
    const nullableConfig: PaginationConfig = {
      ...literalConfig,
      advancedFilterFields: {
        role: { prismaField: 'server.role', type: 'string', allowNone: true, nullable: true },
      },
    };
    const named = await args({ filters: 'role:neq:ufm' }, nullableConfig);
    const none = await args({ filters: 'role:neq:__none__' }, nullableConfig);

    expect(named.where).toEqual({
      AND: [{ OR: [{ server: { role: { not: 'ufm', mode: 'insensitive' } } }, { server: { role: null } }] }],
    });
    expect(none.where).toEqual({ AND: [{ server: { NOT: { OR: [{ role: null }, { role: '' }] } } }] });
  });

  it('matches __none__ as a literal value on a field that does not allow it', async () => {
    const a = await args({ filters: 'name:eq:__none__' });

    expect(a.where).toEqual({ AND: [{ name: { equals: '__none__', mode: 'insensitive' } }] });
  });
});

describe('resolveQueryFilters', () => {
  class Rejected extends Error {
    constructor(readonly issues: string[]) {
      super(issues.join('; '));
    }
  }
  const strictly = <T>(run: () => T): T =>
    withListFilterRejection((issues) => {
      throw new Rejected(issues);
    }, run);
  const rejection = (run: () => unknown) => {
    try {
      strictly(run);
    } catch (error) {
      if (error instanceof Rejected) return error.issues;
      throw error;
    }
    return undefined;
  };

  describe('lenient, as hub lists document', () => {
    it('drops an unknown field and a disallowed enum value', () => {
      expect(resolveQueryFilters('role:eq:Superuser|nope:eq:x|role:eq:Bridge', config)).toEqual([
        { field: 'role', operator: 'eq', value: 'Bridge' },
      ]);
    });

    it('drops a field named after an Object.prototype member instead of throwing', () => {
      expect(resolveQueryFilters('constructor:eq:x|__proto__:eq:x|toString:eq:x|role:eq:Bridge', config)).toEqual([
        { field: 'role', operator: 'eq', value: 'Bridge' },
      ]);
    });

    it('drops every tuple when the list has no advanced filter fields', () => {
      expect(resolveQueryFilters('nope:eq:x', { advancedFilterFields: undefined })).toEqual([]);
    });
  });

  describe('strict', () => {
    it('refuses an unknown field, naming it', () => {
      expect(rejection(() => resolveQueryFilters('nope:eq:x', config))).toEqual([
        'Unknown filter field "nope"; filterable fields: role, memory, createdAt, name',
      ]);
    });

    it('refuses any tuple on a list with no filterable fields', () => {
      expect(rejection(() => resolveQueryFilters('nope:eq:x', {}))).toEqual([
        'Unknown filter field "nope"; filterable fields: none',
      ]);
    });

    it('refuses a disallowed enum value, an unsupported operator and a malformed tuple', () => {
      expect(rejection(() => resolveQueryFilters('role:eq:Superuser|role:gt:Bridge|role', config))).toHaveLength(3);
    });

    it('refuses a value that fails coercion instead of dropping it', () => {
      expect(rejection(() => resolveQueryFilters('memory:lt:notanumber', config))).toHaveLength(1);
    });

    it('accepts a caller-applied field without compiling it', () => {
      const cfg = { ...config, callerFilterFields: { status: { type: 'enum', allowedValues: ['active'] } } } as const;
      expect(strictly(() => resolveQueryFilters('status:eq:active|role:eq:Bridge', cfg))).toEqual([
        { field: 'role', operator: 'eq', value: 'Bridge' },
      ]);
      expect(rejection(() => resolveQueryFilters('status:eq:gone', cfg))).toHaveLength(1);
    });

    it('accepts the empty and absent filters', () => {
      expect(strictly(() => resolveQueryFilters('', config))).toEqual([]);
      expect(strictly(() => resolveQueryFilters(undefined, config))).toEqual([]);
    });

    it('refuses before the list queries', async () => {
      const { calls, delegate } = makeDelegate();
      await expect(strictly(() => paginateQuery(delegate, { filters: 'nope:eq:x' }, config))).rejects.toBeInstanceOf(
        Rejected,
      );
      expect(calls.findMany).toBeUndefined();
    });

    it('still compiles valid tuples', async () => {
      const a = await strictly(() => args({ filters: 'role:eq:Baremetal|memory:gt:32' }));
      expect(a.where).toEqual({ AND: [{ role: 'Baremetal' }, { memory: { gt: 32 } }] });
    });

    it('refuses inside an await of the run, where a request handler lists', async () => {
      const issues = await strictly(async () => {
        await Promise.resolve();
        try {
          resolveQueryFilters('nope:eq:x', config);
        } catch (error) {
          return error instanceof Rejected ? error.issues : undefined;
        }
        return undefined;
      });
      expect(issues).toHaveLength(1);
    });

    it('is lenient again once the run returns', () => {
      strictly(() => undefined);
      expect(resolveQueryFilters('nope:eq:x', config)).toEqual([]);
    });
  });

  describe('strict __none__', () => {
    const bounded: PaginationConfig = {
      ...config,
      advancedFilterFields: {
        serverRole: { prismaField: 'server.role', type: 'enum', allowedValues: ['gpu', 'storage'], allowNone: true },
      },
    };

    it.each(['eq', 'neq'])('keeps serverRole:%s:__none__ on a field that allows it', (operator) => {
      expect(strictly(() => resolveQueryFilters(`serverRole:${operator}:__none__`, bounded))).toEqual([
        { field: 'serverRole', operator, value: '__none__' },
      ]);
    });

    it('compiles eq:__none__ on an enum to a null match', async () => {
      const a = await strictly(() => args({ filters: 'serverRole:eq:__none__|serverRole:eq:gpu' }, bounded));
      expect(a.where).toEqual({
        AND: [{ OR: [{ server: { role: null } }, { server: { role: 'gpu' } }] }],
      });
    });

    it('refuses __none__ on a field that does not allow it', () => {
      expect(rejection(() => resolveQueryFilters('role:eq:__none__', config))).toEqual([
        'Invalid value "__none__" for "role"; allowed: Baremetal, Bridge',
      ]);
    });
  });
});
