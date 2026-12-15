import { describe, expect, it } from 'vitest';
import { withListFilterRejection, type PaginationConfig } from './paginate';
import { paginateArray } from './paginate-array';

type Item = { id: number; name: string; role: string; memory: number | null; user: { email: string } };

const items: Item[] = [
  { id: 1, name: 'alpha', role: 'Baremetal', memory: 64, user: { email: 'a@x.test' } },
  { id: 2, name: 'Bravo', role: 'Bridge', memory: 32, user: { email: 'b@x.test' } },
  { id: 3, name: 'charlie', role: 'Baremetal', memory: null, user: { email: 'c@x.test' } },
  { id: 4, name: 'delta', role: 'Baremetal', memory: 128, user: { email: 'd@x.test' } },
];

const config: PaginationConfig = {
  searchableFields: ['name', 'user.email'],
  numericSearchFields: ['memory'],
  filterFields: { role: 'role' },
  sortableFields: {
    name: 'name',
    id: 'id',
    memory: { field: 'memory', nullsLast: true },
  },
  defaultSort: [
    { field: 'name', direction: 'asc' },
    { field: 'id', direction: 'asc' },
  ],
  defaultPageSize: 2,
  advancedFilterFields: {
    role: { prismaField: 'role', type: 'enum', allowedValues: ['Baremetal', 'Bridge'] },
    memory: { prismaField: 'memory', type: 'number' },
  },
};

describe('paginateArray', () => {
  it('searches case-insensitively across dot-path fields', () => {
    const result = paginateArray(items, { search: 'BRAVO' }, config);
    expect(result.data.map((i) => i.id)).toEqual([2]);
    expect(result.meta.totalItems).toBe(1);
  });

  it('applies simple filterFields with string equality', () => {
    const result = paginateArray(items, { role: 'Bridge', pageSize: 10 }, config);
    expect(result.data.map((i) => i.id)).toEqual([2]);
  });

  it('ORs repeated eq advanced filters and ANDs the rest, coercing numbers', () => {
    const result = paginateArray(
      items,
      { filters: 'role:eq:Baremetal|role:eq:Bridge|memory:gte:64', pageSize: 10 },
      config,
    );
    expect(result.data.map((i) => i.id).sort()).toEqual([1, 4]);
  });

  it('keeps rows whose relation is missing for an absent pill', () => {
    const rows = [
      { id: 1, name: 'a', rack: null },
      { id: 2, name: 'b', rack: { name: 'R1' } },
    ];
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: { unracked: { prismaField: 'rack', type: 'absent' } },
    };
    expect(paginateArray(rows, { filters: 'unracked:eq:Yes' }, cfg).data.map((row) => row.id)).toEqual([1]);
    expect(paginateArray(rows, { filters: 'unracked:eq:No' }, cfg).data.map((row) => row.id)).toEqual([2]);
  });

  it('matches a yes/no pill against a boolean field', () => {
    const rows = [
      { id: 1, name: 'a', enabled: true },
      { id: 2, name: 'b', enabled: false },
    ];
    const cfg: PaginationConfig = {
      ...config,
      advancedFilterFields: { enabled: { prismaField: 'enabled', type: 'boolean' } },
    };
    expect(paginateArray(rows, { filters: 'enabled:eq:Yes' }, cfg).data.map((row) => row.id)).toEqual([1]);
    expect(paginateArray(rows, { filters: 'enabled:neq:Yes' }, cfg).data.map((row) => row.id)).toEqual([2]);
  });

  it('excludes null field values from comparison filters', () => {
    const result = paginateArray(items, { filters: 'memory:lte:9999', pageSize: 10 }, config);
    expect(result.data.map((i) => i.id).sort()).toEqual([1, 2, 4]);
  });

  it('includes null/missing optionalRelation fields for neq', () => {
    type BridgeItem = { id: number; bridge: { bridgeVersion: string | null } | null };
    const bridges: BridgeItem[] = [
      { id: 1, bridge: { bridgeVersion: 'v1.4.2' } },
      { id: 2, bridge: { bridgeVersion: 'v2.0.0' } },
      { id: 3, bridge: { bridgeVersion: null } },
      { id: 4, bridge: null },
    ];
    const cfg: PaginationConfig = {
      searchableFields: [],
      filterFields: {},
      sortableFields: { id: 'id' },
      defaultSort: [{ field: 'id', direction: 'asc' }],
      defaultPageSize: 10,
      advancedFilterFields: {
        bridgeVersion: { prismaField: 'bridge.bridgeVersion', type: 'string', optionalRelation: true },
      },
    };
    const result = paginateArray(bridges, { filters: 'bridgeVersion:neq:v1.4.2', pageSize: 10 }, cfg);
    expect(result.data.map((i) => i.id)).toEqual([2, 3, 4]);
  });

  it('matches numericSearchFields when the search term is numeric', () => {
    const result = paginateArray(items, { search: '64', pageSize: 10 }, config);
    expect(result.data.map((i) => i.id)).toEqual([1]);
  });

  it('sorts by an allowlisted field with nullsLast keeping nulls at the end in both directions', () => {
    const asc = paginateArray(items, { sort: 'memory:asc', pageSize: 10 }, config);
    expect(asc.data.map((i) => i.id)).toEqual([2, 1, 4, 3]);
    const desc = paginateArray(items, { sort: 'memory:desc', pageSize: 10 }, config);
    expect(desc.data.map((i) => i.id)).toEqual([4, 1, 2, 3]);
  });

  it('falls back to defaultSort when every requested sort field is invalid', () => {
    const result = paginateArray(items, { sort: 'unknown:desc', pageSize: 10 }, config);
    expect(result.data.map((i) => i.name)).toEqual(['alpha', 'Bravo', 'charlie', 'delta']);
  });

  it('appends defaultSort tie-breakers after a user-supplied sort', () => {
    const tied: Item[] = [
      { id: 2, name: 'same', role: 'Bridge', memory: 1, user: { email: 'b@x.test' } },
      { id: 1, name: 'same', role: 'Baremetal', memory: 1, user: { email: 'a@x.test' } },
    ];
    const result = paginateArray(tied, { sort: 'name:asc', pageSize: 10 }, config);
    expect(result.data.map((i) => i.id)).toEqual([1, 2]);
  });

  it('falls back to the default sort and slices pages with a correct envelope', () => {
    const page2 = paginateArray(items, { page: 2 }, config);
    expect(page2.data.map((i) => i.name)).toEqual(['charlie', 'delta']);
    expect(page2.meta).toEqual({ page: 2, pageSize: 2, totalItems: 4, totalPages: 2 });
  });

  it('guards pageSize <= 0 so totalPages stays finite', () => {
    const result = paginateArray(items, { pageSize: 0 }, config);
    expect(result.meta.pageSize).toBe(2);
    expect(Number.isFinite(result.meta.totalPages)).toBe(true);
    expect(result.data).toHaveLength(2);
  });

  it('leaves items unchanged when search is set but no searchable fields are configured', () => {
    const bare: PaginationConfig = {
      searchableFields: [],
      filterFields: {},
      sortableFields: {},
      defaultSort: [],
      defaultPageSize: 10,
    };
    const result = paginateArray(items, { search: 'alpha', pageSize: 10 }, bare);
    expect(result.data).toHaveLength(4);
  });
});

describe('paginateArray with strict list filters', () => {
  const strictly = <T>(run: () => T): T =>
    withListFilterRejection((issues) => {
      throw new Error(issues.join('; '));
    }, run);

  it('refuses an unknown field and keeps applying known ones', () => {
    expect(() => strictly(() => paginateArray(items, { filters: 'nope:eq:x' }, config))).toThrow(
      'Unknown filter field "nope"',
    );
    const page = strictly(() => paginateArray(items, { filters: 'role:eq:Bridge' }, config));
    expect(page.data.map((item) => item.id)).toEqual([2]);
  });
});

describe('paginateArray: id tiebreak', () => {
  type Contact = { id: string; name: string; createdAt: Date; zone: { id: string } };
  const sameInstant = new Date('2026-01-01T00:00:00.000Z');
  const contacts: Contact[] = ['a', 'b', 'c', 'd'].map((id) => ({
    id,
    name: 'ops',
    createdAt: sameInstant,
    zone: { id: `z-${'dcba'.indexOf(id)}` },
  }));
  const contactConfig: PaginationConfig = {
    searchableFields: [],
    sortableFields: { name: 'name', createdAt: 'createdAt', id: 'id', zoneId: 'zone.id' },
    defaultSort: [{ field: 'createdAt', direction: 'asc' }],
    defaultPageSize: 2,
  };

  it.each([
    ['the default sort', {}],
    ['a user sort', { sort: 'name:desc' }],
  ])('walks every tied item exactly once under %s when the source order changes between pages', (_label, sort) => {
    const first = paginateArray([...contacts], { ...sort, page: 1 }, contactConfig);
    const second = paginateArray([...contacts].reverse(), { ...sort, page: 2 }, contactConfig);

    expect([...first.data, ...second.data].map((contact) => contact.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps an explicit id term in its own direction', () => {
    const result = paginateArray(contacts, { sort: 'id:desc', pageSize: 10 }, contactConfig);
    expect(result.data.map((contact) => contact.id)).toEqual(['d', 'c', 'b', 'a']);
  });

  it('treats a nested relation id as non-unique and still breaks ties by the item id', () => {
    const tiedZone = contacts.map((contact) => ({ ...contact, zone: { id: 'z-1' } }));
    const result = paginateArray([...tiedZone].reverse(), { sort: 'zoneId:asc', pageSize: 10 }, contactConfig);
    expect(result.data.map((contact) => contact.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('leaves id-less items in their input order', () => {
    const metricNames = ['node_load1', 'dcgm_gpu_temp', 'node_cpu_seconds_total'];
    expect(paginateArray(metricNames, {}, { searchableFields: [], defaultPageSize: 10 }).data).toEqual(metricNames);

    const regions = [{ name: 'us-west' }, { name: 'eu-central' }];
    const byName: PaginationConfig = { searchableFields: [], sortableFields: { name: 'name' }, defaultPageSize: 10 };
    expect(paginateArray(regions, { sort: 'name:asc' }, byName).data).toEqual([regions[1], regions[0]]);
  });

  it('does not reorder a tied item that lacks an id against one that has it', () => {
    const mixed = [{ name: 'ops' }, { id: 'b', name: 'ops' }, { id: 'a', name: 'ops' }];
    const byName: PaginationConfig = { searchableFields: [], sortableFields: { name: 'name' }, defaultPageSize: 10 };
    expect(paginateArray(mixed, { sort: 'name:asc' }, byName).data).toEqual([mixed[0], mixed[2], mixed[1]]);
  });
});
